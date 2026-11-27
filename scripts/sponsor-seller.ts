import { Keypair } from "@stellar/stellar-sdk";
import { config, requireSecrets } from "../src/config.ts";
import { upsertEnv } from "../src/envfile.ts";
import { recordTransactionProof, proofFromTransaction } from "../src/proofs.ts";
import { accountExists, createSponsoredSeller, explorerAccountUrl, explorerTxUrl, horizon, merchantKeypair } from "../src/stellar.ts";

// Creates a seller account that holds 0 XLM. The merchant sponsors the base
// reserves for the account and its USDC trustline, and pays the fee.
// The seller secret is written to .env as SELLER_SECRET (gitignored).
// Usage: npm run sponsor-seller            (reuses SELLER_SECRET if it exists)
//        npm run sponsor-seller -- --new   (always makes a fresh seller)
requireSecrets();
const fresh = process.argv.includes("--new");
const existing = process.env.SELLER_SECRET;
const seller = existing && !fresh ? Keypair.fromSecret(existing) : Keypair.random();
const merchant = merchantKeypair().publicKey();

if (await accountExists(seller.publicKey())) {
  console.log(`Seller ${seller.publicKey()} already exists. Use --new for another one.`);
} else {
  // Save the key first so it is not lost if the process stops after submit.
  await upsertEnv({ SELLER_SECRET: seller.secret() });
  const { hash, ledger } = await createSponsoredSeller(config.merchantSecret, seller);
  console.log(`Sponsored seller created: ${seller.publicKey()}`);
  console.log(`  ${explorerTxUrl(hash)}`);
  await recordTransactionProof(
    proofFromTransaction({
      kind: "sponsorship",
      txHash: hash,
      ledger,
      from: merchant,
      to: seller.publicKey(),
      status: "account_created",
      detail: "Merchant sponsored the reserves for a new seller account (0 XLM) and its USDC trustline, and paid the fee.",
      feeAccount: merchant,
    }),
  );
  console.log("  Proof logged in data/proofs.json. SELLER_SECRET written to .env (gitignored).");
}

const account = await horizon().loadAccount(seller.publicKey());
const raw = account as unknown as {
  num_sponsored?: number;
  sponsor?: string;
  balances: Array<{ asset_type: string; asset_code?: string; balance: string; sponsor?: string }>;
};
console.log(`Seller account: ${explorerAccountUrl(seller.publicKey())}`);
console.log(`  account sponsor: ${raw.sponsor ?? "none"}`);
console.log(`  reserves sponsored for it: ${raw.num_sponsored ?? 0}`);
for (const balance of raw.balances) {
  const label = balance.asset_type === "native" ? "XLM" : balance.asset_code;
  console.log(`  ${label}: ${balance.balance}${balance.sponsor ? ` (trustline sponsored by ${balance.sponsor})` : ""}`);
}
