import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair, Networks, Transaction } from "@stellar/stellar-sdk";
import { collectObservations, decide, enforceGuardrails, rankInvoiceMatches } from "../src/agentDecide.ts";
import { normalizePolicy } from "../src/agentPolicy.ts";
import { buildUnsignedRefund } from "../src/stellar.ts";
import type { AgentPolicy, AgentProposal, IncomingPayment, Invoice } from "../src/types.ts";

const MERCHANT = Keypair.random().publicKey();
const BUYER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();

const policy: AgentPolicy = {
  enabled: true,
  requireApprovalForMessages: true,
  requireApprovalForMoney: true,
  maxAutoChases: 3,
  chaseDelayMs: 2_000,
};

function invoice(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv-short",
    memo: "SP-ABCD2345",
    createdAt: "2026-11-24T06:00:00.000Z",
    sourceText: "1 ginger",
    customerNote: "",
    items: [{ productId: "ginger", name: "Tropi Twist Ginger", quantity: 1, unitPriceGhs: 15, lineTotalGhs: 15 }],
    amountGhs: 15,
    amountXlm: "1",
    asset: "XLM",
    status: "underpaid",
    paidXlm: "0.4",
    paymentIds: ["op-1"],
    sep7: "web+stellar:pay?destination=GTEST",
    parseMethod: "regex",
    ...overrides,
  };
}

function payment(overrides: Partial<IncomingPayment> = {}): IncomingPayment {
  return {
    id: "op-1",
    pagingToken: "1",
    transactionHash: "hash-1",
    from: BUYER,
    to: MERCHANT,
    amount: "0.4",
    asset: "XLM",
    memo: "SP-ABCD2345",
    createdAt: "2026-11-24T06:01:00.000Z",
    match: "underpaid",
    invoiceId: "inv-short",
    ...overrides,
  };
}

function proposal(overrides: Partial<AgentProposal> = {}): AgentProposal {
  return {
    id: "prop-1",
    createdAt: "2026-11-24T06:02:00.000Z",
    type: "draft_reminder",
    kind: "message",
    status: "pending",
    invoiceId: "inv-short",
    paymentId: "op-1",
    fingerprint: "draft_reminder:inv-short:0.4:1",
    reason: "underpaid",
    decidedBy: "rules",
    requiresApproval: true,
    chaseCount: 1,
    ...overrides,
  };
}

function observation(kind: "underpaid" | "overpaid" | "unmatched" | "paid" | "scheduled_chase", overrides: Partial<Parameters<typeof decide>[0]> = {}) {
  const inv = overrides.invoice ?? (kind === "unmatched" ? undefined : invoice(kind === "paid" ? { status: "paid", paidXlm: "1" } : kind === "overpaid" ? { status: "overpaid", paidXlm: "1.25" } : {}));
  const pay = overrides.payment ?? (kind === "unmatched" ? payment({ match: "unmatched", invoiceId: null, memo: null, amount: "1", id: "op-x" }) : payment());
  return {
    kind,
    now: new Date("2026-11-24T06:10:00.000Z"),
    policy,
    invoices: [inv].filter(Boolean) as Invoice[],
    payments: [pay],
    proposals: [],
    invoice: inv,
    payment: kind === "unmatched" ? pay : pay,
    ghsPerXlm: 15,
    ...overrides,
  };
}

describe("normalizePolicy guardrails", () => {
  it("defaults message approval on and refuses to disable money approval", () => {
    const locked = normalizePolicy({
      requireApprovalForMessages: undefined,
      requireApprovalForMoney: false as unknown as true,
      maxAutoChases: 99,
      chaseDelayMs: 500,
    });
    assert.equal(locked.requireApprovalForMessages, true);
    assert.equal(locked.requireApprovalForMoney, true);
    assert.equal(locked.maxAutoChases, 20);
    assert.equal(locked.chaseDelayMs, 1_000);
  });
});

