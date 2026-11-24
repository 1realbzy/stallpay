# StallPay specification

A starter for the Stellar Buildathon 2026 (Ghana chapter). Built by Herbert Bempong, Accra.

StallPay turns a WhatsApp-style juice order into a Stellar Testnet invoice, then matches the incoming payment back to that order. The product is an exception ledger for informal Ghana chat orders, watched by a local agent loop: it should be obvious when a payment is exact, underpaid (how much is still owed, in GHS and XLM), overpaid (the excess), or not tied to any invoice, and the agent should propose the next action without sending money or messages on its own.

This document is the scope for 25 November to 1 December 2026. The code in this folder is a working Testnet MVP. It is not a live merchant product and it has no real customers.

## Problem

Small Accra shops take orders on WhatsApp. Payment then happens by transfer, cash or a screenshot of a receipt. It is easy to lose track of who has paid, whether the amount is right, and which order a payment belongs to.

Tropi Twist is the demo shop: bottled juice, sold over WhatsApp, GHS 15 per bottle. The shop is a setting Herbert already knows. Do not describe it as a live StallPay customer unless that becomes true.

## Scope for this MVP

In scope:

- Paste a WhatsApp-style order and parse the items and total.
- Let the seller review and edit items and quantities, flagging low-confidence or unknown items, before anything is issued.
- Price from a fixed catalogue (GHS 15 a bottle) and convert to XLM at a fixed demo rate.
- Create an invoice with a unique memo, a SEP-7 payment URI and a QR code only after the seller confirms.
- Generate a paste-back WhatsApp reply (items, totals, memo, SEP-7, QR note) and a still-owed follow-up for underpaid invoices.
- Create and fund a merchant Testnet keypair with Friendbot.
- Simulate a buyer paying from a second Testnet account (script, and a clearly labelled demo button).
- Watch Horizon for incoming payments and match them to invoices by memo and amount.
- Show an exception ledger: underpaid, overpaid and unmatched at the top, then unpaid invoices waiting for payment, then exact / paid. This ledger is the agent's to-do list.
- Run a background agent loop (and a one-shot `npm run agent`) that observes Horizon payments, decides an action with a deterministic decide step, and queues work for the seller.
- Draft a reminder and schedule a re-chase for underpayments; prepare an unsigned refund (XDR / SEP-7) for overpayments; rank likely invoice matches for unmatched payments; draft a thank-you receipt when an invoice is paid in full.
- Require seller approval for anything that would send a message (default on) or move money (always on, cannot be bypassed). Nothing is sent or submitted automatically. Record a decision log.

Out of scope for Build Week unless time is left after the core path works:

- A Soroban invoice contract.
- USDC or another issued asset (XLM first; add a test asset only after the 26 Nov payments workshop, with a confirmed Testnet issuer).
- Live WhatsApp Business API, real mobile-money cash-out, or a production database.
- Mainnet, real customer funds, or KYC.
- Varial / Freighter in-app signing (the SEP-7 link and QR are the wallet path; the script covers the live demo).
- Anchors and SEP-24.

Honesty rules: Testnet only. No traction claims. AgriReach is an unrelated undeployed prototype and should not appear as a StallPay user story.

## Demo catalogue and rate

| Product | Aliases the parser should catch | Price |
|---|---|---|
| Tropi Twist Pineapple | pineapple, pine, tropi twist pineapple | GHS 15 |
| Tropi Twist Mango | mango, tropi twist mango | GHS 15 |
| Tropi Twist Ginger | ginger, tropi twist ginger | GHS 15 |
| Tropi Twist Watermelon | watermelon, water melon, tropi twist watermelon | GHS 15 |

Fixed demo rate: **15 GHS = 1 XLM**, so one bottle is 1 XLM. This is a demo rate, not a live market price. It is set with `GHS_PER_XLM` and must be labelled as a demo rate in the UI and the pitch.

Sample order:

> Hi, please I want 2 Tropi Twist pineapple and 1 mango. Deliver to East Legon. Thanks

Result: 2 pineapple + 1 mango = 3 bottles = **GHS 45 = 3 XLM**.

Delivery notes may be parsed as text but they do not change the price.

