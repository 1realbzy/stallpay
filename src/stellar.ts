import {
  Account,
  Asset,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { config, requireSecrets } from "./config.ts";
import { buildSep7PayUri, buildSep7TxUri } from "./sep7.ts";
import type { MatchInput } from "./matcher.ts";
import type { RefundPlan } from "./types.ts";

export const TESTNET_EXPLORER = "https://stellar.expert/explorer/testnet";

export function horizon(): Horizon.Server {
  return new Horizon.Server(config.horizonUrl);
}

export function merchantKeypair(): Keypair {
  return Keypair.fromSecret(requireSecrets().merchantSecret);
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

export async function sendPayment(options: {
  sourceSecret: string;
  destination: string;
  amount: string;
  memo: string | null;
}): Promise<{ hash: string }> {
  const source = Keypair.fromSecret(options.sourceSecret);
  const server = horizon();
  const account = await server.loadAccount(source.publicKey());
  const builder = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: config.networkPassphrase || Networks.TESTNET,
  }).addOperation(
    Operation.payment({
      destination: options.destination,
      asset: Asset.native(),
      amount: options.amount,
    }),
  );
  if (options.memo) builder.addMemo(Memo.text(options.memo));
  const tx = builder.setTimeout(60).build();
  tx.sign(source);
  const result = await server.submitTransaction(tx);
  return { hash: result.hash };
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
): Promise<{ payments: MatchInput[]; cursor: string }> {
  const server = horizon();
  const collected: MatchInput[] = [];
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
      const mapped = await mapPayment(record, merchantPublicKey);
      if (mapped) collected.push(mapped);
    }
    if (page.records.length < 100) break;
    page = await page.next();
  }

  return { payments: collected, cursor: nextCursor };
}

async function mapPayment(
  record: Horizon.ServerApi.PaymentOperationRecord | Horizon.ServerApi.OperationRecord,
  merchantPublicKey: string,
): Promise<MatchInput | null> {
  if (record.type !== "payment") return null;
  const payment = record as Horizon.ServerApi.PaymentOperationRecord;
  if (payment.to !== merchantPublicKey) return null;

  const asset = payment.asset_type === "native"
    ? "XLM"
    : `${payment.asset_code}:${payment.asset_issuer}`;

  let memo: string | null = null;
  try {
    const transaction = (payment as Horizon.ServerApi.PaymentOperationRecord).transaction
      ? await payment.transaction()
      : await horizon().transactions().transaction(payment.transaction_hash).call();
    if (transaction.memo_type === "text" && typeof transaction.memo === "string") {
      memo = transaction.memo;
    }
  } catch {
    memo = null;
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
  networkPassphrase?: string;
}): RefundPlan {
  const passphrase = options.networkPassphrase || config.networkPassphrase || Networks.TESTNET;
  const account = new Account(options.sourcePublicKey, options.sequence);
  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase: passphrase,
  })
    .addOperation(
      Operation.payment({
        destination: options.destination,
        asset: Asset.native(),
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
    destination: options.destination,
    memo: options.memo,
    xdr,
    sep7Tx: buildSep7TxUri({ xdr, networkPassphrase: passphrase }),
    sep7Pay: buildSep7PayUri({
      destination: options.destination,
      amount: options.amount,
      memo: options.memo,
    }),
    note: "Unsigned refund prepared for seller review. StallPay does not sign or submit this transaction.",
  };
}

export async function prepareRefundPlan(options: {
  sourcePublicKey: string;
  destination: string;
  amount: string;
  memo: string;
}): Promise<RefundPlan> {
  try {
    const sequence = await loadSequenceNumber(options.sourcePublicKey);
    return buildUnsignedRefund({ ...options, sequence });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load the merchant sequence";
    return {
      amountXlm: options.amount,
      destination: options.destination,
      memo: options.memo,
      xdr: null,
      sep7Tx: null,
      sep7Pay: buildSep7PayUri({
        destination: options.destination,
        amount: options.amount,
        memo: options.memo,
      }),
      note: `Unsigned XDR could not be built (${message}). The refund amount and destination are listed so the seller can review them. StallPay will not submit a refund.`,
    };
  }
}
