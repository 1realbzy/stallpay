import {
  Account,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { assertRecoveryCleared } from "./database.ts";
import { merchantContext } from "./merchantContext.ts";
import { assetKey, sep7AssetParams, stellarAsset, type InvoiceAsset } from "./assets.ts";
import { config, requireSecrets } from "./config.ts";
import { buildSep7PayUri, buildSep7TxUri } from "./sep7.ts";
import { buildFeeBump, buildSponsoredSellerTx, checkFeeBumpPolicy } from "./sponsorship.ts";
import type { MatchInput } from "./matcher.ts";
import type { RefundPlan } from "./types.ts";

export const TESTNET_EXPLORER = "https://stellar.expert/explorer/testnet";

export function horizon(): Horizon.Server {
  return new Horizon.Server(config.horizonUrl);
}

export function merchantKeypair(): Keypair {
  const ctx=merchantContext();
  return ctx?.externalWallet?Keypair.fromPublicKey(ctx.merchantPublicKey!):Keypair.fromSecret(requireSecrets().merchantSecret);
}

export function buyerKeypair(): Keypair {
  return Keypair.fromSecret(requireSecrets().buyerSecret);
}

export function explorerTxUrl(hash: string): string {
  return `${TESTNET_EXPLORER}/tx/${hash}`;
}

export function explorerAccountUrl(address: string): string {
  return `${TESTNET_EXPLORER}/account/${address}`;
}

export async function fundWithFriendbot(publicKey: string): Promise<void> {
  assertRecoveryCleared();
  const url = `${config.friendbotUrl}?addr=${encodeURIComponent(publicKey)}`;
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const response = await fetch(url);
    if (response.ok) return;
    const body = await response.text();
    if (response.status === 400 && /already funded|op_already_exists|createAccountAlreadyExist/i.test(body)) {
      return;
    }
    lastError = new Error(`Friendbot failed (${response.status}): ${body.slice(0, 200)}`);
    await sleep(1000 * attempt);
  }
  throw lastError;
}

export async function accountExists(publicKey: string): Promise<boolean> {
  try {
    await horizon().loadAccount(publicKey);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

export async function loadBalanceXlm(publicKey: string): Promise<string> {
  const account = await horizon().loadAccount(publicKey);
  const native = account.balances.find((balance) => balance.asset_type === "native");
  return native ? native.balance : "0";
}

export type AccountBalances = { xlm: string; usdc: string | null; hasUsdcTrustline: boolean };

export function balancesFromHorizon(
  balances: Array<{ asset_type: string; asset_code?: string; asset_issuer?: string; balance: string }>,
): AccountBalances {
  const native = balances.find((balance) => balance.asset_type === "native");
  const usdcKey = assetKey("USDC");
  const usdc = balances.find(
    (balance) => balance.asset_type !== "native" && `${balance.asset_code}:${balance.asset_issuer}` === usdcKey,
  );
  return {
    xlm: native ? native.balance : "0",
    usdc: usdc ? usdc.balance : null,
    hasUsdcTrustline: Boolean(usdc),
  };
}

export async function loadBalances(publicKey: string): Promise<AccountBalances> {
  const account = await horizon().loadAccount(publicKey);
  return balancesFromHorizon(account.balances as Parameters<typeof balancesFromHorizon>[0]);
}

// Opens a trustline to Circle's testnet USDC so the account can hold it.
// Idempotent: returns { hash: null } if the trustline already exists.
// A trustline locks 0.5 XLM of base reserve on the account.
export async function ensureUsdcTrustline(secret: string): Promise<{ hash: string | null; alreadyExisted: boolean }> {
  assertRecoveryCleared();
  const source = Keypair.fromSecret(secret);
  const server = horizon();
  const account = await server.loadAccount(source.publicKey());
  const current = balancesFromHorizon(account.balances as Parameters<typeof balancesFromHorizon>[0]);
  if (current.hasUsdcTrustline) return { hash: null, alreadyExisted: true };
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: config.networkPassphrase || Networks.TESTNET,
  })
    .addOperation(Operation.changeTrust({ asset: stellarAsset("USDC") }))
    .setTimeout(60)
    .build();
  tx.sign(source);
  assertRecoveryCleared();
  merchantContext()?.assertSessionActive?.();
  const result = await server.submitTransaction(tx);
  return { hash: result.hash, alreadyExisted: false };
}

export async function sendPayment(options: {
  sourceSecret: string;
  destination: string;
  amount: string;
  memo: string | null;
  asset?: InvoiceAsset;
}): Promise<{ hash: string }> {
  assertRecoveryCleared();
  const source = Keypair.fromSecret(options.sourceSecret);
  const server = horizon();
  const account = await server.loadAccount(source.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: config.networkPassphrase || Networks.TESTNET,
  }).addOperation(
    Operation.payment({
      destination: options.destination,
      asset: stellarAsset(options.asset ?? "XLM"),
      amount: options.amount,
    }),
  );
  if (options.memo) builder.addMemo(Memo.text(options.memo));
  const tx = builder.setTimeout(60).build();
  tx.sign(source);
  assertRecoveryCleared();
  merchantContext()?.assertSessionActive?.();
  const result = await server.submitTransaction(tx);
  return { hash: result.hash };
}