## Data model

Stored locally in `data/store.json` (gitignored). Secrets never go in this file.

### Invoice

- `id` — stable id
- `memo` — unique MEMO_TEXT, form `SP-` plus 8 characters, 11 bytes, inside the 28-byte Stellar limit
- `createdAt` — ISO timestamp
- `customerNote` — optional delivery or WhatsApp text left over after parsing
- `sourceText` — the pasted order
- `items[]` — `{ productId, name, quantity, unitPriceGhs, lineTotalGhs }`
- `amountGhs` — catalogue total, two decimal cedis
- `amountXlm` — string with up to 7 decimal places, the exact expected payment
- `asset` — `XLM` for this MVP
- `status` — `unpaid` | `paid` | `underpaid` | `overpaid`
- `paidXlm` — sum of matched incoming payments (string)
- `payments[]` — references to payment ids
- `sep7` — the payment URI
- `parseMethod` — `regex` or `llm`

- `settledAt` — set when the seller approves a paid-in-full receipt

Derived at read time (not stored): `owedXlm` / `owedGhs` on underpaid invoices, `excessXlm` / `excessGhs` on overpaid invoices, `whatsappReply`, and `stillOwedReply` when the invoice is underpaid.

### Agent policy, proposals and decision log

Stored in the same local `data/store.json`.

- `policy` — `enabled`, `requireApprovalForMessages` (default on), `requireApprovalForMoney` (always true), `maxAutoChases`, `chaseDelayMs` (default 24 hours).
- `proposals[]` — queued agent actions (`draft_reminder`, `propose_refund`, `suggest_match`, `draft_receipt`) with status `pending` / `approved` / `rejected`, the reason, and any draft message, unsigned refund plan, or ranked matches.
- `decisions[]` — the activity feed: observation, decision, reason and outcome.

### Payment (incoming, from Horizon)

- `id` — Horizon operation id
- `pagingToken`
- `transactionHash`
- `from`, `to`
- `amount` — string, 7 decimals
- `asset` — `XLM` or `code:issuer`
- `memo` — text memo, or null
- `createdAt`
- `match` — `paid` | `underpaid` | `overpaid` | `unmatched`
- `invoiceId` — set when the memo matches an invoice

### Account config

Merchant and buyer secret keys live in `.env` only (`MERCHANT_SECRET`, `BUYER_SECRET`). Public keys can be derived. `.env` is gitignored. `.env.example` has empty placeholders.

## Stellar design

Network: **Stellar Testnet**. Horizon: `https://horizon-testnet.stellar.org`. Friendbot: `https://friendbot.stellar.org`. Network passphrase: `Test SDF Network ; September 2015`.

### Accounts

`npm run setup` creates a merchant keypair and a buyer keypair if they are missing, funds both with Friendbot, and writes the secrets to `.env`. The server never sends secrets to the browser. The buyer key is only used by `npm run pay` and by the labelled "Simulate buyer payment" demo action.

### Memo scheme

- Format: `SP-` + 8 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (no easily mixed characters).
- Unique among invoices in the local store. Retry on collision.
- Attached as `MEMO_TEXT`. 11 bytes, well under 28.
- The buyer must include this exact memo. The SEP-7 URI and QR already contain it.

### Payment request

SEP-7 URI (see [SEP-0007](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0007.md)):

```
web+stellar:pay?destination=<merchant>&amount=<xlm>&memo=<memo>&memo_type=MEMO_TEXT
```

A QR code encodes that URI so a Testnet wallet can scan it. Amounts use plain decimal strings, not scientific notation.

This MVP pays in **native XLM**. USDC (or any issued asset) needs a trustline on both accounts and a confirmed Testnet issuer. Do not hard-code an unverified issuer. After the 26 November payments workshop, if the organisers give a test asset, extend SEP-7 with `asset_code` and `asset_issuer` and filter Horizon matches on that asset. Keep the XLM path working.

### Detection

The server polls Horizon (`GET /accounts/{merchant}/payments`) on a short interval and also on `POST /api/sync`.

