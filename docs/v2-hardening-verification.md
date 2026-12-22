# StallPay V2: local financial hardening checkpoint

Date: 2026-12-22. Starting checkpoint: `d00c891262c348cf6130bcb70f4c8e48702872ef`. Tested application source: `d79cf1d69038620bf1ecb9398e33ca1e333cc9aa`. This is a local Testnet-only engineering checkpoint, **not production readiness**.

## What changed

- Stellar SDK 14.6.1 → 16.4.1 removes the vulnerable `toml` parser and uses `smol-toml` 1.9.1. Minimum Node version is now 22. The SDK compatibility test exercises a synthetic Horizon account response and sponsored transaction.
- Withdrawals reserve a durable operation and request fingerprint before the provider call; a repeated stable idempotency key returns the same result, conflicting terms fail, and an unresolved same-fingerprint start blocks even a new key. A lost provider response is recorded as unknown; no automatic resubmission.
- Refunds and withdrawals require seller review of a single unsigned Stellar Testnet payment. The revision binds the complete XDR hash (including sequence, fee and time bounds), source, exact recipient, asset/issuer, amount, memo/type, expiry, operation scope, and reviewed provider quote for withdrawals. Approval consumes one authorization before the XDR is exposed. A changed revision, expired approval, repeated approval, or invalid amount fails closed. Ledger amounts use exact stroop arithmetic, including the signed-int64 amount boundary.
- Successful ledger evidence must match the original approval and ledger-close time. A payout is a separate fact: only the local mock simulator's matching settlement evidence plus exact ledger evidence can mark its payout complete. A provider status or payout reference alone cannot do that. Provider mutation or regression, missing ledger evidence, timeouts and unverified legacy records become unknown. A funded or ambiguous operation does not re-release a payment plan.
- Refund sync records outgoing ledger operations durably, but does not credit or complete a mismatched, unapproved, expired or duplicate refund. Those remain visible for manual reconciliation. Historical proof rows cannot imply exact approval retroactively.
- Financial operations, observed payouts and proof writes use single-host file persistence with an exclusive lock directory, atomic rename, file fsync and Linux directory fsync. Independent process restarts and concurrent calls are tested. A crash leaving a stale lock fails closed rather than deleting a lock automatically.
- The loopback HTTP app rejects untrusted Host headers, cross-origin browser mutations and non-JSON body submissions. It sets CSP (nonce for the mock form), anti-framing, no-sniff, no-referrer, resource-isolation and no-store API headers. Malformed bodies receive safe JSON without a source path or stack. Provider token fields and unsafe interactive URLs are excluded from public views.

## Evidence

Each meaningful implementation stage ran typecheck and the full regression command. The early environment's tsx IPC restriction was avoided with the equivalent Node import runner; `npm test` now uses it directly.

| Check | Result |
|---|---|
| Baseline at d00c891 | 99 tests |
| Financial controls before dependency merge | 102/102 |
| SDK upgrade in separate branch | 100/100; clean audit |
| Combined controls + SDK | 103/103 |
| HTTP middleware | 104/104 |
| Independent-process durability | 105/105 |
| Final npm test | **106/106, zero failures or skips** |
| Final npm run typecheck | Passed |
| node --check public/app.js and git diff --check | Passed |
| npm audit (all installed dependencies) | **0 critical, high, moderate, low or informational vulnerabilities** |
| Gitleaks 8.30.1, branch history through tested source | 26 commits, **0 findings** (redacted report) |
| ZAP 2.17.1 baseline | Missing CSP/anti-clickjacking/no-sniff, Express version header; malformed JSON exposed source paths. |
| ZAP 2.17.1 final, targeted active and passive | **0 high, medium or low alerts**, 2 informational; all three active jobs completed at 100%, passive queue empty. |
| Actual isolated Chromium 158 browser | Sample order review, mock intent/start, mock form submit pass; malicious unknown form ID 404; zero JS/CSP errors; no external browser requests. |
| Real Testnet ledger submission / SeevCash payout | **Not executed**; ledger evidence in lifecycle tests is synthetic. |

