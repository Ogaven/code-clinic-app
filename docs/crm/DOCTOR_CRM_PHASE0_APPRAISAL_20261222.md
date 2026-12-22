# CRM growth system — Phase 0 developer appraisal (working record)

Date: 22 December 2026, Africa/Kampala. Source: Dr Steven Mugabe, CRM implementation and appraisal plan v1.0. Tracker: [#560](https://github.com/Ogaven/code-clinic-app/issues/560). Production baseline commit: `29ed153a2076a9e2fa1582a261247b4115ce9fae`. This is a source-code and partial read-only data audit, **not a signed operational appraisal**. No runtime changes in this PR.

## 1. Evidence and comparison
The doctor's 19 Dec screenshots are not an independently verified baseline. Retain them as observed snapshots and reproduce their original scopes. On 21 Dec 23:47 Kampala the [production release #937 database verification](https://github.com/Ogaven/code-clinic-app/actions/runs/50895328761) ran `scripts/deploy/dashboard-counts-readonly.cjs` in a read-only repeatable-read DB transaction. The output has no identities or messages.

| Doctor observation (unverified scope) | Verified December month-to-date aggregate on 21 Dec | Next reconciliation |
|---|---|---|
| 675 lead records; 510 new, 35 contacted, 22 qualified, 2 converted, 106 lost | 53 enquiry records created in month, all PENDING; 188 conversations with incoming activity, all PENDING; no historical recovery audit events | All-time stage/category counts, provenance, distinct opportunities, milestone dates; not equivalent denominators |
| 1,709 people, 2,760 work items, 533 leads needing attention, 305 overdue, 0 completed | Not measured by aggregate script | Separate people, items, duplicates, overdue, valid outcomes |
| 516 stale; 511 without history; 171.1 min median, 3459.2 min mean | N/T | Compare cohort, timestamps, unanswered and working hours |
| 355 unresolved / unassigned treatment cases, 44 overdue | N/T | Separate active, clinical decision, legacy review and assigned actions |
| No campaign-tagged leads / draft sequences / zero enrollment | N/T | Verify current configuration and evidence only; no activation |
| 675 channel-classified leads; 1,414 patient source records; 719 referrals without referrer | N/T | Compare channel vs discovery, known and unknown attribution |
| UGX 205.26m invoiced; UGX 0 collected; UGX 184.691m outstanding | 491 invoices UGX 35.715m; no local payment rows. Scope: non-draft/non-cancelled invoice created in month, payments by paidAt. Local invoice paid totals zero and no discrepancy with local payment sum. | Accounting scope, refunds and external payments reconciliation; unknown actual collections; no debt automation |
| 983,324 missed-call events; 4.9/5 155 reviews; no confirmed recall | N/T | Distinguish real calls, review platform scope, confirmed vs estimated recall |
| Completed treatment | 177 approved delivery rows, UGX 30.25m net approved ledger entries | Clinical value is not cash; verify any unresolved historical records separately |

## 2. Test evidence
22 Dec, developer automated local run against production main; 51 files / 501 tests passed. Command:
```sh
cd apps/api
./node_modules/.bin/vitest run src/__tests__/crm-automation src/crm-automation/conversation-classification.test.ts src/crm-automation/verified-conversation-intake.test.ts src/crm-automation/historical-reconciliation-classifier.test.ts src/crm-automation/verified-booking-guards.test.ts src/crm-automation/verified-booking-transaction.test.ts src/__tests__/confirmation-fail-closed.test.ts src/__tests__/confirmation-reply.test.ts src/__tests__/quickbooks-inbound-payment-reconciliation.test.ts src/__tests__/ai-booking-lead-attribution.test.ts
```
Synthetic fixtures and mocks, not actual provider/staff workflow evidence. Existing staging workflow needs environment isolation verification before use; do not push to staging merely to test this audit. No live sends. Test catalogue statuses below mean full acceptance criteria, not unit test outcome.

## 3. Feature appraisal matrix
Routes are web paths unless prefixed API; services in `apps/api/src/crm-automation/` unless noted. Current behavior established from source. Proposed owner roles, effort expressed in engineering days after dependencies; not committed delivery dates. Scores N/T until full representative staging normal/exception tests and staff evidence. For source contradictions, status Fail indicates a specific observed implementation conflict, not a measured clinic operational failure. Tracker #560 covers all findings; separate defects to be assigned in backlog refinement.

| Feature / screen | Backend and authority | Decision / gap | Tests / current result | Owner / phase / indicative effort |
|---|---|---|---|---|
| Lead pipeline /leads | routes/crm.ts, lead-stage, Lead, LeadStageHistory, verified-booking-transaction | REPAIR: old five statuses; four verified milestones plus separate state; never invent attendance | T01–04 N/T; source T04 gap | Dev + DOFI / 1 / 5–8d |
| Routing /crm/settings | lead-routing, RoutingRule/RoutingState/User | REPAIR: latest rule, null owner, no duty cover; concurrent fairness | T02 Fail (source gap) | Dev + manager / 1–2 / 3–5d |
| Channel intake /ai-suite/inbox, /leads/review | classifying and review routes, AiConversation, verified-conversation-intake, Lead | KEEP/TEST; PENDING population and evidence review; verify all enabled providers, identity | T01/T03/T10 N/T | Dev + DOFI / 1 / 3–5d |
| SMS and calls /crm/settings, /crm/reports | missed-call, source-readiness, CallEvent, reporting | KEEP controls; suppress incomplete call rates; verify channel state | T15 Fail (source gap) | Dev + manager / 1 / 1–2d |
| Needs Attention /crm/needs-attention | needs-attention, Lead/Task/Patient/Appointment | REARRANGE to Today; one purpose-specific work item and separate backlog | T05 N/T | Dev + manager / 2 / 3–5d |
| Lead follow-ups /crm/follow-ups | lead-followups, Task | REPAIR: generic complete writes DONE and time only; require evidence, actor, outcome, automatic resolution and cover | T05–07 Fail (source gap) | Dev + DOFI / 2 / 5–8d |
| Treatment follow-up /crm/treatment-followup | patient-engagement, Patient and TreatmentPlan, TreatmentFollowUpEvent | KEEP/REPAIR: plan-level decision, assignee, next action; preserve #559; legacy review | T08 N/T | Dev + coordinator / 2 / 4–6d |
| Waitlist /waitlist | waitlist, WaitlistEntry/WaitlistNotification/Appointment | KEEP: verify request, fit, expiry, concurrent booking | T09 N/T | Dev + DOFI / 2 / 2–4d |
| Routine check-ups /crm/recall | recall-eligibility, patient-engagement, Patient, Appointment | KEEP/REPAIR: confirmed vs estimated, booked exclusion, coverage | T09 N/T | Dev + coordinator / 2 / 2–4d |
| Payment follow-up /crm/collections | collections, Invoice/Payment, QuickBooks routes | REARRANGE Billing; verified balance/consent before contact | T13 Blocked on accounting truth | Dev + accountant / 1 / 5–10d with integration |
| Sources /crm/sources | source-readiness, reporting, Lead.source/provider/UTMs | MERGE: source vs channel, evidence and unknown attribution | T11 N/T | Dev + marketing / 1 / 3–5d |
| Referrals /crm/referrals | referrals, Patient source data | KEEP/IMPROVE: verified relationship and privacy-safe thanks | T11 N/T | Dev + DOFI / 3 / 2–4d |
| Broadcasts, templates, birthdays /campaigns | routes/campaigns.ts, Campaign/NurtureLog/consent | REARRANGE; audience approval, spend, frequency, delivery and opt-out gates | T10/T12 N/T | Dev + marketing / 3 / 4–7d |
| Campaign performance /crm/reports | reporting, Lead.campaignId, Campaign, revenue-attribution | REPAIR/ADD guided campaign, verified cohort outcome, no guessed spend/cash | T11/12 N/T | Dev + marketing / 3 / 4–7d |
| Sequences /admin/crm-automation | sequence-dispatcher, SequenceDefinition/Enrollment | KEEP engine; expose safe approved playbooks instead of builder | T10 N/T | Dev + marketing / 3 / 5–8d |
| Backlog / reviews automation | backlog-reengagement, review-request, consent and audit | KEEP paused policies; preview, pilot and safe exit; no mass legacy sends | T10/16 N/T | Dev + manager / 3–4 / 3–5d |
| Reviews /crm/reviews | reviews, review-request, PatientFeedback | KEEP/IMPROVE; trends, neutral invitation, privacy-safe reply | T12 N/T | Dev + marketing / 3 / 2–4d |
| Response, conversion, stale reports /crm/reports | reporting, Lead/SlaEvent/StageHistory | MERGE Insights; lifetime history != cohort attendance; working-hours SLA | T14 Fail (source gap) | Dev + manager / 1–3 / 4–7d |
| Case acceptance /crm/reports /reports/case-acceptance | reporting.caseAcceptanceReport, Patient.treatmentPlanStatus | REPAIR to authoritative presented-plan decisions and denominator | T08/14 Fail (source gap) | Dev + coordinator / 1 / 2–4d |
| Revenue /crm/revenue | revenue-attribution, Invoice/Payment/QB external ID | REPAIR: accountant verifies split/refund/sync, missing coverage; no zero actual collections | T13 Blocked | Dev + accountant / 1 / 5–10d shared with collections |
| Goals and growth planning /crm | practice intelligence and appointment capacity foundations, Campaign | ADD targets, mature-cohort forecast and capacity constraints; unavailable on missing inputs | T12/14 N/T | Dev + owner/marketing / 3 / 4–7d |
| Settings /crm/settings | source-readiness, RoutingRule, sequences, AppSetting | KEEP admin configuration; role-specific purpose, channel health, approval control | T10/15 N/T; permissions gap | Dev + manager / 1–3 / 3–5d |

### Cross-cutting hard gates
- Role model currently ADMIN/DOCTOR/RECEPTIONIST/ACCOUNTS/DEVELOPER; no explicit branch/tenant keys found in core models. Add delegated staff capabilities, branch ownership and server filtering before scale. QuickBooks routes mounted under /accounts/quickbooks use requireAuth and no role-specific router middleware in inspected source; investigate and constrain under T13/T15 before exposing new financial workflows.
- Appointment has staffConfirmedAt/By, status, createdBy, timestamps. Strict confirmation-reply service exists. Verify all reschedule paths invalidate old confirmation, distinguish actual acknowledgement vs reminder, use identical events in appointment and Today. Never replace working scheduling indiscriminately.
- Task has nullable assignee/due and approval metadata, no general completion evidence/outcome fields. Lead SLA currently elapsed time and admin escalation. Introduce centralized event-backed work rules rather than duplicated UI counters.
- Preserve patient identity safeguards; a phone can be shared by family. Lead.source currently channel; provider/UTM extensions exist, distinct opportunity/contact/relationship model required. No destructive migration; dry preview, stable IDs and explicit unmatched queue.

## 4. Acceptance catalogue and sign-off register
All T01–T18 currently lack complete staging staff evidence. Partial tests do not count as completed. Each result requires dated event IDs/recording, tester, ticket, owner, due, retest. Detailed source gaps above. No owner-dependent workaround is considered readiness.

| ID | Current acceptance status | Evidence still required / next owner |
|---|---|---|
| T01 Intake | N/T | Synthetic four intent classes per enabled channel, duplicate replay; DOFI/dev |
| T02 Assignment | Fail source gap | Duty cover, missing/inactive rule, fallback and no orphan; manager/dev |
| T03 Identity | N/T | Family and ambiguous link, retry without duplicate; DOFI/dev |
| T04 Lifecycle | Fail source gap | direct booking, reschedule, no-show, attended, reopened; DOFI/dev |
| T05 Daily tasks | Fail source gap | outcome evidence, priority, dedup, coverage; manager/dev |
| T06 Appointment | N/T | booked, sent/read, explicit confirmation, reschedule reset, attendance; DOFI/dev |
| T07 Escalation | Fail source gap | SLA breach/manager cover without founder; manager/dev |
| T08 Treatment | Fail source report gap | plan presentation/partial decision, follow-up and reconciliation; coordinator/dev |
| T09 Retention/waitlist | N/T | confirmed/estimated recalls and booking concurrency; coordinator/DOFI |
| T10 Playbooks | N/T | opted-out, disabled channels, reply, booking, retry; marketing/dev |
| T11 Attribution | N/T | paid, tracking, referral, unknown, source vs channel; marketing/dev |
| T12 Campaign | N/T | budget/content approval, synthetic send, review privacy; marketing/dev |
| T13 Financial | Blocked | accountant confirms direction of truth, split/refund/replay/unmatched; accountant/dev |
| T14 Reports | Fail source gap | independent cohort/decision/financial reconciliation; manager/dev |
| T15 Controls | Fail source gap | role + tenant/branch deny, scanner metrics, channel health; dev/manager |
| T16 Operations | Not started | 30 consecutive days without routine owner prompting; manager |
| T17 Failure/recovery | N/T | synthetic downtime/worker recovery/replay/backup restore; dev/manager |
| T18 Multi-branch | Blocked | branch/tenant model, two isolated synthetic branches and rollup; dev |

**Verified appraisal coverage: 0/22 full feature acceptance appraisals; readiness not yet reportable.** No final score or N/A without documented acceptance. Developer automated verification is evidence, not a signed workflow assessment.

## 5. Proposed release sequence
0: safe staging, report definitions and baseline, acceptance evidence, named role owners, estimates/refinement. 1: classified acquisition, canonical events/milestones, source taxonomy, financial and access gates; legacy review. 2: Today with evidence, appointment controls, staff/cover/escalation. 3: guided marketing, playbooks, retention and demand planning with trustworthy Insights. 4: resilience/branch tests and 30-day manager-led pilot. 5: GHL cutover only after matched functions, archival consent, reliable pilot and explicit owner sign-off.

No production changes, outbound sends, financial settings, live patient edits or GHL cancellation authorized by this audit. Current system and treatment hotfix stay intact. Estimates overlap; do not sum as a committed schedule. Owner approves acceptance criteria; manager signs staff operational evidence; accountant signs financial gate; development lead verifies technical evidence. Pending signatures: development lead, manager, DOFI/coordinator, marketing, accountant, product owner.
