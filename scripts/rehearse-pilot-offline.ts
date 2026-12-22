// Real loopback HTTP/SQLite rehearsal with generated principals, simulated money evidence,
// and no payment signing, external provider, or network submission.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Invoice, AgentProposal } from "../src/types.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const guard = fileURLToPath(new URL("./lib/pilot-offline-guard.cjs", import.meta.url));
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

async function takePort() {
  const listener = net.createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address() as net.AddressInfo;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function main() {
  assert.equal(process.argv.length, 2, "The offline rehearsal does not accept arguments.");
  assert(!existsSync(path.join(root, ".env")), "Run the rehearsal in a clean checkout with no .env file.");
  const dir = await mkdtemp(path.join(tmpdir(), "stallpay-release-rehearsal-"));
  const pathEnv = process.env.PATH || "";
  // Do not inherit provider credentials, wallet seeds, proxy settings, or a live database.
  for (const key of Object.keys(process.env)) delete process.env[key];
  const port = await takePort();
  const base = `http://127.0.0.1:${port}`;
  const env = { PATH: pathEnv, HOME: dir, STALLPAY_DATA_DIR: dir,
    STALLPAY_MASTER_KEY: randomBytes(32).toString("base64"), STALLPAY_AUDIT_KEY: randomBytes(32).toString("base64"),
    PORT: String(port), PUBLIC_URL: base, POLL_MS: "2147483647", STALLPAY_SECURE_COOKIE: "false", NO_PROXY: "localhost,127.0.0.1,::1", no_proxy: "localhost,127.0.0.1,::1" };
  Object.assign(process.env, env);
  let child: ReturnType<typeof spawn> | undefined;
  let step = "startup";
  const checks: string[] = [];
  const pass = (label: string) => checks.push(label);
  try {
    createRequire(import.meta.url)(guard);
    await assert.rejects(fetch("https://example.invalid"), /External network disabled/);
    const { Keypair, Networks, Transaction, TransactionBuilder } = await import("@stellar/stellar-sdk");
    const { DatabaseSync } = await import("node:sqlite");
    const auth = await import("../src/merchantAuth.ts");
    const { totpCode } = await import("../src/mfa.ts");
    const { runWithMerchant, preparationIdentity } = await import("../src/merchantContext.ts");
    const { applyPayment } = await import("../src/matcher.ts");
    const { loadStore, updateStore } = await import("../src/store.ts");
    const { buildUnsignedRefund } = await import("../src/stellar.ts");
    const { transactionTerms } = await import("../src/financial.ts");
    const { refreshCashout } = await import("../src/cashout.ts");
    const { loadMockAnchor, saveMockAnchor, receivePayment, completeDuePayouts } = await import("../src/mockAnchor.ts");
    const { assetKey } = await import("../src/assets.ts");
    const password = randomBytes(24).toString("hex");
    // This independent fixture signer keeps the merchant's private key in the
    // operator process only; server provisioning receives just its public address.
    const externalSigner = Keypair.random();
    const keys = { buyerSecret: Keypair.random().secret(), anchorSecret: Keypair.random().secret() };
    const merchant = await auth.provisionMerchant({ email: "demo-owner@example.invalid", password,
      merchantPublicKey: externalSigner.publicKey(), externalDemoKeys: keys });
    const db = new DatabaseSync(path.join(dir, "stallpay.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT merchant_key FROM merchant_accounts WHERE id=?").get(merchant.id)?.merchant_key, "external:v1");
    } finally { db.close(); }
    const clerk = await auth.provisionStaff({ merchantId: merchant.id, email: "demo-clerk@example.invalid", password, role: "clerk" });
    const reviewer = await auth.provisionStaff({ merchantId: merchant.id, email: "demo-reviewer@example.invalid", password, role: "approver" });
    const viewer = await auth.provisionStaff({ merchantId: merchant.id, email: "demo-viewer@example.invalid", password, role: "viewer" });
    const local = { id: merchant.id, merchantSecret: "", merchantPublicKey: merchant.merchantPublicKey, externalWallet: true, ...keys, origin: base };
    type Session = { cookie: string; csrf: string; role: string };
    child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: root, env: { ...env, NODE_OPTIONS: "--require=" + JSON.stringify(guard) }, stdio: ["ignore", "ignore", "ignore"],
    });
    for (let index = 0; index < 80; index++) {
      const response = await fetch(base + "/api/health", { signal: AbortSignal.timeout(1500) }).catch(() => null);
      if (response?.ok) { assert.equal((await response.json()).network, "testnet"); break; }
      assert(child.exitCode === null && index < 79, "Loopback HTTP startup failed.");
      await pause(125);
    }
    const call = (session: Session | undefined, route: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) =>
      fetch(base + route, { method, signal: AbortSignal.timeout(7000), headers: { ...(session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {}),
        ...(method !== "GET" ? { origin: base, "content-type": "application/json" } : {}), ...headers },
        ...(method !== "GET" ? { body: JSON.stringify(body ?? {}) } : {}) });
    async function expect(response: Response, status: number) {
      assert.equal(response.status, status, `${step}: unexpected HTTP status`);
      return response.json();
    }
    async function login(email: string, role: string): Promise<Session> {
      const { secret } = auth.enrollPrincipalMfa({ email });
      const response = await call(undefined, "/api/auth/login", "POST", { email, password, otp: totpCode(secret, Date.now()) });
      const cookie = response.headers.get("set-cookie")?.split(";")[0];
      const session = await expect(response, 200);
      assert(cookie && session.principalId && session.merchantId === merchant.id && session.role === role && session.externalWallet === true);
      return { cookie, csrf: session.csrfToken, role };
    }

    step = "auth";
    assert.equal((await call(undefined, "/api/dashboard")).status, 401);
    const owner = await login(merchant.email, "owner"), preparer = await login(clerk.email, "clerk"), approver = await login(reviewer.email, "approver"), readOnly = await login(viewer.email, "viewer");
    pass("Public-only merchant wallet record (no merchant seed in server DB or environment); real MFA and four roles");

    step = "invoice";
    const text = "Please deliver 2 mango and 1 pineapple to Sample District";
    const { parsed } = await expect(await call(preparer, "/api/parse", "POST", { text }), 200);
    assert(parsed.ok); assert.equal(parsed.amountGhs, 45);
    assert.equal((await call(readOnly, "/api/invoices", "POST", { items: parsed.items })).status, 403);
    const invoices: Invoice[] = [];
    for (let index = 0; index < 3; index++) {
      const { invoice } = await expect(await call(preparer, "/api/invoices", "POST", { text, items: parsed.items, parseMethod: parsed.method, asset: "XLM" }), 201);
      assert.equal(invoice.amountGhs, 45); assert.equal(invoice.amountXlm, "3"); assert.equal(invoice.status, "unpaid");
      invoices.push(invoice);
    }
    assert.equal(new Set(invoices.map(i => i.memo)).size, 3);
    pass("GHS 45 synthetic order parsed and three real invoices saved via loopback HTTP");

    step = "receipt reconciliation";
    const payer = Keypair.fromSecret(keys.buyerSecret).publicKey();
    const syntheticHash = (index: number) => index.toString(16).padStart(64, "0");
    const receipts = [
      { id: "synthetic-exact", memo: invoices[0].memo, amount: "3", asset: "XLM" },
      { id: "synthetic-short", memo: invoices[1].memo, amount: "1", asset: "XLM" },
      { id: "synthetic-excess", memo: invoices[2].memo, amount: "4", asset: "XLM" },
      { id: "synthetic-no-reference", memo: null, amount: "1", asset: "XLM" },
      { id: "synthetic-wrong-asset", memo: invoices[1].memo, amount: "1", asset: assetKey("USDC") },
    ];
    await runWithMerchant(local, () => updateStore(store => {
      for (const [index, receipt] of [...receipts, receipts[0]].entries()) {
        const incoming = { ...receipt, pagingToken: String(index + 1), transactionHash: syntheticHash(index + 1),
          from: payer, to: merchant.merchantPublicKey, createdAt: new Date().toISOString() };
        const result = applyPayment(store.invoices, store.payments, incoming, merchant.merchantPublicKey);
        store.invoices = result.invoices;
        if (!store.payments.some(p => p.id === receipt.id)) store.payments.push(result.payment);
      }
    }));
    const dashboard = await expect(await call(readOnly, "/api/dashboard"), 200);
    assert.equal(dashboard.summary.paid, 1); assert.equal(dashboard.summary.underpaid, 1); assert.equal(dashboard.summary.overpaid, 1);
    assert.equal(dashboard.summary.unmatchedPayments, 2); assert.equal(dashboard.summary.invoices, 3);
    assert.equal(dashboard.ledger.exact[0].paidXlm, "3");
    pass("Real matcher read simulated receipts: exact, underpaid, overpaid, two unmatched and no double credit on replay");

    step = "refund review";
    const rid = randomUUID(), oid = randomUUID(), excess = invoices[2];
    const refund = buildUnsignedRefund({ sourcePublicKey: merchant.merchantPublicKey, sequence: "20", destination: payer, amount: "1", asset: "XLM", memo: "RF-" + excess.memo });
    const terms = runWithMerchant(local, () => transactionTerms({ xdr: refund.xdr!, source: merchant.merchantPublicKey, recipient: payer, amount: "1", asset: "XLM", memo: refund.memo, memoType: "text", scope: rid }));
    const proposal: AgentProposal = { id: rid, createdAt: new Date().toISOString(), kind: "money", type: "propose_refund", status: "pending",
      invoiceId: excess.id, paymentId: "synthetic-excess", fingerprint: "synthetic-release-demo", reason: "Synthetic excess requiring refund review",
      decidedBy: "rules", requiresApproval: true, refund, operationId: oid, approvalRevision: terms.revision, approvalExpiresAt: terms.expiresAt };
    await runWithMerchant(local, () => updateStore(store => {
      store.proposals.push(proposal);
      const operation = { id: oid, kind: "refund" as const, resourceId: rid, state: "review" as const, terms, history: [],
        preparation: preparationIdentity() };
      (store.financialOperations ??= []).push(operation);
    }));
    const reviewRoute = `/api/agent/proposals/${rid}/approve`;
    assert.equal((await call(preparer, reviewRoute, "POST", { revision: terms.revision })).status, 403);
    const { proposal: approved } = await expect(await call(approver, reviewRoute, "POST", { revision: terms.revision }), 200);
    assert.equal(approved.status, "approved"); assert.equal(approved.refundTxHash, undefined);
    pass("Clerk denied refund approval; separate approver released exact unsigned synthetic refund, not sent");

    step = "withdrawal review and simulated settlement";
    const headers = { "Idempotency-Key": `offline-release-${randomUUID()}` };
    const authChallenge = await expect(await call(preparer, "/api/cashouts/challenge", "POST", { anchor: "mock" }), 200);
    const envelope = TransactionBuilder.fromXDR(authChallenge.challengeXdr, Networks.TESTNET);
    assert(envelope instanceof Transaction && envelope.signatures.length > 0 &&
      envelope.operations.length > 0 && envelope.operations.every(operation => operation.type === "manageData"));
    envelope.sign(externalSigner); // SEP-10 sign-in challenge only, never the withdrawal payment.
    const cashoutBody = { anchor: "mock", amount: "2", challengeBinding: authChallenge.challengeBinding, signedChallenge: envelope.toXDR() };
    const { cashout } = await expect(await call(preparer, "/api/cashouts", "POST", cashoutBody, headers), 201);
    assert.equal(cashout.status, "incomplete");
    const again = await call(preparer, "/api/cashouts", "POST", cashoutBody, headers);
    assert(again.ok); assert.equal((await again.json()).cashout.id, cashout.id);
    const form = await call(preparer, "/mock-anchor/sep24/webapp/submit", "POST",
      { id: cashout.anchorTxId, amount: "2", momoNetwork: "MTN MoMo", momoNumber: "0240000000" });
    assert.equal(form.status, 200);
    await runWithMerchant(local, () => refreshCashout(cashout.id, { sequence: async () => "30" }));
    const awaiting = (await expect(await call(approver, "/api/cashouts"), 200)).cashouts.find((row: { id: string }) => row.id === cashout.id);
    assert.equal(awaiting.paymentPlan.xdr, null);
    const withdrawalRoute = `/api/cashouts/${cashout.id}/approve`;
    assert.equal((await call(preparer, withdrawalRoute, "POST", { revision: awaiting.approval.revision })).status, 403);
    assert.equal((await call(approver, withdrawalRoute, "POST", { revision: awaiting.approval.revision })).status, 200);
    const operation = (await runWithMerchant(local, loadStore)).financialOperations!.find(op => op.resourceId === cashout.id)!;
    const wt = operation.terms!; assert.equal(wt.amount, "2.0000000"); assert(operation.authorization?.principalId === reviewer.id);
    assert.equal((await expect(await call(readOnly, "/api/cashouts"), 200)).cashouts[0].paymentPlan.xdr, null);
    await runWithMerchant(local, async () => {
      const mock = await loadMockAnchor();
      assert.ok(receivePayment(mock, { hash: wt.hash, memo: wt.memo, asset: assetKey("USDC"), amount: wt.amount, from: wt.source }));
      completeDuePayouts(mock, 0); await saveMockAnchor(mock);
      const closedAt = new Date(Date.parse(operation.authorization!.approvedAt) + 1000).toISOString();
      const ledger = async () => ({ memo: wt.memo, memoType: "text" as const, to: wt.recipient, asset: wt.asset, amount: wt.amount, closedAt });
      assert.equal((await refreshCashout(cashout.id, { ledger })).status, "completed");
    });
    const completed = (await expect(await call(owner, "/api/cashouts"), 200)).cashouts[0];
    assert.equal(completed.status, "completed"); assert.equal(completed.mock, true);
    pass("MOCK 2-USDC withdrawal: external sign-in challenge, same request reused, unsigned exact review, simulated ledger and MoMo accepted separately");

    step = "logout";
    for (const session of [owner, preparer, approver, readOnly]) {
      await expect(await call(session, "/api/auth/logout", "POST"), 200);
      assert.equal((await call(session, "/api/dashboard")).status, 401);
    }
    pass("All four sessions revoked and protected dashboard denied");
    console.log(JSON.stringify({ mode: "OFFLINE SYNTHETIC REHEARSAL", onChainTransfers: 0, realMoMoPayouts: 0, paymentEnvelopesSigned: 0, checks }, null, 2));
  } catch (error) {
    const label = error instanceof Error && error.name === "AssertionError" ? "assertion failed" : "local operation failed";
    throw Error(`Offline rehearsal failed at ${step}: ${label}.`);
  } finally {
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      await Promise.race([once(child, "exit"), pause(3000)]);
      if (child.exitCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
    }
    await rm(dir, { recursive: true, force: true });
  }
}
main().catch(error => { console.error(error instanceof Error ? error.message : "Offline rehearsal failed."); process.exitCode = 1; });
