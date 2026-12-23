import { randomUUID } from "node:crypto";
import { assetLabel, parseInvoiceAsset, sep7AssetParams, type InvoiceAsset } from "./assets.ts";
import { fillMissingLedgers, loadProofs, recordProofs } from "./proofs.ts";
import { applyPayout } from "./refunds.ts";
import { muxedAddress, newMuxedId } from "./muxed.ts";
import { ghsToXlm, publicCatalogue, roundCedis } from "./catalogue.ts";
import { config } from "./config.ts";
import { publicCashout, publicProof } from "./cashout.ts";
import { llmEnabled, parseWithLlm, type LlmConfig } from "./llm.ts";
import { applyPayment, buildLedger, invoiceBalances, summarise } from "./matcher.ts";
import { makeMemo } from "./memo.ts";
import { messagesForInvoice } from "./messages.ts";
import { parseOrder, priceItems, type ParsedItem } from "./parser.ts";
import { qrDataUrl } from "./qr.ts";
import { buildSep7PayUri } from "./sep7.ts";
import { agentView } from "./agent.ts";
import { defaultPolicy, normalizePolicy } from "./agentPolicy.ts";
import { getInvoice, latestInvoice, loadStore, updateStore } from "./store.ts";
import type { AgentPolicy } from "./types.ts";
import {
  accountExists,
  buyerKeypair,
  explorerAccountUrl,
  explorerTxUrl,
  fetchNewPayments,
  fundWithFriendbot,
  latestPaymentCursor,
  loadBalances,
  merchantKeypair,
  sendPayment,
  transactionLedger,
} from "./stellar.ts";
import type { Invoice, InvoiceItem } from "./types.ts";

export type ConfirmInvoiceInput = {
  sourceText: string;
  items: { productId?: string; name?: string; quantity?: number }[];
  note?: string;
  parseMethod?: "regex" | "llm";
  asset?: InvoiceAsset | string;
};

export function ghsRateFor(asset: InvoiceAsset): number {
  return asset === "USDC" ? config.ghsPerUsdc : config.ghsPerXlm;
}

function currentLlmConfig(): LlmConfig {
  return {
    apiKey: config.llmApiKey,
    apiUrl: config.llmApiUrl,
    model: config.llmModel,
    localOnly: config.llmLocalOnly,
    timeoutMs: config.llmTimeoutMs,
  };
}

export async function parseAndPrice(text: string) {
  const llm = currentLlmConfig();
  const parsed = await parseOrder(text, {
    llm: llmEnabled(llm) ? (order) => parseWithLlm(order, llm) : undefined,
  });
  const amountXlm = parsed.ok ? ghsToXlm(parsed.amountGhs, config.ghsPerXlm) : "0";
  const amountUsdc = parsed.ok ? ghsToXlm(parsed.amountGhs, config.ghsPerUsdc) : "0";
  return {
    parsed,
    amountXlm,
    amountUsdc,
    ghsPerXlm: config.ghsPerXlm,
    ghsPerUsdc: config.ghsPerUsdc,
    catalogue: publicCatalogue(),
  };
}

export async function createInvoice(text: string, asset: InvoiceAsset = "XLM"): Promise<Invoice> {
  const { parsed } = await parseAndPrice(text);
  if (!parsed.ok) {
    throw new Error(parsed.error || "Could not parse that order");
  }
  return confirmInvoice({
    sourceText: text,
    items: parsed.items,
    note: parsed.note,
    parseMethod: parsed.method,
    asset,
  });
}

export async function confirmInvoice(input: ConfirmInvoiceInput): Promise<Invoice> {
  const priced = priceItems(input.items);
  if (priced.length === 0) {
    throw new Error("Confirm at least one catalogue item with a quantity greater than zero.");
  }

  const amountGhs = roundCedis(priced.reduce((sum, item) => sum + item.lineTotalGhs, 0));
  const asset = parseInvoiceAsset(input.asset);
  const ghsPerUnit = ghsRateFor(asset);
  // Amount in the invoice asset (field name kept from the XLM-only version).
  const amountXlm = ghsToXlm(amountGhs, ghsPerUnit);
  const items = toInvoiceItems(priced);
  const merchant = merchantKeypair().publicKey();
  let created: Invoice | undefined;
  await updateStore((store) => {
    const memo = makeMemo(store.invoices.map((item) => item.memo));
    const muxedId = newMuxedId(store.invoices.map((item) => item.muxedId ?? ""));
    const muxed = muxedAddress(merchant, muxedId);
    const sep7G = buildSep7PayUri({ destination: merchant, amount: amountXlm, memo, ...sep7AssetParams(asset) });
    const sep7M = buildSep7PayUri({ destination: muxed, amount: amountXlm, memo, ...sep7AssetParams(asset) });
    created = {
      id: randomUUID(),
      memo,
      createdAt: new Date().toISOString(),
      sourceText: input.sourceText.trim(),
      customerNote: (input.note ?? "").trim(),
      items,
      amountGhs,
      amountXlm,
      asset,
      ghsPerUnit,
      status: "unpaid",
      paidXlm: "0",
      paymentIds: [],
      muxedId,
      muxedAddress: muxed,
      sep7Muxed: sep7M,
      sep7: config.sep7UseMuxed ? sep7M : sep7G,
      parseMethod: input.parseMethod === "llm" ? "llm" : "regex",
    };
    store.invoices.push(created);
  });
  if (!created) throw new Error("Invoice was not saved");
  return created;
}

