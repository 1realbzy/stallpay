import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { SAMPLE_ORDER } from "../src/sample.ts";
import { approveProposal, runAgentOnce } from "../src/agent.ts";
import { config, requireSecrets } from "../src/config.ts";
import { createInvoice, simulateBuyerPayment, syncPayments } from "../src/invoices.ts";
import { loadProofs } from "../src/proofs.ts";
import {
  buildSignedPayment,
  explorerTxUrl,
  horizon,
  loadBalances,
  sendPayment,
  submitFeeBumpedPayment,
} from "../src/stellar.ts";
import { loadStore } from "../src/store.ts";

// Step 2 walk-through on Stellar Testnet:
//   A. muxed: buyer pays a USDC invoice's M address with NO memo -> matched by muxed id
//   B. fee-bump: a 0-XLM sponsored seller pays an invoice; the merchant pays the fee
//   C. refund: overpaid invoice -> agent's unsigned refund -> (test stands in for the
//      seller's wallet and signs it) -> sync marks the proposal completed
// Needs: npm run trustline, faucet USDC on the buyer, npm run sponsor-seller.
requireSecrets();
if (!process.argv.includes("--approve-test-transaction")) {
  throw new Error("This disposable Testnet demo signs a refund. Run with --approve-test-transaction to explicitly authorize the test workflow.");
}
const sellerSecret = process.env.SELLER_SECRET;
if (!sellerSecret) {
  console.error("Run `npm run sponsor-seller` first.");
  process.exit(1);
}
const seller = Keypair.fromSecret(sellerSecret);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function syncUntil(check: () => Promise<boolean>, label: string) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await wait(2500);
    await syncPayments();
    await runAgentOnce();
    if (await check()) return;
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function proofFor(hash: string) {
  return (await loadProofs()).filter((proof) => proof.txHash === hash);
}

// A. Muxed address, no memo
const a = await createInvoice("1 Tropi Twist mango please", "USDC");
console.log(`\nA. USDC invoice ${a.memo} (${a.amountXlm} USDC), muxed id ${a.muxedId}`);
console.log(`   M address: ${a.muxedAddress}`);
console.log(`   SEP-7 (muxed): ${a.sep7Muxed}`);
const payA = await simulateBuyerPayment({ memo: a.memo, omitMemo: true, toMuxed: true });
console.log(`   Buyer paid the M address with no memo: ${payA.explorerUrl}`);
await syncUntil(async () => (await loadStore()).invoices.find((i) => i.id === a.id)?.status === "paid", "muxed match");
const pA = (await loadStore()).payments.find((p) => p.transactionHash === payA.hash)!;
console.log(`   Result: ${pA.match}, matched by ${pA.matchedBy}, to_muxed_id ${pA.toMuxedId}`);
for (const proof of await proofFor(payA.hash)) console.log(`   Proof: ${JSON.stringify(proof)}`);

// B. Fee-bump: zero-XLM seller pays, merchant covers the fee
const before = await loadBalances(seller.publicKey());
console.log(`\nB. Seller ${seller.publicKey()} has ${before.xlm} XLM, ${before.usdc ?? "no"} USDC`);
if (Number(before.usdc ?? 0) < 2) {
  const top = await sendPayment({ sourceSecret: config.buyerSecret, destination: seller.publicKey(), amount: "2", memo: null, asset: "USDC" });
  console.log(`   Buyer sent the seller 2 USDC (buyer paid that fee): ${explorerTxUrl(top.hash)}`);
}
const b = await createInvoice("1 Tropi Twist ginger please", "USDC");
const inner = await buildSignedPayment({
  sourceSecret: sellerSecret,
  destination: b.muxedAddress!,
  amount: b.amountXlm,
  memo: b.memo,
  asset: "USDC",
});
const bump = await submitFeeBumpedPayment(inner.toXDR());
console.log(`   Invoice ${b.memo}: seller signed the payment, merchant fee-bumped it.`);
console.log(`   Fee-bump tx: ${explorerTxUrl(bump.hash)} (inner ${bump.innerHash}, fee charged ${bump.feeCharged} stroops)`);
await syncUntil(async () => (await loadStore()).invoices.find((i) => i.id === b.id)?.status === "paid", "fee-bumped payment");
const after = await loadBalances(seller.publicKey());
const pB = (await loadStore()).payments.find((p) => p.invoiceId === b.id)!;
console.log(`   Result: ${pB.match}, matched by ${pB.matchedBy}; seller XLM before ${before.xlm}, after ${after.xlm}`);
for (const proof of (await loadProofs()).filter((p) => p.invoiceId === b.id)) console.log(`   Proof: ${JSON.stringify(proof)}`);

// C. Refund closes the proposal
const c = await createInvoice(SAMPLE_ORDER, "USDC");
const over = await simulateBuyerPayment({ memo: c.memo, amount: "4" });
console.log(`\nC. Invoice ${c.memo} for ${c.amountXlm} USDC, buyer paid 4: ${over.explorerUrl}`);
await syncUntil(
  async () => (await loadStore()).proposals.some((p) => p.type === "propose_refund" && p.invoiceId === c.id),
  "refund proposal",
);
let proposal = (await loadStore()).proposals.find((p) => p.type === "propose_refund" && p.invoiceId === c.id)!;
console.log(`   Agent proposed an unsigned refund of ${proposal.refund?.amountXlm} ${proposal.refund?.asset}, status ${proposal.status}`);
// TEST ONLY: stand in for the seller signing in their own wallet. StallPay itself never signs refunds.
if (!proposal.approvalRevision) throw new Error("Exact refund revision unavailable.");
proposal = await approveProposal(proposal.id, { revision: proposal.approvalRevision });
if (!proposal.refund?.xdr) throw new Error("Refund approval did not release the verified envelope.");
// Ledger timestamps have second resolution; avoid same-second ambiguity.
await wait(1200);
const refundTx = TransactionBuilder.fromXDR(proposal.refund.xdr, Networks.TESTNET);
refundTx.sign(Keypair.fromSecret(config.merchantSecret));
const sent = await horizon().submitTransaction(refundTx);
console.log(`   Refund signed outside StallPay and sent: ${explorerTxUrl(sent.hash)}`);
await syncUntil(
  async () => (await loadStore()).proposals.find((p) => p.id === proposal.id)?.status === "completed",
  "refund proposal to complete",
);
const store = await loadStore();
proposal = store.proposals.find((p) => p.id === proposal.id)!;
const inv = store.invoices.find((i) => i.id === c.id)!;
console.log(`   Proposal ${proposal.status} at ${proposal.completedAt}, refund proof ${proposal.refundProofId}`);
console.log(`   Invoice now ${inv.status} (paid ${inv.paidXlm}, refunded ${inv.refundedXlm})`);
for (const proof of await proofFor(sent.hash)) console.log(`   Proof: ${JSON.stringify(proof)}`);
console.log("\nStep 2 demo passed.");
