import { assetKey, assetLabel } from "./assets.ts";
import { addXlm, compareXlm, subtractXlm, xlmToGhs } from "./catalogue.ts";
import { MEMO_PREFIX } from "./memo.ts";
import type { IncomingPayment, Invoice, InvoiceStatus, PaymentMatch } from "./types.ts";

export type InvoiceBalances = {
  owedXlm: string;
  owedGhs: number;
  excessXlm: string;
  excessGhs: number;
};

export type LedgerGroups<TInvoice, TPayment> = {
  exceptions: {
    underpaid: TInvoice[];
    overpaid: TInvoice[];
    unmatched: TPayment[];
  };
  waiting: TInvoice[];
  exact: TInvoice[];
};

export type MatchInput = {
  id: string;
  pagingToken: string;
  transactionHash: string;
  from: string;
  to: string;
  amount: string;
  asset: string;
  memo: string | null;
  createdAt: string;
  ledger?: number | null;
  // Set by Horizon when the payment went to a muxed (M...) address.
  toMuxed?: string | null;
  toMuxedId?: string | null;
  // Account that paid the fee (differs from `from` for fee-bumped txs).
  feeAccount?: string | null;
};

export type MatchResult = {
  payment: IncomingPayment;
  invoice: Invoice | null;
  invoices: Invoice[];
};

export function applyPayment(
  invoices: Invoice[],
  existingPayments: IncomingPayment[],
  incoming: MatchInput,
  merchantPublicKey: string,
): MatchResult {
  if (existingPayments.some((payment) => payment.id === incoming.id)) {
    const payment = existingPayments.find((item) => item.id === incoming.id)!;
    const invoice = payment.invoiceId
      ? invoices.find((item) => item.id === payment.invoiceId) ?? null
      : null;
    return { payment, invoice, invoices };
  }

  const nextInvoices = invoices.map((invoice) => ({ ...invoice, paymentIds: [...invoice.paymentIds] }));
  const base: IncomingPayment = {
    ...incoming,
    match: "unmatched",
    invoiceId: null,
    unmatchedReason: null,
    matchedBy: null,
  };
  const unmatched = (reason: string): MatchResult => ({
    payment: { ...base, unmatchedReason: reason },
    invoice: null,
    invoices: nextInvoices,
  });

  if (incoming.to !== merchantPublicKey) {
    return unmatched("Not paid to the merchant account.");
  }

  // 1. Muxed id: a payment to an invoice's own M address identifies the invoice
  //    even without a memo. If it also carries an SP- memo for a different
  //    invoice, StallPay refuses to guess.
  // 2. Otherwise the SP- memo is the match key, as before.
  let invoice: Invoice | null = null;
  let matchedBy: "memo" | "muxed" = "memo";
  const byMuxed = incoming.toMuxedId
    ? nextInvoices.find((item) => item.muxedId && item.muxedId === incoming.toMuxedId) ?? null
    : null;
  if (byMuxed) {
    if (incoming.memo && incoming.memo.startsWith(MEMO_PREFIX) && incoming.memo !== byMuxed.memo) {
      return unmatched(
        `Muxed id ${incoming.toMuxedId} belongs to ${byMuxed.memo}, but the memo says ${incoming.memo}.`,
      );
    }
    invoice = byMuxed;
    matchedBy = "muxed";
  } else if (!incoming.memo) {
    return unmatched(
      incoming.toMuxedId ? `No memo, and muxed id ${incoming.toMuxedId} is not an invoice.` : "No memo on the payment.",
    );
  } else if (!incoming.memo.startsWith(MEMO_PREFIX)) {
    return unmatched(`Memo ${incoming.memo} is not a StallPay ${MEMO_PREFIX} memo.`);
  } else {
    invoice = nextInvoices.find((item) => item.memo === incoming.memo) ?? null;
    if (!invoice) {
      return unmatched(`No invoice has memo ${incoming.memo}.`);
    }
  }

  // Memo finds the invoice, but the asset must match too. A USDC payment never
  // counts toward an XLM invoice (or the other way round), and USDC must come
  // from Circle's testnet issuer, not any asset that happens to be called USDC.
  const expectedAsset = assetKey(invoice.asset ?? "XLM");
  if (incoming.asset !== expectedAsset) {
    return unmatched(
      `Memo ${incoming.memo} is a ${assetLabel(expectedAsset)} invoice, but this payment is ${assetLabel(incoming.asset)}.`,
    );
  }

  invoice.paymentIds.push(incoming.id);
  invoice.paidXlm = addXlm(invoice.paidXlm, incoming.amount);
  invoice.status = statusFromTotals(invoice.amountXlm, netPaid(invoice));

  const payment: IncomingPayment = {
    ...base,
    match: invoice.status === "unpaid" ? "unmatched" : invoice.status,
    invoiceId: invoice.id,
    matchedBy,
  };

  return { payment, invoice, invoices: nextInvoices };
}

