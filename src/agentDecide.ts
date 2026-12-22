import { assetKey, assetLabel, type InvoiceAsset } from "./assets.ts";
import { compareXlm } from "./catalogue.ts";
import { formatDelay } from "./agentPolicy.ts";
import { invoiceBalances } from "./matcher.ts";
import { reminderMessage, thankYouReceiptMessage } from "./messages.ts";
import type {
  AgentActionType,
  AgentPolicy,
  AgentProposal,
  IncomingPayment,
  Invoice,
  RankedMatch,
} from "./types.ts";

export type ObservationKind = "underpaid" | "overpaid" | "unmatched" | "paid" | "scheduled_chase";

export type AgentObservation = {
  kind: ObservationKind;
  now: Date;
  policy: AgentPolicy;
  invoices: Invoice[];
  payments: IncomingPayment[];
  proposals: AgentProposal[];
  invoice?: Invoice;
  payment?: IncomingPayment;
  ghsPerXlm: number;
};

export type AgentDecision = {
  action: AgentActionType;
  reason: string;
  decidedBy: "rules" | "llm";
  requiresApproval: boolean;
  kind: "message" | "money" | "record";
  invoiceId: string | null;
  paymentId: string | null;
  fingerprint: string;
  message?: string;
  chaseCount?: number;
  refundAmountXlm?: string;
  refundAsset?: InvoiceAsset;
  refundDestination?: string;
  refundMemo?: string;
  matches?: RankedMatch[];
};

export function collectObservations(
  input: {
    invoices: Invoice[];
    payments: IncomingPayment[];
    proposals: AgentProposal[];
    policy: AgentPolicy;
    ghsPerXlm: number;
  },
  now = new Date(),
): AgentObservation[] {
  const base = {
    now,
    policy: input.policy,
    invoices: input.invoices,
    payments: input.payments,
    proposals: input.proposals,
    ghsPerXlm: input.ghsPerXlm,
  };
  const observations: AgentObservation[] = [];

  for (const invoice of input.invoices) {
    if (invoice.status === "underpaid") {
      const kind = hasDueChase(invoice, input.proposals, now) ? "scheduled_chase" : "underpaid";
      observations.push({ ...base, kind, invoice });
    }
    if (invoice.status === "overpaid") {
      observations.push({ ...base, kind: "overpaid", invoice });
    }
    if (invoice.status === "paid") {
      observations.push({ ...base, kind: "paid", invoice });
    }
  }

  for (const payment of input.payments) {
    if (payment.match === "unmatched") {
      observations.push({ ...base, kind: "unmatched", payment });
    }
  }

  return observations;
}

export function decide(observation: AgentObservation): AgentDecision {
  const guarded = enforceGuardrails(decideRules(observation), observation.policy);
  return guarded;
}

export function enforceGuardrails(decision: AgentDecision, policy: AgentPolicy): AgentDecision {
  const next = { ...decision };
  if (next.action === "propose_refund" || next.kind === "money") {
    next.requiresApproval = true;
    next.kind = "money";
  } else if (next.action === "draft_reminder" || next.action === "draft_receipt") {
    next.requiresApproval = policy.requireApprovalForMessages;
    next.kind = "message";
  } else if (next.action === "suggest_match") {
    next.requiresApproval = true;
    next.kind = "record";
  }
  return next;
}

function decideRules(observation: AgentObservation): AgentDecision {
  switch (observation.kind) {
    case "underpaid":
    case "scheduled_chase":
      return decideUnderpaid(observation);
    case "overpaid":
      return decideOverpaid(observation);
    case "unmatched":
      return decideUnmatched(observation);
    case "paid":
      return decidePaid(observation);
    default:
      return noop(observation, "No rule for this observation.", fingerprintOf(observation, "noop"));
  }
}

