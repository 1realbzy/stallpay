import { approvedLedger, transition, type FinancialOperation } from "./financial.ts";
import { isStellarAmount } from "./sep24.ts";
import { assetKey, assetLabel } from "./assets.ts";
import { addXlm, compareXlm } from "./catalogue.ts";
import type { MatchInput } from "./matcher.ts";
import { invoiceBalances, netPaid, statusFromTotals } from "./matcher.ts";
import type { AgentProposal, Invoice } from "./types.ts";

export const REFUND_MEMO_PREFIX = "RF-";

export type PayoutResult = {
  invoice: Invoice | null;
  proposal: AgentProposal | null;
  applied: boolean;
  reason: string;
};

// When the seller sends a refund from their own wallet (StallPay never signs
// it), sync sees an outgoing payment with memo RF-<invoice memo>. This records
// it on the invoice and closes the matching refund proposal. Mutates the
// invoice/proposal objects passed in. Idempotent per payout operation id.
export function applyPayout(
  invoices: Invoice[],
  proposals: AgentProposal[],
  payout: MatchInput,
  merchantPublicKey: string,
  now = new Date(),
  operations: FinancialOperation[] = [],
): PayoutResult {
  const none = (reason: string): PayoutResult => ({ invoice: null, proposal: null, applied: false, reason });
  if (payout.from !== merchantPublicKey) return none("Not sent from the merchant account.");
  if (!payout.memo?.startsWith(REFUND_MEMO_PREFIX)) return none("Not a refund memo.");
  const invoiceMemo = payout.memo.slice(REFUND_MEMO_PREFIX.length);
  const invoice = invoices.find((item) => item.memo === invoiceMemo) ?? null;
  if (!invoice) return none(`No invoice has memo ${invoiceMemo}.`);

  const expectedAsset = assetKey(invoice.asset ?? "XLM");
  if (payout.asset !== expectedAsset) {
    return { invoice, proposal: null, applied: false, reason: `Refund is ${assetLabel(payout.asset)}, invoice is ${assetLabel(expectedAsset)}.` };
  }

  const seen = invoice.refundPaymentIds ?? [];
  if (seen.includes(payout.id)) return { invoice, proposal: null, applied: false, reason: "Already recorded." };
  const proposal = proposals.find((item) => item.type === "propose_refund" && item.invoiceId === invoice.id &&
    item.status === "approved" && item.operationId && operations.some((o) => o.id === item.operationId && o.terms?.hash === payout.transactionHash)) ?? null;
  const op = operations.find((o) => o.id === proposal?.operationId);
  const terms = op?.terms;
  if (!proposal || !op || !terms || !approvedLedger(op, payout.transactionHash, payout.createdAt) ||
      op.ledgerHash || !isStellarAmount(payout.amount) || compareXlm(terms.amount, payout.amount) !== 0 ||
      terms.recipient !== payout.to || terms.source !== payout.from || terms.asset !== payout.asset || terms.memo !== payout.memo ||
      (payout.toMuxed != null || payout.toMuxedId != null) || compareXlm(invoiceBalances(invoice, 1).excessXlm, payout.amount) < 0 ||
      operations.some((o) => o.id !== op.id && (o.ledgerHash === payout.transactionHash || o.ledgerOperationId === payout.id))) {
    if (op) transition(op, "unknown", "Observed payout does not match approved refund terms.", now);
    // The proof log still records an actual outgoing ledger operation. It must
    // not change the invoice or falsely complete an unapproved refund.
    return { invoice, proposal, applied: false, reason: "Unreconciled outgoing refund; manual review required." };
  }
  invoice.refundPaymentIds = [...seen, payout.id];
  invoice.refundedXlm = addXlm(invoice.refundedXlm ?? "0", payout.amount);
  invoice.status = statusFromTotals(invoice.amountXlm, netPaid(invoice));
  proposal.status = "completed";
  proposal.completedAt = now.toISOString();
  proposal.refundTxHash = payout.transactionHash;
  proposal.refundProofId = `payout:${payout.id}`;
  op.ledgerHash = payout.transactionHash;
  op.ledgerOperationId = payout.id;
  transition(op, "completed", "Exact approved refund observed on ledger.", now);
  return { invoice, proposal, applied: true, reason: `Refund of ${payout.amount} ${assetLabel(payout.asset)} recorded for ${invoice.memo}.` };
}
