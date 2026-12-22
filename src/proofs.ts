import { readFile } from "node:fs/promises";
import path from "node:path";
import { existsSync } from "node:fs";
import { currentMerchantId } from "./merchantContext.ts";
import { readDomain, writeDomain, serializeDomain, type DomainSnapshot } from "./database.ts";
import { assetLabel } from "./assets.ts";
import type { MatchInput } from "./matcher.ts";
import { explorerTxUrl } from "./stellar.ts";
import { atomicWriteJson, dataDir, withFileLock } from "./store.ts";
import type { AgentProposal, IncomingPayment, Invoice, ProofRecord } from "./types.ts";

// Payment proof log. Horizon and Stellar RPC only keep recent history
// (RPC events are kept for about 7 days), so StallPay keeps its own copy of
// every payment it has seen: hash, explorer link, memo, asset, amount,
// ledger, status and timestamps. Stored apart from store.json so a demo
// ledger reset does not wipe the proof trail.
export const proofsPath = path.join(dataDir, "proofs.json");

const REFUND_PREFIX = "RF-";

export function proofFromPayment(
  payment: IncomingPayment,
  invoices: Invoice[],
  now: string,
  existing?: ProofRecord,
): ProofRecord {
  const invoice = payment.invoiceId ? invoices.find((item) => item.id === payment.invoiceId) ?? null : null;
  return {
    id: `payment:${payment.id}`,
    kind: "payment",
    operationId: payment.id,
    txHash: payment.transactionHash,
    explorerUrl: explorerTxUrl(payment.transactionHash),
    ledger: payment.ledger ?? existing?.ledger ?? null,
    memo: payment.memo,
    asset: payment.asset,
    assetLabel: assetLabel(payment.asset),
    amount: payment.amount,
    from: payment.from,
    to: payment.to,
    status: payment.match,
    detail: payment.match === "unmatched" ? payment.unmatchedReason ?? null : null,
    invoiceId: payment.invoiceId,
    invoiceMemo: invoice?.memo ?? existing?.invoiceMemo ?? null,
    muxedId: payment.toMuxedId ?? null,
    feeAccount: payment.feeAccount ?? existing?.feeAccount ?? null,
    ledgerClosedAt: payment.createdAt,
    firstRecordedAt: existing?.firstRecordedAt ?? now,
    updatedAt: now,
  };
}

// An outgoing payment from the merchant account. StallPay never signs these;
// if the seller sends a refund from their own wallet, the proof is logged here.
export function proofFromPayout(
  payout: MatchInput,
  invoices: Invoice[],
  now: string,
  existing?: ProofRecord,
  proposals: AgentProposal[] = [],
): ProofRecord {
  const refundOf = payout.memo?.startsWith(REFUND_PREFIX) ? payout.memo.slice(REFUND_PREFIX.length) : null;
  const invoice = refundOf ? invoices.find((item) => item.memo === refundOf) ?? null : null;
  return {
    id: `payout:${payout.id}`,
    kind: "payout",
    operationId: payout.id,
    txHash: payout.transactionHash,
    explorerUrl: explorerTxUrl(payout.transactionHash),
    ledger: payout.ledger ?? existing?.ledger ?? null,
    memo: payout.memo,
    asset: payout.asset,
    assetLabel: assetLabel(payout.asset),
    amount: payout.amount,
    from: payout.from,
    to: payout.to,
    status: invoice ? (invoice.refundPaymentIds?.includes(payout.id) ? "refund_sent" : "refund_unreconciled") : "sent",
    detail: invoice ? (invoice.refundPaymentIds?.includes(payout.id) ? `Refund for invoice memo ${invoice.memo}.` : "Outgoing payment not reconciled to exact approval.") : null,
    invoiceId: invoice?.id ?? existing?.invoiceId ?? null,
    invoiceMemo: invoice?.memo ?? existing?.invoiceMemo ?? null,
    muxedId: payout.toMuxedId ?? existing?.muxedId ?? null,
    proposalId:
      proposals.find((item) => item.refundProofId === `payout:${payout.id}`)?.id ?? existing?.proposalId ?? null,
    feeAccount: payout.feeAccount ?? existing?.feeAccount ?? null,
    ledgerClosedAt: payout.createdAt,
    firstRecordedAt: existing?.firstRecordedAt ?? now,
    updatedAt: now,
  };
}

// Pure merge: add new proofs and refresh status on known ones (e.g. a payment
// the seller later linked to an invoice). Never drops an existing proof.
export function mergeProofs(
  existing: ProofRecord[],
  input: { payments?: IncomingPayment[]; payouts?: MatchInput[]; invoices: Invoice[]; proposals?: AgentProposal[] },
  now = new Date().toISOString(),
): { proofs: ProofRecord[]; added: number; updated: number } {
  const byId = new Map(existing.map((proof) => [proof.id, proof]));
  let added = 0;
  let updated = 0;
  const upsert = (next: ProofRecord) => {
    const prior = byId.get(next.id);
    if (!prior) {
      byId.set(next.id, next);
      added += 1;
      return;
    }
    if (sameContent(prior, next)) return;
    byId.set(next.id, next);
    updated += 1;
  };
  for (const payment of input.payments ?? []) {
    upsert(proofFromPayment(payment, input.invoices, now, byId.get(`payment:${payment.id}`)));
  }
  for (const payout of input.payouts ?? []) {
    upsert(proofFromPayout(payout, input.invoices, now, byId.get(`payout:${payout.id}`), input.proposals));
  }
  const proofs = [...byId.values()].sort(
    (a, b) => a.ledgerClosedAt.localeCompare(b.ledgerClosedAt) || a.operationId.localeCompare(b.operationId),
  );
  return { proofs, added, updated };
}

