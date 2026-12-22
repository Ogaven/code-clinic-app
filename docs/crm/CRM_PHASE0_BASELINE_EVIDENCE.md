# CRM Phase 0 — read-only baseline collection

Companion to the doctor's requirements in issue #560 and appraisal PR #561.
The six-stage Treatment Coordination release (#558, commit 4182f051) is already
live; use its canonical workflow rather than building a parallel treatment view.

## Evidence definitions

- `scripts/deploy/crm-appraisal-readonly.cjs` uses a repeatable-read, read-only
  transaction with bounded query time. It emits aggregate counts only. The
  existing deployment dashboard aggregate remains the finance evidence source.
- Conversation counts are distinct conversations with an inbound USER message
  during the Kampala month-to-date; earlier enquiry records are a different unit
  and may overlap. Do not sum them.
- "Verified" in this diagnostic refers to the current acquisition category
  NEW_PATIENT, not independent proof of staff verification. Legacy stage
  statuses are not independently established conversion or payment outcomes.
- Open lead ownership, response timestamps, stage-history coverage and task due
  times are measured separately. Elapsed reply minutes are not a business-hour
  SLA. A DONE status is not evidence that the intended outcome occurred.
- Treatment counts describe active plans with scheduled follow-up, not distinct
  patients or all possible treatment opportunities. Patient-level legacy tags
  are separate; reconcile against the six-stage workflow before replacing KPIs.
- Source fields, campaign IDs, sequence counts and logged call events measure
  coverage, not marketing ROI, complete telephony coverage or causal attribution.
- A recall interval alone does not establish a due check-up; local missing
  payment records do not establish actual collections. Both remain unverified.
- Unknown/free-text categories are collapsed into UNKNOWN; no identifying
  information or message contents are output. No records or messages are changed.

## Verification

Run `node --test scripts/tests/crm-appraisal-readonly.test.cjs`. The CI suite
also runs `scripts/tests/crm-appraisal-postgres.cjs` against the isolated
localhost `codeclinic_ci_integration` database; never use production for fixtures.
The existing deploy workflow can collect the production aggregate over its
established SSH connection after the database verification step. Collection
failure is visible and does not block unrelated production releases.

## Acceptance status

This establishes a repeatable diagnostic, not completion of the doctor's CRM
redesign or approval to send campaigns. The staff workflow walkthrough,
manager/owner KPI definitions, accounting reconciliation, telephony coverage,
consent and attribution assessment, and role-based acceptance remain outstanding.
No historical enquiry will be reclassified or promoted solely to make a
dashboard nonzero. No new messaging automation is enabled by this change.
