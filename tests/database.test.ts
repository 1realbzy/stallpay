import "./audit-test-env.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair } from "@stellar/stellar-sdk";
import type { Invoice, ProofRecord } from "../src/types.ts";
import type { MockAnchorTx } from "../src/mockAnchor.ts";

const dir=await mkdtemp(path.join(tmpdir(),"stallpay-merchant-db-"));
process.env.STALLPAY_DATA_DIR=dir;
const {runWithMerchant}=await import("../src/merchantContext.ts");
const {loadStore,updateStore,emptyStore}=await import("../src/store.ts");
const {loadProofs,saveProofs}=await import("../src/proofs.ts");
const {loadMockAnchor,saveMockAnchor}=await import("../src/mockAnchor.ts");
const {readDomain,writeDomain,openDatabase,backupDatabase,restoreDatabase,verifyDatabase,databasePath,withImmediateTransaction}=await import("../src/database.ts");
const {appendIdentityAudit}=await import("../src/auditIntegrity.ts");
const {migrateLegacyJson}=await import("../src/databaseMigration.ts");
const context=(id:string)=>({id,merchantSecret:Keypair.random().secret(),buyerSecret:Keypair.random().secret(),anchorSecret:Keypair.random().secret()});
after(async()=>rm(dir,{recursive:true,force:true}));

test("tenant-keyed transactions isolate invoice, payment, proof, mock and financial records",async()=>{
  async function write(id:string) {
    return runWithMerchant(context(id),async()=>{
      await updateStore(store=>{
        store.invoices.push({id:"same",memo:id} as Invoice);
        store.payments.push({id:"same",memo:id} as never);
        store.proposals.push({id:"same",reason:id} as never);
        store.decisions.push({id:"same",outcome:{detail:id}} as never);
        store.cashouts=[{id:"same",account:id,anchor:"mock",anchorTxId:"same"} as never];
        store.financialOperations=[{id:"same",kind:"withdrawal",requestKey:"same-idempotency-key",state:"starting",history:[]}];
        store.observedPayouts=[{id:"same",memo:id} as never];
      });
      await saveProofs([{id:"same",memo:id} as ProofRecord]);
      await saveMockAnchor({transactions:[{id:"same",account:id} as MockAnchorTx],tokens:{same:{account:id,exp:100}},cursor:id});
    });
  }
  await Promise.all([write("10000000-0000-4000-8000-000000000001"),write("10000000-0000-4000-8000-000000000002")]);
  for(const id of ["10000000-0000-4000-8000-000000000001","10000000-0000-4000-8000-000000000002"]){
    await runWithMerchant(context(id),async()=>{
      const store=await loadStore();
      assert.equal(store.invoices[0].memo,id);assert.equal(store.payments[0].memo,id);
      assert.equal(store.proposals[0].reason,id);assert.equal(store.decisions[0].outcome.detail,id);
      assert.equal(store.cashouts?.[0].account,id);assert.equal(store.financialOperations?.length,1);assert.equal(store.observedPayouts?.[0].memo,id);
      assert.equal((await loadProofs())[0].memo,id);assert.equal((await loadMockAnchor()).transactions[0].account,id);
      assert.equal((await loadMockAnchor()).tokens.same.account,id);
    });
  }
  assert.equal((await loadStore()).invoices.length,0,"no request context must not read a merchant tenant");
});

test("SQLite unique constraints rollback failed writes; stale snapshots cannot overwrite newer data",()=>{
  const merchant="10000000-0000-4000-8000-000000000003";
  const a=readDomain("store",merchant);
  writeDomain("store",a.version,{cursor:"1"},[{kind:"financialOperations",id:"one",value:{id:"one",requestKey:"one-key"}}],merchant);
  const committed=readDomain("store",merchant);
  assert.throws(()=>writeDomain("store",committed.version,{cursor:"2"},[
    {kind:"financialOperations",id:"one",value:{id:"one",requestKey:"one-key"}},
    {kind:"financialOperations",id:"two",value:{id:"two",requestKey:"one-key"}}
  ],merchant),/UNIQUE constraint failed/);
  assert.deepEqual(readDomain("store",merchant),committed);
  assert.throws(()=>writeDomain("store",a.version,{cursor:"stale"},[],merchant),/Concurrent storage update/);
  assert.deepEqual(readDomain("store",merchant),committed);
});

