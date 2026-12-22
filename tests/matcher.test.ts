import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addXlm, compareXlm, subtractXlm, toStroops, xlmToGhs } from "../src/catalogue.ts";
import { applyPayment, buildLedger, invoiceBalances, linkPaymentToInvoice, statusFromTotals, summarise } from "../src/matcher.ts";
import { assertMemo, makeMemo, MEMO_TEXT_LIMIT } from "../src/memo.ts";
import { buildSep7PayUri } from "../src/sep7.ts";
import type { Invoice } from "../src/types.ts";

const MERCHANT = "G".padEnd(56, "A");
const BUYER = "G".padEnd(56, "B");

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv-1",
    memo: "SP-ABCD2345",
    createdAt: "2026-11-23T00:00:00.000Z",
    sourceText: "1 mango",
    customerNote: "",
    items: [],
    amountGhs: 15,
    amountXlm: "1",
    asset: "XLM",
    status: "unpaid",
    paidXlm: "0",
    paymentIds: [],
    sep7: "web+stellar:pay?destination=GTEST",
    parseMethod: "regex",
    ...overrides,
  };
}

function incoming(overrides: Partial<Parameters<typeof applyPayment>[2]> = {}) {
  return {
    id: "op-1",
    pagingToken: "1",
    transactionHash: "abc",
    from: BUYER,
    to: MERCHANT,
    amount: "1",
    asset: "XLM",
    memo: "SP-ABCD2345",
    createdAt: "2026-11-23T00:00:01.000Z",
    ...overrides,
  };
}

describe("amount maths", () => {
  it("compares XLM values in stroops", () => {
    assert.equal(toStroops("1"), 10_000_000n);
    assert.equal(toStroops("1.5"), 15_000_000n);
    assert.equal(compareXlm("1.0000000", "1"), 0);
    assert.equal(compareXlm("0.9", "1"), -1);
    assert.equal(addXlm("0.4", "0.6"), "1");
    assert.equal(subtractXlm("1", "0.4"), "0.6");
    assert.equal(addXlm("922337203685.4775806", "0.0000001"), "922337203685.4775807");
    assert.equal(subtractXlm("922337203685.4775807", "0.0000001"), "922337203685.4775806");
    assert.equal(xlmToGhs("0.6", 15), 9);
    assert.equal(xlmToGhs("1", 15), 15);
  });
});

describe("statusFromTotals", () => {
  it("flags unpaid, paid, underpaid and overpaid", () => {
    assert.equal(statusFromTotals("3", "0"), "unpaid");
    assert.equal(statusFromTotals("3", "3"), "paid");
    assert.equal(statusFromTotals("3", "2.5"), "underpaid");
    assert.equal(statusFromTotals("3", "3.1"), "overpaid");
  });
});

describe("applyPayment", () => {
  it("marks an exact memo and amount as paid", () => {
    const result = applyPayment([invoice()], [], incoming(), MERCHANT);
    assert.equal(result.invoice?.status, "paid");
    assert.equal(result.invoice?.paidXlm, "1");
    assert.equal(result.payment.match, "paid");
    assert.equal(result.payment.invoiceId, "inv-1");
  });

  it("flags an underpayment and then a top-up as paid", () => {
    const first = applyPayment([invoice({ amountXlm: "1" })], [], incoming({ amount: "0.4" }), MERCHANT);
    assert.equal(first.invoice?.status, "underpaid");
    const second = applyPayment(
      first.invoices,
      [first.payment],
      incoming({ id: "op-2", amount: "0.6", transactionHash: "def" }),
      MERCHANT,
    );
    assert.equal(second.invoice?.status, "paid");
    assert.equal(second.invoice?.paidXlm, "1");
    assert.deepEqual(second.invoice?.paymentIds, ["op-1", "op-2"]);
  });

  it("flags an overpayment", () => {
    const result = applyPayment([invoice({ amountXlm: "1" })], [], incoming({ amount: "1.25" }), MERCHANT);
    assert.equal(result.payment.match, "overpaid");
    assert.equal(result.invoice?.status, "overpaid");
  });

  it("leaves unknown or missing memos unmatched", () => {
    const missing = applyPayment([invoice()], [], incoming({ memo: null }), MERCHANT);
    assert.equal(missing.payment.match, "unmatched");
    assert.equal(missing.invoice, null);
    assert.equal(missing.invoices[0].status, "unpaid");

    const unknown = applyPayment([invoice()], [], incoming({ memo: "SP-UNKNOWN1" }), MERCHANT);
    assert.equal(unknown.payment.match, "unmatched");
  });

  it("does not apply outgoing or non-XLM payments to an invoice", () => {
    const outgoing = applyPayment(
      [invoice()],
      [],
      incoming({ from: MERCHANT, to: BUYER }),
      MERCHANT,
    );
    assert.equal(outgoing.payment.match, "unmatched");

    const usdc = applyPayment(
      [invoice()],
      [],
      incoming({ asset: "USDC:GISSUER" }),
      MERCHANT,
    );
    assert.equal(usdc.payment.match, "unmatched");
    assert.equal(usdc.invoices[0].status, "unpaid");
  });

  it("is idempotent for the same Horizon operation id", () => {
    const first = applyPayment([invoice()], [], incoming(), MERCHANT);
    const second = applyPayment(first.invoices, [first.payment], incoming(), MERCHANT);
    assert.equal(second.invoice?.paidXlm, "1");
    assert.equal(second.invoices[0].paymentIds.length, 1);
  });

  it("summarises invoice and unmatched counts", () => {
    const paid = applyPayment([invoice()], [], incoming(), MERCHANT);
    const withUnmatched = applyPayment(
      paid.invoices,
      [paid.payment],
      incoming({ id: "op-x", memo: null, amount: "0.1" }),
      MERCHANT,
    );
    const summary = summarise(withUnmatched.invoices, [paid.payment, withUnmatched.payment]);
    assert.equal(summary.paid, 1);
    assert.equal(summary.unmatchedPayments, 1);
  });
});

