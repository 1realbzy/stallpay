import { sealProviderSecret, openProviderSecret } from "./merchantAuth.ts";
import { activeHmacKey } from "./keyring.ts";
import { preparationIdentity, merchantContext } from "./merchantContext.ts";
import { authorizationBound, authorizationReleasable } from "./financial.ts";
import { createHmac, timingSafeEqual, randomUUID } from "node:crypto";
import { Horizon, Networks, TransactionBuilder, WebAuth } from "@stellar/stellar-sdk";
import { assetKey, assetLabel } from "./assets.ts";
import { config } from "./config.ts";
import { anchorFor, type AnchorChoice } from "./cashoutProvider.ts";
export { anchorFor, type AnchorChoice } from "./cashoutProvider.ts";
import { proofFromTransaction, recordTransactionProof } from "./proofs.ts";
import {
  buildWithdrawPayment,
  checkAnchorPayment,
  getSep24Transaction,
  sep10Token,
  startInteractiveWithdraw,
  TERMINAL_STATUSES,
  isStellarAmount,
  type Sep24Transaction,
} from "./sep24.ts";
import { horizon, loadSequenceNumber, merchantKeypair } from "./stellar.ts";
import { loadStore, updateStore } from "./store.ts";
import { compareXlm } from "./catalogue.ts";
import { approvedLedger, digest, financialOps, release, transactionTerms, transition, validRequestKey } from "./financial.ts";
import { loadMockAnchor, mockAnchorKeypair } from "./mockAnchor.ts";
import { USDC_TESTNET_ISSUER } from "./assets.ts";
import type { CashoutRecord, ProofRecord } from "./types.ts";

// Cash-out to mobile money through a SEP-24 anchor.
// "mock" = StallPay's MOCK anchor (no real MoMo payout). "testanchor" = SDF's
// public test anchor (testanchor.stellar.org): real SEP-10/SEP-24, test money.
// StallPay authenticates with SEP-10 (signing a challenge, not a payment) and
// prepares the payment to the anchor unsigned; the seller signs it.
export function proofFromCashoutStatus(record: CashoutRecord, t: Omit<Sep24Transaction, "status"> & { status: Sep24Transaction["status"] | "unknown_settlement" }, at: string): ProofRecord {
  const hash = t.stellar_transaction_id ?? "";
  const label = record.mock ? "MOCK anchor" : record.anchor;
  const parts = [
    `${label} withdrawal ${record.anchorTxId}: ${t.status}.`,
    t.amount_in ? `amount_in ${t.amount_in} USDC` : null,
    t.amount_fee ? `fee ${t.amount_fee}` : null,
    t.amount_out ? `amount_out ${t.amount_out} ${t.amount_out_asset === "iso4217:GHS" ? "GHS" : t.amount_out_asset ?? ""}` : null,
    t.external_transaction_id ? `payout ref ${t.external_transaction_id}` : null,
    record.mock ? "MOCK: no real mobile money moved." : null,
  ].filter(Boolean);
  const proof = proofFromTransaction({
    kind: "cashout",
    txHash: hash || `${record.anchorTxId}`,
    ledger: null,
    from: record.account,
    to: t.withdraw_anchor_account ?? "",
    status: t.status,
    detail: parts.join(" "),
    asset: `USDC:${USDC_TESTNET_ISSUER}`,
    amount: t.amount_in ?? record.amountRequested,
    memo: t.withdraw_memo ?? null,
    ledgerClosedAt: at,
    now: at,
  });
  return {
    ...proof,
    id: `cashout:${record.anchorTxId}:${t.status}`,
    operationId: record.anchorTxId,
    txHash: hash,
    explorerUrl: hash ? proof.explorerUrl : "",
    anchorTxId: record.anchorTxId,
    assetLabel: assetLabel(`USDC:${USDC_TESTNET_ISSUER}`),
  };
}

