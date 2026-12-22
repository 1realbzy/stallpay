import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openDatabase, withImmediateTransaction, assertRecoveryCleared } from "./database.ts";
import type { Request, Response, RequestHandler } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import { LEGACY_MERCHANT_ID, merchantContext, runWithMerchant, type MerchantContext } from "./merchantContext.ts";

const derive = (password:string,salt:Buffer) => new Promise<Buffer>((resolve,reject)=>scrypt(password,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024},(error,result)=>error?reject(error):resolve(result)));
const SESSION_IDLE = 30 * 60_000;
const SESSION_MAX = 8 * 60 * 60_000;
const COOKIE = "stallpay_session";
type Merchant = { id:string; email:string; password_hash:string; salt:string; merchant_key:string; buyer_key:string; anchor_key:string; merchant_public:string; buyer_public:string; anchor_public:string; disabled:number };
type Session = { id:string; token_hash:string; merchant_id:string; created_at:number; last_seen:number; revoked_at:number|null };
export type AuthIdentity = { merchant: MerchantContext; email:string; tokenHash:string; csrf:string; expiresAt:number; publicKey:string };
let key: Buffer | undefined;

function masterKey(): Buffer {
  if (key) return key;
  const raw = process.env.STALLPAY_MASTER_KEY ?? "";
  if (!/^[A-Za-z0-9+/]{43}=$/.test(raw) || Buffer.from(raw,"base64").length !== 32) throw new Error("A random 32-byte base64 STALLPAY_MASTER_KEY is required.");
  key = Buffer.from(raw, "base64");
  return key;
}
function db(): DatabaseSync {
  const conn=openDatabase();
  try { assertRecoveryCleared(); return conn; }
  catch (error) { conn.close(); throw error; }
}
function use<T>(callback:(conn:DatabaseSync)=>T):T { const conn=db(); try{return callback(conn)}finally{conn.close()} }
function tx<T>(conn:DatabaseSync,callback:()=>T):T {return withImmediateTransaction(conn,callback);}
export function initializeMerchantAuth():void {
  masterKey();
  use(conn=>conn.exec(`
    CREATE TABLE IF NOT EXISTS merchant_accounts (
      id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, salt TEXT NOT NULL,
      merchant_key TEXT NOT NULL, buyer_key TEXT NOT NULL, anchor_key TEXT NOT NULL,
      merchant_public TEXT NOT NULL UNIQUE, buyer_public TEXT NOT NULL UNIQUE, anchor_public TEXT NOT NULL UNIQUE,
      disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN(0,1)), created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS merchant_sessions (
      id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, merchant_id TEXT NOT NULL REFERENCES merchant_accounts(id),
      created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL, revoked_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS merchant_sessions_merchant ON merchant_sessions(merchant_id);
    CREATE TABLE IF NOT EXISTS merchant_rate_limits(
      bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS merchant_audit(
      id TEXT PRIMARY KEY, merchant_id TEXT, session_id TEXT, action TEXT NOT NULL,
      outcome TEXT NOT NULL, request_id TEXT, happened_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS merchant_audit_time ON merchant_audit(happened_at);
    CREATE TRIGGER IF NOT EXISTS merchant_audit_no_update BEFORE UPDATE ON merchant_audit BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;
    CREATE TRIGGER IF NOT EXISTS merchant_audit_no_delete BEFORE DELETE ON merchant_audit BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;
  `));
}
function hash(value:string):string{return createHash("sha256").update(value).digest("hex")}
function safeEqual(a:string,b:string):boolean {
  const left=Buffer.from(a),right=Buffer.from(b); return left.length===right.length && timingSafeEqual(left,right);
}
function encrypt(secret:string,id:string,slot:string):string {
  const nonce = randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",masterKey(),nonce);
  cipher.setAAD(Buffer.from(`stallpay:v1:${id}:${slot}`));
  const body=Buffer.concat([cipher.update(secret,"utf8"),cipher.final()]);
  return [nonce,cipher.getAuthTag(),body].map(b=>b.toString("base64url")).join(".");
}
function decrypt(value:string,id:string,slot:string):string {
  const parts=value.split(".").map(x=>Buffer.from(x,"base64url"));
  if(parts.length!==3||parts[0].length!==12||parts[1].length!==16)throw new Error("Invalid encrypted key.");
  const decipher=createDecipheriv("aes-256-gcm",masterKey(),parts[0]);
  decipher.setAAD(Buffer.from(`stallpay:v1:${id}:${slot}`));
  decipher.setAuthTag(parts[1]);
  return Buffer.concat([decipher.update(parts[2]),decipher.final()]).toString();
}
// Provider bearer credentials and interactive capability URLs are encrypted
// with merchant+operation+slot authenticated data. Historical CLI plaintext
// cannot be replayed under a new authenticated merchant context.
export function sealProviderSecret(value:string,operationId:string,slot:"token"|"interactive"):string {
  const ctx=merchantContext();
  return ctx?"sealed:v1:"+encrypt(value,ctx.id,`provider:${operationId}:${slot}`):value;
}
export function openProviderSecret(value:string,operationId:string,slot:"token"|"interactive"):string {
  const ctx=merchantContext();
  if(!ctx){if(value.startsWith("sealed:v1:"))throw new Error("Authenticated merchant context required for provider credential.");return value;}
  if(!value.startsWith("sealed:v1:"))throw new Error("Legacy provider credential requires manual reconciliation.");
  return decrypt(value.slice(10),ctx.id,`provider:${operationId}:${slot}`);
}
function normalizeEmail(value:unknown):string {
  if(typeof value!=="string"||value.length>254)return "";
  const email=value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)?email:"";
}
async function passwordHash(password:string,salt:string):Promise<string> {
  return (await derive(password,Buffer.from(salt,"hex"))).toString("hex");
}
function merchantContextFrom(row:Merchant,sessionId?:string,origin?:string):MerchantContext {
  const ctx={id:row.id,merchantSecret:decrypt(row.merchant_key,row.id,"merchant"),buyerSecret:decrypt(row.buyer_key,row.id,"buyer"),anchorSecret:decrypt(row.anchor_key,row.id,"anchor"),sessionId,origin};
  if(Keypair.fromSecret(ctx.merchantSecret).publicKey()!==row.merchant_public||Keypair.fromSecret(ctx.buyerSecret).publicKey()!==row.buyer_public||Keypair.fromSecret(ctx.anchorSecret).publicKey()!==row.anchor_public)throw new Error("Merchant key integrity check failed.");
  return ctx;
}
export function audit(action:string,outcome:string,merchantId?:string,sessionId?:string,requestId?:string):void {
  use(conn=>conn.prepare("INSERT INTO merchant_audit VALUES(?,?,?,?,?,?,?)").run(randomUUID(),merchantId??null,sessionId??null,action,outcome,requestId??null,Date.now()));
}
export async function provisionMerchant(input:{email:string,password:string,legacy?:boolean,keys?:{merchantSecret:string,buyerSecret:string,anchorSecret:string}}):Promise<{id:string,email:string,merchantPublicKey:string,buyerPublicKey:string,anchorPublicKey:string}> {
  initializeMerchantAuth();
  const email=normalizeEmail(input.email);
  if(!email||typeof input.password!=="string"||input.password.length<12||input.password.length>128)throw new Error("Provide an email and password of 12–128 characters.");
  const id=input.legacy?LEGACY_MERCHANT_ID:randomUUID();
  const keys=input.keys??{merchantSecret:Keypair.random().secret(),buyerSecret:Keypair.random().secret(),anchorSecret:Keypair.random().secret()};
  const pubs=[keys.merchantSecret,keys.buyerSecret,keys.anchorSecret].map(k=>Keypair.fromSecret(k).publicKey());
  if(new Set(pubs).size!==3)throw new Error("Three distinct Testnet keys are required.");
  const salt=randomBytes(16).toString("hex"),ph=await passwordHash(input.password,salt);
  use(conn=>tx(conn,()=>{
    if(input.legacy && conn.prepare("SELECT 1 FROM merchant_records WHERE merchant_id=? LIMIT 1").get(id))
      throw new Error("Do not enroll an existing unscoped SQLite ledger. Provision a fresh authenticated database, then explicitly migrate verified legacy JSON; preserve the CLI database separately.");
    if(conn.prepare("SELECT 1 FROM merchant_accounts WHERE merchant_public IN (?,?,?) OR buyer_public IN (?,?,?) OR anchor_public IN (?,?,?)").get(...pubs,...pubs,...pubs))throw new Error("A wallet is already enrolled.");
    conn.prepare("INSERT INTO merchant_accounts VALUES(?,?,?,?,?,?,?,?,?,?,0,?)").run(id,email,ph,salt,encrypt(keys.merchantSecret,id,"merchant"),encrypt(keys.buyerSecret,id,"buyer"),encrypt(keys.anchorSecret,id,"anchor"),...pubs,Date.now());
    conn.prepare("INSERT INTO merchant_audit VALUES(?,?,?,?,?,?,?)").run(randomUUID(),id,null,"merchant.provision","success",null,Date.now());
  }));
  return {id,email,merchantPublicKey:pubs[0],buyerPublicKey:pubs[1],anchorPublicKey:pubs[2]};
}
function allow(bucket:string,limit:number,period:number,now=Date.now()):boolean {
  return use(conn=>tx(conn,()=>{
    conn.prepare("DELETE FROM merchant_rate_limits WHERE expires_at<=?").run(now);
    const row=conn.prepare("INSERT INTO merchant_rate_limits VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET hits=MIN(hits+1,?) RETURNING hits").get(bucket,now+period,limit+1) as {hits:number};
    return row.hits<=limit;
  }));
}
function tokenFrom(req:Request):string {
  const cookies=(req.header("cookie")??"").split(";").map(c=>c.trim()).filter(c=>c.startsWith(COOKIE+"="));
  if(cookies.length!==1)return "";
  const token=cookies[0].slice(COOKIE.length+1);
  return /^[A-Za-z0-9_-]{43}$/.test(token)?token:"";
}
function csrfToken(token:string):string{return createHmac("sha256",masterKey()).update("stallpay-csrf:"+token).digest("base64url")}
function setCookie(res:Response,token:string,maxAge:number):void {
  // Server remains loopback HTTP only; enable Secure if TLS termination is configured before any deployment.
  res.setHeader("Set-Cookie",`${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${process.env.STALLPAY_SECURE_COOKIE==="true"?"; Secure":""}`);
}
export async function login(req:Request,res:Response):Promise<void> {
  const email=normalizeEmail(req.body?.email), password=typeof req.body?.password==="string"&&req.body.password.length<=128?req.body.password:"";
  const ip=req.socket.remoteAddress??"unknown";
  const byIp=allow("login-ip:"+hash(ip),30,15*60_000);
  const byEmail=byIp && allow("login-account:"+hash(email),8,15*60_000);
  if(!byIp||!byEmail){res.setHeader("Retry-After","900");res.status(429).json({error:"Too many attempts. Try later."});return;}
  const row=use(c=>c.prepare("SELECT * FROM merchant_accounts WHERE email=?").get(email) as Merchant|undefined);
  // Dummy derivation for absent accounts; no account enumeration through errors.
  const candidate=await passwordHash(password,row?.salt??"00000000000000000000000000000000");
  if(!row||row.disabled||!safeEqual(candidate,row.password_hash)){
    audit("session.login","denied",row?.id);res.status(401).json({error:"Invalid credentials."});return;
  }
  const token=randomBytes(32).toString("base64url"), tokenHash=hash(token), id=randomUUID(), now=Date.now();
  const previous=tokenFrom(req);
  use(c=>tx(c,()=>{
    if(!c.prepare("SELECT 1 FROM merchant_accounts WHERE id=? AND password_hash=? AND disabled=0").get(row.id,row.password_hash))throw new Error("Credentials changed; sign in again.");
    // Rotate and revoke a prior token presented during login; clean expired ones.
    if(previous)c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL").run(now,hash(previous));
    c.prepare("DELETE FROM merchant_sessions WHERE created_at<? OR revoked_at<?").run(now-SESSION_MAX,now-SESSION_MAX);
    c.prepare("INSERT INTO merchant_sessions VALUES(?,?,?,?,?,NULL)").run(id,tokenHash,row.id,now,now);
    c.prepare("INSERT INTO merchant_audit VALUES(?,?,?,?,?,?,?)").run(randomUUID(),row.id,id,"session.login","success",null,now);
  }));
  setCookie(res,token,Math.floor(SESSION_MAX/1000));
  res.json({merchantId:row.id,email:row.email,merchantPublicKey:row.merchant_public,csrfToken:csrfToken(token),expiresAt:now+SESSION_MAX});
}
function lookup(req:Request):AuthIdentity|undefined {
  const token=tokenFrom(req);if(!token)return;
  const tokenHash=hash(token),now=Date.now();
  const row=use(c=>{
    const session=c.prepare("SELECT * FROM merchant_sessions WHERE token_hash=? AND revoked_at IS NULL").get(tokenHash) as Session|undefined;
    if(!session||session.created_at+SESSION_MAX<=now||session.last_seen+SESSION_IDLE<=now)return;
    const merchant=c.prepare("SELECT * FROM merchant_accounts WHERE id=? AND disabled=0").get(session.merchant_id) as Merchant|undefined;
    return merchant?{merchant,session}:undefined;
  });
  if(!row)return;
  return {merchant:merchantContextFrom(row.merchant,row.session.id,`http://${req.get("host")}`),email:row.merchant.email,tokenHash,csrf:csrfToken(token),expiresAt:row.session.created_at+SESSION_MAX,publicKey:row.merchant.merchant_public};
}
export const requireMerchant:RequestHandler=(req,res,next)=>{
  const requestId=randomUUID();
  res.setHeader("X-Request-Id",requestId);
  const identity=lookup(req);
  if(!identity){
    if(!allow("unauthenticated:"+hash(req.socket.remoteAddress??"unknown"),120,60_000)){res.setHeader("Retry-After","60");res.status(429).json({error:"Too many requests."});return;}
    audit("http.authentication","denied",undefined,undefined,requestId);res.status(401).json({error:"Sign in required."});return;}
  const mutation=!["GET","HEAD","OPTIONS"].includes(req.method), merchantId=identity.merchant.id;
  const financial=mutation&&(/\/(cashouts|fee-bump|demo-pay|proposals)(\/|$)/.test(req.path)||req.path.startsWith("/mock-anchor/"));
  if(!allow("merchant:"+merchantId+":"+(mutation?"write":"read"),mutation?60:240,60_000)||
      (financial&&!allow("financial:"+merchantId,20,60_000))){
    // Log a bounded rate-limit event rather than allowing repeated denied
    // attempts to grow the append-only audit indefinitely.
    if(allow("rate-audit:"+merchantId,1,60_000))audit("http.rate","denied",merchantId,identity.merchant.sessionId,requestId);
    res.setHeader("Retry-After","60");res.status(429).json({error:"Too many requests."});return;
  }
  if(mutation&&!safeEqual(req.header("x-csrf-token")??"",identity.csrf)){
    audit("http.csrf","denied",merchantId,identity.merchant.sessionId,requestId);res.status(403).json({error:"Invalid CSRF token."});return;
  }
  // Passive five-second dashboard polling must not keep an idle session alive.
  const stillActive=use(c=>c.prepare("SELECT 1 FROM merchant_sessions s JOIN merchant_accounts m ON m.id=s.merchant_id WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.last_seen>? AND s.created_at>? AND m.disabled=0").get(identity.tokenHash,Date.now()-SESSION_IDLE,Date.now()-SESSION_MAX));
  if(!stillActive){res.status(401).json({error:"Sign in required."});return;}
  if(mutation)use(c=>c.prepare("UPDATE merchant_sessions SET last_seen=? WHERE token_hash=? AND revoked_at IS NULL").run(Date.now(),identity.tokenHash));
  identity.merchant.assertSessionActive=()=>{
    if(!use(c=>c.prepare("SELECT 1 FROM merchant_sessions s JOIN merchant_accounts m ON m.id=s.merchant_id WHERE s.id=? AND s.merchant_id=? AND s.revoked_at IS NULL AND s.last_seen>? AND s.created_at>? AND m.disabled=0").get(identity.merchant.sessionId!,merchantId,Date.now()-SESSION_IDLE,Date.now()-SESSION_MAX)))throw new Error("Merchant session expired or revoked.");
  };
  res.locals.identity=identity;
  res.setHeader("X-StallPay-Merchant",merchantId);
  // Record attempt before handlers run, and completion with only route template/status; no request bodies, cookies or secrets.
  const route=(
    ["/api/auth/logout","/api/parse","/api/invoices","/api/cashouts","/api/proofs","/mock-anchor/sep24/webapp","/api/sync","/api/agent/run","/api/agent/policy","/api/demo-pay","/api/fee-bump","/mock-anchor/auth","/mock-anchor/sep24/webapp/submit","/mock-anchor/sep24/transactions/withdraw/interactive"].find(x=>req.path===x)
    ?? (/^\/api\/invoices\/[^/]+$/.test(req.path)?"/api/invoices/:id":
      /^\/api\/cashouts\/[^/]+\/(?:approve|refresh)$/.test(req.path)?"/api/cashouts/:id/"+req.path.split("/").at(-1):
      /^\/api\/agent\/proposals\/[^/]+\/(?:approve|reject)$/.test(req.path)?"/api/agent/proposals/:id/"+req.path.split("/").at(-1):"unmatched")
  );
  if(mutation)audit(req.method+" "+route,"attempt",merchantId,identity.merchant.sessionId,requestId);
  const protectedRead=!mutation && ["/api/invoices/:id","/api/proofs","/api/cashouts","/mock-anchor/sep24/webapp"].includes(route);
  res.on("finish",()=>{try { if(mutation || protectedRead)audit(req.method+" "+route,String(res.statusCode),merchantId,identity.merchant.sessionId,requestId); }catch{console.error("Audit completion write failed");}});
  return runWithMerchant(identity.merchant,()=>next());
};
export function sessionInfo(res:Response):void {
  const i=res.locals.identity as AuthIdentity;
  res.json({merchantId:i.merchant.id,email:i.email,merchantPublicKey:i.publicKey,csrfToken:i.csrf,expiresAt:i.expiresAt});
}
export function logout(res:Response):void {
  const i=res.locals.identity as AuthIdentity;
  use(c=>tx(c,()=>{
    c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE token_hash=?").run(Date.now(),i.tokenHash);
    c.prepare("INSERT INTO merchant_audit VALUES(?,?,?,?,?,?,?)").run(randomUUID(),i.merchant.id,i.merchant.sessionId??null,"session.logout","success",null,Date.now());
  }));
  setCookie(res,"",0);res.json({ok:true});
}
export function listMerchantContexts():MerchantContext[] {
  return use(c=>(c.prepare("SELECT * FROM merchant_accounts WHERE disabled=0 ORDER BY id").all() as unknown as Merchant[]).map(row=>merchantContextFrom(row)));
}