describe("memo and SEP-7", () => {
  it("allocates unique short MEMO_TEXT values", () => {
    const memos = new Set<string>();
    for (let i = 0; i < 20; i += 1) memos.add(makeMemo(memos));
    assert.equal(memos.size, 20);
    for (const memo of memos) {
      assertMemo(memo);
      assert.ok(Buffer.byteLength(memo, "utf8") <= MEMO_TEXT_LIMIT);
      assert.match(memo, /^SP-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
    }
  });

  it("builds a SEP-7 pay URI with destination, amount and memo", () => {
    const uri = buildSep7PayUri({
      destination: MERCHANT,
      amount: "3",
      memo: "SP-ABCD2345",
    });
    assert.ok(uri.startsWith("web+stellar:pay?"));
    const query = new URLSearchParams(uri.slice("web+stellar:pay?".length));
    assert.equal(query.get("destination"), MERCHANT);
    assert.equal(query.get("amount"), "3");
    assert.equal(query.get("memo"), "SP-ABCD2345");
    assert.equal(query.get("memo_type"), "MEMO_TEXT");
  });
});

describe("invoiceBalances and ledger", () => {
  it("shows how much is still owed on an underpaid invoice", () => {
    const short = invoice({ amountXlm: "1", paidXlm: "0.4", status: "underpaid" });
    const balances = invoiceBalances(short, 15);
    assert.equal(balances.owedXlm, "0.6");
    assert.equal(balances.owedGhs, 9);
    assert.equal(balances.excessXlm, "0");
    assert.equal(balances.excessGhs, 0);
  });

  it("shows the excess on an overpaid invoice", () => {
    const extra = invoice({ amountXlm: "1", paidXlm: "1.25", status: "overpaid" });
    const balances = invoiceBalances(extra, 15);
    assert.equal(balances.excessXlm, "0.25");
    assert.equal(balances.excessGhs, 3.75);
    assert.equal(balances.owedXlm, "0");
  });

  it("puts exceptions ahead of waiting and exact invoices", () => {
    const unpaid = invoice({ id: "wait", memo: "SP-WAIT0001", status: "unpaid" });
    const paid = invoice({ id: "paid", memo: "SP-PAID0001", status: "paid", paidXlm: "1" });
    const short = invoice({ id: "short", memo: "SP-SHORT001", status: "underpaid", paidXlm: "0.4" });
    const extra = invoice({ id: "extra", memo: "SP-OVER0001", status: "overpaid", paidXlm: "1.25" });
    const unmatched = [{ id: "op-x", match: "unmatched" as const }];
    const ledger = buildLedger([short, extra, unpaid, paid], unmatched);
    assert.deepEqual(
      ledger.exceptions.underpaid.map((item) => item.id),
      ["short"],
    );
    assert.deepEqual(
      ledger.exceptions.overpaid.map((item) => item.id),
      ["extra"],
    );
    assert.equal(ledger.exceptions.unmatched.length, 1);
    assert.deepEqual(
      ledger.waiting.map((item) => item.id),
      ["wait"],
    );
    assert.deepEqual(
      ledger.exact.map((item) => item.id),
      ["paid"],
    );
  });
});

describe("linkPaymentToInvoice", () => {
  it("lets the seller attach an unmatched payment to an invoice", () => {
    const open = invoice({ id: "inv-wait", memo: "SP-WAIT0001", status: "unpaid", paidXlm: "0", paymentIds: [] });
    const orphan = incoming({ id: "op-x", memo: null, amount: "1" });
    const first = applyPayment([open], [], orphan, MERCHANT);
    assert.equal(first.payment.match, "unmatched");
    const linked = linkPaymentToInvoice(first.invoices, [first.payment], "op-x", "inv-wait");
    assert.equal(linked.invoice.status, "paid");
    assert.equal(linked.invoice.paidXlm, "1");
    assert.equal(linked.payment.match, "paid");
    assert.equal(linked.payment.invoiceId, "inv-wait");
  });
});