function sameContent(a: ProofRecord, b: ProofRecord): boolean {
  const strip = (proof: ProofRecord) => ({ ...proof, updatedAt: "", firstRecordedAt: "" });
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

// Proof row for a transaction that is not a payment, e.g. creating a
// sponsored seller account. Uses the tx hash as its id.
export function proofFromTransaction(input: {
  kind: ProofRecord["kind"];
  txHash: string;
  ledger: number | null;
  from: string;
  to: string;
  detail: string;
  status: string;
  asset?: string;
  amount?: string;
  memo?: string | null;
  feeAccount?: string | null;
  ledgerClosedAt?: string;
  now?: string;
}): ProofRecord {
  const now = input.now ?? new Date().toISOString();
  return {
    id: `${input.kind}:${input.txHash}`,
    kind: input.kind,
    operationId: input.txHash,
    txHash: input.txHash,
    explorerUrl: explorerTxUrl(input.txHash),
    ledger: input.ledger,
    memo: input.memo ?? null,
    asset: input.asset ?? "XLM",
    assetLabel: assetLabel(input.asset ?? "XLM"),
    amount: input.amount ?? "0",
    from: input.from,
    to: input.to,
    status: input.status,
    detail: input.detail,
    invoiceId: null,
    invoiceMemo: null,
    feeAccount: input.feeAccount ?? null,
    ledgerClosedAt: input.ledgerClosedAt ?? now,
    firstRecordedAt: now,
    updatedAt: now,
  };
}

export function encodeProofs(proofs:ProofRecord[]) {
  return {metadata:{network:"testnet"},entries:proofs.map(value=>({kind:"proofs",id:value.id,value}))};
}
function proofSnapshot(merchant:string) {
  const snapshot=readDomain("proofs",merchant);
  if (!snapshot.version && merchant==="local-demo" && existsSync(proofsPath)) throw new Error("Legacy JSON proof log detected; run the explicit database migration.");
  return snapshot;
}
function decodeProofs(snapshot:DomainSnapshot):ProofRecord[] {
  return snapshot.entries.map(entry=>entry.value as ProofRecord);
}
async function updateProofs<T>(file:string,mutate:(proofs:ProofRecord[])=>Promise<{proofs:ProofRecord[];result:T;changed:boolean}>):Promise<T> {
  if(file!==proofsPath) {
    return withFileLock(file,async()=>{
      const updated=await mutate(await loadProofs(file));
      if(updated.changed)await saveProofs(updated.proofs,file);
      return updated.result;
    });
  }
  const merchant=currentMerchantId();
  return serializeDomain("proofs",async()=>{
    const snapshot=proofSnapshot(merchant);
    const updated=await mutate(decodeProofs(snapshot));
    if(updated.changed){const encoded=encodeProofs(updated.proofs);writeDomain("proofs",snapshot.version,encoded.metadata,encoded.entries,merchant);}
    return updated.result;
  },merchant);
}
export async function recordTransactionProof(proof: ProofRecord, file = proofsPath): Promise<void> {
  await updateProofs(file,async proofs=>{
    if(proofs.some(item=>item.id===proof.id))return {proofs,result:undefined,changed:false};
    proofs.push(proof);return {proofs,result:undefined,changed:true};
  });
}

export async function loadProofs(file = proofsPath): Promise<ProofRecord[]> {
  if(file===proofsPath)return decodeProofs(proofSnapshot(currentMerchantId()));
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as { proofs?: ProofRecord[] };
    return parsed.proofs ?? [];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function saveProofs(proofs: ProofRecord[], file = proofsPath): Promise<void> {
  if(file===proofsPath){
    const merchant=currentMerchantId();
    await serializeDomain("proofs",async()=>{const snapshot=proofSnapshot(merchant);const encoded=encodeProofs(proofs);writeDomain("proofs",snapshot.version,encoded.metadata,encoded.entries,merchant);},merchant);
  }else await atomicWriteJson(file, { network: "testnet", proofs });
}

export async function recordProofs(
  input: { payments?: IncomingPayment[]; payouts?: MatchInput[]; invoices: Invoice[]; proposals?: AgentProposal[] },
  file = proofsPath,
): Promise<{ added: number; updated: number; total: number }> {
  return updateProofs(file,async existing=>{
    const merged=mergeProofs(existing,input);
    return {proofs:merged.proofs,result:{added:merged.added,updated:merged.updated,total:merged.proofs.length},changed:merged.added>0 || merged.updated>0};
  });
}

// Older payments were stored before StallPay kept the ledger number. Look it
// up once per transaction and save it, so the proof row is complete.
export async function fillMissingLedgers(
  lookup: (txHash: string) => Promise<number | null>,
  file = proofsPath,
  limit = 20,
): Promise<number> {
  return updateProofs(file,async proofs=>{
    const missing = proofs.filter((proof) => proof.ledger == null).slice(0, limit);
    const cache = new Map<string, number | null>();
    let filled=0;
    for (const proof of missing) {
      if (!cache.has(proof.txHash)) {
        try { cache.set(proof.txHash, await lookup(proof.txHash)); }
        catch { cache.set(proof.txHash, null); }
      }
      const ledger=cache.get(proof.txHash) ?? null;
      if(ledger!=null){proof.ledger=ledger;proof.updatedAt=new Date().toISOString();filled++;}
    }
    return {proofs,result:filled,changed:filled>0};
  });
}
