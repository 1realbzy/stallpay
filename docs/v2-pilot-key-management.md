# Testnet wallet custody and encryption-key operations

## Custody boundary and operating restrictions

This single-host pilot is **not a production custody or wallet service**.
The supervised Testnet release supports a public-only merchant wallet. The
server stores the verified public address and `external:v1` marker instead
of any merchant private-key ciphertext. The merchant signs the valid, bound
SEP-10 authentication challenge and the exact approved payment outside the
application server. The local mock anchor and test buyer have separate,
server-held disposable keys; they are not the merchant wallet. Server-side
fee sponsorship and buyer simulation are unavailable in public-only mode.

Legacy managed demos explicitly store encrypted disposable seeds for the
merchant, buyer and mock anchor. A server process with its encryption keys
can decrypt these; at-rest encryption is not protection from host compromise.
Do not use managed mode for supervised merchant testing. Never reuse a
real/funded Mainnet seed; keys are network-agnostic. Configuration and payment
construction remain hard-gated to official Testnet. SeevCash stays disabled.

Merchant-facing refund/withdrawal approval releases only the exact unsigned
envelope to the authorizing active session, not unrestricted signing authority.
A public-only or multi-staff merchant cannot self-approve a human-prepared
operation. SEP-10 authentication is not payment authorization; its signed
challenge is bound to the requesting session, principal and anchor and consumed
once. No key export, rotation or vault control is exposed via HTTP.

The external wallet remains independently controlled: a holder can sign
transactions without the app, but StallPay will not reconcile an unrelated
transaction as an approved payout. No hardware wallet, distributed signing,
production custody, live settlement or regulatory approval is claimed.

## Versioned encryption configuration

- AES-256-GCM, unique random 96-bit nonce, authenticated data binds merchant ID, field/role, format and key version.
- New envelopes use `v2.<version>.<nonce>.<tag>.<ciphertext>`; legacy three-part ciphertexts decrypt using the `legacy` version. Existing outer `sealed:v1:` identifies provider credential storage, not the inner encryption version.
- The database binds the active key version and a keyed verifier at initialization. Wrong key, version or foreign tenant/slot fail closed. Merchant wallet ciphertexts are authenticated and their corresponding public keys checked during startup. Rotation additionally verifies provider bearer and interactive URL fields, all stored MFA secrets and audit history.
- Legacy `STALLPAY_MASTER_KEY` remains supported for transition, with version `legacy`. Do not supply both legacy env and a versioned ring. An independent random `STALLPAY_AUDIT_KEY` remains unchanged during rotation and may not equal any encryption key version.
- Linux deployment is assumed for owner-only file permissions. Store the keyring outside the repository, SQLite data directory, logs, artifact bundles and ordinary backups. Use a dedicated service account and a protected file with permissions 0600 or 0400. The keyring must not be a symlink. The file is local secret material, not a managed vault.
- At most 32 explicitly named key versions in a file. Names are labels only, not secrets. The expected `STALLPAY_KEY_VERSION` is always set explicitly when using `STALLPAY_KEYRING_FILE`. Unavailable key material is an intentional stop, never a fallback to freshly generated keys.

## Offline rotation procedure

Use the operator CLI below only against an authorized, isolated Testnet database. Stop all HTTP services, CLI tasks and pollers before rotating. Do not restart until key inventory and audit checks pass. The database transaction fences overlapping updates to changed financial domains and revokes existing sessions, but stopping writers is still an operational prerequisite.

1. Confirm all pending/ambiguous ledger and provider operations have been reconciled or explicitly recorded. If the database is in restored/unacknowledged state, follow the recovery procedure first. Verify the audit chain and current key inventory. Keep a verified signed audit checkpoint separately.
2. Keep a protected copy of the current active encryption key(s) and independent audit key, under separate access controls. Prepare the next keyring file with the current environment and a new version name. The command uses a random new key and exclusively creates the file with owner-only permissions; it prints no key bytes.

   ```bash
   node --import tsx scripts/keyring.ts prepare --to pilot-2 --file /secure/path/stallpay-keyring.pilot-2.json
   ```

