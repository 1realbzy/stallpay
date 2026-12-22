import { Account, Keypair, Memo, Networks, Operation, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { buildSep7TxUri } from "./sep7.ts";
import { compareXlm } from "./catalogue.ts";
import { assetKey, stellarAsset } from "./assets.ts";

// Minimal SEP-24 client (interactive withdraw), with SEP-10 auth.
// SEP-24: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0024.md
// SEP-10: https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md
// `fetchImpl` lets StallPay talk to its in-process MOCK anchor with the same code
// it uses for a real anchor such as testanchor.stellar.org.

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export type Sep24Status =
  | "incomplete"
  | "pending_user_transfer_start"
  | "pending_user_transfer_complete"
  | "pending_external"
  | "pending_anchor"
  | "pending_stellar"
  | "pending_trust"
  | "pending_user"
  | "completed"
  | "refunded"
  | "expired"
  | "no_market"
  | "too_small"
  | "too_large"
  | "error";

export type Sep24Transaction = {
  id: string;
  kind: "withdrawal" | "deposit";
  status: Sep24Status;
  status_eta?: number | null;
  more_info_url?: string;
  amount_in?: string | null;
  amount_in_asset?: string | null;
  amount_out?: string | null;
  amount_out_asset?: string | null;
  amount_fee?: string | null;
  started_at?: string;
  completed_at?: string | null;
  updated_at?: string | null;
  stellar_transaction_id?: string | null;
  external_transaction_id?: string | null;
  message?: string | null;
  withdraw_anchor_account?: string | null;
  withdraw_memo?: string | null;
  withdraw_memo_type?: "text" | "id" | "hash" | null;
  from?: string | null;
  to?: string | null;
  // Present only on StallPay's MOCK anchor.
  mock?: boolean;
};

export type AnchorEndpoints = {
  name: string;
  mock: boolean;
  webAuthEndpoint: string;
  transferServerSep24: string;
  signingKey: string;
  homeDomain: string;
};

const KNOWN_STATUSES: readonly Sep24Status[] = ["incomplete", "pending_user_transfer_start", "pending_user_transfer_complete", "pending_external",
  "pending_anchor", "pending_stellar", "pending_trust", "pending_user", "completed", "refunded", "expired", "no_market", "too_small", "too_large", "error"];
export const TERMINAL_STATUSES: Sep24Status[] = ["completed", "refunded", "expired", "error", "no_market", "too_small", "too_large"];

// Reads WEB_AUTH_ENDPOINT, TRANSFER_SERVER_SEP0024 and SIGNING_KEY from stellar.toml.
export async function discoverAnchor(homeDomain: string, request: typeof fetch = fetch): Promise<AnchorEndpoints> {
  const response = await request(`https://${homeDomain}/.well-known/stellar.toml`, { redirect: "error", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`stellar.toml for ${homeDomain}: ${response.status}`);
  const toml = await response.text();
  const read = (key: string) => toml.match(new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, "m"))?.[1];
  if (read("NETWORK_PASSPHRASE") !== Networks.TESTNET) throw new Error("Anchor does not advertise Stellar Testnet.");
  const webAuthEndpoint = read("WEB_AUTH_ENDPOINT");
  const transferServerSep24 = read("TRANSFER_SERVER_SEP0024");
  const signingKey = read("SIGNING_KEY");
  if (!webAuthEndpoint || !transferServerSep24 || !signingKey) {
    throw new Error(`${homeDomain} stellar.toml is missing SEP-10 or SEP-24 entries`);
  }
  for (const endpoint of [webAuthEndpoint, transferServerSep24]) {
    const url = new URL(endpoint);
    if (url.origin !== `https://${homeDomain}` || url.username || url.password || url.hash || url.search) {
      throw new Error("Anchor advertises an unexpected endpoint.");
    }
  }
  return { name: homeDomain, mock: false, webAuthEndpoint, transferServerSep24, signingKey, homeDomain };
}

// SEP-10: fetch a challenge, check the anchor signed it, sign it, get a JWT.
export async function sep10Token(
  anchor: AnchorEndpoints,
  account: Keypair,
  networkPassphrase: string = Networks.TESTNET,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<string> {
  if (networkPassphrase !== Networks.TESTNET) throw new Error("SEP-10 requires Stellar Testnet.");
  const challengeResponse = await fetchImpl(`${anchor.webAuthEndpoint}?account=${account.publicKey()}`);
  const challenge = (await challengeResponse.json()) as { transaction?: string; error?: string };
  if (!challengeResponse.ok || !challenge.transaction) throw new Error(`SEP-10 challenge failed: ${challengeResponse.status}`);
  const webAuthDomain = new URL(anchor.webAuthEndpoint).host;
  // Throws unless the anchor's SIGNING_KEY signed it and it is a valid SEP-10 challenge.
  WebAuth.readChallengeTx(challenge.transaction, anchor.signingKey, networkPassphrase, anchor.homeDomain, webAuthDomain);
  const tx = TransactionBuilder.fromXDR(challenge.transaction, networkPassphrase);
  tx.sign(account);
  const tokenResponse = await fetchImpl(anchor.webAuthEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ transaction: tx.toXDR() }),
  });
  const token = (await tokenResponse.json()) as { token?: string; error?: string };
  if (!tokenResponse.ok || !token.token) throw new Error(`SEP-10 token failed: ${tokenResponse.status}`);
  return token.token;
}

export async function sep24Info(anchor: AnchorEndpoints, fetchImpl: FetchLike = fetch as unknown as FetchLike) {
  const response = await fetchImpl(`${anchor.transferServerSep24}/info`);
  return (await response.json()) as { withdraw?: Record<string, { enabled: boolean; min_amount?: number; max_amount?: number; fee_fixed?: number }> };
}