Important: the memo is on the **transaction**, not on the payment operation. For each incoming `payment` operation to the merchant, fetch the transaction and read `memo` / `memo_type`. Ignore `create_account`, outgoing payments, and operations that are not payments.

A paging cursor is stored so payments are not applied twice. Already-seen Horizon operation ids are skipped.

Streaming (`Accept: text/event-stream`) is a Build Week improvement if polling feels slow on stage. Polling is enough for the starter and easier to test.

### Matching and reconciliation

Compare amounts in stroops (1 XLM = 10^7 stroops). No floating-point equality.

For each new incoming native payment:

1. If `memo` matches an invoice, add this payment to that invoice and recompute `paidXlm`.
   - `paidXlm == amountXlm` → `paid`
   - `paidXlm < amountXlm` → `underpaid`
   - `paidXlm > amountXlm` → `overpaid`
2. Several payments can share the same memo (a buyer topping up an underpayment). They accumulate.
3. If the memo is missing, unknown, or does not match any invoice → `unmatched`. These stay visible on the reconciliation view. They do not change an invoice.
4. A non-XLM payment, in this MVP, is also `unmatched` (until a test asset is added).

The main dashboard view is an exception ledger. Exceptions come first: underpaid (with how much is still owed in GHS and XLM), overpaid (with the excess in GHS and XLM), and unmatched payments. Unpaid invoices wait below that. Exact / paid invoices follow. Each on-chain payment has a Stellar Expert Testnet link.

## Agent loop

The exception ledger is the agent's to-do list. A background loop runs on the same interval as Horizon polling, and `npm run agent` runs one cycle by hand.

Each cycle: sync new Testnet payments, observe invoice and payment states, run a clear **decide** step, then enqueue a proposal if needed. Rules decide the action first. If `OPENAI_API_KEY` or `STALLPAY_LLM_KEY` is set, the model may only rephrase the reason. If the key is missing or the call fails, the deterministic rule decision is used unchanged. The model cannot approve work, sign a transaction, or skip money approval.

Actions:

- **Underpaid.** Draft a reminder (how much is still owed, in GHS and XLM, plus the memo and SEP-7 link). After the seller approves it, schedule a re-chase after the seller-set delay (24 hours by default; a demo can use seconds). Stop when `maxAutoChases` is reached.
- **Overpaid.** Propose a refund of the excess and **build** an unsigned transaction (XDR) plus a SEP-7 `tx` link. StallPay never signs this transaction and never submits it, including after approval. Approval only marks the prepared refund as accepted by the seller.
- **Unmatched** (wrong or missing memo). Rank open invoices by amount closeness, time proximity and sender history, each with a stated reason. If the seller approves a suggestion, the payment is linked in the local ledger only.
- **Paid in full.** Draft a thank-you / receipt and, on approval, mark the invoice settled.

### Human in the loop

Approval is required for anything that would send a message (default on; the seller may turn this off so a draft is marked ready to copy without a click). Approval is required for anything that would send money, and that flag cannot be turned off. Even after approval, StallPay does not send WhatsApp messages and does not submit refunds. There is no WhatsApp Business API in this MVP; approved messages are still paste-back drafts. The dashboard shows a pending-approval queue and an agent activity feed.

This is an agent because it observes, decides, plans a follow-up, prepares a transaction, and records why — not because it pays or texts people by itself.


## AI parsing

Default path: a deterministic parser against the catalogue.

- It should read messages such as "2 Tropi Twist pineapple and 1 mango", "2x pineapple, 1 mango", "two pineapple", and "pineapple x2".
- Prices always come from the catalogue, never from a number the customer guessed in the chat, and never from the model.
- If the text mentions a cedi total, the parser may note it, but the invoice amount is still catalogue × quantity.
- If nothing in the catalogue is found, return an error the seller can fix, or try the LLM fallback.
- Flag problems for the seller instead of silently invoicing them: an unknown drink, a catalogue drink with no clear quantity, a cedi total in the chat that does not match the catalogue, or a parse that only came from the language model.

