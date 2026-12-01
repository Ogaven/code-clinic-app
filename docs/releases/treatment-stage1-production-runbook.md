# Stage 1 Treatment Follow-up — Production Release and Recovery Runbook

**Status:** PRE-RELEASE / NOT AUTHORIZED TO DEPLOY. This document is a checklist, not evidence that any step has occurred.

## 1. Preconditions (all mandatory)

- [ ] Dr. Mugabe or authorized clinic clinical lead approves the complete workflow and the treatment-history retention policy.
- [ ] Confirm the exact production droplet, app revision, database connection target and migration status without exposing credentials in logs.
- [ ] Verify a **current** patient database backup (not just an older VM snapshot), successful backup completion, restore instructions and a non-production restore validation. Do not create paid infrastructure or enable paid backups without explicit approval.
- [ ] Review the Stage 1 migration `20261026102000_treatment_stage1_coordination` against production migration history and current schema; confirm it has not already been applied.
- [ ] Verify the retention migration `20261130130000_treatment_followup_audit_retention` and approve the policy that preserves treatment plans with recorded history. Verify intended behavior for plan and patient deletion on an isolated copy.
- [ ] Confirm the production deployment operator has a documented rollback route and maintenance window.

## Deployment automation (re-verified 30 Nov 2026)

Every push to `main` runs `.github/workflows/deploy.yml`:

1. **classify.** Compares the target with the SHAs recorded in the server's `.deploy-state.json`. It then runs `scripts/deploy/stage1-release-guard.sh`. If any Stage 1 migration differs from the deployed API, the guard blocks unless the repository variable `STAGE1_RELEASE_APPROVED_SHA` names the **reviewed PR head commit** and the merged result's source tree is **byte-identical** to it. GitHub always creates a new commit when merging (merge, squash or rebase), so an exact-SHA rule could never be satisfied in advance. Tree identity also proves that nothing unreviewed was merged. Tested against all three merge strategies and seven rejection cases.
2. **migrate-database** (`remote-migrate.sh` → `production-migrations.cjs`, under the server deploy lock). Verifies the production ledger: a finished `0_init` plus every repository migration, with matching checksums. Pending migrations auto-apply **only** if `scripts/deploy/approved-migrations.json` holds their exact text. Before applying, it takes and verifies a private `pg_dump` backup on the server. It then runs `prisma migrate deploy` and confirms that exactly the pending migrations were added and that existing ledger rows are unchanged.
3. **deploy-api / deploy-web** run only if those parts changed, with smoke tests and release-directory rollback.

The three Stage 1 migrations are now in `approved-migrations.json`. **Do not apply them by hand with `psql`.** A hand-applied migration is missing from `_prisma_migrations`, and the next deploy's gate would then refuse every release. The approval variable is the human gate. The deploy gate applies the SQL itself, with its own fresh backup.

## Historical migration baseline and restore rehearsal

