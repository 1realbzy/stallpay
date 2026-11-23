import { randomUUID } from "node:crypto";
import { ghsToXlm } from "./catalogue.ts";
import { config } from "./config.ts";
import { parseWithLlm } from "./llm.ts";
import { applyPayment, summarise } from "./matcher.ts";
import { makeMemo } from "./memo.ts";
import { parseOrder } from "./parser.ts";
import { qrDataUrl } from "./qr.ts";
import { buildSep7PayUri } from "./sep7.ts";
import { getInvoice, latestInvoice, loadStore, updateStore } from "./store.ts";
import {
  accountExists,
  buyerKeypair,
  explorerAccountUrl,
  explorerTxUrl,
  fetchNewPayments,
  fundWithFriendbot,
  latestPaymentCursor,
  loadBalanceXlm,
  merchantKeypair,
  sendPayment,
} from "./stellar.ts";
import type { Invoice } from "./types.ts";

export async function parseAndPrice(text: string) {
  const parsed = await parseOrder(text, {
    llm: config.llmApiKey
      ? (order) =>
          parseWithLlm(order, {
            apiKey: config.llmApiKey,
            apiUrl: config.llmApiUrl,
            model: config.llmModel,
          })
      : undefined,
  });
  const amountXlm = parsed.ok ? ghsToXlm(parsed.amountGhs, config.ghsPerXlm) : "0";
  return { parsed, amountXlm, ghsPerXlm: config.ghsPerXlm };
}

export async function createInvoice(text: string): Promise<Invoice> {
  const { parsed, amountXlm } = await parseAndPrice(text);
  if (!parsed.ok) {
    throw new Error(parsed.error || "Could not parse that order");
  }

  const merchant = merchantKeypair().publicKey();
  let created: Invoice | undefined;
  await updateStore((store) => {
    const memo = makeMemo(store.invoices.map((item) => item.memo));
    created = {
      id: randomUUID(),
      memo,
      createdAt: new Date().toISOString(),
      sourceText: text.trim(),
      customerNote: parsed.note,
      items: parsed.items,
      amountGhs: parsed.amountGhs,
      amountXlm,
      asset: "XLM",
      status: "unpaid",
      paidXlm: "0",
      paymentIds: [],
      sep7: buildSep7PayUri({
        destination: merchant,
        amount: amountXlm,
        memo,
      }),
      parseMethod: parsed.method,
    };
    store.invoices.push(created);
  });
  if (!created) throw new Error("Invoice was not saved");
  return created;
}

export async function invoiceView(idOrMemo: string) {
  const store = await loadStore();
  const invoice = getInvoice(store, idOrMemo);
  if (!invoice) return null;
  const payments = store.payments.filter((payment) => payment.invoiceId === invoice.id);
  return {
    invoice,
    payments,
    qrDataUrl: await qrDataUrl(invoice.sep7),
    explorerPayments: payments.map((payment) => ({
      ...payment,
      explorerUrl: explorerTxUrl(payment.transactionHash),
    })),
  };
}

export async function syncPayments() {
  const merchant = merchantKeypair().publicKey();
  const applied = await updateStore(async (store) => {
    const { payments, cursor } = await fetchNewPayments(merchant, store.cursor);
    for (const incoming of payments) {
      if (store.payments.some((item) => item.id === incoming.id)) continue;
      const result = applyPayment(store.invoices, store.payments, incoming, merchant);
      store.invoices = result.invoices;
      store.payments.push(result.payment);
    }
    if (cursor) store.cursor = cursor;
  });
  return {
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
  try {
    balanceXlm = await loadBalanceXlm(merchant);
  } catch {
    balanceXlm = "unavailable";
  }
  return {
    merchantPublicKey: merchant,
    merchantExplorerUrl: explorerAccountUrl(merchant),
    balanceXlm,
    ghsPerXlm: config.ghsPerXlm,
    llmEnabled: Boolean(config.llmApiKey),
    network: "testnet",
    summary: summarise(store.invoices, store.payments),
    invoices: [...store.invoices].reverse(),
    unmatchedPayments: store.payments
      .filter((payment) => payment.match === "unmatched")
      .reverse()
      .map((payment) => ({ ...payment, explorerUrl: explorerTxUrl(payment.transactionHash) })),
    payments: [...store.payments].reverse().map((payment) => ({
      ...payment,
      explorerUrl: explorerTxUrl(payment.transactionHash),
    })),
  };
}

export async function simulateBuyerPayment(options: {
  memo?: string;
  amount?: string;
  omitMemo?: boolean;
}) {
  const store = await loadStore();
  const invoice = options.memo ? getInvoice(store, options.memo) : latestInvoice(store);
  if (!invoice && !options.memo) {
    throw new Error("No invoice to pay. Create one first.");
  }
  const memo = options.omitMemo ? null : options.memo || invoice!.memo;
  const amount = options.amount || invoice?.amountXlm;
  if (!amount) throw new Error("Missing payment amount");

  const buyer = buyerKeypair();
  if (!(await accountExists(buyer.publicKey()))) {
    await fundWithFriendbot(buyer.publicKey());
  }

  const { hash } = await sendPayment({
    sourceSecret: config.buyerSecret,
    destination: merchantKeypair().publicKey(),
    amount,
    memo,
  });

  return {
    hash,
    memo,
    amount,
    invoiceId: invoice && memo === invoice.memo ? invoice.id : null,
    explorerUrl: explorerTxUrl(hash),
  };
}

export async function resetLocalLedger(): Promise<void> {
  const merchant = merchantKeypair().publicKey();
  const cursor = await latestPaymentCursor(merchant);
  await updateStore((store) => {
    store.invoices = [];
    store.payments = [];
    store.cursor = cursor;
  });
}