export function enrichInvoice(invoice: Invoice) {
  const balances = invoiceBalances(invoice, config.ghsPerXlm);
  return {
    ...invoice,
    ...balances,
    ...messagesForInvoice(invoice, balances),
  };
}

export async function invoiceView(idOrMemo: string) {
  const store = await loadStore();
  const invoice = getInvoice(store, idOrMemo);
  if (!invoice) return null;
  const payments = store.payments.filter((payment) => payment.invoiceId === invoice.id);
  const agent = await agentView();
  const proposals = agent.proposals.filter(
    (proposal) => proposal.invoiceId === invoice.id || payments.some((payment) => payment.id === proposal.paymentId),
  );
  return {
    invoice: enrichInvoice(invoice),
    payments,
    proposals,
    qrDataUrl: await qrDataUrl(invoice.sep7),
    explorerPayments: payments.map((payment) => ({
      ...payment,
      explorerUrl: explorerTxUrl(payment.transactionHash),
    })),
  };
}

function toInvoiceItems(items: ParsedItem[]): InvoiceItem[] {
  return items.map((item) => ({
    productId: item.productId,
    name: item.name,
    quantity: item.quantity,
    unitPriceGhs: item.unitPriceGhs,
    lineTotalGhs: item.lineTotalGhs,
  }));
}

export async function syncPayments() {
  const merchant = merchantKeypair().publicKey();
  let payouts: Awaited<ReturnType<typeof fetchNewPayments>>["outgoing"] = [];
  // Payouts already in the proof log (e.g. synced before refund tracking existed)
  // are replayed too; applyPayout is idempotent per payout id.
  const loggedPayouts = (await loadProofs())
    .filter((proof) => proof.kind === "payout")
    .map((proof) => ({
      id: proof.operationId,
      pagingToken: "",
      transactionHash: proof.txHash,
      from: proof.from,
      to: proof.to,
      amount: proof.amount,
      asset: proof.asset,
      memo: proof.memo,
      createdAt: proof.ledgerClosedAt,
      ledger: proof.ledger,
      feeAccount: proof.feeAccount ?? null,
      toMuxedId: proof.muxedId ?? null,
    }));
  const applied = await updateStore(async (store) => {
    const { payments, outgoing, cursor } = await fetchNewPayments(merchant, store.cursor);
    const observed = store.observedPayouts ??= [];
    for (const payout of outgoing) if (!observed.some((o) => o.id === payout.id)) observed.push(payout);
    payouts = observed;
    for (const incoming of payments) {
      if (store.payments.some((item) => item.id === incoming.id)) continue;
      const result = applyPayment(store.invoices, store.payments, incoming, merchant);
      store.invoices = result.invoices;
      store.payments.push(result.payment);
    }
    for (const payout of [...loggedPayouts, ...payouts]) {
      applyPayout(store.invoices, store.proposals, payout, merchant, new Date(), store.financialOperations ?? []);
    }
    if (cursor) store.cursor = cursor;
  });
  const proofs = await recordProofs({
    payments: applied.payments,
    payouts: [...loggedPayouts, ...payouts],
    invoices: applied.invoices,
    proposals: applied.proposals,
  });
  await fillMissingLedgers(transactionLedger);
  return {
    proofs,
    cursor: applied.cursor,
    summary: summarise(applied.invoices, applied.payments),
    invoices: applied.invoices,
    payments: applied.payments,
  };
}

