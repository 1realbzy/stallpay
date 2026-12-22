import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Keypair, Networks, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { USDC_TESTNET_ISSUER } from "../src/assets.ts";
import { proofFromCashoutStatus } from "../src/cashout.ts";
import {
  completeDuePayouts,
  createWithdraw,
  maskMsisdn,
  mockQuote,
  publicTx,
  receivePayment,
  submitInteractive,
  type MockAnchorState,
} from "../src/mockAnchor.ts";
import { buildWithdrawPayment, checkAnchorPayment, isStellarAmount, sep10Token, type FetchLike, type Sep24Transaction } from "../src/sep24.ts";
import type { CashoutRecord } from "../src/types.ts";

const USDC = `USDC:${USDC_TESTNET_ISSUER}`;
const ANCHOR = Keypair.random().publicKey();
const SELLER = Keypair.random().publicKey();
const BASE = "http://localhost:3000";

const pending = (overrides: Partial<Sep24Transaction> = {}): Sep24Transaction => ({
  id: "t1",
  kind: "withdrawal",
  status: "pending_user_transfer_start",
  amount_in: "2",
  withdraw_anchor_account: ANCHOR,
  withdraw_memo: "MOCKWD-ABC",
  withdraw_memo_type: "text",
  ...overrides,
});

function fresh(): MockAnchorState {
  return { transactions: [], tokens: {}, cursor: "" };
}

function flow() {
  const state = fresh();
  const t0 = new Date("2026-11-27T07:00:00Z");
  const tx = createWithdraw(state, { account: SELLER, asset_code: "USDC", asset_issuer: USDC_TESTNET_ISSUER, amount: "2" }, BASE, t0);
  submitInteractive(state, { id: tx.id, amount: "2", momoNetwork: "MTN MoMo", momoNumber: "024 000 0000" }, ANCHOR, 12, new Date("2026-11-27T07:00:05Z"));
  return { state, tx };
}

describe("MOCK anchor SEP-24 withdraw flow", () => {
  it("walks incomplete -> pending_user_transfer_start -> pending_anchor -> completed", () => {
    const { state, tx } = flow();
    assert.equal(tx.status, "pending_user_transfer_start");
    assert.equal(tx.withdraw_anchor_account, ANCHOR);
    assert.match(tx.withdraw_memo!, /^MOCKWD-[0-9A-F]{10}$/);
    assert.equal(tx.withdraw_memo_type, "text");
    assert.equal(tx.amount_in, "2");
    assert.equal(tx.amount_fee, "0.1");
    assert.equal(tx.amount_out, "22.80");
    assert.equal(tx.amount_out_asset, "iso4217:GHS");
    assert.equal(tx.momoMasked, "024****000");

    const got = receivePayment(state, { hash: "a".repeat(64), memo: tx.withdraw_memo!, asset: USDC, amount: "2.0000000", from: SELLER }, new Date("2026-11-27T07:01:00Z"));
    assert.equal(got?.status, "pending_anchor");
    assert.equal(tx.stellar_transaction_id, "a".repeat(64));

    assert.equal(completeDuePayouts(state, 3000, new Date("2026-11-27T07:01:01Z")).length, 0);
    const done = completeDuePayouts(state, 3000, new Date("2026-11-27T07:01:05Z"));
    assert.equal(done.length, 1);
    assert.equal(tx.status, "completed");
    assert.match(tx.external_transaction_id!, /^MOCK-MOMO-/);
    assert.match(tx.message!, /MOCK payout .* No real money moved/);
    assert.deepEqual(tx.history.map((h) => h.status), ["incomplete", "pending_user_transfer_start", "pending_anchor", "completed"]);
    assert.ok(tx.history.every((h) => h.note.startsWith("MOCK:")));
    assert.equal(publicTx(tx).mock, true);
  });

  it("ignores payments with the wrong memo, asset or amount", () => {
    const { state, tx } = flow();
    assert.equal(receivePayment(state, { hash: "b", memo: "MOCKWD-NOPE", asset: USDC, amount: "2", from: SELLER }), null);
    assert.equal(receivePayment(state, { hash: "b", memo: tx.withdraw_memo!, asset: "XLM", amount: "2", from: SELLER }), null);
    assert.equal(receivePayment(state, { hash: "b", memo: tx.withdraw_memo!, asset: USDC, amount: "1.9", from: SELLER }), null);
    assert.equal(tx.status, "pending_user_transfer_start");
  });

  it("validates the web form", () => {
    const state = fresh();
    const tx = createWithdraw(state, { account: SELLER, asset_code: "USDC" }, BASE);
    assert.throws(() => submitInteractive(state, { id: tx.id, amount: "0.5", momoNetwork: "MTN MoMo", momoNumber: "0240000000" }, ANCHOR, 12), /between/);
    assert.throws(() => submitInteractive(state, { id: tx.id, amount: "2", momoNetwork: "Bank", momoNumber: "0240000000" }, ANCHOR, 12), /network/);
    assert.throws(() => createWithdraw(state, { account: SELLER, asset_code: "SRT" }, BASE), /only supports testnet USDC/);
    assert.throws(() => maskMsisdn("12"), /mobile money number/);
    assert.equal(mockQuote("1.1", 12).amount_out, "12.00");
  });
});

