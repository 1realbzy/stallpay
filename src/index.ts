import { initializeMerchantAuth, listMerchantContexts, login, logout, requireMerchant, sessionInfo, staffList, type AuthIdentity } from "./merchantAuth.ts";
import { merchantContext, runWithMerchant } from "./merchantContext.ts";
import { assertRecoveryCleared } from "./database.ts";
import express from "express";
import { localDemoSecurity, localNotFound, safeHttpError } from "./httpSecurity.ts";
import path from "node:path";
import { config } from "./config.ts";
import {
  approveProposal,
  rejectProposal,
  runAgentOnce,
  updatePolicy,
} from "./agent.ts";
import {
  confirmInvoice,
  dashboard,
  invoiceView,
  parseAndPrice,
  refreshProofs,
  simulateBuyerPayment,
  syncPayments,
} from "./invoices.ts";
import { ROOT_DIR } from "./config.ts";
import { loadProofs } from "./proofs.ts";
import { parseAnchorChoice } from "./cashoutProvider.ts";
import { withdrawalChallenge, approveCashout, publicCashout, publicProof, refreshCashout, refreshOpenCashouts, startCashout } from "./cashout.ts";
import { handleMockAnchor, pollMockAnchor } from "./mockAnchor.ts";
import { loadStore } from "./store.ts";
import { explorerTxUrl, submitFeeBumpedPayment } from "./stellar.ts";

initializeMerchantAuth();
assertRecoveryCleared();

const app = express();
app.disable("x-powered-by");
app.set("case sensitive routing",true);
let protectLoopback = localDemoSecurity(config.port);
app.use((req, res, next) => protectLoopback(req, res, next));
app.use(express.json({ limit: "32kb" }));
app.use(express.static(path.join(ROOT_DIR, "public")));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, network: "testnet", name: "StallPay" });
});

app.post("/api/auth/login", async (req,res)=>{ await login(req,res); });
// Everything after the public health/login/static endpoints is scoped to
// the server-resolved merchant session; query/body/headers never select a tenant.
app.use(requireMerchant);
app.get("/api/auth/session",(_req,res)=>sessionInfo(res));
app.post("/api/auth/logout",(_req,res)=>logout(res));
app.get("/api/staff",(_req,res)=>staffList(res));

app.get("/api/dashboard", async (_req, res) => {
  try {
    res.json(await dashboard());
  } catch (error) {
    res.status(500).json({ error: messageOf(error) });
  }
});

// Fee sponsorship: a customer signs a payment to the merchant (G or one of its
// M addresses) and posts the XDR; the merchant wraps it in a fee-bump and pays
// the network fee. Only payments to the merchant in XLM/USDC are accepted.
app.post("/api/fee-bump", async (req, res) => {
  try {
    const xdr = String(req.body?.xdr ?? "");
    if (!xdr) {
      res.status(400).json({ error: "Send { xdr } of a signed payment to the merchant." });
      return;
    }
    const result = await submitFeeBumpedPayment(xdr);
    res.json({ ...result, explorerUrl: explorerTxUrl(result.hash) });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

// ── MOCK anchor (test double for a SEP-24 anchor; no real mobile money) ──
app.all("/mock-anchor/*splat", async (req, res) => {
  if(merchantContext()?.externalWallet&&!["/mock-anchor/sep24/webapp","/mock-anchor/sep24/webapp/submit"].includes(req.path)){res.status(403).json({error:"Use the bound StallPay wallet challenge flow."});return;}
  const url = new URL(req.originalUrl, config.publicUrl);
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v ?? "")]));
  const result = await handleMockAnchor(req.method, url, headers, (req.body ?? {}) as Record<string, unknown>);
  res.setHeader("X-StallPay-Mock", "true");
  if (result.html) res.status(result.status).type("html").send(
    result.html.replace("<head>",`<head><meta name="stallpay-csrf" content="${(res.locals.identity as AuthIdentity).csrf}">`).replaceAll("<style>", `<style nonce="${res.locals.cspNonce}">`).replaceAll("<script>", `<script nonce="${res.locals.cspNonce}">`)
  );
  else res.status(result.status).json(result.body);
});

