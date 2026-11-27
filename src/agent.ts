import { randomUUID } from "node:crypto";
import { assetLabel } from "./assets.ts";
import { config } from "./config.ts";
import {
  collectObservations,
  decide,
  enforceGuardrails,
  type AgentDecision,
  type AgentObservation,
} from "./agentDecide.ts";
import { enrichDecision } from "./agentLlm.ts";
import { normalizePolicy } from "./agentPolicy.ts";
import { invoiceBalances, linkPaymentToInvoice } from "./matcher.ts";
import { prepareRefundPlan } from "./stellar.ts";
import { merchantKeypair } from "./stellar.ts";
import { getInvoice, loadStore, updateStore } from "./store.ts";
import type {
  AgentDecisionLog,
  AgentPolicy,
  AgentProposal,
  AgentProposalStatus,
  StoreData,
} from "./types.ts";

export type AgentRunSummary = {
  ranAt: string;
  observed: number;
  proposed: number;
  noops: number;
  proposals: AgentProposal[];
  decisions: AgentDecisionLog[];
};

export async function runAgentOnce(options: { now?: Date; enrich?: boolean } = {}): Promise<AgentRunSummary> {
  const now = options.now ?? new Date();
  const enrich = options.enrich !== false;
  const logs: AgentDecisionLog[] = [];
  const created: AgentProposal[] = [];
  let observed = 0;
  let noops = 0;

  await updateStore(async (store) => {
    hydrateStore(store);
    if (!store.policy.enabled) {
      store.agentLastRunAt = now.toISOString();
      return;
    }

    const observations = collectObservations(
      {
        invoices: store.invoices,
        payments: store.payments,
        proposals: store.proposals,
        policy: store.policy,
        ghsPerXlm: config.ghsPerXlm,
      },
      now,
    );
    observed = observations.length;

    for (const observation of observations) {
      let decision = enforceGuardrails(decide(observation), store.policy);
      if (enrich) {
        decision = enforceGuardrails(await enrichDecision(decision, observation), store.policy);
      }
      const result = await applyDecision(store, observation, decision, now);
      store.decisions.unshift(result.log);
      logs.push(result.log);
      if (result.proposal) {
        store.proposals.push(result.proposal);
        created.push(result.proposal);
      } else {
        noops += 1;
      }
    }

    if (store.decisions.length > 200) store.decisions.length = 200;
    store.agentLastRunAt = now.toISOString();
  });

  return {
    ranAt: now.toISOString(),
    observed,
    proposed: created.length,
    noops,
    proposals: created,
    decisions: logs,
  };
}

async function applyDecision(
  store: StoreData,
  observation: AgentObservation,
  decision: AgentDecision,
  now: Date,
): Promise<{ proposal?: AgentProposal; log: AgentDecisionLog }> {
  const logBase = {
    id: randomUUID(),
    at: now.toISOString(),
    observation: describeObservation(observation),
    decision: {
      action: decision.action,
      reason: decision.reason,
      decidedBy: decision.decidedBy,
      requiresApproval: decision.requiresApproval,
    },
  };

  if (decision.action === "noop") {
    return {
      log: {
        ...logBase,
        outcome: { status: "noop", detail: decision.reason },
      },
    };
  }

  const proposal = await buildProposal(store, observation, decision, now);
  if (!decision.requiresApproval) {
    autoApprove(store, proposal, now, "Policy allows auto-approving this message draft. Nothing was sent.");
  }

  return {
    proposal,
    log: {
      ...logBase,
      outcome: {
        proposalId: proposal.id,
        status: proposal.status,
        detail: decision.requiresApproval
          ? "Queued for seller approval. Nothing was sent or submitted."
          : "Message draft marked ready to copy. Nothing was sent automatically.",
      },
    },
  };
}

async function buildProposal(
  store: StoreData,
  observation: AgentObservation,
  decision: AgentDecision,
  now: Date,
): Promise<AgentProposal> {
  const base: AgentProposal = {
    id: randomUUID(),
    createdAt: now.toISOString(),
    type: decision.action === "noop" ? "draft_reminder" : decision.action,
    kind: decision.kind,
    status: "pending",
    invoiceId: decision.invoiceId,
    paymentId: decision.paymentId,
    fingerprint: decision.fingerprint,
    reason: decision.reason,
    decidedBy: decision.decidedBy,
    requiresApproval: decision.requiresApproval,
    message: decision.message,
    chaseCount: decision.chaseCount,
  };

  if (decision.action === "propose_refund") {
    const merchant = merchantKeypair().publicKey();
    base.refund = await prepareRefundPlan({
      sourcePublicKey: merchant,
      destination: decision.refundDestination!,
      amount: decision.refundAmountXlm!,
      memo: decision.refundMemo!,
      asset: decision.refundAsset,
    });
  }

  if (decision.action === "suggest_match") {
    base.matches = decision.matches;
    base.chosenInvoiceId = decision.matches?.[0]?.invoiceId ?? decision.invoiceId;
  }

  void store;
  void observation;
  return base;
}

