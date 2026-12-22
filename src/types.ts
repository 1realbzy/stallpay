import type { InvoiceAsset } from "./assets.ts";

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
  // amountXlm and paidXlm hold amounts in the invoice's asset (XLM or USDC).
  // The names are kept from the XLM-only version so old data/store.json files still load.
  amountXlm: string;
  asset: InvoiceAsset;
  // GHS per one unit of the invoice asset at creation time (demo rate). Missing on old invoices.
  ghsPerUnit?: number;
  status: InvoiceStatus;
  paidXlm: string;
  paymentIds: string[];
  // Refunds the seller actually sent back (RF- memo payouts seen on chain), in the invoice asset.
  refundedXlm?: string;
  refundPaymentIds?: string[];
  // Muxed (M...) address for this invoice under the merchant G account (SEP-23 / CAP-27).
  muxedId?: string;
  muxedAddress?: string;
  // Same request as sep7, but paying the invoice's muxed address. Not every wallet supports M addresses.
  sep7Muxed?: string;
  sep7: string;
  parseMethod: "regex" | "llm";
  settledAt?: string | null;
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
  ledger?: number | null;
  toMuxed?: string | null;
  toMuxedId?: string | null;
  feeAccount?: string | null;
  matchedBy?: "memo" | "muxed" | "manual" | null;
  match: PaymentMatch;
  invoiceId: string | null;
  // Why a payment stayed unmatched (no memo, unknown memo, wrong asset, ...).
  unmatchedReason?: string | null;
};

export type ProofKind = "payment" | "payout" | "sponsorship" | "cashout";

// One proof row per Stellar payment operation StallPay has seen.
// Kept in data/proofs.json so it outlives Horizon/RPC retention and ledger resets.
export type ProofRecord = {
  id: string;
  kind: ProofKind;
  operationId: string;
  txHash: string;
  explorerUrl: string;
  ledger: number | null;
  memo: string | null;
  asset: string;
  assetLabel: string;
  amount: string;
  from: string;
  to: string;
  status: string;
  detail: string | null;
  invoiceId: string | null;
  invoiceMemo: string | null;
  proposalId?: string | null;
  anchorTxId?: string | null;
  muxedId?: string | null;
  // Account that paid the network fee. Differs from the sender when the tx was fee-bumped.
  feeAccount?: string | null;
  ledgerClosedAt: string;
  firstRecordedAt: string;
  updatedAt: string;
};

export type StoreData = {
  invoices: Invoice[];
  payments: IncomingPayment[];
  cursor: string;
  policy: AgentPolicy;
  proposals: AgentProposal[];
  decisions: AgentDecisionLog[];
  agentLastRunAt?: string;
  cashouts?: CashoutRecord[];
  financialOperations?: import("./financial.ts").FinancialOperation[];
  observedPayouts?: import("./matcher.ts").MatchInput[];
};

// StallPay's own record of a SEP-24 withdrawal (cash-out to mobile money).
export type CashoutRecord = {
  id: string;
  anchor: string;
  mock: boolean;
  anchorTxId: string;
  account: string;
  amountRequested: string;
  interactiveUrl: string;
  status: string;
  history: { status: string; at: string; stellarTxId?: string | null; note?: string | null }[];
  transaction: Record<string, unknown> | null;
  // Unsigned payment to the anchor (account + memo + amount from the anchor). The seller signs it.
  paymentPlan?: { xdr: string; sep7Tx: string; amount: string; destination: string; memo: string; memoType: string } | null;
  // Office-hour check: the stellar_transaction_id's payment carries the anchor memo.
  memoCheck?: { ok: boolean; problems: string[]; checkedAt: string } | null;
  settlementVerifiedAt?: string;
  operationId?: string;
  approvedQuote?: Record<string, unknown>;
  token: string;
  createdAt: string;
  updatedAt: string;
};

export type AgentPolicy = {
  enabled: boolean;
  requireApprovalForMessages: boolean;
  requireApprovalForMoney: true;
  maxAutoChases: number;
  chaseDelayMs: number;
};

export type AgentActionType =
  | "draft_reminder"
  | "propose_refund"
  | "suggest_match"
  | "draft_receipt"
  | "noop";

export type AgentProposalStatus = "pending" | "approved" | "rejected" | "cancelled" | "completed";

export type AgentProposalKind = "message" | "money" | "record";

export type RankedMatch = {
  invoiceId: string;
  memo: string;
  score: number;
  reason: string;
  amountXlm: string;
  status: InvoiceStatus;
};

export type RefundPlan = {
  amountXlm: string;
  asset?: InvoiceAsset;
  destination: string;
  memo: string;
  xdr: string | null;
  sep7Tx: string | null;
  sep7Pay: string | null;
  note: string;
};

export type AgentProposal = {
  id: string;
  createdAt: string;
  type: Exclude<AgentActionType, "noop">;
  kind: AgentProposalKind;
  status: AgentProposalStatus;
  invoiceId: string | null;
  paymentId: string | null;
  fingerprint: string;
  reason: string;
  decidedBy: "rules" | "llm";
  requiresApproval: boolean;
  message?: string;
  chaseCount?: number;
  nextChaseAt?: string | null;
  refund?: RefundPlan;
  operationId?: string;
  approvalRevision?: string;
  authorizationUnverified?: boolean;
  approvalExpiresAt?: string;
  matches?: RankedMatch[];
  chosenInvoiceId?: string | null;
  approvedAt?: string;
  // Set when sync sees the refund on chain (an RF- memo payout from the merchant).
  completedAt?: string;
  refundTxHash?: string;
  refundProofId?: string;
  rejectedAt?: string;
  rejectionReason?: string;
};

export type AgentDecisionLog = {
  id: string;
  at: string;
  observation: {
    kind: "underpaid" | "overpaid" | "unmatched" | "paid" | "scheduled_chase";
    summary: string;
    invoiceId?: string;
    paymentId?: string;
    memo?: string | null;
  };
  decision: {
    action: AgentActionType;
    reason: string;
    decidedBy: "rules" | "llm";
    requiresApproval?: boolean;
  };
  outcome: {
    proposalId?: string;
    status: string;
    detail: string;
  };
};