function decideUnderpaid(observation: AgentObservation): AgentDecision {
  const invoice = observation.invoice;
  if (!invoice) return noop(observation, "No invoice on this underpayment observation.", "missing-invoice");
  const balances = invoiceBalances(invoice, observation.ghsPerXlm);
  const chaseCount = reminderCount(invoice.id, observation.proposals) + 1;
  const fingerprint = `draft_reminder:${invoice.id}:${invoice.paidXlm}:${chaseCount}`;

  if (hasPendingReminder(invoice.id, observation.proposals) || hasOpenProposal(observation.proposals, fingerprint)) {
    return noop(observation, "A reminder for this short payment is already in the approval queue.", fingerprint);
  }

  if (observation.kind === "underpaid" && hasScheduledChase(invoice, observation.proposals, observation.now)) {
    return noop(observation, "A re-chase is already scheduled for this short payment. The agent will draft the next reminder when it is due.", fingerprint);
  }

  if (observation.policy.maxAutoChases <= 0 || chaseCount > observation.policy.maxAutoChases) {
    return noop(
      observation,
      `The seller's max auto-chase limit (${observation.policy.maxAutoChases}) has been reached for memo ${invoice.memo}. The short payment stays on the exception ledger for a manual follow-up.`,
      fingerprint,
    );
  }

  const delay = formatDelay(observation.policy.chaseDelayMs);
  const when = observation.kind === "scheduled_chase" ? "The scheduled re-chase is due." : "This invoice is underpaid.";
  return {
    action: "draft_reminder",
    kind: "message",
    reason: `${when} ${invoice.paidXlm} ${assetLabel(invoice.asset)} arrived against ${invoice.amountXlm} ${assetLabel(invoice.asset)} (memo ${invoice.memo}), so GHS ${balances.owedGhs} (${balances.owedXlm} ${assetLabel(invoice.asset)}) is still owed. Draft reminder #${chaseCount} and, after the seller approves it, schedule a re-chase in ${delay}.`,
    decidedBy: "rules",
    requiresApproval: true,
    invoiceId: invoice.id,
    paymentId: invoice.paymentIds.at(-1) ?? null,
    fingerprint,
    message: reminderMessage({
      memo: invoice.memo,
      amountGhs: invoice.amountGhs,
      amountXlm: invoice.amountXlm,
      asset: assetLabel(invoice.asset),
      paidXlm: invoice.paidXlm,
      owedGhs: balances.owedGhs,
      owedXlm: balances.owedXlm,
      sep7: invoice.sep7,
      chaseCount,
    }),
    chaseCount,
  };
}

function decideOverpaid(observation: AgentObservation): AgentDecision {
  const invoice = observation.invoice;
  if (!invoice) return noop(observation, "No invoice on this overpayment observation.", "missing-invoice");
  // After a partial refund the remaining excess gets a fresh proposal.
  const refundedPart = invoice.refundedXlm && invoice.refundedXlm !== "0" ? `:${invoice.refundedXlm}` : "";
  const fingerprint = `propose_refund:${invoice.id}:${invoice.paidXlm}${refundedPart}`;
  if (hasOpenProposal(observation.proposals, fingerprint) || observation.proposals.some((p) => p.invoiceId === invoice.id && p.type === "propose_refund" && p.status === "approved")) {
    return noop(observation, "A refund proposal for this overpayment is already waiting for the seller.", fingerprint);
  }
  const balances = invoiceBalances(invoice, observation.ghsPerXlm);
  const payer = latestPayer(invoice, observation.payments);
  if (!payer) {
    return noop(observation, "The invoice is overpaid, but no matched payer was found to refund.", fingerprint);
  }
  const refundMemo = refundMemoFor(invoice.memo);
  return {
    action: "propose_refund",
    kind: "money",
    reason: `Memo ${invoice.memo} is overpaid: ${invoice.paidXlm} ${assetLabel(invoice.asset)} arrived against ${invoice.amountXlm} ${assetLabel(invoice.asset)}, so ${balances.excessXlm} ${assetLabel(invoice.asset)} (GHS ${balances.excessGhs}) should go back to ${shorten(payer)}. Build an unsigned refund transaction for the seller to review. StallPay will not sign or submit it.`,
    decidedBy: "rules",
    requiresApproval: true,
    invoiceId: invoice.id,
    paymentId: invoice.paymentIds.at(-1) ?? null,
    fingerprint,
    refundAmountXlm: balances.excessXlm,
    refundAsset: invoice.asset ?? "XLM",
    refundDestination: payer,
    refundMemo,
  };
}