describe("SEP-24 client helpers", () => {


  it("builds the unsigned USDC payment with the anchor's account, memo and amount", () => {
    const plan = buildWithdrawPayment({ transaction: pending(), sourcePublicKey: SELLER, sequence: "5", networkPassphrase: Networks.TESTNET });
    const tx = TransactionBuilder.fromXDR(plan.xdr, Networks.TESTNET) as unknown as {
      signatures: unknown[];
      memo: { type: string; value: Buffer | string };
      operations: Array<{ destination: string; amount: string; asset: { code: string; issuer: string } }>;
    };
    assert.equal(tx.signatures.length, 0);
    assert.equal(tx.operations[0].destination, ANCHOR);
    assert.equal(tx.operations[0].amount, "2.0000000");
    assert.equal(tx.operations[0].asset.code, "USDC");
    assert.equal(tx.memo.type, "text");
    assert.equal(String(tx.memo.value), "MOCKWD-ABC");
    assert.match(plan.sep7Tx, /^web\+stellar:tx\?xdr=/);
  });

  it("uses an id memo when the anchor asks for one (as testanchor.stellar.org does)", () => {
    const plan = buildWithdrawPayment({
      transaction: pending({ withdraw_memo: "318376418351778152", withdraw_memo_type: "id" }),
      sourcePublicKey: SELLER,
      sequence: "5",
    });
    const tx = TransactionBuilder.fromXDR(plan.xdr, Networks.TESTNET) as unknown as { memo: { type: string; value: string } };
    assert.equal(tx.memo.type, "id");
    assert.equal(tx.memo.value, "318376418351778152");
  });

  it("refuses to build before the anchor is waiting for funds", () => {
    assert.throws(() => buildWithdrawPayment({ transaction: pending({ status: "incomplete" }), sourcePublicKey: SELLER, sequence: "1" }), /not waiting/);
  });

  it("checks that the stellar_transaction_id payment carries the anchor memo", () => {
    const t = pending({ status: "pending_anchor", stellar_transaction_id: "c".repeat(64) });
    assert.deepEqual(checkAnchorPayment(t, { memo: "MOCKWD-ABC", memoType: "text", to: ANCHOR, asset: USDC, amount: "2.0000000" }), []);
    const bad = checkAnchorPayment(t, { memo: "OTHER", memoType: "text", to: SELLER, asset: "XLM", amount: "1" });
    assert.equal(bad.length, 4);
    assert.match(bad[0], /does not match withdraw_memo/);
    assert.deepEqual(checkAnchorPayment(pending(), null), ["Anchor has not reported a stellar_transaction_id yet."]);
  });

  it("does SEP-10: verifies the anchor's challenge, signs it, returns the token", async () => {
    const server = Keypair.random();
    const client = Keypair.random();
    const anchor = { name: "fake", mock: true, webAuthEndpoint: "http://localhost:3000/mock-anchor/auth", transferServerSep24: "", signingKey: server.publicKey(), homeDomain: "localhost:3000" };
    let verified = false;
    const fake: FetchLike = async (url, init) => {
      if (!init?.method || init.method === "GET") {
        const account = new URL(url).searchParams.get("account")!;
        const transaction = WebAuth.buildChallengeTx(server, account, "localhost:3000", 300, Networks.TESTNET, "localhost:3000");
        return { ok: true, status: 200, json: async () => ({ transaction }) };
      }
      const xdr = JSON.parse(init.body!).transaction;
      WebAuth.verifyChallengeTxSigners(xdr, server.publicKey(), Networks.TESTNET, [client.publicKey()], "localhost:3000", "localhost:3000");
      verified = true;
      return { ok: true, status: 200, json: async () => ({ token: "jwt" }) };
    };
    assert.equal(await sep10Token(anchor, client, Networks.TESTNET, fake), "jwt");
    assert.equal(verified, true);

    const imposter = { ...anchor, signingKey: Keypair.random().publicKey() };
    await assert.rejects(() => sep10Token(imposter, client, Networks.TESTNET, fake));
  });
});

