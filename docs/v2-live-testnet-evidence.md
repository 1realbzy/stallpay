# Stellar Testnet live withdrawal evidence (2026-12-22)

## Scope

Executed against the previously verified V2 financial-control baseline `8fba1dcd3c5631c1759aba390fb46b7a8baacffa` in an isolated local worktree and fresh private data directory. The network was independently verified from official [Horizon Testnet](https://horizon-testnet.stellar.org/) as `Test SDF Network ; September 2015`. Canonical Stellar Testnet USDC issuer was verified against [Circle's contract address registry](https://developers.circle.com/stablecoins/usdc-contract-addresses): `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. All wallets were newly-generated disposable keys. No Mainnet, real money, SeevCash, or real mobile-money settlement was accessed. This baseline result does not by itself prove the later authenticated/database integration.

## Funding and withdrawal

- Official Friendbot funded merchant and mock-anchor Testnet accounts; USDC trustlines confirmed. The official Circle faucet accepted a single 20-USDC Testnet request, but the canonical balance remained zero at the time of the check. No duplicate faucet request was made.
- A normal official Horizon Testnet strict-receive path payment, capped at 2 Friendbot test XLM, independently delivered exactly 4.0000000 canonical Testnet USDC to the disposable merchant. The actual cost was 1.8761056 test XLM, hash `2cc118bac9bacbf1f996814464ec20d81eb43ceb8a563f3f7b98ba24d4569a5d` ([Testnet explorer](https://stellar.expert/explorer/testnet/tx/2cc118bac9bacbf1f996814464ec20d81eb43ceb8a563f3f7b98ba24d4569a5d)), confirmed successful by Horizon. The balance was verified 0→4.
- The existing CLI mock withdrawal demo executed `node --import tsx scripts/demo-cashout.ts --approve-test-transaction --amount 2` in fresh isolated data. A reviewable plan was generated, expressly approved, signed once using the disposable wallet, submitted and independently reconciled.

| Evidence | Verified value |
| --- | --- |
| Ledger network | Stellar Testnet |
| Merchant/sender | `GBC2HMWU73NY4DLGJHSFNNDS2OKEZQY6UBOZKMPLJMZLVPRPDMJRRLCD` |
| Mock anchor/recipient | `GALVXCVM5LJQHTL5SYPJ3CIO6EN4I7NQJ2R63RADWMGMB4NLRUF4WA34` |
| Exact approved amount | 2.0000000 canonical Circle Testnet USDC |
| Approval timestamp | 2026-12-22T15:42:09.058Z |
| Approval expiry | 2026-12-22T16:42:09.000Z |
| Memo | `MOCKWD-A8DDC6C6F1` (text) |
| Approved envelope hash = confirmed hash | `12aeda656ae4255a6b66aaf6041876fdf2db2bfc10f7bab0a74be3f2017f5bd1` |
| [Independent Horizon transaction](https://horizon-testnet.stellar.org/transactions/12aeda656ae4255a6b66aaf6041876fdf2db2bfc10f7bab0a74be3f2017f5bd1) | Successful, ledger 6386095, 1 operation |
| [Independent Horizon operations](https://horizon-testnet.stellar.org/transactions/12aeda656ae4255a6b66aaf6041876fdf2db2bfc10f7bab0a74be3f2017f5bd1/operations) | Single successful payment; sender, destination, canonical issuer, exact amount and hash matched |
| Ledger closure | 2026-12-22T15:42:12Z |
| App status history | incomplete → pending_user_transfer_start → pending_anchor → completed |
| Financial operation state | starting → started → review → released → funded → completed |
| Memo/ledger check | true, no problems |
| Local mock payout reference | `MOCK-MOMO-C17C49CE` |
| App independently reconciled simulated settlement | 2026-12-22T15:42:20.456Z |

**Ledger payment is real Testnet execution; mobile-money payout is simulated.** The anchor's test double reported locally simulated payout at the demo rate (GHS 22.80). No real cedis or cash moved. This is evidence of a sandbox flow, not provider onboarding or production readiness. The Testnet ledger can reset, so these historical links may cease working; this report records verification at execution time.

## Authenticated integration runner

`scripts/verify-authenticated-testnet-cashout.ts` is an explicitly opt-in runner for a locally running authenticated V2 app and a merchant pre-provisioned with a fresh disposable Testnet wallet and mock anchor, each funded with Friendbot and USDC trustlines. The merchant must have at least 2 canonical Testnet USDC. The runner aborts when funding, network, account, approval, or operation differs, verifies the exact approved envelope independently through Horizon, submits exactly once, never automatically repeats an ambiguous submission, then checks the app's independently reconciled mock payout.

Supply disposable credentials and secrets through private environment only: `STALLPAY_TESTNET_HTTP_BASE` (loopback HTTP), `STALLPAY_PROVISION_EMAIL`, `STALLPAY_PROVISION_PASSWORD`, `MERCHANT_SECRET`, `ANCHOR_SECRET`. Run:

```sh
node --import tsx scripts/verify-authenticated-testnet-cashout.ts --approve-test-transaction
```

The runner is not part of the default deterministic regression suite. No keys, session credentials or runtime JSON/SQLite records are included in git.
