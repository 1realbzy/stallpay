# Merchant authentication: isolated Testnet deployment only

The server still binds loopback only and requires a 32-byte random base64
`STALLPAY_MASTER_KEY` in a protected environment. There is no public sign-up,
public admin API, recovery email, real payment integration, or Mainnet. Create
merchant identities using an authorized local operator, distinct disposable
Testnet wallets, and operator-provided credentials of at least 12 characters.

## Provision and operate

Use Node (see database requirements) and the same protected data directory for
provisioning and application startup. Generate and store the master key securely
(e.g. `openssl rand -base64 32` locally; do not paste the result into chat).
Set `STALLPAY_PROVISION_EMAIL` and `STALLPAY_PROVISION_PASSWORD` in a protected
process environment, run `node --import tsx scripts/merchant-create.ts`, and
unset those credential variables afterward. Output contains identifiers and
public wallet keys only. Generated wallets are unfunded; no faucet or financial
operation runs during provisioning. For disposable existing Testnet wallets,
provide MERCHANT_SECRET, BUYER_SECRET and ANCHOR_SECRET via protected env and use
`--import-testnet-keys`. The three wallets and all enrolled wallets must be
distinct. To associate the pre-existing local demonstration data, explicitly
provision in a fresh authenticated data directory with `--legacy` using its original disposable Testnet keys and follow
the database migration runbook. Never enroll a real or Mainnet-funded key.

Start `npm start` with STALLPAY_MASTER_KEY and the same data directory. Sign in
using the operator-provisioned account on the local page. API login is
POST /api/auth/login with JSON email/password; its HttpOnly SameSite=Strict
session cookie is required for every private route. GET /api/auth/session
retrieves the session metadata and CSRF token, and all authenticated mutations
(including logout, mock form and approvals) require X-CSRF-Token. The protected
response header X-StallPay-Merchant identifies the actual session tenant; stale
tabs reload rather than render another merchant's result. The loopback HTTP
demo cannot use a Secure cookie by default; for future TLS-only operation
STALLPAY_SECURE_COOKIE=true requires a separately designed/reviewed HTTPS
deployment. Do not expose this app on an untrusted interface.

Passwords use scrypt (N=32768, r=8, p=1, random salt; generic authentication
failure responses). Session tokens are 256-bit random, stored as SHA-256
digests; session ID itself is a separate nonsecret UUID. Login rotates any
presented existing session, logout revokes it server-side, absolute lifetime is
8 hours and idle expiry 30 minutes (passive GET polling does not extend it).
Authenticated money release binds the exact merchant, authorization session,
transaction hash/revision, approved economics, expiry and single-use record.
Server-side polling uses a merchant context but cannot approve. Older
approvals without exact authenticated ownership must be manually reconciled.
Local CLI fixture flows can only authorize the unregistered legacy demo domain, not a different authenticated merchant. Enrolled local-demo records cannot be read or changed from an unscoped CLI. Existing nonempty unscoped SQLite ledgers are not silently attached to a login; keep the CLI database separate and follow the explicit ownership-verified legacy JSON migration route.

To revoke all sessions, disable, enable, or reset a password, use the same
protected environment and run
`node --import tsx scripts/merchant-admin.ts revoke-sessions` (or `disable`,
`enable`, `reset-password`). Reset needs the new protected
STALLPAY_PROVISION_PASSWORD. Disable/reset revoke active sessions; enabling
does not resurrect them.

## Secret and audit boundaries

Wallet seeds are stored as AES-256-GCM sealed values with unique random nonces
and tenant+field associated data; decrypt only in that merchant's application
context. Provider bearer tokens and interactive capability URLs in authenticated
cashout records are also sealed with merchant+operation+field AAD. Mock SEP-10
tokens have hashed lookup keys; old plaintext provider credentials are not
replayed under an authenticated merchant session. Legacy CLI fixtures remain
test-only. Back up the master key separately from encrypted database backups.
Lost key means encrypted credentials cannot be recovered; key rotation,
hardware-backed custody and external secret vault integrations are not yet
implemented. Store database and backup files as sensitive: customer/order data
and ledger metadata are not wholesale encrypted at rest.

SQLite-backed rate-limit counters are persistent and transactionally incremented:
30 login attempts/IP and 8/account per 15 minutes (including unknown accounts),
120 unauth requests/IP/minute, 240 authenticated reads and 60 writes per merchant
per minute, with a separate 20 financial writes per merchant/minute limit.
The app does not trust forwarded IP headers. These are conservative loopback
limits; distributed enforcement, proxies and denial-of-service capacity tests
must be reassessed before public use.

The append-only audit log records merchant/session IDs, action, outcome, time
and request ID, not passwords, seeds, bearer session tokens, customer bodies,
provider payloads or query strings. Session and provisioning events are logged,
and a mutation attempt must be logged before the handler starts. Sensitive financial detail reads are also audited, and excess denied requests are rate-limited to bound audit growth. Completion
logging is best effort after the response; the durable financial operation
record is the authorization/ledger source of truth. Audit triggers resist
ordinary SQL updates/deletes but do not make this tamper-evident against the
host/DB owner; off-host retention, restricted operator access and tamper-evident
export are production gates. The code and credentials remain Testnet-only.
