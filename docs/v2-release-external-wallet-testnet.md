# Release verification: external merchant wallet on Stellar Testnet

The release test uses actual official Stellar Testnet ledger execution and a simulated local MOCK MoMo payout. No Mainnet, real funds, SeevCash, live Ghana payment provider or public deployment. The previous V2 wallet-managed integration proof is historical and does not establish this external-wallet flow.

## Reproducible setup

1. Generate a fresh isolated fixture using `node --import tsx scripts/create-testnet-pilot-fixture.ts --port 19207`. Keep fixture files private and never use real or existing keys.
2. For this explicitly authorized Testnet test only, fund the disposable accounts and canonical USDC trustlines using `node --import tsx scripts/create-testnet-pilot-fixture.ts --dir "$FIXTURE" --fund-testnet`. Obtain disposable canonical Testnet USDC via the official Circle faucet, or a separately bounded official Testnet-only direct path payment from Friendbot XLM; no automatic faucet retry. Confirm the canonical issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, official network passphrase and balances before signing.
3. Create a private provisioning environment containing the fixture **merchant public key** and disposable buyer/anchor secrets only. Do not load the fixture wallet secret into the operator provisioning or server process. Use the external-wallet provisioning mode `provisionMerchant({email,password,merchantPublicKey,externalDemoKeys:{buyerSecret,anchorSecret}})` from the protected operator terminal. The external merchant seed remains with the local signing wallet.
   From a clean operator terminal, use a private `public-provision.env` (0600) containing `STALLPAY_MERCHANT_PUBLIC_KEY`, `BUYER_SECRET` and `ANCHOR_SECRET`, and **not** `MERCHANT_SECRET`. For the deliberately pre-funded simulator fixture, the following imports only those two mock keys and the merchant public address. Never source `wallet.env` into the server or provisioning environment.

   ```bash
   node --env-file="$FIXTURE/server.env" --env-file="$FIXTURE/operator.env" \
     --env-file="$FIXTURE/public-provision.env" --import tsx --input-type=module -e '
     import {provisionMerchant} from "./src/merchantAuth.ts";
     if (process.env.MERCHANT_SECRET) throw Error("Merchant seed forbidden in provisioning");
     const p=await provisionMerchant({email:process.env.STALLPAY_PROVISION_EMAIL,
       password:process.env.STALLPAY_PROVISION_PASSWORD,
       merchantPublicKey:process.env.STALLPAY_MERCHANT_PUBLIC_KEY,
       externalDemoKeys:{buyerSecret:process.env.BUYER_SECRET,anchorSecret:process.env.ANCHOR_SECRET}});
     console.log(JSON.stringify(p));'
   ```

   The displayed tenant ID/address are public disposable fixture metadata only. Set `STALLPAY_MERCHANT_ID` for staff provisioning to that returned ID. Generate separate synthetic email/password records in private operator files (`clerk@example.invalid`, `approver@example.invalid` are examples, not shared accounts), set `STALLPAY_STAFF_ROLE` independently (`clerk` / `approver`), then run `node --env-file="$FIXTURE/server.env" --env-file="$FIXTURE/STAFF_OPERATOR.env" --import tsx scripts/merchant-admin.ts create-staff` and `... enroll-mfa` for each using fresh private MFA output. See the [operator runbook](v2-merchant-auth.md). Clear inherited real keys, credentials and `.env` before all commands; only existing authorized Testnet proxy settings may be needed for the explicit network test.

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

## Executed release verification (PASS)

