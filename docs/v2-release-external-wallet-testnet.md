# Release verification: external merchant wallet on Stellar Testnet

The release test uses actual official Stellar Testnet ledger execution and a simulated local MOCK MoMo payout. No Mainnet, real funds, SeevCash, live Ghana payment provider or public deployment. The previous V2 wallet-managed integration proof is historical and does not establish this external-wallet flow.

## Reproducible setup

1. Generate a fresh isolated fixture using `node --import tsx scripts/create-testnet-pilot-fixture.ts --port 19207`. Keep fixture files private and never use real or existing keys.
2. For this explicitly authorized Testnet test only, fund the disposable accounts and canonical USDC trustlines using `node --import tsx scripts/create-testnet-pilot-fixture.ts --dir "$FIXTURE" --fund-testnet`. Obtain disposable canonical Testnet USDC via the official Circle faucet, or a separately bounded official Testnet-only direct path payment from Friendbot XLM; no automatic faucet retry. Confirm the canonical issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, official network passphrase and balances before signing.
3. Create a private provisioning environment containing the fixture **merchant public key** and disposable buyer/anchor secrets only. Do not load the fixture wallet secret into the operator provisioning or server process. Use the external-wallet provisioning mode `provisionMerchant({email,password,merchantPublicKey,externalDemoKeys:{buyerSecret,anchorSecret}})` from the protected operator terminal. The external merchant seed remains with the local signing wallet.
4. Provision distinct clerk and approver identities for the same fixture merchant, enroll each principal's TOTP factor separately. Save protected one-time enrollment outputs only in local owner-readable files. Do not share passwords, OTPs, recovery codes or wallet seeds in evidence.
5. Start the isolated loopback app with its protected `server.env` only. Verify the returned health network is Testnet. The versioned keyring and independent audit key must be available and the database recovery gate clear.

## Explicit external wallet runner

Read-only status checks and exact failure gates happen before the transfer. `scripts/verify-external-wallet-testnet-cashout.ts` requires explicit `--approve-test-transaction` and separate maker (clerk) and approver credentials, plus a disposable signing wallet operated outside the app server.

Supply fixture `STALLPAY_TESTNET_HTTP_BASE`, `MERCHANT_SECRET`, `ANCHOR_SECRET`, `STALLPAY_MAKER_EMAIL`, `STALLPAY_MAKER_PASSWORD`, `STALLPAY_MAKER_OTP`, `STALLPAY_APPROVER_EMAIL`, `STALLPAY_APPROVER_PASSWORD`, and either fresh `STALLPAY_APPROVER_OTP` or a private one-time enrollment output file `STALLPAY_APPROVER_MFA_FILE` for the disposable test authenticator only. Use private environment files rather than command arguments. The runner derives a fresh TOTP from the disposable enrolled secret at approver login when a file is provided, and never logs the factor or code.

```bash
node --import tsx scripts/verify-external-wallet-testnet-cashout.ts --approve-test-transaction
```

The runner verifies authenticated clerk role, signs only a valid mock SEP-10 challenge matching the local merchant wallet, rejects replay of the consumed challenge, prepares a 2-USDC withdrawal, verifies unsigned XDR is withheld, checks clerk approval denial, then logs out and uses separate approver MFA. It compares exact revision and approved unsigned envelope and verifies approval replay denial before the local wallet signs the exact payment. It submits once; if uncertain, preserve the expected hash and reconcile on official Horizon rather than sending again. No raw XDR, signing secret or bearer credentials are printed.

Acceptance requires a successful exact approved payment observed on official Testnet Horizon, canonical issuer, exact amount and memo, from the expected merchant to its mock anchor, plus separate simulated settlement evidence and matching durable principal/audit/reconciliation state. A mock payout reference alone cannot establish ledger completion. The merchant wallet remains separate from server and provisioning, and the database external-wallet marker must not contain encrypted merchant seed material. The runner is deliberately not included in ordinary automated tests.