test("legacy migration is atomic, preserves source and rejects existing destinations",async()=>{
  const source=path.join(dir,"legacy");await mkdir(source);
  const wallet=Keypair.random().publicKey();
  const db=openDatabase();
  try {withImmediateTransaction(db,()=>{
    db.exec("CREATE TABLE merchant_accounts(id TEXT PRIMARY KEY, merchant_public TEXT NOT NULL, disabled INTEGER NOT NULL) STRICT");
    const insert=db.prepare("INSERT INTO merchant_accounts VALUES(?,?,0)");
    insert.run("10000000-0000-4000-8000-000000000004",wallet);insert.run("10000000-0000-4000-8000-000000000005",Keypair.random().publicKey());
    appendIdentityAudit(db,"test-fixture");
  });}finally{db.close();}
  const legacy={...emptyStore(),invoices:[{id:"invoice-original",memo:"SP-safe",sep7:"web+stellar:pay?destination="+wallet}],financialOperations:[{id:"op-original",requestKey:"legacy-key"}]};
  const files={"store.json":JSON.stringify(legacy),"proofs.json":JSON.stringify({network:"testnet",proofs:[{id:"proof-original",memo:"SP-safe",to:wallet}]}),"mock-anchor.json":JSON.stringify({transactions:[{id:"mock-original",account:wallet}],tokens:{},cursor:"2"})};
  for(const [name,value] of Object.entries(files))await writeFile(path.join(source,name),value,{mode:0o600});
  const result=await migrateLegacyJson(source,"10000000-0000-4000-8000-000000000004");
  assert.equal(result.counts.invoices,1);assert.equal(result.counts.operations,1);assert.equal(result.counts.proofs,1);assert.equal(result.counts.mockTransactions,1);
  for(const [name,value] of Object.entries(files))assert.equal(await readFile(path.join(source,name),"utf8"),value);
  await runWithMerchant(context("10000000-0000-4000-8000-000000000004"),async()=>{
    assert.equal((await loadStore()).invoices[0].id,"invoice-original");
    assert.equal((await loadProofs())[0].id,"proof-original");
    assert.equal((await loadMockAnchor()).transactions[0].id,"mock-original");
  });
  await assert.rejects(migrateLegacyJson(source,"10000000-0000-4000-8000-000000000004"),/already has financial data/);
  await assert.rejects(migrateLegacyJson(source,"10000000-0000-4000-8000-000000000006"),/does not exist/);
  await assert.rejects(migrateLegacyJson(source,"10000000-0000-4000-8000-000000000005"),/different or unknown wallet/);
  assert.equal(readDomain("store","10000000-0000-4000-8000-000000000005").version,0);
  // Failure after importing the first domain must roll back all domains.
  await writeFile(path.join(source,"proofs.json"),JSON.stringify({proofs:[{id:"duplicate"},{id:"duplicate"}]}));
  await assert.rejects(migrateLegacyJson(source,"local-demo"),/UNIQUE constraint failed/);
  assert.equal(readDomain("store","local-demo").version,0);
  assert.equal(readDomain("proofs","local-demo").version,0);
  assert.equal(readDomain("mock","local-demo").version,0);
});

test("new approvals require active matching merchant session in the same committing transaction",()=>{
  const db=openDatabase();
  const now=Date.now();
  const merchant="10000000-0000-4000-8000-000000000007";
  const principal="10000000-0000-4000-8000-000000000008";
  try {withImmediateTransaction(db,()=>{
    db.exec("CREATE TABLE merchant_principals(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,role TEXT NOT NULL,permissions TEXT NOT NULL,disabled INTEGER NOT NULL,totp_secret TEXT) STRICT");
    db.exec("CREATE TABLE merchant_sessions(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,revoked_at INTEGER,principal_id TEXT NOT NULL,mfa_at INTEGER) STRICT");
    db.prepare("INSERT INTO merchant_accounts VALUES(?,?,0)").run(merchant,Keypair.random().publicKey());
    db.prepare("INSERT INTO merchant_principals VALUES(?,?,?,?,0,?)").run(principal,merchant,"approver",JSON.stringify(["ledger.read","financial.approve","reconcile.run","proof.export"]),"synthetic-enrolled-marker");
    const insert=db.prepare("INSERT INTO merchant_sessions VALUES(?,?,?,?,?,?,?)");
    insert.run("active-session",merchant,now,now,null,principal,now);
    insert.run("revoked-session",merchant,now,now,now,principal,now);
    insert.run("expired-session",merchant,now-9*60*60*1000,now,null,principal,now);
    insert.run("stale-mfa-session",merchant,now-20*60*1000,now,null,principal,now-20*60*1000);
    appendIdentityAudit(db,"test-fixture");
  });}finally{db.close();}
  const approved=(sessionId:string,id="auth-one",m=merchant,mfaAt=now)=>({kind:"financialOperations",id:"op-one",value:{id:"op-one",authorization:{id,merchantId:m,actor:"authenticated-merchant",sessionId,principalId:principal,principalRole:"approver",mfaAt}}});
  const initial=readDomain("store",merchant);
  assert.throws(()=>writeDomain("store",initial.version,{},[approved("revoked-session")],merchant),/expired or revoked/);
  assert.throws(()=>writeDomain("store",initial.version,{},[approved("expired-session")],merchant),/expired|revoked|authorization|approval/i);
  assert.throws(()=>writeDomain("store",initial.version,{},[approved("stale-mfa-session","auth-one",merchant,now-20*60*1000)],merchant),/permission|fresh MFA/i);
  assert.throws(()=>writeDomain("store",initial.version,{},[approved("active-session","auth-one","10000000-0000-4000-8000-000000000005")],merchant),/authenticated merchant session/);
  assert.throws(()=>writeDomain("store",initial.version,{},[{kind:"financialOperations",id:"op-one",value:{id:"op-one",authorization:{id:"auth-one"}}}],merchant),/authenticated merchant session/);
  assert.equal(readDomain("store",merchant).version,0);
  writeDomain("store",initial.version,{},[approved("active-session")],merchant);
  const committed=readDomain("store",merchant);
  const revoke=openDatabase();
  try{withImmediateTransaction(revoke,()=>{revoke.prepare("UPDATE merchant_sessions SET revoked_at=? WHERE id=?").run(Date.now(),"active-session");appendIdentityAudit(revoke,"test-fixture");});}finally{revoke.close();}
  assert.throws(()=>writeDomain("store",committed.version,{},[approved("active-session","other-auth")],merchant),/immutable/);
  assert.throws(()=>writeDomain("store",committed.version,{},[],merchant),/immutable/);
  // Refresh/reconciliation can persist the original immutable authorization
  // after logout; no fresh release is granted.
  writeDomain("store",committed.version,{},[approved("active-session")],merchant);
});

