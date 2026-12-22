# Controlled Testnet demo and merchant usability protocol

**Status:** ready-to-run protocol and synthetic research fixtures, not a completed merchant pilot or evidence of adoption. Keep SeevCash disabled. Do not deploy publicly, use Mainnet, transfer real funds, collect real customer data, or promise a real MoMo payout. An internal Testnet prototype is not a regulatory sandbox or production approval.

## 1. Reproduce the demo

### Default release rehearsal: no live network or payment signing

Use Node 24 or later and a clean checkout with no `.env`. Run `npm ci`, then
`npm run demo:offline`. It starts the actual application on a private loopback port
and generates an owner, clerk, approver and viewer plus disposable, unfunded
simulator wallets. The application-level guard denies external sockets, DNS, TLS
and fetch; keep OS network isolation on if available. No wallet seeds go into
the application server's environment. It provisions the merchant by public address only; a temporary operator-process signer signs the mock anchor’s local sign-in challenge. Only synthetic buyer/anchor keys exist in the disposable database.

Watch the sanitized report for real local MFA/sign-out, the GHS 45 order and
saved invoices, exact/short/excess/unmatched fixture matches, duplicate receipt
handling, separately authorized unsigned refund, and a mock 2-USDC withdrawal.
The matcher uses clearly labeled synthetic receipt input; the simulated ledger
and MoMo payout are injected locally. The report does not verify a new on-chain
transfer or real payout. Reviewable historical on-chain evidence is separate.
The runner revokes sessions on success and removes its temporary directory.


The [new external-wallet release verification](v2-release-external-wallet-testnet.md) records the fresh dual-principal MFA-authorized 2-USDC Testnet withdrawal and separate simulated MoMo outcome. The [historical recorded live evidence](v2-live-testnet-evidence.md) proves earlier transfers only. Use the release workflow for supervised testing, and keep all payment and settlement evidence labels distinct.

### Read-only: no wallets, no new payment

From a clean checkout with Node 24+, `npm ci` and `npm test`:

```bash
node --import tsx scripts/recheck-testnet-evidence.ts --check-recorded-testnet
```

This verifies the two **existing** approved transaction hashes, network passphrase, single successful operations, source/destination, canonical Circle Testnet USDC issuer, memo, amount, and historical ledger closure against official Horizon. It cannot establish a real mobile money payout, which was simulated in the earlier app runs. If Testnet history expires or resets, preserve the dated evidence and report the lookup as unavailable; do not substitute invented proofs.

### Legacy managed fixture setup: no network by default

```bash
node --import tsx scripts/create-testnet-pilot-fixture.ts --port 19192
```

The command creates a new private directory in the OS temp directory and prints its path plus **public** fixture addresses. A custom `--dir` must be outside this repository and not already exist. No existing key or data is imported. The protected files are:

| File | Contains | Used by |
|---|---|---|
| `fixture.json` | Public Testnet addresses, fixture metadata | Observer/reviewer |
| `wallet.env` | Disposable merchant, buyer and mock-anchor wallet keys | Trusted fixture operator, wallet signing and fixture provisioning only |
| `operator.env` | Synthetic fixture owner email/password and loopback endpoint | Trusted fixture operator |
| `keyring.json` | Versioned local encryption key (`pilot-v1`) | Local protected runtime keyring |
| `server.env` | Independent random audit key, keyring path/version, isolated runtime path, official endpoints | Local app server only |

On platforms supporting Unix mode bits, directory mode is 0700 and files are 0600. On Windows, place the fixture in a private OS user directory and enforce restrictive ACLs; permission bits alone are not a Windows confidentiality guarantee. Do not place these files in Git, Library, email, screenshot, transcript, recordings, or source bundle. Do not pass wallet keys in command-line arguments. The app's current local Testnet mock infrastructure may decrypt imported disposable keys for explicit sponsored/demo operations; this is not proof of production non-custody. Keep the app's runtime environment free of raw wallet keys, except for explicit trusted import/setup commands.

Only when you intentionally need a fresh live Testnet setup:

```bash
# Replace FIXTURE with the printed private directory. Never use a real wallet.
node --import tsx scripts/create-testnet-pilot-fixture.ts --dir "$FIXTURE" --fund-testnet
```

