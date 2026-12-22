# Release security verification

22 December 2026, internal isolated Testnet engineering. Not a production or third-party penetration assessment. SeevCash disabled.

## Dependency remediation

Fresh npm audit on `d4bbb1e` reported two high findings, both from the same transitive route `@stellar/stellar-sdk@16.4.1 → axios@1.20.0`. [GHSA-6746-99mh-37fc](https://github.com/axios/axios/security/advisories/GHSA-6746-99mh-37fc) concerns process termination on inherited signal cleanup methods (patched 1.21.0). The current npm audit feed lagged the vendor advisory list. In particular, the following newly published or revised December 20–21 advisories identify 1.22.0 as the patched 1.x version:

- [GHSA-vwp8-gcp6-rrjw](https://github.com/axios/axios/security/advisories/GHSA-vwp8-gcp6-rrjw), inherited proxy variables (high).
- [GHSA-m3mp-849r-88jp](https://github.com/axios/axios/security/advisories/GHSA-m3mp-849r-88jp), inherited redirect options (moderate).
- [GHSA-4vhc-5rcx-96xx](https://github.com/axios/axios/security/advisories/GHSA-4vhc-5rcx-96xx), socket-path restriction bypass (moderate).
- [GHSA-2wqf-6cw6-52qw](https://github.com/axios/axios/security/advisories/GHSA-2wqf-6cw6-52qw), inherited interceptor controls (moderate).
- [GHSA-7fv8-vcrp-2rqm](https://github.com/axios/axios/security/advisories/GHSA-7fv8-vcrp-2rqm), browser relative-URL restriction bypass (low).

Registry metadata confirms both SDK 16.4.1 and 17.5.0 pin Axios 1.20.0. Only the SDK's Axios dependency is overridden to exact 1.22.0; no SDK major upgrade. This is a compatibility-tested temporary mitigation and should be removed when an upstream SDK release pins a patched Axios version. `npm ci`, `npm ls axios @stellar/stellar-sdk`, `npm audit` and typecheck verify the resolved graph and current feed. The compatibility suite includes synthetic loopback Horizon AccountResponse → signed sponsored transaction, not a live transfer. An external Testnet runner must separately verify the integrated dependency graph. No live provider interaction or private ledger data is part of the security scan.

After override: clean `npm ci`; resolved SDK 16.4.1 → Axios 1.22.0; npm audit returned zero vulnerabilities; typecheck, public JavaScript syntax check, `git diff --check`, and 128/128 baseline regression tests succeeded (28.2 seconds test run). Full integrated checkpoint verification must rerun these checks.

## Managed demo versus merchant-controlled release boundary

Managed mode remains a disposable, unfunded Testnet demonstration compatibility mode: merchant key material can be decrypted by the service and the raw mock SEP-10 / SEP-24 initiation routes are retained for historical use. An authorized managed-mode preparer can create mock transactions outside the application financial operation reservation; mock token challenge replay is deduplicated, but raw same-tenant bearer use is not an independent merchant approval guarantee. Fee-bump sponsorship is Testnet-only, owner-gated and constrained to payments to the merchant in permitted assets; this is not a cumulative fee budget or a complete guarantee of successful inner signatures. Do not use managed mode as the supervised merchant pilot default or with real funds. Merchant-controlled mode rejects direct raw mock protocol HTTP calls (except the preparer-bound interactive form), server merchant signing and demo sponsorship. Its bound challenge and exact transaction review are separately tested through authenticated HTTP.
