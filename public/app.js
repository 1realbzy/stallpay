const sampleOrder =
  "Hi, please I want 2 Tropi Twist pineapple and 1 mango. Deliver to East Legon. Thanks";

const orderText = document.getElementById("order-text");
const orderStatus = document.getElementById("order-status");
const preview = document.getElementById("preview");
const invoiceDetail = document.getElementById("invoice-detail");
const invoiceEmpty = document.getElementById("invoice-empty");
const invoiceStatus = document.getElementById("invoice-status");
const workspaceStatus = document.getElementById("workspace-status");
const cashoutStatus = document.getElementById("cashout-status");
const operationLocks = new Set();
let permissions = new Set();

function can(permission) { return permissions.has(permission); }

async function runOnce(key, button, action) {
  if (operationLocks.has(key)) return;
  operationLocks.add(key);
  if (button) button.disabled = true;
  try { await action(); }
  finally {
    operationLocks.delete(key);
    if (button?.isConnected) button.disabled = false;
  }
}

function unreliable(error) {
  return !error.status || error.status >= 500;
}

function settlementStatus(cashout) {
  switch (cashout.status) {
    case "incomplete": return "Anchor form required";
    case "pending_user_transfer_start": return cashout.approval?.state === "released" || cashout.paymentPlan?.sep7Tx ? "Approved. Waiting for wallet payment" : "Exact transaction needs review";
    case "pending_user_transfer_complete":
    case "pending_stellar": return "Waiting for Testnet payment confirmation";
    case "pending_external":
    case "pending_anchor": return cashout.mock ? "Simulated payout pending" : "Anchor settlement pending";
    case "unknown_settlement": return "Settlement not verified";
    case "completed": return cashout.mock ? "Testnet payment recorded; simulated payout complete" : "Testnet withdrawal complete";
    case "error":
    case "expired": return "Stopped. Check status before taking action";
    default: return String(cashout.status || "Not reported").replaceAll("_", " ");
  }
}

let currentInvoiceId = null;
let catalogue = [];
let ghsPerXlm = 15;
let ghsPerUsdc = 12;
let draft = null;
let invoiceBusy = false;
let refreshGeneration = 0;
let invoiceSnapshot = "";

document.getElementById("sample-btn").addEventListener("click", () => {
  orderText.value = sampleOrder;
  draft = null;
  preview.hidden = true;
  preview.innerHTML = "";
  orderStatus.textContent = "Sample Tropi Twist order loaded. Review it before you confirm.";
});

document.getElementById("review-btn").addEventListener("click", reviewOrder);
document.getElementById("sync-btn").addEventListener("click", event => runOnce("sync", event.currentTarget, () => refresh({ sync: true })));
document.getElementById("policy-form").addEventListener("submit", savePolicy);
document.getElementById("cashout-form").addEventListener("submit", startCashout);

let cashoutBusy = false;
let externalWallet = false;
let cashoutChallenge = null;

const challengeBox = document.getElementById("cashout-external-challenge");
const unsignedChallengeField = document.getElementById("cashout-unsigned-challenge");
const signedChallengeField = document.getElementById("cashout-signed-challenge");
const cashoutStart = document.getElementById("cashout-start");

function resetCashoutChallenge() {
  cashoutChallenge = null;
  unsignedChallengeField.value = "";
  signedChallengeField.value = "";
  challengeBox.hidden = true;
  cashoutStart.textContent = externalWallet ? "Get wallet sign-in challenge" : "Start Testnet withdrawal";
}

document.getElementById("cashout-copy-challenge").addEventListener("click", () =>
  copyText(unsignedChallengeField.value, "Testnet sign-in challenge copied.", cashoutStatus));
document.getElementById("cashout-clear-challenge").addEventListener("click", () => {
  resetCashoutChallenge();
  cashoutStatus.textContent = "Challenge discarded. Check existing withdrawal status before starting another request.";
});
for (const id of ["cashout-amount", "cashout-anchor"]) {
  document.getElementById(id).addEventListener("change", () => {
    if (cashoutChallenge) {
      resetCashoutChallenge();
      cashoutStatus.textContent = "Withdrawal details changed. Get a new wallet sign-in challenge.";
    }
  });
}
async function startCashout(event) {
  event.preventDefault();
  if (cashoutBusy) return;
  cashoutBusy = true;
  const submitButton = event.submitter;
  if (submitButton) submitButton.disabled = true;
  const status = document.getElementById("cashout-status");
  status.textContent = "Signing in to the anchor (SEP-10) and starting the withdrawal…";
  try {
    const amount = document.getElementById("cashout-amount").value;
    const anchor = document.getElementById("cashout-anchor").value;
    const previous = JSON.parse(sessionStorage.getItem("stallpay-cashout-request:"+activeMerchantId) || "null");
    const request = previous?.amount === amount && previous?.anchor === anchor ? previous : { amount, anchor, key: crypto.randomUUID() };
    sessionStorage.setItem("stallpay-cashout-request:"+activeMerchantId, JSON.stringify(request));
    let authorization = {};
    if (externalWallet) {
      if (!cashoutChallenge || cashoutChallenge.amount !== amount || cashoutChallenge.anchor !== anchor) {
        resetCashoutChallenge();
        const result = await api("/api/cashouts/challenge", { method: "POST", body: JSON.stringify({ anchor }) });
        if (typeof result.challengeXdr !== "string" || !/^[a-f0-9]{64}$/i.test(result.challengeBinding))
          throw new Error("The anchor did not return a valid sign-in challenge.");
        if (amount !== document.getElementById("cashout-amount").value || anchor !== document.getElementById("cashout-anchor").value) {
          status.textContent = "Withdrawal details changed while loading. Get a new challenge.";
          return;
        }
        cashoutChallenge = { amount, anchor, binding: result.challengeBinding };
        unsignedChallengeField.value = result.challengeXdr;
        challengeBox.hidden = false;
        cashoutStart.textContent = "Start Testnet withdrawal with signed challenge";
        unsignedChallengeField.focus();
        status.textContent = "Review and sign the Testnet sign-in challenge in your wallet. No payment was requested.";
        return;
      }
      const signedChallenge = signedChallengeField.value.replace(/\s+/g, "");
      if (!/^[A-Za-z0-9+/]{96,15998}={0,2}$/.test(signedChallenge)) {
        status.textContent = "Paste the signed challenge envelope, not a wallet secret.";
        signedChallengeField.focus();
        return;
      }
      authorization = { signedChallenge, challengeBinding: cashoutChallenge.binding };
    }
    const result = await api("/api/cashouts", {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": request.key },
      body: JSON.stringify({ amount, anchor, ...authorization }),
    });
    sessionStorage.removeItem("stallpay-cashout-request:"+activeMerchantId);
    resetCashoutChallenge();
    const cashout = result.cashout;
    const reference = cashout.anchorTxId.slice(0, 8);
    status.textContent = cashout.status === "incomplete"
      ? `Withdrawal ${reference}… ready. Open the anchor form below. Nothing was sent.`
      : `Withdrawal ${reference}… found. Check its current status below before taking any further action.`;
    await refresh();
  } catch (error) {
    if (externalWallet) resetCashoutChallenge();
    status.textContent = (externalWallet || unreliable(error))
      ? `${error.message} Check the withdrawal list first. If needed, retry the same amount and anchor to reuse the original request.` : error.message;
  } finally { cashoutBusy = false; if (submitButton) submitButton.disabled = false; }
}

