import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const cwd=path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
async function takePort(){
  const s=net.createServer().listen(0,"127.0.0.1"); await once(s,"listening");
  const port=(s.address() as {port:number}).port; await new Promise<void>((r,j)=>s.close(e=>e?j(e):r()));return port;
}
test("merchant HTTP sessions isolate real fixture records, exact approvals, forms and audit identities", {timeout:60000}, async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),"stallpay-http-auth-"));
  const port=await takePort(), base=`http://127.0.0.1:${port}`;
  process.env.STALLPAY_DATA_DIR=dir;process.env.STALLPAY_MASTER_KEY=randomBytes(32).toString("base64");
  process.env.STALLPAY_AUDIT_KEY=randomBytes(32).toString("base64");
  process.env.PORT=String(port);process.env.PUBLIC_URL=base;process.env.POLL_MS="2147483647";
  const {provisionMerchant,provisionStaff,configureStaff,enrollPrincipalMfa}=await import("../src/merchantAuth.ts");
  const {totpCode}=await import("../src/mfa.ts");
  const mfa=new Map<string,{secret:string,next:number}>();
  const enroll=(email:string)=>mfa.set(email,{secret:enrollPrincipalMfa({email}).secret,next:-1});
  const otp=async(email:string)=>{const remaining=30_000-Date.now()%30_000;if(remaining<5000)await pause(remaining+100);const m=mfa.get(email)!;return totpCode(m.secret,Date.now()+30_000*m.next++);};
  const {runWithMerchant}=await import("../src/merchantContext.ts");
  const {loadStore,updateStore}=await import("../src/store.ts");
  const {refreshCashout}=await import("../src/cashout.ts");
  const {loadMockAnchor,saveMockAnchor,receivePayment,completeDuePayouts}=await import("../src/mockAnchor.ts");
  const {transactionTerms}=await import("../src/financial.ts");
  const {buildUnsignedRefund}=await import("../src/stellar.ts");
  const {assetKey}=await import("../src/assets.ts");
  const {DatabaseSync}=await import("node:sqlite");
  const {readDomain,writeDomain}=await import("../src/database.ts");
  const keys=()=>({merchantSecret:Keypair.random().secret(),buyerSecret:Keypair.random().secret(),anchorSecret:Keypair.random().secret()});
  const ka=keys(),kb=keys(), password="only-isolated-"+randomBytes(12).toString("hex");
  const a=await provisionMerchant({email:"merchant-a@example.invalid",password,keys:ka});
  const b=await provisionMerchant({email:"merchant-b@example.invalid",password,keys:kb});
  enroll(a.email);enroll(b.email);
  const viewer=await provisionStaff({merchantId:a.id,email:"viewer-a@example.invalid",password,role:"viewer"});
  const clerk=await provisionStaff({merchantId:a.id,email:"clerk-a@example.invalid",password,role:"clerk"});
  const approver=await provisionStaff({merchantId:a.id,email:"approver-a@example.invalid",password,role:"approver"});
  enroll(viewer.email);enroll(clerk.email);enroll(approver.email);
  const contexts={a:{id:a.id,...ka,origin:base},b:{id:b.id,...kb,origin:base}};
  assert.notEqual(a.merchantPublicKey,b.merchantPublicKey);
  // An existing unscoped SQLite ledger cannot be silently attached to a new
  // login, and a registered local-demo cannot be opened as an unscoped CLI.
  const legacyKeys=keys(), snapshot=readDomain("store","local-demo");
  writeDomain("store",snapshot.version,{},[{kind:"invoices",id:"legacy-test",value:{id:"legacy-test"}}],"local-demo");
  await assert.rejects(provisionMerchant({email:"legacy@example.invalid",password,legacy:true,keys:legacyKeys}),/existing unscoped SQLite ledger/);
  const local=readDomain("store","local-demo");
  writeDomain("store",local.version,{},[],"local-demo"); // disposable fixture only
  const enrolled=await provisionMerchant({email:"legacy@example.invalid",password,legacy:true,keys:legacyKeys});
  enroll(enrolled.email);
  assert.equal(enrolled.id,"local-demo");
  assert.throws(()=>readDomain("store","local-demo"),/authenticated context/);
  assert.throws(()=>writeDomain("store",local.version+1,{},[],"local-demo"),/authenticated context/);
  assert.throws(()=>runWithMerchant(contexts.a,()=>readDomain("store",b.id)),/scope mismatch/);
  // Prevent the application process from reaching Horizon, a faucet, LLM or
  // any external host. Fixture ledger results are injected in this test only.
  const guard=path.join(dir,"loopback.cjs");
  await writeFile(guard,`const net=require('node:net'),dns=require('node:dns');const ok=h=>['127.0.0.1','::1','localhost'].includes(h);const c=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){const a=Array.isArray(args[0])?args[0]:args,o=a[0],h=typeof o==='object'&&o?(o.host||o.hostname||(o.path?'':'localhost')):typeof o==='number'?(typeof a[1]==='string'?a[1]:'localhost'):'';if(!ok(h))throw Error('external socket disabled in test');return c.apply(this,args)};const l=dns.lookup;dns.lookup=function(h,...a){if(!ok(h))throw Error('external DNS disabled in test');return l.call(this,h,...a)};`);
  const env={PATH:process.env.PATH,HOME:dir,STALLPAY_DATA_DIR:dir,STALLPAY_MASTER_KEY:process.env.STALLPAY_MASTER_KEY,STALLPAY_AUDIT_KEY:process.env.STALLPAY_AUDIT_KEY,PORT:String(port),PUBLIC_URL:base,POLL_MS:"2147483647",NODE_OPTIONS:`--require=${guard}`};
  const child=spawn(process.execPath,["--import","tsx","src/index.ts"],{cwd,env,stdio:["ignore","pipe","pipe"]});
  let appOutput=""; child.stdout.on("data",v=>appOutput+=String(v)); child.stderr.on("data",v=>appOutput+=String(v));
  type Session={cookie:string;csrf:string;merchantId:string};
  try{
    for(let i=0;i<80;i++){
      try{if((await fetch(base+"/api/health")).ok)break;}catch{}
      if(child.exitCode!==null)throw Error("App exited: "+appOutput.slice(0,300));
      if(i===79)throw Error("App health unavailable");await pause(125);
    }
    async function login(email:string):Promise<Session>{
      const r=await fetch(base+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json",origin:base},body:JSON.stringify({email,password,otp:await otp(email)})});
      assert.equal(r.status,200);
      const set=r.headers.get("set-cookie")??"";assert.match(set,/HttpOnly/i);assert.match(set,/SameSite=Strict/i);assert.match(set,/Path=\//i);
      const j=await r.json();return {cookie:set.split(";")[0],csrf:j.csrfToken,merchantId:j.merchantId};
    }
    const call=(session:Session|undefined,url:string,method="GET",body?:unknown,extra:Record<string,string>={})=>fetch(base+url,{method,headers:{...(session?{cookie:session.cookie,"x-csrf-token":session.csrf}:{}),...(method!=="GET"?{"content-type":"application/json",origin:base}:{}),...extra},...(method!=="GET"?{body:JSON.stringify(body??{})}:{})});
    const unauth=["/api/dashboard","/api/invoices/no-such","/api/proofs","/api/cashouts","/mock-anchor/sep24/webapp?id=invalid"];
    for(const u of unauth)assert.equal((await call(undefined,u)).status,401,u);
    for(const u of ["/api/invoices","/api/cashouts","/api/cashouts/unknown/approve","/api/agent/proposals/unknown/approve","/api/demo-pay","/api/fee-bump"])
      assert.equal((await call(undefined,u,"POST")).status,401,u);
    const sa=await login("merchant-a@example.invalid"),sb=await login("merchant-b@example.invalid");
    const sv=await login(viewer.email),sc=await login(clerk.email),sr=await login(approver.email);
    assert.equal(sv.merchantId,a.id);assert.equal(sc.merchantId,a.id);assert.equal(sr.merchantId,a.id);
    assert.equal(sa.merchantId,a.id);assert.equal(sb.merchantId,b.id);
    const noCsrf=await call(sa,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}]},{"x-csrf-token":""});assert.equal(noCsrf.status,403);
    assert.equal((await call(sa,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}]},{"x-csrf-token":sb.csrf})).status,403);
    assert.equal((await call(sa,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}]},{origin:"https://untrusted.invalid"})).status,403);
    const invA=await call(sa,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}],note:"merchant-A-only"});
    assert.equal(invA.status,201);const invoice=(await invA.json()).invoice;
    const viewerInvoice=await call(sv,`/api/invoices/${invoice.id}`);assert.equal(viewerInvoice.status,200);
    assert.equal(viewerInvoice.headers.get("X-StallPay-Principal"),viewer.id);
    assert.equal((await call(sv,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}]})).status,403);
    assert.equal((await call(sv,"/api/staff")).status,403);
    const staff=(await (await call(sa,"/api/staff")).json()).staff;
    assert.equal(staff.length,4);assert.ok(staff.some((x:{id:string})=>x.id===viewer.id));assert.ok(!staff.some((x:{id:string})=>x.id===b.id));
    assert.equal((await call(sb,`/api/invoices/${invoice.id}`,"GET",undefined,{"x-merchant-id":a.id})).status,404);
    assert.equal((await call(sb,`/api/invoices/${invoice.memo}`)).status,404);
    const invB=await call(sb,"/api/invoices","POST",{items:[{productId:"pineapple",quantity:1}],note:"merchant-B-only",merchantId:a.id});
    assert.equal(invB.status,201);assert.notEqual((await invB.json()).invoice.id,invoice.id);
    const key="isolated-merchant-key-0001", post=(s:Session)=>call(s,"/api/cashouts","POST",{anchor:"mock",amount:"2"},{"Idempotency-Key":key});
    const responses=await Promise.all([post(sc),post(sb)]);
    assert.deepEqual(responses.map(r=>r.status),[201,201]);
    const [ca,cb]=await Promise.all(responses.map(r=>r.json().then(j=>j.cashout)));
    assert.notEqual(ca.id,cb.id);assert.notEqual(ca.anchorTxId,cb.anchorTxId);
    assert.equal(ca.account,a.merchantPublicKey);assert.equal(cb.account,b.merchantPublicKey);
    assert.equal(ca.token,undefined);assert.equal((await (await post(sa)).json()).cashout.id,ca.id);
    const bList=await (await call(sb,"/api/cashouts")).json();assert.deepEqual(bList.cashouts.map((r:{id:string})=>r.id),[cb.id]);
    const aForm=new URL(ca.interactiveUrl);assert.equal(aForm.origin,base);
    const viewerList=(await (await call(sv,"/api/cashouts")).json()).cashouts;
    assert.equal(viewerList[0].id,ca.id);assert.equal(viewerList[0].interactiveUrl,"");
    assert.equal((await call(sv,aForm.pathname+aForm.search)).status,403);
    assert.equal((await call(sr,aForm.pathname+aForm.search)).status,403);
    assert.equal((await call(sb,aForm.pathname+aForm.search)).status,404);
    assert.equal((await call(sa,aForm.pathname+aForm.search)).status,200);
    const form={id:ca.anchorTxId,amount:"2",momoNetwork:"MTN MoMo",momoNumber:"0240000000"};
    assert.ok((await call(sb,"/mock-anchor/sep24/webapp/submit","POST",form)).status>=400);
    assert.equal((await call(sc,"/mock-anchor/sep24/webapp/submit","POST",form)).status,200);
    await runWithMerchant(contexts.a,()=>refreshCashout(ca.id,{sequence:async()=>"12"}));
    const aList=await (await call(sa,"/api/cashouts")).json();
    const reviewed=aList.cashouts.find((r:{id:string})=>r.id===ca.id);const revision=reviewed.approval.revision;
    assert.equal(reviewed.paymentPlan.xdr,null);
    assert.ok((await call(sb,`/api/cashouts/${ca.id}/approve`,"POST",{revision,merchantId:a.id})).status>=400);
    assert.ok((await call(sb,`/api/cashouts/${ca.id}/refresh`,"POST")).status>=400);
    assert.ok((await call(sa,`/api/cashouts/${ca.id}/approve`,"POST",{revision:"a".repeat(64)})).status>=400);
    assert.equal((await call(sc,`/api/cashouts/${ca.id}/approve`,"POST",{revision})).status,403);
    const both=await Promise.all([call(sr,`/api/cashouts/${ca.id}/approve`,"POST",{revision}),call(sr,`/api/cashouts/${ca.id}/approve`,"POST",{revision})]);
    assert.equal(both.filter(r=>r.ok).length,1);
    const storeA=await runWithMerchant(contexts.a,loadStore);
    const op=storeA.financialOperations!.find(o=>o.resourceId===ca.id)!;
    assert.equal(op.authorization?.merchantId,a.id);assert.equal(op.authorization?.actor,"authenticated-merchant");assert.ok(op.authorization?.sessionId);
    assert.equal(op.authorization?.principalId,approver.id);assert.equal(op.authorization?.principalRole,"approver");assert.ok(op.authorization?.mfaAt);
    const releasedForClerk=(await (await call(sc,"/api/cashouts")).json()).cashouts[0];
    const releasedForApprover=(await (await call(sr,"/api/cashouts")).json()).cashouts[0];
    assert.equal(releasedForClerk.paymentPlan.xdr,null);assert.ok(releasedForApprover.paymentPlan.xdr);
    configureStaff({email:clerk.email,role:"viewer"});
    assert.equal((await call(sc,"/api/auth/session")).status,401);
    const changed=await login(clerk.email);
    assert.equal((await call(changed,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}]})).status,403);
    const terms=op.terms!;
    await runWithMerchant(contexts.a,async()=>{
      const mock=await loadMockAnchor();assert.ok(receivePayment(mock,{hash:terms.hash,memo:terms.memo,asset:assetKey("USDC"),amount:terms.amount,from:terms.source}));
      completeDuePayouts(mock,0);await saveMockAnchor(mock);
      const ledger=async()=>({memo:terms.memo,memoType:"text" as const,to:terms.recipient,asset:terms.asset,amount:terms.amount,closedAt:new Date(Date.parse(op.authorization!.approvedAt)+1000).toISOString()});
      assert.equal((await refreshCashout(ca.id,{ledger})).status,"completed");
    });
    assert.equal((await (await call(sa,"/api/cashouts")).json()).cashouts[0].status,"completed");
    const proofsB=await (await call(sb,"/api/proofs")).json();assert.ok(!JSON.stringify(proofsB).includes(ca.anchorTxId));
    // Real refund proposal fixture with independently prepared exact envelope.
    const rid=randomUUID(),oid=randomUUID(), payer=Keypair.fromSecret(ka.buyerSecret).publicKey();
    await runWithMerchant(contexts.a,()=>updateStore(s=>{
      const i=s.invoices.find(v=>v.id===invoice.id)!;i.paidXlm="1.25";i.status="overpaid";
      const paymentId=randomUUID();i.paymentIds.push(paymentId);
      s.payments.push({id:paymentId,pagingToken:"7",transactionHash:"8".repeat(64),from:payer,to:a.merchantPublicKey,asset:"XLM",amount:"1.25",memo:i.memo,createdAt:new Date().toISOString(),match:"overpaid",invoiceId:i.id});
      const refund=buildUnsignedRefund({sourcePublicKey:a.merchantPublicKey,sequence:"20",destination:payer,amount:"0.25",asset:"XLM",memo:"RF-"+i.memo});
      const terms=transactionTerms({xdr:refund.xdr!,source:a.merchantPublicKey,recipient:payer,amount:"0.25",asset:"XLM",memo:refund.memo,memoType:"text",scope:rid});
      s.proposals.push({id:rid,createdAt:new Date().toISOString(),kind:"money",type:"propose_refund",status:"pending",invoiceId:i.id,paymentId,fingerprint:"isolated-refund",reason:"Synthetic fixture",decidedBy:"rules",requiresApproval:true,refund,operationId:oid,approvalRevision:terms.revision,approvalExpiresAt:terms.expiresAt});
      s.financialOperations!.push({id:oid,kind:"refund",resourceId:rid,state:"review",terms,history:[]});
    }));
    const rf=(await runWithMerchant(contexts.a,loadStore)).financialOperations!.find(o=>o.id===oid)!;
    assert.ok((await call(sb,`/api/agent/proposals/${rid}/approve`,"POST",{revision:rf.terms!.revision})).status>=400);
    assert.ok((await call(sb,`/api/agent/proposals/${rid}/reject`,"POST",{reason:"cross tenant"})).status>=400);
    assert.equal((await call(sv,`/api/agent/proposals/${rid}/approve`,"POST",{revision:rf.terms!.revision})).status,403);
    const appr=await call(sr,`/api/agent/proposals/${rid}/approve`,"POST",{revision:rf.terms!.revision});
    assert.equal(appr.status,200,await appr.clone().text());assert.equal((await appr.json()).proposal.status,"approved");
    const refundOp=(await runWithMerchant(contexts.a,loadStore)).financialOperations!.find(o=>o.id===oid)!;
    assert.equal(refundOp.authorization?.merchantId,a.id);assert.equal(refundOp.authorization?.principalId,approver.id);
    const viewerDashboard=await (await call(sv,"/api/dashboard")).json();assert.ok(!JSON.stringify(viewerDashboard).includes((await runWithMerchant(contexts.a,loadStore)).proposals.find(p=>p.id===rid)!.refund!.xdr!));
    const dashboardB=await (await call(sb,"/api/dashboard")).json();assert.ok(!JSON.stringify(dashboardB).includes("merchant-A-only"));assert.ok(!JSON.stringify(dashboardB).includes(rid));
    assert.ok(!(await runWithMerchant(contexts.b,loadStore)).financialOperations!.some(o=>o.id===oid));
    // Wrong and missing identities get identical login errors; repeated abuse is throttled.
    const wrong=async(email:string)=>fetch(base+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json",origin:base},body:JSON.stringify({email,password:"wrong-test-credential"})});
    const [x,y]=await Promise.all([wrong("merchant-b@example.invalid"),wrong("not-a-merchant@example.invalid")]);assert.equal(x.status,401);assert.equal(y.status,401);assert.deepEqual(await x.json(),await y.json());
    let limited=false;for(let k=0;k<9;k++){const r=await wrong("not-a-merchant@example.invalid");if(r.status===429){limited=true;break}}assert.ok(limited);
    // Invalid CSRF requests count against the authenticated financial bucket.
    let csrfLimited=false;
    for(let attempts=0;attempts<23;attempts++){
      const r=await call(sa,"/api/cashouts","POST",{anchor:"mock",amount:"2"},{"x-csrf-token":""});
      if(r.status===429){assert.equal(r.headers.get("retry-after"),"60");csrfLimited=true;break}
      assert.equal(r.status,403);
    }
    assert.ok(csrfLimited);
    assert.equal((await call(sb,"/api/auth/session")).status,200);
    assert.equal((await call(sa,"/api/auth/logout","POST")).status,200);
    assert.equal((await call(sa,"/api/auth/session")).status,401);
    assert.equal((await call(sb,"/api/auth/session")).status,200);
    const db=new DatabaseSync(path.join(dir,"stallpay.sqlite"));
    try{
      const audits=db.prepare("SELECT merchant_id, action, outcome FROM merchant_audit").all();
      assert.ok(audits.some(r=>r.merchant_id===a.id&&String(r.action).includes("approve")));
      assert.ok(audits.some(r=>r.merchant_id===b.id&&String(r.action).includes("approve")));
      assert.ok(!JSON.stringify(audits).includes(password));
      assert.throws(()=>db.exec("DELETE FROM merchant_audit"),/append-only/);
      const keyRows=db.prepare("SELECT merchant_key,buyer_key,anchor_key FROM merchant_accounts").all();assert.ok(!JSON.stringify(keyRows).includes(ka.merchantSecret));
      const tokens=db.prepare("SELECT token_hash FROM merchant_sessions").all();assert.ok(!JSON.stringify(tokens).includes(sb.cookie.split("=")[1]));
    }finally{db.close()}
  }finally{
    if(child.exitCode===null){child.kill("SIGTERM");await Promise.race([once(child,"exit"),pause(3000)]);if(child.exitCode===null)child.kill("SIGKILL")}
    await rm(dir,{recursive:true,force:true});
  }
});