export async function dashboard() {
  const store = await loadStore();
  const merchant = merchantKeypair().publicKey();
  let balanceXlm = "unknown";
  let balanceUsdc: string | null = null;
  let hasUsdcTrustline = false;
  try {
    const balances = await loadBalances(merchant);
    balanceXlm = balances.xlm;
    balanceUsdc = balances.usdc;
    hasUsdcTrustline = balances.hasUsdcTrustline;
  } catch {
    balanceXlm = "unavailable";
  }
  const invoices = [...store.invoices].reverse().map(enrichInvoice);
  const unmatchedPayments = store.payments
    .filter((payment) => payment.match === "unmatched")
    .reverse()
    .map((payment) => ({ ...payment, explorerUrl: explorerTxUrl(payment.transactionHash) }));
  const agent = await agentView();
  const withTodos = invoices.map((invoice) => ({
    ...invoice,
    agentTodos: agent.pending.filter((proposal) => proposal.invoiceId === invoice.id),
  }));
  const unmatchedWithTodos = unmatchedPayments.map((payment) => ({
    ...payment,
    agentTodos: agent.pending.filter((proposal) => proposal.paymentId === payment.id),
  }));
  return {
    merchantPublicKey: merchant,
    merchantExplorerUrl: explorerAccountUrl(merchant),
    balanceXlm,
    balanceUsdc,
    hasUsdcTrustline,
    ghsPerXlm: config.ghsPerXlm,
    ghsPerUsdc: config.ghsPerUsdc,
    llmEnabled: llmEnabled(currentLlmConfig()),
    llmLocalOnly: Boolean(config.llmLocalOnly),
    network: "testnet",
    catalogue: publicCatalogue(),
    summary: summarise(store.invoices, store.payments),
    ledger: buildLedger(withTodos, unmatchedWithTodos),
    invoices: withTodos,
    unmatchedPayments: unmatchedWithTodos,
    payments: [...store.payments].reverse().map((payment) => ({
      ...payment,
      explorerUrl: explorerTxUrl(payment.transactionHash),
    })),
    proofs: (await loadProofs()).reverse().map((p) => publicProof(p, store)),
    cashouts: [...(store.cashouts ?? [])].reverse().map((r) => publicCashout(r, store.financialOperations)),
    agent,
  };
}

export async function simulateBuyerPayment(options: {
  memo?: string;
  amount?: string;
  omitMemo?: boolean;
  asset?: InvoiceAsset | string;
  // Pay the invoice's muxed M address instead of the plain G address.
  toMuxed?: boolean;
}) {
  const store = await loadStore();
  const invoice = options.memo ? getInvoice(store, options.memo) : latestInvoice(store);
  if (!invoice && !options.memo) {
    throw new Error("No invoice to pay. Create one first.");
  }
  const memo = options.omitMemo ? null : options.memo || invoice!.memo;
  const amount = options.amount || invoice?.amountXlm;
  if (!amount) throw new Error("Missing payment amount");
  // Pay in the invoice's asset unless the caller forces one (e.g. to demo a wrong-asset payment).
  const asset = options.asset ? parseInvoiceAsset(options.asset) : invoice?.asset ?? "XLM";

  const buyer = buyerKeypair();
  if (!(await accountExists(buyer.publicKey()))) {
    await fundWithFriendbot(buyer.publicKey());
  }

  let hash: string;
  try {
    ({ hash } = await sendPayment({
      sourceSecret: buyer.secret(),
      destination: options.toMuxed && invoice?.muxedAddress ? invoice.muxedAddress : merchantKeypair().publicKey(),
      amount,
      memo,
      asset,
    }));
  } catch (error) {
    if (asset === "USDC") {
      const codes = resultCodes(error);
      throw new Error(
        `USDC payment failed${codes ? ` (${codes})` : ""}. Both accounts need a USDC trustline (npm run trustline) and the buyer needs testnet USDC from https://faucet.circle.com (Stellar Testnet).`,
      );
    }
    throw error;
  }

  return {
    hash,
    memo,
    amount,
    asset: assetLabel(asset),
    invoiceId: invoice && memo === invoice.memo ? invoice.id : null,
    explorerUrl: explorerTxUrl(hash),
  };
}

// Re-write proof rows from the current store, e.g. after the seller links an
// unmatched payment to an invoice. Existing proofs are kept.
export async function refreshProofs() {
  const store = await loadStore();
  return recordProofs({ payments: store.payments, invoices: store.invoices });
}

export async function resetLocalLedger(options: { policy?: Partial<AgentPolicy> } = {}): Promise<void> {
  const merchant = merchantKeypair().publicKey();
  const cursor = await latestPaymentCursor(merchant);
  await updateStore((store) => {
    store.invoices = [];
    store.payments = [];
    store.proposals = [];
    store.decisions = [];
    store.agentLastRunAt = undefined;
    store.policy = normalizePolicy(options.policy ?? defaultPolicy());
    store.cursor = cursor;
  });
}


function resultCodes(error: unknown): string {
  const extras = (error as { response?: { data?: { extras?: { result_codes?: unknown } } } })?.response?.data?.extras;
  return extras?.result_codes ? JSON.stringify(extras.result_codes) : "";
}
