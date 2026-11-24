import { addXlm, compareXlm, subtractXlm, xlmToGhs } from "./catalogue.ts";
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

export function invoiceBalances(invoice: Invoice, ghsPerXlm: number): InvoiceBalances {
  if (invoice.status === "underpaid") {
    const owedXlm = subtractXlm(invoice.amountXlm, invoice.paidXlm);
    return {
      owedXlm,
      owedGhs: xlmToGhs(owedXlm, ghsPerXlm),
      excessXlm: "0",
      excessGhs: 0,
    };
  }
  if (invoice.status === "overpaid") {
    const excessXlm = subtractXlm(invoice.paidXlm, invoice.amountXlm);
    return {
      owedXlm: "0",
      owedGhs: 0,
      excessXlm,
      excessGhs: xlmToGhs(excessXlm, ghsPerXlm),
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
  if (payment.asset !== "XLM") {
    throw new Error("This MVP can only link native XLM payments");
  }

  const nextInvoices = invoices.map((invoice) => ({ ...invoice, paymentIds: [...invoice.paymentIds] }));
  const invoice = nextInvoices.find((item) => item.id === invoiceId);
  if (!invoice) throw new Error("Invoice not found");

  invoice.paymentIds.push(payment.id);
  invoice.paidXlm = addXlm(invoice.paidXlm, payment.amount);
  invoice.status = statusFromTotals(invoice.amountXlm, invoice.paidXlm);
  invoice.settledAt = invoice.status === "paid" ? invoice.settledAt : null;

  const nextPayments = payments.map((item) =>
    item.id === payment.id
      ? {
          ...item,
          match: (invoice.status === "unpaid" ? "unmatched" : invoice.status) as IncomingPayment["match"],
          invoiceId: invoice.id,
        }
      : item,
  );
  const linked = nextPayments.find((item) => item.id === payment.id)!;
  return { invoices: nextInvoices, payments: nextPayments, invoice, payment: linked };
}
