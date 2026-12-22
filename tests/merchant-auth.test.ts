import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";
import { once } from "node:events";
import { Keypair } from "@stellar/stellar-sdk";

const dir=await mkdtemp(path.join(tmpdir(),"stallpay-auth-"));
process.env.STALLPAY_DATA_DIR=dir;
process.env.STALLPAY_MASTER_KEY=randomBytes(32).toString("base64");
process.env.STALLPAY_AUDIT_KEY=randomBytes(32).toString("base64");
const auth=await import("../src/merchantAuth.ts");
const {totpCode}=await import("../src/mfa.ts");
const enrolled=new Map<string,{secret:string,next:number}>();
function enroll(email:string){enrolled.set(email,{secret:auth.enrollPrincipalMfa({email}).secret,next:-1});}
function otp(email:string){const m=enrolled.get(email)!;return totpCode(m.secret,Date.now()+30_000*m.next++);}
const ctx=await import("../src/merchantContext.ts");
const financial=await import("../src/financial.ts");
const {localDemoSecurity,safeHttpError}=await import("../src/httpSecurity.ts");
const pass="test-long-password-123";
const app=express();
app.disable("x-powered-by");
app.use((req,res,next)=>localDemoSecurity(port)(req,res,next));
app.use(express.json({limit:"32kb"}));
app.post("/api/auth/login",auth.login);
app.use(auth.requireMerchant);
app.get("/api/auth/session",(_req,res)=>auth.sessionInfo(res));
app.post("/api/auth/logout",(_req,res)=>auth.logout(res));
app.post("/api/cashouts/example/approve",(req,res)=>{
  const merchant=ctx.merchantContext()!;
  const terms={source:Keypair.fromSecret(merchant.merchantSecret).publicKey(),recipient:Keypair.fromSecret(merchant.anchorSecret).publicKey(),amount:"2",asset:"USDC",memo:"test",memoType:"text",hash:"abc",expiresAt:new Date(Date.now()+60000).toISOString(),revision:"rev"};
  const op: import("../src/financial.ts").FinancialOperation={id:"op",kind:"withdrawal",state:"review",terms,history:[]};
  financial.release(op,terms,"rev");
  res.json({authorization:op.authorization,merchant:ctx.currentMerchantId(),ignoredBody:req.body.merchantId!==ctx.currentMerchantId()});
});
app.use(safeHttpError);
let port=0;
const server=app.listen(0,"127.0.0.1");
await once(server,"listening");
port=(server.address() as {port:number}).port;
const base=`http://127.0.0.1:${port}`;
after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve())); await rm(dir,{recursive:true,force:true});});
function request(route:string,method="GET",body?:unknown,cookie?:string,csrf?:string,origin?:string){
  return fetch(base+route,{method,headers:{...(body!==undefined?{"content-type":"application/json"}:{}),...(cookie?{cookie}:{}),...(csrf?{"x-csrf-token":csrf}:{}),...(origin?{origin}:{})},body:body===undefined?undefined:JSON.stringify(body)});
}
async function signIn(email:string,password=pass){
  const res=await request("/api/auth/login","POST",{email,password,otp:otp(email)});
  assert.equal(res.status,200);
  const cookie=res.headers.get("set-cookie")!;
  assert.match(cookie,/HttpOnly/);assert.match(cookie,/SameSite=Strict/);assert.match(cookie,/Path=\//);
  const session=await res.json() as {merchantId:string;csrfToken:string;merchantPublicKey:string};
  return {cookie:cookie.split(";")[0],session};
}

test("merchant login, tenant-bound approval, CSRF, revocation, idle expiry and rate limits",async()=>{
  const first=await auth.provisionMerchant({email:"first@example.test",password:pass});
  const second=await auth.provisionMerchant({email:"second@example.test",password:pass});
  enroll(first.email);enroll(second.email);
  assert.notEqual(first.merchantPublicKey,second.merchantPublicKey);
  const bad=await request("/api/auth/login","POST",{email:first.email,password:"incorrect"});
  const unknown=await request("/api/auth/login","POST",{email:"unknown@example.test",password:"incorrect"});
  assert.equal(bad.status,401);assert.equal(unknown.status,401);assert.deepEqual(await bad.json(),await unknown.json());
  assert.equal((await request("/api/auth/session")).status,401);
  const a=await signIn(first.email),b=await signIn(second.email);
  assert.notEqual(a.cookie,b.cookie);
  assert.notEqual(a.session.csrfToken,b.session.csrfToken);
  assert.equal((await request("/api/cashouts/example/approve","POST",{},a.cookie)).status,403);
  assert.equal((await request("/api/cashouts/example/approve","POST",{},a.cookie,b.session.csrfToken)).status,403);
  assert.equal((await request("/api/cashouts/example/approve","POST",{},a.cookie,a.session.csrfToken,"https://malicious.invalid")).status,403);
  const approved=await request("/api/cashouts/example/approve","POST",{merchantId:second.id},a.cookie,a.session.csrfToken);
  assert.equal(approved.status,200);
  assert.equal(approved.headers.get("X-StallPay-Merchant"),first.id);
  const body=await approved.json() as {authorization: import("../src/financial.ts").FinancialOperation["authorization"];merchant:string;ignoredBody:boolean};
  assert.equal(body.merchant,first.id); assert.equal(body.authorization?.merchantId,first.id);assert.equal(body.authorization?.actor,"authenticated-merchant");assert.ok(body.authorization?.sessionId);assert.equal(body.ignoredBody,true);
  // At-rest credential checks: no password, raw session token, or wallet secret in DB fields.
  const db=new DatabaseSync(path.join(dir,"stallpay.sqlite"));
  const rows=db.prepare("SELECT * FROM merchant_accounts").all();
  assert.equal(rows.length,2);
  for(const row of rows){
    assert.ok(typeof row.merchant_key==="string" && !/^S[A-Z2-7]{55}$/.test(row.merchant_key));
    assert.ok(typeof row.password_hash==="string" && row.password_hash!==pass);
  }
  const token=a.cookie.split("=")[1],tokenHash=createHash("sha256").update(token).digest("hex");
  const record=db.prepare("SELECT * FROM merchant_sessions WHERE token_hash=?").get(tokenHash);
  assert.equal(record?.merchant_id,first.id);
  const fresh=await request("/api/auth/session","GET",undefined,a.cookie);
  assert.equal(fresh.status,200);
  assert.equal((await fresh.json() as {merchantId:string}).merchantId,first.id);
  const loggedOut=await request("/api/auth/logout","POST",{},a.cookie,a.session.csrfToken);
  assert.equal(loggedOut.status,200);
  assert.equal((await request("/api/auth/session","GET",undefined,a.cookie)).status,401);
  assert.equal((await request("/api/auth/session","GET",undefined,b.cookie)).status,200);
  db.prepare("UPDATE merchant_sessions SET last_seen=? WHERE merchant_id=?").run(Date.now()-31*60_000,second.id);
  assert.equal((await request("/api/auth/session","GET",undefined,b.cookie)).status,401);
  const auditRows=db.prepare("SELECT action,outcome,merchant_id FROM merchant_audit").all();
  assert.ok(auditRows.some(r=>r.action==="session.login"&&r.outcome==="success"));
  assert.ok(auditRows.some(r=>r.action==="session.logout"&&r.outcome==="success"));
  assert.throws(()=>db.prepare("DELETE FROM merchant_audit").run(),/append-only/);
  db.close();
  for(let i=0;i<8;i++)assert.equal((await request("/api/auth/login","POST",{email:"limited@example.test",password:"bad"})).status,401);
  assert.equal((await request("/api/auth/login","POST",{email:"limited@example.test",password:"bad"})).status,429);
});

test("system poll cannot release an authenticated transaction and cross-merchant evidence is rejected",()=>{
  const merchants=auth.listMerchantContexts();
  assert.equal(merchants.length,2);
  const source=Keypair.fromSecret(merchants[0].merchantSecret).publicKey();
  const target=Keypair.fromSecret(merchants[0].anchorSecret).publicKey();
  const terms={source,recipient:target,amount:"1",asset:"XLM",memo:"x",memoType:"text",hash:"hash",expiresAt:new Date(Date.now()+60000).toISOString(),revision:"rev"};
  const op: import("../src/financial.ts").FinancialOperation={id:"op",kind:"refund",state:"review",terms,history:[]};
  assert.throws(()=>ctx.runWithMerchant(merchants[0],()=>financial.release(op,terms,"rev")),/authenticated merchant/);
  ctx.runWithMerchant({...merchants[0],sessionId:"session-test",principalId:merchants[0].id,role:"owner",permissions:["financial.approve"],mfaAt:Date.now()},()=>financial.release(op,terms,"rev",new Date(Date.now()-1000)));
  assert.equal(ctx.runWithMerchant(merchants[0],()=>financial.approvedLedger(op,"hash",new Date().toISOString())),true);
  assert.equal(ctx.runWithMerchant(merchants[1],()=>financial.approvedLedger(op,"hash",new Date().toISOString())),false);
  const secret=ctx.runWithMerchant(merchants[0],()=>auth.sealProviderSecret("test-bearer-value","operation","token"));
  assert.ok(secret.startsWith("sealed:v1:"));assert.ok(!secret.includes("test-bearer-value"));
  assert.equal(ctx.runWithMerchant(merchants[0],()=>auth.openProviderSecret(secret,"operation","token")),"test-bearer-value");
  assert.throws(()=>ctx.runWithMerchant(merchants[1],()=>auth.openProviderSecret(secret,"operation","token")));
  assert.throws(()=>ctx.runWithMerchant(merchants[0],()=>auth.openProviderSecret(secret,"another-operation","token")));
  assert.throws(()=>ctx.runWithMerchant(merchants[0],()=>auth.openProviderSecret("plaintext","operation","token")),/Legacy/);
  const legacy={...op,authorization:{...op.authorization!,merchantId:undefined}};
  assert.equal(ctx.runWithMerchant(merchants[0],()=>financial.approvedLedger(legacy,"hash",new Date().toISOString())),false);
});

test("operator disable and password reset revoke sessions; enable does not resurrect",async()=>{
  const first=await auth.provisionMerchant({email:"reset@example.test",password:pass});
  enroll(first.email);
  const a=await signIn(first.email);
  await auth.administerMerchant(first.email,"disable");
  assert.equal((await request("/api/auth/session","GET",undefined,a.cookie)).status,401);
  assert.equal((await request("/api/auth/login","POST",{email:first.email,password:pass})).status,401);
  await auth.administerMerchant(first.email,"enable");
  assert.equal((await request("/api/auth/session","GET",undefined,a.cookie)).status,401);
  const b=await signIn(first.email);
  await auth.administerMerchant(first.email,"reset-password","different-long-test-password");
  assert.equal((await request("/api/auth/session","GET",undefined,b.cookie)).status,401);
  assert.equal((await request("/api/auth/login","POST",{email:first.email,password:pass})).status,401);
  await signIn(first.email,"different-long-test-password");
});