function renderCashouts(cashouts) {
  const list = document.getElementById("cashout-list");
  if (!list) return;
  if (!cashouts.length) {
    list.innerHTML = `<p class="muted">No cash-outs yet.</p>`;
    return;
  }
  list.innerHTML = cashouts
    .map((c) => {
      const t = c.transaction || {};
      const plan = c.paymentPlan;
      const history = (c.history || [])
        .map((h) => `<li><span class="badge">${escapeHtml(h.status)}</span> ${new Date(h.at).toLocaleTimeString()}${h.stellarTxId ? ` · <a href="https://stellar.expert/explorer/testnet/tx/${escapeHtml(h.stellarTxId)}" target="_blank" rel="noreferrer">${shorten(h.stellarTxId)}</a>` : ""}</li>`)
        .join("");
      return `<div class="proposal cashout">
        <h3>${c.mock ? `<span class="pill warn">MOCK</span> ` : ""}${escapeHtml(c.anchor)} · <span class="badge">${escapeHtml(settlementStatus(c))}</span></h3>
        <p>${escapeHtml(t.amount_in || c.amountRequested)} USDC${t.amount_fee ? ` · fee ${escapeHtml(t.amount_fee)}` : ""}${t.amount_out ? ` · out ${escapeHtml(t.amount_out)} ${escapeHtml(String(t.amount_out_asset || "").replace("iso4217:", ""))}${c.mock ? " (mock rate)" : ""}` : ""}${t.momo_network ? ` · ${escapeHtml(t.momo_network)} ${escapeHtml(t.momo_number_masked || "")}${c.mock ? " (MOCK)" : ""}` : ""}</p>
        <p class="mono">Anchor tx ${escapeHtml(c.anchorTxId)}${t.withdraw_memo ? ` · memo ${escapeHtml(t.withdraw_memo)} (${escapeHtml(t.withdraw_memo_type || "text")})` : ""}</p>
        ${c.status === "incomplete" && c.interactiveUrl && can("withdrawal.prepare") ? `<p><a href="${escapeHtml(c.interactiveUrl)}" target="_blank" rel="noreferrer">Open the anchor form${c.mock ? " (simulated)" : ""}</a></p>` : c.status === "incomplete" ? `<p class="muted">Waiting for the original preparer to complete the anchor form.</p>` : ""}
        ${plan && c.status === "pending_user_transfer_start" ? `<p>Review ${escapeHtml(plan.amount)} USDC to <span class="mono">${escapeHtml(plan.destination)}</span> with memo <span class="mono">${escapeHtml(plan.memo)}</span>.</p>
          ${c.approval ? `<p>Expires ${escapeHtml(new Date(c.approval.expiresAt).toLocaleString())}</p>` : ""}
          ${plan.sep7Tx && can("financial.approve") ? `<p>Approved unsigned transaction. Compare it against the withdrawal above before signing in a Testnet wallet.</p><p class="sep7 mono">${escapeHtml(plan.sep7Tx)}</p><button type="button" class="secondary" data-copy-wallet="${escapeHtml(plan.sep7Tx)}">Copy Testnet wallet request</button>` : c.approval?.state === "review" ? can("financial.approve") ? `<button type="button" data-cashout-approve="${escapeHtml(c.id)}" data-revision="${escapeHtml(c.approval.revision)}">Approve exact withdrawal</button>` : `<p class="muted">Waiting for a separate merchant approver.</p>` : c.approval?.state === "released" ? `<p class="muted">The unsigned wallet request is available only in the original approver’s session.</p>` : ""}
          ` : ""}
        ${c.memoCheck ? `<p>${c.memoCheck.ok ? "Ledger check: the payment matches the original plan." : `Memo check failed: ${escapeHtml(c.memoCheck.problems.join(" "))}`}</p>` : ""}
        ${c.status === "unknown_settlement" ? `<p class="muted">Settlement is not verified. Do not send another payment. Check status again.</p>` : ""}
        ${t.external_transaction_id ? `<p>Payout ref ${escapeHtml(t.external_transaction_id)}</p>` : ""}
        <ol class="history">${history}</ol>
        ${can("reconcile.run") ? `<div class="row"><button type="button" class="secondary" data-cashout-refresh="${escapeHtml(c.id)}">Check withdrawal status</button></div>` : ""}
      </div>`;
    })
    .join("");
  list.querySelectorAll("[data-copy-wallet]").forEach((button) =>
    button.addEventListener("click", () => copyText(button.dataset.copyWallet, "Testnet wallet request copied.", cashoutStatus)));
  list.querySelectorAll("[data-cashout-approve]").forEach((button) =>
    button.addEventListener("click", () => runOnce("cashout-approve", button, async () => {
      cashoutStatus.textContent = "Reviewing the exact withdrawal…";
      try {
        await api(`/api/cashouts/${button.dataset.cashoutApprove}/approve`, { method: "POST", body: JSON.stringify({ revision: button.dataset.revision }) });
        cashoutStatus.textContent = "Withdrawal approved. No payment was sent. Verify the exact request in your Testnet wallet before signing.";
      } catch (error) {
        cashoutStatus.textContent = `${error.message} Check the updated status before trying again.`;
      }
      await refresh();
    })));
  list.querySelectorAll("[data-cashout-refresh]").forEach((button) =>
    button.addEventListener("click", () => runOnce("cashout-refresh", button, async () => {
      try {
        await api(`/api/cashouts/${button.dataset.cashoutRefresh}/refresh`, { method: "POST", body: "{}" });
        cashoutStatus.textContent = "Withdrawal status checked.";
        await refresh();
      } catch (error) { cashoutStatus.textContent = error.message; }
    })));
}