describe("decide: underpaid", () => {
  it("drafts a reminder and requires approval", () => {
    const decision = decide(observation("underpaid"));
    assert.equal(decision.action, "draft_reminder");
    assert.equal(decision.requiresApproval, true);
    assert.equal(decision.kind, "message");
    assert.match(decision.reason, /0\.6 XLM/);
    assert.match(decision.reason, /GHS 9/);
    assert.match(decision.message ?? "", /still owe GHS 9/);
    assert.equal(decision.chaseCount, 1);
  });

  it("does not queue a second reminder while one is pending", () => {
    const decision = decide(
      observation("underpaid", {
        proposals: [proposal()],
      }),
    );
    assert.equal(decision.action, "noop");
    assert.match(decision.reason, /already in the approval queue/);
  });

  it("waits until a scheduled re-chase is due", () => {
    const later = decide(
      observation("underpaid", {
        now: new Date("2026-11-24T06:10:00.000Z"),
        proposals: [
          proposal({
            status: "approved",
            approvedAt: "2026-11-24T06:05:00.000Z",
            nextChaseAt: "2026-11-24T07:00:00.000Z",
          }),
        ],
      }),
    );
    assert.equal(later.action, "noop");
    assert.match(later.reason, /already scheduled/);
  });

  it("drafts the next reminder when a re-chase is due", () => {
    const decision = decide(
      observation("scheduled_chase", {
        now: new Date("2026-11-24T07:05:00.000Z"),
        proposals: [
          proposal({
            status: "approved",
            approvedAt: "2026-11-24T06:05:00.000Z",
            nextChaseAt: "2026-11-24T07:00:00.000Z",
          }),
        ],
      }),
    );
    assert.equal(decision.action, "draft_reminder");
    assert.equal(decision.chaseCount, 2);
    assert.match(decision.message ?? "", /quick reminder/);
  });

  it("stops when the seller's max auto-chase limit is reached", () => {
    const decision = decide(
      observation("scheduled_chase", {
        policy: { ...policy, maxAutoChases: 1 },
        now: new Date("2026-11-24T07:05:00.000Z"),
        proposals: [
          proposal({
            status: "approved",
            approvedAt: "2026-11-24T06:05:00.000Z",
            nextChaseAt: "2026-11-24T07:00:00.000Z",
          }),
        ],
      }),
    );
    assert.equal(decision.action, "noop");
    assert.match(decision.reason, /max auto-chase limit/);
  });

  it("can auto-approve message drafts only when the seller turns that policy off", () => {
    const decision = decide(
      observation("underpaid", {
        policy: { ...policy, requireApprovalForMessages: false },
      }),
    );
    assert.equal(decision.action, "draft_reminder");
    assert.equal(decision.requiresApproval, false);
  });
});

describe("decide: overpaid", () => {
  it("proposes an unsigned refund and always requires approval", () => {
    const over = invoice({ id: "inv-over", status: "overpaid", paidXlm: "1.25", paymentIds: ["op-over"] });
    const pay = payment({ id: "op-over", amount: "1.25", match: "overpaid", invoiceId: "inv-over" });
    const decision = decide(
      observation("overpaid", {
        policy: { ...policy, requireApprovalForMessages: false },
        invoice: over,
        invoices: [over],
        payments: [pay],
        payment: pay,
      }),
    );
    assert.equal(decision.action, "propose_refund");
    assert.equal(decision.kind, "money");
    assert.equal(decision.requiresApproval, true);
    assert.equal(decision.refundAmountXlm, "0.25");
    assert.equal(decision.refundDestination, BUYER);
    assert.match(decision.refundMemo ?? "", /^RF-SP-ABCD2345$/);
    assert.match(decision.reason, /will not sign or submit/);
  });

  it("cannot bypass money approval even if a caller tries to clear the flag", () => {
    const over = invoice({ id: "inv-over", status: "overpaid", paidXlm: "1.25", paymentIds: ["op-over"] });
    const pay = payment({ id: "op-over", amount: "1.25", match: "overpaid", invoiceId: "inv-over" });
    const raw = decide(observation("overpaid", { invoice: over, invoices: [over], payments: [pay], payment: pay }));
    const loosened = enforceGuardrails(
      { ...raw, requiresApproval: false },
      { ...policy, requireApprovalForMoney: true },
    );
    assert.equal(loosened.requiresApproval, true);
    assert.equal(loosened.kind, "money");
  });
});

