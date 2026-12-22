# Merchant and staff access: isolated Testnet pilot

The application binds loopback only. It requires a protected encryption keyring
(legacy local evaluation may use a random 32-byte base64
`STALLPAY_MASTER_KEY`), and a separate `STALLPAY_AUDIT_KEY`. Use the
versioned keyring and independent audit/checkpoint procedures described in the
custody and recovery documents for pilot operation. Never commit either kind
of key. There is no public signup, HTTP admin-write endpoint, production
payment provider, or Mainnet. All local wallets must be disposable Testnet
keys, even imported ones.

## Operator provisioning, enrollment and migration

Use the supported Node version, the same protected data directory, and the
same keyring and audit key throughout provisioning and application startup.
Set `STALLPAY_PROVISION_EMAIL` and `STALLPAY_PROVISION_PASSWORD` using
the protected operator environment. For supervised merchant testing, set
`STALLPAY_MERCHANT_PUBLIC_KEY` to the public address of a fresh disposable
merchant wallet held by the external signer; do not supply its secret. Run
`node --import tsx scripts/merchant-create.ts` to provision a tenant owner.
It outputs only identity and public wallet keys. This step never calls a faucet
or submits a transaction. The app stores `external:v1`, not a merchant seed.
A distinct legacy managed demo requires explicit `--managed-demo` to generate
unfunded disposable keys, or `--import-testnet-keys` with MERCHANT_SECRET,
BUYER_SECRET, ANCHOR_SECRET for disposable fixture import only. To associate verified *legacy JSON* use
`--legacy` and the migration runbook; do not silently attach an existing
unscoped SQLite ledger. Distinct wallets are mandatory across merchants.

For an owner from the previous authenticated release, the identity migration
copies their existing tenant ID, login email/password digest and owner role
into the principal table, preserving the wallet and ledger. All old
password-only sessions are revoked; the migrated owner cannot sign in until
MFA enrollment. The schema and identity changes are authenticated in an audit
transaction. Take and verify backups before upgrading. Do not roll backward
to password-only application code on the upgraded database.

For each owner or staff member, run
`node --import tsx scripts/merchant-admin.ts enroll-mfa` with their
STALLPAY_PROVISION_EMAIL in a protected operator environment. It returns a
one-time base32 TOTP seed and eight high-entropy recovery codes. Have that
person enroll the seed in their authenticator app and securely keep the
recovery codes separately. This is sensitive one-time output: do not save
terminal transcripts, paste in a conversation, share in evidence, or put
these secrets in logs. Never use a real or Mainnet-funded wallet. No SMS,
email or external delivery is implied.

Set STALLPAY_MERCHANT_ID to the tenant ID, STALLPAY_PROVISION_EMAIL and
STALLPAY_PROVISION_PASSWORD to the staff member's credentials, and
STALLPAY_STAFF_ROLE to manager, clerk, approver or viewer. Optional
STALLPAY_STAFF_PERMISSIONS is a comma-separated subset of the role ceiling.
Run `node --import tsx scripts/merchant-admin.ts create-staff`, then
enroll their MFA separately. Login emails are globally unique. The owner is
one principal per tenant, and staff share the tenant's wallet and data
permissions; they are not treated as separate merchants.

The operator may change a non-owner role or permission set with
`node --import tsx scripts/merchant-admin.ts configure-staff`, using the
same email/role/permission environment. The owner role is fixed. Each change
revokes that principal's active sessions, and authorization is reevaluated
at sign-in, HTTP middleware and the database transaction boundary. The
authenticated owner's GET /api/staff lists their own staff identities and
permissions; there is no HTTP authority-mutating endpoint. This pilot uses
a trusted local operator for provisioning/roles; a public invitation and
identity verification system is a future gate.

## Staff role ceilings

Individual grants may be restricted to a subset of these permissions; a
non-owner cannot receive a permission absent from their role. A role/permission
change is audited and revokes sessions.

| Role | Allowed permission ceiling |
| --- | --- |
| Owner | ledger.read, invoice.write, withdrawal.prepare, financial.approve, reconcile.run, agent.manage, testnet.sponsor, proof.export, staff.manage |
| Manager | ledger.read, invoice.write, withdrawal.prepare, reconcile.run, agent.manage, proof.export |
| Clerk | ledger.read, invoice.write, withdrawal.prepare, reconcile.run |
| Approver | ledger.read, financial.approve, reconcile.run, proof.export |
| Viewer | ledger.read |

All private routes default deny until explicitly mapped to a permission.
Preparing a withdrawal/mock form requires withdrawal.prepare. Approving a
refund, withdrawal or agent proposal requires financial.approve. Other
agent policy/run/reject actions require agent.manage. Reconciliation requires
reconcile.run. Testnet demo payments and fee sponsorship require testnet.sponsor.
Ledger/read roles see their own tenant, but the provider interactive capability
URL is only shown to withdrawal.prepare and, for external or multi-staff
merchants, only to the recorded original preparer. Released unsigned envelopes
are visible only to the original authorizing principal and still-active approval
session with fresh MFA. Cross-tenant IDs are never trusted
from client body/headers. Permission is enforced backend regardless of UI
visibility; the UI checks both tenant and principal headers and reloads when
a different staff session replaces the browser cookie.

