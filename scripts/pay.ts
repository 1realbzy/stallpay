import { simulateBuyerPayment, syncPayments } from "../src/invoices.ts";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

const has = (name: string) => process.argv.includes(`--${name}`);

const result = await simulateBuyerPayment({
  memo: arg("memo"),
  amount: arg("amount"),
  omitMemo: has("omit-memo"),
  asset: arg("asset"),
});

console.log(`Submitted Testnet payment ${result.hash}`);
console.log(`Amount: ${result.amount} ${result.asset}`);
console.log(`Memo: ${result.memo ?? "(none)"}`);
console.log(result.explorerUrl);

const waitMs = Number(arg("wait") ?? 2500);
await new Promise((resolve) => setTimeout(resolve, waitMs));
const synced = await syncPayments();
console.log("Reconciliation:", synced.summary);
