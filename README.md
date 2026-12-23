# StallPay

StallPay turns a WhatsApp-style juice order into a Stellar Testnet invoice, then matches the payment back to that order by memo, muxed address, asset and amount. A human-approved agent loop handles the exceptions: short payments, overpayments and payments with no reference.

Built by Herbert Bempong in Accra for the Stellar Buildathon 2026 (Ghana chapter). The repository is MIT-licensed and meant to run locally.

> **Status, plainly:** this is a working **supervised Stellar Testnet prototype**. It is not a live shop integration. It has **no live customers, no Mainnet, and no real customer funds**. Testnet USDC has no value. The mobile money cash-out is a **MOCK**: the USDC leg is a real testnet transaction, the MoMo payout is simulated.

## Open-source AI review notes

License: [MIT](./LICENSE). Runtime: Node 24 on one machine. Default path needs no model and no cloud account.

This is a supervised Stellar Testnet prototype. It has no live customers, no Mainnet deployment, and no real customer funds. Mobile money payouts are simulated.

### Deterministic and probabilistic boundary

| Concern | Owner | LLM role |
|---|---|---|
| Catalogue SKU and GHS price | Deterministic catalogue | None. Model prices are discarded. |
| Invoice total, memo, QR, SEP-7 | Deterministic after seller confirm | None |
| Payment match and settlement | Horizon evidence plus matcher | None. Model cannot mark paid. |
| Refund, cash-out, message send | Human approval, then external wallet or paste-back | Reason wording only |
| Messy order item ids and quantities | Optional LLM after regex finds nothing | Suggest catalogue items only |
| Agent exception action | Deterministic rules | Optional one-sentence reason |

The model never sets catalogue prices, invents a payable SKU, certifies settlement, bypasses human approval, or signs or moves funds.

### Threat model

Untrusted inputs: pasted WhatsApp order text, and any JSON returned by the configured model.

Controls:
- Order text is sent as a JSON field, not concatenated into the system prompt as instructions.
- Parsed items must resolve to the catalogue. Unknown SKUs are dropped. Quantity must be an integer from 1 to 99.
- Catalogue pricing runs after parse and again at invoice confirm.
- Settlement uses ledger amount, asset, memo or muxed id. LLM output is not an input to the matcher.
- Money actions stay `requiresApproval: true`. Enrichment may change `reason` only.
- `STALLPAY_LLM_LOCAL_ONLY=true` allows only `localhost`, `127.0.0.1`, and `::1`. Credentialed URLs, other hosts, and non-http schemes are rejected before `fetch`. Redirects are refused in local-only mode.
- Request timeout is bounded (`STALLPAY_LLM_TIMEOUT_MS`, default 15000, clamp 1000 to 30000). Timeout, HTTP failure, or malformed output falls back to the regex result.
- No LLM configured means the regex parser and rule agent run alone.

Residual risk: a local model can still misread a messy order. The seller must review items before confirm. StallPay does not send WhatsApp messages.

### Local open-weight setup

Ollama:

```bash
ollama pull qwen2.5:3b
# or: ollama pull llama3.2:3b
ollama serve
```

Then in `.env`:

```bash
STALLPAY_LLM_LOCAL_ONLY=true
OPENAI_API_URL=http://127.0.0.1:11434/v1
OPENAI_MODEL=qwen2.5:3b
```

No API key is required for that loopback URL.

llama.cpp:

```bash
llama-server -m /path/to/qwen2.5-3b-instruct-q4_k_m.gguf --host 127.0.0.1 --port 8080
```

```bash
STALLPAY_LLM_LOCAL_ONLY=true
OPENAI_API_URL=http://127.0.0.1:8080/v1
OPENAI_MODEL=qwen2.5:3b
```

vLLM uses the same client against `http://127.0.0.1:8000/v1`. A remote OpenAI-compatible endpoint still works if you set a key and leave local-only mode off.

### Verification

```bash
npm ci
npm run typecheck
node --check public/app.js
npm test
npm run demo:offline
```

