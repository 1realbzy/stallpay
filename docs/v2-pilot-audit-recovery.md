# Local pilot: financial audit integrity and disaster recovery

This hardening is Testnet-only and local. No live customer funds, Mainnet, public deployment or SeevCash integration is authorized.

## Configuration and migration

Node 24+ is required. Generate an independent random 32-byte base64 **STALLPAY_AUDIT_KEY**, for example `openssl rand -base64 32`, then store it in the protected local secret configuration (not source, logs or the database). It must differ from all wallet encryption/master keys. No fallback key is generated or embedded. Startup, DB mutation, verification and recovery fail closed for missing, invalid or mismatching audit key. Back up this key separately from the encryption keyring under independent access controls; do not include either in a database bundle. Losing the audit key prevents verification/operation. There is no implemented audit-key rotation or recovery escrow; encryption-key rotation does not rotate audit key.

Fresh databases initialize schema version 2 and a random chain identity. Existing schema-v1 databases do not silently initialize audit integrity; stop all writers, preserve and verify an untouched standalone v1 backup using the previous trusted release, review its merchant ownership/ledger history, configure the independent audit key, then explicitly run:

```bash
STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- migrate-audit --confirm-stopped-and-legacy-reviewed
STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- audit-verify
```

Migration preserves previously stored data and labels the initial signed snapshot as **legacy bootstrap**. It establishes no cryptographic authenticity for events preceding bootstrap; it is not proof of prior authorization or external settlement. Never bypass the review or migrate a suspicious/untested database. Existing database/legacy JSON migration ownership controls continue to apply. Staff/MFA schema migration explicitly records new identity digest and revokes old sessions.

## Integrity and threat model

- A global per-database HMAC-SHA256 journal signs sequence, chain identity, event kind, occurrence time, payload and preceding MAC. Audit/financial state updates are committed with their journal entry in the same SQLite transaction. Each tenant/domain revision, metadata and all row payloads are digested; current DB rows are compared against latest authenticated digests. Financial store events also carry limited operation IDs, state transitions, approval/principal IDs and public Testnet ledger hash (no free text, XDR, payee, customer or credential contents).
- Merchant audit rows are mirrored by signed digest. Stable merchant/principal authorization state (including role, permissions, disabled status, password/MFA/recovery digests, encrypted wallet/MFA material, session token hashes, principal/merchant links, creation, MFA and revocation) is covered. Passive session `last_seen` and volatile rate-limit counters are intentionally excluded; direct alteration of those counters remains outside the audit integrity claim. Absolute session expiry and fresh MFA approval controls are independent safeguards. Recovery fence itself is signed and checked.
- Append-only SQLite triggers deter accidental mutation. Verification cryptographically detects edited/inserted/deleted domain records, changed credential/permission state, changed auth audit rows, altered chain entries and gaps even if a privileged SQLite writer removes those triggers. An attacker who controls the database but **not the independent audit key** cannot forge later valid HMAC entries or modify an authenticated entry. A valid old database plus matching old journal is indistinguishable from an intact historic snapshot without an independently trusted newer checkpoint.
- This is not an HSM-backed ledger or non-repudiation system: service/runtime or OS compromise with audit key access permits forging a new signed chain. Journal contains hashes, not recoverable historic financial payloads. Database corruption protection and append-only triggers are not substitutes for OS access controls, backups or externally witnessed retention. DDL changes not modifying authenticated rows and volatile counters are not fully attested. Verification scans chain and financial snapshots and is appropriate for a bounded single-host local pilot, not a multi-host high-throughput production service. Monitor storage/latency and retain backups; no automatic audit retention deletion or chain pruning is implemented.

### Detecting rollback and truncation

The signed checkpoint contains only format, random chain identity, sequence, tail MAC, timestamp and HMAC signature. Export to independently protected storage, e.g., a write-controlled vault/account outside the application host or DB administrator's access. Keep latest trusted version and access/retention records. A checkpoint kept beside the mutable database cannot independently detect replacement of both files. The project creates/validates a local checkpoint file only; no external vendor, offsite upload or remote witness is configured.

```bash
STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- audit-checkpoint --out /operator-protected/stallpay-checkpoint.json
STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- audit-verify --checkpoint /operator-protected/stallpay-checkpoint.json
```

Export immediately after trusted first bootstrap, before/after material financial changes, rotation or migration, and at least as often as the acceptable unobserved suffix interval. Verify latest independently trusted checkpoint before resuming after restart/recovery and on a regular operator schedule. The verifier requires matching chain identity and authenticated checkpoint sequence/MAC as an exact prefix. An older valid snapshot or truncation at/before that checkpoint fails. Later uncheckpointed suffix loss remains undetectable. Running `audit-verify` without checkpoint verifies local chain only and says so. HMAC checkpoint consistency is not proof of external ledger payment or mobile money settlement.

## Backup and recovery procedure

1. Protect the audit key and versioned wallet-encryption keyring independently. Set owner-only backup/checkpoint directories. Take consistent SQLite online backup using the SQLite backup API. Target must be new; backup is verified, normalized to standalone journal mode, fsynced and published exclusively. Retain independent copies and check operator-selected retention. No live data migration/backup was performed in these tests.

