import { config, requireSecrets } from "../src/config.ts";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";
import { ensureUsdcTrustline, explorerTxUrl, loadBalances } from "../src/stellar.ts";
import { Keypair } from "@stellar/stellar-sdk";

// Opens a USDC trustline (Circle testnet issuer) on the merchant and buyer
// accounts so they can receive and hold testnet USDC. Safe to run twice.
// Usage: npm run trustline            (both accounts)
//        npm run trustline -- merchant
//        npm run trustline -- buyer
requireSecrets();
const which = (process.argv[2] ?? "both").toLowerCase();
const targets: Array<[string, string]> = [];
if (which === "both" || which === "merchant") targets.push(["Merchant", config.merchantSecret]);
if (which === "both" || which === "buyer") targets.push(["Buyer", config.buyerSecret]);
if (targets.length === 0) {
  console.error('Use "merchant", "buyer" or "both".');
  process.exit(1);
}

console.log(`USDC issuer (Circle, Stellar Testnet): ${USDC_TESTNET_ISSUER}`);
for (const [label, secret] of targets) {
  const publicKey = Keypair.fromSecret(secret).publicKey();
  const result = await ensureUsdcTrustline(secret);
  if (result.alreadyExisted) {
    console.log(`${label} ${publicKey}: USDC trustline already open.`);
  } else {
    console.log(`${label} ${publicKey}: USDC trustline opened. ${explorerTxUrl(result.hash!)}`);
  }
  const balances = await loadBalances(publicKey);
  console.log(`  Balances: ${balances.xlm} XLM, ${balances.usdc ?? "0"} USDC`);
}

const buyer = Keypair.fromSecret(config.buyerSecret).publicKey();
console.log("");
console.log("To pay USDC invoices in the demo, the buyer needs testnet USDC.");
console.log("Get it by hand from https://faucet.circle.com (choose Stellar Testnet) and paste this buyer address:");
console.log(`  ${buyer}`);
console.log("Testnet USDC has no real value.");
