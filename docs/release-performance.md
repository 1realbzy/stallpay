# Release candidate performance: bounded local workload

**Measured local Testnet prototype only; no live users, settlement, or production capacity claim.**

## Reproduce

Node 24+ and locked dependencies installed. Run `node --import tsx scripts/benchmark-release.ts` from repository root (optional `BENCH_MERCHANTS=4 BENCH_INVOICES=10`; defaults shown; bounded 1–10 and 1–30 respectively). The benchmark:
- Creates a new private temporary SQLite database and random disposable merchant keys, independent audit/master keys, passwords and MFA enrollment for each isolated merchant.
- Starts actual Express entry point on a free loopback port; runs the real login, invoice creation, payment reconciliation, invoice detail and dashboard HTTP routes with cookie/CSRF, permissions, transaction and audit controls intact.
- Uses one independent sequential client per merchant concurrently, each with its own session. After creating invoices, injects one synthetic Horizon SDK payment per invoice using exact invoice memo/amount; first reconciliation checks every invoice is paid; replay checks unchanged payment count. Synthetic ledger is installed only in benchmark process, external socket/DNS and transaction submission are rejected, background poll delayed, LLM disabled. This is not an actual Stellar transaction or mobile money settlement.
- Measures elapsed client latency including actual response parsing (nearest-rank p50/p95/p99/max), throughput, error count, process CPU time, observed peak RSS at completion points, event loop delay samples, full audit verification count/time via diagnostics channel and final verified chain/record counts. Client and server share a Node process, so CPU/RSS include benchmark driver. Output is aggregate numeric results only, temp state removed and local app shuts down. Any failed request/semantic reconciliation assertion leads to nonzero exit. Independent tamper/auth/recovery regression is separately run.

## Measured results

Default workload on Linux Node v24.24.0, AMD EPYC 9V74, 9 visible logical CPUs; 4 concurrent merchants, 40 invoices, 4 first reconciliations, 12 reconciliation replays, 40 detail reads, 12 dashboard reads, 4 MFA logins, 112 requests total. Both profiled runs registered **0 failures**; both retained 40 invoices, 40 payments, 40 proofs, 40 proposals and 160 decision rows, final authenticated audit chain verified with 231 entries. 16 synthetic ledger queries each. Baseline source d4bbb1e with measurement instrumentation only; optimized same workflow/fixture size. Exact measured values are in [release-performance-evidence.json](release-performance-evidence.json).

| Stage | Baseline p95 ms | Optimized p95 ms | Baseline req/s | Optimized req/s | Full audits before → after |
|---|---:|---:|---:|---:|---:|
| MFA login (n=4) | 365 | 768 | 10.52 | 5.14 | 56 → 40 |
| Invoice create (n=40) | 1917 | 1709 | 4.03 | 5.03 | 1320 → 880 |
| First payment reconciliation (n=4) | 1270 | 944 | 3.15 | 4.23 | 172 → 112 |
| Reconciliation replay (n=12) | 2197 | 1503 | 2.71 | 3.62 | 444 → 288 |
| Invoice detail read (n=40) | 3248 | 1049 | 2.03 | 5.99 | 880 → 600 |
| Dashboard (n=12) | 1723 | 811 | 3.11 | 7.00 | 240 → 156 |

Total measured wall time 39.60 → 21.38 s; CPU time 26.54 → 18.39 s (31% lower); complete audit scans 3112 → 2076 (33% fewer); inclusive time in full audit verification 32.12 → 14.77 s. Observed peak RSS across stages 259.0 → 258.9 MiB. Final standalone authenticated audit verification 11.38 → 4.88 ms (one sample, not a distribution). DB size 651,264 → 647,168 bytes (fresh independent randomized fixture; minor layout variation not meaningful). First uninstrumented baseline run on same workload had lower latencies (invoice p95 805ms), evidence of shared-host contention. Other verification tasks were active in the environment, so before/after wall-clock improvement is indicative only; CPU and deterministic scan counts are more defensible. MFA login wall latency worsened despite fewer audits, and the event-loop monitor can miss samples during fully blocked short stages. These are small bounded runs, not statistically representative load/soak tests or a service SLA.

## Proven bottleneck and remediation