// Cash-out to mobile money via SEP-24. anchor "mock" (default) or "testanchor".
app.get("/api/cashouts", async (_req, res) => {
  try {
    const store = await loadStore();
    res.json({ cashouts: [...(store.cashouts ?? [])].reverse().map((r) => publicCashout(r, store.financialOperations)) });
  } catch (error) {
    res.status(500).json({ error: messageOf(error) });
  }
});

app.post("/api/cashouts/challenge",async(req,res)=>{try{res.json(await withdrawalChallenge(parseAnchorChoice(req.body?.anchor)));}catch(error){res.status(400).json({error:messageOf(error)});}});
app.post("/api/cashouts", async (req, res) => {
  try {
    const anchor = parseAnchorChoice(req.body?.anchor);
    if (typeof req.body?.amount !== "string") throw new Error("Send the exact withdrawal amount as a decimal string.");
    const record = await startCashout({ anchor, amount: req.body.amount, idempotencyKey: String(req.header("Idempotency-Key") ?? ""), signedChallenge:typeof req.body?.signedChallenge==="string"?req.body.signedChallenge:undefined, challengeBinding:typeof req.body?.challengeBinding==="string"?req.body.challengeBinding:undefined });
    res.status(201).json({ cashout: publicCashout(record, (await loadStore()).financialOperations) });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.post("/api/cashouts/:id/refresh", async (req, res) => {
  try {
    await pollMockAnchor();
    const record = await refreshCashout(req.params.id);
    res.json({ cashout: publicCashout(record, (await loadStore()).financialOperations) });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.post("/api/cashouts/:id/approve", async (req, res) => {
  try {
    const record = await approveCashout(req.params.id, String(req.body?.revision ?? ""));
    res.json({ cashout: publicCashout(record, (await loadStore()).financialOperations) });
  } catch (error) { res.status(400).json({ error: messageOf(error) }); }
});

// Payment proof log: every payment StallPay has seen, newest first.
// Persisted within each merchant's transactional SQLite partition.
app.get("/api/proofs", async (_req, res) => {
  try {
    const store = await loadStore();
    const proofs = (await loadProofs()).reverse().map((p) => publicProof(p, store));
    res.json({
      network: "testnet",
      count: proofs.length,
      storedIn: "merchant-scoped SQLite",
      proofs,
    });
  } catch (error) {
    res.status(500).json({ error: messageOf(error) });
  }
});

app.post("/api/parse", async (req, res) => {
  try {
    const text = String(req.body?.text ?? "");
    res.json(await parseAndPrice(text));
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.post("/api/invoices", async (req, res) => {
  try {
    const items = req.body?.items;
    if (!Array.isArray(items) || items.length === 0) {
      res.status(400).json({
        error: "Confirm the items first. POST /api/parse, review them, then send the confirmed items.",
      });
      return;
    }
    const invoice = await confirmInvoice({
      sourceText: String(req.body?.text ?? ""),
      items,
      note: req.body?.note != null ? String(req.body.note) : undefined,
      parseMethod: req.body?.parseMethod === "llm" ? "llm" : "regex",
      asset: req.body?.asset != null ? String(req.body.asset) : "XLM",
    });
    const view = await invoiceView(invoice.id);
    res.status(201).json(view);
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.get("/api/invoices/:id", async (req, res) => {
  try {
    const view = await invoiceView(req.params.id);
    if (!view) {
      res.status(404).json({ error: "Invoice not found" });
      return;
    }
    res.json(view);
  } catch (error) {
    res.status(500).json({ error: messageOf(error) });
  }
});

app.post("/api/sync", async (_req, res) => {
  try {
    const sync = await syncPayments();
    const agent = await runAgentOnce();
    res.json({ ...sync, agent: { proposed: agent.proposed, noops: agent.noops, ranAt: agent.ranAt } });
  } catch (error) {
    res.status(503).json({ error: "Testnet reconciliation is unavailable. Check recorded status before retrying." });
  }
});

app.post("/api/agent/run", async (_req, res) => {
  try {
    const sync = await syncPayments();
    const agent = await runAgentOnce();
    res.json({ sync: sync.summary, agent });
  } catch (error) {
    res.status(503).json({ error: "Testnet reconciliation is unavailable. Check recorded status before retrying." });
  }
});

app.post("/api/agent/policy", async (req, res) => {
  try {
    const policy = await updatePolicy({
      enabled: req.body?.enabled,
      requireApprovalForMessages: req.body?.requireApprovalForMessages,
      requireApprovalForMoney: true,
      maxAutoChases: req.body?.maxAutoChases != null ? Number(req.body.maxAutoChases) : undefined,
      chaseDelayMs: req.body?.chaseDelayMs != null ? Number(req.body.chaseDelayMs) : undefined,
    });
    res.json({ policy });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.post("/api/agent/proposals/:id/approve", async (req, res) => {
  try {
    const proposal = await approveProposal(req.params.id, {
      chosenInvoiceId: req.body?.chosenInvoiceId ? String(req.body.chosenInvoiceId) : undefined,
      revision: req.body?.revision ? String(req.body.revision) : undefined,
    });
    let followUp = null;
    if (proposal.type === "suggest_match") {
      await refreshProofs();
      followUp = await runAgentOnce();
    }
    res.json({ proposal, followUp: followUp ? { proposed: followUp.proposed, ranAt: followUp.ranAt } : null });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.post("/api/agent/proposals/:id/reject", async (req, res) => {
  try {
    const proposal = await rejectProposal(req.params.id, req.body?.reason ? String(req.body.reason) : "");
    res.json({ proposal });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.post("/api/demo-pay", async (req, res) => {
  try {
    const result = await simulateBuyerPayment({
      memo: req.body?.memo ? String(req.body.memo) : undefined,
      amount: req.body?.amount ? String(req.body.amount) : undefined,
      omitMemo: Boolean(req.body?.omitMemo),
      asset: req.body?.asset ? String(req.body.asset) : undefined,
      toMuxed: Boolean(req.body?.toMuxed),
    });
    // Give Horizon a moment, then sync so the UI can refresh in one step.
    await wait(2000);
    const synced = await syncPayments();
    const agent = await runAgentOnce();
    res.json({ payment: result, sync: synced.summary, agent: { proposed: agent.proposed, ranAt: agent.ranAt } });
  } catch (error) {
    res.status(400).json({ error: messageOf(error) });
  }
});

app.use(localNotFound);
app.use(safeHttpError);

const server = app.listen(config.port, "127.0.0.1", () => {
  if (config.port === 0) {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected a bound loopback TCP address");
    config.port = address.port;
    if (!process.env.PUBLIC_URL) config.publicUrl = `http://127.0.0.1:${address.port}`;
    protectLoopback = localDemoSecurity(address.port);
  }
  console.log(`StallPay running on http://localhost:${config.port} (Stellar Testnet)`);
});

let polling = false;
const timer = setInterval(() => {
  if (polling) return;
  polling = true;
  (async()=>{
    for (const merchant of listMerchantContexts()) {
      try { await runWithMerchant(merchant,async()=>{ await syncPayments(); await runAgentOnce(); await pollMockAnchor(); await refreshOpenCashouts(); }); }
      catch { console.error("Merchant reconciliation poll failed"); }
    }
  })()
    .catch(()=>console.error("Merchant poll initialization failed"))
    .finally(() => {
      polling = false;
    });
}, config.pollMs);

function shutdown() {
  clearInterval(timer);
  server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message.includes("XDR Read Error")) return "Invalid transaction envelope.";
  if (!(error instanceof Error)) return "Unexpected error";
  if (/SQLITE|database|stack|ENOENT|EACCES|secret|token|credential|authorization:|Bearer|\bS[A-Z2-7]{55}\b/i.test(error.message)) return "Request could not be completed safely.";
  return error.message.slice(0,300);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
