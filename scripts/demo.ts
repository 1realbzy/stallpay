import { SAMPLE_ORDER } from "../src/sample.ts";
import { approveProposal, runAgentOnce } from "../src/agent.ts";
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

await resetLocalLedger({
  policy: {
    enabled: true,
    requireApprovalForMessages: true,
    requireApprovalForMoney: true,
    maxAutoChases: 3,
    chaseDelayMs: 2_000,
  },
});
console.log("Local ledger reset. Agent chase delay is 2 seconds for this demo. Horizon cursor is at the latest existing payment.");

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

const overInvoice = await createInvoice("1 Tropi Twist mango please");
const over = await simulateBuyerPayment({ memo: overInvoice.memo, amount: "1.25" });
console.log(`Overpayment submitted: ${over.hash}`);
await waitUntil(
  () => invoiceStatus(overInvoice.id).then((status) => status === "overpaid"),
  "mango invoice to be marked overpaid",
);

const waitingInvoice = await createInvoice("1 Tropi Twist watermelon please");
const unmatched = await simulateBuyerPayment({ amount: "1", omitMemo: true });
console.log(`Unmatched payment submitted: ${unmatched.hash}`);
await waitUntil(async () => {
  await syncPayments();
  const store = await loadStore();
  return store.payments.some((payment) => payment.transactionHash === unmatched.hash && payment.match === "unmatched");
}, "unmatched payment to appear");

const store = await loadStore();
const paid = store.invoices.find((item) => item.id === paidInvoice.id)!;
const short = store.invoices.find((item) => item.id === shortInvoice.id)!;
const overpaid = store.invoices.find((item) => item.id === overInvoice.id)!;
const waiting = store.invoices.find((item) => item.id === waitingInvoice.id)!;
const orphan = store.payments.find((item) => item.transactionHash === unmatched.hash)!;

const enrichedShort = enrichInvoice(short);
const ledger = buildLedger(
  [enrichInvoice(paid), enrichedShort, enrichInvoice(overpaid), enrichInvoice(waiting)],
  [orphan],
);
if (enrichedShort.owedXlm !== "0.6" || enrichedShort.owedGhs !== 9) {
  throw new Error(`Expected 0.6 XLM / GHS 9 still owed, got ${enrichedShort.owedXlm} XLM / GHS ${enrichedShort.owedGhs}`);
}
if (ledger.exceptions.underpaid.length !== 1 || ledger.exceptions.overpaid.length !== 1 || ledger.exceptions.unmatched.length !== 1) {
  throw new Error("Exception ledger did not group the demo invoices as expected");
}

const firstRun = await runAgentOnce({ enrich: false });
const reminder = firstRun.proposals.find((proposal) => proposal.type === "draft_reminder" && proposal.invoiceId === short.id);
const refund = firstRun.proposals.find((proposal) => proposal.type === "propose_refund" && proposal.invoiceId === overpaid.id);
const suggestion = firstRun.proposals.find((proposal) => proposal.type === "suggest_match" && proposal.paymentId === orphan.id);
const receipt = firstRun.proposals.find((proposal) => proposal.type === "draft_receipt" && proposal.invoiceId === paid.id);

if (!reminder || reminder.status !== "pending" || !reminder.message?.includes("GHS 9")) {
  throw new Error("Expected a pending short-payment reminder for the ginger invoice");
}
if (!refund || refund.status !== "pending" || refund.refund?.amountXlm !== "0.25" || !refund.refund?.xdr) {
  throw new Error("Expected a pending unsigned refund of 0.25 XLM for the mango invoice");
}
if (refund.refund?.xdr && refund.requiresApproval !== true) {
  throw new Error("Refund proposals must require seller approval");
}
if (!suggestion || suggestion.status !== "pending" || suggestion.matches?.[0]?.invoiceId !== waiting.id) {
  throw new Error("Expected a suggested match of the unmatched 1 XLM payment to the watermelon invoice");
}
if (!receipt || receipt.status !== "pending") {
  throw new Error("Expected a pending thank-you / receipt for the paid invoice");
}

const approvedReminder = await approveProposal(reminder.id);
if (approvedReminder.status !== "approved" || !approvedReminder.nextChaseAt) {
  throw new Error("Approving the reminder should schedule a re-chase and must not send the message");
}

console.log("\nDemo results");
console.log(`  ${paid.memo}  ${paid.status}  expected ${paid.amountXlm}  received ${paid.paidXlm}  ${exact.explorerUrl}`);
console.log(`  ${short.memo}  ${short.status}  expected ${short.amountXlm}  received ${short.paidXlm}  still owed ${enrichedShort.owedXlm} XLM / GHS ${enrichedShort.owedGhs}  ${under.explorerUrl}`);
console.log(`  ${overpaid.memo}  ${overpaid.status}  expected ${overpaid.amountXlm}  received ${overpaid.paidXlm}  ${over.explorerUrl}`);
console.log(`  ${waiting.memo}  unpaid, unmatched 1 XLM payment  ${unmatched.explorerUrl}`);
console.log("\nAgent results");
console.log(`  reminder   ${approvedReminder.status}  memo ${short.memo}  re-chase at ${approvedReminder.nextChaseAt}`);
console.log(`  refund     ${refund.status}  unsigned 0.25 XLM XDR built, not submitted  memo ${overpaid.memo}`);
console.log(`  match      ${suggestion.status}  suggested ${suggestion.matches?.[0]?.memo}  ${suggestion.matches?.[0]?.reason}`);
console.log(`  receipt    ${receipt.status}  memo ${paid.memo}`);
console.log("\nEnd-to-end Testnet demo passed.");

async function invoiceStatus(id: string): Promise<string | undefined> {
  await syncPayments();
  const store = await loadStore();
  return store.invoices.find((item) => item.id === id)?.status;
}

async function waitUntil(check: () => Promise<boolean>, label: string, attempts = 12): Promise<void> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
