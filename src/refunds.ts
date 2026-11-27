import { assetKey, assetLabel } from "./assets.ts";
import { addXlm, compareXlm } from "./catalogue.ts";
import type { MatchInput } from "./matcher.ts";
import { netPaid, statusFromTotals } from "./matcher.ts";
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

  const proposal =
    proposals.find(
      (item) =>
        item.type === "propose_refund" &&
        item.invoiceId === invoice.id &&
        (item.status === "pending" || item.status === "approved") &&
        item.refund?.destination === payout.to,
    ) ??
    proposals.find((item) => item.type === "propose_refund" && item.refundTxHash === payout.transactionHash) ??
    null;

  const seen = invoice.refundPaymentIds ?? [];
  if (seen.includes(payout.id)) {
    return { invoice, proposal, applied: false, reason: "Already recorded." };
  }

  invoice.refundPaymentIds = [...seen, payout.id];
  invoice.refundedXlm = addXlm(invoice.refundedXlm ?? "0", payout.amount);
  invoice.status = statusFromTotals(invoice.amountXlm, netPaid(invoice));

  if (proposal && proposal.status !== "completed") {
    proposal.status = "completed";
    proposal.completedAt = now.toISOString();
    proposal.refundTxHash = payout.transactionHash;
    proposal.refundProofId = `payout:${payout.id}`;
    const planned = proposal.refund?.amountXlm;
    if (planned && compareXlm(planned, payout.amount) !== 0) {
      proposal.reason += ` Note: the seller sent ${payout.amount}, the plan was ${planned}.`;
    }
  }

  return { invoice, proposal, applied: true, reason: `Refund of ${payout.amount} ${assetLabel(payout.asset)} recorded for ${invoice.memo}.` };
}