`POST /api/parse` returns this review draft only. It does not allocate a memo or create a QR. `POST /api/invoices` requires the confirmed `{ text, items: [{ productId, quantity }], note? }`. The server prices those items from the catalogue again and only then creates the invoice, memo, SEP-7 link and QR. A request with no items returns 400. Scripts may still call `createInvoice(text)`, which parses and then confirms the parsed items in one step.

LLM fallback (optional):

- Used only when the regex path finds no items and `OPENAI_API_KEY` (or `STALLPAY_LLM_KEY`) is set.
- The prompt lists the catalogue and asks for JSON `{ items: [{ productId, quantity }], note }`.
- The server still prices those items from the catalogue. Discard unknown product ids and non-positive quantities.
- If the key is missing, skip this path. The demo must work offline with the sample order.
- Never log the API key. Never send secrets to the model.

## 3-minute pitch script

Aim for a live Testnet path, not slides alone.

1. **30s — Problem.** "In Accra a lot of small shops take orders on WhatsApp. I have seen this with a juice brand, Tropi Twist. The order is easy. Matching the payment to the order is not. Receipts sit in the chat and it is hard to tell who has paid, and whether they paid the right amount."
2. **20s — What StallPay is.** "StallPay is an exception ledger for those chat orders. The seller confirms the items, then each invoice gets a unique memo. When the payment lands on Testnet, the dashboard shows exact, short, over, or not matched."
3. **70s — Live demo.** Paste the sample East Legon order. Review the items, confirm, and show 3 bottles, GHS 45, 3 XLM, the memo, the QR, the SEP-7 link, and the paste-back WhatsApp reply. Run the buyer payment (script or the demo button). Wait for Horizon. The invoice should move to Exact / paid, with a transaction link.
4. **40s — Exception ledger.** Show, or quickly run, an underpayment (same memo, smaller amount) and an unmatched payment (wrong or missing memo). Point at still owed, in GHS and XLM, and at the follow-up message. "This is the part I care about. Exact, short, over, or not matched to any order."
5. **20s — Close.** "This is a Testnet prototype, not a live shop integration. Next I want a test USDC path after the payments workshop, then a 30-day sprint: real WhatsApp notifications and a small seller trial."

If Horizon is slow, have a recording and a known transaction hash ready. Do not invent a paid result.

## Risks

- **Friendbot and Testnet lag.** Funding or payment detection can take a few seconds, or fail if Friendbot is busy. Retry setup. In the demo, trigger sync once after paying and wait. Keep a backup recording.
- **Memo length and wallet support.** MEMO_TEXT is 28 bytes; our memos are short. Some wallets handle SEP-7 poorly. The pay script is the reliable demo path; the QR is the real-world path.
- **LLM totals.** Models invent products and prices. Catalogue pricing is the guardrail. Regex is the default for the pitch.
- **Issued assets.** USDC on Testnet is easy to get wrong (trustlines, issuer). Stay on XLM until the workshop confirms a test asset.
- **Secret keys.** A leaked `.env` can empty a Testnet account (low risk) and is a bad habit before any mainnet work. Keep `.env` and `data/` out of git. Never paste secrets into the chat, the README, or screenshots.
- **Deadline timezone.** Submissions close 1 December "at midnight". Treat 22:59 Accra (23:59 Lagos) as the safe cut-off until the WhatsApp group confirms.
- **Scope creep.** Agents, ZK, Soroban and WhatsApp API are later. If the core path is not solid by 28 November, do not add them.
- **MCW clash.** MCW is due 3 December (official close 4 December 04:59 Accra). Finish StallPay on 1 December and leave 2–3 December for MCW, especially if the Accra showcase is 4 December.

## Day-by-day plan (25 Nov – 1 Dec 2026)

Times are Accra (UTC+0). Workshops are 16:00–17:00, office hours 17:30–18:30. Links arrive in the Buildathon WhatsApp group an hour before.

**Tue 24 Nov (optional prep).** This starter should already run. Skim this spec. Install Varial if you want to try the SEP-7 QR on a phone. Do not rewrite the product.

**Wed 25 Nov — Kickoff and first contract option.** Use the morning to run `npm test`, `npm run setup`, `npm run demo`, and `npm start`. Confirm Friendbot funding and a Paid invoice on Testnet. 16:00 kickoff, 17:30 setup office hour if anything is broken. After the session, only if the core path is green: try Scaffold Stellar or the official Hello World contract as a later invoice record, not as a rewrite of this app. If a contract is not compiling the same night, drop it and stay on classic payments plus memo.