function challengeScope(anchor:AnchorChoice,hash:string){
  const ctx=merchantContext();
  if(!ctx?.externalWallet||!ctx.sessionId||!ctx.principalId||ctx.requiredPermission!=="withdrawal.prepare")throw new Error("Authenticated external wallet preparer required.");
  ctx.assertSessionActive?.();
  return JSON.stringify([ctx.id,ctx.sessionId,ctx.principalId,anchor,hash]);
}
function challengeMac(anchor:AnchorChoice,hash:string){return createHmac("sha256",activeHmacKey()).update(challengeScope(anchor,hash)).digest("hex");}
export async function withdrawalChallenge(anchor:AnchorChoice){
  const merchant=merchantKeypair();
  const {endpoints,fetchImpl}=await anchorFor(anchor);
  const response=await (fetchImpl??fetch as never)(`${endpoints.webAuthEndpoint}?account=${merchant.publicKey()}`);
  const json=await response.json() as {transaction?:string};
  if(!response.ok||!json.transaction)throw new Error("SEP-10 challenge unavailable.");
  const read=WebAuth.readChallengeTx(json.transaction,endpoints.signingKey,Networks.TESTNET,endpoints.homeDomain,new URL(endpoints.webAuthEndpoint).host);
  if(read.clientAccountID!==merchant.publicKey())throw new Error("Challenge account mismatch.");
  merchantContext()?.assertSessionActive?.();
  const hash=TransactionBuilder.fromXDR(json.transaction,Networks.TESTNET).hash().toString("hex");
  return {challengeXdr:json.transaction,challengeBinding:challengeMac(anchor,hash)};
}
export async function startCashout(input: { anchor: AnchorChoice; amount: string; idempotencyKey: string; signedChallenge?:string; challengeBinding?:string }, deps: { provider?: typeof anchorFor } = {}): Promise<CashoutRecord> {
  if (!isStellarAmount(input.amount)) throw new Error("Enter a positive USDC amount with up to seven decimal places.");
  if (input.anchor === "seevcash") throw new Error("SeevCash disabled pending verified Testnet support.");
  const key = validRequestKey(input.idempotencyKey);
  const merchant = merchantKeypair();
  const external=merchantContext()?.externalWallet;
  let challengeHash:string|undefined;
  let verifiedProvider:Awaited<ReturnType<typeof anchorFor>>|undefined;
  if(external){
    if(!input.signedChallenge||!input.challengeBinding||!/^[a-f0-9]{64}$/.test(input.challengeBinding))throw new Error("External wallet requires a signed SEP-10 challenge.");
    challengeHash=TransactionBuilder.fromXDR(input.signedChallenge,Networks.TESTNET).hash().toString("hex");
    if(!timingSafeEqual(Buffer.from(challengeMac(input.anchor,challengeHash)),Buffer.from(input.challengeBinding)))throw new Error("Challenge binding mismatch.");
    verifiedProvider=await (deps.provider??anchorFor)(input.anchor);
    const e=verifiedProvider.endpoints;
    const result=WebAuth.readChallengeTx(input.signedChallenge,e.signingKey,Networks.TESTNET,e.homeDomain,new URL(e.webAuthEndpoint).host);
    if(result.clientAccountID!==merchant.publicKey())throw new Error("Challenge account mismatch.");
    WebAuth.verifyChallengeTxSigners(input.signedChallenge,e.signingKey,Networks.TESTNET,[merchant.publicKey()],e.homeDomain,new URL(e.webAuthEndpoint).host);
  }
  const fingerprint = digest({ anchor: input.anchor, account: merchant.publicKey(), amount: canonicalAmount(input.amount) });
  let replay: CashoutRecord | undefined;
  const operationId = randomUUID();
  await updateStore((store) => {
    const existing = financialOps(store).find((op) => op.kind === "withdrawal" && op.requestKey === key);
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) throw new Error("Idempotency-Key conflicts with another request.");
      replay = store.cashouts?.find((record) => record.operationId === existing.id);
      if (!replay) throw new Error("Withdrawal request already reserved or outcome unknown. Do not repeat with a new key.");
      return;
    }
    if (financialOps(store).some((op) => op.kind === "withdrawal" && op.requestFingerprint === fingerprint &&
        !op.resourceId && (op.state === "starting" || op.state === "unknown"))) {
      throw new Error("A matching withdrawal has an unresolved provider outcome. Reconcile before creating another request.");
    }
    if(challengeHash&&financialOps(store).some(o=>o.challengeHash===challengeHash))throw new Error("SEP-10 challenge already consumed.");
    financialOps(store).push({ id: operationId, preparation:preparationIdentity(), challengeHash, kind: "withdrawal", requestKey: key,
      requestFingerprint: fingerprint, state: "starting", history: [{ state: "starting", at: new Date().toISOString(), detail: "Reserved before provider request." }] });
  });
  if (replay) return replay;
  try {
    const { endpoints, fetchImpl } = verifiedProvider??await (deps.provider ?? anchorFor)(input.anchor);
    let token:string;
    if(external){
      const result=WebAuth.readChallengeTx(input.signedChallenge!,endpoints.signingKey,Networks.TESTNET,endpoints.homeDomain,new URL(endpoints.webAuthEndpoint).host);
      if(result.clientAccountID!==merchant.publicKey())throw new Error("Challenge account mismatch.");
      WebAuth.verifyChallengeTxSigners(input.signedChallenge!,endpoints.signingKey,Networks.TESTNET,[merchant.publicKey()],endpoints.homeDomain,new URL(endpoints.webAuthEndpoint).host);
      const response=await (fetchImpl??fetch as never)(endpoints.webAuthEndpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({transaction:input.signedChallenge})});
      const body=await response.json() as {token?:string};
      if(!response.ok||!body.token)throw new Error("SEP-10 signed challenge rejected.");
      token=body.token;
    }else token=await sep10Token(endpoints, merchant, config.networkPassphrase, fetchImpl);
    const started = await startInteractiveWithdraw(endpoints, token,
      { asset_code: "USDC", asset_issuer: USDC_TESTNET_ISSUER, account: merchant.publicKey(), amount: input.amount }, fetchImpl);
    const now = new Date().toISOString();
    // Persist the provider id immediately, before any further call can fail.
    const record: CashoutRecord = {
      id: randomUUID(), operationId, anchor: endpoints.name, mock: endpoints.mock,
      anchorTxId: started.id, account: merchant.publicKey(), amountRequested: input.amount,
      interactiveUrl: sealProviderSecret(started.url,operationId,"interactive"), status: "incomplete", history: [{ status: "incomplete", at: now, note: "Withdrawal started." }],
      transaction: null, paymentPlan: null, memoCheck: null, token:sealProviderSecret(token,operationId,"token"), createdAt: now, updatedAt: now,
    };
    await updateStore((store) => {
      if (store.cashouts?.some((r) => r.anchor === record.anchor && r.anchorTxId === started.id)) throw new Error("Duplicate provider transaction ID.");
      store.cashouts = [...(store.cashouts ?? []), record];
      const op = financialOps(store).find((o) => o.id === operationId)!;
      op.resourceId = record.id;
      transition(op, "started", "Provider transaction id persisted.");
    });
    await recordTransactionProof(proofFromCashoutStatus(record, { id: started.id, kind: "withdrawal", status: "incomplete", amount_in: input.amount }, now));
    return record;
  } catch (error) {
    await updateStore((store) => {
      const op = financialOps(store).find((o) => o.id === operationId)!;
      if (op.state === "starting") transition(op, "unknown", "Provider start outcome uncertain; no automatic retry.");
    });
    throw error;
  }
}

