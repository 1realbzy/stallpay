import { randomUUID } from "node:crypto";
import { loadStore } from "../src/store.ts";
import { Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { config, requireSecrets } from "../src/config.ts";
import { approveCashout, publicCashout, refreshCashout, startCashout, type AnchorChoice } from "../src/cashout.ts";
import { mockAnchorFetch, pollMockAnchor } from "../src/mockAnchor.ts";
import { loadProofs } from "../src/proofs.ts";
import { explorerTxUrl, horizon, loadBalances, merchantKeypair } from "../src/stellar.ts";

// Cash-out walk-through with the MOCK anchor (default) or SDF's test anchor:
//   npm run demo:cashout -- --approve-test-transaction       MOCK simulated payout
//   npm run demo:cashout -- --testanchor --approve-test-transaction (fill its web form when asked)
// The payment to the anchor is a real testnet USDC payment. This script signs it
// to stand in for the seller's wallet; StallPay itself never signs it.
requireSecrets();
const anchor: AnchorChoice = process.argv.includes("--testanchor") ? "testanchor" : "mock";
const amount = process.argv.includes("--amount") ? process.argv[process.argv.indexOf("--amount") + 1] : "2";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const merchant = merchantKeypair().publicKey();
console.log(`Merchant ${merchant}: ${(await loadBalances(merchant)).usdc} USDC`);
console.log(anchor === "mock" ? "Anchor: MOCK (StallPay test double). No real mobile money moves." : "Anchor: testanchor.stellar.org (SDF test anchor)");

let record = await startCashout({ anchor, amount, idempotencyKey: randomUUID() });
console.log(`1. SEP-10 done, withdraw started: ${record.anchorTxId} (${record.status})`);
console.log(`   Interactive URL: ${record.interactiveUrl.split("&token=")[0]}`);

if (anchor === "mock") {
  const res = await mockAnchorFetch()(`${config.publicUrl}/mock-anchor/sep24/webapp/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: record.anchorTxId, amount, momoNetwork: "MTN MoMo", momoNumber: "0240000000" }),
  });
  console.log(`2. MOCK web form filled (MTN MoMo, test number 0240000000): HTTP ${res.status}`);
} else {
  console.log("2. Open the interactive URL above and fill the test anchor's form. Waiting up to 5 minutes...");
}

for (let i = 0; i < 100 && record.status !== "pending_user_transfer_start"; i += 1) {
  await wait(3000);
  record = await refreshCashout(record.id);
}
if (record.status !== "pending_user_transfer_start" || !record.paymentPlan) throw new Error("No reviewable plan. Reconcile this withdrawal before retrying.");
const t = record.transaction as Record<string, string>;
console.log(`3. Anchor waits for funds: ${t.amount_in} USDC to ${t.withdraw_anchor_account} memo ${t.withdraw_memo} (${t.withdraw_memo_type}); fee ${t.amount_fee}; out ${t.amount_out} ${t.amount_out_asset}`);
console.log(`   StallPay prepared the unsigned payment (SEP-7 tx link ready).`);

// TEST ONLY: explicit approval of the exact reviewed transaction.
const op = (await loadStore()).financialOperations?.find((o) => o.id === record.operationId);
if (!op?.terms || !process.argv.includes("--approve-test-transaction")) throw new Error("Review the terms, then use the app approval workflow. Automatically signing requires --approve-test-transaction in this Testnet-only demo.");
record = await approveCashout(record.id, op.terms.revision);
// TEST ONLY: stand in for the seller's wallet.
await wait(1200); // Ledger timestamps have second resolution.
const tx = TransactionBuilder.fromXDR(record.paymentPlan!.xdr, Networks.TESTNET);
tx.sign(Keypair.fromSecret(config.merchantSecret));
const sent = await horizon().submitTransaction(tx);
console.log(`4. Seller signed and sent USDC to the anchor: ${explorerTxUrl(sent.hash)}`);

for (let i = 0; i < 100 && !["completed", "error", "refunded"].includes(record.status); i += 1) {
  await wait(3000);
  if (anchor === "mock") await pollMockAnchor();
  const before = record.status;
  record = await refreshCashout(record.id);
  if (record.status !== before) console.log(`   status -> ${record.status}`);
  if (record.status === "unknown_settlement" && record.transaction?.status === "completed") break;
}
const view = publicCashout(record, (await loadStore()).financialOperations);
console.log(`5. Final: ${view.status}. payout ref ${view.transaction?.external_transaction_id ?? "-"}`);
console.log(`   Ledger check: ${record.memoCheck?.ok ? "approved payment matches ledger" : "not verified"}`);
if (view.status !== "completed") console.log("Settlement is unverified. Do not send another payment; reconcile first.");
console.log("History:");
for (const h of record.history) console.log(`   ${h.at}  ${h.status}${h.stellarTxId ? "  " + h.stellarTxId : ""}`);
console.log("Proof rows:");
for (const p of (await loadProofs()).filter((proof) => proof.anchorTxId === record.anchorTxId)) {
  console.log(`   ${p.ledgerClosedAt}  ${p.status}  ${p.amount} ${p.assetLabel}  memo ${p.memo ?? "-"}  ${p.explorerUrl || "(no tx yet)"}`);
}
