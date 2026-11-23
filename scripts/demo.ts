import { SAMPLE_ORDER } from "../src/sample.ts";
import { createInvoice, enrichInvoice, resetLocalLedger, simulateBuyerPayment, syncPayments } from "../src/invoices.ts";
import { buildLedger } from "../src/matcher.ts";
import { requireSecrets } from "../src/config.ts";
import { accountExists, fundWithFriendbot, loadBalanceXlm, merchantKeypair, buyerKeypair } from "../src/stellar.ts";
import { loadStore } from "../src/store.ts";

requireSecrets();

const merchant = merchantKeypair();
const buyer = buyerKeypair();

if (!(await accountExists(merchant.publicKey()))) {
  console.log("Funding merchant...");
  await fundWithFriendbot(merchant.publicKey());
}
if (!(await accountExists(buyer.publicKey()))) {
  console.log("Funding buyer...");
  await fundWithFriendbot(buyer.publicKey());
}

console.log(`Merchant: ${merchant.publicKey()} (${await loadBalanceXlm(merchant.publicKey())} XLM)`);
console.log(`Buyer:    ${buyer.publicKey()} (${await loadBalanceXlm(buyer.publicKey())} XLM)`);

await resetLocalLedger();
console.log("Local ledger reset. Horizon cursor is at the latest existing payment.");

const paidInvoice = await createInvoice(SAMPLE_ORDER);
console.log(`Invoice ${paidInvoice.memo}: ${paidInvoice.amountGhs} GHS / ${paidInvoice.amountXlm} XLM`);
if (paidInvoice.amountXlm !== "3") {
  throw new Error(`Expected 3 XLM for the sample order, got ${paidInvoice.amountXlm}`);
}

const exact = await simulateBuyerPayment({ memo: paidInvoice.memo, amount: paidInvoice.amountXlm });
console.log(`Exact payment submitted: ${exact.hash}`);
await waitUntil(() => invoiceStatus(paidInvoice.id).then((status) => status === "paid"), "invoice to be marked paid");

const shortInvoice = await createInvoice("Please send 1 Tropi Twist ginger. Thanks");
const under = await simulateBuyerPayment({ memo: shortInvoice.memo, amount: "0.4" });
console.log(`Underpayment submitted: ${under.hash}`);
await waitUntil(
  () => invoiceStatus(shortInvoice.id).then((status) => status === "underpaid"),
  "ginger invoice to be marked underpaid",
);

const unmatched = await simulateBuyerPayment({ amount: "0.1", omitMemo: true });
console.log(`Unmatched payment submitted: ${unmatched.hash}`);
await waitUntil(async () => {
  await syncPayments();
  const store = await loadStore();
  return store.payments.some((payment) => payment.transactionHash === unmatched.hash && payment.match === "unmatched");
}, "unmatched payment to appear");

const store = await loadStore();
const paid = store.invoices.find((invoice) => invoice.id === paidInvoice.id)!;
const short = store.invoices.find((invoice) => invoice.id === shortInvoice.id)!;
const orphan = store.payments.find((payment) => payment.transactionHash === unmatched.hash)!;

const enrichedShort = enrichInvoice(short);
const enrichedPaid = enrichInvoice(paid);
const ledger = buildLedger([enrichedPaid, enrichedShort], [orphan]);
if (enrichedShort.owedXlm !== "0.6" || enrichedShort.owedGhs !== 9) {
  throw new Error(`Expected 0.6 XLM / GHS 9 still owed, got ${enrichedShort.owedXlm} XLM / GHS ${enrichedShort.owedGhs}`);
}
if (!enrichedShort.stillOwedReply?.includes("GHS 9") || !enrichedShort.whatsappReply.includes(short.memo)) {
  throw new Error("Missing still-owed or WhatsApp paste-back message");
}
if (ledger.exceptions.underpaid.length !== 1 || ledger.exact.length !== 1 || ledger.exceptions.unmatched.length !== 1) {
  throw new Error("Exception ledger did not group the demo invoices as expected");
}

console.log("\nDemo results");
console.log(`  ${paid.memo}  ${paid.status}  expected ${paid.amountXlm}  received ${paid.paidXlm}  ${exact.explorerUrl}`);
console.log(`  ${short.memo}  ${short.status}  expected ${short.amountXlm}  received ${short.paidXlm}  still owed ${enrichedShort.owedXlm} XLM / GHS ${enrichedShort.owedGhs}  ${under.explorerUrl}`);
console.log(`  unmatched     ${orphan.match}   ${orphan.amount} XLM  ${unmatched.explorerUrl}`);
console.log("\nEnd-to-end Testnet demo passed.");

async function invoiceStatus(id: string): Promise<string | undefined> {
  await syncPayments();
  const store = await loadStore();
  return store.invoices.find((invoice) => invoice.id === id)?.status;
}

async function waitUntil(check: () => Promise<boolean>, label: string, attempts = 12): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