function autoApprove(store: StoreData, proposal: AgentProposal, now: Date, detail: string): void {
  if (proposal.kind === "money") {
    proposal.requiresApproval = true;
    proposal.status = "pending";
    return;
  }
  applyApproval(store, proposal, now);
  void detail;
}

export async function approveProposal(id: string, options: { chosenInvoiceId?: string; now?: Date } = {}): Promise<AgentProposal> {
  const now = options.now ?? new Date();
  let approved: AgentProposal | undefined;
  await updateStore((store) => {
    hydrateStore(store);
    const proposal = store.proposals.find((item) => item.id === id);
    if (!proposal) throw new Error("Proposal not found");
    if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
    if (options.chosenInvoiceId) proposal.chosenInvoiceId = options.chosenInvoiceId;
    applyApproval(store, proposal, now);
    store.decisions.unshift({
      id: randomUUID(),
      at: now.toISOString(),
      observation: {
        kind: kindFromProposal(proposal),
        summary: `Seller approved ${labelFor(proposal.type)}.`,
        invoiceId: proposal.invoiceId ?? undefined,
        paymentId: proposal.paymentId ?? undefined,
      },
      decision: {
        action: proposal.type,
        reason: proposal.reason,
        decidedBy: proposal.decidedBy,
        requiresApproval: true,
      },
      outcome: {
        proposalId: proposal.id,
        status: "approved",
        detail: approvalDetail(proposal),
      },
    });
    approved = proposal;
  });
  if (!approved) throw new Error("Proposal was not updated");
  return approved;
}

export async function rejectProposal(id: string, reason = ""): Promise<AgentProposal> {
  const now = new Date();
  let rejected: AgentProposal | undefined;
  await updateStore((store) => {
    hydrateStore(store);
    const proposal = store.proposals.find((item) => item.id === id);
    if (!proposal) throw new Error("Proposal not found");
    if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
    proposal.status = "rejected";
    proposal.rejectedAt = now.toISOString();
    proposal.rejectionReason = reason.trim();
    proposal.nextChaseAt = null;
    store.decisions.unshift({
      id: randomUUID(),
      at: now.toISOString(),
      observation: {
        kind: kindFromProposal(proposal),
        summary: `Seller rejected ${labelFor(proposal.type)}.`,
        invoiceId: proposal.invoiceId ?? undefined,
        paymentId: proposal.paymentId ?? undefined,
      },
      decision: {
        action: proposal.type,
        reason: proposal.reason,
        decidedBy: proposal.decidedBy,
      },
      outcome: {
        proposalId: proposal.id,
        status: "rejected",
        detail: proposal.rejectionReason || "Rejected by the seller. Nothing was sent or submitted.",
      },
    });
    rejected = proposal;
  });
  if (!rejected) throw new Error("Proposal was not updated");
  return rejected;
}

export async function updatePolicy(patch: Partial<AgentPolicy>): Promise<AgentPolicy> {
  const store = await updateStore((current) => {
    hydrateStore(current);
    current.policy = normalizePolicy({ ...current.policy, ...patch, requireApprovalForMoney: true });
  });
  return store.policy;
}

export async function agentView() {
  const store = await loadStore();
  hydrateStore(store);
  const pending = store.proposals.filter((proposal) => proposal.status === "pending").reverse();
  const recent = [...store.proposals].reverse();
  return {
    policy: store.policy,
    lastRunAt: store.agentLastRunAt ?? null,
    pending,
    proposals: recent,
    decisions: store.decisions.slice(0, 50),
    pendingCount: pending.length,
  };
}

function applyApproval(store: StoreData, proposal: AgentProposal, now: Date): void {
  if (proposal.kind === "money") {
    proposal.status = "approved";
    proposal.approvedAt = now.toISOString();
    return;
  }

  if (proposal.type === "suggest_match") {
    const invoiceId = proposal.chosenInvoiceId || proposal.matches?.[0]?.invoiceId || proposal.invoiceId;
    const paymentId = proposal.paymentId;
    if (!invoiceId || !paymentId) throw new Error("Suggested match is missing an invoice or payment");
    const linked = linkPaymentToInvoice(store.invoices, store.payments, paymentId, invoiceId);
    store.invoices = linked.invoices;
    store.payments = linked.payments;
    proposal.invoiceId = invoiceId;
    proposal.chosenInvoiceId = invoiceId;
  }

  if (proposal.type === "draft_receipt" && proposal.invoiceId) {
    const invoice = getInvoice(store, proposal.invoiceId);
    if (invoice && invoice.status === "paid") {
      invoice.settledAt = now.toISOString();
    }
  }

  if (proposal.type === "draft_reminder") {
    proposal.nextChaseAt = new Date(now.getTime() + store.policy.chaseDelayMs).toISOString();
  }

  proposal.status = "approved";
  proposal.approvedAt = now.toISOString();
}