describe("decide: unmatched and paid", () => {
  it("ranks likely invoice matches with a stated reason", () => {
    const waiting = invoice({
      id: "inv-wait",
      memo: "SP-WAIT0001",
      status: "unpaid",
      paidXlm: "0",
      paymentIds: [],
      createdAt: "2026-11-24T06:00:30.000Z",
    });
    const other = invoice({
      id: "inv-other",
      memo: "SP-OTHER001",
      status: "unpaid",
      amountXlm: "3",
      amountGhs: 45,
      paidXlm: "0",
      paymentIds: [],
      createdAt: "2026-11-23T10:00:00.000Z",
    });
    const unmatchedPay = payment({
      id: "op-x",
      amount: "1",
      memo: null,
      match: "unmatched",
      invoiceId: null,
      createdAt: "2026-11-24T06:02:00.000Z",
    });
    const matches = rankInvoiceMatches(unmatchedPay, [other, waiting], [], new Date("2026-11-24T06:02:00.000Z"));
    assert.equal(matches[0].invoiceId, "inv-wait");
    assert.match(matches[0].reason, /matches the unpaid invoice total/);
    assert.ok(matches[0].score > matches[1].score);

    const decision = decide(
      observation("unmatched", {
        invoices: [other, waiting],
        payment: unmatchedPay,
        payments: [unmatchedPay],
      }),
    );
    assert.equal(decision.action, "suggest_match");
    assert.equal(decision.requiresApproval, true);
    assert.equal(decision.matches?.[0].invoiceId, "inv-wait");
    assert.match(decision.reason, /no memo/i);
  });

  it("boosts a candidate when the sender has paid before", () => {
    const waiting = invoice({ id: "inv-wait", memo: "SP-WAIT0001", status: "unpaid", paidXlm: "0", paymentIds: [] });
    const history = payment({
      id: "op-old",
      invoiceId: "inv-old",
      match: "paid",
      amount: "1",
      from: BUYER,
    });
    const unmatchedPay = payment({
      id: "op-x",
      amount: "1",
      memo: null,
      match: "unmatched",
      invoiceId: null,
      from: BUYER,
    });
    const matches = rankInvoiceMatches(unmatchedPay, [waiting], [history]);
    assert.match(matches[0].reason, /previous invoice/);
  });

  it("drafts a thank-you receipt for a paid invoice and skips one already settled", () => {
    const paid = invoice({ id: "inv-paid", status: "paid", paidXlm: "1", memo: "SP-PAID0001" });
    const drafted = decide(observation("paid", { invoice: paid, invoices: [paid] }));
    assert.equal(drafted.action, "draft_receipt");
    assert.match(drafted.message ?? "", /This is your receipt/);
    const settled = decide(
      observation("paid", { invoice: { ...paid, settledAt: "2026-11-24T06:09:00.000Z" }, invoices: [paid] }),
    );
    assert.equal(settled.action, "noop");
  });
});

describe("collectObservations", () => {
  it("treats the exception ledger as the agent's to-do list", () => {
    const shortInv = invoice();
    const overInv = invoice({ id: "inv-over", status: "overpaid", paidXlm: "1.25" });
    const paidInv = invoice({ id: "inv-paid", status: "paid", paidXlm: "1" });
    const unmatchedPay = payment({ id: "op-x", match: "unmatched", invoiceId: null, memo: null, amount: "1" });
    const kinds = collectObservations(
      {
        invoices: [shortInv, overInv, paidInv],
        payments: [payment(), unmatchedPay],
        proposals: [],
        policy,
        ghsPerXlm: 15,
      },
      new Date("2026-11-24T06:10:00.000Z"),
    ).map((item) => item.kind);
    assert.deepEqual(kinds, ["underpaid", "overpaid", "paid", "unmatched"]);
  });
});

describe("unsigned refund", () => {
  it("builds an unsigned XDR and SEP-7 transaction URI and never adds a signature", () => {
    const source = Keypair.random();
    const destination = Keypair.random();
    const plan = buildUnsignedRefund({
      sourcePublicKey: source.publicKey(),
      sequence: "12345",
      destination: destination.publicKey(),
      amount: "0.25",
      memo: "RF-SP-ABCD2345",
      networkPassphrase: Networks.TESTNET,
    });
    assert.ok(plan.xdr);
    assert.match(plan.sep7Tx ?? "", /^web\+stellar:tx\?/);
    assert.match(plan.note, /does not sign or submit/i);
    const tx = new Transaction(plan.xdr!, Networks.TESTNET);
    assert.equal(tx.signatures.length, 0);
    const op = tx.operations[0] as { destination?: string; amount?: string };
    assert.equal(op.destination, destination.publicKey());
    assert.equal(Number(op.amount), 0.25);
  });
});
