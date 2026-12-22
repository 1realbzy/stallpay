# Controlled Ghana pilot: readiness and product validation

2026-12-22. **Synthetic Testnet prototype only.** This is a plan, not evidence of merchant adoption, authorization, licensing, or a completed pilot.

## Design and provider responsibilities

Keep StallPay as a merchant operations and reconciliation layer: turn WhatsApp orders into GHS invoices, match receipts, surface exceptions, and retain merchant control of financial actions. Use a licensed payment/virtual asset partner for supported transfer, quote, conversion and payout rails. Avoid custody; merchant-controlled wallets authorize exact transactions. Noncustody alone does not establish legal exemption.

Before any real-funds pilot, obtain Ghana counsel/regulator confirmation of the exact proposed funds flow, and written provider confirmation covering legal entities, licensing scope and permitted partnerships; merchant/customer verification, AML and sanctions duties; payout responsibility, fees/FX/limits, settlement/reconciliation, dispute handling, support and audit evidence; data processing and retention; incident/continuity obligations. Check actual entity and permitted activities against the regulator register; documentation alone is not proof of SeevCash authorization.

### Official sources

- [Bank of Ghana Virtual Assets framework](https://www.bog.gov.gh/virtual-assets/) identifies Virtual Asset Service Providers Act 1154. [BoG VASP FAQ Q14–15](https://www.bog.gov.gh/wp-content/uploads/2026/03/VASP-Act-FAQs.pdf#page=4) explains GHS is sole legal tender, virtual asset pricing/invoicing is not permitted, and partnership between regulated financial institutions/MoMo and VASPs is subject to applicable supervisory authorization. Keep all merchant prices and invoices in GHS.
- [Payment Systems and Services Act 2019 (Act 987)](https://www.bog.gov.gh/wp-content/uploads/2022/03/Payment-Systems-and-Services-Act-2019-Act-987_.pdf#page=10) requires applicable licenses for payment systems/services. [BoG Licensed PSP list](https://www.bog.gov.gh/supervision-regulation/registered-institutions/list-of-licensed-psps/) is a starting point to verify scope, not a replacement for regulatory advice.
- [Data Protection Commission guidelines for Act 843](https://dataprotection.org.gh/wp-content/uploads/2025/07/GUIDELINES-TO-DEMONSTRATE-DATA-PROTECTION-COMPLIANCE-1.pdf): determine applicable registration and controller/processor roles, lawful purpose, notices and minimal collection, protection and retention/deletion, including cross-border processing/subprocessors. Use synthetic data now; keep provider KYC off StallPay and out of model prompts/logs.
- [OWASP ASVS](https://owasp.org/www-project-application-security-verification-standard/) and [API Security Top 10](https://owasp.org/API-Security/) guide independent verification. [Stellar developer docs](https://developers.stellar.org/) establish the transaction/network protocols.

Internal Testnet experimentation is not the regulator's sandbox or approval. No live links, real identity, funds or Mainnet in this stage. No production deployment or new partner outreach.

## Pilot hypothesis and criteria

Direct GHS MoMo receipts plus spreadsheet/WhatsApp reconciliation are the baseline. The product must establish that order matching and exception handling save meaningful time, even after wallet onboarding, incremental fees/FX, failed payouts and settlement latency. If the economics do not work for domestic sales, do not add Stellar merely because the prototype uses it.

Proposed (not recruited): 3–5 consenting Ghana-based small businesses with recurring WhatsApp orders. Two weeks of paired synthetic scenarios per merchant, with equal cases using their current workflow and StallPay. Capture medians and distributions, not anecdotes. No real funds, customer numbers, or identities. Run same scripted order scenarios: correct, duplicate, short and over payments, wrong or absent reference, wrong asset, delayed/failed payout, ambiguous provider result, no-response/duplicate event and stale/unauthorized approval. Include merchant feedback on clarity and wallet friction.

| Measure | Proposed acceptance threshold |
| --- | --- |
| Routine match accuracy | >=95% with zero incorrectly marked paid invoices; all ambiguous references flagged |
| Reconciliation time | >=30% lower median versus direct MoMo/spreadsheet baseline |
| Approval and payout integrity | Zero duplicate, unapproved or falsely reported completed payouts |
| Evidence | 100% of reported completed test cash-outs link exact ledger and confirmed provider evidence |
| Merchant experience | Record onboarding time, resolution time, errors, perceived value, willingness to pay |
| Cost and performance | Track GHS fees, conversion spread, settlement p50/p95, failed and manually resolved cases; compare with direct MoMo |

Decision after test: proceed only if metrics and safety gates pass and written legal/commercial prerequisites are resolved. Otherwise fix blockers or reconsider payment rails. Customer pay-in via Paystack is a separate milestone, not a shortcut to the SeevCash cash-out acceptance condition.
