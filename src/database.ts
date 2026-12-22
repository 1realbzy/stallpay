import { isFreshMfa, storedPermissions } from "./rbac.ts";
import { DatabaseSync, backup } from "node:sqlite";
import { mkdirSync, openSync, closeSync, chmodSync, existsSync, lstatSync, copyFileSync, constants, unlinkSync, linkSync, fsyncSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { currentMerchantId, merchantContext } from "./merchantContext.ts";
import { assertAuditKey, initializeAuditChain, verifyAuditIntegrity, appendFinancialDomainAudit, appendRecoveryAudit, appendIdentityAudit, verifyAuditCheckpoint, type AuditCheckpoint } from "./auditIntegrity.ts";
import { assertCurrentKeyVersion } from "./keyring.ts";
import { validateRecoveryReport, type ReconciliationReport, type ReconciliationDisposition } from "./reconciliationReport.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const databaseDir = process.env.STALLPAY_DATA_DIR ? path.resolve(process.env.STALLPAY_DATA_DIR) : path.join(root, "data");
export const databasePath = path.join(databaseDir, "stallpay.sqlite");
export const SCHEMA_VERSION = 2;
export type Domain = "store" | "proofs" | "mock";
type Entry = { kind:string; id:string; value:unknown };
export type DomainSnapshot = { version:number; metadata:Record<string,unknown>; entries:Entry[] };

function merchantId(value:string):string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) throw new Error("Invalid merchant identity.");
  return value;
}

export function withImmediateTransaction<T>(db:DatabaseSync, fn:()=>T):T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    if (value && typeof (value as {then?:unknown}).then==="function")throw new Error("SQLite transactions require synchronous callbacks.");
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve original failure */ }
    throw error;
  }
}