**2026-12-22**, tested exact runtime commit `b2953eed4678ab732bbf943986f802c537bac294`, clean Git archive outside canonical repository, independent `npm ci` confirmed Stellar SDK 16.4.1 with patched Axios 1.22.0; typecheck passed. Three newly generated disposable wallets were funded only with official Testnet Friendbot and canonical USDC trustlines. A bounded official Testnet direct path payment received 4.0000000 canonical Testnet USDC for 1.8875485 disposable XLM (maximum 2 XLM), confirmed via Horizon at 23:14:52Z, hash [585de694403e…af7b](https://horizon-testnet.stellar.org/transactions/585de694403eb81f6435f226110f5cf27e284a47c9cd4264e6acb4d35190af7b). No faucet credential, Mainnet or real funds were used.

The first run authenticated and logged out but failed an external network read because the sanitized process environment omitted the environment's sanctioned proxy configuration. Read-only SQLite confirmed **zero financial operations**, no challenge or start request, and no transaction submission. A fresh MFA login resumed only the pre-submission workflow with the existing approved proxy configuration. The single withdrawal submission below was never repeated.

| Evidence | Verified value |
| --- | --- |
| Merchant public key | `GCFHF2PVTOMKVFKS2JG2UVKBUEEW7YT2YHWWDB4ADROQZ6EXHGXFJK23` |
| Mock anchor public key | `GDP26JGKZBBX42QK7H3MQJCNXOUMC2T33V5PYFVUJ66O5FX3J24DTGQ2` |
| Authenticated merchant ID | `772a6707-8d65-4632-b7df-ee204359dbfa` |
| Preparing principal (clerk) | `c27c1b28-0f7d-4fa6-b4a1-2a5fc3329d88` |
| Separate approval principal | `12f702b3-44cb-4dac-9f22-c4bfa113238f` |
| Challenge binding consumed replay (new key) | HTTP 400 |
| Clerk attempts approval | HTTP 403 |
| Approval revision replay | HTTP 400 |
| Withdrawal ID | `4372fe8e-4b06-45e3-b423-784ae8db3e6f` |
| Mock transaction ID | `f519f094-e59c-497a-a0cf-7935e0748062` |
| Exact approved revision | `7ae9912556104a7379a084f496982b09c5b72e1311c20e23669baee98ada1bba` |
| Approval consumed | 2026-12-22T23:19:39.183Z |
| Expiry | 2026-12-23T00:19:38.000Z |
| Approved hash = ledger hash | `3153bf450fd26503b66da7c430b01e4f1fc493bf49ff23ecc943d47dd53c1fd7` |
| [Independent Horizon transaction](https://horizon-testnet.stellar.org/transactions/3153bf450fd26503b66da7c430b01e4f1fc493bf49ff23ecc943d47dd53c1fd7) | Successful, ledger 6391586, exactly one payment |
| [Independent Horizon operations](https://horizon-testnet.stellar.org/transactions/3153bf450fd26503b66da7c430b01e4f1fc493bf49ff23ecc943d47dd53c1fd7/operations) | Sender and destination match; 2.0000000 canonical Testnet USDC |
| Memo | `MOCKWD-CE88DD54B8` (text) |
| Ledger closure | 2026-12-22T23:19:47Z |
| Merchant balance before → after | 4.0000000 → 2.0000000 USDC |
| Mock anchor balance before → after | 0.0000000 → 2.0000000 USDC |
| App status | incomplete → pending_user_transfer_start → pending_anchor → completed |
| App ledger verified | true |
| Simulated payout reference | `MOCK-MOMO-08271B75` |
| Independently reconciled simulated settlement | 2026-12-22T23:20:02.975Z |

Independent read-only SQLite checks established `merchant_key='external:v1'` and matching merchant public key, with no merchant seed provided to the provisioning or server processes. The operation's preparation and approval principals were distinct and matched the clerk and approver; approval stored the authenticated principal/session and fresh MFA timestamp. Approval audit success and logout revocation persisted, authorization consumed once, exact stored approved hash equaled confirmed ledger hash, and financial operation count was exactly **one**. SQLite integrity, foreign keys, schema and authenticated audit all passed; chain length 58 events.

Only official Stellar Testnet ledger payment was real execution; the mobile money payout was local simulation. The server was stopped. The fixture and raw secret/database files were excluded from git and any bundle. This test does not establish an external Ghana payout, SeevCash onboarding, production custody certification or regulatory approval.
