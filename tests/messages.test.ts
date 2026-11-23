import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { messagesForInvoice, paymentRequestMessage, stillOwedMessage } from "../src/messages.ts";
import type { Invoice } from "../src/types.ts";

const invoice: Invoice = {
  id: "inv-1",
  memo: "SP-ABCD2345",
  createdAt: "2026-11-23T00:00:00.000Z",
  sourceText: "2 pineapple and 1 mango",
  customerNote: "East Legon",
  items: [
    { productId: "pineapple", name: "Tropi Twist Pineapple", quantity: 2, unitPriceGhs: 15, lineTotalGhs: 30 },
    { productId: "mango", name: "Tropi Twist Mango", quantity: 1, unitPriceGhs: 15, lineTotalGhs: 15 },
  ],
  amountGhs: 45,
  amountXlm: "3",
  asset: "XLM",
  status: "unpaid",
  paidXlm: "0",
  paymentIds: [],
  sep7: "web+stellar:pay?destination=GTEST&amount=3&memo=SP-ABCD2345&memo_type=MEMO_TEXT",
  parseMethod: "regex",
};

describe("paymentRequestMessage", () => {
  it("includes items, totals, memo, SEP-7 and a QR note", () => {
    const message = paymentRequestMessage({
      items: invoice.items,
      amountGhs: invoice.amountGhs,
      amountXlm: invoice.amountXlm,
      memo: invoice.memo,
      sep7: invoice.sep7,
      customerNote: invoice.customerNote,
    });
    assert.match(message, /2 × Tropi Twist Pineapple/);
    assert.match(message, /1 × Tropi Twist Mango/);
    assert.match(message, /GHS 45/);
    assert.match(message, /3 XLM/);
    assert.match(message, /Memo: SP-ABCD2345/);
    assert.match(message, /web\+stellar:pay\?/);
    assert.match(message, /scan the QR code/i);
    assert.match(message, /East Legon/);
  });
});

describe("stillOwedMessage", () => {
  it("says how much is still owed in GHS and XLM", () => {
    const message = stillOwedMessage({
      memo: "SP-ABCD2345",
      amountGhs: 15,
      amountXlm: "1",
      paidXlm: "0.4",
      owedGhs: 9,
      owedXlm: "0.6",
      sep7: invoice.sep7,
    });
    assert.match(message, /0\.4 XLM/);
    assert.match(message, /still owe GHS 9/);
    assert.match(message, /0\.6 XLM/);
    assert.match(message, /same memo SP-ABCD2345/);
    assert.match(message, /web\+stellar:pay\?/);
  });
});

describe("messagesForInvoice", () => {
  it("adds a still-owed follow-up only when the invoice is underpaid", () => {
    const paid = messagesForInvoice({ ...invoice, status: "paid", paidXlm: "3" }, { owedGhs: 0, owedXlm: "0" });
    assert.match(paid.whatsappReply, /GHS 45/);
    assert.equal(paid.stillOwedReply, null);

    const short = messagesForInvoice(
      { ...invoice, status: "underpaid", amountGhs: 15, amountXlm: "1", paidXlm: "0.4" },
      { owedGhs: 9, owedXlm: "0.6" },
    );
    assert.ok(short.stillOwedReply);
    assert.match(short.stillOwedReply, /GHS 9/);
  });
});
