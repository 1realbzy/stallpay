import { approvalIdentity, preparationIdentity, canApproveFinancial, currentMerchantId, merchantContext } from "./merchantContext.ts";
import { createHash, randomUUID } from "node:crypto";
import { Networks, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { assetKey, type InvoiceAsset } from "./assets.ts";
import { compareXlm } from "./catalogue.ts";
import { isStellarAmount } from "./sep24.ts";
import type { StoreData } from "./types.ts";

export type TransactionTerms = {
  source: string;
  recipient: string;
  amount: string;
  asset: string;
  memo: string;
  memoType: string;
  hash: string;
  expiresAt: string;
  revision: string;
};
export type FinancialOperation = {
  id: string;
  kind: "withdrawal" | "refund";
  requestKey?: string;
  requestFingerprint?: string;
  state: "starting" | "unknown" | "started" | "review" | "released" | "funded" | "completed" | "exception";
  resourceId?: string;
  preparation?: ReturnType<typeof preparationIdentity>;
  challengeHash?: string;
  terms?: TransactionTerms;
  authorization?: { merchantId?:string; actor?: "authenticated-merchant" | "local-cli"; sessionId?:string; principalId?:string; principalRole?:import("./rbac.ts").StaffRole; mfaAt?:number; id: string; approvedAt: string; consumedAt: string; revision: string; expiresAt: string };
  ledgerHash?: string;
  ledgerOperationId?: string;
  payoutReference?: string;
  history: { state: FinancialOperation["state"]; at: string; detail: string }[];
};

export function financialOps(store: StoreData) { return store.financialOperations ??= []; }
export function transition(op: FinancialOperation, state: FinancialOperation["state"], detail: string, now = new Date()) {
  if (op.state === state && op.history.at(-1)?.detail === detail) return;
  op.state = state;
  op.history.push({ state, detail, at: now.toISOString() });
}
export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
export function validRequestKey(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value)) throw new Error("A stable Idempotency-Key (16–128 characters) is required.");
  return value;
}
// Parse the actual unsigned envelope. The revision binds the complete XDR hash,
// scope, and reviewed economics (the provider quote for a withdrawal).
export function transactionTerms(input: { xdr: string; source?: string; recipient: string; amount: string; asset: InvoiceAsset;
  memo: string; memoType: string; scope: string; quote?: unknown }): TransactionTerms {
  const tx = TransactionBuilder.fromXDR(input.xdr, Networks.TESTNET);
  if (!(tx instanceof Transaction) || tx.signatures.length || tx.operations.length !== 1) throw new Error("Expected a single unsigned payment.");
  const op = tx.operations[0];
  if (op.type !== "payment" || (op.source && op.source !== tx.source) || (input.source && tx.source !== input.source) ||
      op.destination !== input.recipient || !isStellarAmount(input.amount) || compareXlm(op.amount, input.amount) !== 0 ||
      (op.asset.isNative() ? "XLM" : `${op.asset.code}:${op.asset.issuer}`) !== assetKey(input.asset)) throw new Error("Payment does not match reviewed terms.");
  const memoVal = tx.memo.type === "hash" ? Buffer.from(tx.memo.value as Buffer).toString("base64") : String(tx.memo.value);
  if (tx.memo.type !== input.memoType || memoVal !== input.memo) throw new Error("Payment memo does not match reviewed terms.");
  const maxTime = Number(tx.timeBounds?.maxTime ?? 0);
  if (!Number.isSafeInteger(maxTime) || maxTime <= 0) throw new Error("Payment must have a finite expiry.");
  const terms = { source: tx.source, recipient: op.destination, amount: op.amount, asset: assetKey(input.asset),
    memo: input.memo, memoType: input.memoType, hash: tx.hash().toString("hex"), expiresAt: new Date(maxTime * 1000).toISOString() };
  return { ...terms, revision: digest({ ...terms, merchantId:currentMerchantId(), scope: input.scope, quote: input.quote ?? null }) };
}
export function release(op: FinancialOperation, terms: TransactionTerms, revision: string, now = new Date()) {
  if (revision !== terms.revision || op.terms?.revision !== revision) throw new Error("Transaction revision is stale; review the exact payment again.");
  if (op.authorization || op.state !== "review") throw new Error("Authorization already consumed or transaction is not reviewable.");
  if (now.getTime() >= Date.parse(terms.expiresAt)) throw new Error("Transaction approval expired; no payment was authorized.");
  const actor=approvalIdentity();
  if(op.preparation?.separate||merchantContext()?.externalWallet||merchantContext()?.multiStaff){
    if(!op.preparation||op.preparation.merchantId!==actor.merchantId||(op.preparation.actor!=="system"&&(!op.preparation.principalId||op.preparation.principalId===actor.principalId)))throw new Error("A different authenticated preparer and approver are required.");
  }
  op.authorization = { ...actor, id: randomUUID(), approvedAt: now.toISOString(), consumedAt: now.toISOString(), revision, expiresAt: terms.expiresAt };
  transition(op, "released", "Single-use authorization consumed to release exact unsigned transaction.", now);
}
export function authorizationBound(op?:FinancialOperation):boolean {
  return !!op?.authorization && op.authorization.merchantId===currentMerchantId() && (merchantContext()?op.authorization.actor==="authenticated-merchant" && !!op.authorization.sessionId:op.authorization.actor==="local-cli" || op.authorization.actor==="authenticated-merchant");
}
export function authorizationReleasable(op?:FinancialOperation):boolean{
  try{merchantContext()?.assertSessionActive?.();}catch{return false;}
  return authorizationBound(op) && (!merchantContext() || !!op?.authorization?.principalId && typeof op.authorization.mfaAt==="number" && canApproveFinancial() && merchantContext()?.principalId===op.authorization.principalId && merchantContext()?.sessionId===op.authorization.sessionId);
}
export function approvedLedger(op: FinancialOperation, hash: string, closedAt: string): boolean {
  const ts = Date.parse(closedAt);
  return authorizationBound(op) && !!op.terms && !!op.authorization && op.authorization.revision === op.terms.revision &&
    op.terms.hash === hash && Number.isFinite(ts) && ts >= Date.parse(op.authorization.approvedAt) &&
    ts <= Date.parse(op.authorization.expiresAt);
}
