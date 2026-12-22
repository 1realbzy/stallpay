import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { channel } from "node:diagnostics_channel";
import { performance } from "node:perf_hooks";
const verifyMetrics=channel("stallpay.audit.verify");

const ZERO="0".repeat(64);
const HEX=/^[a-f0-9]{64}$/;
type ChainRow={seq:number; happened_at:number; kind:string; payload:string; previous_mac:string; mac:string};
type ChainMeta={chain_id:string; format:number};
type DomainHeader={merchant_id:string;domain:string;revision:number;metadata:string};
type AuditRow={id:string;merchant_id:string|null;session_id:string|null;principal_id:string|null;action:string;outcome:string;request_id:string|null;happened_at:number};
export type MerchantAuditInput={id?:string;merchantId?:string|null;sessionId?:string|null;principalId?:string|null;action:string;outcome:string;requestId?:string|null;happenedAt?:number};
export type AuditCheckpoint={format:1;chainId:string;sequence:number;tailMac:string;createdAt:number;signature:string};

export function assertAuditKey():Buffer {
  const raw=process.env.STALLPAY_AUDIT_KEY ?? "";
  const key=Buffer.from(raw,"base64");
  if(!/^[A-Za-z0-9+/]{43}=$/.test(raw)||key.length!==32||key.toString("base64")!==raw)
    throw new Error("A separate random 32-byte base64 STALLPAY_AUDIT_KEY is required.");
  if(raw===process.env.STALLPAY_MASTER_KEY)throw new Error("Audit key and encryption master key must be different.");
  return key;
}
function hmac(label:string,data:unknown,key=assertAuditKey()):string {
  return createHmac("sha256",key).update(label+"\0"+JSON.stringify(data)).digest("hex");
}
function digest(data:unknown):string {return createHash("sha256").update(JSON.stringify(data)).digest("hex");}
function equal(a:unknown,b:unknown):boolean {
  return typeof a==="string"&&typeof b==="string"&&HEX.test(a)&&HEX.test(b)&&timingSafeEqual(Buffer.from(a,"hex"),Buffer.from(b,"hex"));
}
function requireTx(db:DatabaseSync) {
  if(!db.isTransaction)throw new Error("Audit event must be appended in the same database transaction as its operation.");
}
function exists(db:DatabaseSync,table:string):boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
}
function principalColumn(db:DatabaseSync):boolean {
  return db.prepare("PRAGMA table_info(merchant_audit)").all().some(c=>c.name==="principal_id");
}
function authRows(db:DatabaseSync):AuditRow[] {
  if(!exists(db,"merchant_audit"))return [];
  return db.prepare(`SELECT id,merchant_id,session_id,${principalColumn(db)?"principal_id":"NULL AS principal_id"},action,outcome,request_id,happened_at FROM merchant_audit ORDER BY happened_at,id`).all() as unknown as AuditRow[];
}
function meta(db:DatabaseSync):ChainMeta {
  const m=db.prepare("SELECT chain_id,format FROM stallpay_audit_meta WHERE singleton=1").get() as ChainMeta|undefined;
  if(!m||m.format!==1||typeof m.chain_id!=="string"||!m.chain_id)throw new Error("Audit chain metadata missing or invalid.");
  return m;
}
function rowMac(chainId:string,row:Omit<ChainRow,"mac">,key=assertAuditKey()):string {
  return hmac("stallpay-audit-entry-v1",[chainId,row.seq,row.happened_at,row.kind,row.payload,row.previous_mac],key);
}
function verifyRows(db:DatabaseSync):{chainId:string;rows:ChainRow[];sequence:number;tailMac:string} {
  const {chain_id:chainId}=meta(db);
  const rows=db.prepare("SELECT seq,happened_at,kind,payload,previous_mac,mac FROM stallpay_audit_chain ORDER BY seq").all() as unknown as ChainRow[];
  if(!rows.length||rows[0].kind!=="genesis")throw new Error("Audit chain genesis missing.");
  const key=assertAuditKey(); // validated on every traversal, never cached across transactions
  let previous=ZERO, sequence=0;
  for(const row of rows){
    if(row.seq!==sequence+1||!Number.isSafeInteger(row.happened_at)||row.previous_mac!==previous||!equal(row.mac,rowMac(chainId,row,key)))
      throw new Error("Audit chain integrity verification failed.");
    let parsed:unknown;
    try{parsed=JSON.parse(row.payload);}catch{throw new Error("Audit chain payload invalid.");}
    if(!parsed||typeof parsed!=="object"||Array.isArray(parsed))throw new Error("Audit chain payload invalid.");
    if((row.kind==="genesis")!==(row.seq===1))throw new Error("Audit genesis inconsistent.");
    previous=row.mac;sequence=row.seq;
  }
  return {chainId,rows,sequence,tailMac:previous};
}
function append(db:DatabaseSync,kind:string,payload:Record<string,unknown>,verify=true):void {
  requireTx(db);
  const chain=meta(db);
  let prior:{seq:number;mac:string}|undefined;
  if(verify){
    const checked=verifyRows(db);
    prior={seq:checked.sequence,mac:checked.tailMac};
  }else prior=db.prepare("SELECT seq,mac FROM stallpay_audit_chain ORDER BY seq DESC LIMIT 1").get() as {seq:number;mac:string}|undefined;
  const row={seq:(prior?.seq??0)+1,happened_at:Date.now(),kind,payload:JSON.stringify(payload),previous_mac:prior?.mac??ZERO};
  db.prepare("INSERT INTO stallpay_audit_chain(seq,happened_at,kind,payload,previous_mac,mac) VALUES(?,?,?,?,?,?)")
    .run(row.seq,row.happened_at,row.kind,row.payload,row.previous_mac,rowMac(chain.chain_id,row));
}
function domainHeaders(db:DatabaseSync):DomainHeader[] {
  return db.prepare("SELECT merchant_id,domain,revision,metadata FROM merchant_domains ORDER BY merchant_id,domain").all() as unknown as DomainHeader[];
}
function domainDigest(db:DatabaseSync,header:DomainHeader):string {
  const rows=db.prepare("SELECT kind,record_id,position,payload FROM merchant_records WHERE merchant_id=? AND domain=? ORDER BY kind,position,record_id").all(header.merchant_id,header.domain);
  return digest([header.merchant_id,header.domain,header.revision,header.metadata,rows]);
}
function domainPayload(db:DatabaseSync,header:DomainHeader) {
  return {merchantId:header.merchant_id,domain:header.domain,revision:header.revision,digest:domainDigest(db,header)};
}
// Stable authorization state is also anchored, including hashed session tokens
// and revocations. last_seen is the only intentionally volatile session field
// excluded; rate limit counters are not authority state.
function identityDigest(db:DatabaseSync):string {
  const tables=["merchant_accounts","merchant_principals","merchant_sessions","merchant_recovery_codes","merchant_mfa_recovery_codes","merchant_identity_schema"];
  const values=tables.map(table=>{
    if(!exists(db,table))return [table,[]];
    const rows=db.prepare(`SELECT * FROM ${table}`).all();
    const normalized=rows.map(row=>Object.entries(row).filter(([k,v])=>!(table==="merchant_sessions"&&k==="last_seen")&&v!==null).sort(([a],[b])=>a<b?-1:a>b?1:0));
    normalized.sort((a,b)=>{const left=JSON.stringify(a),right=JSON.stringify(b);return left<right?-1:left>right?1:0;});
    return [table,normalized];
  });
  return digest(values);
}
function recoveryDigest(db:DatabaseSync):string|null {
  const row=db.prepare("SELECT restored_at,cleared_at FROM stallpay_recovery_state WHERE singleton=1").get();
  return row?digest(row):null;
}
function authPayload(row:AuditRow) {
  // Keep only the ID and digest in the chain. The mirrored auth audit table
  // contains already-allowlisted route template/action and outcome.
  return {id:row.id,digest:digest(row)};
}

