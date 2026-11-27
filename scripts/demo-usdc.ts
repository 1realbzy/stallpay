import { SAMPLE_ORDER } from "../src/sample.ts";
import { createInvoice, simulateBuyerPayment, syncPayments } from "../src/invoices.ts";
import { requireSecrets } from "../src/config.ts";
import { buyerKeypair, loadBalances, merchantKeypair } from "../src/stellar.ts";
import { loadProofs } from "../src/proofs.ts";
import { loadStore } from "../src/store.ts";

// USDC walk-through on Stellar Testnet:
//   1. a USDC invoice paid in USDC with the right memo  -> paid
//   2. an XLM payment sent with a USDC invoice's memo   -> stays unmatched (wrong asset)
// Needs: npm run trustline, and testnet USDC on the buyer from https://faucet.circle.com
requireSecrets();
const merchant = merchantKeypair().publicKey();
const buyer = buyerKeypair().publicKey();
const [mb, bb] = await Promise.all([loadBalances(merchant), loadBalances(buyer)]);
console.log(`Merchant: ${merchant} (${mb.xlm} XLM, ${mb.usdc ?? "no trustline"} USDC)`);
console.log(`Buyer:    ${buyer} (${bb.xlm} XLM, ${bb.usdc ?? "no trustline"} USDC)`);
if (!mb.hasUsdcTrustline || !bb.hasUsdcTrustline) {
  console.error("Run `npm run trustline` first.");
  process.exit(1);
}
if (Number(bb.usdc ?? 0) < 5) {
  console.error(`Buyer has ${bb.usdc ?? 0} USDC. Fund it from https://faucet.circle.com (Stellar Testnet) with ${buyer}.`);
  process.exit(1);
}

const invoice = await createInvoice(SAMPLE_ORDER, "USDC");
console.log(`USDC invoice ${invoice.memo}: GHS ${invoice.amountGhs} = ${invoice.amountXlm} USDC at the demo rate`);
console.log(`SEP-7: ${invoice.sep7}`);
const paid = await simulateBuyerPayment({ memo: invoice.memo });
console.log(`USDC payment submitted: ${paid.explorerUrl}`);

const wrong = await createInvoice("1 Tropi Twist mango please", "USDC");
const wrongPay = await simulateBuyerPayment({ memo: wrong.memo, amount: wrong.amountXlm, asset: "XLM" });
console.log(`XLM sent to USDC invoice ${wrong.memo}: ${wrongPay.explorerUrl}`);

for (let attempt = 0; attempt < 10; attempt += 1) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await syncPayments();
  const store = await loadStore();
  const a = store.invoices.find((item) => item.id === invoice.id);
  const b = store.payments.find((item) => item.transactionHash === wrongPay.hash);
  if (a?.status === "paid" && b) {
    console.log(`Invoice ${a.memo}: ${a.status} (${a.paidXlm} USDC)`);
    console.log(`Wrong-asset payment: ${b.match} (${b.unmatchedReason})`);
    const proofs = await loadProofs();
    for (const proof of proofs.filter((item) => item.txHash === paid.hash || item.txHash === wrongPay.hash)) {
      console.log(`Proof: ${proof.status} ${proof.amount} ${proof.assetLabel} memo ${proof.memo} ledger ${proof.ledger} ${proof.explorerUrl}`);
    }
    process.exit(0);
  }
}
console.error("Timed out waiting for Horizon to show both payments. Try `npm run sync`.");
process.exit(1);