async function reviewOrder() {
  orderStatus.textContent = "Reading the order…";
  try {
    const response = await api("/api/parse", {
      method: "POST",
      body: JSON.stringify({ text: orderText.value }),
    });
    catalogue = response.catalogue || catalogue;
    ghsPerXlm = response.ghsPerXlm || ghsPerXlm;
    ghsPerUsdc = response.ghsPerUsdc || ghsPerUsdc;
    draft = {
      asset: "XLM",
      text: orderText.value,
      note: response.parsed.note || "",
      parseMethod: response.parsed.method,
      items: (response.parsed.items || []).map((item) => ({
        productId: item.productId,
        quantity: item.quantity,
        confidence: item.confidence,
        flags: item.flags || [],
      })),
      flags: response.parsed.flags || [],
      unknownMentions: response.parsed.unknownMentions || [],
      needsReview: Boolean(response.parsed.needsReview),
      error: response.parsed.ok ? "" : response.parsed.error || "Could not parse that order",
    };
    if (draft.items.length === 0) {
      draft.items.push({ productId: catalogue[0]?.id || "pineapple", quantity: 1, confidence: "low", flags: ["quantity_unclear"] });
    }
    renderReview();
    orderStatus.textContent = draft.needsReview
      ? "Check the flagged items, edit if needed, then confirm."
      : "Check the items and quantities, then confirm to create the invoice.";
  } catch (error) {
    orderStatus.textContent = error.message;
  }
}

function renderReview() {
  if (!draft) {
    preview.hidden = true;
    preview.innerHTML = "";
    return;
  }

  const flags = [
    ...draft.flags.map((flag) => flag.message),
    ...draft.unknownMentions.map((mention) => mention.message),
  ];
  if (draft.error) flags.unshift(draft.error);
  const totals = reviewTotals();

  preview.hidden = false;
  preview.innerHTML = `
    ${flags.length ? `<div class="flag-box" role="status">${flags.map((message) => `<p>${escapeHtml(message)}</p>`).join("")}</div>` : ""}
    <table class="review-table">
      <thead>
        <tr>
          <th>Item</th>
          <th>Qty</th>
          <th>Line</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${draft.items
          .map((item, index) => {
            const product = findCatalogue(item.productId);
            const line = product ? product.priceGhs * Number(item.quantity || 0) : 0;
            const flagged = item.confidence === "low" || (item.flags || []).length;
            return `<tr class="${flagged ? "flagged" : ""}">
              <td>
                <select data-item="${index}" data-field="productId">
                  ${catalogue
                    .map(
                      (productOption) =>
                        `<option value="${escapeHtml(productOption.id)}" ${productOption.id === item.productId ? "selected" : ""}>${escapeHtml(productOption.name)} — GHS ${productOption.priceGhs}</option>`,
                    )
                    .join("")}
                </select>
                ${flagged ? `<p class="flag-note">Needs a check</p>` : ""}
              </td>
              <td><input data-item="${index}" data-field="quantity" type="number" min="1" step="1" value="${escapeHtml(String(item.quantity))}" /></td>
              <td>GHS ${line || "—"}</td>
              <td><button type="button" class="secondary" data-remove="${index}">Remove</button></td>
            </tr>`;
          })
          .join("")}
      </tbody>
    </table>
    <div class="row">
      <button type="button" class="secondary" id="add-item-btn">Add item</button>
    </div>
    <label for="review-note">Delivery note</label>
    <input id="review-note" type="text" value="${escapeHtml(draft.note)}" />
    <label for="review-asset">Ask the customer to pay in</label>
    <select id="review-asset">
      <option value="XLM" ${draft.asset === "XLM" ? "selected" : ""}>XLM (Testnet)</option>
      <option value="USDC" ${draft.asset === "USDC" ? "selected" : ""}>USDC (Circle Testnet)</option>
    </select>
    <p><strong>GHS ${totals.amountGhs}</strong> at the demo rate is <strong>${totals.amount} ${draft.asset}</strong>.</p>
    <div class="row">
      <button type="button" id="confirm-btn" ${totals.ok ? "" : "disabled"}>Confirm and create invoice</button>
    </div>
  `;

  document.getElementById("review-asset").addEventListener("change", (event) => {
    draft.asset = event.target.value === "USDC" ? "USDC" : "XLM";
    renderReview();
  });
  preview.querySelectorAll("select[data-item], input[data-item]").forEach((field) => {
    field.addEventListener("change", onDraftFieldChange);
    field.addEventListener("input", onDraftFieldChange);
  });
  preview.querySelectorAll("button[data-remove]").forEach((button) => {
    button.addEventListener("click", () => {
      draft.items.splice(Number(button.getAttribute("data-remove")), 1);
      renderReview();
    });
  });
  document.getElementById("add-item-btn").addEventListener("click", () => {
    draft.items.push({
      productId: catalogue[0]?.id || "pineapple",
      quantity: 1,
      confidence: "high",
      flags: [],
    });
    renderReview();
  });
  document.getElementById("review-note").addEventListener("input", (event) => {
    draft.note = event.target.value;
  });
  document.getElementById("confirm-btn").addEventListener("click", confirmInvoice);
}