// Called by schema migration, in its own transaction. Historical rows are
// explicitly marked legacy; their pre-migration authenticity is not asserted.
export function initializeAuditChain(db:DatabaseSync,legacy:boolean):void {
  requireTx(db);
  assertAuditKey();
  db.exec(`
    CREATE TABLE stallpay_audit_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),chain_id TEXT NOT NULL UNIQUE,format INTEGER NOT NULL CHECK(format=1)) STRICT;
    CREATE TABLE stallpay_audit_chain(seq INTEGER PRIMARY KEY CHECK(seq>=1),happened_at INTEGER NOT NULL,kind TEXT NOT NULL,payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object'),previous_mac TEXT NOT NULL,mac TEXT NOT NULL) STRICT;
    CREATE TRIGGER stallpay_audit_no_update BEFORE UPDATE ON stallpay_audit_chain BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;
    CREATE TRIGGER stallpay_audit_no_delete BEFORE DELETE ON stallpay_audit_chain BEGIN SELECT RAISE(ABORT,'Audit records are append-only'); END;
    CREATE TRIGGER stallpay_audit_meta_no_update BEFORE UPDATE ON stallpay_audit_meta BEGIN SELECT RAISE(ABORT,'Audit metadata is immutable'); END;
    CREATE TRIGGER stallpay_audit_meta_no_delete BEFORE DELETE ON stallpay_audit_meta BEGIN SELECT RAISE(ABORT,'Audit metadata is immutable'); END;
  `);
  db.prepare("INSERT INTO stallpay_audit_meta VALUES(1,?,1)").run(randomUUID());
  append(db,"genesis",{legacyBootstrap:legacy},false);
  for(const header of domainHeaders(db))append(db,"legacy-domain",domainPayload(db,header),false);
  for(const row of authRows(db))append(db,"legacy-auth",authPayload(row),false);
  const recovery=recoveryDigest(db);
  if(recovery)append(db,"recovery",{action:"legacy-snapshot",stateDigest:recovery},false);
  append(db,"identity",{reason:legacy?"legacy-bootstrap":"fresh-schema",digest:identityDigest(db)},false);
}