function canonicalAmount(amount: string): string {
  const [whole, frac = ""] = amount.split(".");
  return whole + "." + frac.padEnd(7, "0");
}
function quoteSnapshot(t: Sep24Transaction): Record<string, unknown> {
  const raw = t as unknown as Record<string, unknown>;
  return Object.fromEntries(["amount_in", "amount_in_asset", "amount_fee", "amount_out", "amount_out_asset", "withdraw_anchor_account",
    "withdraw_memo", "withdraw_memo_type", "momo_network", "momo_number_masked"].map((key) => {
      const value=raw[key]??null;
      if(value!==null&&(typeof value!=="string"||value.length>128))throw new Error("Invalid provider quote field.");
      if(value!==null && ["amount_in","amount_fee","amount_out"].includes(key) && !/^\d{1,12}(?:\.\d{1,7})?$/.test(value as string))throw new Error("Invalid provider amount field.");
      if(value!==null&&key==="momo_number_masked"&&!/^\d{3}\*{4}\d{3}$/.test(value as string))throw new Error("Provider supplied an unmasked recipient.");
      if(value!==null&&key==="momo_network"&&!["MTN MoMo","Telecel Cash","AirtelTigo Money"].includes(value as string))throw new Error("Unsupported mock recipient network.");
      return [key,value];
    }));
}
// Persist only the reviewed/necessary status evidence. Provider messages,
// interactive URLs, customer payloads and arbitrary fields never enter this
// transaction snapshot; unproven ledger/payout references are omitted.
function sanitizeProviderTransaction(t:Sep24Transaction,record:CashoutRecord,ledgerVerified:boolean,payoutVerified:boolean):Record<string,unknown>{
  const result:Record<string,unknown>={id:record.anchorTxId,status:t.status,kind:"withdrawal"};
  try {
    const quote=quoteSnapshot(t);
    for(const [key,value] of Object.entries(quote)){
      if(!record.mock&&key.startsWith("momo_"))continue;
      if(value!==null)result[key]=value;
    }
  }catch{/* malformed untrusted quote not persisted */}
  if(ledgerVerified)result.stellar_transaction_id=t.stellar_transaction_id;
  if(payoutVerified)result.external_transaction_id=t.external_transaction_id;
  return result;
}
function validateQuote(record: CashoutRecord, t: Sep24Transaction): void {
  if (!t.amount_in || !isStellarAmount(t.amount_in) || compareXlm(t.amount_in, record.amountRequested) !== 0) {
    throw new Error("Provider amount differs from requested withdrawal.");
  }
  if (t.amount_in_asset && t.amount_in_asset !== `stellar:${assetKey("USDC")}` && t.amount_in_asset !== assetKey("USDC")) throw new Error("Provider requested a different asset.");
  if (t.from && t.from !== record.account) throw new Error("Provider reported a different sender.");
  if (t.withdraw_memo_type && !["text", "id", "hash"].includes(t.withdraw_memo_type)) throw new Error("Unsupported provider memo type.");
  if (record.mock && t.withdraw_anchor_account !== mockAnchorKeypair().publicKey()) throw new Error("Mock anchor recipient mismatch.");
}
function cashoutTerms(record: CashoutRecord) {
  const p = record.paymentPlan;
  if (!p || !record.approvedQuote) throw new Error("No reviewed payment plan.");
  return transactionTerms({ xdr: p.xdr, source: record.account, recipient: p.destination, amount: p.amount,
    asset: "USDC", memo: p.memo, memoType: p.memoType, scope: record.id, quote: record.approvedQuote });
}
export async function approveCashout(id: string, revision: string, now = new Date()): Promise<CashoutRecord> {
  const next = await updateStore((store) => {
    const record = store.cashouts?.find((r) => r.id === id);
    const op = financialOps(store).find((o) => o.id === record?.operationId);
    if (!record || !op || record.status !== "pending_user_transfer_start") throw new Error("Withdrawal is not ready for approval.");
    const terms = cashoutTerms(record);
    release(op, terms, revision, now);
    record.updatedAt = now.toISOString();
  });
  return next.cashouts!.find((r) => r.id === id)!;
}

