# StallPay merchant database operations

**Local-only/Testnet infrastructure. No deployment or production-readiness claim.** Requires Node 24 or newer with its built-in SQLite module. No new dependency is needed. The controlled pilot requires an independent `STALLPAY_AUDIT_KEY`; see the [audit and recovery runbook](v2-pilot-audit-recovery.md) for schema-v1 bootstrap, signed checkpoints and the current recovery gate.

## Database boundaries

- Default data directory is `./data`; set `STALLPAY_DATA_DIR` to a private dedicated location. Runtime data is now `stallpay.sqlite` plus SQLite WAL/SHM sidecars while open. Legacy JSON files are not read as live data. Explicit custom paths in low-level proof/MOCK fixture helpers exist for tests only.
- Schema version 2 (version 1 requires explicit audit bootstrap): `merchant_domains` holds per-merchant/per-domain revision and metadata; `merchant_records` holds ordered individual invoice/payment/proposal/decision/withdrawal/financial-operation/payout/proof/MOCK transaction/token records with tenant-domain composite primary keys and foreign keys. Flexible record payloads are JSON encoded within transactional SQLite rows to preserve existing shapes. All domain operations bind merchant ID from the server's authenticated context (CLI fallback is the reserved `local-demo` tenant). One merchant's identical IDs or idempotency key can never select another's records.
- SQL unique partial indexes enforce per-merchant financial request keys, ledger operation IDs, ledger hashes and payout references, and provider transaction IDs. Authorization becomes immutable after consumption. A new authenticated approval is validated against the live enabled merchant, enabled staff principal, exact permission, fresh MFA and non-revoked/unexpired session *inside the same write transaction*, so revocation between HTTP authorization and commit fails closed. Legacy CLI approvals require the reserved unregistered CLI identity.
- Writes use `BEGIN IMMEDIATE`, foreign keys, WAL and synchronous FULL. The app serializes per-merchant/per-domain mutation locally. As some existing operations await Horizon read-only I/O, each update reads a consistent revision, then compares that revision in the short write transaction. Independent-process contention cannot overwrite another request; stale updates fail closed with a conflict, rather than automatically retrying callbacks that might cause side effects. No financial network action is retried automatically.
- Per-merchant snapshots preserve legacy functionality without pretending to be a high-throughput multi-host relational ledger. Cross-domain projections (e.g. proof rows) still update separately from the durable operation record; reconcile derived evidence against the operation and actual ledger after an interruption. SQLite is a single-host database; a multi-instance production deployment requires a reviewed database architecture, workload limits, recovery validation, encryption/storage controls and independently tested operations.
- The database can contain sensitive merchant data, password hashes, encrypted keys, session metadata and financial records. Its file mode is 0600 on POSIX. Keep the directory private, use owner-only encrypted storage/backup destinations as appropriate, and never commit the DB, WAL, SHM, backups, environment files, master key or data snapshots. The legacy JSON files are also sensitive.

## Explicit migration of legacy JSON

The migration command is **not** invoked automatically. No real legacy data was migrated during implementation verification.

1. Stop all old server and CLI writers. Keep a protected, untouched copy of all available legacy files: `store.json`, `proofs.json`, `mock-anchor.json`. If a legacy lock directory exists, resolve its ownership and uncertain operations before proceeding. Confirm this is Testnet data only. Separately preserve the encrypted key or original disposable Testnet key material, under the owner's authority.
2. Choose destination merchant identity. For the reserved local CLI tenant use `local-demo` only after operator verifies ownership. To import into an authenticated merchant, provision that exact merchant first with the same legacy Stellar account. The migration refuses arbitrary unknown/disabled accounts and checks invoice SEP-7/muxed destinations, payment and payout accounts, withdrawal and authorization sources, proof participants and MOCK account ownership against the registered merchant public key. Mixed or unsupported legacy data fails closed for manual review.
3. In a clean target data directory, run:
   ~~~bash
   STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- migrate-legacy \
     --source /private/stopped-legacy-data --merchant local-demo \
     --confirm-stopped-and-ownership-verified
   ~~~
   Substitute the verified authenticated merchant UUID for `local-demo` if applicable. Import validates and inserts all domains atomically; existing destination data, duplicate record IDs/idempotency keys, malformed JSON or failed ownership checks abort the entire transaction. Source files remain unchanged. The command prints only SHA-256 checksums, sizes and record counts, not contents. It does not auto-upgrade historical settlement/approval evidence; reconcile any old unbound authorization or provider token before action.
