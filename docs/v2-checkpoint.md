# V2 checkpoint: first safe increment

2026-12-22. Local branch `work/stallpay-v2`, based on `31f8273`. See [baseline and exact SeevCash blocker](v2-baseline.md) and [pilot readiness](v2-pilot-readiness.md).

## Implemented

- `cashoutProvider.ts` resolves mock and SDF reference anchors deterministically. Unknown choices fail instead of falling back to a mock. SeevCash is deliberately disabled until an independently verified Testnet endpoint and sandbox access exist.
- Startup rejects non-Testnet passphrases or nonofficial Horizon/Friendbot endpoints. SEP-1 discovery, SEP-10 and unsigned withdrawal construction require Testnet; external anchor endpoints and form origins are checked. Reference-anchor SEP-1 was observed HTTP 200 with the Testnet passphrase and same-origin /auth and /sep24.
- Withdrawal ledger verification uses the original payment plan's hash and exact amount, memo/type, destination, and Testnet USDC; Horizon must report a successful transaction from the expected merchant. Provider confirmation and payout reference are necessary in addition to ledger evidence. Old completed records without the new verification marker are exposed as unknown settlement. Unknown status does not mean retry payment; inspect/reconcile first.
- Public API and dashboard allowlist provider fields, hide tokens and unverified payout references; UI explains why SeevCash is disabled and why an unknown outcome must not be retried. Local demo binds only to 127.0.0.1.
- This is not a complete provider adapter, production auth, merchant approval system, or durable transactional database. The actual SeevCash withdrawal remains **blocked** (documented endpoint advertises Public network). Existing historical proof rows are not a migrated/audited production ledger. Direct signed XDR verification intentionally does not support fee-bumped withdrawal transactions.

## Verification

| Check | Actual result |
| --- | --- |
| npm run typecheck | Passed |
| node --import tsx --test tests/*.test.ts | 99 passed, 0 failures/skips (baseline: 92) |
| node --check public/app.js | Passed |
| git diff --check | Passed |
| Local HTTP smoke (isolated ephemeral demo keys; before final UI and dashboard changes) | Unsupported provider rejected 400; SeevCash disabled 400; mock intent created 201/incomplete; auth token absent. No funds submitted. |
| SeevCash public SEP-1 + SEP-38 discovery | HTTP 200, explicit Public network and live Mainnet USDC. Stopped before auth. |
| SDF reference SEP-1 | HTTP 200, explicit Testnet and expected endpoints. Live reference withdrawal not run. |
| Actual SeevCash settlement | Not run; verified Testnet host/credentials unavailable. |

Reproduce local regression: `npm ci`, `npm run typecheck`, `npm test` (or `node --import tsx --test tests/*.test.ts` if the tsx CLI's IPC socket is restricted). The original README describes disposable Testnet setup and **simulated** mock payouts. Never use real keys. Its demo FX rates are not verified provider quotes.

## Remaining gates

1. Receive and verify sandbox endpoint/credentials and test KYC/merchant fixture through existing SeevCash contact; decide SEP-24 vs SEP-6 based on actual sandbox response.
2. Add provider quote, onboarding, submission/correlation and status adapter and verify a real Testnet transfer plus separate simulated provider settlement. No fallback to mock success for SeevCash.
3. Implement exact approval/revision/expiry and single-use execution claims, durable idempotent intent and evidence, backend merchant authentication/tenant isolation, database, backup/recovery, validated webhook processing and exact GHS arithmetic before merchant pilot.
4. Resolve baseline high dependency advisories, refund reconciliation/approval gaps, full isolated ZAP and security verification. Exercise concurrency, retries, unknown states and provider outages with persistent data. Assess licensing and contracts; run only the planned synthetic workshop until all live gates pass.

No push, public release, Mainnet, actual customer details, or real funds. No new emails.

For the later local controls, test results and remaining scope, see [V2 hardening verification](v2-hardening-verification.md).
