const sampleOrder =
  "Hi, please I want 2 Tropi Twist pineapple and 1 mango. Deliver to East Legon. Thanks";

const orderText = document.getElementById("order-text");
const orderStatus = document.getElementById("order-status");
const preview = document.getElementById("preview");
const invoiceDetail = document.getElementById("invoice-detail");
const invoiceEmpty = document.getElementById("invoice-empty");

document.getElementById("sample-btn").addEventListener("click", () => {
  orderText.value = sampleOrder;
  orderStatus.textContent = "Sample Tropi Twist order loaded. Create the invoice when you are ready.";
});

document.getElementById("create-btn").addEventListener("click", createInvoice);
document.getElementById("sync-btn").addEventListener("click", () => refresh({ sync: true }));

let currentInvoiceId = null;

async function createInvoice() {
  orderStatus.textContent = "Creating invoice…";
  try {
    const response = await api("/api/invoices", {
      method: "POST",
      body: JSON.stringify({ text: orderText.value }),
    });
    currentInvoiceId = response.invoice.id;
    orderStatus.textContent = `Invoice ${response.invoice.memo} is ready.`;
    renderInvoice(response);
    await refresh();
  } catch (error) {
    orderStatus.textContent = error.message;
  }
}

async function refresh(options = {}) {
  try {
    if (options.sync) await api("/api/sync", { method: "POST", body: "{}" });
    const data = await api("/api/dashboard");
    renderDashboard(data);
    if (currentInvoiceId) {
      const view = await api(`/api/invoices/${currentInvoiceId}`);
      renderInvoice(view);
    }
  } catch (error) {
    orderStatus.textContent = error.message;
  }
}

function renderDashboard(data) {
  document.getElementById("merchant-key").innerHTML = `<a href="${data.merchantExplorerUrl}" target="_blank" rel="noreferrer">${data.merchantPublicKey}</a>`;
  document.getElementById("merchant-balance").textContent = `${data.balanceXlm} XLM`;
  document.getElementById("rate-pill").textContent = `${data.ghsPerXlm} GHS = 1 XLM (demo rate)`;
  const s = data.summary;
  document.getElementById("summary-counts").innerHTML = [
    chip(s.invoices, "invoices"),
    chip(s.unpaid, "unpaid"),
    chip(s.paid, "paid"),
    chip(s.underpaid, "underpaid"),
    chip(s.overpaid, "overpaid"),
    chip(s.unmatchedPayments, "unmatched"),
  ].join("");

  const rows = document.getElementById("invoice-rows");
  if (!data.invoices.length) {
    rows.innerHTML = `<tr><td colspan="6" class="muted">No invoices yet.</td></tr>`;
  } else {
    rows.innerHTML = data.invoices
      .map(
        (invoice) => `<tr>
          <td class="mono">${invoice.memo}</td>
          <td>${invoice.items.map((item) => `${item.quantity} × ${item.name}`).join("<br>")}</td>
          <td>${invoice.amountGhs} GHS<br>${invoice.amountXlm} XLM</td>
          <td>${invoice.paidXlm} XLM</td>
          <td><span class="badge ${invoice.status}">${invoice.status}</span></td>
          <td><button class="secondary" data-open="${invoice.id}">Open</button></td>
        </tr>`,
      )
      .join("");
    rows.querySelectorAll("button[data-open]").forEach((button) => {
      button.addEventListener("click", async () => {
        currentInvoiceId = button.getAttribute("data-open");
        renderInvoice(await api(`/api/invoices/${currentInvoiceId}`));
      });
    });
  }

  const unmatched = document.getElementById("unmatched-rows");
  if (!data.unmatchedPayments.length) {
    unmatched.innerHTML = `<tr><td colspan="5" class="muted">None. Incoming payments with no matching invoice will show up here.</td></tr>`;
  } else {
    unmatched.innerHTML = data.unmatchedPayments
      .map(
        (payment) => `<tr>
          <td>${new Date(payment.createdAt).toLocaleString()}</td>
          <td class="mono">${shorten(payment.from)}</td>
          <td>${payment.amount} ${payment.asset}</td>
          <td class="mono">${payment.memo || "—"}</td>
          <td><a href="${payment.explorerUrl}" target="_blank" rel="noreferrer">View</a></td>
        </tr>`,
      )
      .join("");
  }
}

function renderInvoice(view) {
  if (!view?.invoice) return;
  const invoice = view.invoice;
  invoiceEmpty.hidden = true;
  invoiceDetail.hidden = false;
  invoiceDetail.innerHTML = `
    <p><span class="badge ${invoice.status}">${invoice.status}</span> · parsed by ${invoice.parseMethod}</p>
    <ul class="item-list">
      ${invoice.items.map((item) => `<li>${item.quantity} × ${item.name} — GHS ${item.lineTotalGhs}</li>`).join("")}
    </ul>
    <p><strong>GHS ${invoice.amountGhs}</strong> at the demo rate is <strong>${invoice.amountXlm} XLM</strong>.</p>
    <p>Memo: <span class="mono">${invoice.memo}</span></p>
    ${invoice.customerNote ? `<p class="muted">Note: ${escapeHtml(invoice.customerNote)}</p>` : ""}
    <img class="qr" alt="Payment QR code" src="${view.qrDataUrl}" />
    <p class="sep7 mono">${escapeHtml(invoice.sep7)}</p>
    <div class="row">
      <button type="button" class="secondary" id="copy-sep7">Copy SEP-7 link</button>
      <button type="button" id="pay-exact">Simulate exact payment</button>
      <button type="button" class="secondary" id="pay-under">Simulate underpayment</button>
      <button type="button" class="secondary" id="pay-unmatched">Simulate unmatched payment</button>
    </div>
    <div id="payment-links"></div>
  `;
  document.getElementById("copy-sep7").addEventListener("click", async () => {
    await navigator.clipboard.writeText(invoice.sep7);
    orderStatus.textContent = "SEP-7 link copied.";
  });
  document.getElementById("pay-exact").addEventListener("click", () => demoPay({ memo: invoice.memo }));
  document.getElementById("pay-under").addEventListener("click", () => demoPay({ memo: invoice.memo, amount: underAmount(invoice.amountXlm) }));
  document.getElementById("pay-unmatched").addEventListener("click", () => demoPay({ amount: "0.1", omitMemo: true }));

  const links = view.explorerPayments || [];
  if (links.length) {
    document.getElementById("payment-links").innerHTML =
      "<p>Matched transactions:</p><ul>" +
      links
        .map((payment) => `<li class="mono"><a href="${payment.explorerUrl}" target="_blank" rel="noreferrer">${shorten(payment.transactionHash)}</a> · ${payment.amount} XLM · ${payment.match}</li>`)
        .join("") +
      "</ul>";
  }
}

async function demoPay(body) {
  orderStatus.textContent = "Submitting a Testnet payment from the buyer account…";
  try {
    const result = await api("/api/demo-pay", { method: "POST", body: JSON.stringify(body) });
    orderStatus.textContent = `Payment ${result.payment.hash.slice(0, 8)}… submitted.`;
    await refresh();
  } catch (error) {
    orderStatus.textContent = error.message;
  }
}

function underAmount(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0.2) return "0.1";
  return (Math.round((value * 0.4 + Number.EPSILON) * 10_000_000) / 10_000_000).toString();
}

function chip(count, label) {
  return `<span class="pill">${count} ${label}</span>`;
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

async function api(url, options = {}) {
  const response = await fetch(url, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

refresh();
setInterval(refresh, 5000);