function onDraftFieldChange(event) {
  const index = Number(event.target.getAttribute("data-item"));
  const field = event.target.getAttribute("data-field");
  if (!draft?.items[index]) return;
  if (field === "quantity") {
    draft.items[index].quantity = Number(event.target.value);
    draft.items[index].confidence = "high";
    draft.items[index].flags = [];
  }
  if (field === "productId") {
    draft.items[index].productId = event.target.value;
    draft.items[index].confidence = "high";
    draft.items[index].flags = [];
  }
  renderReview();
}

function reviewTotals() {
  let amountGhs = 0;
  let ok = draft.items.length > 0;
  for (const item of draft.items) {
    const product = findCatalogue(item.productId);
    const quantity = Number(item.quantity);
    if (!product || !Number.isInteger(quantity) || quantity <= 0) {
      ok = false;
      continue;
    }
    amountGhs += product.priceGhs * quantity;
  }
  const rate = draft.asset === "USDC" ? ghsPerUsdc : ghsPerXlm;
  return { ok, amountGhs, amount: ghsToUnits(amountGhs, rate) };
}

async function confirmInvoice() {
  if (!draft || invoiceBusy) return;
  const totals = reviewTotals();
  if (!totals.ok) {
    orderStatus.textContent = "Fix the items and quantities before you confirm.";
    return;
  }
  invoiceBusy = true;
  const button = document.getElementById("confirm-btn");
  if (button) button.disabled = true;
  orderStatus.textContent = "Creating the invoice…";
  try {
    const response = await api("/api/invoices", {
      method: "POST",
      body: JSON.stringify({
        text: draft.text,
        items: draft.items.map((item) => ({ productId: item.productId, quantity: Number(item.quantity) })),
        note: draft.note,
        parseMethod: draft.parseMethod,
        asset: draft.asset,
      }),
    });
    currentInvoiceId = response.invoice.id;
    invoiceStatus.textContent = "Invoice created. Review the Testnet payment request before sharing.";
    draft = null;
    preview.hidden = true;
    preview.innerHTML = "";
    orderStatus.textContent = `Invoice ${response.invoice.memo} is ready. Copy the WhatsApp reply into the chat.`;
    renderInvoice(response);
    await refresh();
  } catch (error) {
    orderStatus.textContent = unreliable(error) ? `${error.message} Check the invoice ledger before creating the order again.` : error.message;
  } finally { invoiceBusy = false; if (button?.isConnected) button.disabled = false; }
}

async function refresh(options = {}) {
  const generation = ++refreshGeneration;
  try {
    if (options.sync) {
      workspaceStatus.textContent = "Checking Stellar Testnet for payments…";
      await api("/api/sync", { method: "POST", body: "{}" });
    }
    if (!can("ledger.read")) {
      workspaceStatus.textContent = "Your role cannot view the ledger. Ask the pilot operator for access.";
      return;
    }
    const data = await api("/api/dashboard");
    if (!signedIn || generation !== refreshGeneration) return;
    catalogue = data.catalogue || catalogue;
    ghsPerXlm = data.ghsPerXlm || ghsPerXlm;
    ghsPerUsdc = data.ghsPerUsdc || ghsPerUsdc;
    renderDashboard(data);
    if (options.sync) workspaceStatus.textContent = "Testnet payments checked. Review any ledger exceptions.";
    if (currentInvoiceId) {
      const invoiceId = currentInvoiceId;
      const view = await api(`/api/invoices/${invoiceId}`);
      if (signedIn && invoiceId === currentInvoiceId && generation === refreshGeneration) renderInvoice(view);
    }
  } catch (error) {
    if (signedIn && generation === refreshGeneration) workspaceStatus.textContent = error.message;
  }
}
function renderDashboard(data) {
  document.getElementById("merchant-key").innerHTML = `<a href="${data.merchantExplorerUrl}" target="_blank" rel="noreferrer">${data.merchantPublicKey}</a>`;
  const balancesAvailable = /^\d+(?:\.\d+)?$/.test(String(data.balanceXlm));
  document.getElementById("merchant-balance").textContent = !balancesAvailable
    ? "Testnet balance unavailable."
    : data.hasUsdcTrustline ? `${data.balanceXlm} XLM · ${data.balanceUsdc} USDC`
    : `${data.balanceXlm} XLM · USDC not configured. Contact the pilot operator.`;
  document.getElementById("rate-pill").textContent = `${data.ghsPerXlm} GHS = 1 XLM · ${data.ghsPerUsdc} GHS = 1 USDC (demo rates)`;
  renderProofs(data.proofs || []);
  renderCashouts(data.cashouts || []);
  const s = data.summary;
  document.getElementById("summary-counts").innerHTML = [
    chip(s.underpaid, "underpaid", "underpaid"),
    chip(s.overpaid, "overpaid", "overpaid"),
    chip(s.unmatchedPayments, "unmatched", "unmatched"),
    chip(s.unpaid, "waiting", "unpaid"),
    chip(s.paid, "exact", "paid"),
    chip(s.invoices, "invoices"),
  ].join("");

  const ledger = data.ledger || { exceptions: { underpaid: [], overpaid: [], unmatched: [] }, waiting: [], exact: [] };
  renderAgent(data.agent);
  renderInvoiceRows("underpaid-rows", ledger.exceptions.underpaid, "owed");
  renderInvoiceRows("overpaid-rows", ledger.exceptions.overpaid, "excess");
  renderInvoiceRows("waiting-rows", ledger.waiting, "status");
  renderInvoiceRows("exact-rows", ledger.exact, "status");

  const unmatched = document.getElementById("unmatched-rows");
  if (!ledger.exceptions.unmatched.length) {
    unmatched.innerHTML = `<tr><td colspan="5" class="muted">None. Incoming payments with no matching invoice will show up here.</td></tr>`;
  } else {
    unmatched.innerHTML = ledger.exceptions.unmatched
      .map(
        (payment) => `<tr>
          <td>${new Date(payment.createdAt).toLocaleString()}</td>
          <td class="mono">${shorten(payment.from)}</td>
          <td>${payment.amount} ${assetName(payment.asset)}${todoLabel(payment.agentTodos)}</td>
          <td class="mono">${escapeHtml(payment.memo || "—")}${payment.unmatchedReason ? `<br><span class="muted">${escapeHtml(payment.unmatchedReason)}</span>` : ""}</td>
          <td><a href="${payment.explorerUrl}" target="_blank" rel="noreferrer">View</a></td>
        </tr>`,
      )
      .join("");
  }
}

