import { Keypair } from "@stellar/stellar-sdk";
import { config } from "../src/config.ts";
import { upsertEnv } from "../src/envfile.ts";
import { accountExists, fundWithFriendbot, loadBalanceXlm } from "../src/stellar.ts";

async function ensureAccount(label: string, existingSecret: string): Promise<Keypair> {
  const keypair = existingSecret ? Keypair.fromSecret(existingSecret) : Keypair.random();
  const publicKey = keypair.publicKey();
  console.log(`${label} public key: ${publicKey}`);
  if (!(await accountExists(publicKey))) {
    console.log(`Funding ${label} with Friendbot...`);
    await fundWithFriendbot(publicKey);
  } else {
    console.log(`${label} is already on Testnet.`);
  }
  const balance = await waitForBalance(publicKey);
  console.log(`${label} balance: ${balance} XLM`);
  return keypair;
}

async function waitForBalance(publicKey: string): Promise<string> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      return await loadBalanceXlm(publicKey);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Account not visible on Horizon yet");
}

const merchant = await ensureAccount("Merchant", config.merchantSecret);
const buyer = await ensureAccount("Buyer", config.buyerSecret);

await upsertEnv({
  MERCHANT_SECRET: merchant.secret(),
  BUYER_SECRET: buyer.secret(),
});

console.log("Secrets written to .env (gitignored). Do not commit or paste them.");
console.log("Setup complete.");
