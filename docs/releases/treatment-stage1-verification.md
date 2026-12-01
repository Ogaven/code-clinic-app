# Stage 1 Treatment Follow-up — Verification Record (30 Nov 2026)

**Status:** Draft for management review. Nothing here is deployed. The record covers local evidence on synthetic data only. Production evidence stays pending until the authorized operator supplies it (section 7).

## 1. Requirements compliance

| Requirement | Status | Evidence |
|---|---|---|
| Five decisions: Accepted, Partially Accepted, Undecided, Deferred, Declined | Met | API E2E: each recorded with an event. Chromium: decision filter |
| Reason required for Undecided, Deferred, Declined | Met | API E2E: `Undecided requires a reason` |
| Responsible person (active Admin/Reception staff only) | Met | API E2E: dentist rejected as owner. Manager assigns owner |
| Next action | Met | Chromium: manager saves next action |
| Follow-up date **and time** (Kampala) | Met | Chromium: London-timezone browser, 14:30 Kampala input stored as 11:30 UTC |
| Follow-up outcome (complete / reschedule / dismiss) with required note | Met | API and Chromium E2E |
| Complete audit history (append-only, actor, time, changes) | Met | Database trigger blocks UPDATE/DELETE. RESTRICT foreign key stops deletion of a plan that has history. Readable history dialog shows the staff name |
| Workspace: current, due today, overdue, upcoming, unassigned, missing next action, historical review | Met | Chromium: each view checked |
| Filters: coordinator, presenting dentist, treatment category, decision | Met | Chromium |
| Undecided after follow-up keeps a next action or documented hold | Met (**tightened in this pass**) | Dismissal without either is now rejected. API, unit and Chromium tests |
| Declined patients do not enter automated campaigns | Met (**fixed in this pass**) | See section 2.1 |
| Deferred patients: only patient-agreed contact | Met | Explicit agreement checkbox. No routine deadline. Automated sequence excluded |
| Dentist approval for clinically uncertain or outdated cases | Met | Only the assigned, active dentist can clear a hold. Admin, reception and other dentists are refused |
| Africa/Kampala throughout. 9 AM–6 PM routine notification window kept | Met | Boundary tests at 23:30 and 00:30. Alert window code unchanged |
| Existing design and CSV export kept | Met | Chromium CSV download |
| Concurrency | Met | Real-server test: 2 parallel edits gave one 200 and one 409. 8 parallel outcomes gave exactly 1 commit and 1 event |
| Unauthorized access prevented | Met | Unauthenticated, Accounts and pipeline-disabled reception all refused. Dentists see only their own cases |
| 30-day current-case rule | **Provisional** | Needs management confirmation (section 5) |

## 2. Changes in this pass (on top of `b6a426ef`)

