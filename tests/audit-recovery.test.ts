import "./audit-test-env.ts";
import assert from "node:assert/strict";
import { test,after } from "node:test";
import { mkdtemp,rm,copyFile,mkdir,writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash,randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const dir=await mkdtemp(path.join(tmpdir(),"stallpay-audited-recovery-"));
process.env.STALLPAY_DATA_DIR=dir;
const {openDatabase,withImmediateTransaction,writeDomain,readDomain,backupDatabase,restoreDatabase,verifyDatabase,databasePath}=await import("../src/database.ts");
const {appendIdentityAudit,appendMerchantAudit,createAuditCheckpoint,verifyAuditIntegrity}=await import("../src/auditIntegrity.ts");
const {readOnlyReconciliationReport}=await import("../src/reconciliationReport.ts");
const exec=promisify(execFile);
const key=process.env.STALLPAY_AUDIT_KEY!;
after(async()=>rm(dir,{recursive:true,force:true}));
const merchant="20000000-0000-4000-8000-000000000001";
const principal="20000000-0000-4000-8000-000000000002";
const opId="starting-one";
const started={kind:"financialOperations",id:opId,value:{id:opId,kind:"withdrawal",state:"starting",requestKey:"synthetic-idempotency-key",history:[]}};
let firstBackup:string,latestBackup:string;
let firstCheckpoint:ReturnType<typeof createAuditCheckpoint>,latestCheckpoint:ReturnType<typeof createAuditCheckpoint>;
function currentCheckpoint() {const db=openDatabase();try{return createAuditCheckpoint(db);}finally{db.close();}}

test("authenticated chain and mirrored stable identity events preserve valid prior checkpoints",async()=>{
  const st=readDomain("store","local-demo");
  writeDomain("store",st.version,{cursor:"first"},[started],"local-demo");
  const conn=openDatabase();
  try{withImmediateTransaction(conn,()=>{
    conn.exec(`
      CREATE TABLE merchant_accounts(id TEXT PRIMARY KEY, disabled INTEGER NOT NULL) STRICT;
      CREATE TABLE merchant_principals(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,role TEXT NOT NULL,password_hash TEXT NOT NULL,disabled INTEGER NOT NULL) STRICT;
      CREATE TABLE merchant_sessions(id TEXT PRIMARY KEY,merchant_id TEXT NOT NULL,principal_id TEXT NOT NULL,token_hash TEXT NOT NULL,created_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,revoked_at INTEGER,mfa_at INTEGER) STRICT;
      CREATE TABLE merchant_audit(id TEXT PRIMARY KEY,merchant_id TEXT,session_id TEXT,principal_id TEXT,action TEXT NOT NULL,outcome TEXT NOT NULL,request_id TEXT,happened_at INTEGER NOT NULL) STRICT;
      CREATE TRIGGER merchant_audit_no_update BEFORE UPDATE ON merchant_audit BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;
      CREATE TRIGGER merchant_audit_no_delete BEFORE DELETE ON merchant_audit BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;
    `);
    conn.prepare("INSERT INTO merchant_accounts VALUES(?,0)").run(merchant);
    conn.prepare("INSERT INTO merchant_principals VALUES(?,?,?, ?,0)").run(principal,merchant,"cashier","synthetic-hash-placeholder");
    conn.prepare("INSERT INTO merchant_sessions VALUES(?,?,?,?,?,?,NULL,?)").run("session-one",merchant,principal,"synthetic-token-hash",Date.now(),Date.now(),Date.now());
    appendIdentityAudit(conn,"test-fixture");
    appendMerchantAudit(conn,{id:"auth-one",merchantId:merchant,principalId:principal,sessionId:"session-one",action:"session.login",outcome:"success"});
  });assert.throws(()=>conn.prepare("UPDATE merchant_audit SET outcome='changed'").run(),/append-only/);assert.throws(()=>conn.prepare("DELETE FROM stallpay_audit_chain WHERE seq=1").run(),/append-only/);}
  finally{conn.close();}
  firstCheckpoint=currentCheckpoint();
  firstBackup=path.join(dir,"first.sqlite");await backupDatabase(firstBackup);
  verifyDatabase(firstBackup,firstCheckpoint);
  const current=readDomain("store","local-demo");
  writeDomain("store",current.version,{cursor:"second"},[started],"local-demo");
  latestCheckpoint=currentCheckpoint();
  latestBackup=path.join(dir,"latest.sqlite");await backupDatabase(latestBackup);
  verifyDatabase(latestBackup,firstCheckpoint);
  verifyDatabase(latestBackup,latestCheckpoint);
  // A valid older snapshot still passes local HMAC verification; independent
  // latest checkpoint is the evidence that the suffix has disappeared.
  verifyDatabase(firstBackup);
  assert.throws(()=>verifyDatabase(firstBackup,latestCheckpoint),/older than|checkpoint/);
  assert.throws(()=>verifyDatabase(latestBackup,{...latestCheckpoint,signature:"0".repeat(64)}),/signature/);
});

test("direct SQL tampering is detected even after append-only triggers are removed",async()=>{
  async function mutate(name:string,sql:string,pattern:RegExp){
    const target=path.join(dir,name+".sqlite");
    await copyFile(latestBackup,target);
    const db=new DatabaseSync(target);
    try{db.exec(sql);}finally{db.close();}
    assert.throws(()=>verifyDatabase(target),pattern);
  }
  await mutate("chain-edit","DROP TRIGGER stallpay_audit_no_update; UPDATE stallpay_audit_chain SET payload='{}' WHERE seq=1",/Audit chain integrity/);
  await mutate("chain-gap","DROP TRIGGER stallpay_audit_no_delete; DELETE FROM stallpay_audit_chain WHERE seq=2",/Audit chain integrity/);
  await mutate("record-edit","UPDATE merchant_records SET payload=json_set(payload,'$.state','completed') WHERE record_id='starting-one'",/Financial domain/);
  await mutate("record-delete","DELETE FROM merchant_records WHERE record_id='starting-one'",/Financial domain/);
  await mutate("domain-edit","UPDATE merchant_domains SET revision=revision+1 WHERE merchant_id='local-demo' AND domain='store'",/Financial domain/);
  await mutate("auth-edit","DROP TRIGGER merchant_audit_no_update; UPDATE merchant_audit SET outcome='denied' WHERE id='auth-one'",/Auth audit row/);
  await mutate("role-edit","UPDATE merchant_principals SET role='owner'",/Authorization identity state/);
  await mutate("session-inject","INSERT INTO merchant_sessions VALUES('fake','x','x','fake',1,1,NULL,1)",/Authorization identity state/);
  process.env.STALLPAY_AUDIT_KEY=randomBytes(32).toString("base64");
  try{assert.throws(()=>verifyDatabase(latestBackup),/Audit chain integrity/);}
  finally{process.env.STALLPAY_AUDIT_KEY=key;}
  delete process.env.STALLPAY_AUDIT_KEY;
  try{assert.throws(openDatabase,/STALLPAY_AUDIT_KEY/);}
  finally{process.env.STALLPAY_AUDIT_KEY=key;}
  verifyDatabase(latestBackup,latestCheckpoint);
});

test("read-only reconciliation separates stored completion, simulated payout, and local consistency failures",()=>{
  const hash="a".repeat(64),revision="b".repeat(64),now=new Date().toISOString(),expiry=new Date(Date.now()+60_000).toISOString();
  const source="disposable-testnet-source",recipient="disposable-testnet-mock",asset="USDC:synthetic-issuer",memo="synthetic-memo";
  const terms={source,recipient,amount:"2",asset,memo,memoType:"text",hash,revision,expiresAt:expiry};
  const completed={kind:"financialOperations",id:"completed-op",value:{id:"completed-op",kind:"withdrawal",state:"completed",resourceId:"completed-cashout",terms,
    authorization:{id:"approval-fixture",merchantId:"local-demo",actor:"local-cli",approvedAt:now,consumedAt:now,revision,expiresAt:expiry},ledgerHash:hash,payoutReference:"MOCK-PAYOUT-FIXTURE",history:[]}};
  const cashout={kind:"cashouts",id:"completed-cashout",value:{id:"completed-cashout",operationId:"completed-op",status:"completed",anchor:"mock",anchorTxId:"mock-completed",
    mock:true,settlementVerifiedAt:now,memoCheck:{ok:true},transaction:{stellar_transaction_id:hash,external_transaction_id:"MOCK-PAYOUT-FIXTURE"}}};
  const store=readDomain("store","local-demo");
  writeDomain("store",store.version,store.metadata,[started,completed,cashout],"local-demo");
  const mock={kind:"transactions",id:"mock-completed",value:{id:"mock-completed",status:"completed",account:source,amount_in:"2.0000000",stellar_transaction_id:hash,external_transaction_id:"MOCK-PAYOUT-FIXTURE"}};
  writeDomain("mock",0,{},[mock],"local-demo");
  const proof={kind:"proofs",id:"cashout:mock-completed:completed",value:{id:"cashout:mock-completed:completed",kind:"cashout",status:"completed",anchorTxId:"mock-completed",txHash:hash,amount:"2",asset,from:source,to:recipient,memo}};
  writeDomain("proofs",0,{},[proof],"local-demo");
  const before=currentCheckpoint();
  const report=readOnlyReconciliationReport(databasePath);
  assert.equal(report.localOnly,true);
  assert.equal(report.summary.completedOperations,1);
  assert.equal(report.summary.simulatedCompletedWithdrawals,1);
  assert.equal(report.summary.manualReview,1);
  assert.equal(report.summary.blocking,0);
  assert.equal(currentCheckpoint().tailMac,before.tailMac,"read-only report must not append events");
  const proofSnapshot=readDomain("proofs","local-demo");
  writeDomain("proofs",proofSnapshot.version,{},[{...proof,value:{...proof.value,amount:"3"}}],"local-demo");
  // Legitimately authenticated write can still be logically inconsistent:
  // reconciliation (not cryptographic tamper verification) catches it.
  verifyDatabase(databasePath);
  const mismatch=readOnlyReconciliationReport(databasePath);
  assert.ok(mismatch.findings.some(f=>f.code==="withdrawal-proof-mismatch"&&f.severity==="blocking"));
  assert.equal(mismatch.summary.simulatedCompletedWithdrawals,0);
  const fixed=readDomain("proofs","local-demo");writeDomain("proofs",fixed.version,{},[proof],"local-demo");
});

test("restoration rejects stale trusted checkpoint, revokes sessions and requires signed current report plus explicit dispositions",async()=>{
  const target=path.join(dir,"old-refused","stallpay.sqlite");
  assert.throws(()=>restoreDatabase(firstBackup,target,latestCheckpoint),/older than|checkpoint/);
  const restoredDir=path.join(dir,"restored"),restored=path.join(restoredDir,"stallpay.sqlite");
  restoreDatabase(latestBackup,restored,latestCheckpoint);
  verifyDatabase(restored,latestCheckpoint);
  const conn=new DatabaseSync(restored,{readOnly:true});
  try{assert.equal(conn.prepare("SELECT COUNT(*) n FROM merchant_sessions WHERE revoked_at IS NULL").get()?.n,0);}
  finally{conn.close();}
  const report=readOnlyReconciliationReport(restored);
  assert.equal(report.recoveryRequired,true);assert.equal(report.summary.blocking,0);assert.equal(report.summary.manualReview,1);
  const reportPath=path.join(dir,"signed-report.json");
  await writeFile(reportPath,JSON.stringify(report),{mode:0o600});
  const result=await exec(process.execPath,["--import","tsx","--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {readFileSync} from "node:fs";
    import {assertRecoveryCleared,acknowledgeRecovery,readDomain,writeDomain} from "./src/database.ts";
    const report=JSON.parse(readFileSync(process.env.TEST_REPORT_PATH,"utf8"));
    const disposition={issueId:report.findings[0].issueId,resolution:"confirmed-no-effect",evidenceReference:"Synthetic test fixture; no provider or ledger transaction occurred."};
    assert.throws(assertRecoveryCleared,/reconciliation/);
    assert.throws(()=>acknowledgeRecovery({...report,signature:"0".repeat(64)},[disposition]),/signature/);
    assert.throws(()=>acknowledgeRecovery(report,[]),/dispositions/);
    assert.throws(assertRecoveryCleared,/reconciliation/);
    acknowledgeRecovery(report,[disposition]);
    assertRecoveryCleared();
    const st=readDomain("store","local-demo");
    writeDomain("store",st.version,{...st.metadata,cursor:"after-reviewed-recovery"},st.entries,"local-demo");
    console.log("verified recovery gate and signed report");
  `],{cwd:path.resolve("."),env:{PATH:process.env.PATH,HOME:dir,STALLPAY_DATA_DIR:restoredDir,STALLPAY_AUDIT_KEY:key,TEST_REPORT_PATH:reportPath}});
  assert.match(result.stdout,/verified recovery gate/);
  verifyDatabase(restored,latestCheckpoint);
  const tamper=path.join(dir,"gate-tamper.sqlite");
  // Use a fresh copy of a still-fenced restore; direct clearing has no signed
  // recovery event and cannot bypass integrity verification.
  const second=path.join(dir,"second-restore","stallpay.sqlite");restoreDatabase(latestBackup,second,latestCheckpoint);await copyFile(second,tamper);
  const bad=new DatabaseSync(tamper);try{bad.exec("UPDATE stallpay_recovery_state SET cleared_at=1");}finally{bad.close();}
  assert.throws(()=>verifyDatabase(tamper),/Recovery fence/);
});

test("schema-v1 upgrade requires explicit operator bootstrap and preserves historical rows without claiming prior authenticity",async()=>{
  const legacyDir=path.join(dir,"legacy-db");await mkdir(legacyDir);
  const legacyFile=path.join(legacyDir,"stallpay.sqlite");
  const legacy=new DatabaseSync(legacyFile);
  try{legacy.exec(`
    CREATE TABLE stallpay_schema_version(singleton INTEGER PRIMARY KEY,version INTEGER NOT NULL) STRICT;
    INSERT INTO stallpay_schema_version VALUES(1,1);
    CREATE TABLE stallpay_recovery_state(singleton INTEGER PRIMARY KEY,restored_at INTEGER NOT NULL,cleared_at INTEGER) STRICT;
    CREATE TABLE merchant_domains(merchant_id TEXT NOT NULL,domain TEXT NOT NULL,revision INTEGER NOT NULL,metadata TEXT NOT NULL,PRIMARY KEY(merchant_id,domain)) STRICT;
    CREATE TABLE merchant_records(merchant_id TEXT NOT NULL,domain TEXT NOT NULL,kind TEXT NOT NULL,record_id TEXT NOT NULL,position INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(merchant_id,domain,kind,record_id),FOREIGN KEY(merchant_id,domain) REFERENCES merchant_domains(merchant_id,domain)) STRICT;
    INSERT INTO merchant_domains VALUES('local-demo','store',1,'{"cursor":"legacy"}');
    INSERT INTO merchant_records VALUES('local-demo','store','financialOperations','legacy-op',0,'{"id":"legacy-op","kind":"withdrawal","state":"starting"}');
  `);}finally{legacy.close();}
  const run=await exec(process.execPath,["--import","tsx","--input-type=module","-e",`
    import assert from "node:assert/strict";
    import {openDatabase,migrateLegacyAuditDatabase,readDomain,verifyDatabase,databasePath} from "./src/database.ts";
    assert.throws(openDatabase,/explicit audit bootstrap/);
    migrateLegacyAuditDatabase();
    verifyDatabase(databasePath);
    assert.equal(readDomain("store","local-demo").entries[0].id,"legacy-op");
    const db=openDatabase();try{
      assert.equal(db.prepare("SELECT version FROM stallpay_schema_version").get().version,2);
      assert.equal(JSON.parse(db.prepare("SELECT payload FROM stallpay_audit_chain WHERE kind='genesis'").get().payload).legacyBootstrap,true);
      assert.ok(db.prepare("SELECT 1 FROM stallpay_audit_chain WHERE kind='legacy-domain'").get());
    }finally{db.close()}
    console.log("explicit legacy bootstrap verified");
  `],{cwd:path.resolve("."),env:{PATH:process.env.PATH,HOME:dir,STALLPAY_DATA_DIR:legacyDir,STALLPAY_AUDIT_KEY:key}});
  assert.match(run.stdout,/explicit legacy bootstrap verified/);
});