For a merchant with multiple provisioned principals, even the owner cannot
both prepare and approve the same financial operation. Public-only merchants
require independent preparation and approval regardless of staff count. Maker
identity is immutable; role changes and a new session do not change it. A
system-generated background refund records system provenance with no human
session; an authenticated manual agent run records the initiating principal.
Prior unattributed pending operations fail closed when independent approval
is required; historical already-approved operations can still reconcile, but
never invent a preparer retrospectively. The approved XDR is released only to
the original active approval session. Real money needs separate operating and
regulatory approval; holding the wallet key outside this system still allows
its holder to sign other transactions outside StallPay. StallPay reconciles
only the exact approved operation.

## Login, session and transaction approval

Sign in with email/password plus a six-digit TOTP (RFC-compatible HMAC-SHA1,
30-second counters, one adjacent step of clock tolerance). A counter is
consumed exactly once atomically at login, including across concurrent
requests. Existing enrollment secrets are AES-GCM encrypted in the versioned
keyring, bound to merchant and principal IDs; recovery codes are random,
hashed and never valid as HTTP login factors. Generic login errors cover
unknown/unenrolled/disabled principals, wrong passwords, wrong/replayed
codes. Passwords use scrypt (N=32768,r=8,p=1 with random salt).

POST /api/auth/login accepts JSON email, password, otp; no private route
accepts any client-supplied role, principal, merchant or permission. The
HttpOnly SameSite=Strict session token is random 256-bit and stored as its
digest; all authenticated mutations require X-CSRF-Token. GET
/api/auth/session returns tenant/principal/role/permissions and session
metadata. Login rotates the presented cookie, logout revokes it, idle
timeout is 30 minutes and hard lifetime eight hours. Passive GET polling
does not extend idle expiry. The server's HTTP loopback cookie is not Secure
by default; never expose this listener. Any later TLS deployment must enable
Secure cookies and undergo separate ingress/host/proxy hardening.

A financial approval additionally requires recent MFA (strictly less than
ten minutes since TOTP login). Renew by signing in again with an unused
TOTP. The durable single-use exact transaction authorization records
merchantId, principalId, role, sessionId, mfaAt, approval/expiry timestamp
and immutable transaction revision. SQLite verifies the still-active
principal/session/current role permission and freshness within the same
transaction as release; revoked in-flight requests also cannot commit domain
writes. Historical owner-only approvals from earlier builds remain historical
ledger evidence, not new MFA-authorized approvals; previously released
envelopes lacking bound principal/MFA are not redisplayed under this policy.
Background pollers and agent automation have scoped context but no human
session and cannot approve.

## Recovery and lifecycle

The trusted operator must verify the individual's identity outside this app.
Use `node --import tsx scripts/merchant-admin.ts enroll-mfa` with
STALLPAY_RECOVERY_CODE in protected environment to re-enroll when a factor
is lost. An unused code is required; recovery atomically invalidates every
old code and factor, revokes active sessions and creates a fresh seed/code set.
Codes cannot be replayed. No recovery-code web login or password-only
bypass. If both factor and all codes are lost, stop and use the documented
human account recovery/ownership procedure; do not edit DB rows or disable
MFA to bypass identity verification.

Use `node --import tsx scripts/merchant-admin.ts revoke-sessions`,
`disable`, `enable` or `reset-password` with the principal email,
and protected new password for reset. Disabling a staff member revokes
their sessions, disabling the owner disables the entire merchant. Owner
revoke-sessions revokes all merchant sessions; staff revoke affects only
the principal. Password reset preserves MFA and revokes that principal's
sessions. Owner enable does not re-enable previously disabled staff or
resurrect old cookies.

## Audit, credentials and limits

Wallet keys and provider tokens/capability URLs are sealed with unique
random nonces, key version and field/tenant/operation AAD. No provider
credentials or arbitrary provider payloads appear in public records.
Recovery codes are hashes; private session bearer tokens and password
hashes/seeds never appear in HTTP audit payloads. HMAC-authenticated audit
history includes durable authorization identity state and financial domains,
including principal grants, login/session revocation, factor enrollment and
recovery. The independent trusted checkpoint detects loading an older chain
when compared with the retained checkpoint. Protect encryption and audit keys
separately from database copies; malicious control of the host, database AND
keys is outside this pilot's trust boundary. Local operator CLI is a trusted
administrative authority, not a staff-auth bypass. Stable role/identity
changes without authenticated audit records fail integrity verification.

Persistent rate limits bound unauthenticated access, login attempts by
IP/email, writes/reads by tenant and principal (60/240 per tenant per minute,
40/180 per principal per minute), and 20 financial writes per merchant per
minute. Financial MFA rejects/suspect requests also enter bounded audit
paths. Login attempt limits protect CPU-bound password verification. No
forwarded IP trust, external reverse-proxy rate limiting, public TLS,
distributed identity provider or automated password-recovery email has
been implemented. These must be reassessed for production. Testnet
capability URLs, signing keys and ledger evidence are not real funds.