export function appendFinancialDomainAudit(db:DatabaseSync,merchantId:string,domain:string,details:Record<string,unknown>={}):void {
  requireTx(db);
  const header=db.prepare("SELECT merchant_id,domain,revision,metadata FROM merchant_domains WHERE merchant_id=? AND domain=?").get(merchantId,domain) as DomainHeader|undefined;
  if(!header)throw new Error("Audited financial domain missing.");
  append(db,"domain",{...details,...domainPayload(db,header)});
}

export function appendMerchantAudit(db:DatabaseSync,input:MerchantAuditInput):void {
  requireTx(db);
  const row:AuditRow={id:input.id??randomUUID(),merchant_id:input.merchantId??null,session_id:input.sessionId??null,principal_id:input.principalId??null,
    action:input.action,outcome:input.outcome,request_id:input.requestId??null,happened_at:input.happenedAt??Date.now()};
  if(principalColumn(db)){
    db.prepare("INSERT INTO merchant_audit(id,merchant_id,session_id,principal_id,action,outcome,request_id,happened_at) VALUES(?,?,?,?,?,?,?,?)")
      .run(row.id,row.merchant_id,row.session_id,row.principal_id,row.action,row.outcome,row.request_id,row.happened_at);
  }else{
    if(row.principal_id!==null)throw new Error("Audit principal schema missing.");
    db.prepare("INSERT INTO merchant_audit(id,merchant_id,session_id,action,outcome,request_id,happened_at) VALUES(?,?,?,?,?,?,?)")
      .run(row.id,row.merchant_id,row.session_id,row.action,row.outcome,row.request_id,row.happened_at);
  }
  append(db,"auth",{...authPayload(row),identityDigest:identityDigest(db)});
}

export function appendIdentityAudit(db:DatabaseSync,reason:string):void {
  if(!/^[a-z0-9-]{1,80}$/.test(reason))throw new Error("Invalid identity audit reason.");
  append(db,"identity",{reason,digest:identityDigest(db)});
}
export function appendRecoveryAudit(db:DatabaseSync,action:"restored"|"acknowledged",details:Record<string,unknown>):void {
  append(db,"recovery",{action,...details,stateDigest:recoveryDigest(db)});
}