describe("cash-out proof rows", () => {
  const record: CashoutRecord = {
    id: "c1",
    anchor: "MOCK anchor (StallPay test double)",
    mock: true,
    anchorTxId: "anchor-tx-1",
    account: SELLER,
    amountRequested: "2",
    interactiveUrl: "",
    status: "pending_anchor",
    history: [],
    transaction: null,
    token: "t",
    createdAt: "",
    updatedAt: "",
  };

  it("logs one row per status with anchor tx id, memo, amount and MOCK label", () => {
    const before = proofFromCashoutStatus(record, { id: "anchor-tx-1", kind: "withdrawal", status: "pending_user_transfer_start", amount_in: "2", withdraw_memo: "MOCKWD-ABC" }, "2026-11-27T07:00:00Z");
    assert.equal(before.id, "cashout:anchor-tx-1:pending_user_transfer_start");
    assert.equal(before.kind, "cashout");
    assert.equal(before.txHash, "");
    assert.equal(before.explorerUrl, "");
    assert.equal(before.anchorTxId, "anchor-tx-1");
    assert.equal(before.memo, "MOCKWD-ABC");
    assert.match(before.detail!, /MOCK: no real mobile money moved/);

    const after = proofFromCashoutStatus(record, { id: "anchor-tx-1", kind: "withdrawal", status: "completed", amount_in: "2", amount_out: "22.80", amount_out_asset: "iso4217:GHS", withdraw_memo: "MOCKWD-ABC", stellar_transaction_id: "d".repeat(64) }, "2026-11-27T07:01:00Z");
    assert.equal(after.txHash, "d".repeat(64));
    assert.match(after.explorerUrl, /stellar\.expert\/explorer\/testnet\/tx\/d{64}/);
    assert.match(after.detail!, /amount_out 22.80 GHS/);
    assert.equal(after.ledgerClosedAt, "2026-11-27T07:01:00Z");
  });
});

