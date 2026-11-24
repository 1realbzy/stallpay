# StallPay

StallPay turns a WhatsApp-style juice order into a Stellar Testnet invoice, then matches the payment back to that order by memo and amount.

It is a starter for the Stellar Buildathon 2026 (Ghana chapter), built by Herbert Bempong in Accra. It is a Testnet prototype. It is not a live shop integration and it has no users.

The shop in the demo is Tropi Twist: bottled juice at GHS 15, ordered over WhatsApp. The product is an exception ledger for informal Ghana chat orders: exact, underpaid (how much is still owed, in GHS and XLM), overpaid (the excess), or unmatched. A local agent loop watches that ledger, decides what to do next, and queues the work for the seller.

## What it does

- Parses a pasted WhatsApp order (regex first, optional LLM if a key is set).
- Lets the seller review and edit items and quantities, and flags low-confidence or unknown items.
- Prices from a catalogue, not from a number the customer typed. The invoice, memo and QR are created only after the seller confirms.
- Converts cedis to XLM at a fixed demo rate: 15 GHS = 1 XLM, so one bottle is 1 XLM.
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
```

The dashboard can do the same demo payments so you do not need two browsers on stage. The exception ledger is the agent's to-do list; pending proposals appear in the approval queue.

## Why this is an agent

The loop is not just a status badge. It observes new Testnet payments, decides an action for each exception, can plan a later re-chase, prepares an unsigned refund, and keeps a decision log. The seller stays in the loop: the agent never sends a WhatsApp message and never submits a refund by itself.

## Sample order

```
Hi, please I want 2 Tropi Twist pineapple and 1 mango. Deliver to East Legon. Thanks
```

That should become 2 pineapple + 1 mango = GHS 45 = 3 XLM. In the dashboard, review the items, click Confirm, then copy the WhatsApp reply into the chat.

## Optional LLM fallback

The sample order does not need a language model. If a messy message does not match the catalogue, you can set `OPENAI_API_KEY` or `STALLPAY_LLM_KEY` in `.env`. The model may suggest items, but the price still comes from the catalogue. Leave the key unset if you do not want this.

## Safety

- Testnet only. Do not point this app at mainnet.
- Keep `.env` and `data/` off git.
- The public dashboard never receives secret keys.

This local git repository should stay on this machine unless you later choose, yourself, to publish it for the Buildathon submission.