Commit `c177d944` documents the former automatic `prisma db push` and migration directory ignored by Git. The pre-CRM schema at `83145fc9d435130fb919b56d9ec6c1255e430d4d` is committed historical evidence. Generating its PostgreSQL DDL with Prisma and enabling pgvector in a disposable database allowed the first migration and the subsequent chain through Meta inbound events to apply. The November 25 WhatsApp receipt migration then failed on the missing historical `ai_messages.wamid` column. The generated May schema cannot stand in for the production `0_init` baseline. [Issue #462](https://github.com/Ogaven/code-clinic-app/issues/462) tracks the full replay gap. Keep the full replay check active.

**Update 30 Nov 2026:** see [treatment-stage1-verification.md](treatment-stage1-verification.md). `scripts/deploy/rehearse-stage1-on-ledger-schema.sh` (CI job *Stage 1 Ledger-Schema Rehearsal*) rehearses the three Stage 1 migrations on the ledger-verified `main` schema with zero-drift, no-fabrication and rollback-compatibility checks. `scripts/deploy/capture-migration-baseline-evidence.cjs` is the read-only operator step that establishes the genuine `0_init` baseline for the full replay.

The authorized database operator can rehearse these specific migrations on the real schema history without modifying the live database:

1. Verify the production ledger and run the two read-only scripts under `scripts/deploy`. Retain only approved aggregate output and migration metadata.
2. Use the clinic's existing private backup process. Verify the archive and record its timestamp, checksum, source migration ledger and PostgreSQL version. Restore privately into an isolated PostgreSQL instance using the matching version, extensions and database name `codeclinic_stage1_rehearsal`. Use a local Unix socket. Keep the archive and restored records in the approved environment.
3. Compare source and restored schema fingerprints using the same `pg_dump` binary and shell pipeline, `pg_dump --schema-only --no-owner --no-privileges | sed -E '/^\\(un)?restrict[[:space:]]/d' | sha256sum`. Keep the source endpoint in the existing operator configuration. Also compare the migration ledger and verify representative aggregate counts. Schema fingerprint equality checks DDL, while the restore and aggregate checks assess the backup's recoverability.
4. With the isolated target's socket and authentication configured, run `bash scripts/deploy/rehearse-treatment-stage1.sh EXPECTED_PRODUCTION_SCHEMA_SHA256` from the exact review commit. This rehearses the Stage 1 SQL and leaves the original migration ledger intact. Preserve the reported hashes and aggregate results in the approved evidence store.
5. Run functional tests with synthetic data in a separate test environment. Verify the private restore independently of the synthetic demonstration.

**Restoring a DigitalOcean backup into standard PostgreSQL.** DigitalOcean's managed PostgreSQL adds a vendor-only column option, `pg_attver`. In the 30 November backup this affects the `ai_messages` and `whatsapp_delivery_receipts` tables. `pg_dump` writes it as `ALTER TABLE ONLY … ALTER COLUMN … SET (pg_attver=<number>);` inside the table's create step. Standard PostgreSQL rejects that, so a plain `pg_restore` does **not** create those tables or load their data, and only reports errors. To restore such a backup anywhere other than DigitalOcean:
1. Restore the pre-data section through `psql`, with exactly those statements removed.
2. Then restore `--section=data --section=post-data` with `pg_restore`.
3. Treat every other error as a failure and confirm every table's row count against the archive.

`scripts/deploy/operator/stage1-restore-rehearsal.sh` does this and verifies the result.

The existing GitHub deployment operator verified a private 98,785,998-byte backup archive on 30 November 2026 at 08:19 Kampala time. That run verified archive contents. The Stage 1 production-schema restore, reconciliation counts and release rehearsal are pending operator evidence. [Deployment evidence](https://github.com/Ogaven/code-clinic-app/actions/runs/46358778909/job/141649006416)

## Stage 1 SQL review — static findings only

The pending SQL adds five columns to `treatment_plans`, two indexes there, and the `treatment_follow_up_events` table with two further indexes. It does not include a data backfill, delete existing rows or modify the existing treatment status and appointment columns. The new non-null `clinicalReviewRequired` flag has a `DEFAULT false`, so historical rows receive a default value when the migration applies. The retention migration replaces the initial cascading foreign key with a restrictive foreign key and adds a trigger rejecting edits, deletes and truncation of the event table. The third migration adds a separate, nullable patient-agreed deferred contact timestamp with a database decision constraint. Rehearse and apply all three reviewed migrations before application release. This is **source review**, not a successful migration rehearsal, schema drift assessment or production verification.

Before executing SQL: check `_prisma_migrations` for prior attempts and checksums, verify expected `treatment_plans` structure, ensure none of the new fields/table/indexes already exist under conflicting definitions, and rehearse on a separately isolated baseline with a recoverable backup. Do not automatically resolve migration conflicts or reset production data.

## 2. Release order

1. Run the **Treatment Stage 1 operator** workflow with `task=readonly-evidence` on the exact review SHA. Record the results: ledger and `0_init` baseline, schema fingerprint, backups, aggregate counts.
2. Run the same workflow with `task=restore-rehearsal` and `confirm=REHEARSE-ISOLATED-COPY`, outside 08:00–19:00 Kampala. It must end with `STAGE1_RESTORE_REHEARSAL=PASS`, including `DRIFT_CHECK=PASS`.
3. Obtain management sign-off on `treatment-stage1-management-acceptance.md` and clinical acceptance from the synthetic demonstration. Apply the agreed per-person Treatment Pipeline permissions.
4. Confirm CI is green on the PR head. Make sure the PR branch already contains the latest `main`; if `main` moves, merge it in and repeat steps 1–3 for the new head.
5. Set `STAGE1_RELEASE_APPROVED_SHA` to the PR head SHA. Merge the PR outside clinic hours. The deploy workflow backs up, applies the three approved migrations, deploys API and web, and runs smoke tests.
6. Check the Actions log for `Migration verification passed: 2026…coordination, …retention, …deferred_contact` and healthy smoke tests. Then run `readonly-evidence` again to confirm the ledger.
7. **Clear `STAGE1_RELEASE_APPROVED_SHA`.** Do authorized smoke checks without sending patient messages.

Never run `prisma migrate reset`, `db push` or destructive commands in production.

## Staging safety finding

The repository also has `.github/workflows/staging.yml`, triggered by pushes to `staging`. It uses a separate staging host and executes `git reset --hard origin/staging`, builds API/web and runs `pm2 restart all`. **Do not push or merge this branch into staging yet.** Before using staging for clinical acceptance, verify its database URL is separate from production, it contains only authorized/de-identified test data, its migration state is understood, and the staging server's existing changes can safely be replaced. A separate host alone does not prove database isolation.

## Queue reconciliation and metrics

- Overview counts the pipeline response’s scheduled `followUps`. Before Stage 1 this included every scheduled plan with a status other than Completed, Cancelled or Declined. The existing Treatment Pipeline’s Needs Review badge adds Consulted plans created over 60 days ago and specified later stages last updated over 90 days ago. Those are separate calculations with different criteria.
- Run `scripts/deploy/treatment-followup-readonly-counts.sql` to reconcile both legacy counts on the approved production database. Historical figures from October are unverified today.
- The current-case candidate rule uses scheduled cases, recent nonterminal cases within 30 Kampala calendar days, and cases with a recorded resolution event or an assigned dentist’s documented clearance. Metadata edits alone do not reactivate historical cases. Decisions of Declined or Deferred and clinical holds are outside the routine assignment denominator. Verify this candidate rule and treatment eligibility with clinic leadership before using the figures as performance measures.
- The assignment denominator is every current unresolved routine case, regardless of whether a deadline exists. The numerator requires an active eligible owner and a documented next action.
- On-time performance uses elapsed deadlines in the past 30 Kampala calendar days. It includes verified on-time and late completions, overdue open cases and original deadlines changed after they elapsed. Historical completions without recorded deadline evidence are unavailable.

## 3. Clinical acceptance scenarios

- Receptionist assigns an active authorized coordinator; invalid/inactive staff assignments are rejected.
- Assigned doctor can edit own treatment coordination; cross-doctor access is denied.
- Staff records Accepted, Declined or Deferred; declined/deferred plans cannot retain routine outreach schedules. A deferred case can record a separate date for a manually agreed check-in after staff document the patient’s agreement.
- Reception cannot clear a clinical hold; assigned doctor can clear it, with event history.
- Completed/terminal treatments cannot receive new routine follow-up schedules.
- Scheduled follow-up can be completed, dismissed or validly rescheduled with a required outcome note; unscheduled and past-date attempts are rejected.
- Concurrent staff edits return a conflict rather than silently overwriting another change.
- Every successful coordination/resolution mutation produces a corresponding treatment follow-up event.
- Existing pipeline, appointments, treatment status, notifications and patient views still work as before.

## 4. Recovery decision tree

- **Before migration:** stop, leave production untouched, investigate failed prerequisite.
- **After migration, before app deployment:** do not blindly roll back database schema. Determine whether the additive migration is compatible with the existing app; seek DBA/clinical authorization for corrective actions.
- **After app deployment, health check failure:** stop rollout, collect non-sensitive logs, restore the previous application release if schema compatibility is confirmed. Do not delete newly created patient records or restore an old snapshot over current data.
- **Suspected patient data loss or integrity issue:** halt writes/rollout as appropriate, notify clinic leadership, preserve evidence, and execute only an approved point-in-time recovery plan.

## 5. Evidence required to close the release

Record exact commit SHA, successful CI run, backup timestamp and restore validation, migration checksum/status, clinical sign-off, deployment timestamp, smoke-test results and rollback owner. Mark release complete only after all evidence is recorded.