export async function transactionLedger(txHash: string): Promise<number | null> {
  const tx = await horizon().transactions().transaction(txHash).call();
  const ledgerAttr = (tx as { ledger_attr?: unknown }).ledger_attr;
  return typeof ledgerAttr === "number" ? ledgerAttr : null;
}

// Submits a signed inner payment wrapped in a fee-bump paid by the merchant.
// The merchant key signs only the fee-bump envelope (it pays the fee); it never
// signs the inner payment, and this is never used for refunds.
export async function submitFeeBumpedPayment(innerXdr: string): Promise<{ hash: string; innerHash: string; feeCharged: string | null }> {
  assertRecoveryCleared();
  const passphrase = config.networkPassphrase || Networks.TESTNET;
  const parsed = TransactionBuilder.fromXDR(innerXdr, passphrase);
  if (!(parsed instanceof Transaction)) throw new Error("Send a normal signed transaction, not a fee-bump.");
  if(merchantContext()?.externalWallet)throw new Error("Fee sponsorship unavailable for merchant-controlled wallets.");
  const merchant = merchantKeypair();
  const check = checkFeeBumpPolicy(parsed, merchant.publicKey(), config.feeBumpMaxBaseFee);
  if (!check.ok) throw new Error(check.reason);
  const bump = buildFeeBump({ inner: parsed, feeSource: merchant, networkPassphrase: passphrase });
  assertRecoveryCleared();
  merchantContext()?.assertSessionActive?.();
  const result = await horizon().submitTransaction(bump);
  const feeCharged = (result as { fee_charged?: string | number }).fee_charged;
  return { hash: result.hash, innerHash: parsed.hash().toString("hex"), feeCharged: feeCharged != null ? String(feeCharged) : null };
}

// Builds (but does not submit) a signed payment from `secret`, for fee-bumping.
export async function buildSignedPayment(options: {
  sourceSecret: string;
  destination: string;
  amount: string;
  memo: string | null;
  asset?: InvoiceAsset;
  fee?: string;
}): Promise<Transaction> {
  assertRecoveryCleared();
  const source = Keypair.fromSecret(options.sourceSecret);
  const account = await horizon().loadAccount(source.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: options.fee ?? "100",
    networkPassphrase: config.networkPassphrase || Networks.TESTNET,
  }).addOperation(
    Operation.payment({ destination: options.destination, asset: stellarAsset(options.asset ?? "XLM"), amount: options.amount }),
  );
  if (options.memo) builder.addMemo(Memo.text(options.memo));
  const tx = builder.setTimeout(120).build();
  tx.sign(source);
  return tx;
}

// Creates a seller account with 0 XLM plus a USDC trustline; the merchant
// sponsors the reserves and pays the fee. Both keys sign (seller ops are
// sourced from the seller, so the seller must agree).
export async function createSponsoredSeller(sponsorSecret: string, seller: Keypair): Promise<{ hash: string; ledger: number | null }> {
  assertRecoveryCleared();
  const sponsor = Keypair.fromSecret(sponsorSecret);
  const server = horizon();
  const account = await server.loadAccount(sponsor.publicKey());
  const tx = buildSponsoredSellerTx({
    sponsor: account,
    sellerPublicKey: seller.publicKey(),
    networkPassphrase: config.networkPassphrase || Networks.TESTNET,
  });
  tx.sign(sponsor, seller);
  assertRecoveryCleared();
  merchantContext()?.assertSessionActive?.();
  const result = await server.submitTransaction(tx);
  const ledger = (result as { ledger?: number }).ledger;
  return { hash: result.hash, ledger: typeof ledger === "number" ? ledger : null };
}

export async function latestPaymentCursor(merchantPublicKey: string): Promise<string> {
  const page = await horizon()
    .payments()
    .forAccount(merchantPublicKey)
    .order("desc")
    .limit(1)
    .call();
  return page.records[0]?.paging_token ?? "";
}

