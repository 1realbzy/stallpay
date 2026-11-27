import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair, TransactionBuilder, Networks } from "@stellar/stellar-sdk";
import { rankInvoiceMatches } from "../src/agentDecide.ts";
import { assetKey, assetLabel, parseInvoiceAsset, USDC_TESTNET_ISSUER } from "../src/assets.ts";
import { applyPayment, invoiceBalances, linkPaymentToInvoice } from "../src/matcher.ts";
import { messagesForInvoice } from "../src/messages.ts";
import { buildSep7PayUri } from "../src/sep7.ts";
import { balancesFromHorizon, buildUnsignedRefund } from "../src/stellar.ts";
import type { IncomingPayment, Invoice } from "../src/types.ts";

const MERCHANT = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const USDC = `USDC:${USDC_TESTNET_ISSUER}`;
const FAKE_USDC = `USDC:${Keypair.random().publicKey()}`;

function usdcInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv-usdc",
    memo: "SP-USDC2345",
    createdAt: "2026-11-27T00:00:00.000Z",
    sourceText: "3 juices",
    customerNote: "",
    items: [{ productId: "mango", name: "Tropi Twist Mango", quantity: 3, unitPriceGhs: 15, lineTotalGhs: 45 }],
    amountGhs: 45,
    amountXlm: "3.75",
    asset: "USDC",
    ghsPerUnit: 12,
    status: "unpaid",
    paidXlm: "0",
    paymentIds: [],
    sep7: "web+stellar:pay?destination=GTEST",
    parseMethod: "regex",
    ...overrides,
  };
}

function xlmInvoice(overrides: Partial<Invoice> = {}): Invoice {
  return usdcInvoice({
    id: "inv-xlm",
    memo: "SP-XLMA2345",
    amountXlm: "3",
    asset: "XLM",
    ghsPerUnit: 15,
    ...overrides,
  });
}

function incoming(overrides: Partial<Parameters<typeof applyPayment>[2]> = {}) {
  return {
    id: "op-u1",
    pagingToken: "1",
    transactionHash: "a".repeat(64),
    from: BUYER,
    to: MERCHANT,
    amount: "3.75",
    asset: USDC,
    memo: "SP-USDC2345",
    createdAt: "2026-11-27T00:00:05.000Z",
    ledger: 123,
    ...overrides,
  };
}

