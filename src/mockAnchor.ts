import { merchantContext } from "./merchantContext.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { currentMerchantId } from "./merchantContext.ts";
import { readDomain, writeDomain, serializeDomain, type DomainSnapshot } from "./database.ts";
import path from "node:path";
import { Horizon, Keypair, Networks, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { assetKey, USDC_TESTNET_ISSUER } from "./assets.ts";
import { compareXlm, subtractXlm } from "./catalogue.ts";
import { config } from "./config.ts";
import type { AnchorEndpoints, FetchLike, Sep24Status, Sep24Transaction } from "./sep24.ts";
import { approvedLedger } from "./financial.ts";
import { isStellarAmount } from "./sep24.ts";
import { atomicWriteJson, dataDir, loadStore } from "./store.ts";

// ─────────────────────────────────────────────────────────────────────────────
// MOCK ANCHOR. This is not a real anchor and moves no real money.
// It copies the shape of a SEP-24 interactive withdrawal so StallPay's cash-out
// flow can be shown end to end on testnet:
//   SEP-10 auth -> /info -> /transactions/withdraw/interactive -> web form
//   -> pending_user_transfer_start (anchor account + memo) -> user sends USDC
//   -> pending_anchor (stellar_transaction_id) -> MOCK mobile money payout -> completed
// The USDC payment to the mock anchor account is a real testnet payment.
// The mobile money payout is simulated: no MoMo API is called.
// ─────────────────────────────────────────────────────────────────────────────

export const MOCK_LABEL = "MOCK";
export const MOCK_FEE_USDC = "0.1";
export const MOCK_MIN = 1;
export const MOCK_MAX = 20;
export const MOMO_NETWORKS = ["MTN MoMo", "Telecel Cash", "AirtelTigo Money"] as const;

export type MockAnchorTx = Sep24Transaction & {
  mock: true;
  account: string;
  momoNetwork?: string;
  momoMasked?: string;
  history: { status: Sep24Status; at: string; note: string }[];
};

export type MockAnchorState = {
  transactions: MockAnchorTx[];
  tokens: Record<string, { account: string; exp: number; challengeHash?:string }>;
  cursor: string;
};

export const mockAnchorPath = path.join(dataDir, "mock-anchor.json");

export function mockAnchorKeypair(): Keypair {
  const secret = merchantContext()?.anchorSecret ?? process.env.ANCHOR_SECRET;
  if (!secret) throw new Error("Missing ANCHOR_SECRET. Run npm run mock-anchor:setup first.");
  return Keypair.fromSecret(secret);
}

export function mockAnchorEndpoints(baseUrl = config.publicUrl): AnchorEndpoints {
  const host = new URL(baseUrl).host;
  return {
    name: `${MOCK_LABEL} anchor (StallPay test double)`,
    mock: true,
    webAuthEndpoint: `${baseUrl}/mock-anchor/auth`,
    transferServerSep24: `${baseUrl}/mock-anchor/sep24`,
    signingKey: mockAnchorKeypair().publicKey(),
    homeDomain: host,
  };
}

export function maskMsisdn(number: string): string {
  const digits = number.replace(/\D/g, "");
  if (digits.length < 7) throw new Error("Enter a mobile money number");
  return `${digits.slice(0, 3)}****${digits.slice(-3)}`;
}

export function mockQuote(amountIn: string, ghsPerUsdc: number) {
  if (compareXlm(amountIn, MOCK_FEE_USDC) <= 0) throw new Error("Amount must be more than the mock fee");
  const net = subtractXlm(amountIn, MOCK_FEE_USDC);
  return {
    amount_in: amountIn,
    amount_fee: MOCK_FEE_USDC,
    amount_out: (Math.round(Number(net) * ghsPerUsdc * 100) / 100).toFixed(2),
    amount_in_asset: `stellar:USDC:${USDC_TESTNET_ISSUER}`,
    amount_out_asset: "iso4217:GHS",
  };
}

function setStatus(tx: MockAnchorTx, status: Sep24Status, note: string, now: Date) {
  tx.status = status;
  tx.updated_at = now.toISOString();
  tx.history.push({ status, at: now.toISOString(), note: `${MOCK_LABEL}: ${note}` });
}

// ── Pure state transitions (tested) ─────────────────────────────────────────

export function createWithdraw(
  state: MockAnchorState,
  input: { account: string; asset_code: string; asset_issuer?: string; amount?: string },
  baseUrl: string,
  now = new Date(),
): MockAnchorTx {
  if (input.asset_code !== "USDC" || (input.asset_issuer && input.asset_issuer !== USDC_TESTNET_ISSUER)) {
    throw new Error("MOCK anchor only supports testnet USDC withdrawals");
  }
  const id = randomUUID();
  const tx: MockAnchorTx = {
    id,
    kind: "withdrawal",
    status: "incomplete",
    mock: true,
    account: input.account,
    amount_in: input.amount ?? null,
    started_at: now.toISOString(),
    updated_at: now.toISOString(),
    more_info_url: `${baseUrl}/mock-anchor/sep24/webapp?id=${id}`,
    from: input.account,
    message: `${MOCK_LABEL} anchor. No real money moves.`,
    history: [],
  };
  setStatus(tx, "incomplete", "withdrawal started, waiting for the web form", now);
  state.transactions.push(tx);
  return tx;
}

export function submitInteractive(
  state: MockAnchorState,
  input: { id: string; amount: string; momoNetwork: string; momoNumber: string },
  anchorAccount: string,
  ghsPerUsdc: number,
  now = new Date(),
): MockAnchorTx {
  const tx = state.transactions.find((item) => item.id === input.id);
  if (!tx) throw new Error("Unknown transaction");
  if (tx.status !== "incomplete") throw new Error(`Form already submitted (status ${tx.status})`);
  const amount = Number(input.amount);
  if (!isStellarAmount(input.amount) || !Number.isFinite(amount) || amount < MOCK_MIN || amount > MOCK_MAX) {
    throw new Error(`Amount must be between ${MOCK_MIN} and ${MOCK_MAX} USDC`);
  }
  if (!MOMO_NETWORKS.includes(input.momoNetwork as (typeof MOMO_NETWORKS)[number])) throw new Error("Pick a mobile money network");
  if (tx.amount_in && compareXlm(input.amount, tx.amount_in) !== 0) throw new Error("Amount differs from requested withdrawal.");
  Object.assign(tx, mockQuote(input.amount, ghsPerUsdc));
  tx.momoNetwork = input.momoNetwork;
  tx.momoMasked = maskMsisdn(input.momoNumber);
  tx.withdraw_anchor_account = anchorAccount;
  tx.withdraw_memo = `MOCKWD-${randomBytes(5).toString("hex").toUpperCase()}`;
  tx.withdraw_memo_type = "text";
  tx.to = anchorAccount;
  setStatus(tx, "pending_user_transfer_start", `waiting for ${tx.amount_in} USDC with memo ${tx.withdraw_memo}`, now);
  return tx;
}

// A USDC payment reached the mock anchor account. If its memo is a pending
// withdrawal's memo and the amount matches, record it and move to pending_anchor.
export function receivePayment(
  state: MockAnchorState,
  payment: { hash: string; memo: string | null; asset: string; amount: string; from: string },
  now = new Date(),
): MockAnchorTx | null {
  if (!payment.memo) return null;
  const tx = state.transactions.find((item) => item.withdraw_memo === payment.memo);
  if (!tx || tx.status !== "pending_user_transfer_start") return null;
  if (payment.from !== tx.account || payment.asset !== assetKey("USDC") || !isStellarAmount(payment.amount) || compareXlm(payment.amount, tx.amount_in ?? "0") !== 0) {
    tx.message = `${MOCK_LABEL}: payment ${payment.hash} had memo ${payment.memo} but wrong asset or amount; not accepted.`;
    return null;
  }
  tx.stellar_transaction_id = payment.hash;
  setStatus(tx, "pending_anchor", `received ${payment.amount} USDC in ${payment.hash}; starting mobile money payout`, now);
  return tx;
}

export function completeDuePayouts(state: MockAnchorState, delayMs: number, now = new Date()): MockAnchorTx[] {
  const done: MockAnchorTx[] = [];
  for (const tx of state.transactions) {
    if (tx.status !== "pending_anchor") continue;
    const since = Date.parse(tx.updated_at ?? tx.started_at ?? "") || 0;
    if (now.getTime() - since < delayMs) continue;
    tx.external_transaction_id = `MOCK-MOMO-${randomBytes(4).toString("hex").toUpperCase()}`;
    tx.completed_at = now.toISOString();
    tx.message = `${MOCK_LABEL} payout of GHS ${tx.amount_out} to ${tx.momoNetwork} ${tx.momoMasked}. No real money moved.`;
    setStatus(tx, "completed", `simulated ${tx.momoNetwork} payout GHS ${tx.amount_out} (${tx.external_transaction_id})`, now);
    done.push(tx);
  }
  return done;
}

export function publicTx(tx: MockAnchorTx): Sep24Transaction & { mock: true; momo_network?: string; momo_number_masked?: string } {
  const { history: _history, account: _account, momoNetwork, momoMasked, ...rest } = tx;
  return { ...rest, mock: true, momo_network: momoNetwork, momo_number_masked: momoMasked };
}

// ── Persistence ─────────────────────────────────────────────────────────────

export function encodeMockAnchor(state:MockAnchorState) {
  return {metadata:{cursor:state.cursor,mock:true},entries:[
    ...state.transactions.map(value=>({kind:"transactions",id:value.id,value})),
    ...Object.entries(state.tokens).map(([id,value])=>({kind:"tokens",id,value})),
  ]};
}
function mockSnapshot(merchant:string) {
  const snapshot=readDomain("mock",merchant);
  if(!snapshot.version && merchant==="local-demo" && existsSync(mockAnchorPath))throw new Error("Legacy MOCK JSON detected; run the explicit database migration.");
  return snapshot;
}
function decodeMock(snapshot:DomainSnapshot):MockAnchorState {
  return {transactions:snapshot.entries.filter(e=>e.kind==="transactions").map(e=>e.value as MockAnchorTx),
    tokens:Object.fromEntries(snapshot.entries.filter(e=>e.kind==="tokens").map(e=>[e.id,e.value])) as MockAnchorState["tokens"],
    cursor:typeof snapshot.metadata.cursor==="string"?snapshot.metadata.cursor:""};
}
export async function loadMockAnchor(file = mockAnchorPath): Promise<MockAnchorState> {
  if(file===mockAnchorPath)return decodeMock(mockSnapshot(currentMerchantId()));
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<MockAnchorState>;
    return { transactions: parsed.transactions ?? [], tokens: parsed.tokens ?? {}, cursor: parsed.cursor ?? "" };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { transactions: [], tokens: {}, cursor: "" };
    throw error;
  }
}
export async function saveMockAnchor(state: MockAnchorState, file = mockAnchorPath): Promise<void> {
  if(file===mockAnchorPath){
    const merchant=currentMerchantId();
    await serializeDomain("mock",async()=>{const snapshot=mockSnapshot(merchant);const encoded=encodeMockAnchor(state);writeDomain("mock",snapshot.version,encoded.metadata,encoded.entries,merchant);},merchant);
  }else await atomicWriteJson(file, { mock: true, note: "MOCK anchor state. Not a real anchor.", ...state });
}
async function withState<T>(fn: (state: MockAnchorState) => T | Promise<T>): Promise<T> {
  const merchant=currentMerchantId();
  return serializeDomain("mock",async()=>{
    const snapshot=mockSnapshot(merchant);
    const state=decodeMock(snapshot);
    const prior=JSON.stringify(state);
    const result=await fn(state);
    if(JSON.stringify(state)!==prior){
      const encoded=encodeMockAnchor(state);
      writeDomain("mock",snapshot.version,encoded.metadata,encoded.entries,merchant);
    }
    return result;
  },merchant);
}