```bash
STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- backup --out /operator-protected/backup.sqlite --checkpoint-out /operator-protected/backup-checkpoint.json
npm run db -- verify --file /operator-protected/backup.sqlite --checkpoint /operator-protected/backup-checkpoint.json
```

2. **Stop/fence application and CLI writers.** Compare candidate backup to latest independently retained checkpoint. If backup is older than latest checkpoint, normal verification/restoration against latest checkpoint fails. An explicitly selected older verified backup can be restored against its own independent checkpoint, but this is known data rollback: preserve both snapshots/checkpoints, obtain operator approval, reconcile every potential post-snapshot ledger/provider action/submission and never assume missing operations never occurred. Never overwrite live DB. Restore to an entirely new location; source WAL/SHM sidecars are refused.

```bash
npm run db -- restore --from /operator-protected/backup.sqlite --out /private/recovery/stallpay.sqlite --checkpoint /operator-protected/backup-checkpoint.json
```

Restore revokes every captured session, appends signed identity/recovery entries and sets a persistent financial write fence before exclusive publication. Application and spending paths remain blocked until explicit clearance. A tampered gate is detected by audit verification. Restore/backup do not submit, resend, refund or mark actual settlement.

3. Generate **read-only signed local reconciliation report** from a restored DB, optionally supplying independently trusted checkpoint. This verifies the audit/identity journal and local stored financial relationships; it checks tenant operation IDs, state, auth/revision/hash bindings, invoice exact accounting/asset totals, incoming/refund associations, completed withdrawal/refund proof consistency, matching MOCK transaction evidence, orphan and ambiguous nonterminal records. No provider calls, ledger requests, mutation, raw credential/body, personal recipient details, payout number or XDR output. Report contains operation IDs, categories and issue IDs for operator investigation.

```bash
STALLPAY_DATA_DIR=/private/recovery npm run db -- reconcile-report --out /operator-protected/recovery-report.json --checkpoint /operator-protected/backup-checkpoint.json
```

Findings result in exit code 2 and a signed report (not success). A clean report does **not** establish fresh ledger or provider verification. The count of locally consistent completed simulated withdrawals is expressly **not actual mobile money settlement**. It only means durable approval/hash, cash-out row, proof and simulator state agree.

4. Independently reconcile official Testnet ledger/provider history from backup instant to present (including potentially lost attempts, externally signed XDR and legacy/provider claims), and verify encryption-keyring version matching restored data. Keep evidence references under operator control. A blocking local consistency finding prevents clearance; keep fenced and recover a valid snapshot or use a separately reviewed correction/migration plan. No automatic repair. Each manual-review finding must have a documented resolution with external evidence; never act on assumptions. For pending or expired authorizations inspect actual ledger result and provider state instead of resubmitting. Example `dispositions.json` (substitute exact issue IDs from report; one entry per manual finding):
```json
[
  {
    "issueId": "<report issueId>",
    "resolution": "confirmed-no-effect",
    "evidenceReference": "Operator record REC-123; independent ledger/provider query confirmed no accepted operation."
  }
]
```
Allowed resolution values: `confirmed-ledger`, `confirmed-provider`, `confirmed-no-effect`, `manual-accounting-review`. Evidence references are operator attestations, not machine-verified results. Do not include secrets. Even if report has no manual findings, independently verify post-backup effects that the local snapshot cannot know.

5. Only after the operator verifies all required evidence, acknowledges any rollback, and reviews an unchanged signed report from the restored DB (valid for 24 hours), explicitly clear the gate. Reports with changed chain head, modified signature or findings, missing/duplicate issue dispositions, or local blocking findings are rejected. Signed report and dispositions digests/count are committed alongside clearance in the audit history.
```bash
STALLPAY_DATA_DIR=/private/recovery npm run db -- acknowledge-recovery --report /operator-protected/recovery-report.json --dispositions /operator-protected/dispositions.json --confirm-ledger-provider-reconciled
```
Omit `--dispositions` only if there are no manual-review findings. Keep report and evidence outside runtime database. Re-verify signed checkpoint, start from intended recovery data directory and matching keyring; merchants authenticate again. Clearance does not authorize repeating financial effects. If reconciliation cannot be established, do not clear gate/deploy. No recovery SLA, real-funds payout or externally managed backup service has been established.

## Verification evidence

Synthetic targeted tests verify journal edit/gap detection, row and identity alteration/deletion, unauthorized session injection, wrong/missing audit key, checkpoint signature and valid stale backup detection, read-only report with exact simulated completion and local mismatch detection, exclusive backup/restoration, session revocation, recovery fence tamper detection, signed report requirement, explicit per-finding dispositions, and explicit v1 migration with legacy marking. Existing DB concurrency, migration/rollback, exact financial approvals, staff/MFA transaction-time authorization fixture and mock lifecycle/persistence tests are retained. Fully integrated regression and dependency/security scan results are recorded in the final checkpoint evidence.