// What the customer has paid, minus refunds the seller already sent back.
export function netPaid(invoice: Pick<Invoice, "paidXlm" | "refundedXlm">): string {
  if (!invoice.refundedXlm || compareXlm(invoice.refundedXlm, "0") === 0) return invoice.paidXlm;
  if (compareXlm(invoice.refundedXlm, invoice.paidXlm) >= 0) return "0";
  return subtractXlm(invoice.paidXlm, invoice.refundedXlm);
}

export function statusFromTotals(expectedXlm: string, paidXlm: string): InvoiceStatus {
  if (compareXlm(paidXlm, "0") === 0) return "unpaid";
  const cmp = compareXlm(paidXlm, expectedXlm);
  if (cmp === 0) return "paid";
  if (cmp < 0) return "underpaid";
  return "overpaid";
}

export function paymentMatchForInvoice(status: InvoiceStatus): PaymentMatch {
  if (status === "unpaid") return "unmatched";
  return status;
}

export function summarise(invoices: Invoice[], payments: IncomingPayment[]) {
  const counts = {
    invoices: invoices.length,
    unpaid: 0,
    paid: 0,
    underpaid: 0,
    overpaid: 0,
    unmatchedPayments: 0,
  };
  for (const invoice of invoices) counts[invoice.status] += 1;
  counts.unmatchedPayments = payments.filter((payment) => payment.match === "unmatched").length;
  return counts;
}

// ghsPerXlm is the fallback rate. Invoices created since USDC support carry
// their own ghsPerUnit, so a USDC invoice converts at the USDC demo rate.
export function invoiceBalances(invoice: Invoice, ghsPerXlm: number): InvoiceBalances {
  const rate = invoice.ghsPerUnit ?? ghsPerXlm;
  if (invoice.status === "underpaid") {
    const owedXlm = subtractXlm(invoice.amountXlm, netPaid(invoice));
    return {
      owedXlm,
      owedGhs: xlmToGhs(owedXlm, rate),
      excessXlm: "0",
      excessGhs: 0,
    };
  }
  if (invoice.status === "overpaid") {
    const excessXlm = subtractXlm(netPaid(invoice), invoice.amountXlm);
    return {
      owedXlm: "0",
      owedGhs: 0,
      excessXlm,
      excessGhs: xlmToGhs(excessXlm, rate),
    };
  }
  return { owedXlm: "0", owedGhs: 0, excessXlm: "0", excessGhs: 0 };
}

export function buildLedger<TInvoice extends { status: InvoiceStatus }, TPayment>(
  invoices: TInvoice[],
  unmatchedPayments: TPayment[],
): LedgerGroups<TInvoice, TPayment> {
  return {
    exceptions: {
      underpaid: invoices.filter((invoice) => invoice.status === "underpaid"),
      overpaid: invoices.filter((invoice) => invoice.status === "overpaid"),
      unmatched: unmatchedPayments,
    },
    waiting: invoices.filter((invoice) => invoice.status === "unpaid"),
    exact: invoices.filter((invoice) => invoice.status === "paid"),
  };
}

export function linkPaymentToInvoice(
  invoices: Invoice[],
  payments: IncomingPayment[],
  paymentId: string,
  invoiceId: string,
): { invoices: Invoice[]; payments: IncomingPayment[]; invoice: Invoice; payment: IncomingPayment } {
  const payment = payments.find((item) => item.id === paymentId);
  if (!payment) throw new Error("Payment not found");
  if (payment.match !== "unmatched" || payment.invoiceId) {
    throw new Error("Only unmatched payments can be linked to an invoice");
  }

  const nextInvoices = invoices.map((invoice) => ({ ...invoice, paymentIds: [...invoice.paymentIds] }));
  const invoice = nextInvoices.find((item) => item.id === invoiceId);
  if (!invoice) throw new Error("Invoice not found");
  const expectedAsset = assetKey(invoice.asset ?? "XLM");
  if (payment.asset !== expectedAsset) {
    throw new Error(
      `Cannot link a ${assetLabel(payment.asset)} payment to a ${assetLabel(expectedAsset)} invoice`,
    );
  }

  invoice.paymentIds.push(payment.id);
  invoice.paidXlm = addXlm(invoice.paidXlm, payment.amount);
  invoice.status = statusFromTotals(invoice.amountXlm, netPaid(invoice));
  invoice.settledAt = invoice.status === "paid" ? invoice.settledAt : null;

  const nextPayments = payments.map((item) =>
    item.id === payment.id
      ? {
          ...item,
          match: (invoice.status === "unpaid" ? "unmatched" : invoice.status) as IncomingPayment["match"],
          invoiceId: invoice.id,
          unmatchedReason: null,
          matchedBy: "manual" as const,
        }
      : item,
  );
  const linked = nextPayments.find((item) => item.id === payment.id)!;
  return { invoices: nextInvoices, payments: nextPayments, invoice, payment: linked };
}