function decideUnmatched(observation: AgentObservation): AgentDecision {
  const payment = observation.payment;
  if (!payment) return noop(observation, "No payment on this unmatched observation.", "missing-payment");
  const fingerprint = `suggest_match:${payment.id}`;
  if (hasOpenProposal(observation.proposals, fingerprint)) {
    return noop(observation, "A suggested match for this unmatched payment is already in the queue.", fingerprint);
  }
  const matches = rankInvoiceMatches(payment, observation.invoices, observation.payments, observation.now);
  if (matches.length === 0) {
    return noop(
      observation,
      `Payment ${payment.id} has no memo match and no likely open invoice (amount ${payment.amount} ${assetLabel(payment.asset)}). It stays unmatched on the exception ledger.`,
      fingerprint,
    );
  }
  const top = matches[0];
  const memoNote = payment.memo ? `The memo ${payment.memo} did not match any invoice.` : "The payment arrived with no memo.";
  return {
    action: "suggest_match",
    kind: "record",
    reason: `${memoNote} The best candidate is memo ${top.memo}: ${top.reason}`,
    decidedBy: "rules",
    requiresApproval: true,
    invoiceId: top.invoiceId,
    paymentId: payment.id,
    fingerprint,
    matches,
  };
}

function decidePaid(observation: AgentObservation): AgentDecision {
  const invoice = observation.invoice;
  if (!invoice) return noop(observation, "No invoice on this paid observation.", "missing-invoice");
  const fingerprint = `draft_receipt:${invoice.id}`;
  if (invoice.settledAt) {
    return noop(observation, `Memo ${invoice.memo} is already marked settled.`, fingerprint);
  }
  if (hasOpenProposal(observation.proposals, fingerprint)) {
    return noop(observation, "A thank-you / receipt draft for this paid invoice is already in the queue.", fingerprint);
  }
  return {
    action: "draft_receipt",
    kind: "message",
    reason: `Memo ${invoice.memo} is paid in full (${invoice.paidXlm} ${assetLabel(invoice.asset)}). Mark it settled once the seller approves, and draft a thank-you receipt to paste back into the chat.`,
    decidedBy: "rules",
    requiresApproval: true,
    invoiceId: invoice.id,
    paymentId: invoice.paymentIds.at(-1) ?? null,
    fingerprint,
    message: thankYouReceiptMessage({
      items: invoice.items,
      amountGhs: invoice.amountGhs,
      amountXlm: invoice.amountXlm,
      asset: assetLabel(invoice.asset),
      paidXlm: invoice.paidXlm,
      memo: invoice.memo,
    }),
  };
}

export function rankInvoiceMatches(
  payment: IncomingPayment,
  invoices: Invoice[],
  payments: IncomingPayment[],
  now = new Date(),
): RankedMatch[] {
  const ranked: RankedMatch[] = [];
  const payTime = Date.parse(payment.createdAt) || now.getTime();

  for (const invoice of invoices) {
    if (invoice.status !== "unpaid" && invoice.status !== "underpaid") continue;
    // Only suggest invoices priced in the same asset as the payment.
    if (assetKey(invoice.asset ?? "XLM") !== payment.asset) continue;
    const expected = invoice.status === "unpaid" ? invoice.amountXlm : invoiceBalances(invoice, 15).owedXlm;
    let score = 0;
    const reasons: string[] = [];

    if (compareXlm(payment.amount, expected) === 0) {
      score += 100;
      reasons.push(
        invoice.status === "underpaid"
          ? `the ${payment.amount} ${assetLabel(payment.asset)} amount matches the ${expected} ${assetLabel(payment.asset)} still owed`
          : `the ${payment.amount} ${assetLabel(payment.asset)} amount matches the unpaid invoice total`,
      );
    } else if (amountCloseness(payment.amount, expected) >= 0.5) {
      const closeness = amountCloseness(payment.amount, expected);
      score += Math.round(40 * closeness);
      reasons.push(`the ${payment.amount} ${assetLabel(payment.asset)} amount is close to the ${expected} ${assetLabel(payment.asset)} still expected`);
    } else {
      score += 5;
      reasons.push(`it is still an open invoice, though the amount (${payment.amount} vs ${expected} ${assetLabel(payment.asset)}) does not match closely`);
    }

    const created = Date.parse(invoice.createdAt) || payTime;
    const hours = Math.abs(payTime - created) / 3_600_000;
    const timeScore = Math.max(0, Math.round(30 - hours * 4));
    score += timeScore;
    if (hours < 1) reasons.push("it arrived within an hour of the invoice");
    else if (hours < 24) reasons.push(`it arrived about ${Math.max(1, Math.round(hours))} hour(s) around the invoice time`);

    const history = payments.filter(
      (item) => item.from === payment.from && item.invoiceId && item.id !== payment.id && item.match !== "unmatched",
    );
    if (history.some((item) => item.invoiceId === invoice.id)) {
      score += 35;
      reasons.push("this sender already paid toward this invoice");
    } else if (history.length > 0) {
      score += 20;
      reasons.push("this sender has paid a previous invoice in this ledger");
    }

    ranked.push({
      invoiceId: invoice.id,
      memo: invoice.memo,
      score,
      reason: reasons.join("; ") + ".",
      amountXlm: invoice.amountXlm,
      status: invoice.status,
    });
  }

  return ranked.sort((a, b) => b.score - a.score || a.memo.localeCompare(b.memo)).slice(0, 3);
}