describe("assets", () => {
  it("uses Circle's testnet USDC issuer", () => {
    assert.equal(USDC_TESTNET_ISSUER, "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
    assert.equal(assetKey("USDC"), USDC);
    assert.equal(assetKey("XLM"), "XLM");
    assert.equal(assetLabel(USDC), "USDC");
    assert.notEqual(assetLabel(FAKE_USDC), "USDC");
  });

  it("parses the invoice asset and rejects anything else", () => {
    assert.equal(parseInvoiceAsset(undefined), "XLM");
    assert.equal(parseInvoiceAsset("usdc"), "USDC");
    assert.equal(parseInvoiceAsset("native"), "XLM");
    assert.throws(() => parseInvoiceAsset("EURC"), /Unsupported asset/);
  });

  it("puts asset_code and asset_issuer in a USDC SEP-7 link", () => {
    const uri = buildSep7PayUri({
      destination: MERCHANT,
      amount: "3.75",
      memo: "SP-USDC2345",
      assetCode: "USDC",
      assetIssuer: USDC_TESTNET_ISSUER,
    });
    const params = new URLSearchParams(uri.split("?")[1]);
    assert.equal(params.get("asset_code"), "USDC");
    assert.equal(params.get("asset_issuer"), USDC_TESTNET_ISSUER);
    assert.equal(params.get("amount"), "3.75");
    assert.equal(params.get("memo"), "SP-USDC2345");
  });

  it("reads XLM and USDC balances from a Horizon balance list", () => {
    const withTrust = balancesFromHorizon([
      { asset_type: "native", balance: "9999.5" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC_TESTNET_ISSUER, balance: "20.0000000" },
    ]);
    assert.deepEqual(withTrust, { xlm: "9999.5", usdc: "20.0000000", hasUsdcTrustline: true });
    const fake = balancesFromHorizon([
      { asset_type: "native", balance: "1" },
      { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: FAKE_USDC.split(":")[1], balance: "5" },
    ]);
    assert.equal(fake.hasUsdcTrustline, false);
  });
});

describe("USDC matching (asset + amount + SP- memo)", () => {
  it("marks a USDC invoice paid by an exact USDC payment with its memo", () => {
    const result = applyPayment([usdcInvoice()], [], incoming(), MERCHANT);
    assert.equal(result.payment.match, "paid");
    assert.equal(result.invoice?.status, "paid");
    assert.equal(result.invoice?.paidXlm, "3.75");
    assert.equal(result.payment.ledger, 123);
  });

  it("tracks short and extra USDC payments", () => {
    const short = applyPayment([usdcInvoice()], [], incoming({ amount: "2" }), MERCHANT);
    assert.equal(short.invoice?.status, "underpaid");
    const balances = invoiceBalances(short.invoice!, 15);
    assert.equal(balances.owedXlm, "1.75");
    // Converted at the invoice's own USDC demo rate (12), not the XLM rate (15).
    assert.equal(balances.owedGhs, 21);

    const extra = applyPayment([usdcInvoice()], [], incoming({ amount: "4" }), MERCHANT);
    assert.equal(extra.invoice?.status, "overpaid");
    assert.equal(invoiceBalances(extra.invoice!, 15).excessXlm, "0.25");
  });

  it("does not count XLM toward a USDC invoice, even with the right memo", () => {
    const result = applyPayment([usdcInvoice()], [], incoming({ asset: "XLM" }), MERCHANT);
    assert.equal(result.payment.match, "unmatched");
    assert.equal(result.invoice, null);
    assert.equal(result.invoices[0].status, "unpaid");
    assert.match(result.payment.unmatchedReason ?? "", /USDC invoice, but this payment is XLM/);
  });

  it("does not count USDC toward an XLM invoice", () => {
    const result = applyPayment([xlmInvoice()], [], incoming({ memo: "SP-XLMA2345", amount: "3" }), MERCHANT);
    assert.equal(result.payment.match, "unmatched");
    assert.equal(result.invoices[0].paidXlm, "0");
  });

  it("rejects a look-alike USDC from another issuer", () => {
    const result = applyPayment([usdcInvoice()], [], incoming({ asset: FAKE_USDC }), MERCHANT);
    assert.equal(result.payment.match, "unmatched");
    assert.equal(result.invoices[0].status, "unpaid");
  });

  it("explains why a payment stayed unmatched", () => {
    assert.match(applyPayment([usdcInvoice()], [], incoming({ memo: null }), MERCHANT).payment.unmatchedReason!, /No memo/);
    assert.match(applyPayment([usdcInvoice()], [], incoming({ memo: "hello" }), MERCHANT).payment.unmatchedReason!, /not a StallPay SP- memo/);
    assert.match(applyPayment([usdcInvoice()], [], incoming({ memo: "SP-NOPE2345" }), MERCHANT).payment.unmatchedReason!, /No invoice has memo/);
  });

  it("only links an unmatched payment to an invoice in the same asset", () => {
    const orphan = applyPayment([usdcInvoice(), xlmInvoice()], [], incoming({ memo: null }), MERCHANT);
    assert.throws(
      () => linkPaymentToInvoice(orphan.invoices, [orphan.payment], orphan.payment.id, "inv-xlm"),
      /Cannot link a USDC payment to a XLM invoice/,
    );
    const linked = linkPaymentToInvoice(orphan.invoices, [orphan.payment], orphan.payment.id, "inv-usdc");
    assert.equal(linked.invoice.status, "paid");
    assert.equal(linked.payment.unmatchedReason, null);
  });

  it("only suggests invoices in the payment's asset", () => {
    const payment: IncomingPayment = { ...incoming({ memo: null, amount: "3" }), match: "unmatched", invoiceId: null };
    const ranked = rankInvoiceMatches(payment, [usdcInvoice(), xlmInvoice()], [], new Date("2026-11-27T00:00:10Z"));
    assert.deepEqual(ranked.map((item) => item.invoiceId), ["inv-usdc"]);
    assert.match(ranked[0].reason, /USDC/);
  });
});

describe("USDC invoices in messages and refunds", () => {
  it("quotes USDC in the WhatsApp reply", () => {
    const { whatsappReply } = messagesForInvoice(usdcInvoice(), { owedGhs: 0, owedXlm: "0" });
    assert.match(whatsappReply, /GHS 45 \(3\.75 USDC on Stellar Testnet\)/);
    assert.doesNotMatch(whatsappReply, /XLM/);
  });

  it("builds an unsigned USDC refund with a USDC SEP-7 link", () => {
    const source = Keypair.random().publicKey();
    const plan = buildUnsignedRefund({
      sourcePublicKey: source,
      sequence: "1",
      destination: BUYER,
      amount: "0.25",
      memo: "RF-SP-USDC2345",
      asset: "USDC",
      networkPassphrase: Networks.TESTNET,
    });
    assert.equal(plan.asset, "USDC");
    const tx = TransactionBuilder.fromXDR(plan.xdr!, Networks.TESTNET);
    assert.equal(tx.signatures.length, 0);
    const op = (tx as unknown as { operations: Array<{ asset: { code: string; issuer: string } }> }).operations[0];
    assert.equal(op.asset.code, "USDC");
    assert.equal(op.asset.issuer, USDC_TESTNET_ISSUER);
    assert.match(plan.sep7Pay!, /asset_code=USDC/);
  });
});
