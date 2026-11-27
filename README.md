# StallPay

StallPay turns a WhatsApp-style juice order into a Stellar Testnet invoice, then matches the payment back to that order by memo and amount.

It is a starter for the Stellar Buildathon 2026 (Ghana chapter), built by Herbert Bempong in Accra. It is a Testnet prototype. It is not a live shop integration and it has no users.

The shop in the demo is Tropi Twist: bottled juice at GHS 15, ordered over WhatsApp. The product is an exception ledger for informal Ghana chat orders: exact, underpaid (how much is still owed, in GHS and XLM), overpaid (the excess), or unmatched. A local agent loop watches that ledger, decides what to do next, and queues the work for the seller.

## What it does

- Parses a pasted WhatsApp order (regex first, optional LLM if a key is set).
- Lets the seller review and edit items and quantities, and flags low-confidence or unknown items.
- Prices from a catalogue, not from a number the customer typed. The invoice, memo and QR are created only after the seller confirms.
- Converts cedis to XLM at a fixed demo rate: 15 GHS = 1 XLM, so one bottle is 1 XLM.
- Can price an invoice in testnet USDC instead (Circle's testnet issuer), at a fixed demo rate of 12 GHS = 1 USDC. The SEP-7 link then carries `asset_code` and `asset_issuer`.
- Matches a payment to an invoice by memo, asset and amount. A payment in the wrong asset, or a "USDC" from any other issuer, stays unmatched with a stated reason.
- Gives every invoice its own muxed (M...) address under the merchant account. A payment to that address matches the invoice by muxed id even with no memo; the SP- memo still works as before.
- Can pay the network fee for a customer's payment to the merchant (fee-bump), and can create a seller account with 0 XLM whose reserves and USDC trustline the merchant sponsors.
- When the seller sends a refund from their own wallet (memo `RF-<invoice memo>`), sync marks the refund proposal completed, links the payout proof, and takes the refund off what the invoice counts as paid.
- Keeps a payment proof log in `data/proofs.json`: hash, explorer link, ledger, memo, asset, amount, status and timestamps for every payment it syncs.
- After confirm, generates a short WhatsApp reply to paste back into the existing chat (items, GHS total, XLM amount, memo, SEP-7 link, and a note about the QR), with a copy button.
- Funds a merchant and a buyer account on Testnet with Friendbot.
- Lets you simulate a buyer payment with `npm run pay` or a labelled button in the dashboard.
- Watches Horizon and updates the exception ledger: exact, underpaid (with a still-owed follow-up message), overpaid, or unmatched.
- Runs a background agent loop (and `npm run agent` for a one-shot). The decide step uses deterministic rules first, with optional LLM wording if a key is set.
- For a short payment, drafts a reminder and schedules a re-chase after a seller-set delay (24 hours by default; the demo can use seconds).
- For an overpayment, prepares an unsigned refund transaction (XDR and SEP-7). It never signs or submits it.
- For an unmatched payment, ranks likely invoices by amount, time and sender history, with a stated reason.
- For a payment in full, marks the invoice settled once approved and drafts a thank-you receipt.
- Puts every agent action in a pending-approval queue. Approval is required for messages by default, and cannot be turned off for money. Nothing is sent or submitted automatically.
- Records every observation, decision, reason and outcome in an activity feed.

The full design, risks and Build Week plan are in [SPEC.md](./SPEC.md).

## Requirements

- Node 20 or later
- Network access to Stellar Testnet and Friendbot

## Run it

```bash
npm install
cp .env.example .env
npm run setup
npm test
npm run demo
npm run agent
npm start
```

Then open http://localhost:3000.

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
npm run demo:step2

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

StallPay still never signs or submits a refund. When sync sees an outgoing payment from the merchant with memo `RF-<invoice memo>` in the invoice's asset, it:

- marks the matching refund proposal `completed`, with the refund tx hash and a link to its payout proof;
- adds the amount to the invoice's `refundedXlm`, so an overpaid invoice that was refunded in full counts as paid;
- after a partial refund, lets the agent propose a refund for what is left.

Payouts already in the proof log are replayed on sync, so refunds sent before this existed are picked up too. In `npm run demo:step2`, the script signs the agent's unsigned refund with the merchant key to stand in for the seller's wallet. That is test code only; the app never does it.

## Payment proof log

Horizon and Stellar RPC do not keep history forever (RPC keeps events for about 7 days), so StallPay keeps its own record. Every sync writes one row per payment to `data/proofs.json`:

- kind (`payment` in, `payout` out of the merchant account such as a refund the seller sent from their own wallet, or `sponsorship` for a sponsored seller account)
- transaction hash and stellar.expert testnet link
- ledger number and ledger close time
- memo, asset, amount, sender and receiver, muxed id (if paid to an M address), and the account that paid the fee
- for a refund payout, the refund proposal it closed
- status (`paid`, `underpaid`, `overpaid`, `unmatched`, `sent`, `refund_sent`) and, for unmatched, the reason
- when StallPay first recorded it and when it last changed

Rows are never deleted. A demo ledger reset (`npm run demo`) clears invoices but keeps proofs. If the seller later links an unmatched payment to an invoice, its row is updated, not duplicated. Older rows without a ledger number get it looked up on the next sync.

See it at `GET /api/proofs`, in the "Payment proofs" table on the dashboard, or with `npm run proofs`. `data/` is gitignored, so proofs stay on the machine running StallPay.

## Why this is an agent

The loop is not just a status badge. It observes new Testnet payments, decides an action for each exception, can plan a later re-chase, prepares an unsigned refund, and keeps a decision log. The seller stays in the loop: the agent never sends a WhatsApp message and never submits a refund by itself.

## Sample order

```
Hi, please I want 2 Tropi Twist pineapple and 1 mango. Deliver to East Legon. Thanks
```

That should become 2 pineapple + 1 mango = GHS 45 = 3 XLM (or 3.75 USDC at the USDC demo rate). In the dashboard, review the items, click Confirm, then copy the WhatsApp reply into the chat.

## Optional LLM fallback

The sample order does not need a language model. If a messy message does not match the catalogue, you can set `OPENAI_API_KEY` or `STALLPAY_LLM_KEY` in `.env`. The model may suggest items, but the price still comes from the catalogue. Leave the key unset if you do not want this.

## Safety

- Testnet only. Do not point this app at mainnet.
- Keep `.env` and `data/` off git.
- The public dashboard never receives secret keys.

This local git repository should stay on this machine unless you later choose, yourself, to publish it for the Buildathon submission.