function approvalDetail(proposal: AgentProposal): string {
  if (proposal.type === "draft_reminder") {
    const when = proposal.nextChaseAt ? ` A re-chase is scheduled for ${proposal.nextChaseAt}.` : "";
    return `Reminder approved and ready to copy.${when} Nothing was sent.`;
  }
  if (proposal.type === "propose_refund") {
    return "Refund proposal approved. The unsigned XDR and SEP-7 link are ready for the seller. StallPay did not sign or submit the transaction.";
  }
  if (proposal.type === "suggest_match") {
    return "Suggested match approved and applied to the local ledger. No on-chain transaction was submitted.";
  }
  if (proposal.type === "draft_receipt") {
    return "Thank-you / receipt approved and ready to copy. The invoice is marked settled. Nothing was sent.";
  }
  return "Approved. Nothing was sent or submitted automatically.";
}

function describeObservation(observation: AgentObservation): AgentDecisionLog["observation"] {
  const invoice = observation.invoice;
  const payment = observation.payment;
  const summary = summariseObservation(observation);
  return {
    kind: observation.kind,
    summary,
    invoiceId: invoice?.id,
    paymentId: payment?.id ?? invoice?.paymentIds.at(-1),
    memo: invoice?.memo ?? payment?.memo,
  };
}

function summariseObservation(observation: AgentObservation): string {
  const invoice = observation.invoice;
  const payment = observation.payment;
  if (observation.kind === "underpaid" && invoice) {
    const balances = invoiceBalances(invoice, observation.ghsPerXlm);
    return `Underpaid invoice ${invoice.memo}: received ${invoice.paidXlm} of ${invoice.amountXlm} ${assetLabel(invoice.asset)}, still owed ${balances.owedXlm} ${assetLabel(invoice.asset)} / GHS ${balances.owedGhs}.`;
  }
  if (observation.kind === "scheduled_chase" && invoice) {
    return `Scheduled re-chase is due for underpaid invoice ${invoice.memo}.`;
  }
  if (observation.kind === "overpaid" && invoice) {
    const balances = invoiceBalances(invoice, observation.ghsPerXlm);
    return `Overpaid invoice ${invoice.memo}: received ${invoice.paidXlm} of ${invoice.amountXlm} ${assetLabel(invoice.asset)}, excess ${balances.excessXlm} ${assetLabel(invoice.asset)} / GHS ${balances.excessGhs}.`;
  }
  if (observation.kind === "unmatched" && payment) {
    return `Unmatched payment ${payment.amount} ${assetLabel(payment.asset)}, memo ${payment.memo || "none"}, from ${payment.from}.`;
  }
  if (observation.kind === "paid" && invoice) {
    return `Invoice ${invoice.memo} is paid in full (${invoice.paidXlm} ${assetLabel(invoice.asset)}).`;
  }
  return "Payment ledger observation.";
}

function kindFromProposal(proposal: AgentProposal): AgentDecisionLog["observation"]["kind"] {
  if (proposal.type === "draft_reminder") return "underpaid";
  if (proposal.type === "propose_refund") return "overpaid";
  if (proposal.type === "suggest_match") return "unmatched";
  return "paid";
}

function labelFor(type: AgentProposal["type"]): string {
  switch (type) {
    case "draft_reminder":
      return "a short-payment reminder";
    case "propose_refund":
      return "an unsigned refund";
    case "suggest_match":
      return "a suggested invoice match";
    case "draft_receipt":
      return "a thank-you receipt";
    default:
      return "an agent proposal";
  }
}

export function hydrateStore(store: StoreData): void {
  store.policy = normalizePolicy(store.policy);
  store.proposals = store.proposals ?? [];
  store.decisions = store.decisions ?? [];
}

export function pendingProposals(store: StoreData): AgentProposal[] {
  return store.proposals.filter((proposal) => proposal.status === "pending");
}

export const PROPOSAL_STATUSES: AgentProposalStatus[] = ["pending", "approved", "rejected", "cancelled", "completed"];