**Thu 26 Nov — Payments workshop.** Morning: polish the dashboard and the underpaid / overpaid / unmatched cases so they are pitch-ready. 16:00 payments workshop (stablecoins, anchors, SEPs, path payments). 17:30 bring Horizon or wallet bugs. Add a test issued asset only if they give a confirmed issuer and the XLM path still works.

**Fri 27 Nov — Demo feel.** Tighten the WhatsApp paste experience, empty states, and error copy. 16:00 Agents workshop: steal only what helps the parser or a later "you confirm the invoice" step. Do not rebuild around x402. Dry-run the 3-minute script against live Testnet.

**Sat 28 Nov — Harden.** No official session. Optional: Open Build with Stellar, 14:00–18:00, One Corner Garden, Kokomlemle (separate from the 4 Dec showcase). Write the public README as you would show a judge. List the Testnet merchant address and one successful transaction hash. No secret keys in the repo or in screenshots. If energy is left, work on the MCW essay in the evening.

**Sun 29 Nov — Video and pitch.** Record a 2–3 minute demo (paste → invoice → pay → Paid → explorer, then one mismatch). Draft the showcase pitch, including a 30-day Instaward sprint. No new features after 18:00.

**Mon 30 Nov — Freeze.** Bug fixes and copy only. Skip the ZK workshop unless you are already using ZK (you should not be). Attend the 17:30 pitch office hour. Confirm the submission link, midnight timezone, and Accra venue in the group.

**Tue 1 Dec — Submit in the afternoon.** Final pass, then submit well before 22:59 Accra. Stop coding. Spend the evening on MCW, not on StallPay features.

## What this starter already does, and what Build Week should add

Already in this repo: regex parser with optional LLM fallback, seller confirmation before an invoice is issued, paste-back WhatsApp replies, invoice + memo + SEP-7 + QR, Friendbot setup, buyer payment script, Horizon polling, matcher, exception-ledger UI, a human-in-the-loop agent loop (reminders, unsigned refunds, suggested matches, receipts, decision log), tests for the parser, the matcher and the decide / guardrail logic, and an end-to-end Testnet demo script.

Likely Build Week additions, in order: a confirmed test USDC path; Varial wallet check of the QR; a short demo video; optional Soroban invoice record; a one-line human "confirm invoice" step before the request is shown to a buyer.

## Originality check (23 November 2026)

Herbert asked for a check against existing Stellar work before Build Week. This section is research only. No code was changed. Every project below was verified against a live official page, an official SCF recap, or a public hackathon listing. Projects were not invented. The Nordic payments company Vibrant (vibrant.io) was looked at and excluded: it is not a Stellar product. The former Stellar Vibrant wallet, now Vesseo, is a consumer USDC wallet, not an invoice or reconciliation tool, so it is not in the list.

What was searched: official SCF #44 and #45 recaps and the older SCF #29 recap; OpenGrants SCF records; DoraHacks and Devpost Stellar invoice / payment-link / POS projects; and official sites for African and global Stellar merchant tools (invoices, payment links, WhatsApp commerce, POS). Public write-ups of Stellar 14 in Accra did not name enough project detail to include a Ghana cohort app here.

### Closest projects

Ranked by overlap with StallPay (WhatsApp or chat order → invoice on Stellar → match the payment, including short, over and unmatched amounts).

