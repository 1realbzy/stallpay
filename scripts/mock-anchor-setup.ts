import { Keypair } from "@stellar/stellar-sdk";
import { upsertEnv } from "../src/envfile.ts";
import { accountExists, ensureUsdcTrustline, explorerAccountUrl, fundWithFriendbot } from "../src/stellar.ts";

// Creates the testnet account for StallPay's MOCK anchor (Friendbot + USDC
// trustline) and saves ANCHOR_SECRET in .env. The account is real on testnet;
// the anchor behind it is a MOCK and pays out no real mobile money.
const existing = process.env.ANCHOR_SECRET;
const anchor = existing ? Keypair.fromSecret(existing) : Keypair.random();
if (!existing) await upsertEnv({ ANCHOR_SECRET: anchor.secret() });
if (!(await accountExists(anchor.publicKey()))) {
  console.log("Funding MOCK anchor account with Friendbot...");
  await fundWithFriendbot(anchor.publicKey());
  await new Promise((resolve) => setTimeout(resolve, 3000));
}
const trust = await ensureUsdcTrustline(anchor.secret());
console.log(`MOCK anchor account: ${anchor.publicKey()}`);
console.log(`  ${explorerAccountUrl(anchor.publicKey())}`);
console.log(trust.alreadyExisted ? "  USDC trustline already open." : `  USDC trustline opened: ${trust.hash}`);
console.log("ANCHOR_SECRET is in .env (gitignored).");
