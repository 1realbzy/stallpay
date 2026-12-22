import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes,randomUUID,scryptSync,createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import express from "express";
import { once } from "node:events";

test("existing owner migration retains identity and wallet, revokes password-only sessions, and requires explicit MFA enrollment",async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),"stallpay-auth-migrate-"));
 process.env.STALLPAY_DATA_DIR=dir;
 process.env.STALLPAY_MASTER_KEY=randomBytes(32).toString("base64");
 process.env.STALLPAY_AUDIT_KEY=randomBytes(32).toString("base64");
 const {openDatabase,withImmediateTransaction}=await import("../src/database.ts");
 const {initializeKeyring,encryptSecret}=await import("../src/keyring.ts");
 const {appendIdentityAudit,verifyAuditIntegrity}=await import("../src/auditIntegrity.ts");
 const {initializeMerchantAuth,enrollPrincipalMfa,login,requireMerchant,sessionInfo}=await import("../src/merchantAuth.ts");
 const {totpCode}=await import("../src/mfa.ts");
 const id=randomUUID(),email="legacy-owner@example.invalid",pass="isolated-migration-password-"+randomBytes(8).toString("hex");
 const salt=randomBytes(16),digest=scryptSync(pass,salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString("hex");
 const keys=[Keypair.random(),Keypair.random(),Keypair.random()],slots=["merchant","buyer","anchor"];
 const oldToken=randomBytes(32).toString("base64url"),oldHash=createHash("sha256").update(oldToken).digest("hex"),now=Date.now();
 const c=openDatabase();
 try{
  initializeKeyring(c);
  withImmediateTransaction(c,()=>{
   c.exec("CREATE TABLE merchant_accounts(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,salt TEXT NOT NULL,merchant_key TEXT NOT NULL,buyer_key TEXT NOT NULL,anchor_key TEXT NOT NULL,merchant_public TEXT NOT NULL UNIQUE,buyer_public TEXT NOT NULL UNIQUE,anchor_public TEXT NOT NULL UNIQUE,disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN(0,1)),created_at INTEGER NOT NULL) STRICT; CREATE TABLE merchant_sessions(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,merchant_id TEXT NOT NULL REFERENCES merchant_accounts(id),created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,revoked_at INTEGER) STRICT;");
   c.prepare("INSERT INTO merchant_accounts VALUES(?,?,?,?,?,?,?,?,?,?,0,?)").run(id,email,digest,salt.toString("hex"),...keys.map((k,i)=>encryptSecret(k.secret(),id,slots[i])),...keys.map(k=>k.publicKey()),now);
   c.prepare("INSERT INTO merchant_sessions VALUES(?,?,?,?,?,NULL)").run(randomUUID(),oldHash,id,now,now);
   appendIdentityAudit(c,"legacy-auth-fixture");
  });
 }finally{c.close();}
 initializeMerchantAuth();
 const verified=openDatabase();
 try{
  verifyAuditIntegrity(verified);
  const owner=verified.prepare("SELECT id,merchant_id,email,role,password_hash,totp_secret FROM merchant_principals").get();
  assert.equal(owner?.id,id);assert.equal(owner?.merchant_id,id);assert.equal(owner?.email,email);assert.equal(owner?.role,"owner");assert.equal(owner?.password_hash,digest);assert.equal(owner?.totp_secret,null);
  assert.ok(verified.prepare("SELECT revoked_at FROM merchant_sessions WHERE token_hash=?").get(oldHash)?.revoked_at);
 }finally{verified.close();}
 const app=express();app.use(express.json());app.post("/api/auth/login",login);app.use(requireMerchant);app.get("/api/auth/session",(_req,res)=>sessionInfo(res));
 const server=app.listen(0,"127.0.0.1");await once(server,"listening");const base="http://127.0.0.1:"+(server.address() as {port:number}).port;
 try{
  assert.equal((await fetch(base+"/api/auth/session",{headers:{cookie:"stallpay_session="+oldToken}})).status,401);
  const attempt=(otp?:string)=>fetch(base+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email,password:pass,otp})});
  assert.equal((await attempt()).status,401);
  const enrollment=enrollPrincipalMfa({email});
  const accepted=await attempt(totpCode(enrollment.secret));
  assert.equal(accepted.status,200);
  const result=await accepted.json() as {merchantId:string,principalId:string,merchantPublicKey:string};
  assert.equal(result.merchantId,id);assert.equal(result.principalId,id);assert.equal(result.merchantPublicKey,keys[0].publicKey());
 }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});}
});
