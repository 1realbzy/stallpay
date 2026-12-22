import { randomBytes, createHash } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import dns from "node:dns";
import { once } from "node:events";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { Horizon } from "@stellar/stellar-sdk";
import assert from "node:assert/strict";
import os from "node:os";
import {channel} from "node:diagnostics_channel";
let auditCount=0,auditMs=0;channel("stallpay.audit.verify").subscribe(message=>{auditCount++;auditMs+=(message as {durationMs:number}).durationMs});

const merchants=Number(process.env.BENCH_MERCHANTS??4), invoices=Number(process.env.BENCH_INVOICES??10);
if(!Number.isInteger(merchants)||merchants<1||merchants>10||!Number.isInteger(invoices)||invoices<1||invoices>30)throw Error("Invalid bounded benchmark size");
const dir=await mkdtemp(path.join(tmpdir(),"stallpay-perf-"));
const portProbe=net.createServer().listen(0,"127.0.0.1");await once(portProbe,"listening");
const port=(portProbe.address() as net.AddressInfo).port;await new Promise<void>((resolve,reject)=>portProbe.close(e=>e?reject(e):resolve()));
const base="http://127.0.0.1:"+port;
Object.assign(process.env,{STALLPAY_DATA_DIR:dir,STALLPAY_MASTER_KEY:randomBytes(32).toString("base64"),STALLPAY_AUDIT_KEY:randomBytes(32).toString("base64"),PORT:String(port),PUBLIC_URL:base,POLL_MS:"2147483647",STALLPAY_LLM_KEY:"",OPENAI_API_KEY:""});
delete process.env.STALLPAY_KEYRING_FILE;delete process.env.STALLPAY_KEY_VERSION;delete process.env.STALLPAY_SECURE_COOKIE;
const socketConnect=net.Socket.prototype.connect, lookup=dns.lookup;
const local=(host:unknown)=>["127.0.0.1","::1","localhost"].includes(String(host));
(net.Socket.prototype as any).connect=function(...args:any[]){const a=Array.isArray(args[0])?args[0]:args,o=a[0],h=typeof o==="object"&&o?(o.host||o.hostname||(o.path?"":"localhost")):typeof o==="number"?(typeof a[1]==="string"?a[1]:"localhost"):"";if(!local(h))throw Error("External socket forbidden by benchmark");return (socketConnect as any).apply(this,args);};
(dns as any).lookup=function(h:any,...a:any[]){if(!local(h))throw Error("External DNS forbidden by benchmark");return (lookup as any).call(this,h,...a)};
const ledger=new Map<string,any[]>();let ledgerCalls=0;
(Horizon.Server.prototype as any).payments=function(){let account="",cursor="0";const builder={forAccount(a:string){account=a;return this},cursor(c:string){cursor=c;return this},order(){return this},limit(){return this},join(){return this},async call(){ledgerCalls++;return {records:(ledger.get(account)??[]).filter(p=>Number(p.paging_token)>Number(cursor)),next:async()=>({records:[]})}}};return builder};
(Horizon.Server.prototype as any).loadAccount=async()=>({balances:[]});
(Horizon.Server.prototype as any).submitTransaction=async()=>{throw Error("Ledger submission prohibited in benchmark")};
const {provisionMerchant,enrollPrincipalMfa}=await import("../src/merchantAuth.ts");
const {totpCode}=await import("../src/mfa.ts");
const {openDatabase}=await import("../src/database.ts");
const {verifyAuditIntegrity}=await import("../src/auditIntegrity.ts");
const pass="benchmark-"+randomBytes(16).toString("hex");
const tenants:(Awaited<ReturnType<typeof provisionMerchant>>&{secret:string;cookie:string;csrf:string;invoices:any[]})[]=[];
for(let i=0;i<merchants;i++){const email="perf"+i+"@example.invalid", merchant=await provisionMerchant({email,password:pass});tenants.push({...merchant,secret:enrollPrincipalMfa({email}).secret,cookie:"",csrf:"",invoices:[] as any[]});}
const eventLoop=monitorEventLoopDelay({resolution:10});
const results:any[]=[];
let running=false;
async function call(t:typeof tenants[number],route:string,method="GET",body?:unknown){
 const r=await fetch(base+route,{method,headers:{cookie:t.cookie,"x-csrf-token":t.csrf,...(method==="POST"?{origin:base,"content-type":"application/json"}:{})},...(method==="POST"?{body:JSON.stringify(body??{})}:{})});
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
 await import("../src/index.ts");running=true;
 for(let i=0;i<80;i++){try{if((await fetch(base+"/api/health")).ok)break;}catch{}if(i===79)throw Error("Health unavailable");await new Promise(r=>setTimeout(r,100));}
 await stage("mfa-login",1,async t=>{const r=await fetch(base+"/api/auth/login",{method:"POST",headers:{origin:base,"content-type":"application/json"},body:JSON.stringify({email:t.email,password:pass,otp:totpCode(t.secret,Date.now())})});const data=await r.json();if(r.ok){t.cookie=r.headers.get("set-cookie")!.split(";")[0];t.csrf=data.csrfToken;}return {ok:r.ok,status:r.status}});
 await stage("invoice-create",invoices,async t=>{const r=await call(t,"/api/invoices","POST",{items:[{productId:"mango",quantity:1}],note:"benchmark-only"});if(r.ok)t.invoices.push(r.data.invoice);return r});
 for(const t of tenants){assert.equal(t.invoices.length,invoices);ledger.set(t.merchantPublicKey,t.invoices.map((invoice,i)=>({id:String(i+1),paging_token:String(i+1),type:"payment",transaction_hash:createHash("sha256").update(t.id+":"+i).digest("hex"),from:t.buyerPublicKey,to:t.merchantPublicKey,amount:invoice.amountXlm,asset_type:"native",created_at:new Date().toISOString(),transaction:async()=>({successful:true,memo_type:"text",memo:invoice.memo,ledger_attr:i+1,fee_account:t.buyerPublicKey})})));}
 await stage("payment-reconciliation-first",1,async t=>{const r=await call(t,"/api/sync","POST");return {...r,ok:r.ok&&r.data.invoices?.length===invoices&&r.data.invoices.every((i:any)=>i.status==="paid")}});
 await stage("payment-reconciliation-replay",3,async t=>{const r=await call(t,"/api/sync","POST");return {...r,ok:r.ok&&r.data.payments?.length===invoices}});
 await stage("invoice-detail-read",invoices,async(t,i)=>{const r=await call(t,"/api/invoices/"+t.invoices[i].id);return {...r,ok:r.ok&&r.data.invoice?.status==="paid"}});
 await stage("dashboard",3,t=>call(t,"/api/dashboard"));
 const db=openDatabase();let final;
 try{const a=performance.now();const state=verifyAuditIntegrity(db);final={auditEntries:state.sequence,auditVerifyMs:performance.now()-a,records:db.prepare("SELECT kind,COUNT(*) count FROM merchant_records GROUP BY kind ORDER BY kind").all()};}finally{db.close()}
 const evidence={node:process.version,platform:os.platform(),cpu:os.cpus()[0]?.model,visibleCpus:os.availableParallelism(),merchantCount:merchants,invoiceCountPerMerchant:invoices,ledgerCalls,databaseBytes:(await stat(path.join(dir,"stallpay.sqlite"))).size,stages:results,final,syntheticLedger:true,combinedClientServerProcess:true};
 console.log("BENCHMARK "+JSON.stringify(evidence));if(results.some(s=>s.failures))throw Error("Benchmark observed failures.");
}catch(error){console.error(error instanceof Error?error.message:"Benchmark failed");process.exitCode=1;}finally{await rm(dir,{recursive:true,force:true});if(running){if(process.exitCode)process.exit(process.exitCode);process.kill(process.pid,"SIGTERM");}}
