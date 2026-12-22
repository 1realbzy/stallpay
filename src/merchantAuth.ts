import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, openRecoveredDatabase, withImmediateTransaction, assertRecoveryCleared } from "./database.ts";
import type { Request, Response, RequestHandler } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import { LEGACY_MERCHANT_ID, merchantContext, runWithMerchant, type MerchantContext } from "./merchantContext.ts";
import { encryptSecret, decryptSecret, initializeKeyring, assertCurrentKeyVersion, activeHmacKey } from "./keyring.ts";
import { appendIdentityAudit, appendMerchantAudit, verifyAuditIntegrity } from "./auditIntegrity.ts";
import { generateTotpSecret, generateRecoveryCodes, matchTotp } from "./mfa.ts";
import { isRole, rolePermissions, storedPermissions, isFreshMfa, APPROVAL_MFA_MAX_AGE_MS, routePermission, type StaffRole, type Permission } from "./rbac.ts";

const derive=(password:string,salt:Buffer)=>new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024},(error,result)=>error?reject(error):resolve(result)));
const SESSION_IDLE=30*60_000,SESSION_MAX=8*60*60_000,COOKIE="stallpay_session";
type Merchant={id:string;email:string;password_hash:string;salt:string;merchant_key:string;buyer_key:string;anchor_key:string;merchant_public:string;buyer_public:string;anchor_public:string;disabled:number};
type Principal={id:string;merchant_id:string;email:string;password_hash:string;salt:string;role:StaffRole;permissions:string;disabled:number;totp_secret:string|null;last_totp_counter:number|null};
type Session={id:string;token_hash:string;merchant_id:string;principal_id:string|null;mfa_at:number|null;created_at:number;last_seen:number;revoked_at:number|null};
export type AuthIdentity={merchant:MerchantContext;email:string;tokenHash:string;csrf:string;expiresAt:number;publicKey:string};
function db():DatabaseSync{
 const c=openRecoveredDatabase();try{assertCurrentKeyVersion(c);return c;}catch(e){c.close();throw e;}
}
function use<T>(fn:(c:DatabaseSync)=>T):T{const c=db();try{return fn(c);}finally{c.close();}}
function tx<T>(c:DatabaseSync,fn:()=>T):T{return withImmediateTransaction(c,()=>{assertCurrentKeyVersion(c);verifyAuditIntegrity(c);const result=fn();verifyAuditIntegrity(c);return result;});}
function read<T>(fn:(c:DatabaseSync)=>T):T{return use(c=>{c.exec("BEGIN");try{verifyAuditIntegrity(c);const result=fn(c);c.exec("COMMIT");return result;}catch(e){c.exec("ROLLBACK");throw e;}});}
export function initializeMerchantAuth():void{
 const c=openDatabase();
 try{
  assertRecoveryCleared();initializeKeyring(c);
  tx(c,()=>{
   c.exec([
    "CREATE TABLE IF NOT EXISTS merchant_accounts(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,salt TEXT NOT NULL,merchant_key TEXT NOT NULL,buyer_key TEXT NOT NULL,anchor_key TEXT NOT NULL,merchant_public TEXT NOT NULL UNIQUE,buyer_public TEXT NOT NULL UNIQUE,anchor_public TEXT NOT NULL UNIQUE,disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN(0,1)),created_at INTEGER NOT NULL) STRICT;",
    "CREATE TABLE IF NOT EXISTS merchant_sessions(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,merchant_id TEXT NOT NULL REFERENCES merchant_accounts(id),created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,revoked_at INTEGER) STRICT;",
    "CREATE INDEX IF NOT EXISTS merchant_sessions_merchant ON merchant_sessions(merchant_id);",
    "CREATE TABLE IF NOT EXISTS merchant_rate_limits(bucket TEXT PRIMARY KEY,hits INTEGER NOT NULL,expires_at INTEGER NOT NULL) STRICT;",
    "CREATE TABLE IF NOT EXISTS merchant_audit(id TEXT PRIMARY KEY,merchant_id TEXT,session_id TEXT,action TEXT NOT NULL,outcome TEXT NOT NULL,request_id TEXT,happened_at INTEGER NOT NULL) STRICT;",
    "CREATE INDEX IF NOT EXISTS merchant_audit_time ON merchant_audit(happened_at);",
    "CREATE TRIGGER IF NOT EXISTS merchant_audit_no_update BEFORE UPDATE ON merchant_audit BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;",
    "CREATE TRIGGER IF NOT EXISTS merchant_audit_no_delete BEFORE DELETE ON merchant_audit BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;",
    "CREATE TABLE IF NOT EXISTS merchant_principals(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL REFERENCES merchant_accounts(id),email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,salt TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN('owner','manager','clerk','approver','viewer')),permissions TEXT NOT NULL CHECK(json_valid(permissions) AND json_type(permissions)='array'),disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN(0,1)),totp_secret TEXT,last_totp_counter INTEGER,created_at INTEGER NOT NULL) STRICT;",
    "CREATE UNIQUE INDEX IF NOT EXISTS merchant_one_owner ON merchant_principals(merchant_id) WHERE role='owner';",
    "CREATE INDEX IF NOT EXISTS merchant_principals_tenant ON merchant_principals(merchant_id);",
    "CREATE TABLE IF NOT EXISTS merchant_recovery_codes(principal_id TEXT NOT NULL REFERENCES merchant_principals(id),digest TEXT NOT NULL,PRIMARY KEY(principal_id,digest)) STRICT;",
    "CREATE TABLE IF NOT EXISTS merchant_identity_schema(singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL) STRICT;"
   ].join("\n"));
   const columns=(table:string)=>new Set((c.prepare("PRAGMA table_info("+table+")").all() as {name:string}[]).map(r=>r.name));
   const sessionCols=columns("merchant_sessions");
   if(!sessionCols.has("principal_id"))c.exec("ALTER TABLE merchant_sessions ADD COLUMN principal_id TEXT REFERENCES merchant_principals(id)");
   if(!sessionCols.has("mfa_at"))c.exec("ALTER TABLE merchant_sessions ADD COLUMN mfa_at INTEGER");
   if(!columns("merchant_audit").has("principal_id"))c.exec("ALTER TABLE merchant_audit ADD COLUMN principal_id TEXT");
   const version=c.prepare("SELECT version FROM merchant_identity_schema WHERE singleton=1").get() as {version:number}|undefined;
   if(version&&version.version!==2)throw new Error("Unsupported staff identity schema.");
   if(!version){
    // Same owner/tenant/wallet, preserve password digest; old password-only sessions are revoked.
    c.prepare("INSERT INTO merchant_principals(id,merchant_id,email,password_hash,salt,role,permissions,disabled,created_at) SELECT id,id,email,password_hash,salt,'owner',?,disabled,created_at FROM merchant_accounts").run(JSON.stringify(rolePermissions("owner")));
    c.prepare("UPDATE merchant_sessions SET revoked_at=COALESCE(revoked_at,?)").run(Date.now());
    c.prepare("INSERT INTO merchant_identity_schema VALUES(1,2)").run();
    appendIdentityAudit(c,"auth-schema");
   }
  });
 }finally{c.close();}
}
function hash(value:string):string{return createHash("sha256").update(value).digest("hex");}
function safeEqual(a:string,b:string):boolean{const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
export function sealProviderSecret(value:string,operationId:string,slot:"token"|"interactive"):string{
 const ctx=merchantContext();return ctx?"sealed:v1:"+encryptSecret(value,ctx.id,"provider:"+operationId+":"+slot):value;
}
export function openProviderSecret(value:string,operationId:string,slot:"token"|"interactive"):string{
 const ctx=merchantContext();
 if(!ctx){if(value.startsWith("sealed:v1:"))throw new Error("Authenticated merchant context required for provider credential.");return value;}
 if(!value.startsWith("sealed:v1:"))throw new Error("Legacy provider credential requires manual reconciliation.");
 return decryptSecret(value.slice(10),ctx.id,"provider:"+operationId+":"+slot);
}
function normalizeEmail(value:unknown):string{
 if(typeof value!=="string"||value.length>254)return "";
 const email=value.trim().toLowerCase();return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)?email:"";
}
async function passwordHash(password:string,salt:string):Promise<string>{return (await derive(password,Buffer.from(salt,"hex"))).toString("hex");}
function merchantContextFrom(row:Merchant,sessionId?:string,origin?:string,principal?:Principal,mfaAt?:number):MerchantContext{
 const externalWallet=row.merchant_key==="external:v1";
 const multiStaff=use(c=>Number((c.prepare("SELECT count(*) AS n FROM merchant_principals WHERE merchant_id=?").get(row.id) as {n:number}).n)>1);
 const ctx={id:row.id,externalWallet,multiStaff,merchantPublicKey:row.merchant_public,merchantSecret:externalWallet?"":decryptSecret(row.merchant_key,row.id,"merchant"),buyerSecret:decryptSecret(row.buyer_key,row.id,"buyer"),anchorSecret:decryptSecret(row.anchor_key,row.id,"anchor"),sessionId,origin,principalId:principal?.id,role:principal?.role,permissions:principal?storedPermissions(principal.role,principal.permissions):undefined,mfaAt};
 if((externalWallet?Keypair.fromPublicKey(row.merchant_public).publicKey():Keypair.fromSecret(ctx.merchantSecret).publicKey())!==row.merchant_public||Keypair.fromSecret(ctx.buyerSecret).publicKey()!==row.buyer_public||Keypair.fromSecret(ctx.anchorSecret).publicKey()!==row.anchor_public)throw new Error("Merchant key integrity check failed.");
 return ctx;
}
function auditIn(c:DatabaseSync,action:string,outcome:string,merchantId?:string,sessionId?:string,principalId?:string,requestId?:string,happenedAt=Date.now()):void{
 appendMerchantAudit(c,{id:randomUUID(),merchantId:merchantId??null,sessionId:sessionId??null,principalId:principalId??null,action,outcome,requestId:requestId??null,happenedAt});
}
export function audit(action:string,outcome:string,merchantId?:string,sessionId?:string,requestId?:string,principalId?:string):void{
 use(c=>tx(c,()=>auditIn(c,action,outcome,merchantId,sessionId,principalId,requestId)));
}
export async function provisionMerchant(input:{email:string,password:string,legacy?:boolean,merchantPublicKey?:string,externalDemoKeys?:{buyerSecret:string,anchorSecret:string},keys?:{merchantSecret:string,buyerSecret:string,anchorSecret:string}}):Promise<{id:string,email:string,merchantPublicKey:string,buyerPublicKey:string,anchorPublicKey:string}>{
 initializeMerchantAuth();
 const email=normalizeEmail(input.email);
 if(!email||typeof input.password!=="string"||input.password.length<12||input.password.length>128)throw new Error("Provide an email and password of 12–128 characters.");
 const id=input.legacy?LEGACY_MERCHANT_ID:randomUUID(),keys=input.keys??{merchantSecret:Keypair.random().secret(),buyerSecret:input.externalDemoKeys?.buyerSecret??Keypair.random().secret(),anchorSecret:input.externalDemoKeys?.anchorSecret??Keypair.random().secret()};
 if(input.externalDemoKeys&&!input.merchantPublicKey)throw new Error("External demo keys require public address.");
 if(input.merchantPublicKey&&(input.keys||input.legacy))throw new Error("External wallet enrollment accepts public address only.");
 const pubs=[input.merchantPublicKey?Keypair.fromPublicKey(input.merchantPublicKey).publicKey():Keypair.fromSecret(keys.merchantSecret).publicKey(),Keypair.fromSecret(keys.buyerSecret).publicKey(),Keypair.fromSecret(keys.anchorSecret).publicKey()];
 if(new Set(pubs).size!==3)throw new Error("Three distinct Testnet keys are required.");
 const salt=randomBytes(16).toString("hex"),ph=await passwordHash(input.password,salt);
 use(c=>tx(c,()=>{
  if(input.legacy&&c.prepare("SELECT 1 FROM merchant_records WHERE merchant_id=? LIMIT 1").get(id))throw new Error("Do not enroll an existing unscoped SQLite ledger. Provision a fresh authenticated database, then explicitly migrate verified legacy JSON; preserve the CLI database separately.");
  if(c.prepare("SELECT 1 FROM merchant_accounts WHERE merchant_public IN (?,?,?) OR buyer_public IN (?,?,?) OR anchor_public IN (?,?,?)").get(...pubs,...pubs,...pubs))throw new Error("A wallet is already enrolled.");
  c.prepare("INSERT INTO merchant_accounts VALUES(?,?,?,?,?,?,?,?,?,?,0,?)").run(id,email,ph,salt,input.merchantPublicKey?"external:v1":encryptSecret(keys.merchantSecret,id,"merchant"),encryptSecret(keys.buyerSecret,id,"buyer"),encryptSecret(keys.anchorSecret,id,"anchor"),...pubs,Date.now());
  c.prepare("INSERT INTO merchant_principals(id,merchant_id,email,password_hash,salt,role,permissions,created_at) VALUES(?,?,?,?,?,?,?,?)").run(id,id,email,ph,salt,"owner",JSON.stringify(rolePermissions("owner")),Date.now());
  auditIn(c,"merchant.provision","success",id,undefined,id);
 }));
 return {id,email,merchantPublicKey:pubs[0],buyerPublicKey:pubs[1],anchorPublicKey:pubs[2]};
}
export async function provisionStaff(input:{merchantId:string,email:string,password:string,role:Exclude<StaffRole,"owner">,permissions?:Permission[]}):Promise<{id:string,merchantId:string,email:string,role:StaffRole,permissions:Permission[]}>{
 initializeMerchantAuth();
 const email=normalizeEmail(input.email);
 if(!email||typeof input.password!=="string"||input.password.length<12||input.password.length>128)throw new Error("Provide an email and password of 12–128 characters.");
 if(!isRole(input.role)||String(input.role)==="owner")throw new Error("Choose a non-owner staff role.");
 const permissions=rolePermissions(input.role,input.permissions),id=randomUUID(),salt=randomBytes(16).toString("hex"),ph=await passwordHash(input.password,salt);
 use(c=>tx(c,()=>{
  if(!c.prepare("SELECT 1 FROM merchant_accounts WHERE id=? AND disabled=0").get(input.merchantId))throw new Error("Merchant unavailable.");
  c.prepare("INSERT INTO merchant_principals(id,merchant_id,email,password_hash,salt,role,permissions,created_at) VALUES(?,?,?,?,?,?,?,?)").run(id,input.merchantId,email,ph,salt,input.role,JSON.stringify(permissions),Date.now());
  auditIn(c,"staff.provision","success",input.merchantId,undefined,id);
 }));
 return {id,merchantId:input.merchantId,email,role:input.role,permissions};
}
function recoveryDigest(principalId:string,code:string):string{return hash("stallpay:recovery:v1:"+principalId+":"+code);}
export function enrollPrincipalMfa(input:{email:string,recoveryCode?:string}):{secret:string,recoveryCodes:string[]}{
 initializeMerchantAuth();
 const email=normalizeEmail(input.email),secret=generateTotpSecret(),recoveryCodes=generateRecoveryCodes();
 return use(c=>tx(c,()=>{
  const p=c.prepare("SELECT p.* FROM merchant_principals p JOIN merchant_accounts m ON p.merchant_id=m.id WHERE p.email=? AND p.disabled=0 AND m.disabled=0").get(email) as Principal|undefined;
  if(!p)throw new Error("Principal unavailable.");
  if(p.totp_secret){
   const code=input.recoveryCode;
   if(typeof code!=="string"||!/^[-_A-Za-z0-9]{24}$/.test(code)||!c.prepare("DELETE FROM merchant_recovery_codes WHERE principal_id=? AND digest=?").run(p.id,recoveryDigest(p.id,code)).changes)throw new Error("An unused recovery code is required to re-enroll MFA.");
  }
  c.prepare("UPDATE merchant_principals SET totp_secret=?,last_totp_counter=NULL WHERE id=?").run(encryptSecret(secret,p.merchant_id,"mfa:"+p.id),p.id);
  c.prepare("DELETE FROM merchant_recovery_codes WHERE principal_id=?").run(p.id);
  const add=c.prepare("INSERT INTO merchant_recovery_codes VALUES(?,?)");for(const code of recoveryCodes)add.run(p.id,recoveryDigest(p.id,code));
  c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE principal_id=? AND revoked_at IS NULL").run(Date.now(),p.id);
  auditIn(c,p.totp_secret?"mfa.recover":"mfa.enroll","success",p.merchant_id,undefined,p.id);
  return {secret,recoveryCodes};
 }));
}
export function configureStaff(input:{email:string,role:Exclude<StaffRole,"owner">,permissions?:Permission[]}):void{
 initializeMerchantAuth();
 if(!isRole(input.role)||String(input.role)==="owner")throw new Error("Choose a non-owner staff role.");
 const permissions=rolePermissions(input.role,input.permissions),email=normalizeEmail(input.email);
 use(c=>tx(c,()=>{
  const p=c.prepare("SELECT * FROM merchant_principals WHERE email=?").get(email) as Principal|undefined;
  if(!p||p.role==="owner")throw new Error("Only non-owner staff can change role or permissions.");
  c.prepare("UPDATE merchant_principals SET role=?,permissions=? WHERE id=?").run(input.role,JSON.stringify(permissions),p.id);
  c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE principal_id=? AND revoked_at IS NULL").run(Date.now(),p.id);
  auditIn(c,"staff.permissions","success",p.merchant_id,undefined,p.id);
 }));
}
export function staffList(res:Response):void{
 const a=(res.locals.identity as AuthIdentity).merchant;
 const rows=use(c=>c.prepare("SELECT id,email,role,permissions,disabled,totp_secret IS NOT NULL AS mfa_enrolled FROM merchant_principals WHERE merchant_id=? ORDER BY role,email").all(a.id) as unknown as {id:string,email:string,role:StaffRole,permissions:string,disabled:number,mfa_enrolled:number}[]);
 res.json({staff:rows.map(p=>({id:p.id,email:p.email,role:p.role,permissions:storedPermissions(p.role,p.permissions),disabled:!!p.disabled,mfaEnrolled:!!p.mfa_enrolled}))});
}
function allow(bucket:string,limit:number,period:number,now=Date.now()):boolean{
 return use(c=>tx(c,()=>{
  c.prepare("DELETE FROM merchant_rate_limits WHERE expires_at<=?").run(now);
  const row=c.prepare("INSERT INTO merchant_rate_limits VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=MIN(hits+1,?) RETURNING hits").get(bucket,now+period,limit+1) as {hits:number};
  return row.hits<=limit;
 }));
}
function tokenFrom(req:Request):string{
 const cookies=(req.header("cookie")??"").split(";").map(c=>c.trim()).filter(c=>c.startsWith(COOKIE+"="));
 if(cookies.length!==1)return "";const token=cookies[0].slice(COOKIE.length+1);return /^[A-Za-z0-9_-]{43}$/.test(token)?token:"";
}
function csrfToken(token:string):string{return createHmac("sha256",activeHmacKey()).update("stallpay-csrf:"+token).digest("base64url");}
function setCookie(res:Response,token:string,maxAge:number):void{
 res.setHeader("Set-Cookie",COOKIE+"="+token+"; Path=/; HttpOnly; SameSite=Strict; Max-Age="+maxAge+(process.env.STALLPAY_SECURE_COOKIE==="true"?"; Secure":""));
}
export async function login(req:Request,res:Response):Promise<void>{
 const email=normalizeEmail(req.body?.email),password=typeof req.body?.password==="string"&&req.body.password.length<=128?req.body.password:"",ip=req.socket.remoteAddress??"unknown";
 const byIp=allow("login-ip:"+hash(ip),30,15*60_000),byEmail=byIp&&allow("login-account:"+hash(email),8,15*60_000);
 if(!byIp||!byEmail){res.setHeader("Retry-After","900");res.status(429).json({error:"Too many attempts. Try later."});return;}
 const p=use(c=>c.prepare("SELECT p.* FROM merchant_principals p JOIN merchant_accounts m ON m.id=p.merchant_id WHERE p.email=? AND m.disabled=0").get(email) as Principal|undefined);
 const candidate=await passwordHash(password,p?.salt??"00000000000000000000000000000000");
 let counter:number|undefined;
 if(p?.totp_secret&&!p.disabled&&safeEqual(candidate,p.password_hash))counter=matchTotp(decryptSecret(p.totp_secret,p.merchant_id,"mfa:"+p.id),req.body?.otp,Date.now(),p.last_totp_counter??-1);
 if(!p||p.disabled||!safeEqual(candidate,p.password_hash)||counter===undefined){
  audit("session.login","denied",p?.merchant_id,undefined,undefined,p?.id);res.status(401).json({error:"Invalid credentials or one-time code."});return;
 }
 const token=randomBytes(32).toString("base64url"),tokenHash=hash(token),id=randomUUID(),now=Date.now(),previous=tokenFrom(req);
 const merchant=use(c=>tx(c,()=>{
  const current=c.prepare("SELECT p.* FROM merchant_principals p JOIN merchant_accounts m ON m.id=p.merchant_id WHERE p.id=? AND p.disabled=0 AND m.disabled=0").get(p.id) as Principal|undefined;
  if(!current||current.password_hash!==p.password_hash||current.totp_secret!==p.totp_secret||current.permissions!==p.permissions||current.role!==p.role||(counter??-1)<=(current.last_totp_counter??-1))return;
  if(!c.prepare("UPDATE merchant_principals SET last_totp_counter=? WHERE id=? AND COALESCE(last_totp_counter,-1)<?").run(counter!,p.id,counter!).changes)return;
  if(previous)c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL").run(now,hash(previous));
  c.prepare("DELETE FROM merchant_sessions WHERE created_at<? OR revoked_at<?").run(now-SESSION_MAX,now-SESSION_MAX);
  c.prepare("INSERT INTO merchant_sessions(id,token_hash,merchant_id,created_at,last_seen,revoked_at,principal_id,mfa_at) VALUES(?,?,?,?,?,NULL,?,?)").run(id,tokenHash,p.merchant_id,now,now,p.id,now);
  auditIn(c,"session.login","success",p.merchant_id,id,p.id,undefined,now);
  return c.prepare("SELECT * FROM merchant_accounts WHERE id=?").get(p.merchant_id) as Merchant;
 }));
 if(!merchant){audit("session.login","denied",p.merchant_id,undefined,undefined,p.id);res.status(401).json({error:"Invalid credentials or one-time code."});return;}
 setCookie(res,token,Math.floor(SESSION_MAX/1000));
 res.json({merchantId:p.merchant_id,principalId:p.id,email:p.email,role:p.role,permissions:storedPermissions(p.role,p.permissions),externalWallet:merchant.merchant_key==="external:v1",merchantPublicKey:merchant.merchant_public,csrfToken:csrfToken(token),expiresAt:now+SESSION_MAX,approvalFreshUntil:now+APPROVAL_MFA_MAX_AGE_MS});
}
function lookup(req:Request):AuthIdentity|undefined{
 const token=tokenFrom(req);if(!token)return;
 const tokenHash=hash(token),now=Date.now();
 const row=read(c=>{
  const session=c.prepare("SELECT * FROM merchant_sessions WHERE token_hash=? AND revoked_at IS NULL").get(tokenHash) as Session|undefined;
  if(!session||!session.principal_id||!session.mfa_at||session.mfa_at>now||session.created_at+SESSION_MAX<=now||session.last_seen+SESSION_IDLE<=now)return;
  const principal=c.prepare("SELECT * FROM merchant_principals WHERE id=? AND merchant_id=? AND disabled=0 AND totp_secret IS NOT NULL").get(session.principal_id,session.merchant_id) as Principal|undefined;
  const merchant=c.prepare("SELECT * FROM merchant_accounts WHERE id=? AND disabled=0").get(session.merchant_id) as Merchant|undefined;
  return merchant&&principal?{merchant,principal,session}:undefined;
 });
 if(!row)return;
 return {merchant:merchantContextFrom(row.merchant,row.session.id,"http://"+req.get("host"),row.principal,row.session.mfa_at!),email:row.principal.email,tokenHash,csrf:csrfToken(token),expiresAt:row.session.created_at+SESSION_MAX,publicKey:row.merchant.merchant_public};
}
function sessionActive(sessionId:string,merchantId:string,principalId:string,permission?:Permission|"session"):boolean{
 const s=read(c=>c.prepare("SELECT s.created_at,s.last_seen,s.mfa_at,p.role,p.permissions FROM merchant_sessions s JOIN merchant_accounts m ON m.id=s.merchant_id JOIN merchant_principals p ON p.id=s.principal_id AND p.merchant_id=s.merchant_id WHERE s.id=? AND s.merchant_id=? AND s.principal_id=? AND s.revoked_at IS NULL AND m.disabled=0 AND p.disabled=0 AND p.totp_secret IS NOT NULL").get(sessionId,merchantId,principalId) as {created_at:number,last_seen:number,mfa_at:number|null,role:StaffRole,permissions:string}|undefined);
 const now=Date.now();
 if(!s||!s.mfa_at||s.mfa_at>now||s.created_at>now||s.last_seen>now||now-s.created_at>=SESSION_MAX||now-s.last_seen>=SESSION_IDLE)return false;
 return (!permission||permission==="session"||storedPermissions(s.role,s.permissions).includes(permission))&&(permission!=="financial.approve"||isFreshMfa(s.mfa_at,now));
}
export const requireMerchant:RequestHandler=(req,res,next)=>{
 const requestId=randomUUID();res.setHeader("X-Request-Id",requestId);
 const identity=lookup(req);
 if(!identity){
  if(!allow("unauthenticated:"+hash(req.socket.remoteAddress??"unknown"),120,60_000)){res.setHeader("Retry-After","60");res.status(429).json({error:"Too many requests."});return;}
  audit("http.authentication","denied",undefined,undefined,requestId);res.status(401).json({error:"Sign in required."});return;
 }
 const mutation=!["GET","HEAD","OPTIONS"].includes(req.method),merchantId=identity.merchant.id,principalId=identity.merchant.principalId!,sessionId=identity.merchant.sessionId!;
 const financial=mutation&&(/\/(cashouts|fee-bump|demo-pay|proposals)(\/|$)/.test(req.path)||req.path.startsWith("/mock-anchor/"));
 if(!allow("merchant:"+merchantId+":"+(mutation?"write":"read"),mutation?60:240,60_000)||!allow("principal:"+principalId+":"+(mutation?"write":"read"),mutation?40:180,60_000)||(financial&&!allow("financial:"+merchantId,20,60_000))){
  if(allow("rate-audit:"+merchantId,1,60_000))audit("http.rate","denied",merchantId,sessionId,requestId,principalId);
  res.setHeader("Retry-After","60");res.status(429).json({error:"Too many requests."});return;
 }
 if(mutation&&!safeEqual(req.header("x-csrf-token")??"",identity.csrf)){audit("http.csrf","denied",merchantId,sessionId,requestId,principalId);res.status(403).json({error:"Invalid CSRF token."});return;}
 const permission=routePermission(req.method,req.path);
 if(!permission){res.status(404).json({error:"Not found."});return;}
 if(permission!=="session"&&!identity.merchant.permissions?.includes(permission)){audit("http.permission","denied",merchantId,sessionId,requestId,principalId);res.status(403).json({error:"Permission denied."});return;}
 if(permission==="financial.approve"&&!isFreshMfa(identity.merchant.mfaAt)){audit("http.mfa_freshness","denied",merchantId,sessionId,requestId,principalId);res.status(403).json({error:"Sign in again with a fresh one-time code before financial approval."});return;}
 if(!sessionActive(sessionId,merchantId,principalId,permission)){res.status(401).json({error:"Sign in required."});return;}
 if(mutation)use(c=>c.prepare("UPDATE merchant_sessions SET last_seen=? WHERE id=? AND revoked_at IS NULL").run(Date.now(),sessionId));
 identity.merchant.requiredPermission=permission;
 identity.merchant.assertSessionActive=()=>{if(!sessionActive(sessionId,merchantId,principalId,permission))throw new Error("Merchant session or permission expired or revoked.");};
 res.locals.identity=identity;res.setHeader("X-StallPay-Merchant",merchantId);res.setHeader("X-StallPay-Principal",principalId);
 const route=(
  ["/api/auth/logout","/api/staff","/api/parse","/api/invoices","/api/cashouts","/api/cashouts/challenge","/api/proofs","/mock-anchor/sep24/webapp","/api/sync","/api/agent/run","/api/agent/policy","/api/demo-pay","/api/fee-bump","/mock-anchor/auth","/mock-anchor/sep24/webapp/submit","/mock-anchor/sep24/transactions/withdraw/interactive"].find(x=>req.path===x)
  ?? (/^\/api\/invoices\/[^/]+$/.test(req.path)?"/api/invoices/:id":/^\/api\/cashouts\/[^/]+\/(?:approve|refresh)$/.test(req.path)?"/api/cashouts/:id/"+req.path.split("/").at(-1):/^\/api\/agent\/proposals\/[^/]+\/(?:approve|reject)$/.test(req.path)?"/api/agent/proposals/:id/"+req.path.split("/").at(-1):"unmatched")
 );
 if(mutation)audit(req.method+" "+route,"attempt",merchantId,sessionId,requestId,principalId);
 const protectedRead=!mutation&&["/api/staff","/api/invoices/:id","/api/proofs","/api/cashouts","/mock-anchor/sep24/webapp"].includes(route);
 res.on("finish",()=>{try{if(mutation||protectedRead)audit(req.method+" "+route,String(res.statusCode),merchantId,sessionId,requestId,principalId);}catch{console.error("Audit completion write failed");}});
 return runWithMerchant(identity.merchant,()=>next());
};
export function sessionInfo(res:Response):void{
 const i=res.locals.identity as AuthIdentity;
 res.json({merchantId:i.merchant.id,principalId:i.merchant.principalId,role:i.merchant.role,permissions:i.merchant.permissions,email:i.email,externalWallet:!!i.merchant.externalWallet,merchantPublicKey:i.publicKey,csrfToken:i.csrf,expiresAt:i.expiresAt,approvalFreshUntil:(i.merchant.mfaAt??0)+APPROVAL_MFA_MAX_AGE_MS});
}
export function logout(res:Response):void{
 const i=res.locals.identity as AuthIdentity;
 use(c=>tx(c,()=>{c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE token_hash=?").run(Date.now(),i.tokenHash);auditIn(c,"session.logout","success",i.merchant.id,i.merchant.sessionId,i.merchant.principalId);}));
 setCookie(res,"",0);res.json({ok:true});
}
export function listMerchantContexts():MerchantContext[]{
 return use(c=>(c.prepare("SELECT * FROM merchant_accounts WHERE disabled=0 ORDER BY id").all() as unknown as Merchant[]).map(row=>merchantContextFrom(row)));
}
export async function administerMerchant(emailInput:string,action:"disable"|"enable"|"revoke-sessions"|"reset-password",password?:string):Promise<void>{
 initializeMerchantAuth();
 const email=normalizeEmail(emailInput);if(!email)throw new Error("Invalid email.");
 let salt:string|undefined,passwordDigest:string|undefined;
 if(action==="reset-password"){
  if(typeof password!=="string"||password.length<12||password.length>128)throw new Error("Provide a password of 12–128 characters.");
  salt=randomBytes(16).toString("hex");passwordDigest=await passwordHash(password,salt);
 }
 use(c=>tx(c,()=>{
  const p=c.prepare("SELECT * FROM merchant_principals WHERE email=?").get(email) as Principal|undefined;
  if(!p)throw new Error("Principal not found.");
  if(action==="disable"||action==="enable"){
   c.prepare("UPDATE merchant_principals SET disabled=? WHERE id=?").run(action==="disable"?1:0,p.id);
   if(p.role==="owner")c.prepare("UPDATE merchant_accounts SET disabled=? WHERE id=?").run(action==="disable"?1:0,p.merchant_id);
  }
  if(action==="reset-password"){
   c.prepare("UPDATE merchant_principals SET password_hash=?,salt=? WHERE id=?").run(passwordDigest!,salt!,p.id);
   if(p.role==="owner")c.prepare("UPDATE merchant_accounts SET password_hash=?,salt=? WHERE id=?").run(passwordDigest!,salt!,p.merchant_id);
  }
  if(action!=="enable"){
   if(p.role==="owner"&&(action==="disable"||action==="revoke-sessions"))c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE merchant_id=? AND revoked_at IS NULL").run(Date.now(),p.merchant_id);
   else c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE principal_id=? AND revoked_at IS NULL").run(Date.now(),p.id);
  }
  auditIn(c,"principal."+action,"success",p.merchant_id,undefined,p.id);
 }));
}
