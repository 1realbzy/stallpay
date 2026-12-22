import "./audit-test-env.ts";
import assert from "node:assert/strict";
import { after, it } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Keypair } from "@stellar/stellar-sdk";

const dir = await mkdtemp(path.join(tmpdir(), "stallpay-financial-"));
process.env.STALLPAY_DATA_DIR = dir;
process.env.MERCHANT_SECRET = Keypair.random().secret();
process.env.BUYER_SECRET = Keypair.random().secret();
process.env.ANCHOR_SECRET = Keypair.random().secret();
const { startCashout, refreshCashout, approveCashout, publicCashout, publicProof, proofFromCashoutStatus } = await import("../src/cashout.ts");
const { loadStore } = await import("../src/store.ts");
const { anchorFor } = await import("../src/cashoutProvider.ts");
const { mockAnchorFetch, loadMockAnchor, saveMockAnchor, receivePayment, completeDuePayouts } = await import("../src/mockAnchor.ts");
const { config } = await import("../src/config.ts");
const { assetKey } = await import("../src/assets.ts");
const { approvedLedger } = await import("../src/financial.ts");
after(async () => { await rm(dir, { recursive: true, force: true }); });

it("persists one start across concurrent same-key requests and lost response; rejects changed request", async () => {
  const input = { anchor: "mock" as const, amount: "2", idempotencyKey: "test-lifecycle-001" };
  const concurrent = await Promise.allSettled([startCashout(input), startCashout(input)]);
  assert.ok(concurrent.some((r) => r.status === "fulfilled"));
  const record = await startCashout({ ...input, amount: "2.0000000" });
  assert.equal((await loadStore()).cashouts?.filter((r) => r.operationId === record.operationId).length, 1);
  assert.equal((await loadMockAnchor()).transactions.filter((r) => r.id === record.anchorTxId).length, 1);
  await assert.rejects(startCashout({ ...input, amount: "3" }), /conflicts/);
  const lost = { ...input, amount: "3", idempotencyKey: "test-lifecycle-lost" };
  let calls = 0;
  const failingProvider: typeof anchorFor = async (choice) => {
    const provider = await anchorFor(choice);
    return { ...provider, fetchImpl: async (url, init) => {
      const response = await provider.fetchImpl!(url, init);
      if (url.endsWith("/transactions/withdraw/interactive")) { calls++; throw new Error("simulated timeout after acceptance"); }
      return response;
    } };
  };
  await assert.rejects(startCashout(lost, { provider: failingProvider }), /timeout/);
  await assert.rejects(startCashout(lost, { provider: failingProvider }), /outcome unknown/);
  await assert.rejects(startCashout({ ...lost, idempotencyKey: "test-lifecycle-fresh" }, { provider: failingProvider }), /unresolved provider outcome/);
  assert.equal(calls, 1);
  assert.equal((await loadStore()).financialOperations?.find((o) => o.requestKey === lost.idempotencyKey)?.state, "unknown");
});

