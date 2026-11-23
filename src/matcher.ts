import { addXlm, compareXlm } from "./catalogue.ts";
import type { IncomingPayment, Invoice, InvoiceStatus, PaymentMatch } from "./types.ts";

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
  };

  if (incoming.to !== merchantPublicKey || incoming.asset !== "XLM") {
    return { payment: base, invoice: null, invoices: nextInvoices };
  }

  const invoice = incoming.memo
    ? nextInvoices.find((item) => item.memo === incoming.memo) ?? null
    : null;

  if (!invoice) {
    return { payment: base, invoice: null, invoices: nextInvoices };
  }

  invoice.paymentIds.push(incoming.id);
  invoice.paidXlm = addXlm(invoice.paidXlm, incoming.amount);
  invoice.status = statusFromTotals(invoice.amountXlm, invoice.paidXlm);

  const payment: IncomingPayment = {
    ...base,
    match: invoice.status === "unpaid" ? "unmatched" : invoice.status,
    invoiceId: invoice.id,
  };

  return { payment, invoice, invoices: nextInvoices };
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