export async function startInteractiveWithdraw(
  anchor: AnchorEndpoints,
  token: string,
  body: { asset_code: string; asset_issuer?: string; account: string; amount?: string; lang?: string },
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<{ type: string; url: string; id: string }> {
  const response = await fetchImpl(`${anchor.transferServerSep24}/transactions/withdraw/interactive`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const json = (await response.json()) as { type?: string; url?: string; id?: string; error?: string };
  if (!response.ok || json.type !== "interactive_customer_info_needed" || !json.url || !json.id) {
    throw new Error(`SEP-24 withdraw failed: ${response.status}`);
  }
  const interactive = new URL(json.url);
  const expected = new URL(anchor.transferServerSep24);
  const safeProtocol = anchor.mock ? ["localhost", "127.0.0.1", "[::1]"].includes(interactive.hostname) && interactive.protocol === "http:" : interactive.protocol === "https:";
  if (!safeProtocol || interactive.origin !== expected.origin || interactive.username || interactive.password) {
    throw new Error("Anchor returned an unexpected interactive URL.");
  }
  return { type: json.type, url: json.url, id: json.id };
}

export async function getSep24Transaction(
  anchor: AnchorEndpoints,
  token: string,
  id: string,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<Sep24Transaction> {
  const response = await fetchImpl(`${anchor.transferServerSep24}/transaction?id=${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const json = (await response.json()) as { transaction?: Sep24Transaction; error?: string };
  if (!response.ok || json.transaction?.id !== id || json.transaction.kind !== "withdrawal" || !KNOWN_STATUSES.includes(json.transaction.status)) {
    throw new Error(`SEP-24 withdrawal response invalid (HTTP ${response.status}).`);
  }
  return json.transaction;
}

export function memoFor(type: string | null | undefined, value: string): Memo {
  if (type === "id") return Memo.id(value);
  if (type === "hash") return Memo.hash(Buffer.from(value, "base64").toString("hex"));
  return Memo.text(value);
}

// Builds the unsigned payment the user must sign to hand funds to the anchor,
// using exactly the account, memo and amount the anchor asked for.
// StallPay never signs this itself.
export function buildWithdrawPayment(options: {
  transaction: Sep24Transaction;
  sourcePublicKey: string;
  sequence: string;
  networkPassphrase?: string;
}): { xdr: string; sep7Tx: string; amount: string; destination: string; memo: string; memoType: string } {
  const t = options.transaction;
  if (t.status !== "pending_user_transfer_start") throw new Error(`Anchor is not waiting for funds (status ${t.status})`);
  if (!t.withdraw_anchor_account || !t.withdraw_memo || !t.amount_in || !isStellarAmount(t.amount_in)) {
    throw new Error("Anchor did not give withdraw_anchor_account, withdraw_memo and amount_in");
  }
  const passphrase = options.networkPassphrase ?? Networks.TESTNET;
  if (passphrase !== Networks.TESTNET) throw new Error("Withdrawal payment requires Stellar Testnet.");
  const tx = new TransactionBuilder(new Account(options.sourcePublicKey, options.sequence), { fee: "1000", networkPassphrase: passphrase })
    .addOperation(Operation.payment({ destination: t.withdraw_anchor_account, asset: stellarAsset("USDC"), amount: t.amount_in }))
    .addMemo(memoFor(t.withdraw_memo_type, t.withdraw_memo))
    .setTimeout(60 * 60)
    .build();
  if (tx.signatures.length > 0) throw new Error("Withdraw payment must stay unsigned");
  const xdr = tx.toXDR();
  return {
    xdr,
    sep7Tx: buildSep7TxUri({ xdr, networkPassphrase: passphrase }),
    amount: t.amount_in,
    destination: t.withdraw_anchor_account,
    memo: t.withdraw_memo,
    memoType: t.withdraw_memo_type ?? "text",
  };
}

// The office-hour rule: the on-chain payment named by stellar_transaction_id
// must carry the anchor's memo, go to the anchor's account, in the right asset
// and amount. Returns the list of problems (empty when it all matches).
export function checkAnchorPayment(
  t: Sep24Transaction,
  onChain: { memo: string | null; memoType: string | null; to: string; asset: string; amount: string } | null,
): string[] {
  if (!t.stellar_transaction_id) return ["Anchor has not reported a stellar_transaction_id yet."];
  if (!onChain) return [`No USDC payment found in ${t.stellar_transaction_id}.`];
  const problems: string[] = [];
  if (!t.withdraw_memo || onChain.memo !== t.withdraw_memo || onChain.memoType !== (t.withdraw_memo_type ?? "text")) problems.push(`Memo ${onChain.memo ?? "(none)"} does not match withdraw_memo ${t.withdraw_memo}.`);
  if (!t.withdraw_anchor_account || onChain.to !== t.withdraw_anchor_account) problems.push("Paid to a different account than withdraw_anchor_account.");
  if (onChain.asset !== assetKey("USDC")) problems.push("Not testnet USDC.");
  if (!t.amount_in || !isStellarAmount(onChain.amount) || !isStellarAmount(t.amount_in) || compareXlm(onChain.amount, t.amount_in) !== 0) problems.push(`Amount ${onChain.amount} does not match amount_in ${t.amount_in}.`);
  return problems;
}

export function isStellarAmount(value: string): boolean {
  return typeof value === "string" && /^(?:0|[1-9]\d{0,11})(?:\.\d{1,7})?$/.test(value) && compareXlm(value, "0") > 0 && compareXlm(value, "922337203685.4775807") <= 0;
}
