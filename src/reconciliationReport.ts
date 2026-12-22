import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { assetKey } from "./assets.ts";
import { verifyAuditIntegrity, signReconciliationReport, verifyReconciliationReportSignature } from "./auditIntegrity.ts";

type Obj=Record<string,unknown>;
type Row={merchant_id:string;domain:string;kind:string;record_id:string;payload:string};
export type Finding={issueId:string;merchantId:string;kind:string;recordId:string;code:string;severity:"blocking"|"manual-review"};
type ReportBody={format:1;generatedAt:number;chainId:string;sequence:number;tailMac:string;recoveryRequired:boolean;restoredAt:number|null;
  summary:{merchants:number;invoices:number;payments:number;financialOperations:number;completedOperations:number;simulatedCompletedWithdrawals:number;blocking:number;manualReview:number};
  findings:Finding[];localOnly:true};
export type ReconciliationReport=ReportBody&{signature:string};
export type ReconciliationDisposition={issueId:string;resolution:"confirmed-ledger"|"confirmed-provider"|"confirmed-no-effect"|"manual-accounting-review";evidenceReference:string};
const HASH=/^[a-f0-9]{64}$/;
function sha(v:unknown){return createHash("sha256").update(JSON.stringify(v)).digest("hex")}
function object(v:unknown):Obj{return v&&typeof v==="object"&&!Array.isArray(v)?v as Obj:{}}
function text(v:unknown):string{return typeof v==="string"?v:""}
function amount(v:unknown):bigint|null {
  if(typeof v!=="string"||!/^\d{1,16}(\.\d{1,7})?$/.test(v))return null;
  const [whole,frac=""]=v.split(".");
  return BigInt(whole)*10_000_000n+BigInt(frac.padEnd(7,"0"));
}
function sameAmount(a:unknown,b:unknown):boolean {
  const left=amount(a),right=amount(b);return left!==null&&right!==null&&left===right;
}
function ids(value:unknown):string[]|null {
  return Array.isArray(value)&&value.every(v=>typeof v==="string")&&new Set(value).size===value.length?value:null;
}
function date(v:unknown):number {return typeof v==="string"?Date.parse(v):NaN;}