function renderInvoiceRows(id, invoices, extra) {
  const rows = document.getElementById(id);
  if (!invoices.length) {
    const empty =
      extra === "owed"
        ? "No underpaid invoices."
        : extra === "excess"
          ? "No overpaid invoices."
          : id === "waiting-rows"
            ? "No unpaid invoices."
            : "No exact payments yet.";
    rows.innerHTML = `<tr><td colspan="6" class="muted">${empty}</td></tr>`;
    return;
  }
  rows.innerHTML = invoices
    .map((invoice) => {
      const extraCell =
        extra === "owed"
          ? `GHS ${formatGhs(invoice.owedGhs)}<br>${invoice.owedXlm} ${unitOf(invoice)}`
          : extra === "excess"
            ? `GHS ${formatGhs(invoice.excessGhs)}<br>${invoice.excessXlm} ${unitOf(invoice)}`
            : `<span class="badge ${invoice.status}">${invoice.status}</span>`;
      return `<tr>
        <td class="mono">${invoice.memo}${todoLabel(invoice.agentTodos)}</td>
        <td>${invoice.items.map((item) => `${item.quantity} × ${item.name}`).join("<br>")}</td>
        <td>${invoice.amountGhs} GHS<br>${invoice.amountXlm} ${unitOf(invoice)}</td>
        <td>${invoice.paidXlm} ${unitOf(invoice)}</td>
        <td>${extraCell}</td>
        <td><button class="secondary" data-open="${invoice.id}">Open</button></td>
      </tr>`;
    })
    .join("");
  rows.querySelectorAll("button[data-open]").forEach((button) => {
    button.addEventListener("click", async () => {
      const id = button.dataset.open;
      currentInvoiceId = id;
      invoiceDetail.hidden = true;
      invoiceSnapshot = "";
      invoiceStatus.textContent = "Opening invoice…";
      try {
        const view = await api(`/api/invoices/${id}`);
        if (currentInvoiceId !== id) return;
        invoiceStatus.textContent = "";
        renderInvoice(view);
        document.getElementById("invoice-card").scrollIntoView();
      } catch (error) {
        if (currentInvoiceId === id) invoiceStatus.textContent = error.message;
      }
    });
  });
}

function renderInvoice(view) {
  if (!view?.invoice) return;
  const invoice = view.invoice;
  const snapshot = JSON.stringify(view);
  if (snapshot === invoiceSnapshot && !invoiceDetail.hidden) return;
  invoiceSnapshot = snapshot;
  const testToolsWereOpen = invoiceDetail.querySelector(".test-actions")?.open;
  invoiceEmpty.hidden = true;
  invoiceDetail.hidden = false;
  const owed =
    invoice.status === "underpaid"
      ? `<p class="owed">Still owed: <strong>GHS ${formatGhs(invoice.owedGhs)}</strong> (${invoice.owedXlm} ${unitOf(invoice)}).</p>`
      : "";
  const excess =
    invoice.status === "overpaid"
      ? `<p class="excess">Excess received: <strong>GHS ${formatGhs(invoice.excessGhs)}</strong> (${invoice.excessXlm} ${unitOf(invoice)}).</p>`
      : "";
  invoiceDetail.innerHTML = `
    <p><span class="badge ${escapeHtml(invoice.status)}">${escapeHtml(invoice.status)}</span> <span class="pill warn">Testnet payment</span> · parsed by ${escapeHtml(invoice.parseMethod)}</p>
    <ul class="item-list">
      ${invoice.items.map((item) => `<li>${item.quantity} × ${item.name} — GHS ${item.lineTotalGhs}</li>`).join("")}
    </ul>
    <p>Invoice total: <strong>GHS ${escapeHtml(invoice.amountGhs)}</strong><br>Testnet payment request at the demo rate: <strong>${escapeHtml(invoice.amountXlm)} ${unitOf(invoice)}</strong>.</p>
    ${owed}
    ${excess}
    <p>Memo: <span class="mono">${invoice.memo}</span></p>
    ${invoice.muxedAddress ? `<p>Muxed address (id ${escapeHtml(invoice.muxedId)}): <span class="mono">${escapeHtml(invoice.muxedAddress)}</span><br><span class="muted">Pays the same merchant account. Some wallets cannot send to M addresses yet, so the memo stays in every link.</span></p>` : ""}
    ${invoice.customerNote ? `<p class="muted">Note: ${escapeHtml(invoice.customerNote)}</p>` : ""}
    <img class="qr" alt="Payment QR code" src="${view.qrDataUrl}" />
    <p class="sep7 mono">${escapeHtml(invoice.sep7)}</p>
    <div class="copy-block">
      <label for="whatsapp-reply">WhatsApp reply to paste back</label>
      <textarea id="whatsapp-reply" rows="12" readonly>${escapeHtml(invoice.whatsappReply || "")}</textarea>
      <div class="row">
        <button type="button" id="copy-whatsapp">Copy WhatsApp reply</button>
      </div>
    </div>
    ${
      invoice.stillOwedReply
        ? `<div class="copy-block">
      <label for="still-owed-reply">Follow-up if still underpaid</label>
      <textarea id="still-owed-reply" rows="10" readonly>${escapeHtml(invoice.stillOwedReply)}</textarea>
      <div class="row">
        <button type="button" class="secondary" id="copy-still-owed">Copy still-owed message</button>
      </div>
    </div>`
        : ""
    }
    <div class="row">
      <button type="button" class="secondary" id="copy-sep7">Copy SEP-7 link</button>
      ${invoice.sep7Muxed ? `<button type="button" class="secondary" id="copy-sep7-muxed">Copy SEP-7 link (muxed)</button>` : ""}
    </div>
    ${!externalWallet && can("testnet.sponsor") ? `<details class="test-actions" ${testToolsWereOpen ? "open" : ""}>
    <summary>Test payment tools</summary>
    <p class="muted">These sample scenarios submit actual Stellar Testnet transactions using the configured demo buyer. They do not move real funds.</p>
    <div class="row">
      ${invoice.muxedAddress ? `<button type="button" class="secondary" id="pay-muxed">Send to muxed address, no memo</button>` : ""}
      <button type="button" id="pay-exact">Send exact test payment</button>
      <button type="button" class="secondary" id="pay-under">Send a short test payment</button>
      <button type="button" class="secondary" id="pay-unmatched">Send an unmatched test payment</button>
      <button type="button" class="secondary" id="pay-wrong-asset">Send the wrong test asset</button>
    </div>
    </details>` : ""}
    <div id="payment-links"></div>
    <div id="invoice-proposals">${(view.proposals || []).map(proposal => proposalCard(proposal)).join("")}</div>
  `;
  document.getElementById("copy-whatsapp").addEventListener("click", () => copyText(invoice.whatsappReply, "WhatsApp reply copied."));
  const stillOwedBtn = document.getElementById("copy-still-owed");
  if (stillOwedBtn) {
    stillOwedBtn.addEventListener("click", () => copyText(invoice.stillOwedReply, "Still-owed message copied."));
  }
  document.getElementById("copy-sep7").addEventListener("click", () => copyText(invoice.sep7, "SEP-7 link copied."));
  document.getElementById("copy-sep7-muxed")?.addEventListener("click", () => copyText(invoice.sep7Muxed, "Muxed SEP-7 link copied."));
  document.getElementById("pay-muxed")?.addEventListener("click", () => demoPay({ memo: invoice.memo, omitMemo: true, toMuxed: true }));
  document.getElementById("pay-exact")?.addEventListener("click", () => demoPay({ memo: invoice.memo }));
  document.getElementById("pay-under")?.addEventListener("click", () => demoPay({ memo: invoice.memo, amount: underAmount(invoice.amountXlm) }));
  document.getElementById("pay-unmatched")?.addEventListener("click", () => demoPay({ amount: "0.1", omitMemo: true }));
  document.getElementById("pay-wrong-asset")?.addEventListener("click", () =>
    demoPay({ memo: invoice.memo, amount: invoice.amountXlm, asset: otherAsset(invoice) }),
  );

  const links = view.explorerPayments || [];
  if (links.length) {
    document.getElementById("payment-links").innerHTML =
      "<p>Matched transactions:</p><ul>" +
      links
        .map((payment) => `<li class="mono"><a href="${payment.explorerUrl}" target="_blank" rel="noreferrer">${shorten(payment.transactionHash)}</a> · ${payment.amount} ${assetName(payment.asset)} · ${payment.match}</li>`)
        .join("") +
      "</ul>";
  }
}

