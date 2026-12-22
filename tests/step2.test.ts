import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Account, Asset, Keypair, Memo, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { decide, type AgentObservation } from "../src/agentDecide.ts";
import { defaultPolicy } from "../src/agentPolicy.ts";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";
import { applyPayment, invoiceBalances } from "../src/matcher.ts";
import { isMuxedAddress, muxedAddress, newMuxedId, parseMuxedAddress } from "../src/muxed.ts";
import { mergeProofs, proofFromTransaction } from "../src/proofs.ts";
import { release, transactionTerms, type FinancialOperation } from "../src/financial.ts";
import { buildUnsignedRefund } from "../src/stellar.ts";
import { applyPayout } from "../src/refunds.ts";
import { buildFeeBump, buildSponsoredSellerTx, checkFeeBumpPolicy } from "../src/sponsorship.ts";
import type { AgentProposal, IncomingPayment, Invoice } from "../src/types.ts";

const MERCHANT_KP = Keypair.random();
const MERCHANT = MERCHANT_KP.publicKey();
const BUYER_KP = Keypair.random();
const BUYER = BUYER_KP.publicKey();
const USDC = `USDC:${USDC_TESTNET_ISSUER}`;

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv-1",
    memo: "SP-MUXA2345",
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
    muxedId: "4242",
    muxedAddress: muxedAddress(MERCHANT, "4242"),
    ...overrides,
  };
}

function incoming(overrides: Partial<Parameters<typeof applyPayment>[2]> = {}) {
  return {
    id: "op-1",
    pagingToken: "1",
    transactionHash: "d".repeat(64),
    from: BUYER,
    to: MERCHANT,
    amount: "1.25",
    asset: USDC,
    memo: null as string | null,
    createdAt: "2026-11-27T00:00:05Z",
    ledger: 1,
    ...overrides,
  };
}

function refundProposal(overrides: Partial<AgentProposal> = {}): AgentProposal {
  return {
    id: "prop-refund",
    createdAt: "2026-11-27T00:00:10Z",
    type: "propose_refund",
    kind: "money",
    status: "pending",
    invoiceId: "inv-1",
    paymentId: "op-1",
    fingerprint: "propose_refund:inv-1:1.5",
    reason: "Overpaid.",
    decidedBy: "rules",
    requiresApproval: true,
    refund: { amountXlm: "0.25", asset: "USDC", destination: BUYER, memo: "RF-SP-MUXA2345", xdr: null, sep7Tx: null, sep7Pay: null, note: "" },
    ...overrides,
  };
}

describe("muxed addresses", () => {
  it("round-trips a merchant G address and id through an M address", () => {
    const id = newMuxedId();
    const m = muxedAddress(MERCHANT, id);
    assert.ok(m.startsWith("M"));
    assert.ok(isMuxedAddress(m));
    assert.deepEqual(parseMuxedAddress(m), { baseAccount: MERCHANT, id });
  });

  it("allocates unique non-zero ids", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) seen.add(newMuxedId(seen));
    assert.equal(seen.size, 200);
    assert.ok(![...seen].includes("0"));
  });
});

describe("matching by muxed id", () => {
  it("matches a memo-less payment to the invoice's muxed address", () => {
    const result = applyPayment([invoice()], [], incoming({ toMuxedId: "4242", toMuxed: invoice().muxedAddress }), MERCHANT);
    assert.equal(result.payment.match, "paid");
    assert.equal(result.payment.matchedBy, "muxed");
    assert.equal(result.payment.toMuxedId, "4242");
  });

  it("still matches by SP- memo when the payment went to the plain G address", () => {
    const result = applyPayment([invoice()], [], incoming({ memo: "SP-MUXA2345" }), MERCHANT);
    assert.equal(result.payment.match, "paid");
    assert.equal(result.payment.matchedBy, "memo");
  });

  it("falls back to the memo when the muxed id is unknown", () => {
    const result = applyPayment([invoice()], [], incoming({ memo: "SP-MUXA2345", toMuxedId: "999" }), MERCHANT);
    assert.equal(result.payment.matchedBy, "memo");
    assert.equal(result.payment.match, "paid");
  });

  it("refuses to guess when muxed id and memo point at different invoices", () => {
    const other = invoice({ id: "inv-2", memo: "SP-OTHR2345", muxedId: "7", muxedAddress: muxedAddress(MERCHANT, "7") });
    const result = applyPayment([invoice(), other], [], incoming({ memo: "SP-OTHR2345", toMuxedId: "4242" }), MERCHANT);
    assert.equal(result.payment.match, "unmatched");
    assert.match(result.payment.unmatchedReason!, /belongs to SP-MUXA2345, but the memo says SP-OTHR2345/);
  });

  it("still checks the asset on a muxed match", () => {
    const result = applyPayment([invoice()], [], incoming({ toMuxedId: "4242", asset: "XLM" }), MERCHANT);
    assert.equal(result.payment.match, "unmatched");
  });

  it("puts the muxed id on the proof row", () => {
    const { payment, invoices } = applyPayment([invoice()], [], incoming({ toMuxedId: "4242" }), MERCHANT);
    const { proofs } = mergeProofs([], { payments: [payment], invoices });
    assert.equal(proofs[0].muxedId, "4242");
  });
});