1. **Nexar** — [DoraHacks listing](https://dorahacks.io/buidl/36330), [GitHub](https://github.com/rohitjadhav07/Nexar). Stellar Hackathon 2025 project: an AI chat turns natural-language commands such as “Create invoice for 500 USDC” into a shareable Stellar invoice with a payment link and a QR code. **Closest technically.** It already does AI-to-invoice and QR on Stellar. It is aimed at freelancers, social payments and bill splits, not at a Ghana shop’s existing WhatsApp order thread, and it does not make underpaid / overpaid / unmatched reconciliation the product.

2. **Catlog** — [payments page](https://www.catlog.shop/payments), [invoice and payment-link guide](https://blog.catlog.shop/how-to-collect-payments-faster-using-invoices-and-payment-links/). Nigerian business app for stores, invoices and payment links, including GHS, with links sent by WhatsApp, email or SMS and a paid / not-paid view. Awarded in [SCF #45](https://medium.com/stellar-community/scf-45-round-recap-1ecf281821ab) ($97,000) to use Stellar USDC as a settlement and payout layer ([OpenGrants record](https://opengrants.daostar.org/system/scf/project/catlog)). **Closest as an African merchant product.** The shop-and-WhatsApp-link shape is familiar. It is a full store and checkout (the public site describes Paystack, cards and transfers), not an AI parse of a pasted customer order, and not an on-chain memo matcher for the wrong amount.

3. **lomi.** — [invoicing](https://lomi.africa/invoicing). Live francophone West African payment processor: create an invoice or payment link, share it by email or WhatsApp, and get notified when it is paid, with a reference so the books can match the payment. Awarded in [SCF #45](https://medium.com/stellar-community/scf-45-round-recap-1ecf281821ab) ($95,000) to connect its mobile-money and card checkout to a Stellar XOF/USDC bridge ([OpenGrants record](https://opengrants.daostar.org/system/scf/project/lomi)). **Close on “send a WhatsApp invoice link.”** It is a MoMo/card checkout in the UEMOA zone, not a Ghana chat-order parser or an exception ledger for short and unmatched Stellar payments.

4. **Paycashless** — [official site](https://www.paycashless.com/). Nigerian SME payments: invoicing, a virtual POS, and a WhatsApp notification when a customer’s bank transfer lands. Awarded in [SCF #44](https://medium.com/stellar-community/scf-44-round-recap-b5e8acd87045) ($78,000) as a payments and financial-management platform for Nigerian SMEs ([OpenGrants record](https://opengrants.daostar.org/system/scf/project/paycashless)). **Close on SME invoicing and WhatsApp payment alerts.** The public product is bank-transfer collection first. It does not parse a WhatsApp order into a Stellar invoice or flag under / over / unmatched on-chain payments by memo.

5. **Link2Pay** — [DoraHacks listing](https://dorahacks.io/buidl/46217), [link2pay.xyz](https://www.link2pay.xyz/). Non-custodial Stellar payment links and invoices, with real-time payment status, built for a USDC-to-peso off-ramp in Latin America (PULSO Hackathon / Impacta). **Close as a Stellar invoice and payment-link app.** It is formal cross-border invoicing for Colombia, not informal Ghana WhatsApp orders or mismatch reconciliation.

6. **payBeam** — [Devpost](https://devpost.com/software/paybeam). Stellar invoice links, a merchant dashboard and split / third-party payments. Submitted to The Africa Hack (ALX bounty, GlobaChain payments / stablecoin track on Stellar). **Close as a Stellar invoice-link dashboard.** The distinctive idea is splitting a bill, not reading a chat order or classifying short and unmatched payments.

7. **Azza** — [useazza.com](https://useazza.com/). WhatsApp “financial super app” for African users, including GHS, for send / receive / buy / sell and cross-border payouts. Awarded in [SCF #44](https://medium.com/stellar-community/scf-44-round-recap-b5e8acd87045) ($89,000) and described there as a stablecoin payments platform built on WhatsApp ([OpenGrants record](https://opengrants.daostar.org/system/scf/project/azza)). **Close on WhatsApp money in Africa, including Ghana cedis.** It is a wallet and remittance chat, not a merchant invoice or payment matcher. Important caveat: the official FAQ, as of this check, lists Optimism, Ethereum, Solana, BSC, Tron, Polygon, Arbitrum, Base, Celo, Lisk and Assetchain, and does not mention Stellar. The SCF award is real; the live public site should not be described as a Stellar-only product.

8. **Beans** — [Check-out API](https://www.beansapp.com/info/check-out-api), [merchant QR SDK](https://github.com/Beans-BV/beans-merchant-sdk-javascript). Long-standing Stellar wallet with a merchant check-out API (amount, address, currency, optional memo, webhook) and an SDK to generate QR payment requests. The check-out page states it is a two-time SCF winner. **Close as a Stellar merchant QR and memo payment request.** It is a checkout and remittance rail, not WhatsApp order intake, and the public merchant API is about confirming a processed payment, not an under / over / unmatched ledger.

9. **Blink** — [useblinkapp.com](https://useblinkapp.com/), [docs](https://docs.useblinkapp.com/introduction). Merchant stablecoin payments that settle to Stellar USDC. Official docs describe shareable payment links, a checkout SDK and an API; the [SCF #44](https://medium.com/stellar-community/scf-44-round-recap-b5e8acd87045) award ($75,000) also describes in-person receipt of crypto over Bluetooth with instant local-currency settlement ([OpenGrants record](https://opengrants.daostar.org/system/scf/project/blink)). **Close as a Stellar merchant payment-link and POS tool.** It marks a checkout paid and sends a receipt. It is not a parser for a WhatsApp order, and it is not built around mismatched amounts.

### How different StallPay is

The overlap is real and should be said plainly in the pitch. Stellar already has invoice links and QR codes (Nexar, payBeam, Link2Pay, Beans, Blink). African SCF-backed products already send invoices or payment links on WhatsApp, or notify a merchant there (Catlog, lomi., Paycashless). Nexar already uses AI to create a Stellar invoice from a sentence.

What did not turn up, in these sources, is the specific job StallPay is aimed at: a small Accra shop already taking orders in an ordinary WhatsApp chat, pasting that message, pricing it from a local catalogue in cedis, issuing a Stellar request, and then treating **reconciliation of the wrong payment** as the product — exact, short, over, or not matched to any order. Most neighbouring tools are wallets, checkouts or storefronts that track paid versus not paid. StallPay should not claim to be the first Stellar invoice, the first payment link, or the first WhatsApp money app. It should claim a narrower, truer thing: an exception ledger for informal Ghana chat orders.

### Scope and positioning changes (buildable alone by 1 December)

Do not start a new product this week. Keep the existing Testnet path. These three changes sharpen the story and stay small.

1. **Lead with the exception ledger, not “AI invoices.”** In the UI and the pitch, the first thing a judge should see after a payment is the status: paid, underpaid (how much is still owed, in GHS and XLM), overpaid, or unmatched. That is the gap versus Catlog, lomi., Blink and Nexar, and the starter already does most of it. A short “still owed” line on an underpaid invoice is enough. Do not compete with Azza as a WhatsApp wallet.

2. **The seller confirms the parsed order before the request goes out.** The customer message can be messy, and prices must stay on the catalogue. A confirm step — items, GHS total, XLM amount, then issue — is a one-screen change, fits a real Ghana shop, and is different from Nexar’s “the AI just sends it.” It also matches the honesty rule already in this spec: the model does not set the price.

3. **Stay in the shop’s existing WhatsApp thread.** Catlog and lomi. already “send a payment link on WhatsApp.” StallPay should start from a *pasted incoming order*, then give the seller a ready reply to paste back in the same chat (amount, memo, SEP-7 link, and the QR). No WhatsApp Business API is required this week. That keeps the demo local and avoids looking like another bot the customer has to message.

### Status of these changes

Herbert approved these three changes on 23 November 2026. They are implemented in this folder:

1. The dashboard’s main reconciliation view is an exception ledger. Underpaid (still owed in GHS and XLM), overpaid (excess in GHS and XLM), and unmatched sit at the top. Unpaid invoices wait below. Exact / paid invoices follow.
2. `POST /api/parse` returns a review draft only. The invoice, memo, SEP-7 link and QR are created only after `POST /api/invoices` with the seller’s confirmed `{ text, items }`. Low-confidence and unknown items are flagged for review. Scripts may still call `createInvoice(text)` as an implicit confirm of the parser output.
3. After confirm, the invoice view includes a paste-back WhatsApp reply (items, GHS total, XLM amount, memo, SEP-7 link, and a note about the QR) with a copy button, plus a follow-up “still owed” message when the invoice is underpaid. No WhatsApp Business API is used.