function verifyInside(db:DatabaseSync) {
  const chain=verifyRows(db);
  const domains=new Map<string,{digest:string;revision:number}>();
  const auth=new Map<string,string>();
  let recovery:string|null=null;
  let identity:string|undefined;
  for(const row of chain.rows){
    const p=JSON.parse(row.payload) as Record<string,unknown>;
    if(row.kind==="domain"||row.kind==="legacy-domain"){
      if(typeof p.merchantId!=="string"||typeof p.domain!=="string"||!Number.isSafeInteger(p.revision)||typeof p.digest!=="string"||!HEX.test(p.digest))
        throw new Error("Invalid audited domain record.");
      const key=JSON.stringify([p.merchantId,p.domain]);
      const prior=domains.get(key);
      if(prior&&Number(p.revision)!==prior.revision+1)throw new Error("Audited domain revision discontinuity.");
      domains.set(key,{digest:p.digest,revision:Number(p.revision)});
    }else if(row.kind==="auth"||row.kind==="legacy-auth"){
      if(typeof p.id!=="string"||typeof p.digest!=="string"||!HEX.test(p.digest)||auth.has(p.id))throw new Error("Invalid mirrored auth audit record.");
      auth.set(p.id,p.digest);
      if(row.kind==="auth"){if(typeof p.identityDigest!=="string"||!HEX.test(p.identityDigest))throw new Error("Auth entry missing identity digest.");identity=p.identityDigest;}
    }else if(row.kind==="identity"){
      if(typeof p.digest!=="string"||!HEX.test(p.digest))throw new Error("Invalid identity audit entry.");
      identity=p.digest;
    }else if(row.kind==="recovery"){
      if(typeof p.stateDigest!=="string"||!HEX.test(p.stateDigest))throw new Error("Invalid recovery audit entry.");
      recovery=p.stateDigest;
    }else if(row.kind!=="genesis")throw new Error("Unknown audit entry kind.");
  }
  for(const header of domainHeaders(db)){
    const key=JSON.stringify([header.merchant_id,header.domain]);
    const expected=domains.get(key);
    if(!expected||expected.revision!==header.revision||!equal(expected.digest,domainDigest(db,header)))throw new Error("Financial domain does not match authenticated audit history.");
    domains.delete(key);
  }
  if(domains.size)throw new Error("Audited financial domain missing from database.");
  for(const row of authRows(db)){
    if(!equal(auth.get(row.id),authPayload(row).digest))throw new Error("Auth audit row does not match authenticated audit history.");
    auth.delete(row.id);
  }
  if(auth.size)throw new Error("Mirrored auth audit row missing from database.");
  if(recovery!==recoveryDigest(db))throw new Error("Recovery fence does not match authenticated audit history.");
  if(!equal(identity,identityDigest(db)))throw new Error("Authorization identity state does not match authenticated audit history.");
  return {chainId:chain.chainId,sequence:chain.sequence,tailMac:chain.tailMac};
}
export function verifyAuditIntegrity(db:DatabaseSync):{chainId:string;sequence:number;tailMac:string} {
  const began=verifyMetrics.hasSubscribers?performance.now():undefined;
  try {
  assertAuditKey();
  if(db.isTransaction)return verifyInside(db);
  db.exec("BEGIN");
  try{const result=verifyInside(db);db.exec("COMMIT");return result;}
  catch(error){try{db.exec("ROLLBACK");}catch{}throw error;}
  }finally{if(began!==undefined)verifyMetrics.publish({durationMs:performance.now()-began});}
}
function checkpointSignature(c:Omit<AuditCheckpoint,"signature">):string {
  return hmac("stallpay-external-checkpoint-v1",[c.format,c.chainId,c.sequence,c.tailMac,c.createdAt]);
}
export function createAuditCheckpoint(db:DatabaseSync):AuditCheckpoint {
  const state=verifyAuditIntegrity(db);
  const checkpoint={format:1 as const,chainId:state.chainId,sequence:state.sequence,tailMac:state.tailMac,createdAt:Date.now()};
  return {...checkpoint,signature:checkpointSignature(checkpoint)};
}
export function verifyAuditCheckpoint(db:DatabaseSync,checkpoint:AuditCheckpoint):void {
  const state=verifyAuditIntegrity(db);
  if(!checkpoint||checkpoint.format!==1||typeof checkpoint.chainId!=="string"||!Number.isSafeInteger(checkpoint.sequence)||checkpoint.sequence<1||!Number.isSafeInteger(checkpoint.createdAt)||!equal(checkpoint.signature,checkpointSignature(checkpoint)))
    throw new Error("External audit checkpoint signature invalid.");
  if(checkpoint.chainId!==state.chainId||checkpoint.sequence>state.sequence)
    throw new Error("Database is older than or does not match trusted audit checkpoint; possible truncation or stale backup.");
  const row=db.prepare("SELECT mac FROM stallpay_audit_chain WHERE seq=?").get(checkpoint.sequence) as {mac:string}|undefined;
  if(!row||!equal(row.mac,checkpoint.tailMac))throw new Error("External audit checkpoint does not match this chain.");
}

// Domain separation prevents an audit checkpoint signature being substituted
// for a reconciliation report signature (or vice versa).
export function signReconciliationReport(report:unknown):string {
  return hmac("stallpay-reconciliation-report-v1",report);
}
export function verifyReconciliationReportSignature(report:unknown,signature:unknown):boolean {
  return equal(signature,signReconciliationReport(report));
}