test("consistent SQLite backup includes all merchant partitions and other auth-like tables, restoration is fresh only",async()=>{
  const db=openDatabase();
  try {withImmediateTransaction(db,()=>{
    db.exec("CREATE TABLE backup_fixture_auth(id TEXT PRIMARY KEY) STRICT; INSERT INTO backup_fixture_auth VALUES('fixture-identity')");
    db.prepare("INSERT INTO merchant_sessions VALUES(?,?,?,?,NULL,?,?)").run("another-active","10000000-0000-4000-8000-000000000007",Date.now(),Date.now(),"10000000-0000-4000-8000-000000000008",Date.now());
    appendIdentityAudit(db,"test-fixture");
  });}finally {db.close();}
  const destination=path.join(dir,"backup","verified.sqlite");
  await backupDatabase(destination);
  verifyDatabase(destination);
  await assert.rejects(backupDatabase(destination),/EEXIST/);
  const restored=path.join(dir,"restored","stallpay.sqlite");
  restoreDatabase(destination,restored);
  assert.throws(()=>restoreDatabase(destination,restored),/EEXIST/);
  const checked=new DatabaseSync(restored,{readOnly:true});
  try{
    const count=checked.prepare("SELECT COUNT(*) AS n FROM merchant_records WHERE domain='store' AND kind='invoices'").get()?.n;
    assert.equal(count,3);
    assert.equal(checked.prepare("SELECT id FROM backup_fixture_auth").get()?.id,"fixture-identity");
    assert.equal(checked.prepare("SELECT COUNT(*) AS n FROM merchant_sessions WHERE revoked_at IS NULL").get()?.n,0);
    assert.equal(checked.prepare("SELECT COUNT(*) AS n FROM stallpay_recovery_state WHERE cleared_at IS NULL").get()?.n,1);
  }finally{checked.close();}
  // Launch a new process using the restored location: writes fail closed
  // until the explicit recovery acknowledgement (synthetic fixture only).
  const {execFile}=await import("node:child_process");
  const {promisify}=await import("node:util");
  const exec=promisify(execFile);
  const result=await exec(process.execPath,["--import","tsx","--input-type=module","-e",`
    import {assertRecoveryCleared,acknowledgeRecovery,readDomain,writeDomain,databasePath} from "./src/database.ts";
    import {readOnlyReconciliationReport} from "./src/reconciliationReport.ts";
    let blocked=false;
    try{assertRecoveryCleared()}catch{blocked=true}
    if(!blocked)throw Error("Restore started unfenced");
    const s=readDomain("store","local-demo");
    try{writeDomain("store",s.version,{},[],"local-demo");throw Error("Unexpected write")}catch(e){if(!e.message.includes("reconciliation"))throw e}
    const report=readOnlyReconciliationReport(databasePath);
    if(!report.summary.blocking)throw Error("Malformed fixture should produce blocking findings");
    try{acknowledgeRecovery(report);throw Error("Unexpected clearance")}catch(e){if(!e.message.includes("Blocking local"))throw e}
    try{assertRecoveryCleared();throw Error("Unexpected gate")}catch(e){if(!e.message.includes("reconciliation"))throw e}
    console.log("restored write gate verified");
  `],{cwd:path.resolve("."),env:{PATH:process.env.PATH,HOME:dir,STALLPAY_DATA_DIR:path.dirname(restored),STALLPAY_AUDIT_KEY:process.env.STALLPAY_AUDIT_KEY}});
  assert.match(result.stdout,/restored write gate verified/);
  verifyDatabase(databasePath);
});
