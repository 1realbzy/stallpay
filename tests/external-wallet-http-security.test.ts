import assert from "node:assert/strict";
import {test} from "node:test";
import {spawn} from "node:child_process";
import {mkdtemp,rm,writeFile} from "node:fs/promises";
import {randomBytes,randomUUID} from "node:crypto";
import {tmpdir} from "node:os";
import path from "node:path";
import {Keypair,TransactionBuilder,Networks,Account,Asset,Operation} from "@stellar/stellar-sdk";

import {awaitFixtureHealth,stopFixture} from "./http-fixture.ts";

test("external wallet HTTP challenge, replay, separation and envelope release boundaries",{timeout:75000},async()=>{
 const dir=await mkdtemp(path.join(tmpdir(),"stallpay-external-http-"));
 const fixtureNow=Date.now();
 const audit=randomBytes(32).toString("base64"),master=randomBytes(32).toString("base64"),password="isolated-"+randomBytes(18).toString("hex");
 Object.assign(process.env,{STALLPAY_DATA_DIR:dir,STALLPAY_AUDIT_KEY:audit,STALLPAY_MASTER_KEY:master,PORT:"0",POLL_MS:"2147483647"});
 const {provisionMerchant,provisionStaff,enrollPrincipalMfa,configureStaff,listMerchantContexts}=await import("../src/merchantAuth.ts");
 const {totpCode}=await import("../src/mfa.ts");
 const {runWithMerchant}=await import("../src/merchantContext.ts");
 const {refreshCashout}=await import("../src/cashout.ts");
 const {loadStore}=await import("../src/store.ts");
 const wallet=Keypair.random();const owner=await provisionMerchant({email:"external-owner@example.invalid",password,merchantPublicKey:wallet.publicKey()});
 const maker=await provisionStaff({merchantId:owner.id,email:"maker@example.invalid",password,role:"clerk"});
 const second=await provisionStaff({merchantId:owner.id,email:"other-maker@example.invalid",password,role:"manager"});
 const approver=await provisionStaff({merchantId:owner.id,email:"approver@example.invalid",password,role:"approver"});
 const people=[owner,maker,second,approver];const mfa=Object.fromEntries(people.map(p=>[p.email,enrollPrincipalMfa({email:p.email}).secret]));
 const guard=path.join(dir,"guard.cjs");await writeFile(guard,`Date.now=()=>${fixtureNow};const net=require('node:net'),dns=require('node:dns');const ok=h=>['127.0.0.1','::1','localhost'].includes(h);const connect=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){const a=Array.isArray(args[0])?args[0]:args,o=a[0],h=typeof o==='object'&&o?(o.host||o.hostname||(o.path?'':'localhost')):typeof o==='number'?(typeof a[1]==='string'?a[1]:'localhost'):'';if(!ok(h))throw Error('external sockets disabled');return connect.apply(this,args)};const lookup=dns.lookup;dns.lookup=function(h,...a){if(!ok(h))throw Error('external DNS disabled');return lookup.call(this,h,...a)};`);
 const child=spawn(process.execPath,["--import","tsx","src/index.ts"],{env:{PATH:process.env.PATH,HOME:dir,STALLPAY_DATA_DIR:dir,STALLPAY_AUDIT_KEY:audit,STALLPAY_MASTER_KEY:master,PORT:"0",POLL_MS:"2147483647",NODE_OPTIONS:`--require=${guard}`},stdio:["ignore","pipe","pipe"]});let out="";child.stdout.on("data",d=>out+=d);child.stderr.on("data",d=>out+=d);
 try{
  const base=await awaitFixtureHealth(child,()=>out);
  type Session={cookie:string;csrf:string;principalId:string};
  const call=(s:Session|undefined,route:string,method="GET",body?:unknown,extra:Record<string,string>={})=>fetch(base+route,{signal:AbortSignal.timeout(8000),method,headers:{...(s?{cookie:s.cookie,"x-csrf-token":s.csrf}:{}),...(method!=="GET"?{origin:base,"content-type":"application/json"}:{}),...extra},...(method!=="GET"?{body:JSON.stringify(body??{})}:{})});
  const login=async(email:string)=>{const r=await call(undefined,"/api/auth/login","POST",{email,password,otp:totpCode(mfa[email],fixtureNow)});assert.equal(r.status,200);const j=await r.json();return {cookie:r.headers.get("set-cookie")!.split(";")[0],csrf:j.csrfToken,principalId:j.principalId} as Session;};
  const [o,m,s,a]=await Promise.all(people.map(p=>login(p.email)));
  assert.equal((await call(a,"/api/cashouts/challenge","POST",{anchor:"mock"})).status,403);
  assert.equal((await call(m,`/mock-anchor/auth?account=${wallet.publicKey()}`)).status,403);
  const ch=await call(o,"/api/cashouts/challenge","POST",{anchor:"mock"});assert.equal(ch.status,200);const c=await ch.json();
  const parsed=TransactionBuilder.fromXDR(c.challengeXdr,Networks.TESTNET);parsed.sign(wallet);
  const body={anchor:"mock",amount:"2",signedChallenge:parsed.toXDR(),challengeBinding:c.challengeBinding};
  const post=(u:Session,b:unknown,key:string)=>call(u,"/api/cashouts","POST",b,{"Idempotency-Key":key});
  assert.equal((await post(s,body,randomUUID())).status,400,"challenge bound to original principal/session");
  assert.equal((await post(o,{...body,signedChallenge:c.challengeXdr},randomUUID())).status,400,"unsigned challenge denied");
  const key=randomUUID();const start=await post(o,body,key);assert.equal(start.status,201,await start.clone().text());const record=(await start.json()).cashout;assert.ok(record.interactiveUrl);assert.equal(record.token,undefined);
  const repeat=await post(o,body,key);assert.equal(repeat.status,201);assert.equal((await repeat.json()).cashout.id,record.id);
  assert.equal((await post(o,body,randomUUID())).status,400,"signed challenge cannot create second operation");
  const formUrl=new URL(record.interactiveUrl),formPath=formUrl.pathname+formUrl.search;assert.equal(formUrl.origin,base);
  assert.equal((await call(s,formPath)).status,403);assert.equal((await call(m,formPath)).status,403);assert.equal((await call(o,formPath)).status,200);
  const form={id:record.anchorTxId,amount:"2",momoNetwork:"MTN MoMo",momoNumber:"0240000000"};
  assert.equal((await call(s,"/mock-anchor/sep24/webapp/submit","POST",form)).status,403);assert.equal((await call(o,"/mock-anchor/sep24/webapp/submit","POST",form)).status,200);
  // Synthetic sequence only, no ledger operation, no external provider calls.
  const ctx={...listMerchantContexts().find(v=>v.id===owner.id)!,origin:base};await runWithMerchant(ctx,()=>refreshCashout(record.id,{sequence:async()=>"10"}));
  const get=async(u:Session)=>{const r=await call(u,"/api/cashouts");assert.equal(r.status,200);return (await r.json()).cashouts.find((v:{id:string})=>v.id===record.id);};
  const draft=await get(o);assert.equal(draft.paymentPlan.xdr,null);const rev=draft.approval.revision;
  assert.equal((await call(m,`/api/cashouts/${record.id}/approve`,"POST",{revision:rev})).status,403);const self=await call(o,`/api/cashouts/${record.id}/approve`,"POST",{revision:rev});assert.equal(self.status,400);assert.match((await self.json()).error,/different authenticated preparer and approver/);
  assert.equal((await call(a,`/api/cashouts/${record.id}/approve`,"POST",{revision:"0".repeat(64)})).status,400);
  const approval=await call(a,`/api/cashouts/${record.id}/approve`,"POST",{revision:rev});assert.equal(approval.status,200,await approval.clone().text());assert.ok((await approval.json()).cashout.paymentPlan.xdr);
  assert.equal((await get(o)).paymentPlan.xdr,null,"another approver cannot retrieve released envelope");assert.equal((await get(m)).paymentPlan.xdr,null);assert.ok((await get(a)).paymentPlan.xdr);
  const dashboard=await call(o,"/api/dashboard");assert.equal(dashboard.status,200);assert.ok(!JSON.stringify(await dashboard.json()).includes((await get(a)).paymentPlan.xdr));
  assert.equal((await call(a,`/api/cashouts/${record.id}/approve`,"POST",{revision:rev})).status,400);
  const saved=await runWithMerchant(ctx,loadStore);const op=saved.financialOperations!.find(v=>v.resourceId===record.id)!;assert.equal(op.preparation?.principalId,o.principalId);assert.equal(op.authorization?.principalId,approver.id);
  configureStaff({email:approver.email,role:"viewer"});assert.equal((await call(a,"/api/cashouts")).status,401);
  // Managed signing endpoint cannot sign a payment using this external wallet.
  const buyer=Keypair.random();const eligible=new TransactionBuilder(new Account(buyer.publicKey(),"12"),{fee:"100",networkPassphrase:Networks.TESTNET}).addOperation(Operation.payment({destination:wallet.publicKey(),asset:Asset.native(),amount:"1"})).setTimeout(60).build();eligible.sign(buyer);const deny=await call(o,"/api/fee-bump","POST",{xdr:eligible.toXDR()});assert.equal(deny.status,400);assert.match((await deny.json()).error,/unavailable for merchant-controlled wallets/);const invoice=await call(o,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}]}); assert.equal(invoice.status,201);const demo=await call(o,"/api/demo-pay","POST",{amount:"1",memo:(await invoice.json()).invoice.memo});assert.equal(demo.status,400);assert.match((await demo.json()).error,/disabled|unavailable/i);
 }finally{await stopFixture(child);await rm(dir,{recursive:true,force:true});}
});
