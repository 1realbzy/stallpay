# StallPay V2 engineering checkpoint

Date: 2026-12-22 UTC. Isolated local development branch `work/stallpay-v2`, forked from `31f8273d2eb2266e4682d51775fde8f5d1712af6` (origin/master). Fresh clone, clean initial tree, no prior local changes. No push or deployment.

## Phase 1: observed baseline

- Node v24.24.0 / npm 11.21.3. Locked dependencies installed (156 packages) with `npm ci --cache /tmp/stallpay-v2-npm-cache --no-audit --no-fund`. Default home cache was unwritable; no lockfile changes.
- `npm run typecheck`: pass.
- `npm test`: the tsx CLI failed to open a restricted Unix IPC socket (EPERM). Equivalent `node --import tsx --test tests/*.test.ts`: **92 tests, 31 suites, 92 passed, 0 failed or skipped**. These are local baseline tests, not live provider proof.
- `npm audit --cache /tmp/stallpay-v2-npm-cache --json`: two high severity entries (SDK's transitive TOML parser and SDK dependency chain), zero critical. Suggested remediation upgrades the Stellar SDK across major versions to 17.5.0. Do not blindly apply a breaking upgrade; a separately validated SDK/parser upgrade is a prerequisite for exposing the app to untrusted external providers. Advisories: GHSA-82x6-q7mm-w9cf, GHSA-v5mp-jgw5-2x6j, GHSA-4qx8-w7c3-pj3p, GHSA-9j65-hcg3-gc64, GHSA-9qmh-m7c6-f92p, GHSA-h895-cgqg-jf52.
- Basic tracked-file inspection found no tracked .env, data ledger, PEM/key files or matches to the Stellar secret-key pattern. Not a comprehensive secret scan.

### Lifecycle and systems of record

1. `parser.ts` / `invoices.ts`: parse text and price catalogue items in GHS; merchant confirms items; invoice stores a reference, asset, amount and payment URI.
2. `stellar.ts`: polls Stellar Horizon; payment operation ids, network, asset issuer, memo and muxed destination are the ledger evidence. `matcher.ts` reconciles and records payments, exceptions and conflicts; `store.ts` saves local JSON with in-process serialized mutations.
3. `agent.ts`, `agentDecide.ts`, `agentPolicy.ts`: investigate discrepancies, propose matches, reminders or refunds. Merchant approval is a separate path; refund XDR is unsigned. `refunds.ts` sees outgoing payments and reconciles them. `proofs.ts` records transaction evidence.
4. `cashout.ts` / `sep24.ts` / `mockAnchor.ts`: SEP-10 challenge authentication, interactive withdrawal intent, unsigned payment to anchor, provider status lookup and on-chain evidence. Invoice status is distinct from payout status. The mock's external payout is synthetic; the public reference anchor is not a Ghana MoMo provider.
5. `index.ts` and `public/app.js`: dashboard and API. Existing deployment is a single-merchant local demo, not a secure hosted multi-tenant app.

### Threat review and release gates

| Boundary / asset | Baseline risk | Required action before real-funds pilot |
| --- | --- | --- |
| Browser/API and merchant resources | No backend merchant authentication, ownership enforcement or tenant isolation; unauthenticated routes include approval, demo-pay and fee-bump. | Backend auth/session/CSRF/rate limits, ownership on every route, remove demo signing and restrict fee sponsorship; cross-tenant tests. |
| Wallet and network | Server holds demo merchant/buyer secrets; editable network configuration. | Restrict all development effects to Testnet, external merchant-held signing, bind the exact approved payload and expiry. No real keys or mainnet. |
| Withdrawal | Anchor responses mutable; baseline can show provider-completed independently of matched chain evidence. | Fail closed on network, issuer, exact amount, recipient, memo/type, originating account, transaction identity and provider settlement; retain ambiguous outcomes. |
| Refund | Baseline reconciliation may close a pending proposal (or different amount) on memo/destination match; recording actual outgoing payment is not proof of exact prior authorization. | Distinguish actual ledger movement from authorized proposal fulfillment; exact hash/revision/approval matching and recovery, concurrency tests. |
| Store/proofs | JSON files use process-local serialization; no transactional multi-process state, DB backup, durable operation idempotency or atomic proof/update record. | Database transactions, migrations/backups, unique claims and durable settlement/outbox reconciliation. |
| Financial arithmetic | Integer stroop matching exists, but catalogue price/conversion helpers use JS Number and fixed demo FX. | Exact GHS minor units and asset decimals everywhere; validate quotes and expiration; eliminate demo rates from any real workflow. |
| Provider | Authenticated responses, callback replay, malicious URLs, provider timeouts and unknown outcomes. | Strict provider endpoint allowlist and no redirects to untrusted hosts; validate response schemas, callback signatures if enabled, monotonic/idempotent updates; never retry an unknown transaction blindly. |
| Agent/model | Model/customer messages and external responses are untrusted; application output policy alone is not authorization. | Narrow typed tools, no financial signing/submit authority for model; deterministic exact merchant approval and injection regression tests. |
| Secrets/PII | Demo keys in environment; provider tokens locally persisted; no production data-governance controls. | Encrypted scoped credentials, no model/log/client leakage, provider-hosted KYC, retention and access policies. |
| Dependencies/security scans | Two high npm audit entries; demo not inspected with ZAP. | SDK/parser remediation, secret and SAST review, isolated local DAST after auth and user entry point are available; no intrusive third-party scans. |

Use OWASP ASVS and API Security Top 10 as production verification references. These are findings and release blockers, not completed remediation.

## Phase 2: independently observed SeevCash blocker

Read-only HTTPS GET requests on 2026-12-22 (no authentication, KYC, quotes, or financial effects):

| Endpoint | Result |
| --- | --- |
| https://anchor.seevcash.com/.well-known/stellar.toml | HTTP 200; NETWORK_PASSPHRASE = `Public Global Stellar Network ; September 2015`; USDC listed as `live`, issuer `GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`. |
| https://anchor.seevcash.com/sep38/info | HTTP 200; stellar:USDC uses that same Public network issuer; also native XLM, GHS and USD. |

[SeevCash SEP-24 docs](https://docs.seevcash.com/docs/anchor/sep24) label the same host Testnet; current discovery contradicts them. **Do not authenticate, register customers, request withdrawal or quote, sign or send transactions to that host.** No publicly documented separate verified Testnet host found. Thus minimal SeevCash end-to-end withdrawal is blocked by unavailable verified Testnet endpoint/credentials, not by a demonstrated failure of SEP-6 or SEP-24 in this run. No real funds or identity used, no transaction hash exists.

[Regional Starter Pack assessment](https://www.regionalstarterpack.com/anchors/seevcash?region=ghana) reports historical Testnet SEP-6 and a hosted SEP-24 form 500; these are historical reports, not our test. Current [withdrawal](https://docs.seevcash.com/docs/anchor/withdraw), [quote](https://docs.seevcash.com/docs/anchor/quotes), [transactions](https://docs.seevcash.com/docs/anchor/transactions) and SEP-24 docs describe a merchant/customer setup, short-lived session, SEP-10 token, SEP-12 customer verification, mobile funding method and provider-owned settlement. Confirm exact sandbox contract and fixture access with existing correspondence; do not duplicate outreach. SEP-24 production docs require merchant_id, session_id, session_token, api_key and user_id; Testnet exceptions are not guarantees.

### Minimal next authorized experiment

When a provider-confirmed isolated endpoint and synthetic customer fixture are available:

1. Check SEP-1 explicitly for Testnet passphrase, issuer and pinned HTTPS endpoints. No access to Public network. Obtain Testnet credentials within approved terms; no live IDs.
2. Generate throwaway Testnet wallet; confirm authority, authenticate SEP-10 challenge and verify exact network and signer. Use provider-hosted synthetic KYC or approved pre-verified fixture.
3. Discover SEP-6/24 withdrawal support and fee/amount limits; get non-expired SEP-38 firm quote, in USDC/out GHS, fee and correlation identifiers. Prefer SEP-24 only if actual hosted flow works; otherwise SEP-6 with `funding_method=mobile` and verified MoMo destination associated with synthetic account. Never invoke provider-only confirm-withdrawal endpoint.
4. Record intent and present exact transfer and payout quote for merchant approval. Generate unsigned XDR; sign only with authorized disposable test wallet, verify exact transaction and issuer, submit once to Testnet.
5. Separately verify Horizon transaction and authenticated provider settlement status/reference; pending, ambiguous, expired, or failed must not read as paid. Record sanitized evidence and test delayed/duplicate/failed outcomes.

**Phase decision:** prepare defensive local changes and retain mock/reference anchor. Defer broad infrastructure redesign and any real merchant operation until SeevCash feasibility is established. No provider signup, new contacts or external writes.
