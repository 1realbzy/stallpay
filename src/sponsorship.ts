import {
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  StrKey,
  Transaction,
  TransactionBuilder,
  type TransactionSource,
} from "@stellar/stellar-sdk";
import { assetKey, stellarAsset } from "./assets.ts";
import { parseMuxedAddress } from "./muxed.ts";

// Fee sponsorship on Stellar, following the official guides:
// - Fee-bump transactions (CAP-15): the merchant wraps a tx someone else signed
//   and pays its fee. https://developers.stellar.org/docs/learn/encyclopedia/transactions-specialized/fee-bump-transactions
// - Sponsored reserves (CAP-33): the merchant pays the base reserve for a new
//   seller account and its USDC trustline, so the seller starts with 0 XLM.
//   https://developers.stellar.org/docs/learn/encyclopedia/transactions-specialized/sponsored-reserves

export const MIN_BASE_FEE = 100;

// Unsigned tx that creates `sellerPublicKey` with 0 XLM, opens a USDC trustline
// on it, and has `sponsorPublicKey` pay every reserve and the fee.
// Needs two signatures: the sponsor (tx + begin/create ops) and the seller
// (changeTrust + endSponsoring ops are sourced from the seller).
export function buildSponsoredSellerTx(options: {
  sponsor: TransactionSource;
  sellerPublicKey: string;
  withUsdcTrustline?: boolean;
  networkPassphrase?: string;
  fee?: string;
}): Transaction {
  const builder = new TransactionBuilder(options.sponsor, {
    fee: options.fee ?? "1000",
    networkPassphrase: options.networkPassphrase ?? Networks.TESTNET,
  })
    .addOperation(Operation.beginSponsoringFutureReserves({ sponsoredId: options.sellerPublicKey }))
    .addOperation(Operation.createAccount({ destination: options.sellerPublicKey, startingBalance: "0" }));
  if (options.withUsdcTrustline !== false) {
    builder.addOperation(Operation.changeTrust({ asset: stellarAsset("USDC"), source: options.sellerPublicKey }));
  }
  builder.addOperation(Operation.endSponsoringFutureReserves({ source: options.sellerPublicKey }));
  return builder.setTimeout(300).build();
}

export type FeeBumpCheck = { ok: true; innerBaseFee: number } | { ok: false; reason: string };

// The merchant only pays fees for payments *to itself* (G address or one of
// its muxed M addresses) in XLM or testnet USDC, with a capped fee. It will
// not fee-bump arbitrary transactions.
export function checkFeeBumpPolicy(inner: Transaction, merchantPublicKey: string, maxBaseFee: number): FeeBumpCheck {
  if (inner.operations.length === 0 || inner.operations.length > 3) {
    return { ok: false, reason: "Only transactions with 1 to 3 payment operations can be fee-bumped." };
  }
  for (const op of inner.operations) {
    if (op.type !== "payment") return { ok: false, reason: `Operation ${op.type} is not a payment.` };
    const destination = StrKey.isValidMed25519PublicKey(op.destination)
      ? parseMuxedAddress(op.destination).baseAccount
      : op.destination;
    if (destination !== merchantPublicKey) {
      return { ok: false, reason: "Payments must go to the merchant account." };
    }
    const key = op.asset.isNative() ? "XLM" : `${op.asset.getCode()}:${op.asset.getIssuer()}`;
    if (key !== assetKey("XLM") && key !== assetKey("USDC")) {
      return { ok: false, reason: "Only XLM or testnet USDC payments can be fee-bumped." };
    }
  }
  if (inner.signatures.length === 0) return { ok: false, reason: "The inner transaction must be signed by its sender." };
  const innerBaseFee = Math.ceil(Number(inner.fee) / inner.operations.length);
  if (innerBaseFee > maxBaseFee) {
    return { ok: false, reason: `Inner fee ${innerBaseFee} stroops per op is over the ${maxBaseFee} cap.` };
  }
  return { ok: true, innerBaseFee };
}

// Wrap a signed inner tx in a fee-bump paid by `feeSource`. The fee-bump base
// fee must be at least the inner tx's per-op fee and the network minimum.
export function buildFeeBump(options: {
  inner: Transaction;
  feeSource: Keypair;
  baseFee?: number;
  networkPassphrase?: string;
}): FeeBumpTransaction {
  const innerBaseFee = Math.ceil(Number(options.inner.fee) / options.inner.operations.length);
  const baseFee = Math.max(options.baseFee ?? MIN_BASE_FEE, innerBaseFee, MIN_BASE_FEE);
  const bump = TransactionBuilder.buildFeeBumpTransaction(
    options.feeSource,
    String(baseFee),
    options.inner,
    options.networkPassphrase ?? Networks.TESTNET,
  );
  bump.sign(options.feeSource);
  return bump;
}