async function copyText(value, success, status = invoiceStatus) {
  if (!value) { status.textContent = "Nothing to copy."; return; }
  try {
    await navigator.clipboard.writeText(value);
    status.textContent = success;
  } catch { status.textContent = "Clipboard unavailable. Select and copy the text manually."; }
}

async function demoPay(body) {
  if (externalWallet || !can("testnet.sponsor")) return;
  await runOnce("demo-payment", null, async () => {
    invoiceStatus.textContent = "Submitting a payment from the demo buyer account on Stellar Testnet…";
    invoiceDetail.querySelectorAll('[id^="pay-"]').forEach(button => { button.disabled = true; });
    try {
      const result = await api("/api/demo-pay", { method: "POST", body: JSON.stringify(body) });
      invoiceStatus.textContent = `Testnet payment ${result.payment.hash.slice(0, 8)}… submitted. Check the invoice and the matching transaction below.`;
      await refresh();
    } catch (error) {
      invoiceStatus.textContent = `${error.message} Check the Testnet ledger before sending another test payment.`;
    } finally {
      invoiceDetail.querySelectorAll('[id^="pay-"]').forEach(button => { button.disabled = false; });
    }
  });
}
function underAmount(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0.2) return "0.1";
  return (Math.round((value * 0.4 + Number.EPSILON) * 10_000_000) / 10_000_000).toString();
}

function chip(count, label, tone = "") {
  return `<span class="pill ${tone}">${count} ${label}</span>`;
}

function findCatalogue(id) {
  return catalogue.find((product) => product.id === id);
}

function ghsToUnits(amountGhs, rate) {
  if (!rate) return "0";
  return String(Number((amountGhs / rate).toFixed(7)));
}

function unitOf(invoice) {
  return invoice.asset === "USDC" ? "USDC" : "XLM";
}

function otherAsset(invoice) {
  return invoice.asset === "USDC" ? "XLM" : "USDC";
}

function assetName(asset) {
  if (!asset || asset === "XLM") return "XLM";
  const [code, issuer] = String(asset).split(":");
  if (code === "USDC" && issuer === "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5") return "USDC";
  return issuer ? `${code} (${issuer.slice(0, 4)}…)` : code;
}

