import { randomUUID } from "node:crypto";
import { Horizon, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { assetLabel } from "./assets.ts";
import { config } from "./config.ts";
import { anchorFor, type AnchorChoice } from "./cashoutProvider.ts";
export { anchorFor, type AnchorChoice } from "./cashoutProvider.ts";
import { proofFromTransaction, recordTransactionProof } from "./proofs.ts";
import {
  buildWithdrawPayment,
  checkAnchorPayment,
  getSep24Transaction,
  sep10Token,
  startInteractiveWithdraw,
  TERMINAL_STATUSES,
  isStellarAmount,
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
  if (!isStellarAmount(input.amount)) throw new Error("Enter a positive USDC amount with up to seven decimal places.");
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
    status: cashoutStatus(t, false),
    history: [{ status: cashoutStatus(t, false), at: now, note: endpoints.mock ? "MOCK anchor: withdrawal started" : "withdrawal started" }],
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
  await recordTransactionProof(proofFromCashoutStatus(record, { ...t, status: record.status === "unknown_settlement" ? "pending_anchor" : t.status, stellar_transaction_id: null }, now));
  return record;
}

export function cashoutStatus(t: Sep24Transaction, validated: boolean): string {
  if (t.status !== "completed") return t.status;
  return validated && typeof t.external_transaction_id === "string" && t.external_transaction_id.trim()
    ? "completed" : "unknown_settlement";
}

async function onChainUsdcPayment(hash: string, to: string, account: string) {
  const ops = await horizon().operations().forTransaction(hash).call();
  const tx = await horizon().transactions().transaction(hash).call();
  if (!tx.successful || tx.hash !== hash || tx.source_account !== account) return null;
  const memo = typeof tx.memo === "string" ? tx.memo : null;
  for (const op of ops.records) {
    if (op.type !== "payment") continue;
    const p = op as Horizon.ServerApi.PaymentOperationRecord;
    if (p.to !== to || p.from !== account) continue;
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
  if (record.status === "completed" && record.settlementVerifiedAt) return record;
  const provider = record.mock ? "mock" : record.anchor === "testanchor.stellar.org" ? "testanchor" : "seevcash";
  const { endpoints, fetchImpl } = await anchorFor(provider);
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
  if (t.stellar_transaction_id || t.status === "completed") {
    const hash = t.stellar_transaction_id ?? "";
    const expected = paymentPlan && TransactionBuilder.fromXDR(paymentPlan.xdr, Networks.TESTNET).hash().toString("hex");
    const problems = !expected || hash !== expected
      ? ["Provider hash does not match the original unsigned payment plan."]
      : checkAnchorPayment(
        { ...t, withdraw_anchor_account: paymentPlan!.destination, withdraw_memo: paymentPlan!.memo,
          withdraw_memo_type: paymentPlan!.memoType as Sep24Transaction["withdraw_memo_type"], amount_in: paymentPlan!.amount },
        await onChainUsdcPayment(hash, paymentPlan!.destination, record.account).catch(() => null),
      );
    if (record.memoCheck?.ok && record.transaction?.stellar_transaction_id !== hash) {
      problems.push("Provider transaction hash changed after ledger verification.");
    }
    memoCheck = { ok: problems.length === 0, problems, checkedAt: now };
  }

  const status = cashoutStatus(t, memoCheck?.ok === true);
  const changed = status !== record.status;
  let applied = false;
  const next = await updateStore((s) => {
    const r = (s.cashouts ?? []).find((item) => item.id === id)!;
    // Discard an in-flight refresh if another request advanced the record.
    if (JSON.stringify(r) !== JSON.stringify(record)) return;
    if (r.memoCheck?.ok && r.transaction?.stellar_transaction_id !== t.stellar_transaction_id) return;
    applied = true;
    r.transaction = t as unknown as Record<string, unknown>;
    r.paymentPlan = paymentPlan;
    r.memoCheck = memoCheck;
    r.settlementVerifiedAt = status === "completed" ? now : undefined;
    if (changed) {
      r.status = status;
      r.history.push({ status, at: now, stellarTxId: memoCheck?.ok ? t.stellar_transaction_id ?? null : null });
    }
    r.updatedAt = now;
  });
  const updated = (next.cashouts ?? []).find((item) => item.id === id)!;
  if (applied && changed) {
    await recordTransactionProof(proofFromCashoutStatus(updated, {
      ...t,
      status: status === "unknown_settlement" ? "pending_anchor" : t.status,
      stellar_transaction_id: memoCheck?.ok ? t.stellar_transaction_id : null,
    }, now));
  }
  return updated;
}

export async function refreshOpenCashouts(): Promise<number> {
  const store = await loadStore();
  const open = (store.cashouts ?? []).filter((item) => !TERMINAL_STATUSES.includes(item.status as never) || (item.status === "completed" && !item.settlementVerifiedAt));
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
  const { token: _token, transaction, ...rest } = record;
  const status = record.status === "completed" && !record.settlementVerifiedAt ? "unknown_settlement" : record.status;
  // Wallet-facing UI requires these display fields, not arbitrary provider
  // payloads, customer data, callback links, or provider auth credentials.
  const fields = ["amount_in", "amount_fee", "amount_out", "amount_out_asset", "withdraw_memo", "withdraw_memo_type"];
  if (status === "completed") fields.push("external_transaction_id");
  if (record.mock) fields.push("momo_network", "momo_number_masked");
  return {
    ...rest,
    status,
    interactiveUrl: status === "incomplete" ? record.interactiveUrl : "",
    transaction: transaction ? Object.fromEntries(fields.flatMap((k) =>
      typeof transaction[k] === "string" ? [[k, transaction[k]]] : [])) : null,
  };
}