export function cashoutStatus(t: Sep24Transaction, validated: boolean, independentPayoutEvidence = false): string {
  if (t.status !== "completed") return t.status;
  return validated && independentPayoutEvidence && typeof t.external_transaction_id === "string" && t.external_transaction_id.trim()
    ? "completed" : "unknown_settlement";
}

async function onChainUsdcPayment(hash: string, to: string, account: string) {
  const ops = await horizon().operations().forTransaction(hash).call();
  const tx = await horizon().transactions().transaction(hash).call();
  if (!tx.successful || tx.hash !== hash || tx.source_account !== account) return null;
  const memo = typeof tx.memo === "string" ? tx.memo : null;
  for (const op of ops.records) {
    if (op.type !== "payment") continue;
    const p = op as Horizon.ServerApi.PaymentOperationRecord;
    if (p.to !== to || p.from !== account) continue;
    const asset = p.asset_type === "native" ? "XLM" : `${p.asset_code}:${p.asset_issuer}`;
    return { memo, memoType: tx.memo_type ?? null, to: p.to, asset, amount: p.amount, closedAt: tx.created_at };
  }
  return null;
}

// Pull the anchor's status (as a SEP-24 wallet would), log each new status as
// a proof row, prepare the unsigned payment when the anchor waits for funds,
// and check the memo once the anchor names the stellar_transaction_id.
export async function refreshCashout(id: string, deps: {
  provider?: typeof anchorFor; sequence?: typeof loadSequenceNumber; ledger?: typeof onChainUsdcPayment;
  mockEvidence?: typeof loadMockAnchor; now?: () => Date;
} = {}): Promise<CashoutRecord> {
  const store = await loadStore();
  const record = (store.cashouts ?? []).find((item) => item.id === id);
  if (!record) throw new Error("Cash-out not found");
  const op = financialOps(store).find((o) => o.id === record.operationId);
  if (verifiedCompletion(record, op)) return record;
  const provider = record.mock ? "mock" : record.anchor === "testanchor.stellar.org" ? "testanchor" : "seevcash";
  const date = (deps.now ?? (() => new Date()))();
  const now = date.toISOString();
  let t: Sep24Transaction;
  try {
    const { endpoints, fetchImpl } = await (deps.provider ?? anchorFor)(provider);
    t = await getSep24Transaction(endpoints, openProviderSecret(record.token,record.operationId??record.id,"token"), record.anchorTxId, fetchImpl);
  } catch {
    // A timeout or malformed response cannot tell us whether the provider
    // received a payment. Persist uncertainty instead of suggesting resend.
    const reason = "Provider status unavailable; reconcile before retrying.";
    const next = await updateStore((s) => {
      const r = s.cashouts?.find((item) => item.id === id);
      if (!r || JSON.stringify(r) !== JSON.stringify(record)) return;
      const current = financialOps(s).find((o) => o.id === r.operationId);
      if (current) transition(current, "unknown", reason, date);
      if (r.status !== "unknown_settlement") r.history.push({ status: "unknown_settlement", at: now, note: reason });
      r.status = "unknown_settlement";
      r.memoCheck = { ok: false, checkedAt: now, problems: [reason] };
      r.updatedAt = now;
    });
    return next.cashouts!.find((item) => item.id === id)!;
  }
  let paymentPlan = record.paymentPlan ?? null;
  let quote = record.approvedQuote;
  let problems: string[] = [];
  let terms = op?.terms;
  let memoCheck = record.memoCheck ?? null;
  let ledgerVerified = false;
  let payoutVerified = false;
  const hash = t.stellar_transaction_id ?? "";
  // Provider data can inform a draft, but cannot revise a previously reviewed
  // envelope, nor can it substitute for an approval or ledger evidence.
  if (t.status === "pending_user_transfer_start" || paymentPlan || hash || t.status === "completed") {
    try {
      validateQuote(record, t);
      if (quote && digest(quote) !== digest(quoteSnapshot(t))) throw new Error("Provider changed the reviewed withdrawal terms.");
      if (!paymentPlan && t.status === "pending_user_transfer_start" && !hash) {
        paymentPlan = buildWithdrawPayment({ transaction: t, sourcePublicKey: record.account,
          sequence: await (deps.sequence ?? loadSequenceNumber)(record.account), networkPassphrase: config.networkPassphrase });
        quote = quoteSnapshot(t);
        terms = cashoutTerms({ ...record, paymentPlan, approvedQuote: quote });
      }
    } catch (error) { problems.push("Provider terms invalid or unavailable; reconcile against exact reviewed terms."); }
  }
  if (hash || t.status === "completed") {
    if (!op?.authorization || !op.terms || !paymentPlan || hash !== op.terms.hash) problems.push("Provider hash does not match an approved, released payment.");
    else if (!problems.length) {
      const payment = await (deps.ledger ?? onChainUsdcPayment)(hash, paymentPlan.destination, record.account).catch(() => null);
      problems.push(...checkAnchorPayment({ ...t, withdraw_anchor_account: paymentPlan.destination,
        withdraw_memo: paymentPlan.memo, withdraw_memo_type: paymentPlan.memoType as Sep24Transaction["withdraw_memo_type"],
        amount_in: paymentPlan.amount }, payment));
      if (!payment || !approvedLedger(op, hash, payment.closedAt)) problems.push("Ledger payment absent or outside authorization time bounds.");
      ledgerVerified = !problems.length;
    }
    memoCheck = { ok: ledgerVerified, problems: [...problems], checkedAt: now };
  }
  if (t.status === "completed" && ledgerVerified && typeof t.external_transaction_id === "string" && t.external_transaction_id.trim()) {
    // Only the in-process simulator provides independent settlement evidence.
    // External provider status/reference is an assertion, not proof of payout.
    if (record.mock) {
      const evidence = (await (deps.mockEvidence ?? loadMockAnchor)().catch(() => null))?.transactions.find((x) => x.id === record.anchorTxId);
      payoutVerified = !!evidence && evidence.account === record.account && evidence.status === "completed" &&
        evidence.stellar_transaction_id === hash && evidence.external_transaction_id === t.external_transaction_id &&
        digest(quoteSnapshot(publicMockEvidence(evidence))) === digest(quote);
    }
    if (!payoutVerified) problems.push("Provider reported completion; independent payout evidence is absent.");
  }
  let status: string = t.status;
  if (problems.length || (!ledgerVerified && (hash || ["pending_anchor", "pending_external", "completed", "refunded"].includes(t.status))) ||
      (t.status === "completed" && !payoutVerified) || t.status === "refunded") status = "unknown_settlement";
  if (op?.authorization && !ledgerVerified && (TERMINAL_STATUSES.includes(t.status) || op.state === "unknown")) status = "unknown_settlement";
  if ((op?.state === "funded" || op?.ledgerHash) &&
      (!ledgerVerified || ["incomplete", "pending_user_transfer_start"].includes(t.status))) {
    status = "unknown_settlement";
  }
  if (op?.authorization && paymentPlan && date.getTime() >= Date.parse(op.authorization.expiresAt) && !ledgerVerified) status = "unknown_settlement";
  if (problems.length) memoCheck = { ok: false, checkedAt: now, problems };
  let applied = false;
  const next = await updateStore((s) => {
    const r = s.cashouts?.find((item) => item.id === id)!;
    if (JSON.stringify(r) !== JSON.stringify(record)) return;
    let current = financialOps(s).find((o) => o.id === r.operationId);
    // Legacy records have no approval; do not grant one retroactively.
    if (!current) { r.status = "unknown_settlement"; r.updatedAt = now; return; }
    if (payoutVerified && financialOps(s).some((o) => o.id !== current!.id && o.payoutReference === t.external_transaction_id)) {
      status = "unknown_settlement"; payoutVerified = false;
      memoCheck = { ok: false, checkedAt: now, problems: ["Provider payout reference already assigned."] };
    }
    if (ledgerVerified && financialOps(s).some((o) => o.id !== current!.id && o.ledgerHash === hash)) {
      status = "unknown_settlement"; ledgerVerified = false; payoutVerified = false;
      memoCheck = { ok: false, checkedAt: now, problems: ["Ledger transaction already assigned."] };
    }
    applied = true;
    r.transaction = sanitizeProviderTransaction(t,r,ledgerVerified,payoutVerified);
    r.paymentPlan = paymentPlan;
    r.approvedQuote = quote;
    if (terms && !current.terms) current.terms = terms;
    if (ledgerVerified) {
      current.ledgerHash = hash;
      transition(current, "funded", "Approved transaction confirmed on ledger.", date);
    }
    if (status === "completed" && payoutVerified) {
      current.payoutReference = t.external_transaction_id!;
      transition(current, "completed", "Simulated payout independently reconciled.", date);
    } else if (status === "unknown_settlement") transition(current, "unknown", problems.join(" ") || "Settlement not verified.", date);
    else if (!current.authorization && terms && current.state !== "review") transition(current, "review", "Exact unsigned transaction pending seller approval.", date);
    r.memoCheck = memoCheck;
    r.settlementVerifiedAt = status === "completed" ? now : undefined;
    if (status !== r.status) {
      r.status = status;
      r.history.push({ status, at: now, stellarTxId: ledgerVerified ? hash : null });
    }
    r.updatedAt = now;
  });
  const updated = next.cashouts!.find((item) => item.id === id)!;
  if (applied && updated.status !== record.status) {
    await recordTransactionProof(proofFromCashoutStatus(updated, { ...(sanitizeProviderTransaction(t,updated,ledgerVerified,payoutVerified) as unknown as Sep24Transaction),
      amount_in: updated.paymentPlan?.amount ?? updated.amountRequested,
      withdraw_anchor_account: updated.paymentPlan?.destination ?? null,
      withdraw_memo: updated.paymentPlan?.memo ?? null,
      status: status === "unknown_settlement" ? "unknown_settlement" : t.status,
      external_transaction_id: payoutVerified ? t.external_transaction_id : null,
      stellar_transaction_id: ledgerVerified ? hash : null,
    }, now));
  }
  return updated;
}
function publicMockEvidence(evidence: import("./mockAnchor.ts").MockAnchorTx): Sep24Transaction {
  return { ...evidence, momo_network: evidence.momoNetwork, momo_number_masked: evidence.momoMasked } as Sep24Transaction;
}

