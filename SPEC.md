# StallPay specification

A starter for the Stellar Buildathon 2026 (Ghana chapter). Built by Herbert Bempong, Accra.

StallPay turns a WhatsApp-style juice order into a Stellar Testnet invoice, then matches the incoming payment back to that order. Reconciliation is the point of the product: it should be obvious when a payment is exact, short, over, or not tied to any invoice.

This document is the scope for 25 November to 1 December 2026. The code in this folder is a working Testnet MVP. It is not a live merchant product and it has no real customers.

## Problem

Small Accra shops take orders on WhatsApp. Payment then happens by transfer, cash or a screenshot of a receipt. It is easy to lose track of who has paid, whether the amount is right, and which order a payment belongs to.

Tropi Twist is the demo shop: bottled juice, sold over WhatsApp, GHS 15 per bottle. The shop is a setting Herbert already knows. Do not describe it as a live StallPay customer unless that becomes true.

## Scope for this MVP

In scope:

- Paste a WhatsApp-style order and parse the items and total.
- Price from a fixed catalogue (GHS 15 a bottle) and convert to XLM at a fixed demo rate.
- Create an invoice with a unique memo, a SEP-7 payment URI and a QR code.
- Create and fund a merchant Testnet keypair with Friendbot.
- Simulate a buyer paying from a second Testnet account (script, and a clearly labelled demo button).
- Watch Horizon for incoming payments and match them to invoices by memo and amount.
- Show a reconciliation view: unpaid, paid, underpaid, overpaid, and unmatched payments.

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

The dashboard must show all five states clearly, with a Stellar Expert Testnet link for each transaction.

## AI parsing

Default path: a deterministic parser against the catalogue.

- It should read messages such as "2 Tropi Twist pineapple and 1 mango", "2x pineapple, 1 mango", "two pineapple", and "pineapple x2".
- Prices always come from the catalogue, never from a number the customer guessed in the chat, and never from the model.
- If the text mentions a cedi total, the parser may note it, but the invoice amount is still catalogue × quantity.
- If nothing in the catalogue is found, return an error the seller can fix, or try the LLM fallback.

LLM fallback (optional):

- Used only when the regex path finds no items and `OPENAI_API_KEY` (or `STALLPAY_LLM_KEY`) is set.
- The prompt lists the catalogue and asks for JSON `{ items: [{ productId, quantity }], note }`.
- The server still prices those items from the catalogue. Discard unknown product ids and non-positive quantities.
- If the key is missing, skip this path. The demo must work offline with the sample order.
- Never log the API key. Never send secrets to the model.

## 3-minute pitch script

Aim for a live Testnet path, not slides alone.

1. **30s — Problem.** "In Accra a lot of small shops take orders on WhatsApp. I have seen this with a juice brand, Tropi Twist. The order is easy. Matching the payment to the order is not. Receipts sit in the chat and it is hard to tell who has paid, and whether they paid the right amount."
2. **20s — What StallPay is.** "StallPay turns that chat into a Stellar invoice. Each invoice has a unique memo. When the payment lands on Testnet, the dashboard matches it by memo and amount."
3. **70s — Live demo.** Paste the sample East Legon order. Show 3 bottles, GHS 45, 3 XLM, the memo, the QR and the SEP-7 link. Run the buyer payment (script or the demo button). Wait for Horizon. The invoice should flip to Paid, with a transaction link.
4. **40s — Reconciliation.** Show, or quickly run, an underpayment (same memo, smaller amount) and an unmatched payment (wrong or missing memo). Point at the flags. "This is the part I care about. Exact, short, over, or not matched to any order."
5. **20s — Close.** "This is a Testnet prototype, not a live shop integration. Next I want a test USDC path after the payments workshop, then a 30-day sprint: real WhatsApp notifications and a small seller trial, still with a human confirming the invoice before it goes out."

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

Already in this repo: regex parser with optional LLM fallback, invoice + memo + SEP-7 + QR, Friendbot setup, buyer payment script, Horizon polling, matcher, reconciliation UI, tests for the parser and the matcher, an end-to-end Testnet demo script.

Likely Build Week additions, in order: a confirmed test USDC path; Varial wallet check of the QR; a short demo video; optional Soroban invoice record; a one-line human "confirm invoice" step before the request is shown to a buyer.
