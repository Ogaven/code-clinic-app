# Stage 1 Treatment Follow-up — Production Release and Recovery Runbook

**Status:** PRE-RELEASE / NOT AUTHORIZED TO DEPLOY. This document is a checklist, not evidence that any step has occurred.

## 1. Preconditions (all mandatory)

- [ ] Dr. Mugabe or authorized clinic clinical lead approves the complete workflow and the treatment-history retention policy.
- [ ] Confirm the exact production droplet, app revision, database connection target and migration status without exposing credentials in logs.
- [ ] Verify a **current** patient database backup (not just an older VM snapshot), successful backup completion, restore instructions and a non-production restore validation. Do not create paid infrastructure or enable paid backups without explicit approval.
- [ ] Review the Stage 1 migration `20261026102000_treatment_stage1_coordination` against production migration history and current schema; confirm it has not already been applied.
- [ ] Verify the retention migration `20261130130000_treatment_followup_audit_retention` and approve the policy that preserves treatment plans with recorded history. Verify intended behavior for plan and patient deletion on an isolated copy.
- [ ] Confirm the production deployment operator has a documented rollback route and maintenance window.

## Deployment automation finding (verified from repository)

The production workflow `.github/workflows/deploy.yml` triggers on pushes to `main`, targets the existing production server, and **does not automatically apply Prisma migrations**. Its classification step warns when schema or migration files change and requires migrations to be applied separately first. Web/API releases use server-side locking and rollback checks, but application rollback does not undo database migrations. **Do not merge this PR expecting the new schema to be applied automatically.** Confirm the migration operator, database credentials, backup evidence and deployment sequence before approval.

## Deployment classifier and migration sequencing

The existing `scripts/deploy/classify.sh` reads `/var/www/codeclinic/.deploy-state.json` from production and fails closed if the API/web deployed SHAs cannot be resolved. It detects schema changes, and the proposed Stage 1 workflow guard **blocks the Stage 1 migration diff by default**. The guard permits release only if repository variable `STAGE1_RELEASE_APPROVED_SHA` exactly matches the target Git SHA. **This is a manual release-approval marker, not a database-state check**: the operator must verify backup recovery, actual migration status, retention policy and clinical approval before setting it. Do not set the variable early or reuse it for a different commit. After release, clear the variable to avoid leaving a stale authorization. Confirm exact deployed SHAs and migration status as release evidence.

## CI evidence and historical migration baseline limitation

As of commit `17f8ab0`, CI Type Check, Unit Tests, Build and the dedicated Stage 1 SQL Smoke Test all pass (run 42207365281). The smoke test initializes a **disposable** PostgreSQL database using `prisma db push --skip-generate`, removes only the Stage 1 additions, applies the checked-in Stage 1 migration SQL, checks the resulting columns/indexes/table/default, and executes the read-only preflight both before and after the migration. This establishes an isolated additive SQL smoke test, **not** compatibility with the actual production schema.

The separate SQL Migration Replay job still fails on an empty database: the earliest checked-in migration `20260523000001_add_lead_status_fields` assumes a pre-existing `leads` table, but no initial schema-creation baseline is checked in. This is tracked in [issue #462](https://github.com/Ogaven/code-clinic-app/issues/462). Do not suppress the failing job, rewrite historical applied migrations, or interpret the other four passing checks as approval to deploy. The release requires a verified production migration history and isolated rehearsal on a matching baseline.

## Stage 1 SQL review — static findings only

The pending SQL adds five columns to `treatment_plans`, two indexes there, and the `treatment_follow_up_events` table with two further indexes. It does not include a data backfill, delete existing rows or modify the existing treatment status and appointment columns. The new non-null `clinicalReviewRequired` flag has a `DEFAULT false`, so historical rows receive a default value when the migration applies. The retention migration replaces the initial cascading foreign key with a restrictive foreign key and adds a trigger rejecting edits, deletes and truncation of the event table. Apply both reviewed migrations before the application release. This is **source review**, not a successful migration rehearsal, schema drift assessment or production verification.

Before executing SQL: check `_prisma_migrations` for prior attempts and checksums, verify expected `treatment_plans` structure, ensure none of the new fields/table/indexes already exist under conflicting definitions, and rehearse on a separately isolated baseline with a recoverable backup. Do not automatically resolve migration conflicts or reset production data.

## 2. Preflight and deployment order

1. Record the currently deployed Git SHA and current API/web health checks.
2. Verify database recovery and capture the migration baseline; do not proceed if the backup or schema state is uncertain.
3. Complete the retention-policy review, including any needed migration changes, and rerun Type Check, Unit Tests and Build on the final exact commit.
4. Obtain clinical acceptance using a **non-production** environment with de-identified test records.
5. Obtain explicit production release authorization.
6. Apply the reviewed additive database migration using the existing approved deployment workflow. **Do not run `prisma migrate reset`, `db push --force-reset`, or destructive database commands in production.**
7. Deploy the approved API and web build through the existing DigitalOcean process, without changing billing or infrastructure.
8. Confirm health checks and perform limited, authorized production smoke tests without sending test patient communications.

## Staging safety finding

The repository also has `.github/workflows/staging.yml`, triggered by pushes to `staging`. It uses a separate staging host and executes `git reset --hard origin/staging`, builds API/web and runs `pm2 restart all`. **Do not push or merge this branch into staging yet.** Before using staging for clinical acceptance, verify its database URL is separate from production, it contains only authorized/de-identified test data, its migration state is understood, and the staging server's existing changes can safely be replaced. A separate host alone does not prove database isolation.

## Queue reconciliation and metrics

- Overview counts the pipeline response’s scheduled `followUps`. Before Stage 1 this included every scheduled plan with a status other than Completed, Cancelled or Declined. The existing Treatment Pipeline’s Needs Review badge adds Consulted plans created over 60 days ago and specified later stages last updated over 90 days ago. Those are separate calculations with different criteria.
- Run `scripts/deploy/treatment-followup-readonly-counts.sql` to reconcile both legacy counts on the approved production database. Historical figures from October are unverified today.
- The current-case candidate rule uses scheduled cases, recent nonterminal cases within 30 Kampala calendar days, and cases with coordination history. Decisions of Declined or Deferred and clinical holds are outside the routine assignment denominator. Verify this candidate rule and treatment eligibility with clinic leadership before using the figures as performance measures.
- The assignment denominator is every current unresolved routine case, regardless of whether a deadline exists. The numerator requires an active eligible owner and a documented next action.
- On-time performance uses elapsed deadlines in the past 30 Kampala calendar days. It includes verified on-time and late completions, overdue open cases and original deadlines changed after they elapsed. Historical completions without recorded deadline evidence are unavailable.

## 3. Clinical acceptance scenarios

- Receptionist assigns an active authorized coordinator; invalid/inactive staff assignments are rejected.
- Assigned doctor can edit own treatment coordination; cross-doctor access is denied.
- Staff records Accepted, Declined or Deferred; declined/deferred plans cannot retain routine outreach schedules.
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
