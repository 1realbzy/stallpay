import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import dns from "node:dns";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { Horizon, Keypair } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import os from "node:os";
import {channel} from "node:diagnostics_channel";
let auditCount=0,auditMs=0;channel("stallpay.audit.verify").subscribe(message=>{auditCount++;auditMs+=(message as {durationMs:number}).durationMs});

const merchants=Number(process.env.BENCH_MERCHANTS??4), invoices=Number(process.env.BENCH_INVOICES??10);
if(!Number.isInteger(merchants)||merchants<1||merchants>10||!Number.isInteger(invoices)||invoices<1||invoices>30)throw Error("Invalid bounded benchmark size");
const dir=await mkdtemp(path.join(tmpdir(),"stallpay-perf-"));
let base="";
const externalStaff=process.env.BENCH_WALLET_MODE==="external-staff";
Object.assign(process.env,{STALLPAY_DATA_DIR:dir,STALLPAY_MASTER_KEY:randomBytes(32).toString("base64"),STALLPAY_AUDIT_KEY:randomBytes(32).toString("base64"),PORT:"0",POLL_MS:"2147483647",STALLPAY_LLM_KEY:"",OPENAI_API_KEY:""});
for(const key of ["PUBLIC_URL","STALLPAY_KEYRING_FILE","STALLPAY_KEY_VERSION","STALLPAY_SECURE_COOKIE"])delete process.env[key];
const socketConnect=net.Socket.prototype.connect, lookup=dns.lookup;
const local=(host:unknown)=>["127.0.0.1","::1","localhost"].includes(String(host));
(net.Socket.prototype as any).connect=function(...args:any[]){const a=Array.isArray(args[0])?args[0]:args,o=a[0],h=typeof o==="object"&&o?(o.host||o.hostname||(o.path?"":"localhost")):typeof o==="number"?(typeof a[1]==="string"?a[1]:"localhost"):"";if(!local(h))throw Error("External socket forbidden by benchmark");return (socketConnect as any).apply(this,args);};
(dns as any).lookup=function(h:any,...a:any[]){if(!local(h))throw Error("External DNS forbidden by benchmark");return (lookup as any).call(this,h,...a)};
const ledger=new Map<string,any[]>();let ledgerCalls=0;
(Horizon.Server.prototype as any).payments=function(){let account="",cursor="0";const builder={forAccount(a:string){account=a;return this},cursor(c:string){cursor=c;return this},order(){return this},limit(){return this},join(){return this},async call(){ledgerCalls++;return {records:(ledger.get(account)??[]).filter(p=>Number(p.paging_token)>Number(cursor)),next:async()=>({records:[]})}}};return builder};
(Horizon.Server.prototype as any).loadAccount=async()=>({balances:[]});
(Horizon.Server.prototype as any).submitTransaction=async()=>{throw Error("Ledger submission prohibited in benchmark")};
const {provisionMerchant,provisionStaff,enrollPrincipalMfa}=await import("../src/merchantAuth.ts");
const {totpCode}=await import("../src/mfa.ts");
const {openDatabase}=await import("../src/database.ts");
const {verifyAuditIntegrity}=await import("../src/auditIntegrity.ts");
const pass="benchmark-"+randomBytes(16).toString("hex");
type Session={email:string;secret:string;cookie:string;csrf:string};
type Tenant=Awaited<ReturnType<typeof provisionMerchant>>&{owner:Session;clerk:Session;viewer:Session;invoices:any[]};
const tenants:Tenant[]=[];
function principal(email:string):Session{return {email,secret:enrollPrincipalMfa({email}).secret,cookie:"",csrf:""}}
for(let i=0;i<merchants;i++){
 const email="perf"+i+"@example.invalid",merchant=await provisionMerchant({email,password:pass,...(externalStaff?{merchantPublicKey:Keypair.random().publicKey()}:{})});
 const owner=principal(email);let clerk=owner,viewer=owner;
 if(externalStaff){const c=await provisionStaff({merchantId:merchant.id,email:"clerk"+i+"@example.invalid",password:pass,role:"clerk"});const v=await provisionStaff({merchantId:merchant.id,email:"viewer"+i+"@example.invalid",password:pass,role:"viewer"});clerk=principal(c.email);viewer=principal(v.email);}
 tenants.push({...merchant,owner,clerk,viewer,invoices:[]});
}
const eventLoop=monitorEventLoopDelay({resolution:10});
const results:any[]=[];
let running=false;
async function call(t:typeof tenants[number],route:string,method="GET",body?:unknown,role:"owner"|"clerk"|"viewer"="owner"){
 const session=t[role];const r=await fetch(base+route,{method,headers:{cookie:session.cookie,"x-csrf-token":session.csrf,...(method==="POST"?{origin:base,"content-type":"application/json"}:{})},...(method==="POST"?{body:JSON.stringify(body??{})}:{})});
 const data=await r.json();return {status:r.status,data,ok:r.ok};
}
const quantile=(values:number[],p:number)=>values.length?values[Math.min(values.length-1,Math.ceil(values.length*p)-1)]:null;
async function stage(name:string,count:number,fn:(t:typeof tenants[number],i:number)=>Promise<{ok:boolean;status:number}>) {
 const lat:number[]=[];const statuses:Record<string,number>={};let failures=0;
 const start=performance.now(),cpu=process.cpuUsage(),auditBefore=auditCount,auditMsBefore=auditMs;const rssStart=process.memoryUsage().rss;
 eventLoop.reset();eventLoop.enable();let peakRss=rssStart;
 const tasks=tenants.map(async t=>{for(let i=0;i<count;i++){const begin=performance.now();try{const result=await fn(t,i);statuses[result.status]=(statuses[result.status]??0)+1;if(!result.ok)failures++}catch{failures++;statuses.exception=(statuses.exception??0)+1}finally{lat.push(performance.now()-begin);peakRss=Math.max(peakRss,process.memoryUsage().rss)}}});
 await Promise.all(tasks);eventLoop.disable();const elapsed=performance.now()-start,diff=process.cpuUsage(cpu);lat.sort((a,b)=>a-b);
 results.push({name,auditFullVerifications:auditCount-auditBefore,auditVerificationMs:auditMs-auditMsBefore,requests:lat.length,concurrency:merchants,failures,statuses,wallMs:elapsed,throughputRps:lat.length*1000/elapsed,p50Ms:quantile(lat,.50),p95Ms:quantile(lat,.95),p99Ms:quantile(lat,.99),maxMs:lat.at(-1),cpuMs:(diff.user+diff.system)/1000,peakRssMiB:peakRss/1048576,eventLoopP95Ms:eventLoop.percentile(95)/1e6});
 console.error("STAGE "+JSON.stringify(results.at(-1)));
}
try{
 const info=console.log;let resolveBound!:(value:string)=>void;
 const bound=new Promise<string>(resolve=>{resolveBound=resolve});
 console.log=(...args:unknown[])=>{const match=String(args[0]).match(/^StallPay running on http:\/\/localhost:(\d+) /);if(match)resolveBound("http://127.0.0.1:"+match[1]);info(...args);};
 try{await import("../src/index.ts");running=true;base=await Promise.race([bound,new Promise<never>((_,reject)=>{const timer=setTimeout(()=>reject(Error("Bind unavailable")),5000);timer.unref();})]);}finally{console.log=info;}

 for(let i=0;i<80;i++){try{if((await fetch(base+"/api/health")).ok)break;}catch{}if(i===79)throw Error("Health unavailable");await new Promise(r=>setTimeout(r,100));}
 async function login(session:Session){const r=await fetch(base+"/api/auth/login",{method:"POST",headers:{origin:base,"content-type":"application/json"},body:JSON.stringify({email:session.email,password:pass,otp:totpCode(session.secret,Date.now())})});const data=await r.json();if(r.ok){session.cookie=r.headers.get("set-cookie")!.split(";")[0];session.csrf=data.csrfToken;assert.equal(data.externalWallet,externalStaff);}return {ok:r.ok,status:r.status}}
 await stage("mfa-login",1,t=>login(t.owner));
 if(externalStaff){await stage("mfa-login-clerk",1,t=>login(t.clerk));await stage("mfa-login-viewer",1,t=>login(t.viewer));}
 await stage("invoice-create",invoices,async t=>{const r=await call(t,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}],note:"benchmark-only"},"clerk");if(r.ok)t.invoices.push(r.data.invoice);return r});
 for(const t of tenants){assert.equal(t.invoices.length,invoices);ledger.set(t.merchantPublicKey,t.invoices.map((invoice,i)=>({id:String(i+1),paging_token:String(i+1),type:"payment",transaction_hash:createHash("sha256").update(t.id+":"+i).digest("hex"),from:t.buyerPublicKey,to:t.merchantPublicKey,amount:invoice.amountXlm,asset_type:"native",created_at:new Date().toISOString(),transaction:async()=>({successful:true,memo_type:"text",memo:invoice.memo,ledger_attr:i+1,fee_account:t.buyerPublicKey})})));}
 await stage("payment-reconciliation-first",1,async t=>{const r=await call(t,"/api/sync","POST");return {...r,ok:r.ok&&r.data.invoices?.length===invoices&&r.data.invoices.every((i:any)=>i.status==="paid")}});
 await stage("payment-reconciliation-replay",3,async t=>{const r=await call(t,"/api/sync","POST");return {...r,ok:r.ok&&r.data.payments?.length===invoices}});
 await stage("invoice-detail-read",invoices,async(t,i)=>{const r=await call(t,"/api/invoices/"+t.invoices[i].id,"GET",undefined,"viewer");return {...r,ok:r.ok&&r.data.invoice?.status==="paid"}});
 await stage("dashboard",3,t=>call(t,"/api/dashboard","GET",undefined,"viewer"));
 const db=openDatabase();let final;
 try{const a=performance.now();const state=verifyAuditIntegrity(db);final={auditEntries:state.sequence,auditVerifyMs:performance.now()-a,records:db.prepare("SELECT kind,COUNT(*) count FROM merchant_records GROUP BY kind ORDER BY kind").all()};}finally{db.close()}
 const evidence={node:process.version,platform:os.platform(),cpu:os.cpus()[0]?.model,visibleCpus:os.availableParallelism(),walletMode:externalStaff?"public-only-multi-staff":"legacy-custodial-owner",merchantCount:merchants,invoiceCountPerMerchant:invoices,ledgerCalls,databaseBytes:(await stat(path.join(dir,"stallpay.sqlite"))).size,stages:results,final,syntheticLedger:true,combinedClientServerProcess:true};
 console.log("BENCHMARK "+JSON.stringify(evidence));if(results.some(s=>s.failures))throw Error("Benchmark observed failures.");
}catch(error){console.error(error instanceof Error?error.message:"Benchmark failed");process.exitCode=1;}finally{await rm(dir,{recursive:true,force:true});if(running){if(process.exitCode)process.exit(process.exitCode);process.kill(process.pid,"SIGTERM");}}