function renderProofs(proofs) {
  const rows = document.getElementById("proof-rows");
  if (!rows) return;
  if (!proofs.length) {
    rows.innerHTML = `<tr><td colspan="8" class="muted">No payments recorded yet. Every payment StallPay syncs from Horizon is logged here and in data/proofs.json.</td></tr>`;
    return;
  }
  rows.innerHTML = proofs
    .map(
      (proof) => `<tr>
        <td>${new Date(proof.ledgerClosedAt).toLocaleString()}</td>
        <td>${escapeHtml(proof.kind)}</td>
        <td><span class="badge ${escapeHtml(proof.status)}">${escapeHtml(proof.status)}</span>${proof.detail ? `<br><span class="muted">${escapeHtml(proof.detail)}</span>` : ""}</td>
        <td>${escapeHtml(proof.amount)} ${escapeHtml(proof.assetLabel)}</td>
        <td class="mono">${escapeHtml(proof.memo || "—")}${proof.muxedId ? `<br><span class="muted">muxed id ${escapeHtml(proof.muxedId)}</span>` : ""}${proof.feeAccount && proof.feeAccount !== proof.from ? `<br><span class="muted">fee paid by ${shorten(proof.feeAccount)}</span>` : ""}</td>
        <td class="mono">${proof.ledger ?? "—"}</td>
        <td class="mono">${proof.explorerUrl ? `<a href="${proof.explorerUrl}" target="_blank" rel="noreferrer">${shorten(proof.txHash)}</a>` : "—"}${proof.anchorTxId ? `<br><span class="muted">anchor tx ${escapeHtml(shorten(proof.anchorTxId))}</span>` : ""}</td>
        <td>${new Date(proof.firstRecordedAt).toLocaleString()}</td>
      </tr>`,
    )
    .join("");
}

function formatGhs(value) {
  return Number.isInteger(Number(value)) ? String(value) : Number(value).toFixed(2);
}

function shorten(value) {
  if (!value || value.length < 16) return value || "";
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

let csrfToken = "";
let activeMerchantId = "";
let activePrincipalId = "";
let signedIn = false;
function showSession(session) {
  permissions = new Set(session?.permissions || []);
  document.querySelectorAll("[data-permission]").forEach(el => {
    el.hidden = !can(el.dataset.permission);
  });
  signedIn = Boolean(session);
  csrfToken = session?.csrfToken || "";
  activeMerchantId = session?.merchantId || "";
  activePrincipalId = session?.principalId || "";
  externalWallet = session?.externalWallet === true;
  resetCashoutChallenge();
  document.getElementById("merchant-app").hidden = !signedIn;
  document.getElementById("auth-panel").hidden = signedIn;
  document.getElementById("signed-in-merchant").textContent = session ? `${session.email} · ${session.role || "merchant"}` : "";
  if (!session) {
    orderText.value = ""; draft = null; currentInvoiceId = null;
    invoiceDetail.replaceChildren(); preview.replaceChildren();
    invoiceSnapshot = ""; invoiceDetail.hidden = true; preview.hidden = true;
  }
}
async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}), ...(csrfToken ? {"x-csrf-token":csrfToken}: {}) },
  });
  const actualMerchant = response.headers.get("X-StallPay-Merchant");
  const actualPrincipal = response.headers.get("X-StallPay-Principal");
  if (signedIn && ((actualMerchant && actualMerchant !== activeMerchantId) ||
      (actualPrincipal && actualPrincipal !== activePrincipalId))) {
    showSession(null); location.reload();
    throw new Error("Merchant or staff session changed. Reloading.");
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401 && signedIn) {
    showSession(null);
    document.getElementById("auth-error").textContent = "Your session ended. Sign in again to continue.";
  }
  if (!response.ok) {
    const message = response.status === 403 ? (/mfa|authenticator|sign in again/i.test(String(data?.error)) ? "Sign out and sign in with a new authenticator code before approving. Then review the exact terms again." : "Your role or session does not allow this action. Sign in again or contact the pilot operator if you need access.")
      : response.status === 429 ? "Too many attempts. Wait before trying again."
      : data?.error || "Request failed.";
    throw Object.assign(new Error(message), { status: response.status });
  }
  if (!data) throw new Error("The server reply could not be read.");
  return data;
}


function renderAgent(agent) {
  if (!agent) return;
  const lastRun = document.getElementById("agent-last-run");
  lastRun.textContent = agent.lastRunAt
    ? `Last agent run ${new Date(agent.lastRunAt).toLocaleString()}. Every observation, decision, reason and outcome is recorded below.`
    : "The decision log records every observation, decision, reason and outcome.";

  const delay = document.getElementById("chase-delay");
  const delayValue = String(agent.policy.chaseDelayMs);
  if (![...delay.options].some((option) => option.value === delayValue)) {
    delay.insertAdjacentHTML("beforeend", `<option value="${delayValue}">${Math.round(agent.policy.chaseDelayMs / 1000)} seconds</option>`);
  }
  delay.value = delayValue;
  document.getElementById("max-chases").value = agent.policy.maxAutoChases;
  document.getElementById("message-approval").checked = agent.policy.requireApprovalForMessages;
  document.getElementById("money-approval").checked = true;

  const list = document.getElementById("approval-list");
  if (!agent.pending.length) {
    list.innerHTML = `<p class="muted">No proposals waiting.</p>`;
  } else {
    list.innerHTML = agent.pending.map((proposal) => proposalCard(proposal, true)).join("");
    list.querySelectorAll("[data-approve]").forEach((button) => {
      button.addEventListener("click", () => runOnce("proposal", button, () => reviewProposal(button.dataset.approve, "approve", button.dataset.revision)));
    });
    list.querySelectorAll("[data-reject]").forEach((button) => {
      button.addEventListener("click", () => runOnce("proposal", button, () => reviewProposal(button.dataset.reject, "reject")));
    });
  }

  const rows = document.getElementById("activity-rows");
  if (!agent.decisions.length) {
    rows.innerHTML = `<tr><td colspan="4" class="muted">No agent decisions yet. Sync Horizon or wait for the background loop.</td></tr>`;
  } else {
    rows.innerHTML = agent.decisions
      .map(
        (entry) => `<tr>
          <td>${new Date(entry.at).toLocaleString()}</td>
          <td>${escapeHtml(entry.observation.summary)}</td>
          <td><span class="badge ${badgeFor(entry.decision.action)}">${escapeHtml(entry.decision.action)}</span><br>${escapeHtml(entry.decision.reason)}</td>
          <td>${escapeHtml(entry.outcome.status)}: ${escapeHtml(entry.outcome.detail)}</td>
        </tr>`,
      )
      .join("");
  }
}