it("full local mock lifecycle gates XDR on exact revision, refuses tampering and false completion, recovers uncertain ledger", async () => {
  const initial = await startCashout({ anchor: "mock", amount: "2", idempotencyKey: "test-lifecycle-002" });
  const form = await mockAnchorFetch()(`${config.publicUrl}/mock-anchor/sep24/webapp/submit`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: initial.anchorTxId, amount: "2", momoNetwork: "MTN MoMo", momoNumber: "0240000000" }),
  });
  assert.equal(form.status, 200);
  const sequence = async () => "12";
  await Promise.all([refreshCashout(initial.id, { sequence }), refreshCashout(initial.id, { sequence })]);
  let state = await loadStore();
  let record = state.cashouts!.find((c) => c.id === initial.id)!;
  const op = state.financialOperations!.find((o) => o.id === initial.operationId)!;
  assert.equal(op.state, "review");
  const terms = op.terms!;
  assert.equal(publicCashout(record, state.financialOperations).paymentPlan?.xdr, null);
  await assert.rejects(approveCashout(record.id, "bad-revision"), /stale/);
  await assert.rejects(approveCashout(record.id, terms.revision, new Date(terms.expiresAt)), /expired/);
  const approval = new Date(Math.floor(Date.now() / 1000) * 1000);
  const approvals = await Promise.allSettled([approveCashout(record.id, terms.revision, approval), approveCashout(record.id, terms.revision, approval)]);
  assert.equal(approvals.filter((r) => r.status === "fulfilled").length, 1);
  state = await loadStore();
  record = state.cashouts!.find((c) => c.id === initial.id)!;
  assert.equal(publicCashout(record, state.financialOperations).paymentPlan?.xdr, record.paymentPlan?.xdr);
  assert.equal(state.financialOperations!.find((o) => o.id === initial.operationId)!.authorization!.revision, terms.revision);
  const closedAt = new Date(approval.getTime() + 1000).toISOString();
  const ledger = async () => ({ memo: terms.memo, memoType: "text" as const, to: terms.recipient, asset: terms.asset, amount: terms.amount, closedAt });

  // A provider completed response cannot replace the reviewed destination,
  // exact amount, hash, memo, asset, or quote.
  const spoofProvider = (patch: Record<string, unknown>): typeof anchorFor => async (choice) => {
    const provider = await anchorFor(choice);
    return { ...provider, fetchImpl: async (url, init) => {
      const response = await provider.fetchImpl!(url, init);
      return { ...response, json: async () => {
        const body = await response.json() as { transaction?: Record<string, unknown> };
        return body.transaction ? { transaction: { ...body.transaction, status: "completed", stellar_transaction_id: terms.hash, external_transaction_id: "FAKE", ...patch } } : body;
      } };
    } };
  };
  for (const patch of [{ amount_in: "3" }, { withdraw_anchor_account: Keypair.random().publicKey() }, { amount_out: "999" },
    { withdraw_memo: "OTHER" }, { amount_in_asset: "stellar:XLM" }, { stellar_transaction_id: "c".repeat(64) }, {}]) {
    const spoof = await refreshCashout(record.id, { provider: spoofProvider(patch), ledger });
    assert.equal(spoof.status, "unknown_settlement");
    assert.equal(spoof.paymentPlan?.xdr, record.paymentPlan?.xdr);
    assert.equal(spoof.settlementVerifiedAt, undefined);
    assert.equal(publicCashout(spoof, (await loadStore()).financialOperations).transaction?.external_transaction_id, undefined);
  }

  const outage = await refreshCashout(record.id, { provider: async () => { throw new Error("simulated provider outage"); } });
  assert.equal(outage.status, "unknown_settlement");
  assert.equal(publicCashout(outage, (await loadStore()).financialOperations).paymentPlan?.xdr, null);
  const stalePending = await refreshCashout(record.id, { sequence });
  assert.equal(stalePending.status, "unknown_settlement");
  assert.equal(publicCashout(stalePending, (await loadStore()).financialOperations).paymentPlan?.xdr, null);

  // Independently simulate the ledger receipt and deterministic local payout.
  const mock = await loadMockAnchor();
  assert.equal(receivePayment(mock, { hash: terms.hash, memo: terms.memo, asset: assetKey("USDC"), amount: terms.amount, from: Keypair.random().publicKey() }), null);
  assert.ok(receivePayment(mock, { hash: terms.hash, memo: terms.memo, asset: assetKey("USDC"), amount: terms.amount, from: terms.source }));
  await saveMockAnchor(mock);
  const funded = await refreshCashout(record.id, { ledger });
  assert.equal(funded.status, "pending_anchor");
  assert.equal((await loadStore()).financialOperations!.find((o) => o.id === initial.operationId)?.state, "funded");
  const regressed = await refreshCashout(record.id, { provider: spoofProvider({ status: "pending_user_transfer_start" }), ledger });
  assert.equal(regressed.status, "unknown_settlement");
  assert.equal(publicCashout(regressed, (await loadStore()).financialOperations).paymentPlan?.xdr, null);
  completeDuePayouts(mock, 0);
  await saveMockAnchor(mock);
  const ambiguous = await refreshCashout(record.id, { ledger: async () => null });
  assert.equal(ambiguous.status, "unknown_settlement");
  assert.equal(ambiguous.memoCheck?.ok, false);
  const results = await Promise.all([refreshCashout(record.id, { ledger }), refreshCashout(record.id, { ledger })]);
  assert.ok(results.some((r) => r.status === "completed"));
  const final = (await loadStore());
  record = final.cashouts!.find((r) => r.id === record.id)!;
  assert.equal(publicCashout(record, final.financialOperations).status, "completed");
  const settled = final.financialOperations!.find((o) => o.id === initial.operationId)!;
  assert.equal(settled.state, "completed");
  assert.equal(settled.ledgerHash, terms.hash);
  assert.match(settled.payoutReference!, /^MOCK-MOMO-/);
  assert.equal(settled.history.filter((h) => h.state === "completed").length, 1);
  assert.equal(record.history.filter((h) => h.status === "completed").length, 1);
  assert.equal(publicCashout({ ...record, operationId: undefined }, final.financialOperations).status, "unknown_settlement");
  const historical = proofFromCashoutStatus(record, { id: record.anchorTxId, kind: "withdrawal", status: "completed", stellar_transaction_id: terms.hash }, closedAt);
  assert.equal(publicProof(historical, { ...final, financialOperations: [] }).status, "unknown_settlement");
  const precise = { ...settled, authorization: { ...settled.authorization!, approvedAt: "2026-12-22T15:00:00.900Z", expiresAt: "2026-12-22T16:00:00.000Z" } };
  assert.equal(approvedLedger(precise, terms.hash, "2026-12-22T15:00:00.000Z"), false);
});
