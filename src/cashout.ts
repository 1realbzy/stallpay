import { randomUUID } from "node:crypto";
import { Horizon } from "@stellar/stellar-sdk";
import { assetLabel } from "./assets.ts";
import { config } from "./config.ts";
import { mockAnchorEndpoints, mockAnchorFetch } from "./mockAnchor.ts";
import { proofFromTransaction, recordTransactionProof } from "./proofs.ts";
import {
  buildWithdrawPayment,
  checkAnchorPayment,
  discoverAnchor,
  getSep24Transaction,
  sep10Token,
  startInteractiveWithdraw,
  TERMINAL_STATUSES,
  type AnchorEndpoints,
  type FetchLike,
  type Sep24Transaction,
} from "./sep24.ts";
import { horizon, loadSequenceNumber, merchantKeypair } from "./stellar.ts";
import { loadStore, updateStore } from "./store.ts";
import { USDC_TESTNET_ISSUER } from "./assets.ts";
import type { CashoutRecord, ProofRecord } from "./types.ts";

// Cash-out to mobile money through a SEP-24 anchor.
// "mock" = StallPay's MOCK anchor (no real MoMo payout). "testanchor" = SDF's
// public test anchor (testanchor.stellar.org): real SEP-10/SEP-24, test money.
// StallPay authenticates with SEP-10 (signing a challenge, not a payment) and
// prepares the payment to the anchor unsigned; the seller signs it.
export type AnchorChoice = "mock" | "testanchor";

export async function anchorFor(choice: AnchorChoice): Promise<{ endpoints: AnchorEndpoints; fetchImpl: FetchLike }> {
  if (choice === "mock") return { endpoints: mockAnchorEndpoints(), fetchImpl: mockAnchorFetch() };
  return { endpoints: await discoverAnchor("testanchor.stellar.org"), fetchImpl: fetch as unknown as FetchLike };
}

export function proofFromCashoutStatus(record: CashoutRecord, t: Sep24Transaction, at: string): ProofRecord {
  const hash = t.stellar_transaction_id ?? "";
  const label = record.mock ? "MOCK anchor" : record.anchor;
  const parts = [
    `${label} withdrawal ${record.anchorTxId}: ${t.status}.`,
    t.amount_in ? `amount_in ${t.amount_in} USDC` : null,
    t.amount_fee ? `fee ${t.amount_fee}` : null,
    t.amount_out ? `amount_out ${t.amount_out} ${t.amount_out_asset === "iso4217:GHS" ? "GHS" : t.amount_out_asset ?? ""}` : null,
    t.external_transaction_id ? `payout ref ${t.external_transaction_id}` : null,
    record.mock ? "MOCK: no real mobile money moved." : null,
  ].filter(Boolean);
  const proof = proofFromTransaction({
    kind: "cashout",
    txHash: hash || `${record.anchorTxId}`,
    ledger: null,
    from: record.account,
    to: t.withdraw_anchor_account ?? "",
    status: t.status,
    detail: parts.join(" "),
    asset: `USDC:${USDC_TESTNET_ISSUER}`,
    amount: t.amount_in ?? record.amountRequested,
    memo: t.withdraw_memo ?? null,
    ledgerClosedAt: at,
    now: at,
  });
  return {
    ...proof,
    id: `cashout:${record.anchorTxId}:${t.status}`,
    operationId: record.anchorTxId,
    txHash: hash,
    explorerUrl: hash ? proof.explorerUrl : "",
    anchorTxId: record.anchorTxId,
    assetLabel: assetLabel(`USDC:${USDC_TESTNET_ISSUER}`),
  };
}