function generateInside(db:DatabaseSync,generatedAt:number):ReconciliationReport {
  const chain=verifyAuditIntegrity(db);
  const recovery=db.prepare("SELECT restored_at,cleared_at FROM stallpay_recovery_state WHERE singleton=1").get() as {restored_at:number;cleared_at:number|null}|undefined;
  const headers=db.prepare("SELECT DISTINCT merchant_id FROM merchant_domains ORDER BY merchant_id").all() as {merchant_id:string}[];
  const rows=db.prepare("SELECT merchant_id,domain,kind,record_id,payload FROM merchant_records ORDER BY merchant_id,domain,kind,position,record_id").all() as unknown as Row[];
  const findings:Finding[]=[];
  let invoices=0,payments=0,financialOperations=0,completedOperations=0,simulatedCompletedWithdrawals=0;
  for(const {merchant_id:merchantId} of headers){
    const tenant=rows.filter(r=>r.merchant_id===merchantId);
    const records=(domain:string,kind:string)=>new Map(tenant.filter(r=>r.domain===domain&&r.kind===kind).map(r=>[r.record_id,object(JSON.parse(r.payload))]));
    const ops=records("store","financialOperations"), cashouts=records("store","cashouts"), proposals=records("store","proposals"),
      tenantInvoices=records("store","invoices"), tenantPayments=records("store","payments"), payouts=records("store","observedPayouts"),
      proofs=records("proofs","proofs"), mocks=records("mock","transactions");
    invoices+=tenantInvoices.size;payments+=tenantPayments.size;financialOperations+=ops.size;
    const issue=(kind:string,recordId:string,code:string,severity:Finding["severity"])=>{
      const issueId=sha([merchantId,kind,recordId,code]);
      if(!findings.some(f=>f.issueId===issueId))findings.push({issueId,merchantId,kind,recordId,code,severity});
    };
    const checkIdentity=(kind:string,id:string,value:Obj)=>{if(value.id!==id)issue(kind,id,"record-identity-mismatch","blocking");};

    for(const [id,op] of ops){
      checkIdentity("operation",id,op);
      const state=text(op.state),kind=text(op.kind),terms=object(op.terms),auth=object(op.authorization);
      const validStates=["starting","unknown","started","review","released","funded","completed","exception"];
      if(!validStates.includes(state)||!["refund","withdrawal"].includes(kind)){issue("operation",id,"invalid-operation-state-or-kind","blocking");continue;}
      const hasAuth=!!op.authorization;
      if(hasAuth){
        const bound=auth.merchantId===merchantId&&((auth.actor==="local-cli"&&merchantId==="local-demo"&&!auth.sessionId)||(auth.actor==="authenticated-merchant"&&!!auth.sessionId));
        if(!bound)issue("operation",id,"legacy-or-unbound-authorization","manual-review");
        if(auth.actor==="authenticated-merchant"&&!auth.principalId)issue("operation",id,"approval-predates-principal-binding","manual-review");
        const approvedAt=date(auth.approvedAt),consumedAt=date(auth.consumedAt),expiry=date(auth.expiresAt);
        if(!HASH.test(text(terms.hash))||!terms.source||!terms.recipient||!terms.asset||amount(terms.amount)===null||
           auth.revision!==terms.revision||auth.expiresAt!==terms.expiresAt||!Number.isFinite(approvedAt)||!Number.isFinite(consumedAt)||!Number.isFinite(expiry)||
           consumedAt<approvedAt||consumedAt>expiry)issue("operation",id,"authorization-evidence-inconsistent","blocking");
      }
      if(["released","funded","completed"].includes(state)&&!hasAuth)issue("operation",id,"state-without-authorization","blocking");
      if(op.ledgerHash&&(!HASH.test(text(op.ledgerHash))||op.ledgerHash!==terms.hash))issue("operation",id,"ledger-hash-mismatch","blocking");
      if(state!=="completed"){
        issue("operation",id,"nonterminal-"+state,"manual-review");
        continue;
      }
      completedOperations++;
      if(!op.ledgerHash)issue("operation",id,"completed-without-ledger-hash","blocking");
      if(kind==="withdrawal"){
        const claims=[...cashouts.values()].filter(c=>c.operationId===id);
        const c=claims[0];
        if(claims.length!==1||!c||op.resourceId!==c.id||c.status!=="completed"){issue("operation",id,"completed-withdrawal-record-mismatch","blocking");continue;}
        if(c.mock!==true){issue("operation",id,"non-mock-payout-not-independently-demonstrated","manual-review");continue;}
        if(!op.payoutReference||!c.settlementVerifiedAt||object(c.memoCheck).ok!==true||
          object(c.transaction).stellar_transaction_id!==op.ledgerHash||object(c.transaction).external_transaction_id!==op.payoutReference)
          issue("operation",id,"withdrawal-settlement-evidence-mismatch","blocking");
        const mock=mocks.get(text(c.anchorTxId));
        if(!mock)issue("operation",id,"simulated-settlement-record-missing","manual-review");
        else if(mock.status!=="completed"||mock.stellar_transaction_id!==op.ledgerHash||mock.external_transaction_id!==op.payoutReference||
          mock.account!==terms.source||!sameAmount(mock.amount_in,terms.amount))issue("operation",id,"simulated-settlement-record-mismatch","blocking");
        const matchedProofs=[...proofs.values()].filter(p=>p.kind==="cashout"&&p.anchorTxId===c.anchorTxId&&p.status==="completed");
        if(!matchedProofs.length)issue("operation",id,"withdrawal-proof-missing","manual-review");
        else if(matchedProofs.length!==1||matchedProofs.some(p=>p.txHash!==op.ledgerHash||!sameAmount(p.amount,terms.amount)||p.asset!==terms.asset||
          p.from!==terms.source||p.to!==terms.recipient||p.memo!==terms.memo))issue("operation",id,"withdrawal-proof-mismatch","blocking");
        // Count only records that have all local evidence; never label this a
        // real mobile money payout or freshly verified public ledger execution.
        if(!findings.some(f=>f.merchantId===merchantId&&f.recordId===id&&f.kind==="operation"))simulatedCompletedWithdrawals++;
      }else{
        const linked=[...proposals.values()].filter(p=>p.operationId===id);
        const proposal=linked[0],payout=payouts.get(text(op.ledgerOperationId));
        if(linked.length!==1||!proposal||proposal.status!=="completed"||proposal.refundTxHash!==op.ledgerHash||
          proposal.refundProofId!=="payout:"+op.ledgerOperationId)issue("operation",id,"completed-refund-proposal-mismatch","blocking");
        const invoice=tenantInvoices.get(text(proposal?.invoiceId));
        if(!invoice||!ids(invoice.refundPaymentIds)?.includes(text(op.ledgerOperationId)))issue("operation",id,"completed-refund-invoice-mismatch","blocking");
        if(!payout)issue("operation",id,"refund-ledger-operation-record-missing","manual-review");
        else if(payout.transactionHash!==op.ledgerHash||payout.from!==terms.source||payout.to!==terms.recipient||payout.asset!==terms.asset||
          payout.memo!==terms.memo||!sameAmount(payout.amount,terms.amount)||!Number.isFinite(date(payout.createdAt))||
          date(payout.createdAt)<date(auth.approvedAt)||date(payout.createdAt)>date(auth.expiresAt))
          issue("operation",id,"refund-ledger-operation-mismatch","blocking");
        const proof=proofs.get("payout:"+op.ledgerOperationId);
        if(!proof)issue("operation",id,"refund-proof-missing","manual-review");
        else if(proof.kind!=="payout"||proof.status!=="refund_sent"||proof.txHash!==op.ledgerHash||proof.operationId!==op.ledgerOperationId||
          !sameAmount(proof.amount,terms.amount)||proof.asset!==terms.asset||proof.from!==terms.source||proof.to!==terms.recipient||
          proof.memo!==terms.memo)issue("operation",id,"refund-proof-mismatch","blocking");
      }
    }
    for(const [id,c] of cashouts){
      checkIdentity("withdrawal",id,c);
      const op=ops.get(text(c.operationId));
      if(!op||op.resourceId!==id)issue("withdrawal",id,"orphan-withdrawal",c.status==="completed"?"blocking":"manual-review");
    }
    for(const [id,m] of mocks){
      checkIdentity("mock",id,m);
      if(![...cashouts.values()].some(c=>c.mock===true&&c.anchorTxId===id))issue("mock",id,"orphan-mock-transaction","manual-review");
    }
    for(const [id,p] of payouts){
      checkIdentity("observed-payout",id,p);
      if(text(p.memo).startsWith("RF-")&&![...ops.values()].some(o=>o.kind==="refund"&&o.ledgerOperationId===id&&o.state==="completed"))
        issue("observed-payout",id,"unreconciled-refund-ledger-operation","manual-review");
    }
    for(const [id,p] of tenantPayments){
      checkIdentity("payment",id,p);
      if(p.invoiceId===null||p.match==="unmatched")issue("payment",id,"unmatched-incoming-payment","manual-review");
      else if(typeof p.invoiceId!=="string"||!ids(tenantInvoices.get(p.invoiceId)?.paymentIds)?.includes(id))
        issue("payment",id,"payment-invoice-link-inconsistent","blocking");
    }
    for(const [id,invoice] of tenantInvoices){
      checkIdentity("invoice",id,invoice);
      const incoming=ids(invoice.paymentIds),refunds=ids(invoice.refundPaymentIds??[]);
      const expected=amount(invoice.amountXlm),paid=amount(invoice.paidXlm),refunded=amount(invoice.refundedXlm??"0");
      if(!incoming||!refunds||expected===null||paid===null||refunded===null||refunded>paid){
        issue("invoice",id,"invalid-invoice-accounting-fields","blocking");continue;
      }
      const invoiceAsset=invoice.asset===undefined||invoice.asset==="XLM"?"XLM":invoice.asset==="USDC"?"USDC":null;
      const expectedAsset=invoiceAsset?assetKey(invoiceAsset):null;
      let incomingTotal=0n,refundTotal=0n,linksValid=!!expectedAsset;
      for(const pId of incoming){const p=tenantPayments.get(pId);const a=amount(p?.amount);if(!p||p.invoiceId!==id||a===null||p.asset!==expectedAsset){linksValid=false;continue;}incomingTotal+=a;}
      for(const pId of refunds){const p=payouts.get(pId);const a=amount(p?.amount);if(!p||a===null||p.asset!==expectedAsset){linksValid=false;continue;}refundTotal+=a;}
      const net=paid-refunded;
      const status=net===0n?"unpaid":net<expected?"underpaid":net===expected?"paid":"overpaid";
      if(!linksValid||incomingTotal!==paid||refundTotal!==refunded||invoice.status!==status)
        issue("invoice",id,"invoice-ledger-totals-inconsistent","blocking");
    }
    for(const [id,p] of proofs){
      checkIdentity("proof",id,p);
      if(p.kind==="cashout"&&p.status==="completed"){
        const linked=[...cashouts.values()].find(c=>c.anchorTxId===p.anchorTxId);
        const op=ops.get(text(linked?.operationId));
        if(!op||op.state!=="completed"||op.ledgerHash!==p.txHash)issue("proof",id,"orphan-completed-withdrawal-proof","blocking");
      }
      if(p.kind==="payout"&&p.status==="refund_sent"&&![...ops.values()].some(o=>o.kind==="refund"&&o.state==="completed"&&o.ledgerOperationId===p.operationId&&o.ledgerHash===p.txHash))
        issue("proof",id,"orphan-completed-refund-proof","blocking");
    }
  }
  findings.sort((a,b)=>a.merchantId.localeCompare(b.merchantId)||a.kind.localeCompare(b.kind)||a.recordId.localeCompare(b.recordId)||a.code.localeCompare(b.code));
  const body:ReportBody={format:1,generatedAt,...chain,recoveryRequired:!!recovery&&recovery.cleared_at===null,restoredAt:recovery?.restored_at??null,
    summary:{merchants:headers.length,invoices,payments,financialOperations,completedOperations,simulatedCompletedWithdrawals,
      blocking:findings.filter(f=>f.severity==="blocking").length,manualReview:findings.filter(f=>f.severity==="manual-review").length},findings,localOnly:true};
  return {...body,signature:signReconciliationReport(body)};
}
export function reconciliationReport(db:DatabaseSync):ReconciliationReport {
  if(db.isTransaction)return generateInside(db,Date.now());
  db.exec("BEGIN");
  try{const report=generateInside(db,Date.now());db.exec("COMMIT");return report;}
  catch(error){db.exec("ROLLBACK");throw error;}
}
export function readOnlyReconciliationReport(file:string):ReconciliationReport {
  const db=new DatabaseSync(file,{readOnly:true});
  try{db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=10000;");return reconciliationReport(db);}
  finally{db.close();}
}
// The signed report represents only local stored evidence. Manual dispositions
// are explicit operator attestations to external observations, never machine
// validation or permission to repeat a payment.
export function validateRecoveryReport(db:DatabaseSync,report:ReconciliationReport,dispositions:ReconciliationDisposition[]) {
  if(!report||typeof report!=="object"||!Array.isArray(report.findings)||!Array.isArray(dispositions))throw new Error("Signed reconciliation report and dispositions required.");
  const {signature,...body}=report;
  if(!verifyReconciliationReportSignature(body,signature))throw new Error("Reconciliation report signature invalid.");
  const current=reconciliationReport(db);
  if(!report.recoveryRequired||!current.recoveryRequired||report.chainId!==current.chainId||report.sequence!==current.sequence||
     report.tailMac!==current.tailMac||report.restoredAt!==current.restoredAt||sha(report.findings)!==sha(current.findings)||
     report.localOnly!==true||!Number.isSafeInteger(report.generatedAt)||Date.now()-report.generatedAt>24*60*60*1000||report.generatedAt>Date.now())
    throw new Error("Reconciliation report is stale or does not match this restored database.");
  if(current.summary.blocking)throw new Error("Blocking local reconciliation findings remain; keep the database fenced.");
  const expected=new Set(current.findings.map(f=>f.issueId));
  const seen=new Set<string>();
  for(const d of dispositions){
    if(!d||!expected.has(d.issueId)||seen.has(d.issueId)||!["confirmed-ledger","confirmed-provider","confirmed-no-effect","manual-accounting-review"].includes(d.resolution)||
       typeof d.evidenceReference!=="string"||d.evidenceReference.trim().length<10||d.evidenceReference.length>256||/[\r\n]/.test(d.evidenceReference))
      throw new Error("Every manual finding requires one valid operator evidence disposition.");
    seen.add(d.issueId);
  }
  if(seen.size!==expected.size)throw new Error("Manual reconciliation findings lack operator dispositions.");
  return {reportDigest:sha(report),dispositionsDigest:sha(dispositions),manualFindings:seen.size};
}