export function hasOpenProposal(proposals: AgentProposal[], fingerprint: string): boolean {
  return proposals.some(
    (proposal) =>
      proposal.fingerprint === fingerprint &&
      (proposal.status === "pending" || proposal.status === "approved" || proposal.status === "completed"),
  );
}

function hasPendingReminder(invoiceId: string, proposals: AgentProposal[]): boolean {
  return proposals.some(
    (proposal) => proposal.invoiceId === invoiceId && proposal.type === "draft_reminder" && proposal.status === "pending",
  );
}

function reminderCount(invoiceId: string, proposals: AgentProposal[]): number {
  return proposals.filter(
    (proposal) =>
      proposal.invoiceId === invoiceId &&
      proposal.type === "draft_reminder" &&
      (proposal.status === "pending" || proposal.status === "approved"),
  ).length;
}

export function hasDueChase(invoice: Invoice, proposals: AgentProposal[], now: Date): boolean {
  const latest = latestApprovedReminder(invoice, proposals);
  return Boolean(latest?.nextChaseAt && Date.parse(latest.nextChaseAt) <= now.getTime());
}

export function hasScheduledChase(invoice: Invoice, proposals: AgentProposal[], now: Date): boolean {
  const latest = latestApprovedReminder(invoice, proposals);
  return Boolean(latest?.nextChaseAt && Date.parse(latest.nextChaseAt) > now.getTime());
}

function latestApprovedReminder(invoice: Invoice, proposals: AgentProposal[]): AgentProposal | undefined {
  return proposals
    .filter((proposal) => proposal.invoiceId === invoice.id && proposal.type === "draft_reminder" && proposal.status === "approved")
    .sort((a, b) => Date.parse(b.approvedAt || b.createdAt) - Date.parse(a.approvedAt || a.createdAt))[0];
}

function latestPayer(invoice: Invoice, payments: IncomingPayment[]): string | null {
  const matched = payments
    .filter((payment) => payment.invoiceId === invoice.id)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return matched[0]?.from ?? null;
}

export function refundMemoFor(invoiceMemo: string): string {
  const memo = `RF-${invoiceMemo}`;
  return memo.length <= 28 ? memo : memo.slice(0, 28);
}

function amountCloseness(left: string, right: string): number {
  const a = Number(left);
  const b = Number(right);
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 0;
  return Math.min(a, b) / Math.max(a, b);
}

function shorten(value: string): string {
  if (value.length < 16) return value;
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function fingerprintOf(observation: AgentObservation, action: string): string {
  return `${action}:${observation.invoice?.id ?? observation.payment?.id ?? "none"}`;
}

function noop(observation: AgentObservation, reason: string, fingerprint: string): AgentDecision {
  return {
    action: "noop",
    kind: "record",
    reason,
    decidedBy: "rules",
    requiresApproval: false,
    invoiceId: observation.invoice?.id ?? null,
    paymentId: observation.payment?.id ?? null,
    fingerprint,
  };
}