export async function startCashout(input: { anchor: AnchorChoice; amount: string }): Promise<CashoutRecord> {
  const { endpoints, fetchImpl } = await anchorFor(input.anchor);
  const merchant = merchantKeypair();
  const token = await sep10Token(endpoints, merchant, config.networkPassphrase, fetchImpl);
  const started = await startInteractiveWithdraw(
    endpoints,
    token,
    { asset_code: "USDC", asset_issuer: USDC_TESTNET_ISSUER, account: merchant.publicKey(), amount: input.amount },
    fetchImpl,
  );
  const t = await getSep24Transaction(endpoints, token, started.id, fetchImpl);
  const now = new Date().toISOString();
  const record: CashoutRecord = {
    id: randomUUID(),
    anchor: endpoints.name,
    mock: endpoints.mock,
    anchorTxId: started.id,
    account: merchant.publicKey(),
    amountRequested: input.amount,
    interactiveUrl: started.url,
    status: t.status,
    history: [{ status: t.status, at: now, note: endpoints.mock ? "MOCK anchor: withdrawal started" : "withdrawal started" }],
    transaction: t as unknown as Record<string, unknown>,
    paymentPlan: null,
    memoCheck: null,
    token,
    createdAt: now,
    updatedAt: now,
  };
  await updateStore((store) => {
    store.cashouts = [...(store.cashouts ?? []), record];
  });
  await recordTransactionProof(proofFromCashoutStatus(record, t, now));
  return record;
}

async function onChainUsdcPayment(hash: string, to: string) {
  const ops = await horizon().operations().forTransaction(hash).call();
  const tx = await horizon().transactions().transaction(hash).call();
  const memo = typeof tx.memo === "string" ? tx.memo : null;
  for (const op of ops.records) {
    if (op.type !== "payment") continue;
    const p = op as Horizon.ServerApi.PaymentOperationRecord;
    if (p.to !== to) continue;
    const asset = p.asset_type === "native" ? "XLM" : `${p.asset_code}:${p.asset_issuer}`;
    return { memo, memoType: tx.memo_type ?? null, to: p.to, asset, amount: p.amount };
  }
  return null;
}

// Pull the anchor's status (as a SEP-24 wallet would), log each new status as
// a proof row, prepare the unsigned payment when the anchor waits for funds,
// and check the memo once the anchor names the stellar_transaction_id.
export async function refreshCashout(id: string): Promise<CashoutRecord> {
  const store = await loadStore();
  const record = (store.cashouts ?? []).find((item) => item.id === id);
  if (!record) throw new Error("Cash-out not found");
  const { endpoints, fetchImpl } = await anchorFor(record.mock ? "mock" : "testanchor");
  const t = await getSep24Transaction(endpoints, record.token, record.anchorTxId, fetchImpl);
  const now = new Date().toISOString();

  let paymentPlan = record.paymentPlan ?? null;
  if (t.status === "pending_user_transfer_start" && !paymentPlan) {
    paymentPlan = buildWithdrawPayment({
      transaction: t,
      sourcePublicKey: record.account,
      sequence: await loadSequenceNumber(record.account),
      networkPassphrase: config.networkPassphrase,
    });
  }
  let memoCheck = record.memoCheck ?? null;
  if (t.stellar_transaction_id && !memoCheck?.ok) {
    const onChain = await onChainUsdcPayment(t.stellar_transaction_id, t.withdraw_anchor_account ?? "").catch(() => null);
    const problems = checkAnchorPayment(t, onChain);
    memoCheck = { ok: problems.length === 0, problems, checkedAt: now };
  }

  const changed = t.status !== record.status;
  const next = await updateStore((s) => {
    const r = (s.cashouts ?? []).find((item) => item.id === id)!;
    r.transaction = t as unknown as Record<string, unknown>;
    r.paymentPlan = paymentPlan;
    r.memoCheck = memoCheck;
    if (changed) {
      r.status = t.status;
      r.history.push({ status: t.status, at: now, stellarTxId: t.stellar_transaction_id ?? null, note: t.message ?? null });
    }
    r.updatedAt = now;
  });
  const updated = (next.cashouts ?? []).find((item) => item.id === id)!;
  if (changed) await recordTransactionProof(proofFromCashoutStatus(updated, t, now));
  return updated;
}

export async function refreshOpenCashouts(): Promise<number> {
  const store = await loadStore();
  const open = (store.cashouts ?? []).filter((item) => !TERMINAL_STATUSES.includes(item.status as never));
  let refreshed = 0;
  for (const record of open) {
    try {
      await refreshCashout(record.id);
      refreshed += 1;
    } catch (error) {
      console.error(`Cash-out ${record.anchorTxId} refresh failed:`, error instanceof Error ? error.message : error);
    }
  }
  return refreshed;
}

export function publicCashout(record: CashoutRecord) {
  const { token: _token, ...rest } = record;
  return rest;
}