// Operator-only lifecycle management; there is intentionally no HTTP admin
// endpoint. A password reset and account disable revoke every active session.
export async function administerMerchant(emailInput:string, action:"disable"|"enable"|"revoke-sessions"|"reset-password", password?:string):Promise<void>{
  initializeMerchantAuth();
  const email=normalizeEmail(emailInput);if(!email)throw new Error("Invalid email.");
  let salt:string|undefined,passwordDigest:string|undefined;
  if(action==="reset-password"){
    if(typeof password!=="string"||password.length<12||password.length>128)throw new Error("Provide a password of 12–128 characters.");
    salt=randomBytes(16).toString("hex");passwordDigest=await passwordHash(password,salt);
  }
  use(c=>tx(c,()=>{
    const account=c.prepare("SELECT id FROM merchant_accounts WHERE email=?").get(email) as {id:string}|undefined;
    if(!account)throw new Error("Merchant not found.");
    if(action==="disable"||action==="enable")c.prepare("UPDATE merchant_accounts SET disabled=? WHERE id=?").run(action==="disable"?1:0,account.id);
    if(action==="reset-password")c.prepare("UPDATE merchant_accounts SET password_hash=?, salt=? WHERE id=?").run(passwordDigest!,salt!,account.id);
    if(action!=="enable")c.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE merchant_id=? AND revoked_at IS NULL").run(Date.now(),account.id);
    c.prepare("INSERT INTO merchant_audit VALUES(?,?,?,?,?,?,?)").run(randomUUID(),account.id,null,"merchant."+action,"success",null,Date.now());
  }));
}