3. Configure the *same* current key version and the new prepared file; unset the legacy env if migrating from the original master key. Example for an initial legacy transition, using ordinary shell variables only for paths and version names:

   ```bash
   unset STALLPAY_MASTER_KEY
   export STALLPAY_KEYRING_FILE=/secure/path/stallpay-keyring.pilot-2.json
   export STALLPAY_KEY_VERSION=legacy
   node --import tsx scripts/keyring.ts verify
   ```

   The verification output contains only key version, aggregate counts and audit sequence. No ciphertext, seeds, provider tokens or MFA secrets are printed. Retain the pre-rotation keyring securely, separate from the database backup.

4. Execute the offline operation with a new unique backup destination outside the live database directory. The CLI verifies current inventory and audit, writes a standalone verified SQLite backup containing encrypted credential fields (other database records are not fully encrypted), then rotates the database. Reject any legacy **plaintext provider** credential for an enrolled merchant; it must be explicitly reconciled first. Do not override ownership, alter approvals, or merely relabel such a record to get rotation to pass.

   ```bash
   node --import tsx scripts/keyring.ts rotate --to pilot-2 --backup /secure/backup/pre-pilot-2.sqlite --confirm-offline
   ```

   Rotation authenticates and rewrites the encrypted wallet fields (two disposable mock/buyer keys for external mode; three for managed demo). It validates and preserves the public-only merchant address/marker without storing a merchant seed. It rotates sealed withdrawal token and interactive URL, all enrolled principal TOTP secret fields, and changes the active key version in one SQLite transaction. It increments affected financial-domain revisions, appends tamper-evident audit entries with the independent audit key and revokes all merchant sessions. It does not renew payment plans, modify ledger hashes or settlement state, or contact any provider. A failure rolls back all database changes; the pre-rotation backup remains available.

5. If successful, change the expected version to the target version and verify again before starting the service:

   ```bash
   export STALLPAY_KEY_VERSION=pilot-2
   node --import tsx scripts/keyring.ts verify
   ```

   The old runtime version now fails closed. Verify ordinary login and a read-only merchant view with authorized Testnet accounts; no automatically signed or submitted transaction is necessary. All merchants and staff must establish fresh authenticated sessions. Create a new independent audit checkpoint and retain the verified backup/key-version mapping.

## Recovery, rollback, retention

- If the operation fails before commit, leave the old runtime version configured and verify the original key inventory and audit chain before any restart. Do not assume a process error means a commit did not occur: inspect the active database version via verification with the prepared keyring under each expected version, without starting the service.
- If the database was committed but the target environment is unavailable, recover the target keyring from the separately secured copy. The old configuration cannot start the rotated database. If a target key is compromised or lost, do not blindly restore or retry withdrawals.
- A deliberate re-encryption back to an available prior uncompromised key is a **new audited offline rotation**, with a fresh backup and all sessions revoked. It preserves financial history; it does not roll the database back to older settlement data. Never restore a stale backup merely to reverse rotation.
- A database backup created before rotation needs its corresponding old key version; one created after rotation needs the new version. Follow the standalone database restore procedure to a fresh directory, validate external audit checkpoint/freshness, revoke restored sessions, then acknowledge ledger and provider reconciliation before resuming financial writes. Keep the independent audit key available for validation.
- Never delete a key version until all retained databases and backups encrypted under it have either expired under approved retention policy or been safely re-encrypted and recovery-tested. Loss of the sole applicable key is irreversible for the ciphertext; a password reset cannot recover a Stellar seed or TOTP secret.
- Suspected exposure of private wallet seeds requires separate wallet/credential incident response. Rotating the encryption key changes only encryption at rest and does not change Stellar public/private identity or revoke an already copied seed. Do not use any test wallet value or real funds while investigating.

## Verification evidence

The dedicated isolated synthetic test covers legacy ciphertext migration, wrong-key bootstrap refusal, owner-only keyring permissions, distinct audit/encryption keys, tenant/slot binding, provider and MFA re-encryption, rollback after a corrupted MFA ciphertext, restored-state gating, audit verification, financial revision continuity, session revocation, stale-version refusal, non-secret output and re-encryption back to a retained version. A separate rotation test verifies the external wallet marker/address persists while the two mock/buyer keys and identity credentials rotate. It does not call Horizon, SeevCash or a MoMo service, handle actual funds, prove HSM-grade security or establish production readiness.