describe("safe withdrawal boundaries", () => {
  it("rejects unsupported and unavailable providers instead of silently starting a mock", async () => {
    const { anchorFor, parseAnchorChoice } = await import("../src/cashoutProvider.ts");
    assert.equal(parseAnchorChoice(undefined), "mock");
    assert.throws(() => parseAnchorChoice("typo"), /Unsupported/);
    assert.throws(() => parseAnchorChoice(null), /Unsupported/);
    await assert.rejects(() => anchorFor(parseAnchorChoice("seevcash")), /SeevCash disabled/);
  });

  it("rejects Mainnet payload construction", () => {
    assert.throws(() => buildWithdrawPayment({
      transaction: pending(), sourcePublicKey: SELLER, sequence: "1", networkPassphrase: Networks.PUBLIC,
    }), /requires Stellar Testnet/);
  });

  it("requires both ledger verification and provider payout evidence", async () => {
    const { cashoutStatus, publicCashout } = await import("../src/cashout.ts");
    const completed = pending({ status: "completed", external_transaction_id: "example-ref" });
    assert.equal(cashoutStatus(completed, false), "unknown_settlement");
    assert.equal(cashoutStatus({ ...completed, external_transaction_id: null }, true), "unknown_settlement");
    assert.equal(cashoutStatus(completed, true), "unknown_settlement");
    assert.equal(cashoutStatus(completed, true, true), "completed");
    assert.equal(cashoutStatus({ ...completed, status: "pending_anchor" }, true), "pending_anchor");
    const old = publicCashout({ status: "completed", token: "secret" } as CashoutRecord);
    assert.equal(old.status, "unknown_settlement");
    assert.equal("token" in old, false);
  });

  it("compares exact amounts and memo types", () => {
    const t = pending({ stellar_transaction_id: "b".repeat(64), amount_in: "99999999999.0000001" });
    const p = { memo: "MOCKWD-ABC", memoType: "text", to: ANCHOR, asset: USDC, amount: "99999999999.0000002" };
    assert.equal(checkAnchorPayment(t, p).length, 1);
    assert.equal(checkAnchorPayment(t, { ...p, amount: t.amount_in!, memoType: "id" }).length, 1);
    assert.equal(checkAnchorPayment(t, { ...p, amount: t.amount_in! }).length, 0);
  });
});

it("fails closed on the discovery network and endpoint before authentication", async () => {
  const { discoverAnchor } = await import("../src/sep24.ts");
  const host = "testanchor.stellar.org";
  const fixture = (network: string, authHost = host): typeof fetch => async () => new Response(
    `NETWORK_PASSPHRASE = "${network}"\nSIGNING_KEY = "${ANCHOR}"\nWEB_AUTH_ENDPOINT = "https://${authHost}/auth"\nTRANSFER_SERVER_SEP0024 = "https://${host}/sep24"`,
    { status: 200 },
  );
  await assert.rejects(() => discoverAnchor(host, fixture(Networks.PUBLIC)), /does not advertise Stellar Testnet/);
  await assert.rejects(() => discoverAnchor(host, fixture(Networks.TESTNET, "other.example")), /unexpected endpoint/);
  assert.equal((await discoverAnchor(host, fixture(Networks.TESTNET))).homeDomain, host);
});

it("requires official Testnet services before startup and signing", async () => {
  const { assertTestnetConfiguration, config } = await import("../src/config.ts");
  assert.doesNotThrow(() => assertTestnetConfiguration(config));
  for (const overrides of [
    { networkPassphrase: Networks.PUBLIC },
    { horizonUrl: "https://horizon.stellar.org" },
    { friendbotUrl: "https://example.com" },
    { horizonUrl: "https://user:pass@horizon-testnet.stellar.org" },
  ]) assert.throws(() => assertTestnetConfiguration({ ...config, ...overrides }), /requires the Stellar Testnet/);
});

it("keeps only expected display data from the anchor", async () => {
  const { publicCashout } = await import("../src/cashout.ts");
  const value = publicCashout({ status: "unknown_settlement", token: "secret", interactiveUrl: "private",
    transaction: { amount_in: "2", more_info_url: "private", customer_id: "private", external_transaction_id: "unverified" },
  } as unknown as CashoutRecord);
  assert.deepEqual(value.transaction, { amount_in: "2" });
  assert.equal(value.interactiveUrl, "");
});

it("rejects out-of-range and non-exact Stellar amounts before provider work", () => {
  assert.equal(isStellarAmount("922337203685.4775807"), true);
  assert.equal(isStellarAmount("922337203685.4775808"), false);
  assert.equal(isStellarAmount("0.00000001"), false);
  assert.equal(isStellarAmount("1e-7"), false);
  assert.equal(isStellarAmount(2 as unknown as string), false);
  assert.equal(isStellarAmount("0.0000001"), true);
});
