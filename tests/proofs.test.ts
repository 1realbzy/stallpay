import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";
import { applyPayment, linkPaymentToInvoice } from "../src/matcher.ts";
import { fillMissingLedgers, loadProofs, mergeProofs, recordProofs } from "../src/proofs.ts";
import type { Invoice } from "../src/types.ts";

const MERCHANT = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const HASH = "b".repeat(64);

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv-1",
    memo: "SP-PROOF234",
    createdAt: "2026-11-27T00:00:00.000Z",
    sourceText: "",
    customerNote: "",
    items: [],
    amountGhs: 15,
    amountXlm: "1.25",
    asset: "USDC",
    ghsPerUnit: 12,
    status: "unpaid",
    paidXlm: "0",
    paymentIds: [],
    sep7: "",
    parseMethod: "regex",
    ...overrides,
  };
}

function incoming(overrides: Partial<Parameters<typeof applyPayment>[2]> = {}) {
  return {
    id: "op-p1",
    pagingToken: "10",
    transactionHash: HASH,
    from: BUYER,
    to: MERCHANT,
    amount: "1.25",
    asset: `USDC:${USDC_TESTNET_ISSUER}`,
    memo: "SP-PROOF234",
    createdAt: "2026-11-27T00:00:05Z",
    ledger: 4242,
    ...overrides,
  };
}

describe("payment proof log", () => {
  it("records hash, explorer link, memo, asset, amount, status, ledger and times", () => {
    const { payment, invoices } = applyPayment([invoice()], [], incoming(), MERCHANT);
    const { proofs, added } = mergeProofs([], { payments: [payment], invoices }, "2026-11-27T00:01:00Z");
    assert.equal(added, 1);
    const proof = proofs[0];
    assert.equal(proof.kind, "payment");
    assert.equal(proof.txHash, HASH);
    assert.equal(proof.explorerUrl, `https://stellar.expert/explorer/testnet/tx/${HASH}`);
    assert.equal(proof.memo, "SP-PROOF234");
    assert.equal(proof.assetLabel, "USDC");
    assert.equal(proof.amount, "1.25");
    assert.equal(proof.status, "paid");
    assert.equal(proof.ledger, 4242);
    assert.equal(proof.invoiceMemo, "SP-PROOF234");
    assert.equal(proof.ledgerClosedAt, "2026-11-27T00:00:05Z");
    assert.equal(proof.firstRecordedAt, "2026-11-27T00:01:00Z");
  });

  it("is idempotent and keeps the first-recorded time when status changes", () => {
    const orphan = applyPayment([invoice()], [], incoming({ memo: null }), MERCHANT);
    const first = mergeProofs([], { payments: [orphan.payment], invoices: orphan.invoices }, "2026-11-27T00:01:00Z");
    assert.equal(first.proofs[0].status, "unmatched");
    assert.match(first.proofs[0].detail ?? "", /No memo/);

    const again = mergeProofs(first.proofs, { payments: [orphan.payment], invoices: orphan.invoices }, "2026-11-27T00:02:00Z");
    assert.equal(again.added, 0);
    assert.equal(again.updated, 0);

    const linked = linkPaymentToInvoice(orphan.invoices, [orphan.payment], "op-p1", "inv-1");
    const after = mergeProofs(first.proofs, { payments: linked.payments, invoices: linked.invoices }, "2026-11-27T00:03:00Z");
    assert.equal(after.updated, 1);
    assert.equal(after.proofs[0].status, "paid");
    assert.equal(after.proofs[0].firstRecordedAt, "2026-11-27T00:01:00Z");
    assert.equal(after.proofs[0].updatedAt, "2026-11-27T00:03:00Z");
  });

  it("never drops proofs when the local ledger is reset", () => {
    const { payment, invoices } = applyPayment([invoice()], [], incoming(), MERCHANT);
    const first = mergeProofs([], { payments: [payment], invoices });
    const afterReset = mergeProofs(first.proofs, { payments: [], invoices: [] });
    assert.equal(afterReset.proofs.length, 1);
    assert.equal(afterReset.proofs[0].invoiceMemo, "SP-PROOF234");
  });

  it("logs an outgoing refund from the merchant as a payout", () => {
    const paid = invoice({ status: "overpaid", paidXlm: "2" });
    const { proofs } = mergeProofs([], {
      payouts: [
        incoming({ id: "op-r1", from: MERCHANT, to: BUYER, amount: "0.75", memo: "RF-SP-PROOF234", transactionHash: "c".repeat(64) }),
      ],
      invoices: [paid],
    });
    assert.equal(proofs[0].kind, "payout");
    assert.equal(proofs[0].status, "refund_unreconciled");
    assert.equal(proofs[0].invoiceMemo, "SP-PROOF234");
  });

  it("persists to a JSON file and reads it back", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stallpay-proofs-"));
    const file = path.join(dir, "proofs.json");
    try {
      const { payment, invoices } = applyPayment([invoice()], [], incoming(), MERCHANT);
      const first = await recordProofs({ payments: [payment], invoices }, file);
      assert.deepEqual(first, { added: 1, updated: 0, total: 1 });
      const second = await recordProofs({ payments: [payment], invoices }, file);
      assert.deepEqual(second, { added: 0, updated: 0, total: 1 });
      const loaded = await loadProofs(file);
      assert.equal(loaded[0].txHash, HASH);
      const raw = JSON.parse(await readFile(file, "utf8"));
      assert.equal(raw.network, "testnet");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("fillMissingLedgers", () => {
  it("fills the ledger on old proofs once and leaves known ones alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "stallpay-proofs-"));
    const file = path.join(dir, "proofs.json");
    try {
      const { payment, invoices } = applyPayment([invoice()], [], incoming({ ledger: null }), MERCHANT);
      await recordProofs({ payments: [payment], invoices }, file);
      const calls: string[] = [];
      const filled = await fillMissingLedgers(async (hash) => {
        calls.push(hash);
        return 777;
      }, file);
      assert.equal(filled, 1);
      assert.deepEqual(calls, [HASH]);
      assert.equal((await loadProofs(file))[0].ledger, 777);
      assert.equal(await fillMissingLedgers(async () => 1, file), 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