4. Compare source counts/hashes and inspect merchant-specific records with the application/authorized CLI. Run `STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- verify`. Keep old data read-only; no destructive deletion or automatic rollback is done. If migration fails, fix the source copies or ownership mapping and retry a fresh target, never silently overwrite.

## Backup and restore

Use the database command for an online, transactionally consistent standalone SQLite backup. Do not copy the live SQLite main file without its WAL; the SQLite backup API handles active committed WAL pages. Back up the matching encryption key version and independent audit key under separate protected access controls; never include them in the DB file, logs or review bundle. Backup contents remain confidential even if wallet keys are encrypted.

~~~bash
STALLPAY_DATA_DIR=/private/stallpay-data npm run db -- backup --out /private/backups/stallpay-2026-12-22.sqlite
npm run db -- verify --file /private/backups/stallpay-2026-12-22.sqlite
npm run db -- restore --from /private/backups/stallpay-2026-12-22.sqlite --out /private/recovery/stallpay.sqlite
~~~

- Backup refuses an existing destination. It validates SQLite integrity, foreign keys, required schema and normalizes the copy to a standalone database (no WAL/SHM required). Restoration refuses existing destination or source/destination WAL sidecars and validates contents before exclusive publication. It does not modify the backup or live database.
- Restoration revokes all restored sessions, including those active when the backup was captured, so older sessions cannot be resurrected after logout. The restored DB carries a persistent reconciliation-required recovery gate and refuses financial mutations until cleared. Keep the application stopped; independently inspect the restored records against Testnet ledger and provider/mocked settlement history after the backup instant, including any reserved/starting/unknown operation, receipts, expired authorizations, and any submitted hash. A restored DB is not evidence that a financial action was never accepted or that an earlier operation may be repeated.
- After an authorized operator confirms recovery reconciliation (never on mere backup success) switch the service to the fresh recovery data directory and explicitly acknowledge reconciliation:
  ~~~bash
  STALLPAY_DATA_DIR=/private/recovery npm run db -- verify
  STALLPAY_DATA_DIR=/private/recovery npm run db -- reconcile-report --out /operator-protected/recovery-report.json
  # Review the report, resolve every manual-review finding and independently
  # reconcile post-backup ledger/provider effects. See the new audit runbook.
  STALLPAY_DATA_DIR=/private/recovery npm run db -- acknowledge-recovery --report /operator-protected/recovery-report.json --dispositions /operator-protected/dispositions.json --confirm-ledger-provider-reconciled
  ~~~
  Omit `--dispositions` only if the report has no manual-review findings. Blocking findings prevent clearance. Use an independently protected signed checkpoint for backup/restore freshness as described in [the audit and recovery runbook](v2-pilot-audit-recovery.md). Restart only after this gate clears and the matching encryption/audit keys are available. Re-authenticate all merchants. Review manual corrections/unknowns rather than auto-retrying transactions. If rollback is needed, keep both databases and stop writers before switching; reconcile again against ledger/provider after the switch.
- Retention, off-host encrypted backups and regularly rehearsed disaster recovery are operator responsibilities. No production recovery-time/recovery-point objective is asserted. Linux SQLite durability checks do not establish equivalent behavior for power loss on every Windows filesystem.

## Verification (synthetic fixtures)

At the earlier merchant infrastructure checkpoint, existing 106 regression tests were rerun against transactional SQLite (cross-process persistence now inspects the database rather than JSON files). Added tests cover multi-tenant same-ID and same-idempotency-key isolation for all domains; transactional unique constraint rollback; stale revision rejection; migration preservation, ownership mismatch, unknown merchant, overwrite refusal and atomic rollback; session revocation/expiry and immutability at transaction commit; consistent backup and fresh restoration including auth-like records, all sessions revoked, and the persistent recovery write gate. No provider or ledger submission is required by these tests.

The pilot adds authenticated audit chain, signed checkpoint, stable staff identity tamper detection and signed recovery report tests. See [pilot audit and recovery](v2-pilot-audit-recovery.md) for current requirements.