// ── HTTP-shaped handlers ────────────────────────────────────────────────────

export type MockResponse = { status: number; body: unknown; html?: string };

function requireToken(state: MockAnchorState, authorization: string | undefined): string {
  const token = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  const entry = state.tokens[createHash("sha256").update(token).digest("hex")];
  if (!entry || entry.exp < Date.now()) throw Object.assign(new Error("MOCK anchor: missing or expired SEP-10 token"), { status: 403 });
  return entry.account;
}

export async function handleMockAnchor(
  method: string,
  url: URL,
  headers: Record<string, string>,
  body: Record<string, unknown>,
  baseUrl = config.publicUrl,
): Promise<MockResponse> {
  const route = url.pathname.replace(/^.*\/mock-anchor/, "");
  const anchor = mockAnchorKeypair();
  const endpoints = mockAnchorEndpoints(baseUrl);
  const passphrase = config.networkPassphrase || Networks.TESTNET;
  const webAuthDomain = new URL(endpoints.webAuthEndpoint).host;
  try {
    if (method === "GET" && route === "/auth") {
      const account = url.searchParams.get("account") ?? "";
      if (merchantContext() && account !== (merchantContext()!.merchantPublicKey??Keypair.fromSecret(merchantContext()!.merchantSecret).publicKey())) return { status: 403, body: { error: "Wrong merchant account" } };
      const transaction = WebAuth.buildChallengeTx(anchor, account, endpoints.homeDomain, 300, passphrase, webAuthDomain);
      return { status: 200, body: { transaction, network_passphrase: passphrase } };
    }
    if (method === "POST" && route === "/auth") {
      const xdr = String(body.transaction ?? "");
      const { clientAccountID } = WebAuth.readChallengeTx(xdr, anchor.publicKey(), passphrase, endpoints.homeDomain, webAuthDomain);
      WebAuth.verifyChallengeTxSigners(xdr, anchor.publicKey(), passphrase, [clientAccountID], endpoints.homeDomain, webAuthDomain);
      if (merchantContext() && clientAccountID !== (merchantContext()!.merchantPublicKey??Keypair.fromSecret(merchantContext()!.merchantSecret).publicKey())) return { status: 403, body: { error: "Wrong merchant account" } };
      const challengeHash=TransactionBuilder.fromXDR(xdr,Networks.TESTNET).hash().toString("hex");
      const token = `mock.${randomBytes(18).toString("hex")}`;
      await withState((state) => {
        for(const [key,value] of Object.entries(state.tokens))if(value.exp<Date.now())delete state.tokens[key];
        if(Object.values(state.tokens).some(t=>t.challengeHash===challengeHash))throw new Error("SEP-10 challenge already consumed.");
        state.tokens[createHash("sha256").update(token).digest("hex")] = { challengeHash, account: clientAccountID, exp: Date.now() + 60 * 60 * 1000 };
      });
      return { status: 200, body: { token, mock: true } };
    }
    if (method === "GET" && route === "/sep24/info") {
      return {
        status: 200,
        body: {
          mock: true,
          deposit: { USDC: { enabled: false } },
          withdraw: { USDC: { enabled: true, min_amount: MOCK_MIN, max_amount: MOCK_MAX, fee_fixed: Number(MOCK_FEE_USDC) } },
          fee: { enabled: false },
          features: { account_creation: false, claimable_balances: false },
        },
      };
    }
    if (method === "POST" && route === "/sep24/transactions/withdraw/interactive") {
      const tx = await withState((state) => {
        const account = requireToken(state, headers.authorization);
        if (body.account && body.account !== account) throw Object.assign(new Error("account does not match the SEP-10 token"), { status: 403 });
        return createWithdraw(
          state,
          { account, asset_code: String(body.asset_code ?? ""), asset_issuer: body.asset_issuer ? String(body.asset_issuer) : undefined, amount: body.amount ? String(body.amount) : undefined },
          baseUrl,
        );
      });
      return { status: 200, body: { type: "interactive_customer_info_needed", url: tx.more_info_url, id: tx.id, mock: true } };
    }
    if (method === "GET" && route === "/sep24/transaction") {
      const tx = await withState((state) => {
        const account = requireToken(state, headers.authorization);
        const found = state.transactions.find((item) => item.id === url.searchParams.get("id") && item.account === account);
        if (!found) throw Object.assign(new Error("not found"), { status: 404 });
        return found;
      });
      return { status: 200, body: { transaction: publicTx(tx) } };
    }
    if (["/sep24/webapp","/sep24/webapp/submit"].includes(route)&&(merchantContext()?.externalWallet||merchantContext()?.multiStaff)){
      const id=method==="GET"?url.searchParams.get("id"):String(body.id??"");
      const store=await loadStore();
      const c=store.cashouts?.find(c=>c.anchorTxId===id);
      const op=store.financialOperations?.find(o=>o.id===c?.operationId);
      // Missing and other-tenant records remain indistinguishable; an existing
      // same-tenant form requires the original preparer's authenticated identity.
      if(!c||!op)return {status:404,body:{error:"not found"}};
      if(!op.preparation?.principalId||op.preparation.principalId!==merchantContext()?.principalId)return {status:403,body:{error:"Only the original preparer may access this form."}};
    }
    if (method === "GET" && route === "/sep24/webapp") {
      const state = await loadMockAnchor();
      const tx = state.transactions.find((item) => item.id === url.searchParams.get("id"));
      if (!tx) return { status: 404, body: { error: "not found" } };
      return { status: 200, body: null, html: webappHtml(tx) };
    }
    if (method === "POST" && route === "/sep24/webapp/submit") {
      const tx = await withState((state) =>
        submitInteractive(
          state,
          { id: String(body.id ?? ""), amount: String(body.amount ?? ""), momoNetwork: String(body.momoNetwork ?? ""), momoNumber: String(body.momoNumber ?? "") },
          anchor.publicKey(),
          config.ghsPerUsdc,
        ),
      );
      return { status: 200, body: { transaction: publicTx(tx) } };
    }
    return { status: 404, body: { error: "MOCK anchor: unknown route" } };
  } catch (error) {
    const status = (error as { status?: number }).status ?? 400;
    return { status, body: { error: error instanceof Error ? error.message : "MOCK anchor error" } };
  }
}

