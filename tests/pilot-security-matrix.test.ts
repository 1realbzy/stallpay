import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";

const cwd=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms));
const zapPort=process.env.STALLPAY_SECURITY_ZAP_PORT;
async function freePort(){const s=net.createServer().listen(0,"127.0.0.1");await once(s,"listening");const p=(s.address() as net.AddressInfo).port;await new Promise<void>(r=>s.close(()=>r()));return p;}
// Optional ZAP proxy records only disposable fixture requests. Login itself is
// direct; never proxy or log actual passwords or enrolment codes.
async function request(url:string,init:RequestInit={},proxy=true):Promise<Response>{
  if(!zapPort||!proxy)return fetch(url,init);
  assert.match(zapPort,/^\d+$/);
  const dest=new URL(url);assert.equal(dest.hostname,"127.0.0.1");
  return new Promise((resolve,reject)=>{
    const body=typeof init.body==="string"?init.body:undefined;
    const req=http.request({host:"127.0.0.1",port:Number(zapPort),path:url,method:init.method??"GET",headers:{...Object.fromEntries(new Headers(init.headers)),host:dest.host,...(body?{"content-length":Buffer.byteLength(body)}:{})}},res=>{
      const chunks:Buffer[]=[];res.on("data",c=>chunks.push(Buffer.from(c)));res.on("end",()=>{
        const headers=new Headers();for(const [k,v] of Object.entries(res.headers))if(v!==undefined)for(const item of Array.isArray(v)?v:[v])headers.append(k,item);
        resolve(new Response([204,304].includes(res.statusCode!)?null:Buffer.concat(chunks),{status:res.statusCode!,headers}));
      });
    });req.on("error",reject);req.setTimeout(15000,()=>req.destroy(new Error("Isolated proxy request timed out")));req.end(body);
  });
}