function migrateSchema(db:DatabaseSync,allowLegacyAuditBootstrap=false) {
  // A current schema requires no DDL or write lock. Initialization and
  // legacy migrations retain the transactional recheck below.
  if(tableExists(db,"stallpay_schema_version")){
    const row=db.prepare("SELECT version FROM stallpay_schema_version WHERE singleton=1").get() as {version:number}|undefined;
    if(row?.version===SCHEMA_VERSION)return;
  }
  withImmediateTransaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS stallpay_schema_version (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), version INTEGER NOT NULL
      ) STRICT;
    `);
    const row = db.prepare("SELECT version FROM stallpay_schema_version WHERE singleton=1").get() as {version:number}|undefined;
    if(row?.version===1){
      if(!allowLegacyAuditBootstrap)throw new Error("Legacy schema requires explicit audit bootstrap. Stop writers, preserve a backup, review legacy history and use db migrate-audit.");
      const integrity=db.prepare("PRAGMA integrity_check").all();
      if(integrity.length!==1||Object.values(integrity[0])[0]!=="ok"||db.prepare("PRAGMA foreign_key_check").all().length)
        throw new Error("Legacy SQLite integrity or foreign-key check failed.");
      initializeAuditChain(db,true);
      db.prepare("UPDATE stallpay_schema_version SET version=? WHERE singleton=1").run(SCHEMA_VERSION);
      return;
    }
    if (row && row.version !== SCHEMA_VERSION) throw new Error("Unsupported StallPay database schema version; use the matching release.");
    if (row) return;
    db.exec(`
      CREATE TABLE stallpay_recovery_state (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), restored_at INTEGER NOT NULL, cleared_at INTEGER
      ) STRICT;
      CREATE TABLE merchant_domains (
        merchant_id TEXT NOT NULL,
        domain TEXT NOT NULL CHECK(domain IN ('store','proofs','mock')),
        revision INTEGER NOT NULL CHECK(revision>=1),
        metadata TEXT NOT NULL CHECK(json_valid(metadata) AND json_type(metadata)='object'),
        PRIMARY KEY(merchant_id,domain)
      ) STRICT;
      CREATE TABLE merchant_records (
        merchant_id TEXT NOT NULL, domain TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL,
        position INTEGER NOT NULL CHECK(position>=0), payload TEXT NOT NULL CHECK(json_valid(payload)),
        PRIMARY KEY(merchant_id,domain,kind,record_id),
        UNIQUE(merchant_id,domain,kind,position),
        FOREIGN KEY(merchant_id,domain) REFERENCES merchant_domains(merchant_id,domain) ON DELETE CASCADE,
        CHECK((domain='store' AND kind IN ('invoices','payments','proposals','decisions','cashouts','financialOperations','observedPayouts'))
          OR (domain='proofs' AND kind='proofs') OR (domain='mock' AND kind IN ('transactions','tokens')))
      ) STRICT;
      CREATE UNIQUE INDEX financial_request_unique ON merchant_records(
        merchant_id, json_extract(payload,'$.requestKey'))
       WHERE domain='store' AND kind='financialOperations' AND json_type(payload,'$.requestKey')='text';
      CREATE UNIQUE INDEX financial_ledger_unique ON merchant_records(
        merchant_id, json_extract(payload,'$.ledgerOperationId'))
       WHERE domain='store' AND kind='financialOperations' AND json_type(payload,'$.ledgerOperationId')='text';
      CREATE UNIQUE INDEX financial_ledger_hash_unique ON merchant_records(
        merchant_id, json_extract(payload,'$.ledgerHash'))
       WHERE domain='store' AND kind='financialOperations' AND json_type(payload,'$.ledgerHash')='text';
      CREATE UNIQUE INDEX financial_payout_reference_unique ON merchant_records(
        merchant_id, json_extract(payload,'$.payoutReference'))
       WHERE domain='store' AND kind='financialOperations' AND json_type(payload,'$.payoutReference')='text';
      CREATE UNIQUE INDEX cashout_provider_unique ON merchant_records(
        merchant_id, json_extract(payload,'$.anchor'), json_extract(payload,'$.anchorTxId'))
       WHERE domain='store' AND kind='cashouts';
      INSERT INTO stallpay_schema_version VALUES(1,2);
    `);
    initializeAuditChain(db,false);
  });
}

function openDatabaseInternal(allowLegacyAuditBootstrap=false,verifyAtOpen=true,requireRecoveryClear=false):DatabaseSync {
  assertAuditKey();
  mkdirSync(databaseDir,{recursive:true,mode:0o700});
  // Restrictive mode at creation, not just after SQLite opens the file.
  const existing=lstatSync(databasePath,{throwIfNoEntry:false});
  if(existing && (!existing.isFile() || existing.isSymbolicLink()))throw new Error("Database path must be a regular file, not a symlink.");
  closeSync(openSync(databasePath,"a",0o600));
  chmodSync(databasePath,0o600);
  const db = new DatabaseSync(databasePath);
  try {
    db.exec("PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    migrateSchema(db,allowLegacyAuditBootstrap);
    if(verifyAtOpen){
      db.exec("BEGIN");
      try{verifyAuditIntegrity(db);if(requireRecoveryClear)requireRecovered(db);db.exec("COMMIT");}
      catch(error){db.exec("ROLLBACK");throw error;}
    }
    return db;
  } catch(error) { db.close(); throw error; }
}

export function openDatabase():DatabaseSync { return openDatabaseInternal(); }
// Authentication checks audit and recovery fence against the same snapshot.
export function openRecoveredDatabase():DatabaseSync { return openDatabaseInternal(false,true,true); }
export function migrateLegacyAuditDatabase():void {
  const existing=lstatSync(databasePath,{throwIfNoEntry:false});
  if(!existing||!existing.isFile()||existing.isSymbolicLink())throw new Error("Existing regular legacy database required.");
  const db=openDatabaseInternal(true);
  try {verifyAuditIntegrity(db);}finally{db.close();}
}

function readInTransaction(db:DatabaseSync,merchant:string,domain:Domain):DomainSnapshot {
  const header=db.prepare("SELECT revision, metadata FROM merchant_domains WHERE merchant_id=? AND domain=?").get(merchant,domain) as {revision:number;metadata:string}|undefined;
  if (!header) return {version:0,metadata:{},entries:[]};
  const rows=db.prepare("SELECT kind, record_id, payload FROM merchant_records WHERE merchant_id=? AND domain=? ORDER BY kind,position").all(merchant,domain) as {kind:string;record_id:string;payload:string}[];
  return {version:header.revision,metadata:JSON.parse(header.metadata),entries:rows.map(r=>({kind:r.kind,id:r.record_id,value:JSON.parse(r.payload)}))};
}
export function readDomain(domain:Domain, merchant=currentMerchantId()):DomainSnapshot {
  merchantId(merchant);
  // Explicit full verification inside the transaction below; no duplicate pre-transaction scan.
  const db=openDatabaseInternal(false,false);
  try {
    db.exec("BEGIN");
    try { verifyAuditIntegrity(db); requireRuntimeScope(db,merchant); requireRuntimeSession(db,merchant); const snapshot=readInTransaction(db,merchant,domain); db.exec("COMMIT"); return snapshot; }
    catch(error) { db.exec("ROLLBACK"); throw error; }
  } finally { db.close(); }
}

// Runtime request scope always matches the authenticated context. Once the
// reserved CLI tenant is enrolled, unscoped legacy CLI calls cannot read or
// mutate its data; use an authenticated merchant or a separate demo DB.
function requireRuntimeScope(db:DatabaseSync, merchant:string):void {
  const active=merchantContext();
  if(active && active.id!==merchant)throw new Error("Merchant scope mismatch.");
  if(!active && merchant==="local-demo" && tableExists(db,"merchant_accounts") &&
     db.prepare("SELECT 1 FROM merchant_accounts WHERE id=?").get(merchant))
    throw new Error("Enrolled merchant requires explicit authenticated context.");
}
function requireRuntimeWriteKeyVersion(db:DatabaseSync,merchant:string):void {
  if(tableExists(db,"stallpay_key_state") && tableExists(db,"merchant_accounts") &&
      db.prepare("SELECT 1 FROM merchant_accounts WHERE id=?").get(merchant))assertCurrentKeyVersion(db);
}
function tableExists(db:DatabaseSync,name:string):boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name);
}
export function migrationWalletInTransaction(db:DatabaseSync,merchant:string):string|null {
  const account=tableExists(db,"merchant_accounts") ?
    db.prepare("SELECT merchant_public,disabled FROM merchant_accounts WHERE id=?").get(merchant) as {merchant_public:string;disabled:number}|undefined : undefined;
  if(account){if(account.disabled!==0)throw new Error("Target merchant is disabled.");return account.merchant_public;}
  if(merchant!=="local-demo")throw new Error("Target merchant does not exist. Provision and verify wallet ownership before migration.");
  return null;
}

// Recheck live role/session inside the domain transaction. A request that
// started before a role change cannot commit after its session was revoked.
// Background reconciliation deliberately has no human session.
function requireRuntimeSession(db:DatabaseSync,merchant:string,write=false):void {
  const ctx=merchantContext();
  if(!ctx?.sessionId)return;
  const permission=ctx.requiredPermission;
  if(!ctx.principalId||!permission)throw new Error("An authenticated staff permission is required.");
  if(write&&!["invoice.write","withdrawal.prepare","financial.approve","reconcile.run","agent.manage","testnet.sponsor"].includes(permission))
    throw new Error("Read-only staff permission cannot mutate financial records.");
  const row=db.prepare("SELECT s.created_at,s.last_seen,s.mfa_at,p.role,p.permissions FROM merchant_sessions s JOIN merchant_accounts a ON a.id=s.merchant_id JOIN merchant_principals p ON p.id=s.principal_id AND p.merchant_id=s.merchant_id WHERE s.id=? AND s.merchant_id=? AND s.principal_id=? AND s.revoked_at IS NULL AND a.disabled=0 AND p.disabled=0 AND p.totp_secret IS NOT NULL").get(ctx.sessionId,merchant,ctx.principalId) as {created_at:number,last_seen:number,mfa_at:number|null,role:string,permissions:string}|undefined;
  const now=Date.now();
  if(!row||!row.mfa_at||row.mfa_at>now||row.created_at>now||row.last_seen>now||now-row.created_at>=8*60*60_000||now-row.last_seen>=30*60_000||row.role!==ctx.role||row.mfa_at!==ctx.mfaAt||
    (permission!=="session"&&!storedPermissions(row.role,row.permissions).includes(permission))||
    (permission==="financial.approve"&&!isFreshMfa(row.mfa_at,now)))
    throw new Error("Merchant session or permission expired or revoked before database access.");
}
type ApprovalFields={id?:string;merchantId?:string;actor?:string;sessionId?:string;principalId?:string;principalRole?:string;mfaAt?:number};
function approvalOf(value:unknown):ApprovalFields|undefined {
  return (value as {authorization?:ApprovalFields}|null)?.authorization;
}
function enforceNewApprovals(db:DatabaseSync,merchant:string,entries:Entry[]):void {
  const old=db.prepare("SELECT record_id,payload FROM merchant_records WHERE merchant_id=? AND domain='store' AND kind='financialOperations'").all(merchant) as {record_id:string;payload:string}[];
  const prep=(value:unknown)=>(value as {preparation?:{actor?:string;merchantId:string;principalId?:string;sessionId?:string;separate:boolean}})?.preparation;
  const alreadyApproved=new Set(old.filter(r=>approvalOf(JSON.parse(r.payload))).map(r=>r.record_id));
  const oldPrep=new Map(old.map(r=>[r.record_id,prep(JSON.parse(r.payload))]));
  const currentEntries=new Map(entries.filter(e=>e.kind==="financialOperations").map(e=>[e.id,e.value]));
  for(const r of old){const oldValue=JSON.parse(r.payload);const newValue=currentEntries.get(r.record_id) as {challengeHash?:string}|undefined;if(oldValue.preparation&&(!newValue||JSON.stringify(prep(oldValue))!==JSON.stringify(prep(newValue))))throw new Error("Financial preparer is immutable.");if(newValue&&oldValue.challengeHash!==newValue.challengeHash||!newValue&&oldValue.challengeHash)throw new Error("SEP-10 challenge consumption is immutable.");}
  const account=tableExists(db,"merchant_accounts")?db.prepare("SELECT * FROM merchant_accounts WHERE id=?").get(merchant) as {merchant_key:string}|undefined:undefined;
  const separate=account?.merchant_key==="external:v1"||tableExists(db,"merchant_principals")&&Number((db.prepare("SELECT count(*) n FROM merchant_principals WHERE merchant_id=?").get(merchant) as {n:number}).n)>1;
  for(const entry of entries.filter(e=>e.kind==="financialOperations")){
    const previous=oldPrep.get(entry.id), next=prep(entry.value), approval=approvalOf(entry.value);
    if(oldPrep.has(entry.id)&&JSON.stringify(previous)!==JSON.stringify(next))throw new Error("Financial preparer is immutable.");
    if(!oldPrep.has(entry.id)&&account&&separate){const actor=merchantContext();if(!next||next.merchantId!==merchant||!next.separate||!((next.actor==="system"&&!actor?.principalId&&!actor?.sessionId&&(entry.value as {kind:string}).kind==="refund"&&!!actor)||(next.actor==="staff"&&next.principalId&&next.sessionId&&actor?.principalId===next.principalId&&actor.sessionId===next.sessionId)))throw new Error("Authenticated preparation identity required.");}
    if(approval&&!alreadyApproved.has(entry.id)&&(separate||next?.separate)&&(!next||next.merchantId!==merchant||(next.actor!=="system"&&(!next.principalId||next.principalId===approval.principalId))))throw new Error("Independent financial approver required.");
  }
  const prior=new Map(old.map(r=>[r.record_id,approvalOf(JSON.parse(r.payload))]));
  const current=new Map(entries.filter(e=>e.kind==="financialOperations").map(e=>[e.id,approvalOf(e.value)]));
  for(const [id,approval] of prior) {
    if(approval && JSON.stringify(current.get(id))!==JSON.stringify(approval))throw new Error("A consumed transaction authorization is immutable.");
  }
  for(const [id,approval] of current) {
    if(!approval || prior.get(id))continue;
    if(approval.actor==="authenticated-merchant") {
      if(approval.merchantId!==merchant || !approval.sessionId || !approval.principalId || !approval.principalRole || !tableExists(db,"merchant_sessions") || !tableExists(db,"merchant_accounts") || !tableExists(db,"merchant_principals"))
        throw new Error("Transaction approval requires an authenticated merchant session with a permitted principal and MFA.");
      const session=db.prepare("SELECT s.created_at,s.last_seen,s.mfa_at,p.role,p.permissions FROM merchant_sessions s JOIN merchant_accounts a ON a.id=s.merchant_id JOIN merchant_principals p ON p.id=s.principal_id AND p.merchant_id=s.merchant_id WHERE s.id=? AND s.merchant_id=? AND s.principal_id=? AND s.revoked_at IS NULL AND a.disabled=0 AND p.disabled=0 AND p.totp_secret IS NOT NULL").get(approval.sessionId,merchant,approval.principalId) as {created_at:number;last_seen:number;mfa_at:number|null;role:string;permissions:string}|undefined;
      const now=Date.now();
      if(!session || now-session.created_at>=8*60*60*1000 || now-session.last_seen>=30*60*1000 || session.created_at>now || session.last_seen>now)
        throw new Error("Transaction approval session expired or revoked before commit.");
      if(session.role!==approval.principalRole || !storedPermissions(session.role,session.permissions).includes("financial.approve") || !isFreshMfa(session.mfa_at,now) || session.mfa_at!==approval.mfaAt)
        throw new Error("Transaction approval permission or fresh MFA is unavailable before commit.");
    } else {
      // Existing disposable CLI demos do not have sessions. They can only use
      // the reserved legacy tenant when no merchant account owns that identity.
      const registered=tableExists(db,"merchant_accounts") && !!db.prepare("SELECT 1 FROM merchant_accounts WHERE id=?").get(merchant);
      if(merchant!=="local-demo" || registered || approval.actor!=="local-cli" || approval.merchantId!==merchant || approval.sessionId || approval.principalId || approval.mfaAt)
        throw new Error("Transaction approval requires an authenticated merchant session.");
    }
  }
}
function requireRecovered(db:DatabaseSync):void {
  if(db.prepare("SELECT 1 FROM stallpay_recovery_state WHERE singleton=1 AND cleared_at IS NULL").get())
    throw new Error("Database restored; ledger/provider reconciliation must be acknowledged before financial writes.");
}
export function assertRecoveryCleared():void {
  // First boot has no recovery snapshot. Existing files are checked read-only
  // so this guard never starts a nested write transaction.
  const existing=lstatSync(databasePath,{throwIfNoEntry:false});
  if(!existing)return;
  if(!existing.isFile() || existing.isSymbolicLink())throw new Error("Database path must be a regular file.");
  const db=new DatabaseSync(databasePath,{readOnly:true});
  try {db.exec("PRAGMA busy_timeout=10000");verifyAuditIntegrity(db);requireRecovered(db);}finally{db.close();}
}
export function acknowledgeRecovery(report:ReconciliationReport,dispositions:ReconciliationDisposition[]=[]):void {
  // Explicit full verification inside the transaction below; no duplicate pre-transaction scan.
  const db=openDatabaseInternal(false,false);
  try {
    withImmediateTransaction(db,()=>{
      verifyAuditIntegrity(db);
      const reconciliation=validateRecoveryReport(db,report,dispositions);
      const now=Date.now();
      const changed=db.prepare("UPDATE stallpay_recovery_state SET cleared_at=? WHERE singleton=1 AND cleared_at IS NULL").run(now).changes;
      if(!changed)throw new Error("No pending recovery reconciliation.");
      appendRecoveryAudit(db,"acknowledged",{acknowledgedAt:now,...reconciliation});
    });
  }finally{db.close();}
}
function replaceInTransaction(db:DatabaseSync,merchant:string,domain:Domain,version:number,metadata:Record<string,unknown>,entries:Entry[],legacyMigration=false) {
  requireRecovered(db);
  const prior=db.prepare("SELECT revision FROM merchant_domains WHERE merchant_id=? AND domain=?").get(merchant,domain) as {revision:number}|undefined;
  if ((prior?.revision ?? 0)!==version) throw new Error("Concurrent storage update; request may be reserved or outcome unknown. Reload and reconcile before retrying.");
  if(domain==="store" && !legacyMigration)enforceNewApprovals(db,merchant,entries);
  const actor=merchantContext() as (ReturnType<typeof merchantContext>&{principalId?:string;role?:string})|undefined;
  const auditActor=legacyMigration?{actor:"legacy-import"}:actor?
    {actor:actor.sessionId?"authenticated":"background",sessionId:actor.sessionId??null,principalId:actor.principalId??null}:
    {actor:"local-cli"};
  const transitions:Record<string,unknown>[]=[];
  if(domain==="store"){
    type OpSummary={state?:string;kind?:string;authorization?:{id?:string;principalId?:string};ledgerHash?:string};
    const priorRows=db.prepare("SELECT record_id,payload FROM merchant_records WHERE merchant_id=? AND domain='store' AND kind='financialOperations'").all(merchant) as {record_id:string;payload:string}[];
    const previous=new Map(priorRows.map(r=>[r.record_id,JSON.parse(r.payload) as OpSummary]));
    const safeId=(v:unknown)=>typeof v==="string"&&/^[A-Za-z0-9_-]{1,128}$/.test(v)?v:null;
    const state=(v:unknown)=>typeof v==="string"&&["starting","unknown","started","review","released","funded","completed","exception"].includes(v)?v:null;
    const kind=(v:unknown)=>v==="refund"||v==="withdrawal"?v:null;
    for(const entry of entries.filter(e=>e.kind==="financialOperations")){
      const before=previous.get(entry.id),after=entry.value as OpSummary;
      // IDs, states and public Testnet transaction hash only. No amount,
      // recipient details, provider secrets, XDR or free text is copied.
      if(JSON.stringify(before)!==JSON.stringify(after))transitions.push({operationId:safeId(entry.id),kind:kind(after.kind),from:state(before?.state),to:state(after.state),
        approvalId:safeId(after.authorization?.id),principalId:safeId(after.authorization?.principalId),ledgerHash:typeof after.ledgerHash==="string"&&/^[a-f0-9]{64}$/.test(after.ledgerHash)?after.ledgerHash:null});
      previous.delete(entry.id);
    }
    for(const [id,op] of previous)transitions.push({operationId:safeId(id),kind:kind(op.kind),from:state(op.state),to:"removed"});
  }
  db.prepare("INSERT INTO merchant_domains(merchant_id,domain,revision,metadata) VALUES(?,?,?,?) ON CONFLICT(merchant_id,domain) DO UPDATE SET revision=excluded.revision,metadata=excluded.metadata").run(merchant,domain,version+1,JSON.stringify(metadata));
  db.prepare("DELETE FROM merchant_records WHERE merchant_id=? AND domain=?").run(merchant,domain);
  const insert=db.prepare("INSERT INTO merchant_records(merchant_id,domain,kind,record_id,position,payload) VALUES(?,?,?,?,?,?)");
  const positions=new Map<string,number>();
  for (const entry of entries) {
    if (typeof entry.id!=="string" || !entry.id) throw new Error("Invalid financial record identifier.");
    const position=positions.get(entry.kind) ?? 0;
    insert.run(merchant,domain,entry.kind,entry.id,position,JSON.stringify(entry.value));
    positions.set(entry.kind,position+1);
  }
  appendFinancialDomainAudit(db,merchant,domain,{...auditActor,financialTransitions:transitions});
}
export function writeDomain(domain:Domain,version:number,metadata:Record<string,unknown>,entries:Entry[],merchant=currentMerchantId()):void {
  merchantId(merchant);
  // Explicit full verification inside the transaction below; no duplicate pre-transaction scan.
  const db=openDatabaseInternal(false,false);
  try { withImmediateTransaction(db,()=>{verifyAuditIntegrity(db);requireRuntimeScope(db,merchant);requireRuntimeSession(db,merchant,true);requireRuntimeWriteKeyVersion(db,merchant);replaceInTransaction(db,merchant,domain,version,metadata,entries);verifyAuditIntegrity(db);}); }
  finally { db.close(); }
}

// All legacy domains import as one SQLite transaction. No overwrite, no deletion
// of source files, and no migration triggered implicitly by an API request.
export function importDomains(merchant:string,domains:{domain:Domain;metadata:Record<string,unknown>;entries:Entry[]}[],validateOwnership:(wallet:string|null)=>void):void {
  merchantId(merchant);
  // Explicit full verification inside the transaction below; no duplicate pre-transaction scan.
  const db=openDatabaseInternal(false,false);
  try {
    withImmediateTransaction(db,()=>{
      verifyAuditIntegrity(db);
      requireRuntimeWriteKeyVersion(db,merchant);
      if (db.prepare("SELECT 1 FROM merchant_domains WHERE merchant_id=? LIMIT 1").get(merchant)) throw new Error("Target merchant already has financial data; migration refuses to overwrite.");
      validateOwnership(migrationWalletInTransaction(db,merchant));
      for(const d of domains) replaceInTransaction(db,merchant,d.domain,0,d.metadata,d.entries,true);
      verifyAuditIntegrity(db);
    });
  } finally { db.close(); }
}

const tails=new Map<string,Promise<unknown>>();
export function serializeDomain<T>(domain:Domain,task:()=>Promise<T>,merchant=currentMerchantId()):Promise<T> {
  merchantId(merchant);
  const key=merchant+":"+domain;
  const prior=tails.get(key) ?? Promise.resolve();
  const result=prior.then(task,task);
  const tail=result.catch(()=>undefined);
  tails.set(key,tail);
  void tail.then(()=>{if(tails.get(key)===tail)tails.delete(key);});
  return result;
}

export function verifyDatabase(file:string,checkpoint?:AuditCheckpoint) {
  const db=new DatabaseSync(file,{readOnly:true});
  try {
    const rows=db.prepare("PRAGMA integrity_check").all();
    if(rows.length!==1 || Object.values(rows[0])[0]!=="ok" || db.prepare("PRAGMA foreign_key_check").all().length) throw new Error("SQLite integrity or foreign-key check failed.");
    const version=db.prepare("SELECT version FROM stallpay_schema_version WHERE singleton=1").get() as {version:number}|undefined;
    if(version?.version!==SCHEMA_VERSION || !["merchant_domains","merchant_records","stallpay_recovery_state","stallpay_audit_meta","stallpay_audit_chain"].every(name=>tableExists(db,name))) throw new Error("Backup schema version or required tables mismatch.");
    if(checkpoint)verifyAuditCheckpoint(db,checkpoint);else verifyAuditIntegrity(db);
  } finally { db.close(); }
}

export async function backupDatabase(destination:string):Promise<void> {
  destination=path.resolve(destination);
  if(destination===databasePath) throw new Error("Backup destination must differ from live database.");
  const source=lstatSync(databasePath,{throwIfNoEntry:false});
  if(!source||!source.isFile()||source.isSymbolicLink())throw new Error("Existing regular live database required for backup.");
  if(lstatSync(destination,{throwIfNoEntry:false})||existsSync(destination+"-wal")||existsSync(destination+"-shm"))throw new Error("Backup destination already exists (EEXIST).");
  mkdirSync(path.dirname(destination),{recursive:true,mode:0o700});
  const temporary=path.join(path.dirname(destination),".backup-"+randomUUID()+".sqlite");
  closeSync(openSync(temporary,"wx",0o600));
  let db:DatabaseSync|undefined;
  try {
    db=openDatabase();
    await backup(db,temporary);
    // Online backup inherits WAL mode. Normalize a private copy to rollback
    // journal mode, fully verify, fsync, then exclusively publish one file.
    const copy=new DatabaseSync(temporary);
    try { copy.exec("PRAGMA busy_timeout=10000; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;"); }
    finally { copy.close(); }
    verifyDatabase(temporary);
    if(existsSync(temporary+"-wal") || existsSync(temporary+"-shm"))throw new Error("Backup is not a standalone file.");
    const fd=openSync(temporary,"r");try{fsyncSync(fd);}finally{closeSync(fd);}
    linkSync(temporary,destination);
    if(process.platform!=="win32"){const parent=openSync(path.dirname(destination),"r");try{fsyncSync(parent);}finally{closeSync(parent);}}
  }finally{
    db?.close();
    for(const file of [temporary,temporary+"-wal",temporary+"-shm",temporary+"-journal"])if(existsSync(file))unlinkSync(file);
  }
}

// Recovery intentionally creates a fresh database; never replace a live file or
// its WAL. Stop services and switch the data directory only after verification.
export function restoreDatabase(source:string,destination:string,checkpoint?:AuditCheckpoint):void {
  source=path.resolve(source); destination=path.resolve(destination);
  if(existsSync(source+"-wal") || existsSync(source+"-shm")) throw new Error("Restore requires a standalone SQLite backup, not a live WAL database.");
  verifyDatabase(source,checkpoint);
  if(existsSync(destination) || existsSync(destination+"-wal") || existsSync(destination+"-shm")) throw new Error("Restore destination already exists (EEXIST); use a fresh directory.");
  mkdirSync(path.dirname(destination),{recursive:true,mode:0o700});
  const temporary=path.join(path.dirname(destination),".restore-"+randomUUID()+".sqlite");
  try {
    copyFileSync(source,temporary,constants.COPYFILE_EXCL);
    chmodSync(temporary,0o600);
    const restored=new DatabaseSync(temporary);
    try {
      restored.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
      withImmediateTransaction(restored,()=>{
        // Sessions that were revoked after the backup must not be resurrected.
        verifyAuditIntegrity(restored);
        const now=Date.now();
        if(tableExists(restored,"merchant_sessions"))restored.prepare("UPDATE merchant_sessions SET revoked_at=COALESCE(revoked_at,?)").run(now);
        restored.prepare("INSERT INTO stallpay_recovery_state(singleton,restored_at,cleared_at) VALUES(1,?,NULL) ON CONFLICT(singleton) DO UPDATE SET restored_at=excluded.restored_at,cleared_at=NULL").run(now);
        appendIdentityAudit(restored,"restore-session-revocation");
        appendRecoveryAudit(restored,"restored",{restoredAt:now});
        verifyAuditIntegrity(restored);
      });
    }finally{restored.close();}
    verifyDatabase(temporary);
    const fd=openSync(temporary,"r");
    try{fsyncSync(fd);}finally{closeSync(fd);}
    // Atomic exclusive publication: never expose unrevoked sessions or silently
    // replace another database if a writer races recovery.
    linkSync(temporary,destination);
    if(process.platform!=="win32"){const parent=openSync(path.dirname(destination),"r");try{fsyncSync(parent);}finally{closeSync(parent);}}
  }finally{
    for(const file of [temporary,temporary+"-wal",temporary+"-shm",temporary+"-journal"])if(existsSync(file))unlinkSync(file);
  }
}