The complete local mock lifecycle exercises actual in-process SEP-10 and form creation, provider acceptance followed by timeout, same-key and different-key ambiguity, concurrent approvals and refreshes, expiry and stale revisions, amount/asset/recipient/memo/quote/hash tampering, false provider completion, provider outage, funded-state regression, uncertain ledger evidence and subsequent verified simulated completion. It also covers legacy completion projection, exact refund evidence and cross-process durable idempotency.

The dynamic scan ran on a fresh tracked-source snapshot using random unfunded keys, isolated data, local-only listening, no poll loop and a temporary Node outbound socket/DNS guard. The guard explicitly rejected an external socket probe; it is defense-in-depth, not OS-level network sandboxing. The browser blocked requests outside the exact loopback origin. ZAP scope was limited to that isolated origin: 23 seeded HTTP requests, plus an unfunded mock intent and form; active jobs targeted only the home page, health endpoint and non-financial parser. Financial endpoints received safe invalid/no-effect probes and were exercised in regression tests; a broad active financial-endpoint attack was not run. No external provider or ledger was contacted by the scan. The informational XSS hot-spot is the mock form's id query parameter: the server generates UUIDs, performs exact lookup, escapes output, and disallows unmatched IDs; the malicious unknown-ID browser probe returned 404. This is not a proof that all XSS or other vulnerabilities are absent.

Security tools were acquired from their official release artifacts, checksummed against GitHub release metadata (ZAP Linux SHA256 `422ef5424c291a6ed7154894e83df3f4e6fbad511465c0ceaf0fc47b0eb24a58`; Gitleaks Linux x64 SHA256 `551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb`). Chromium's official Playwright download was blocked, so the isolated browser test used pinned `@sparticuz/chromium@158.0.1` installed separately, with install scripts disabled. None of these tools are production dependencies.

## Reproduction and operator boundary

Use Node 22 or newer, `npm ci`, `npm run typecheck`, `npm test`, `npm audit`, `node --check public/app.js` and `git diff --check`. No external Stellar transaction is made by the regression suite. For local test execution, use disposable Testnet keys only; demo CLI scripts that sign a test refund or withdrawal now need `--approve-test-transaction`. Do not sign an expired plan. If a pre-approval refund expires, reject it and re-review a fresh proposal; an already-released expired plan must be reconciled before replacement. Withdrawals with unresolved provider acceptance or settlement require manual reconciliation, not repeated payment.

This is application-level approval of the exact unsigned envelope and acceptance of ledger evidence. A wallet owner who controls its own key can still construct a different transaction outside StallPay. This does not establish a custody, multisig or transaction-signing service. The app guards withdrawals/refunds; existing explicitly initiated Testnet fee sponsorship and payment simulation remain separate demo flows.

The single-host JSON store is not a production database nor a tamper-evident ledger. Do not manually remove stale `.lock` directories until the operator definitively establishes that no server or CLI writer is running, snapshots the data, inspects the operation/ledger state and establishes the outcome before retrying. Separate proof rows are derived records and may need manual reconstruction from durable operation evidence if a crash occurs between files. Linux durability checks do not establish equivalent Windows power-loss guarantees. No merchant identity, tenant authorization, encryption-at-rest production design, production rate limiting, authenticated multi-host database/backup recovery, legal approval, or regulated settlement process is established. Demo FX and cedi calculations are not live provider quotes. An actual signed withdrawal and external payout settlement are not proven.

## SeevCash remains blocked

No changes enabled SeevCash; the provider's documented endpoint announced Stellar Public network at the previous checkpoint. Require a provider-confirmed, independently verified Testnet endpoint, sandbox credentials and synthetic fixture before any authentication or test withdrawal. A real sandbox result must prove a distinct payment and independently reconciled payout; no provider-only success.

No push, deployment, Mainnet activity, real funds, real customer data or new provider outreach.
