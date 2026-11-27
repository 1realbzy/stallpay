import { assetLabel } from "./assets.ts";
import type { Invoice, InvoiceItem } from "./types.ts";

export function paymentRequestMessage(input: {
  items: Pick<InvoiceItem, "quantity" | "name">[];
  amountGhs: number;
  amountXlm: string;
  asset?: string;
  memo: string;
  sep7: string;
  customerNote?: string;
}): string {
  const lines = [
    "Hi, here is your Tropi Twist order:",
    "",
    ...input.items.map((item) => `${item.quantity} × ${item.name}`),
    "",
    `Total: GHS ${formatGhs(input.amountGhs)} (${input.amountXlm} ${unit(input.asset)} on Stellar Testnet).`,
    `Memo: ${input.memo} (please include this exact memo when you pay).`,
    "",
    "Pay with this link:",
    input.sep7,
    "",
    "You can also scan the QR code I am sending in this chat.",
  ];
  if (input.customerNote) {
    lines.push("", `Delivery: ${input.customerNote}`);
  }
  lines.push("", "Thank you.");
  return lines.join("\n");
}

export function stillOwedMessage(input: {
  memo: string;
  amountGhs: number;
  amountXlm: string;
  asset?: string;
  paidXlm: string;
  owedGhs: number;
  owedXlm: string;
  sep7: string;
}): string {
  return [
    `Hi, I received ${input.paidXlm} ${unit(input.asset)} for memo ${input.memo}.`,
    `The order is ${input.amountXlm} ${unit(input.asset)} (GHS ${formatGhs(input.amountGhs)}).`,
    "",
    `You still owe GHS ${formatGhs(input.owedGhs)} (${input.owedXlm} ${unit(input.asset)}). Please send the balance with the same memo ${input.memo}.`,
    "",
    "Pay with this link:",
    input.sep7,
    "",
    "You can also scan the QR code I am sending in this chat.",
    "",
    "Thank you.",
  ].join("\n");
}

export function messagesForInvoice(
  invoice: Invoice,
  balances: { owedGhs: number; owedXlm: string },
): { whatsappReply: string; stillOwedReply: string | null } {
  const whatsappReply = paymentRequestMessage({
    items: invoice.items,
    amountGhs: invoice.amountGhs,
    amountXlm: invoice.amountXlm,
    asset: assetLabel(invoice.asset),
    memo: invoice.memo,
    sep7: invoice.sep7,
    customerNote: invoice.customerNote,
  });
  const stillOwedReply =
    invoice.status === "underpaid"
      ? stillOwedMessage({
          memo: invoice.memo,
          amountGhs: invoice.amountGhs,
          amountXlm: invoice.amountXlm,
          asset: assetLabel(invoice.asset),
          paidXlm: invoice.paidXlm,
          owedGhs: balances.owedGhs,
          owedXlm: balances.owedXlm,
          sep7: invoice.sep7,
        })
      : null;
  return { whatsappReply, stillOwedReply };
}

export function thankYouReceiptMessage(input: {
  items: Pick<InvoiceItem, "quantity" | "name">[];
  amountGhs: number;
  amountXlm: string;
  asset?: string;
  paidXlm: string;
  memo: string;
}): string {
  return [
    `Hi, I have received your payment of ${input.paidXlm} ${unit(input.asset)} for memo ${input.memo}.`,
    `That settles the Tropi Twist order of GHS ${formatGhs(input.amountGhs)} (${input.amountXlm} ${unit(input.asset)}).`,
    "",
    ...input.items.map((item) => `${item.quantity} × ${item.name}`),
    "",
    "Thank you. This is your receipt.",
  ].join("\n");
}

export function reminderMessage(input: {
  memo: string;
  amountGhs: number;
  amountXlm: string;
  asset?: string;
  paidXlm: string;
  owedGhs: number;
  owedXlm: string;
  sep7: string;
  chaseCount: number;
}): string {
  const greeting =
    input.chaseCount > 1
      ? `Hi, a quick reminder about memo ${input.memo}.`
      : `Hi, I received ${input.paidXlm} ${unit(input.asset)} for memo ${input.memo}.`;
  return [
    greeting,
    `The order is ${input.amountXlm} ${unit(input.asset)} (GHS ${formatGhs(input.amountGhs)}).`,
    "",
    `You still owe GHS ${formatGhs(input.owedGhs)} (${input.owedXlm} ${unit(input.asset)}). Please send the balance with the same memo ${input.memo}.`,
    "",
    "Pay with this link:",
    input.sep7,
    "",
    "You can also scan the QR code I am sending in this chat.",
    "",
    "Thank you.",
  ].join("\n");
}

function formatGhs(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function unit(asset: string | undefined): string {
  return asset || "XLM";
}