1. **Automated-outreach leak closed.** The `treatment_incomplete_followup` WhatsApp sequence enrols patients whose CRM tag becomes `INCOMPLETE`. That tag was derived from pipeline *stage* only. A "Follow-up Due" plan with a Declined or Deferred decision, or under a clinical hold, could therefore enrol the patient in automated messages. The derivation now honours the decision and the hold. Coordination changes now re-derive the tag, so an existing enrolment exits.
2. The CRM Treatment Follow-up worklist uses the same exclusions as the pipeline queue and the alert scheduler.
3. An Undecided outcome needs a next action unless a dentist clinical hold documents the case. Previously a dismissal could leave nothing.
4. The history dialog shows readable labels, the staff name, Kampala time and only the fields that changed. Previously it showed raw JSON.
5. The read-only diagnostics now include: Kampala due/overdue/upcoming, on-time numerator and denominator, decision breakdown, deferred-with-agreed-contact, undecided without next action, and inactive-patient plans.
6. Migration verification tooling (section 3) and a new additive CI job.
7. `origin/main` (#514, #515: AI-only, no overlapping files) merged in without force.

## 3. Migration verification (issue #462)

**Root cause, confirmed.** Production's ledger contains a historical `0_init` baseline that was never committed. The migrations directory was git-ignored until `c177d944`. A replay from an empty database therefore fails on the first `ALTER TABLE leads`. Every production deploy runs `production-migrations.cjs`. Deploy run 46362209750 (main `a57a509a`) reported **"Database migration ledger verified; no pending migrations"**. That proves `0_init` plus every `main` migration is applied with matching checksums. It does **not** prove that the production schema has no drift.

**What now runs reproducibly** (`scripts/deploy/rehearse-stage1-on-ledger-schema.sh`, new CI job *Stage 1 Ledger-Schema Rehearsal*):

1. Builds the schema that the ledger-verified `main` describes, in a disposable local database.
2. Inserts synthetic pre-existing plans.
3. Applies the three checked-in Stage 1 SQL files in ledger order, exactly as an operator would.
4. Runs a zero-drift check against `schema.prisma`.
5. Confirms that no decisions or events were fabricated on historical rows.
6. Confirms the previous release's schema is a strict subset, so an app-only rollback is safe.

Local result: all PASS. A negative control (one index dropped) was detected as drift (exit 2).

| Migration | sha256 |
|---|---|
| 20261026102000_treatment_stage1_coordination | `0b94293fa58d80898bfceb210442f8604e8737cc83d5fa9cfd787551fb88e93c` |
| 20261130130000_treatment_followup_audit_retention | `d0ad531f90919313e45095c1fd5135de2b6b71e59a1c7b6267f153dc1499de2a` |
| 20261130140000_treatment_deferred_contact | `73d952fbd582ced21eabc74ff1344dcc8f3279ee364d155ec02ffa7e1f25f898` |

The existing *SQL Migration Replay* job is still active and still fails, by design, until the baseline below exists. It was not disabled and no historical migration was rewritten.

**Establishing the real baseline (operator, read-only).** On the server, run `node scripts/deploy/capture-migration-baseline-evidence.cjs --write-schema`. The session is forced read-only and the script prints hashes and metadata only. Then:

- If it reports `UNTRACKED_MIGRATION_FILE 0_init` whose sha256 equals the `0_init` ledger checksum, that file is the genuine baseline. Commit it unchanged, after review, so the full replay can be tested.
- Otherwise, the schema-only dump (DDL, no rows) becomes the versioned baseline snapshot for CI replay. Its `SCHEMA_SHA256` is recorded so it is provably equal to production at that ledger state.

Either path uses real production evidence. Neither marks migrations as applied without proof.

**Database-level finding.** `prisma db push` (used by unit-test CI and staging-style setups) does **not** install the append-only trigger. Only the migration SQL does. Production gets it through the migration, and the E2E database here was built through the migration SQL for that reason.

## 4. Test evidence (local, synthetic data, isolated PostgreSQL 18 + pgvector)

- API unit and integration: see section 8 for the final counts. 1,375 tests passed before this pass's changes.
- API and web TypeScript: pass. Web production build: pass.
- **Authenticated API E2E:** 54/54 passed. Real server, real JWT login per role, database built through the real migration SQL, no provider credentials, outbound AI and proxy traffic pointed at a closed local port.
- **Chromium E2E** (Chrome, production `next build`): 28/28 passed for Administrator, Practice Manager, Treatment Coordinator, Receptionist and Dentist. Third-party hosts (fonts, push SDK) were blocked, and no synthetic patient or staff data was sent to them.
- **Diagnostics reconciliation:** the read-only SQL matched the API exactly: current 143/143, unassigned 137/137, due 0/0, overdue 0/0, on-time denominator 1/1, numerator 0/0.
- Not run locally: PostgreSQL 16 (pgvector could not be built locally for 16; CI uses pg16).

## 5. Decisions needed from management (not treated as approved policy)

1. **Current-case rule (provisional).** A case counts as current if it is scheduled, was created within the last 30 Kampala calendar days, or has a recorded outcome or dentist clearance. Anything older needs dentist review before it can be reactivated.
2. **Historical figures.** "46 outstanding" was the legacy Overview count of scheduled non-terminal plans. "1,046 needing review" was the Pipeline badge: Consulted older than 60 days, or later stages untouched for 90 days. These use different criteria from the Stage 1 queues. Today's real figures come only from running `treatment-followup-readonly-counts.sql` on production.
3. **Role mapping.** The system has only Admin, Doctor, Receptionist, Accounts and Developer roles. Proposed mapping: Administrator and Practice Manager use Admin; Treatment Coordinator and Receptionist use Receptionist; Dentist uses Doctor. Accounts has no access. A receptionist can be excluded through the existing `treatmentPipeline` permission. No new role was created, because that would be a schema change.
4. **Undecided rule.** A dismissal now requires a next action or a dentist hold. Confirm.
5. **Metric definitions.** See section 6. Confirm that they match the doctor's intent.

## 6. Metric definitions

- **Ownership target (95%):** the share of current, unresolved, routine cases with an active Admin or Reception owner **and** a non-empty next action. Declined, Deferred and clinical-hold cases are excluded from the denominator.
- **On-time target (90%):** deadlines that fell in the last 30 Kampala calendar days and have already passed. Numerator: completions recorded on or before the deadline. Denominator: all completions, plus **overdue open cases**, plus deadlines changed or dismissed after they had passed.
- **Unavailable vs. actual.** Before Stage 1 no deadline history was recorded, so historical on-time performance is **unavailable**, not 0%. The UI shows "Not yet measurable" until events exist.

## 7. Remaining blockers (operator or management access)

1. Run the baseline evidence script and the two read-only SQL scripts on production. Keep the output private.
2. Restore a current backup privately and isolated, compare the schema fingerprint, then run `rehearse-treatment-stage1.sh <SCHEMA_SHA256>`. A backup archive was verified on 30 Nov 08:19 Kampala. The restore test is still pending.
3. Management decisions in section 5. Clinical sign-off by Dr. Mugabe after an authenticated demonstration on synthetic data.
4. CI on the pushed head.

## 8. Second pass (30 Nov 2026): release mechanics and recovery tooling

- **Production access.** This Mac's SSH keys (`codeclinic-mac`, `codeclinic-recovery`) are **not authorized** on the droplet. The only authorized operator is the GitHub Actions deploy key. The new dispatch-only workflow *Treatment Stage 1 operator* (separate PR to `main`) runs one allow-listed script from a reviewed commit on the host. `readonly-evidence` uses a forced read-only session. `restore-rehearsal` restores into an isolated target, needs a confirmation phrase, and is refused 08:00–19:00 Kampala.
- **Approval-SHA bug fixed.** The previous exact-SHA check compared the variable with the post-merge `main` commit. That commit cannot exist when approval is given, so the release could never pass. `stage1-release-guard.sh` now approves the reviewed PR head when the merged tree is byte-identical to it. Tested: merge, squash and rebase pass; no approval, an older commit, extra content on `main`, malformed and unknown SHAs are all blocked.
- **Release path corrected.** Production migrations are applied by the deploy gate (`production-migrations.cjs`): ledger check, private verified backup, `prisma migrate deploy`, ledger verification. The three Stage 1 migrations are now allow-listed with identical text. A manual `psql` apply would leave them out of the ledger and block all later deploys. The CI rehearsal now uses the same `prisma migrate deploy` path. The retention migration's own `BEGIN`/`COMMIT` works under Prisma.
- **Restore rehearsal** (`scripts/deploy/operator/stage1-restore-rehearsal.sh`). Restores the private on-host backup and checks archive fidelity. Brings the restore to the deployed migration level and requires its ledger **and schema fingerprint** to equal live production. Applies Stage 1 exactly as the gate does. Then checks: zero drift against the reviewed schema, row counts unchanged, no fabricated history, append-only history, plan-delete protection, the deferred-contact constraint, rollback compatibility. Always cleans up. A full local run against a synthetic production stand-in (ledger with `0_init`, backup taken before the latest migration) passed every check.
- **Owner eligibility.** A receptionist whose Treatment Pipeline access is off can no longer be assigned as owner or counted as one. The follow-up web page now also requires that permission.
- **Demo:** `scripts/demo/start-treatment-stage1-demo.sh` builds the database through the migration SQL and seeds 14 curated fictitious cases plus six role accounts. It starts web and API with no messaging or AI credentials. Smoke test: all five roles behave as expected.
