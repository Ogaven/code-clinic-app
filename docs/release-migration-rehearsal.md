# Release migration rehearsal

Reusable, secure rehearsal of **any** release's database migrations against an
isolated copy of production restored from a **fresh** backup. Independent of
the Treatment Stage 1 operator (`treatment-stage1-operator.yml` and
`scripts/deploy/**` are unchanged and keep their own approval).

| Piece | Where | Runs |
|---|---|---|
| Operator workflow | `.github/workflows/release-migration-rehearsal.yml` | manually, on the production host |
| Operator script | `scripts/release-rehearsal/migration-rehearsal.sh` (+ `db-env.cjs`, `deployed-client-probe.cjs`) | on the host, from main's approved tree |
| Self-test | `.github/workflows/release-rehearsal-selftest.yml` | every PR touching the above |
| CI gate for every PR | `scripts/release-rehearsal/ledger-rehearsal.sh`, job **Migration Ledger Rehearsal** in `ci.yml` | every PR |

## What the operator rehearsal verifies

1. **Fresh backup**: `pg_dump -Fc` in a read-only session (the script refuses a
   session that is not read-only), readable (`pg_restore --list`), production
   schema unchanged while it was taken. Kept root-only on the host.
2. **Ledger integrity**: the deploy gate's rules — every entry finished, no
   duplicates, the recorded `0_init` baseline present, every applied migration
   present in the release with a matching checksum.
3. **Exactly the pending migrations** (in the release, not in production), each
   byte-identical to the release's `approved-migrations.json`. Checked before
   any backup or restore.
4. **Backup recoverability**: full restore into a temporary socket-only
   cluster (`/var/tmp/codeclinic-release-rehearsal.*`); unknown restore errors,
   schema fidelity, per-table row counts, sequences, constraints, indexes,
   extensions.
5. The restored copy **equals live production** (ledger and schema).
6. **Migrations applied** with `prisma migrate deploy`, as the deploy gate does;
   the ledger gains exactly the pending migrations; **zero drift** to the
   release `schema.prisma`.
7. **Data preservation**: every pre-existing table, row and column compared by
   an order-independent hash of row hashes, before and after. `DIFF` when a
   migration intentionally rewrites rows (human review required), `FAIL` when
   a table or column holding data is removed.
8. **Rollback compatibility**: the deployed schema is a subset (no drop, rename,
   type change or new NOT NULL), and the **deployed app's own Prisma client**
   reads every model on the migrated copy.
9. **Cleanup**: cluster stopped and removed, deploy lock released, verified on
   every exit path; only the latest 3 rehearsal folders (with their private
   backups) are kept. Production health checked before and after.

Exit: `RELEASE_REHEARSAL=PASS` (0), `FAIL` (1), `BLOCKED` (2: preconditions such
as disk, RAM, a deploy holding the lock, or nothing to rehearse), `DIFF` (3).

## Security controls

- Runs only from **main's** copy of the workflow, after a **required reviewer**
  approves the `production-operator` environment (the approval shows the
  release commit).
- The scripts executed come from main and must match
  `APPROVED_REHEARSAL_SCRIPTS_TREE` (checked on the runner **and** on the host).
  The release commit supplies only data. It must be on main or be the head of
  an open PR into main.
- Only outside 08:00–19:00 Kampala time; shares the `production-deploy`
  concurrency group and the host's deploy lock, so it never overlaps a deploy.
- Production access: one read-only session; no writes, nothing installed.
- Pinned host keys. The public log shows only `KEY=<fixed word>` lines. The full
  output (DDL, counts, hashes, table names — never row contents or
  credentials; COPY row context is stripped from restore errors) is sealed on
  the server with the operator's public key and attached for 90 days.
- Audit: GitHub keeps the dispatch, the reviewer approval and the run; the host
  appends each request to `/root/codeclinic-release-rehearsal.requests.log` and
  each result to `/root/codeclinic-release-rehearsal.audit.log`.

## Approving the scripts (people only)

The workflow refuses every run until a reviewer has approved the scripts:

1. Review `scripts/release-rehearsal/**`, both workflows and a green
   **Release rehearsal self-test** run on the PR.
2. After merging, on main: `git rev-parse HEAD:scripts/release-rehearsal`.
3. In a separate reviewed commit on main, set `APPROVED_REHEARSAL_SCRIPTS_TREE`
   in `release-migration-rehearsal.yml` to that value (the same pattern as
   "Approve operator scripts revision …" for Stage 1). Any later script change
   needs the same two steps again.

## Running a rehearsal (authorized operator, after 19:00 Kampala)

Actions → **Release migration rehearsal** → Run workflow (branch **main**):
`release_sha` = the full release commit; `confirm` = `REHEARSE-RELEASE-MIGRATIONS`.
Approve the environment when prompted. The public log should end with
`RELEASE_REHEARSAL=PASS` and `CLEANUP_VERIFIED=PASS`. Decrypt the evidence on
your own machine:
`bash scripts/deploy/operator/open-evidence.sh release-rehearsal-<run>.tar`.

**For PR #527:** `release_sha` = the PR's current head commit (shown on the PR;
re-run if the head changes). Expected: one pending migration,
`20261201120000_intelligent_notifications`; data preservation PASS (additive,
nullable columns and one index).

## Issue #462 and the Stage 1 CI checks: proposal

Facts (issue #462, verified read-only): production's `0_init` was recorded
over a `prisma db push` schema with 0 steps; its SQL was never committed. The
deploy gate verifies that production holds `0_init` plus every main migration
with matching checksums.

- **SQL Migration Replay** replays from an empty database and fails at the
  first committed migration (`leads` does not exist). It can never pass
  without inventing a `0_init`, and committing one would be rewriting history:
  its checksum could not match the recorded entry and the deploy gate would
  (rightly) refuse every deploy. **Proposal:** replace it with **Migration
  Ledger Rehearsal** (added here), which tests what production actually does:
  main's ledger-verified schema plus the branch's new migrations.
- **Stage 1 Ledger-Schema Rehearsal**, **Treatment follow-up walkthrough** and
  the **Operator rehearsal self-test** were pre-merge gates for Stage 1. Since
  Stage 1 merged and was applied in production (deploy run 46579091264), their
  precondition ("Stage 1 not yet in the base") is permanently false, so they
  fail for every later PR that touches migrations. **Proposal:**
  - retire *Stage 1 Ledger-Schema Rehearsal*: superseded by the generic gate;
  - pin the *Operator rehearsal self-test* to the commits it was written for
    (base `d3a6ce4b`, release `d1e0d1ae`) and trigger it only when the Stage 1
    operator scripts change, so it keeps proving that script works;
  - have the *walkthrough* build its database with
    `scripts/release-rehearsal/ledger-rehearsal.sh` instead of the Stage 1
    script.

  None of these is changed in this PR: they are listed for an explicit
  decision, so no check is suppressed by the author of the change it would
  gate.

## Contributors: adding a migration

1. Additive where possible (new nullable columns, new tables, new indexes).
2. Add the exact SQL to `scripts/deploy/approved-migrations.json`.
3. CI **Migration Ledger Rehearsal** must pass.
4. Before merging, an operator runs **Release migration rehearsal** for the PR
   head; merge only on `RELEASE_REHEARSAL=PASS` (or a reviewed `DIFF`).