// Lets the SEP-24 client call the mock in-process with the same HTTP shape.
export function mockAnchorFetch(baseUrl = config.publicUrl): FetchLike {
  return async (input, init) => {
    const url = new URL(input);
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const result = await handleMockAnchor(init?.method ?? "GET", url, headers, body, baseUrl);
    return { ok: result.status < 400, status: result.status, json: async () => result.body };
  };
}

// Watches the mock anchor account on Horizon for USDC with a pending memo,
// then completes the simulated MoMo payout after `delayMs`.
export async function pollMockAnchor(delayMs = config.mockAnchorPayoutDelayMs): Promise<{ received: number; completed: number }> {
  if (!(merchantContext()?.anchorSecret ?? process.env.ANCHOR_SECRET)) return { received: 0, completed: 0 };
  const anchor = mockAnchorKeypair().publicKey();
  const server = new Horizon.Server(config.horizonUrl);
  return withState(async (state) => {
    let received = 0;
    const open = state.transactions.some((tx) => tx.status === "pending_user_transfer_start" || tx.status === "pending_anchor");
    if (open) {
      const page = await server.payments().forAccount(anchor).cursor(state.cursor || "0").order("asc").limit(100).join("transactions").call();
      for (const record of page.records) {
        state.cursor = record.paging_token;
        if (record.type !== "payment") continue;
        const payment = record as Horizon.ServerApi.PaymentOperationRecord;
        if (payment.to !== anchor) continue;
        const tx = await payment.transaction();
        const memo = tx.memo_type === "text" && typeof tx.memo === "string" ? tx.memo : null;
        const asset = payment.asset_type === "native" ? "XLM" : `${payment.asset_code}:${payment.asset_issuer}`;
        const local = await loadStore();
        const withdrawal = state.transactions.find((r) => r.withdraw_memo === memo);
        const cashout = local.cashouts?.find((r) => r.mock && r.anchorTxId === withdrawal?.id);
        const approved = local.financialOperations?.find((o) => o.id === cashout?.operationId);
        if (!tx.successful || !approved || !approvedLedger(approved, payment.transaction_hash, tx.created_at)) continue;
        if (receivePayment(state, { hash: payment.transaction_hash, memo, asset, amount: payment.amount, from: payment.from })) received += 1;
      }
    }
    const completed = completeDuePayouts(state, delayMs).length;
    return { received, completed };
  });
}