export async function fetchNewPayments(
  merchantPublicKey: string,
  cursor: string,
): Promise<{ payments: MatchInput[]; outgoing: MatchInput[]; cursor: string }> {
  const server = horizon();
  const collected: MatchInput[] = [];
  const outgoing: MatchInput[] = [];
  let nextCursor = cursor;
  let page = await server
    .payments()
    .forAccount(merchantPublicKey)
    .cursor(cursor || "0")
    .order("asc")
    .limit(100)
    .join("transactions")
    .call();

  while (true) {
    if (page.records.length === 0) break;
    for (const record of page.records) {
      nextCursor = record.paging_token;
      const mapped = await mapPayment(record);
      if (!mapped) continue;
      if (mapped.to === merchantPublicKey) collected.push(mapped);
      else if (mapped.from === merchantPublicKey) outgoing.push(mapped);
    }
    if (page.records.length < 100) break;
    page = await page.next();
  }

  return { payments: collected, outgoing, cursor: nextCursor };
}

async function mapPayment(
  record: Horizon.ServerApi.PaymentOperationRecord | Horizon.ServerApi.OperationRecord,
): Promise<MatchInput | null> {
  if (record.type !== "payment") return null;
  const payment = record as Horizon.ServerApi.PaymentOperationRecord;

  const asset = payment.asset_type === "native"
    ? "XLM"
    : `${payment.asset_code}:${payment.asset_issuer}`;

  let memo: string | null = null;
  let ledger: number | null = null;
  let feeAccount: string | null = null;
  try {
    const transaction = (payment as Horizon.ServerApi.PaymentOperationRecord).transaction
      ? await payment.transaction()
      : await horizon().transactions().transaction(payment.transaction_hash).call();
    if (!transaction.successful) return null;
    if (transaction.memo_type === "text" && typeof transaction.memo === "string") {
      memo = transaction.memo;
    }
    const ledgerAttr = (transaction as { ledger_attr?: unknown }).ledger_attr;
    ledger = typeof ledgerAttr === "number" ? ledgerAttr : null;
    feeAccount = typeof transaction.fee_account === "string" ? transaction.fee_account : null;
  } catch {
    throw new Error("Unable to verify ledger transaction; cursor not advanced.");
  }

  return {
    id: payment.id,
    pagingToken: payment.paging_token,
    transactionHash: payment.transaction_hash,
    from: payment.from,
    to: payment.to,
    amount: payment.amount,
    asset,
    memo,
    createdAt: payment.created_at,
    ledger,
    toMuxed: (payment as { to_muxed?: string }).to_muxed ?? null,
    toMuxedId: (payment as { to_muxed_id?: string }).to_muxed_id ?? null,
    feeAccount,
  };
}

function isNotFound(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "response" in error && (error as { response?: { status?: number } }).response?.status === 404);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function loadSequenceNumber(publicKey: string): Promise<string> {
  const account = await horizon().loadAccount(publicKey);
  return account.sequenceNumber();
}

export function buildUnsignedRefund(options: {
  sourcePublicKey: string;
  sequence: string;
  destination: string;
  amount: string;
  memo: string;
  asset?: InvoiceAsset;
  networkPassphrase?: string;
}): RefundPlan {
  const asset = options.asset ?? "XLM";
  const passphrase = options.networkPassphrase || config.networkPassphrase || Networks.TESTNET;
  if (passphrase !== Networks.TESTNET) throw new Error("Refund requires Stellar Testnet.");
  const account = new Account(options.sourcePublicKey, options.sequence);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({
        destination: options.destination,
        asset: stellarAsset(asset),
        amount: options.amount,
      }),
    )
    .addMemo(Memo.text(options.memo))
    .setTimeout(60 * 60 * 24 * 7)
    .build();

  if (tx.signatures.length > 0) {
    throw new Error("Refund transaction must stay unsigned");
  }

  const xdr = tx.toXDR();
  return {
    amountXlm: options.amount,
    asset,
    destination: options.destination,
    memo: options.memo,
    xdr,
    sep7Tx: buildSep7TxUri({ xdr, networkPassphrase: passphrase }),
    sep7Pay: buildSep7PayUri({
      destination: options.destination,
      amount: options.amount,
      memo: options.memo,
      ...sep7AssetParams(asset),
    }),
    note: "Unsigned refund prepared for seller review. StallPay does not sign or submit this transaction.",
  };
}

export async function prepareRefundPlan(options: {
  sourcePublicKey: string;
  destination: string;
  amount: string;
  memo: string;
  asset?: InvoiceAsset;
}): Promise<RefundPlan> {
  try {
    const sequence = await loadSequenceNumber(options.sourcePublicKey);
    return buildUnsignedRefund({ ...options, sequence });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load the merchant sequence";
    return {
      amountXlm: options.amount,
      asset: options.asset ?? "XLM",
      destination: options.destination,
      memo: options.memo,
      xdr: null,
      sep7Tx: null,
      sep7Pay: buildSep7PayUri({
        destination: options.destination,
        amount: options.amount,
        memo: options.memo,
        ...sep7AssetParams(options.asset ?? "XLM"),
      }),
      note: `Unsigned XDR could not be built (${message}). The refund amount and destination are listed so the seller can review them. StallPay will not submit a refund.`,
    };
  }
}