function proposalCard(proposal, actionable = false) {
  const approve = actionable && can("financial.approve");
  const reject = actionable && can("agent.manage");
  const actions = approve || reject
    ? `<div class="row">
        ${approve ? `<button type="button" data-approve="${escapeHtml(proposal.id)}" data-revision="${escapeHtml(proposal.approvalRevision || "")}">${proposal.refund ? "Approve exact refund" : "Approve proposal"}</button>` : ""}
        ${reject ? `<button type="button" class="secondary" data-reject="${escapeHtml(proposal.id)}">Reject</button>` : ""}
      </div>`
    : `<p class="muted">Status: ${escapeHtml(proposal.status)}</p>`;
  const body = [
    `<p>${escapeHtml(proposal.reason)}</p>`,
    proposal.message ? `<label>Draft message</label><textarea rows="8" readonly>${escapeHtml(proposal.message)}</textarea>` : "",
    proposal.refund
      ? `<p>Refund ${escapeHtml(proposal.refund.amountXlm)} ${escapeHtml(proposal.refund.asset || "XLM")} to <span class="mono">${escapeHtml(proposal.refund.destination)}</span>. Memo ${escapeHtml(proposal.refund.memo)}.</p>
         ${proposal.approvalExpiresAt ? `<p>Review expires ${escapeHtml(new Date(proposal.approvalExpiresAt).toLocaleString())}.</p>` : ""}
         <p class="muted">${escapeHtml(proposal.refund.note)}</p>
         ${proposal.refundTxHash ? `<p>${proposal.authorizationUnverified ? "Historical refund evidence; authorization unverified:" : "Refund seen on chain:"} <a href="https://stellar.expert/explorer/testnet/tx/${escapeHtml(proposal.refundTxHash)}" target="_blank" rel="noreferrer">${shorten(proposal.refundTxHash)}</a></p>` : ""}
         ${proposal.authorizationUnverified ? `<p>Authorization unverified. Reconcile this historical operation manually.</p>` : ""}
         ${proposal.refund.sep7Tx && can("financial.approve") ? `<p>Unsigned Testnet wallet request. Review it before signing; approval alone does not send it.</p><p class="sep7 mono">${escapeHtml(proposal.refund.sep7Tx)}</p>` : ""}
         ${proposal.refund.xdr && can("financial.approve") ? `<p class="label">Unsigned Testnet XDR</p><pre class="xdr">${escapeHtml(proposal.refund.xdr)}</pre>` : ""}`
      : "",
    proposal.refund && proposal.status === "approved" && !proposal.refund.sep7Tx && !proposal.refund.xdr
      ? '<p class="muted">The unsigned wallet request is available only in the original approver’s session.</p>' : "",
    proposal.matches?.length
      ? `<ol>${proposal.matches.map((match) => `<li><span class="mono">${escapeHtml(match.memo)}</span> (score ${match.score}): ${escapeHtml(match.reason)}</li>`).join("")}</ol>`
      : "",
  ].join("");
  return `<article class="proposal">
    <h3>${escapeHtml(labelForProposal(proposal.type))} · <span class="badge ${proposal.status}">${escapeHtml(proposal.status)}</span></h3>
    ${body}
    ${actions}
  </article>`;
}

function todoLabel(todos) {
  if (!todos?.length) return "";
  return todos.map((todo) => `<span class="todo">${escapeHtml(labelForProposal(todo.type))} · ${escapeHtml(todo.status)}</span>`).join("");
}

function labelForProposal(type) {
  if (type === "draft_reminder") return "Reminder";
  if (type === "propose_refund") return "Unsigned refund";
  if (type === "suggest_match") return "Suggested match";
  if (type === "draft_receipt") return "Thank-you receipt";
  return type;
}

function badgeFor(action) {
  if (action === "draft_reminder") return "underpaid";
  if (action === "propose_refund") return "overpaid";
  if (action === "suggest_match") return "unmatched";
  if (action === "draft_receipt") return "paid";
  return "unpaid";
}

async function reviewProposal(id, action, revision) {
  workspaceStatus.textContent = action === "approve" ? "Approving proposal…" : "Rejecting proposal…";
  try {
    await api(`/api/agent/proposals/${id}/${action}`, { method: "POST", body: JSON.stringify({ revision }) });
    workspaceStatus.textContent = action === "approve" ? "Proposal approved. No payment or message was sent." : "Proposal rejected.";
    await refresh();
  } catch (error) {
    workspaceStatus.textContent = error.message;
    await refresh();
  }
}

async function savePolicy(event) {
  event.preventDefault();
  const status = document.getElementById("policy-status");
  status.textContent = "Saving policy…";
  try {
    await api("/api/agent/policy", {
      method: "POST",
      body: JSON.stringify({
        chaseDelayMs: Number(document.getElementById("chase-delay").value),
        maxAutoChases: Number(document.getElementById("max-chases").value),
        requireApprovalForMessages: document.getElementById("message-approval").checked,
        requireApprovalForMoney: true,
      }),
    });
    status.textContent = "Policy saved. Refund approval stays on.";
    await refresh();
  } catch (error) {
    status.textContent = error.message;
  }
}

document.getElementById("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  await runOnce("login", event.submitter, async () => {
    const email = document.getElementById("auth-email").value.trim();
    const passwordInput = document.getElementById("auth-password");
    const otpInput = document.getElementById("auth-otp");
    const password = passwordInput.value;
    const otp = otpInput.value;
    const status = document.getElementById("auth-error");
    passwordInput.value = "";
    otpInput.value = "";
    status.textContent = "Signing in…";
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password, otp }) });
      location.reload();
    } catch (error) {
      status.textContent = error.message;
      passwordInput.focus();
    }
  });
});
document.getElementById("logout-btn").addEventListener("click",async()=>{
  try {await api("/api/auth/logout",{method:"POST"});location.reload();}
  catch(error){document.getElementById("signed-in-merchant").textContent=error.message;}
});
(async()=>{
  try {showSession(await api("/api/auth/session"));await refresh();}
  catch {showSession(null);}
})();
setInterval(() => { if (signedIn && !invoiceBusy && !cashoutBusy && !operationLocks.size && !document.hidden) refresh(); }, 10000);
