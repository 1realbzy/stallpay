export type InvoiceStatus = "unpaid" | "paid" | "underpaid" | "overpaid";
export type PaymentMatch = "paid" | "underpaid" | "overpaid" | "unmatched";

export type InvoiceItem = {
  productId: string;
  name: string;
  quantity: number;
  unitPriceGhs: number;
  lineTotalGhs: number;
};

export type Invoice = {
  id: string;
  memo: string;
  createdAt: string;
  sourceText: string;
  customerNote: string;
  items: InvoiceItem[];
  amountGhs: number;
  amountXlm: string;
  asset: "XLM";
  status: InvoiceStatus;
  paidXlm: string;
  paymentIds: string[];
  sep7: string;
  parseMethod: "regex" | "llm";
};

export type IncomingPayment = {
  id: string;
  pagingToken: string;
  transactionHash: string;
  from: string;
  to: string;
  amount: string;
  asset: string;
  memo: string | null;
  createdAt: string;
  match: PaymentMatch;
  invoiceId: string | null;
};

export type StoreData = {
  invoices: Invoice[];
  payments: IncomingPayment[];
  cursor: string;
};