describe("refund status from on-chain payouts", () => {
  function overpaid() {
    return invoice({ status: "overpaid", paidXlm: "1.5", paymentIds: ["op-1"] });
  }
  const payout = (overrides: Partial<Parameters<typeof applyPayment>[2]> = {}) =>
    incoming({ id: "op-r1", from: MERCHANT, to: BUYER, amount: "0.25", memo: "RF-SP-MUXA2345", transactionHash: "e".repeat(64), ...overrides });

  function approvedRefund(amount = "0.25") {
    const proposal = refundProposal({ refund: buildUnsignedRefund({ sourcePublicKey: MERCHANT, sequence: "1", destination: BUYER, amount, asset: "USDC", memo: "RF-SP-MUXA2345" }) });
    const terms = transactionTerms({ xdr: proposal.refund!.xdr!, source: MERCHANT, recipient: BUYER, amount, asset: "USDC", memo: "RF-SP-MUXA2345", memoType: "text", scope: proposal.id });
    const op: FinancialOperation = { id: "operation-1", kind: "refund", state: "review", terms, history: [] };
    release(op, terms, terms.revision, new Date("2026-11-27T00:00:01Z"));
    proposal.status = "approved";
    proposal.operationId = op.id;
    return { proposal, op, payment: payout({ amount, transactionHash: terms.hash }) };
  }
  it("closes only an exact approved refund, links payout proof and settles invoice", () => {
    const inv = overpaid();
    const { proposal, op, payment } = approvedRefund();
    const result = applyPayout([inv], [proposal], payment, MERCHANT, new Date("2026-11-27T00:01:00Z"), [op]);
    assert.equal(result.applied, true);
    assert.equal(proposal.status, "completed");
    assert.equal(proposal.refundTxHash, payment.transactionHash);
    assert.equal(proposal.refundProofId, "payout:op-r1");
    assert.equal(proposal.completedAt, "2026-11-27T00:01:00.000Z");
    assert.equal(inv.refundedXlm, "0.25");
    assert.equal(inv.status, "paid");
    assert.equal(invoiceBalances(inv, 15).excessXlm, "0");
    assert.equal(op.state, "completed");

    const { proofs } = mergeProofs([], { payouts: [payment], invoices: [inv], proposals: [proposal] });
    assert.equal(proofs[0].proposalId, "prop-refund");
    assert.equal(proofs[0].status, "refund_sent");
  });

  it("is idempotent for the same payout and rejects duplicate hashes", () => {
    const inv = overpaid();
    const { proposal, op, payment } = approvedRefund();
    applyPayout([inv], [proposal], payment, MERCHANT, new Date(), [op]);
    assert.equal(applyPayout([inv], [proposal], payment, MERCHANT, new Date(), [op]).applied, false);
    assert.equal(applyPayout([inv], [proposal], { ...payment, id: "duplicate" }, MERCHANT, new Date(), [op]).applied, false);
    assert.equal(inv.refundedXlm, "0.25");
  });

  it("does not settle unapproved, wrong hash, wrong recipient, wrong amount or expired refund", () => {
    const inv = overpaid();
    const { proposal, op, payment } = approvedRefund();
    for (const bad of [
      { ...payment, transactionHash: "f".repeat(64) },
      { ...payment, to: MERCHANT },
      { ...payment, amount: "0.1" },
      { ...payment, createdAt: "2100-01-01T00:00:00Z" },
      { ...payment, createdAt: "2025-01-01T00:00:00Z" },
      { ...payment, toMuxedId: "9" },
    ]) assert.equal(applyPayout([inv], [proposal], bad, MERCHANT, new Date(), [op]).applied, false);
    assert.equal(applyPayout([inv], [refundProposal()], payment, MERCHANT).applied, false);
    assert.equal(inv.refundedXlm, undefined);
    assert.equal(proposal.status, "approved");
  });

  it("ignores payouts in the wrong asset or without an RF- memo", () => {
    const inv = overpaid();
    const proposal = refundProposal();
    assert.equal(applyPayout([inv], [proposal], payout({ asset: "XLM" }), MERCHANT).applied, false);
    assert.equal(applyPayout([inv], [proposal], payout({ memo: "hello" }), MERCHANT).applied, false);
    assert.equal(proposal.status, "pending");
  });

  it("stops the agent from proposing the same refund again", () => {
    const inv = overpaid();
    const { proposal, op, payment } = approvedRefund("0.1");
    const pay: IncomingPayment = { ...incoming({ amount: "1.5", memo: "SP-MUXA2345" }), match: "overpaid", invoiceId: "inv-1" };
    const observation = (kind: AgentObservation["kind"], i: Invoice): AgentObservation => ({
      kind,
      invoice: i,
      invoices: [i],
      payments: [pay],
      proposals: [proposal],
      policy: defaultPolicy(),
      ghsPerXlm: 15,
      now: new Date("2026-11-27T00:02:00Z"),
    }) as AgentObservation;
    // Pending refund exists: no duplicate.
    assert.equal(decide(observation("overpaid", inv)).action, "noop");
    // Partial refund (0.1 of 0.25): a fresh proposal for the rest.
    applyPayout([inv], [proposal], payment, MERCHANT, new Date(), [op]);
    assert.equal(proposal.status, "completed");
    assert.equal(inv.status, "overpaid");
    const next = decide(observation("overpaid", inv));
    assert.equal(next.action, "propose_refund");
    assert.equal(next.refundAmountXlm, "0.15");
  });
});