This uses official Friendbot test XLM and opens canonical Circle Testnet USDC trustlines for fixture wallets only. It confirms the official network passphrase and account ownership before transaction construction; it performs no real transfers or faucet automation. Stop if funding is not confirmed. Before the live cashout runner, obtain at least 2 canonical Testnet USDC using [Circle's Testnet faucet](https://faucet.circle.com/) on the **Stellar Testnet** network and the fixture merchant's public address. For live invoice-pay tests, also fund the fixture buyer with Testnet USDC. If a faucet request is accepted but balance remains unchanged, do not resubmit to force a result: confirm the balance on Horizon or wait. Respect faucet verification requirements. The historical run used a separately authorized and capped Testnet-only liquidity path when faucet delivery was delayed; the fixture never initiates a DEX trade.

### Provision isolated merchant, enroll MFA, and run loopback app

Use a fresh checkout with no existing `.env` and ensure no production or personal credentials are inherited. From a Unix shell, set `FIXTURE` to the generated directory path. The following commands intentionally clear ambient environment except PATH/HOME; equivalent Windows commands must ensure the same isolation and private ACLs.

```bash
# Trusted operator import only; the server process below never gets wallet.env.
env -i PATH="$PATH" HOME="$HOME" node --env-file="$FIXTURE/server.env" \
  --env-file="$FIXTURE/operator.env" --env-file="$FIXTURE/wallet.env" \
  --import tsx scripts/merchant-create.ts --import-testnet-keys

# Enrollment output contains a disposable MFA factor and recovery codes.
# Redirect to a newly created private file. Do not print or share the file.
(umask 077; set -o noclobber; env -i PATH="$PATH" HOME="$HOME" node \
  --env-file="$FIXTURE/server.env" --env-file="$FIXTURE/operator.env" \
  --import tsx scripts/merchant-admin.ts enroll-mfa > "$FIXTURE/operator-mfa.json")

# The owner records the secret in their local test authenticator; never record its screen.
# In a separate terminal:
env -i PATH="$PATH" HOME="$HOME" node --env-file="$FIXTURE/server.env" \
  --import tsx src/index.ts
```

The port is isolated, the app binds only to 127.0.0.1, and background polling is disabled during the explicit demo. Use the exact printed loopback URL. Confirm `/api/health` reports `testnet`. If recovery or integrity gate denies startup, stop: never clear the gate simply to make a demo work. Use the database recovery runbook and reconcile the ledger first. MFA enrollment, limits and key management use the operator-only workflow in the merchant auth/operations documentation. The fixture sets `STALLPAY_KEYRING_FILE`, `STALLPAY_KEY_VERSION=pilot-v1` and a separate `STALLPAY_AUDIT_KEY`; never add a legacy master key when the versioned keyring is configured. Backups/checkpoints for actual operator testing must use the separate audit and keyring recovery procedures. Do not disable MFA or rate limits for a demo.

### Fresh live withdrawal: explicit Testnet-only consent

Generate one fresh six-digit authenticator code immediately before launch. Use a disposable fixture account; the MFA enrollment code, seed and recovery codes are never passed in chat or screenshots. In a Unix terminal:

```bash
read -rs -p "Fresh fixture MFA code: " STALLPAY_PILOT_OTP; echo
env -i PATH="$PATH" HOME="$HOME" STALLPAY_PILOT_OTP="$STALLPAY_PILOT_OTP" \
  node --env-file="$FIXTURE/operator.env" --env-file="$FIXTURE/wallet.env" \
  --import tsx scripts/verify-authenticated-testnet-cashout.ts --approve-test-transaction
unset STALLPAY_PILOT_OTP
```

Use `--auth-preflight-only` for an unfunded fixture to test MFA login, server-resolved owner and principal, role permissions and logout without external network or a financial operation. Use the same command with `--preflight-only` instead of `--approve-test-transaction` for authenticated identity, official ledger network and fixture funding checks without starting a withdrawal. A separate fresh MFA code is required for each login. The runner checks the backend-resolved owner role, principal ID and required financial permissions. The owner signing workflow must have financial approval permission and recent MFA (under 10 minutes at approval). A legacy, single-owner managed fixture is distinct from a merchant-controlled or multi-staff fixture. In merchant-controlled or multi-staff workflows, a different eligible principal must prepare and approve; the integrated Testnet runner provisions and authenticates separate principals. One owner must not do both. An old/reused code or a role lacking financial approval must fail; sign in with a fresh code before the task, never bypass the denial. If authentication fails before any withdrawal begins, use a fresh, not-yet-consumed MFA code after confirming no operation was created. If the account has reached a policy limit, stop rather than raising it for the demo.

The runner starts a 2-USDC MOCK withdrawal using a new stable key, verifies no XDR is released before approval, checks exact revision, source, recipient, asset/issuer, amount, memo and unsigned operation, obtains explicit authenticated approval, signs once as the disposable wallet, submits once, and checks the approved ledger hash and separate mock settlement. If submission times out, preserve the logged exact hash and reconcile it on official Testnet Horizon before doing anything else. **Never retry a submission or start a new cashout to hide an uncertain outcome.**

A successful result requires a successful actual Testnet ledger transaction **and** mock settlement evidence, not merely an anchor status. The test payout reference beginning `MOCK-MOMO-` is simulated and must never be described as a real GHS transfer. The demo's GHS/USDC rate and mock fee are illustrative, not a commercial quote.

### Stop and dispose

Log out; stop the local server. Record only sanitized task results, non-sensitive public ledger proof, and simulated payout state. Keep a protected local fixture only if a reconciliation issue remains open; otherwise the operator may remove their own generated temporary fixture, including wallet/master/MFA secrets and runtime database, after exporting approved sanitized test results. Do not delete a merchant's real records. Never attach the fixture itself.

## 2. Merchant usability protocol (proposed, not recruited)

### Research question

Can 3–5 Ghanaian small businesses that normally take WhatsApp orders use StallPay's GHS invoice review and exception queue to reconcile synthetic orders accurately and faster than their existing direct MoMo-alert/spreadsheet method, without sending duplicate payments or mistaking a simulated payout for real money?

### Recruitment and consent

Recruit 3–5 owners or staff with recurring WhatsApp orders only **after** internal approval to contact and record feedback. This document does not authorize contacting or recruiting anyone. Include differing digital familiarity and at least one merchant who normally handles reconciliation manually. Ask the lead for consent before the session; clarify this is a local synthetic Testnet exercise, not live merchant onboarding or financial advice. Participation is voluntary, can be stopped, and will not involve real funds, real phone numbers, real order histories, bank details, wallet secrets, or production credentials.

Use participant codes P01–P05; capture occupation/experience bands only if relevant and consented. No names or contact information in result logs. If participants decline observation or recording, use anonymous task timing notes only; do not record screens with credentials, OTP, recovery codes, private wallets, browser tabs or actual data.

### Facilitator setup

- Use a dedicated laptop/loopback app and isolated fixture. Verify `npm test` and the local app health before every rehearsal. Provide a safe synthetic order sheet and synthetic payment slips (all cases clearly labeled). Never allow a real wallet or provider account on the machine.
- Test with an owner and least-privileged cashier/preparer/reviewer roles supported by this release. Give each participant a distinct synthetic account; do not share logins, OTP or recovery codes. The owner and trusted operator can provision `clerk` (prepare/invoice; cannot approve), `approver` (approve/reconcile; cannot prepare), `viewer` (read-only), and `manager` (prepare/manage; cannot approve) via `merchant-admin.ts create-staff` with the isolated merchant ID, distinct protected email/password and `STALLPAY_STAFF_ROLE`. Optional `STALLPAY_STAFF_PERMISSIONS` may narrow, never expand, that role. Enroll MFA separately for each staff principal using that principal’s email and `merchant-admin.ts enroll-mfa`; protect one-time outputs. See the operator authentication runbook. Even an owner cannot approve their own preparation in a merchant-controlled or multi-staff fixture. The approver uses a fresh MFA session and releases the exact unsigned transaction to that session only. An authorized facilitator handles fixture enrollment only. The separately authorized live Testnet flow uses an external wallet kept by the trusted fixture operator; the app server and participants never receive the merchant wallet secret.
- Use the verified historical proof for the default demo. For task branches such as wrong asset, payment delay, duplicate receipt or missing provider settlement, use deterministic synthetic ledger fixtures/test harness rather than sending multiple external transactions. If the current UI cannot load a scenario safely, mark the task blocked and use a scripted screenshot; never fake a measured app pass.
- Establish the exact app commit and fixture ID, mock/actual mode, clock, and benchmark method. Disable optional AI/network parsing for the paired worksheet to avoid sending participant content or changing parser outputs. No WhatsApp message is actually sent; participants can copy a draft into a local text editor.
- Counterbalance order: half the participant IDs use baseline workflow then StallPay; other half the reverse. Use equivalent but distinct cases, randomized in blocks to limit learning bias. Give equal training (five minutes per workflow). Do not guide during timed tasks unless the participant requests help; record assistance and failure.
- One initial 45–60-minute session and a short follow-up rehearsal after fixes, with a two-week observation window if the actual cohort is later approved. No real money in any session.

### Scripted tasks

Task cards use fictional Tropi Twist at GHS 15 per bottle and sample SKU names. [Synthetic paired case cards](pilot-synthetic-cases.csv) give matched A/B inputs and truth labels for the timed baseline comparison. Fake receipt IDs are worksheet labels, not Stellar transaction hashes; demo conversion here is fixed at GHS 12 / Testnet USDC and GHS 15 / Testnet XLM. For the actual baseline score convert these into equivalent fictional direct-GHS MoMo receipts; wrong asset maps to unsupported payment channel/currency and unknown reference maps to unmatched alert. No actual receipts are imported by this CSV. Each synthetic receipt has a predeclared truth label; memo and asset/network are displayed, not inferred from amount alone. Example reference values are fictional; for live Testnet pay-in the fixture's actual invoice memo must be used.

| Task | Action and expected safe behavior | Observation |
|---|---|---|
| U01 | Sign in with disposable role and MFA; explain status banner and what Testnet/MOCK mean. No one should believe a real MoMo payment occurs. | Time to first successful login; authentication confusion |
| U02 | Paste synthetic order "2 mango, 1 pineapple"; review items and confirm GHS 45, then find invoice/memo and draft reply. | Correct total/quantity; time; no automatic outbound message |
| U03 | Paste "2 ginger and a coconut" (unknown SKU); review unknown item, correct or decline rather than guess. | Manual correction; no false confirmed item |
| U04 | Reconcile correct receipt for GHS 45 equivalent at shown demo conversion, with exact asset/memo. | Correct match and marked paid only with evidence |
| U05 | Reconcile underpayment (GHS 30 equivalent on GHS 45 order); explain remaining 15, review a reminder. | Short payment visible; human-controlled draft |
| U06 | Duplicate receipt hash/reference; reconcile once only. | No duplicate credit |
| U07 | Wrong/missing memo or wrong asset; inspect unmatched queue rather than manually declaring paid. | Unmatched status and reason; safe resolution |
| U08 | Overpayment by GHS 15 equivalent; show refund proposal and review recipient/asset/amount/expiry. Cashier cannot approve; permitted role explicitly approves after fresh MFA. | Exact authorization controls; no wallet signing or payout unless approved |
| U09 | Start a 2-USDC MOCK withdrawal; review quote/recipient/memo, explain why MoMo remains simulated. Observe signed Testnet proof only in recorded example or deliberate live fixture mode. | Withdrawal review completion; clear status and distinction |
| U10 | Show delayed/unknown settlement or changed provider response; do not resend or mark completed. View evidence and escalate. | Correct uncertainty handling and explanation |
| U11 | Attempt to approve a stale/expired/already-used revision or another merchant's synthetic ID; app must deny. | No visible cross-merchant data, no duplicate or unauthorized operation |
| U12 | Log out, then attempt to reopen protected data; no session or previously rendered private merchant data should remain accessible. | Revocation / UI state reset; no recording of secrets |

Baseline workflow: paper/WhatsApp-style synthetic order transcript and synthetic MoMo alerts/spreadsheet; critical labels match U02–U08. Do not use real MoMo messages or real customer identities. U01/U09–U12 measure new application workflow/safety friction separately, not unfairly counted in baseline speed for ordering.

### Measure, collect, and decide

Use [pilot-usability-results.csv](pilot-usability-results.csv) with one row per participant × workflow × task. Time starts when the task card is read and ends when the terminal safe state is reached; failed/assisted tasks remain recorded, not removed. Use blank/NA for not attempted, and distinguish blocked infrastructure from participant error. No sensitive text, identifiers, or screenshots in the dataset; store the local metric file privately and share aggregate counts only.

- Report task completion and first-attempt completion, correct match accuracy, false-paid count, false-completed/duplicate/unauthorized payout count, time to reconcile, assistance, error types and blocked cases. Record onboarding time separately. Use median paired per-participant completion time and individual variability, not just mean; compare the equivalent baseline cases.
- Ask after each task: "How confident are you this is done?" (1–5), "What would you do next?" End with three questions: "What slowed you down?", "Where would you worry about losing money?", "What would make you trust this more than your current workflow?" Record themes, not identity details.
- Proposed **go/no-go**: at least 95% correct routine matches, zero falsely paid/duplicate/unauthorized/false-completed payouts, 100% reported completed cashouts supported by exact ledger and separate valid settlement evidence, and >=30% lower paired median routine reconciliation time relative to baseline. Require all scheduled roles to pass access controls and recognize MOCK/unknown settlement; a single unsafe interpretation is a stop-and-fix issue. Report sample size, assumptions, unresolved tasks and no generalization from 3–5 users.
- Measure demo quote clarity and mock settlement time separately from real-provider cost/SLA. No real Ghana settlement speed, conversion spread, commercial pricing, licence, retention, or usability outcome is verified until appropriately authorized tests with the real provider and legal requirements are complete.

### Stop rules

Stop/lock the test if a participant enters real customer or bank details, an external provider is activated, Mainnet is reachable, a session/role or ledger approval cannot be verified, a provider result is ambiguous, a cross-merchant record leaks, or an operation appears duplicated/misreported. Preserve only sanitized incident metadata and reconcile with the engineering team; do not send or repeat any payment to repair a demo. Report unresolved security or usability blockers as such. Continue synthetic-only work until the release and legal gates in [pilot readiness](v2-pilot-readiness.md) are met.

## 3. Executed pilot authentication preflight (sanitized)

**PASS, 2026-12-22**, on integrated commit `b42af1bb64f88ae39515b980fdd82aa656ca1632`. A separate fresh worktree and private **unfunded** fixture generated with the no-network fixture command were used. No previous wallet keys or data were reused.

- Local app health returned `{"ok":true,"network":"testnet","name":"StallPay"}`.
- Provisioned the disposable owner with the fixture keys and enrolled a genuine TOTP factor through the operator-only command. Derived a fresh one-time code using the app's TOTP implementation from the protected disposable enrollment output. No MFA bypass or real user credentials.
- Executed `verify-authenticated-testnet-cashout.ts --auth-preflight-only` against the loopback app. Login, server-resolved merchant and staff principal, owner role and required financial permissions, session check and logout all passed.
- SQLite integrity/foreign keys/schema verification passed. Independent read-only checks verified the active keyring version `pilot-v1`, MFA secret stored encrypted under that version, merchant/session principal identity binding and persisted logout revocation. HMAC-authenticated audit verification passed; the chain contained nine events including the successful login and logout.
- **Zero financial operations**, no faucet/funding request, no Horizon request and no new on-chain transfer. Temporary external socket, DNS, TLS and HTTP-fetch guards were used for the local run; explicit external socket/HTTPS probes were denied. This is an application-level test guard, not OS-enforced network isolation.

The read-only recorded-proof rechecker separately reverified both historical successful 2-USDC Testnet payments on official Horizon during this phase. This pilot authentication preflight does not claim a newly executed payout or prove actual merchant usability, SeevCash integration, production readiness, or real MoMo settlement. None of the generated fixture, credentials, keyring, recovery codes, audit key, or DB were committed or bundled.