test("isolated pilot authorization matrix, malformed requests, and optional authenticated scanner",{timeout:240000},async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),"stallpay-pilot-security-"));
  const port=await freePort(),base=`http://127.0.0.1:${port}`;
  const master=randomBytes(32).toString("base64"),audit=randomBytes(32).toString("base64");
  Object.assign(process.env,{STALLPAY_DATA_DIR:dir,STALLPAY_MASTER_KEY:master,STALLPAY_AUDIT_KEY:audit,PORT:String(port),PUBLIC_URL:base,POLL_MS:"2147483647"});
  const {provisionMerchant,provisionStaff,enrollPrincipalMfa}=await import("../src/merchantAuth.ts");
  const {totpCode}=await import("../src/mfa.ts");
  const password="isolated-only-"+randomBytes(18).toString("hex");
  const roles=["owner","manager","clerk","approver","viewer"] as const;
  const fixtures:{role:typeof roles[number];owner:{id:string;email:string};email:string;secret:string;keys:{merchantSecret:string;buyerSecret:string;anchorSecret:string}}[]=[];
  for(const role of roles){
    const keys={merchantSecret:Keypair.random().secret(),buyerSecret:Keypair.random().secret(),anchorSecret:Keypair.random().secret()};
    const owner=await provisionMerchant({email:`owner-${role}@example.invalid`,password,keys});
    const email=role==="owner"?owner.email:`staff-${role}@example.invalid`;
    if(role!=="owner")await provisionStaff({merchantId:owner.id,email,password,role});
    const {secret}=await enrollPrincipalMfa({email});fixtures.push({role,owner,email,secret,keys});
  }
  // Enforce loopback at the application socket/DNS boundary. This is not an
  // OS sandbox; the app child receives no LLM or external provider secrets.
  const guard=path.join(dir,"loopback.cjs");
  await writeFile(guard,`const net=require('node:net'),dns=require('node:dns');const ok=h=>['127.0.0.1','::1','localhost'].includes(h);const c=net.Socket.prototype.connect;net.Socket.prototype.connect=function(...args){const a=Array.isArray(args[0])?args[0]:args,o=a[0],h=typeof o==='object'&&o?(o.host||o.hostname||(o.path?'':'localhost')):typeof o==='number'?(typeof a[1]==='string'?a[1]:'localhost'):'';if(!ok(h))throw Error('external socket disabled in test');return c.apply(this,args)};const l=dns.lookup;dns.lookup=function(h,...a){if(!ok(h))throw Error('external DNS disabled in test');return l.call(this,h,...a)};`);
  const env={PATH:process.env.PATH,HOME:dir,STALLPAY_DATA_DIR:dir,STALLPAY_MASTER_KEY:master,STALLPAY_AUDIT_KEY:audit,PORT:String(port),PUBLIC_URL:base,POLL_MS:"2147483647",NODE_OPTIONS:`--require=${guard}`};
  const child=spawn(process.execPath,["--import","tsx","src/index.ts"],{cwd,env,stdio:["ignore","pipe","pipe"]});
  let startup="";child.stdout.on("data",v=>startup+=String(v));child.stderr.on("data",v=>startup+=String(v));
  const observations:{role:string;method:string;route:string;status:number}[]=[];
  try{
    for(let i=0;i<100;i++){try{if((await fetch(base+"/api/health")).ok)break;}catch{}if(child.exitCode!==null||i===99)throw Error("Isolated app failed startup: "+startup.slice(0,300));await pause(100);}
    const sessions:Record<string,{cookie:string;csrf:string;merchant:string}>={};
    const api=async(component:string,kind:string,op:string,args:Record<string,string>={})=>{
      assert.ok(zapPort);const res=await fetch(`http://127.0.0.1:${zapPort}/JSON/${component}/${kind}/${op}/?`+new URLSearchParams(args));assert.equal(res.status,200,`ZAP ${component}/${op} HTTP ${res.status}`);return res.json();
    };
    let contextId:string|undefined;
    if(zapPort){
      const context=await api("context","action","newContext",{contextName:"StallPay isolated"});contextId=context.contextId;assert.ok(contextId);
      const inContext=await api("context","action","includeInContext",{contextName:"StallPay isolated",regex:`http://127\\.0\\.0\\.1:${port}/.*`});assert.equal(inContext.Result,"OK");
      const scoped=await api("context","action","setContextInScope",{contextName:"StallPay isolated",booleanInScope:"true"});assert.equal(scoped.Result,"OK");
    }
    for(const f of fixtures){
      const r=await request(base+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json",origin:base},body:JSON.stringify({email:f.email,password,otp:totpCode(f.secret)})},false);
      assert.equal(r.status,200,`${f.role} login`); const j=await r.json();assert.equal(j.merchantId,f.owner.id);
      const cookie=r.headers.get("set-cookie")!;assert.match(cookie,/HttpOnly/i);assert.match(cookie,/SameSite=Strict/i);
      sessions[f.role]={cookie:cookie.split(";")[0],csrf:j.csrfToken,merchant:j.merchantId};
    }
    async function probe(role:string,route:string,method="GET",body?:unknown,extra:Record<string,string>={},raw?:string){
      const s=sessions[role];const response=await request(base+route,{method,headers:{...(s?{cookie:s.cookie,"x-csrf-token":s.csrf}:{}),...(method!=="GET"?{"content-type":"application/json",origin:base}:{}),...extra},...(method!=="GET"?{body:raw??JSON.stringify(body??{})}:{})});
      const txt=await response.clone().text();
      observations.push({role,method,route:route.replace(/\?.*/,""),status:response.status});
      assert.equal(response.headers.get("x-powered-by"),null);
      assert.match(response.headers.get("content-security-policy")??"",/frame-ancestors 'none'/);
      if(route.startsWith("/api/")||route.startsWith("/mock-anchor/"))assert.equal(response.headers.get("cache-control"),"no-store");
      assert.ok(!txt.includes(password));for(const f of fixtures)for(const k of Object.values(f.keys))assert.ok(!txt.includes(k),"wallet secret returned");
      return response;
    }
    const routeMatrix:[string,string,unknown,readonly string[]][]=[
      ["GET","/api/dashboard",undefined,roles], ["GET","/api/proofs",undefined,roles], ["GET","/api/cashouts",undefined,roles],
      ["GET","/api/invoices/nonexistent",undefined,roles], ["GET","/api/staff",undefined,["owner"]],
      ["POST","/api/parse",{text:"2 mangoes"},["owner","manager","clerk"]],
      ["POST","/api/invoices",{items:[]},["owner","manager","clerk"]],
      ["POST","/api/cashouts",{anchor:"seevcash",amount:"2"},["owner","manager","clerk"]],
      ["POST","/api/cashouts/nonexistent/refresh",{},["owner","manager","clerk","approver"]],
      ["POST","/api/cashouts/nonexistent/approve",{revision:"invalid"},["owner","approver"]],
      ["POST","/api/agent/proposals/nonexistent/approve",{revision:"invalid"},["owner","approver"]],
      ["POST","/api/agent/proposals/nonexistent/reject",{reason:"synthetic"},["owner","manager"]],
      ["POST","/api/agent/policy",{enabled:false},["owner","manager"]],
      ["POST","/api/agent/run",{},["owner","manager"]],
      ["POST","/api/sync",{},["owner","manager","clerk","approver"]],
      ["GET","/mock-anchor/sep24/webapp?id=nonexistent",undefined,["owner","manager","clerk"]],
      ["POST","/mock-anchor/sep24/webapp/submit",{id:"nonexistent"},["owner","manager","clerk"]],
      ["POST","/api/fee-bump",{xdr:"invalid"},["owner"]],
      ["POST","/api/demo-pay",{amount:"not-a-number"},["owner"]],
    ];
    for(const [method,route,body,allowed] of routeMatrix){
      const u=await probe("anonymous",route,method,body);assert.equal(u.status,401,`anonymous ${method} ${route}`);
      for(const role of roles){const r=await probe(role,route,method,body);if(allowed.includes(role)){assert.ok(![401,403,429].includes(r.status),`${role} ${method} ${route}: ${r.status}`);if(r.status>=500){assert.ok(["/api/sync","/api/agent/run"].includes(route),`unexpected server failure: ${role} ${route}`);assert.equal(r.status,503);assert.deepEqual(await r.json(),{error:"Testnet reconciliation is unavailable. Check recorded status before retrying."});}}else assert.equal(r.status,403,`${role} ${method} ${route}`);}
    }
    const inv=await probe("owner","/api/invoices","POST",{items:[{productId:"mango",quantity:1}],note:"isolated-only-A"});assert.equal(inv.status,201);const id=(await inv.json()).invoice.id;
    assert.equal((await probe("viewer",`/api/invoices/${id}`,"GET",undefined,{"x-merchant-id":sessions.owner.merchant})).status,404);
    assert.ok(!(await (await probe("viewer","/api/dashboard")).text()).includes("isolated-only-A"));
    assert.equal((await probe("owner","/api/invoices","POST",{items:[]},{"x-csrf-token":sessions.viewer.csrf})).status,403);
    assert.equal((await probe("owner","/api/invoices","POST",{items:[]},{origin:"https://malicious.invalid"})).status,403);
    assert.equal((await probe("owner","/api/invoices","POST",undefined,{},"{")).status,400);
    assert.equal((await probe("owner","/api/invoices","POST",undefined,{},JSON.stringify({x:"x".repeat(40000)}))).status,413);
    assert.equal((await probe("owner","/api/parse","POST",undefined,{"content-type":"text/plain"},"hello")).status,415);
    for(const p of ["/.env","/data/stallpay.sqlite","/src/merchantAuth.ts","/package-lock.json"])assert.ok([403,404].includes((await probe("owner",p)).status));
    // Direct authenticated probes cover the complete route matrix. Automated
    // active scans target read-only/non-financial routes, with real rate limits.
    if(zapPort){
      // Strict static loopback target allowlist plus nonrecursive scans. ZAP
      // Protected mode can reject an already recorded variant of an API path;
      // use standard mode while keeping explicit origin and context boundaries.
      await api("core","action","setMode",{mode:"standard"});
      await api("ascan","action","setOptionThreadPerHost",{Integer:"1"});
      // The scanner only receives synthetic sessions in this loopback test.
      const targets=["/api/health","/api/dashboard","/api/proofs","/api/cashouts","/api/parse"];
      // Seed owner-session messages immediately before scans. Restrict replacement
      // rules to the in-scope loopback origin and active scanner initiator.
      await probe("anonymous","/api/health");await probe("owner","/api/dashboard");await probe("owner","/api/proofs");await probe("owner","/api/cashouts");await probe("owner","/api/parse","POST",{text:"2 mangoes"});
      for(const [desc,header,replacement] of [["fixture-cookie","Cookie",sessions.owner.cookie],["fixture-csrf","X-CSRF-Token",sessions.owner.csrf]]){
        const result=await api("replacer","action","addRule",{description:desc,enabled:"true",matchType:"REQ_HEADER",matchRegex:"false",matchString:header,replacement,initiators:"2",url:`http://127\\.0\\.0\\.1:${port}/.*`});assert.equal(result.Result,"OK");
      }
      const scans:{target:string;id:string}[]=[],scanErrors:string[]=[];
      for(const target of targets){
        try{const r=await api("ascan","action","scan",{url:base+target,recurse:"false",inScopeOnly:"false",contextId:contextId!,...(target==="/api/parse"?{method:"POST",postData:JSON.stringify({text:"2 mangoes"})}:{method:"GET"})});if(r.scan!==undefined)scans.push({target,id:r.scan});else scanErrors.push(target);}
        catch{scanErrors.push(target);}
      }
      const deadline=Date.now()+135000;const progress:Record<string,string>={};
      do{for(const scan of scans)progress[scan.target]=(await api("ascan","view","status",{scanId:scan.id})).status;if(Object.values(progress).every(v=>v==="100"))break;await pause(1500);}while(Date.now()<deadline);
      for(const scan of scans)if(progress[scan.target]!=="100")await api("ascan","action","stop",{scanId:scan.id});
      let pending="";for(let i=0;i<30;i++){pending=(await api("pscan","view","recordsToScan")).recordsToScan;if(pending==="0")break;await pause(500);}
      for(const description of ["fixture-cookie","fixture-csrf"])await api("replacer","action","removeRule",{description});
      const alerts=(await api("core","view","alerts",{baseurl:base,start:"0",count:"1000"})).alerts as {risk:string;alert:string}[];
      const byRisk:Record<string,number>={},byName:Record<string,number>={};for(const x of alerts){byRisk[x.risk]=(byRisk[x.risk]??0)+1;byName[x.alert]=(byName[x.alert]??0)+1;}
      const messages=(await api("core","view","messages",{baseurl:base,start:"0",count:"1000"})).messages as {responseHeader?:string}[];
      const statusCounts:Record<string,number>={};for(const m of messages){const status=m.responseHeader?.match(/^HTTP\/\S+ (\d{3})/)?.[1]??"unknown";statusCounts[status]=(statusCounts[status]??0)+1;}
      console.log("PILOT_ZAP "+JSON.stringify({progress,scanErrors,pending,byRisk,byName,statusCounts}));
    }
    assert.equal((await probe("viewer","/api/auth/logout","POST")).status,200);
    assert.equal((await probe("viewer","/api/auth/session")).status,401);
    console.log("PILOT_HTTP "+JSON.stringify({probes:observations.length,statuses:observations.reduce<Record<string,number>>((acc,o)=>(acc[o.status]=(acc[o.status]??0)+1,acc),{})}));
  }finally{
    if(child.exitCode===null){child.kill("SIGTERM");await Promise.race([once(child,"exit"),pause(2500)]);if(child.exitCode===null)child.kill("SIGKILL");}
    await rm(dir,{recursive:true,force:true});
  }
});
