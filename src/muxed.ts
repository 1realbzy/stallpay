import { randomBytes } from "node:crypto";
import { Account, MuxedAccount, StrKey } from "@stellar/stellar-sdk";

// Muxed accounts (CAP-27, SEP-23): an M... address is the merchant's G account
// plus a 64-bit id. Payments to it land in the same G account; Horizon reports
// the id as to_muxed_id, so StallPay can tell invoices apart without a memo.
// Not every wallet can send to M addresses yet, so the SP- memo stays in place.
// https://developers.stellar.org/docs/build/guides/transactions/pooled-accounts-muxed-accounts-memos

const MAX_UINT64 = (1n << 64n) - 1n;

export function newMuxedId(taken: Iterable<string> = []): string {
  const used = new Set(taken);
  for (let attempt = 0; attempt < 16; attempt += 1) {
    // Keep ids below 2^63 so they stay positive in any signed-int64 tooling.
    const id = (BigInt("0x" + randomBytes(8).toString("hex")) & ((1n << 63n) - 1n)).toString();
    if (id !== "0" && !used.has(id)) return id;
  }
  throw new Error("Could not allocate a unique muxed id");
}

export function muxedAddress(baseAccount: string, id: string): string {
  if (!StrKey.isValidEd25519PublicKey(baseAccount)) throw new Error("Base account must be a G address");
  const value = BigInt(id);
  if (value < 0n || value > MAX_UINT64) throw new Error("Muxed id must be a 64-bit unsigned integer");
  return new MuxedAccount(new Account(baseAccount, "0"), value.toString()).accountId();
}

export function parseMuxedAddress(address: string): { baseAccount: string; id: string } {
  if (!StrKey.isValidMed25519PublicKey(address)) throw new Error("Not a muxed (M...) address");
  const muxed = MuxedAccount.fromAddress(address, "0");
  return { baseAccount: muxed.baseAccount().accountId(), id: muxed.id() };
}

export function isMuxedAddress(address: string): boolean {
  return StrKey.isValidMed25519PublicKey(address);
}