export async function refreshOpenCashouts(): Promise<number> {
  const store = await loadStore();
  const open = (store.cashouts ?? []).filter((item) => !TERMINAL_STATUSES.includes(item.status as never) || (item.status === "completed" && !verifiedCompletion(item, store.financialOperations?.find((o) => o.id === item.operationId))));
  let refreshed = 0;
  for (const record of open) {
    try {
      await refreshCashout(record.id);
      refreshed += 1;
    } catch (error) {
      console.error(`Cash-out ${record.anchorTxId} refresh failed:`, error instanceof Error ? error.message : error);
    }
  }
  return refreshed;
}

export function publicCashout(record: CashoutRecord, operations: import("./financial.ts").FinancialOperation[] = []) {
  const { token: _token, transaction, approvedQuote, paymentPlan, ...rest } = record;
  const op = operations.find((o) => o.id === record.operationId);
  const released = authorizationReleasable(op) && op?.state === "released" && !op.ledgerHash && !!op.authorization && !!op.terms && op.authorization.revision === op.terms.revision && record.status === "pending_user_transfer_start" && Date.now() < Date.parse(op.authorization.expiresAt);
  const status = (record.status === "completed" && !verifiedCompletion(record, op)) || (op?.authorization && !authorizationBound(op)) ? "unknown_settlement" : record.status;
  let interactiveUrl="";
  if(status==="incomplete"&&(!merchantContext()||merchantContext()?.permissions?.includes("withdrawal.prepare"))&&(!(merchantContext()?.externalWallet||merchantContext()?.multiStaff)||op?.preparation?.principalId===merchantContext()?.principalId)){
    try {
      const plain=openProviderSecret(record.interactiveUrl,record.operationId??record.id,"interactive");
      if(safeInteractive({...record,interactiveUrl:plain})) {
        const url=new URL(plain);
        interactiveUrl=record.mock&&merchantContext()?.origin?new URL(url.pathname+url.search,merchantContext()!.origin).href:plain;
      }
    }catch{/* Unverified legacy/corrupt provider link stays hidden. */}
  }
  // Wallet-facing UI requires these display fields, not arbitrary provider
  // payloads, customer data, callback links, or provider auth credentials.
  const fields = ["amount_in", "amount_fee", "amount_out", "amount_out_asset", "withdraw_memo", "withdraw_memo_type"];
  if (status === "completed") fields.push("external_transaction_id");
  if (record.mock) fields.push("momo_network", "momo_number_masked");
  return {
    ...rest,
    status,
    approval: op?.terms ? { revision: op.terms.revision, expiresAt: op.terms.expiresAt, state: op.state, released } : null,
    paymentPlan: paymentPlan ? { ...paymentPlan, xdr: released ? paymentPlan.xdr : null, sep7Tx: released ? paymentPlan.sep7Tx : null } : null,
    interactiveUrl,
    transaction: transaction ? Object.fromEntries(fields.flatMap((k) => {
      const v = k === "external_transaction_id" ? op?.payoutReference : approvedQuote ? approvedQuote[k] : transaction[k];
      return typeof v === "string" ? [[k, v]] : [];
    })) : null,
  };
}