Profiling showed one invoice create caused 33 complete integrity scans, with most elapsed time during full verification. Existing connection setup ran transactional schema checks and verified every domain even before a read/write transaction that verifies the entire database again. The implementation now:
- Checks already-current schema with a read rather than redundant DDL/write lock; fresh/migration bootstrapping keeps transactional recheck.
- For private internal domain read/write/import/recovery acknowledgment paths, skips only duplicate opening scan; the existing independent full verification remains inside the actual read/write transaction, plus existing post-write verification before commit. Default public DB opener remains fully verified. No cache or trust of prior connection state.
- Combines auth opening verification and recovery-fence check in the **same transaction snapshot** instead of opening a second connection and independently re-scanning; key version remains checked and existing authority transaction/read/write checks retained.
- Decodes/validates the HMAC key once per fresh full chain traversal instead of repeating conversion for every row, but verifies every MAC, sequence, mirrored domain and authorization state; no cross-request cache or omitted evidence check.

Remaining overhead is substantial (22 full verifications per invoice create; latency grows with audit/financial record volume), and this single-host synchronous SQLite design blocks the event loop during verification. Keep pilot bounded; measure growing data, realistic staff workload, independent host CPU/memory and process separation; do not extrapolate from 4 merchants to high-scale production. Further architecture changes need separately reviewed integrity and concurrency design, not weakening checks for speed. No expensive hardware, hosted database, deployment or real transactions were introduced.

## Final integrated runtime retest

The exact integrated runtime `b2953eed4678ab732bbf943986f802c537bac294` was extracted with `git archive` into a fresh isolated directory, installed with `npm ci --offline` from a populated package cache (139 packages), and passed `npm run typecheck`. No canonical dependency installation was reused. Only the benchmark harness was copied from this follow-up: OS-assigned port 0, captured from the real server bind; no runtime changes. The same legacy custodial owner workload was rerun, then `BENCH_WALLET_MODE=external-staff node --import tsx scripts/benchmark-release.ts` exercised four public-key-only merchant wallets, each with actual owner, clerk and viewer MFA sessions. Clerk created invoices, owner reconciled and viewer read invoice details and dashboard. This mode does not test signed wallet payouts; only synthetic ledger receipts. Four merchants were active concurrently per stage, not 12 simultaneous clients. The results below report complete HTTP requests and application semantic checks.

| Stage | Legacy p95 ms | Public-only multi-staff p95 ms | Legacy req/s | Public-only multi-staff req/s |
|---|---:|---:|---:|---:|
| mfa-login | 323 | 248 | 12.32 | 15.84 |
| mfa-login-clerk | n/a | 228 | n/a | 17.42 |
| mfa-login-viewer | n/a | 351 | n/a | 11.32 |
| invoice-create | 1058 | 1129 | 8.15 | 6.31 |
| payment-reconciliation-first | 1185 | 1210 | 3.37 | 3.30 |
| payment-reconciliation-replay | 1012 | 1270 | 5.20 | 4.26 |
| invoice-detail-read | 895 | 989 | 5.93 | 5.80 |
| dashboard | 772 | 563 | 7.46 | 8.82 |

| Aggregate | Legacy owner | Public-only multi-staff |
|---|---:|---:|
| Requests | 112 | 120 |
| Failures | 0 | 0 |
| Full audit scans | 2184 | 2264 |
| Stage wall time (s) | 17.08 | 19.46 |
| CPU seconds | 18.77 | 22.13 |
| Inclusive full audit time (s) | 12.23 | 14.51 |
| Peak sampled RSS (MiB) | 261.0 | 259.4 |
| Verified final audit entries | 231 | 255 |

Both modes verified 40 invoices, 40 exact payments, 40 proofs, 40 proposals, 160 decisions and 16 synthetic ledger query calls; 0 HTTP or semantic failures. The legacy run retained 29.8% fewer full audit verifications than the original profiled baseline (2184 vs 3112), reflecting added authorization checks since the first optimization. These runs are sequential but shared-host contention remains uncontrolled; no statistically significant latency claims. Full audit scans still dominate CPU and latency at this size, especially for invoice/detail and repeated reconciliation. No external socket or DNS connection allowed by harness, no ledger submission.