describe("fee sponsorship", () => {
  const passphrase = Networks.TESTNET;

  function signedPayment(destination: string, asset = new Asset("USDC", USDC_TESTNET_ISSUER), fee = "100") {
    const tx = new TransactionBuilder(new Account(BUYER, "1"), { fee, networkPassphrase: passphrase })
      .addOperation(Operation.payment({ destination, asset, amount: "1.25" }))
      .addMemo(Memo.text("SP-MUXA2345"))
      .setTimeout(60)
      .build();
    tx.sign(BUYER_KP);
    return tx;
  }

  it("fee-bumps a signed payment to the merchant (G or M) and the merchant pays the fee", () => {
    for (const destination of [MERCHANT, muxedAddress(MERCHANT, "4242")]) {
      const inner = signedPayment(destination);
      const check = checkFeeBumpPolicy(inner, MERCHANT, 1000);
      assert.equal(check.ok, true);
      const bump = buildFeeBump({ inner, feeSource: MERCHANT_KP, networkPassphrase: passphrase });
      assert.equal(bump.feeSource, MERCHANT);
      assert.equal(bump.innerTransaction.hash().toString("hex"), inner.hash().toString("hex"));
      assert.equal(bump.signatures.length, 1);
      // Inner tx keeps only the buyer's signature; the merchant does not re-sign it.
      assert.equal(bump.innerTransaction.signatures.length, 1);
      assert.ok(Number(bump.fee) >= 200);
    }
  });

  it("refuses to fee-bump payments to someone else, other assets, unsigned txs or high fees", () => {
    const other = Keypair.random().publicKey();
    assert.equal(checkFeeBumpPolicy(signedPayment(other), MERCHANT, 1000).ok, false);
    const fake = new Asset("USDC", Keypair.random().publicKey());
    assert.equal(checkFeeBumpPolicy(signedPayment(MERCHANT, fake), MERCHANT, 1000).ok, false);
    assert.equal(checkFeeBumpPolicy(signedPayment(MERCHANT, undefined, "5000"), MERCHANT, 1000).ok, false);
    const unsigned = new TransactionBuilder(new Account(BUYER, "1"), { fee: "100", networkPassphrase: passphrase })
      .addOperation(Operation.payment({ destination: MERCHANT, asset: Asset.native(), amount: "1" }))
      .setTimeout(60)
      .build();
    assert.equal(checkFeeBumpPolicy(unsigned, MERCHANT, 1000).ok, false);
  });

  it("builds a sponsored seller account: 0 XLM, USDC trustline, sponsor pays reserves", () => {
    const seller = Keypair.random().publicKey();
    const tx = buildSponsoredSellerTx({ sponsor: new Account(MERCHANT, "10"), sellerPublicKey: seller, networkPassphrase: passphrase });
    assert.equal(tx.source, MERCHANT);
    const ops = tx.operations as Array<{ type: string; source?: string; [key: string]: unknown }>;
    assert.deepEqual(ops.map((op) => op.type), [
      "beginSponsoringFutureReserves",
      "createAccount",
      "changeTrust",
      "endSponsoringFutureReserves",
    ]);
    assert.equal(ops[0].sponsoredId, seller);
    assert.equal(ops[1].startingBalance, "0.0000000");
    assert.equal(ops[2].source, seller);
    assert.equal(ops[3].source, seller);
    assert.equal(tx.signatures.length, 0);
  });

  it("records a sponsorship proof row", () => {
    const proof = proofFromTransaction({ kind: "sponsorship", txHash: "f".repeat(64), ledger: 9, from: MERCHANT, to: BUYER, detail: "x", status: "account_created" });
    assert.equal(proof.id, `sponsorship:${"f".repeat(64)}`);
    assert.match(proof.explorerUrl, /stellar\.expert\/explorer\/testnet\/tx\//);
  });
});