function safeInteractive(record: CashoutRecord): boolean {
  try {
    const url = new URL(record.interactiveUrl);
    if (url.username || url.password) return false;
    return record.mock ? url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      url.origin === new URL(config.publicUrl).origin && url.pathname.startsWith("/mock-anchor/") :
      url.protocol === "https:" && url.hostname === "testanchor.stellar.org" && record.anchor === "testanchor.stellar.org";
  } catch { return false; }
}

function verifiedCompletion(record: CashoutRecord, op?: import("./financial.ts").FinancialOperation): boolean {
  return authorizationBound(op) && record.status === "completed" && !!record.settlementVerifiedAt && op?.state === "completed" &&
    !!op.authorization && !!op.terms && op.authorization.revision === op.terms.revision &&
    op.ledgerHash === op.terms.hash && !!op.payoutReference;
}
export function publicProof(proof: ProofRecord, store: import("./types.ts").StoreData): ProofRecord {
  if (proof.kind === "payout" && proof.status === "refund_sent") {
    const op = store.financialOperations?.find((o) => o.kind === "refund" && o.state === "completed" && o.ledgerHash === proof.txHash && o.ledgerOperationId === proof.operationId);
    if (!authorizationBound(op) || !op?.authorization || op.terms?.revision !== op.authorization.revision || op.terms?.hash !== proof.txHash)
      return { ...proof, status: "refund_unreconciled", detail: "Historical refund lacks exact approval evidence." };
  }
  if (proof.kind !== "cashout" || proof.status !== "completed") return proof;
  const record = store.cashouts?.find((r) => r.anchorTxId === proof.anchorTxId);
  const op = store.financialOperations?.find((o) => o.id === record?.operationId);
  return record && verifiedCompletion(record, op) && proof.txHash === op?.ledgerHash ? proof :
    { ...proof, status: "unknown_settlement", detail: "Historical provider completion lacks exact approval and independent payout evidence." };
}