`tests/llm.test.ts` uses a local stub HTTP server. It does not call Ollama or any remote model host.

## The problem

Small sellers in Ghana take orders in WhatsApp chats. The demo shop is Tropi Twist, bottled juice at GHS 15. Taking the order is easy; the hard part is knowing who paid, for which order, and how much. Customers pay short, pay too much, or pay with no reference at all, and the seller sorts it out by hand by scrolling through chats and payment alerts.

StallPay's answer is an exception ledger: every invoice has a unique reference on Stellar, every incoming payment is matched automatically, and only the payments that need a human (underpaid, overpaid, unmatched) are surfaced, with the next step already drafted.

## What it does

- Parses a pasted WhatsApp order (regex first, optional local or remote LLM if configured).
- Lets the seller review and edit items and quantities, and flags low-confidence or unknown items.
- Prices from a catalogue, not from a number the customer typed. The invoice, memo and QR are created only after the seller confirms.
- Converts cedis to XLM at a fixed demo rate: 15 GHS = 1 XLM, so one bottle is 1 XLM.
- Keeps invoice pricing in GHS and displays an illustrative Testnet USDC payment equivalent (Circle's testnet issuer), at a fixed demo rate of 12 GHS = 1 test USDC. The SEP-7 link then carries `asset_code` and `asset_issuer`.
- Matches a payment to an invoice by memo, asset and amount. A payment in the wrong asset, or a "USDC" from any other issuer, stays unmatched with a stated reason.
- Gives every invoice its own muxed (M...) address under the merchant account. A payment to that address matches the invoice by muxed id even with no memo; the SP- memo still works as before.
- Can pay the network fee for a customer's payment to the merchant (fee-bump), and can create a seller account with 0 XLM whose reserves and USDC trustline the merchant sponsors.
- When the seller sends the exact approved refund from their own wallet, sync verifies the ledger evidence, completes the proposal, links the payout proof, and adjusts the invoice balance. Unapproved or mismatched outgoing transfers remain unreconciled.
- Has a **MOCK** cash-out to mobile money: a SEP-24-style withdrawal where the seller sends real testnet USDC to a mock anchor, which then pretends to pay a MoMo number. No real mobile money moves. The same client also works against SDF's real test anchor (`testanchor.stellar.org`), which pays out to a fake bank account.
- Keeps a merchant-scoped payment proof log in transactional SQLite: hash, explorer link, ledger, memo, asset, amount, status and timestamps for every payment it syncs, and every cash-out status.
- After confirm, generates a short WhatsApp reply to paste back into the existing chat (items, GHS total, amount, memo, SEP-7 link, and a note about the QR), with a copy button. StallPay does not send WhatsApp messages itself.
- Runs a background agent loop (and `npm run agent` for a one-shot) that proposes the next step for every exception and puts it in an approval queue. Details below.

The original design, risks and Build Week plan are in [SPEC.md](./SPEC.md).

## How Stellar is used

| Feature | Stellar building block | Where |
|---|---|---|
| Invoices and payment links | Payment memos (`SP-XXXXXXXX`), [SEP-7](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md) `pay` / `tx` URIs, QR codes | `src/sep7.ts`, `src/memo.ts` |
| Watching payments | Horizon payments endpoint, polled with a saved paging cursor; ledger lookups for the proof log | `src/stellar.ts`, `src/invoices.ts` |
| Stablecoin invoices | Circle testnet USDC, trustlines, asset + issuer checks | `src/assets.ts`, `src/matcher.ts` |
| One address per invoice | Muxed accounts (M addresses, `to_muxed_id`) | `src/muxed.ts`, `src/matcher.ts` |
| Sellers with no XLM | Sponsored reserves (`beginSponsoringFutureReserves` / `endSponsoringFutureReserves`) and fee-bump transactions | `src/sponsorship.ts`, `src/stellar.ts` |
| Refunds | Unsigned XDR + SEP-7 only after exact, expiring approval; matching approved ledger payment closes refund | `src/refunds.ts`, `src/agent.ts` |
| Cash-out | [SEP-10](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0010.md) auth, [SEP-24](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0024.md) interactive withdraw, SEP-1 `stellar.toml` discovery; MOCK anchor plus SDF's test anchor | `src/sep24.ts`, `src/mockAnchor.ts`, `src/cashout.ts` |

Everything runs on Stellar **Testnet** with `@stellar/stellar-sdk` v16. There are no Soroban contracts in this project.

## Testnet evidence

Merchant account: [`GDUZXDJ3…4DVB`](https://stellar.expert/explorer/testnet/account/GDUZXDJ3FYTXBHF4NKTTISKIDUO34XLA27DZV5OYPVFUB2H4UBVR4DVB). Some transactions from recorded runs (27 and 29 Nov 2026):

- XLM invoice paid in full: [2444705…0179](https://stellar.expert/explorer/testnet/tx/244470563335b7daea512d573c8117c969c92177dc360ff11eef23d2805f0179)
- USDC paid to an invoice's muxed address with no memo, matched by muxed id: [45d8372…f0c6](https://stellar.expert/explorer/testnet/tx/45d8372119cc33ed452a4105be60f68cad707e80a7b9514550c94413eeb8f0c6)
- Fee-bump: a 0-XLM sponsored seller pays, the merchant pays the fee: [1eac903…0af0](https://stellar.expert/explorer/testnet/tx/1eac9039a00d8701281cfd5260d6cb9bc61340f2512a4ca7f9ed00e5471b0af0)
- Refund of an overpayment, signed outside StallPay, closing its proposal: [a508478…f1b5](https://stellar.expert/explorer/testnet/tx/a508478463c758757e5acbd4a5182e7638ab0aab208b7785cb28c5f7c6d0f1b5)
- MOCK cash-out: 2 USDC to the mock anchor with its memo: [0e5e4c0…ad05](https://stellar.expert/explorer/testnet/tx/0e5e4c0c9f6a59e3dc516efd8b879294faf37b721d937cc91ba56b022832ad05)
- SDF test anchor (testanchor.stellar.org) SEP-24 withdrawal payment: [af11f96…6662](https://stellar.expert/explorer/testnet/tx/af11f96c78b69dcbd9dceef84e71d694a8afa9b4f6592d6d0fc19af0eb276662)

## Architecture

```
WhatsApp chat (copy/paste)          Seller's own wallet (signs refunds and cash-out payments)
        |                                         ^
        v                                         | SEP-7 links / unsigned XDR
+--------------------------- StallPay (Node + Express, one process) ---------------------------+
|  public/  dashboard (plain HTML + JS)                                                         |
|  parser -> review -> invoice (memo, M address, SEP-7, QR) -> WhatsApp reply to paste back      |
|  poll loop (every POLL_MS): Horizon sync -> matcher -> exception ledger -> agent -> proposals  |
|  merchant proof log       SQLite financial state       approval queue (human decides)      |
|  /mock-anchor/*  MOCK SEP-10 + SEP-24 anchor (labelled MOCK)                                  |
+-----------------------------------------------------------------------------------------------+
        |  Horizon (testnet)                      |  SEP-10 / SEP-24
        v                                         v
  Stellar Testnet ledger            MOCK anchor (in-process) or testanchor.stellar.org
```

- **Server:** `src/index.ts` (Express 5). REST API under `/api/*`, dashboard from `public/`.
- **Matching:** `src/matcher.ts` is pure and unit-tested. Order: muxed id first, then SP- memo; then asset and amount decide paid / underpaid / overpaid; anything else is unmatched with a reason.
- **Agent:** `src/agent.ts`, `src/agentDecide.ts` (deterministic rules), `src/agentPolicy.ts` (approval policy), optional `src/agentLlm.ts` for wording only.
- **Storage:** Single-host transactional SQLite in the private data directory, with merchant partitioning, revision checks, durable approvals and recovery procedures. See [database operations](docs/v2-database-operations.md).
- **Keys:** the merchant and test buyer keys live only in `.env` (gitignored). The dashboard never receives secret keys.

## The human-approved agent loop

A background loop observes new Testnet payments, decides an action for each exception, and records every observation, decision, reason and outcome in an activity feed:

- **Underpaid:** drafts a reminder with the amount still owed (GHS and the invoice asset) and schedules a re-chase after a seller-set delay (24 hours by default).
- **Overpaid:** prepares an **unsigned** refund transaction (XDR and SEP-7). It never signs or submits it.
- **Unmatched:** ranks likely invoices by amount, time and sender history, with a stated reason.
- **Paid in full:** proposes marking the invoice settled and drafts a thank-you receipt.

Every action waits in a pending-approval queue. Approval is required for messages by default and **cannot be turned off for anything that moves money**. The agent does not sign refunds or cash-out payments; the seller signs them in their own wallet. Local demo keys are still used by other explicit Testnet helpers. Nothing is sent or submitted automatically.

## Requirements

- Node 24 or later (built-in SQLite)
- Install dependencies with `npm ci`. Only the optional live Testnet workflow requires network access after installation.

## Offline release rehearsal (recommended first)

From a clean checkout with no `.env`:

```bash
npm ci
npm run typecheck
npm test
npm run demo:offline
```

This creates a new private temporary ledger and four generated staff accounts, starts
the real server on loopback, and verifies MFA, order review, invoices, payment
matching and exceptions, exact refund and withdrawal review, and logout. Receipt
input, the withdrawal ledger result and the mobile-money payout are **synthetic**.
Only a local wallet sign-in challenge is signed. No payment envelope is signed or submitted. The run prints a sanitized checklist and
removes the disposable fixture. It does not read an installed merchant's data.

## Run the merchant-controlled Testnet dashboard

Use a new private data directory, a protected local keyring or random 32-byte
base64 `STALLPAY_MASTER_KEY`, and a separate random 32-byte base64
`STALLPAY_AUDIT_KEY`. See [key management](docs/v2-pilot-key-management.md).
Provision separately from server startup, using a **public Testnet wallet
address** in `STALLPAY_MERCHANT_PUBLIC_KEY` and a protected email/password
environment. Do not pass any wallet seeds or external signer secrets into the server.

```bash
npm run merchant:create
# With STALLPAY_PROVISION_EMAIL set for that principal, keep enrollment output local.
(umask 077; set -o noclobber; npm run merchant:admin -- enroll-mfa > /secure/path/owner-mfa.txt)
npm start
```

Visit the exact local address printed at startup. Use synthetic order data, distinct clerk
and approver accounts, and authenticator codes. Prepare with one principal; review
and approve with a different one. In merchant-controlled mode the wallet signs the
anchor's Testnet sign-in challenge separately from the final payment. StallPay never
asks you to paste the wallet's seed. Do not paste OTPs, enrollment output or signed
transactions into chat or recordings.

The managed demo (`--managed-demo` or `--import-testnet-keys`) is **legacy,
disposable Testnet only**. It is not evidence of noncustody. Use only a fresh fixture,
never a personal wallet or existing merchant directory. No public signup, Mainnet,
SeevCash or real mobile-money payout is available. For migration or recovery, use the
[database operations runbook](docs/v2-database-operations.md); do not reset an installed database.

For the optional operator-run external-wallet demonstration, see the [reproducible wallet setup and signer protocol](docs/v2-release-external-wallet-testnet.md). See the [release and usability workflow](docs/v2-pilot-demo-and-usability.md),
[operator authentication](docs/v2-merchant-auth.md), [merchant walkthrough](docs/v2-pilot-ui.md)
and [Ghana compliance release gates](docs/v2-pilot-compliance.md). No production or regulatory approval is claimed.

### Optional legacy Testnet demo, step by step

1. In a **separate disposable, unregistered CLI data directory**, `npm ci`, `cp .env.example .env`, `npm run setup` (creates and funds merchant and test buyer with Friendbot). Never run reset/demo scripts against authenticated merchant data.
2. `npm test` and `npm run typecheck` (no network needed).
3. `npm run demo`: resets the local ledger, creates invoices and sends real testnet XLM payments (exact, short, over, no memo), then runs the agent. It prints stellar.expert links.
4. USDC: `npm run trustline`, then fund the buyer with testnet USDC from the [Circle faucet](https://faucet.circle.com) (manual), then `npm run demo:usdc`.
5. Muxed, sponsorship, fee-bump, refund: `npm run sponsor-seller`, then `npm run demo:step2 -- --approve-test-transaction` (needs about 7 testnet USDC on the buyer).
6. MOCK cash-out: `npm run mock-anchor:setup`, then `npm run demo:cashout -- --approve-test-transaction` (needs 2 testnet USDC on the merchant). Add `--testanchor` to try SDF's test anchor (you fill its web form in a browser).
7. Use a separate fresh authenticated data directory and provision the disposable keys as above to run the dashboard. For legacy JSON, provision and import using the migration runbook; do not silently attach an existing unscoped SQLite ledger to a login.

The demo scripts sign refunds and anchor payments with test keys to stand in for the seller's wallet. That is test code only; the app itself never signs them. Testnet is reset every few months, so you may need to run `npm run setup` again.

`npm run setup` creates a merchant keypair and a buyer keypair, funds both with Friendbot, and writes the secrets to `.env`. That file is gitignored. Do not commit it or paste the secrets into chat, the README, or a screenshot.

### Useful commands

```bash
# Pay the latest invoice in full
npm run pay

# Pay a specific invoice
npm run pay -- --memo SP-XXXXXXXX

# Send a short payment (underpaid)
npm run pay -- --memo SP-XXXXXXXX --amount 0.4

# Send a payment with no memo (unmatched)
npm run pay -- --omit-memo --amount 0.1

# Pull new payments from Horizon
npm run sync

# Run one agent cycle (sync Horizon, decide, queue proposals)
npm run agent

# Open USDC trustlines on the merchant and buyer accounts (safe to rerun)
npm run trustline

# Pay a USDC invoice (it uses the invoice's asset automatically)
npm run pay -- --memo SP-XXXXXXXX

# Send XLM to a USDC invoice's memo (wrong asset, stays unmatched)
npm run pay -- --memo SP-XXXXXXXX --asset XLM --amount 1.25

# Print the payment proof log
npm run proofs

# USDC walk-through (needs trustlines and faucet USDC on the buyer)
npm run demo:usdc

# Create a 0-XLM seller account; the merchant sponsors its reserves + USDC trustline
npm run sponsor-seller

# Step 2 walk-through: muxed payment with no memo, fee-bumped payment, refund closing its proposal
npm run demo:step2 -- --approve-test-transaction

# Give the MOCK anchor its own testnet account + USDC trustline (once)
npm run mock-anchor:setup

# Cash-out walk-through: MOCK anchor by default, or SDF's test anchor
npm run demo:cashout -- --approve-test-transaction
npm run demo:cashout -- --testanchor --approve-test-transaction

# Type-check
npm run typecheck
```

The dashboard can do the same demo payments so you do not need two browsers on stage. The exception ledger is the agent's to-do list; pending proposals appear in the approval queue.

## Testnet USDC

StallPay uses Circle's USDC on Stellar Testnet:

- Asset code `USDC`
- Issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5` (from [Circle's USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses))

Testnet USDC has no real value. The GHS to USDC rate (`GHS_PER_USDC`, default 12) is a demo number, not a live rate.

To demo a USDC payment:

1. `npm run trustline`. This opens a USDC trustline on both the merchant and the buyer account. Each trustline locks 0.5 XLM of reserve.
2. **Manual step:** fund the buyer with testnet USDC from the [Circle faucet](https://faucet.circle.com). Pick Stellar Testnet and paste the buyer address that `npm run trustline` prints. The faucet gives 20 USDC per address every 2 hours. StallPay does not do this step for you.
3. In the dashboard, review an order, pick "USDC (Circle Testnet)" under "Ask the customer to pay in", and confirm. Or run `npm run demo:usdc`.
4. Click "Simulate exact payment". The invoice moves to paid and the payment shows in the proof log.
5. Optional: click "Simulate XLM sent to this memo". It lands in Unmatched with the reason "is a USDC invoice, but this payment is XLM".

Without step 2, a USDC demo payment fails with `op_underfunded` and the dashboard says what is missing. The matching rules themselves are covered by unit tests with mocked payments (`tests/usdc.test.ts`), so they do not need faucet funds.

Field names: invoices still use `amountXlm` and `paidXlm` from the XLM-only version. They hold the amount in the invoice's own asset (`asset` is `XLM` or `USDC`).

## Muxed addresses

Each new invoice gets a random 64-bit id and an M address built from the merchant's G address and that id ([Stellar docs: pooled accounts, muxed accounts and memos](https://developers.stellar.org/docs/build/guides/transactions/pooled-accounts-muxed-accounts-memos)). Funds still land in the one merchant account. Horizon reports the id as `to_muxed_id`, and StallPay matches on it:

1. If the payment went to an invoice's M address, that invoice is the match, memo or not. If it also has an SP- memo for a *different* invoice, it stays unmatched rather than guessing.
2. Otherwise, the SP- memo is the match key, as before.

The asset check applies either way. The dashboard shows the M address and a second "SEP-7 link (muxed)". The main link and QR keep the plain G address plus memo by default, because Stellar's docs note that not every wallet and exchange supports M addresses yet. Set `SEP7_USE_MUXED=true` to switch the main link and QR to the M address. M-address SEP-7 links have not been tested in a real wallet app yet.

## Fee sponsorship

Two parts, following Stellar's [fee-bump](https://developers.stellar.org/docs/build/guides/transactions/fee-bump-transactions) and [sponsored reserves](https://developers.stellar.org/docs/build/guides/transactions/sponsored-reserves) guides:

- **Fee-bump.** A customer signs a payment to the merchant (G or one of its M addresses) and posts the XDR to `POST /api/fee-bump`. StallPay wraps it in a fee-bump transaction that the merchant signs and pays for. The customer's signed payment is not changed. The merchant only does this for 1 to 3 payment operations to itself, in XLM or testnet USDC, signed by the sender, at up to `FEE_BUMP_MAX_BASE_FEE` stroops per op. Proof rows show the fee account, so a fee-bumped payment shows "fee paid by" the merchant.
- **Sponsored reserves.** `npm run sponsor-seller` creates a seller account with a starting balance of 0 XLM and a USDC trustline in one transaction: `beginSponsoringFutureReserves`, `createAccount`, `changeTrust`, `endSponsoringFutureReserves`. The merchant sponsors all reserves and pays the fee; the seller signs too, because the trustline ops are its own. The seller key goes to `.env` as `SELLER_SECRET`. The transaction is logged as a `sponsorship` proof.

`npm run demo:step2` shows both: the 0-XLM seller pays a USDC invoice, the merchant fee-bumps it, and the seller still has 0 XLM afterwards.

Costs to keep in mind: each sponsored account locks 1 XLM (2 base reserves) and each sponsored trustline 0.5 XLM on the merchant account, and every fee-bump is paid by the merchant.

## Refunds closing their proposal

StallPay still never signs or submits a refund. The seller reviews the amount, exact asset and destination, then approves the transaction revision before the app releases the unsigned envelope. The authorization is single-use and expires with the transaction. Sync marks a refund complete only when the successful ledger payment matches the approved hash, sender, recipient, asset, amount, memo and authorization window, and has not already been reconciled.

An unmatched, partial, excessive or unapproved outgoing refund is preserved as `refund_unreconciled`; it is not silently credited to the invoice or marked complete. Historical payout proofs without exact approval remain subject to reconciliation. In `npm run demo:step2 -- --approve-test-transaction`, the script explicitly approves and signs the exact refund with disposable Testnet keys to stand in for the seller's wallet. That is test code only; the app never signs it.

## Cash-out to mobile money (MOCK anchor)

**This is a mock.** StallPay is not connected to MTN MoMo, Telecel Cash or AirtelTigo Money, and no cedis are paid to anyone. The point is to build and test the anchor side of the flow the way a real Ghana anchor would run it, so a real one can be swapped in later.

It follows the [SEP-24](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0024.md) interactive withdraw flow:

1. StallPay signs in to the anchor with SEP-10 (challenge transaction signed by the merchant key; this only proves who is asking, it moves no funds) and reads `GET /info`.
2. `POST /transactions/withdraw/interactive` returns a URL for the anchor's own form. The seller opens it and enters the amount and a mobile money network and number. The MOCK form says MOCK at the top; the number is only stored masked.
3. The anchor moves to `pending_user_transfer_start` and gives the account to pay, the memo, `amount_in`, `amount_fee` and `amount_out`. StallPay builds an exact **unsigned** USDC plan. The seller must review and approve its immutable revision before the XDR/SEP-7 is released. StallPay does not sign it.
4. The seller's payment is a real testnet transaction. The mock anchor watches its account on Horizon, matches the payment by memo, moves to `pending_anchor`, then after a few seconds (`MOCK_ANCHOR_PAYOUT_DELAY_MS`, default 3000) to `completed` with a `MOCK-MOMO-...` reference.
5. StallPay polls `GET /transaction` and records each status; it reports completed only after exact approved ledger evidence and independent simulated payout evidence agree.

The mock anchor is served by the same app under `/mock-anchor/` (every response there has `X-StallPay-Mock: true`, and every status message starts with "MOCK"). Its account is a separate testnet account (`ANCHOR_SECRET`, created by `npm run mock-anchor:setup`). Limits are 1 to 20 USDC, the fee is a flat 0.1 USDC, and the GHS amount uses the demo `GHS_PER_USDC` rate, not a market rate.

**Memo check.** Once the anchor reports a `stellar_transaction_id`, StallPay loads that transaction from Horizon and checks the exact hash, source, memo/type, destination, asset, amount and authorization window against the original approved transaction, not mutable provider fields. This follows the advice from SDF office hours to check that the memo on the `stellar_transaction_id` matches.

**Proof log.** Each status change adds a `cashout` row to the proof log: time, anchor transaction id, amount, memo and, from `pending_anchor` on, the Stellar transaction hash. Mock rows say MOCK in their detail.

**Real test anchor.** Choosing `testanchor.stellar.org` (dashboard select, or `npm run demo:cashout -- --testanchor --approve-test-transaction`) runs the same client against SDF's reference anchor. On 27 Nov 2026 SEP-10, SEP-24 withdraw, the payment with its id memo, and the status sequence up to `completed` all worked on testnet. Its form asks for synthetic bank details, not mobile money, and it reports the fee in a different field. The current V2 safety gate treats external provider-reported completion as unknown until independent payout evidence exists; the earlier live reference run is not V2 settlement proof.

In `npm run demo:cashout -- --approve-test-transaction` the script fills the MOCK form for you and then signs the anchor payment with the merchant key, to stand in for the seller's wallet. That is test code only. With `--testanchor` you fill SDF's form yourself in a browser when the script prints the link.

Current limits: cash-out is from the merchant account (not the sponsored seller account). SeevCash remains disabled pending verified Testnet access. No real Ghana anchor is wired in. The app is loopback-only with authenticated merchant isolation and transactional SQLite. This local single-host implementation is not a production deployment.

The cash-out API requires a stable `Idempotency-Key` header (16–128 letters/digits/underscore/hyphen) on `POST /api/cashouts`. Repeat the same key and exact terms to recover a lost response; do not create a new key to repeat an ambiguous start. `POST /api/cashouts/:id/approve` accepts the current review revision. A changed provider quote cannot replace an approved plan. See [merchant infrastructure verification](docs/v2-merchant-infrastructure.md) and [V2 hardening verification](docs/v2-hardening-verification.md) for security boundaries and remaining gates.

## Payment proof log

Horizon and Stellar RPC do not keep history forever (RPC keeps events for about 7 days), so StallPay keeps its own record. Every sync writes one merchant-scoped proof row per payment to `stallpay.sqlite`:

- kind (`payment` in, `payout` out of the merchant account such as a refund the seller sent from their own wallet, `sponsorship` for a sponsored seller account, or `cashout` for an anchor withdrawal status)
- transaction hash and stellar.expert testnet link
- ledger number and ledger close time
- memo, asset, amount, sender and receiver, muxed id (if paid to an M address), and the account that paid the fee
- for a refund payout, the refund proposal it closed
- status (`paid`, `underpaid`, `overpaid`, `unmatched`, `sent`, `refund_sent`) and, for unmatched, the reason
- when StallPay first recorded it and when it last changed

Proof rows are maintained separately from invoices. A demo reset is for a fresh disposable CLI database only; consumed authorizations cannot be deleted or overwritten by a reset. If the seller later links an unmatched payment to an invoice, its row is updated, not duplicated. Older rows without a ledger number get it looked up on the next sync.

See it at `GET /api/proofs`, in the "Payment proofs" table on the dashboard, or with `npm run proofs`. `data/` is gitignored, so proofs stay on the machine running StallPay.

## Sample order

```
Hi, please I want 2 Tropi Twist pineapple and 1 mango. Deliver to East Legon. Thanks
```

That should become 2 pineapple + 1 mango = GHS 45 = 3 XLM (or 3.75 USDC at the USDC demo rate). In the dashboard, review the items, click Confirm, then copy the WhatsApp reply into the chat.

## Optional LLM fallback

The sample order does not need a language model. If regex finds no catalogue items, StallPay can ask an OpenAI-compatible model for item ids and quantities. Setup commands are in the review notes above. Leave `OPENAI_API_URL` and the API keys unset to keep the deterministic parser only.

The model may suggest items. Catalogue pricing, settlement matching, and human approval stay unchanged.

## Limits and honest status

- Testnet only. Do not point this app at mainnet. Testnet USDC has no value, and the GHS rates are fixed demo numbers.
- No live customers, no live shop, no revenue, no Mainnet, no real customer funds. Tropi Twist is the demo shop name.
- The mobile money cash-out is a MOCK. No anchor for Ghana is connected yet, and no real MoMo payout happens. SDF's test anchor works end to end but pays out to a fake bank account.
- StallPay does not send WhatsApp messages. The seller copies replies into the chat.
- Local-only merchant staff authentication/MFA, tenant-scoped data, transactional SQLite, rate limits and authenticated audit history are implemented. Public HTTPS deployment, distributed capacity, external key custody, and real Ghana settlement remain unverified.
- The cash-out runs from the merchant account, and SEP-10 signs in with the merchant key.
- M-address SEP-7 links have not been tested in a real wallet app yet; the main QR keeps the G address plus memo.
- A refund sent without the `RF-` memo does not close its proposal automatically.
- Each sponsored seller account locks 1.5 XLM of the merchant's reserve.

## Safety

- Keep `.env` and `data/` off git (both are in `.gitignore`).
- The dashboard never receives secret keys.
- The agent never signs or submits a transaction that moves money.
- The LLM never sets catalogue prices, certifies settlement, bypasses human approval, or signs or moves funds.
- With `STALLPAY_LLM_LOCAL_ONLY=true`, StallPay refuses non-local LLM endpoints so order text stays on the merchant machine.

## License

MIT, see [LICENSE](./LICENSE).