function webappHtml(tx: MockAnchorTx): string {
  const esc = (v: unknown) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  const submitted = tx.status !== "incomplete";
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>MOCK anchor · cash out to mobile money</title>
<style>body{font:16px/1.4 system-ui,sans-serif;max-width:520px;margin:24px auto;padding:0 16px;background:#fffdf8;color:#142016}
.mock{background:#c45c26;color:#fff;padding:10px 12px;border-radius:10px;font-weight:700}label{display:block;margin-top:12px;font-weight:600}
input,select{width:100%;padding:8px;font-size:16px;margin-top:4px}button{margin-top:16px;padding:10px 14px;font-size:16px}</style></head><body>
<p class="mock">MOCK ANCHOR — test double for a SEP-24 withdrawal. No real mobile money is sent.</p>
<h1>Cash out USDC to mobile money</h1>
<p>Transaction ${esc(tx.id)} · status <strong>${esc(tx.status)}</strong></p>
${submitted ? `<p>Review and approve this transaction in StallPay before sending <strong>${esc(tx.amount_in)} USDC</strong> to <code>${esc(tx.withdraw_anchor_account)}</code> with memo <code>${esc(tx.withdraw_memo)}</code>. You will get GHS ${esc(tx.amount_out)} (mock rate, fee ${esc(tx.amount_fee)} USDC) on ${esc(tx.momoNetwork)} ${esc(tx.momoMasked)}.</p><p>You can close this window.</p>` : `
<form id="f"><input type="hidden" name="id" value="${esc(tx.id)}">
<label>Amount (USDC)<input name="amount" value="${esc(tx.amount_in ?? "")}" inputmode="decimal"></label>
<label>Network<select name="momoNetwork">${MOMO_NETWORKS.map((n) => `<option>${n}</option>`).join("")}</select></label>
<label>Mobile money number (use a test number)<input name="momoNumber" placeholder="0240000000"></label>
<button type="submit">Continue (MOCK)</button><p id="msg"></p></form>
<script>document.getElementById('f').addEventListener('submit',async e=>{e.preventDefault();const d=Object.fromEntries(new FormData(e.target));
const r=await fetch('webapp/submit',{method:'POST',headers:{'content-type':'application/json','x-csrf-token':document.querySelector('meta[name=stallpay-csrf]').content},body:JSON.stringify(d)});const j=await r.json();
if(!r.ok){document.getElementById('msg').textContent=j.error;return;}location.reload();});</script>`}
</body></html>`;
}
