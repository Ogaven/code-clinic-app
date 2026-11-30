# Priority 1 (PR #435) — release checklist

Use this on release day. Nothing here runs by itself. Release only through the existing **Deploy to Production** workflow, which starts when the PR is merged to `main`.

## A. Before merging (all must be ticked)

- [ ] **Recovery rehearsal passed.** The Treatment Stage 1 operator workflow, `task=restore-rehearsal`, `restore_target=host`, ended with `STAGE1_RESTORE_REHEARSAL=PASS`. In the sealed output, `LEDGER_MATCHES_PRODUCTION`, `SCHEMA_MATCHES_PRODUCTION`, `DRIFT_CHECK`, `ROW_COUNTS_UNCHANGED`, `NO_FABRICATED_HISTORY`, the retention checks, `DEFERRED_CONTACT_*` and `ROLLBACK_COMPATIBILITY` all show PASS. Run link: ____________
- [ ] **Issue #462 updated** with the rehearsal evidence.
- [ ] **Management sign-off** recorded on `treatment-stage1-management-acceptance.md`, including how plans without a presenting dentist are allocated for review.
- [ ] **Staff permissions applied:** Admin → Staff → Permissions → "Treatment Pipeline", set for each named person as agreed.
- [ ] **PR head is current.** It contains the latest `main`. CI is green apart from the known #462 from-empty replay, and the *Treatment follow-up walkthrough* passed 16/16 on that exact head. Head SHA: ____________
- [ ] **Production healthy.** `https://codeclinicemr.com/login` and `https://api.codeclinicemr.com/health` return 200, and no other deploy is running.
- [ ] **Release window:** outside clinic hours (before 08:00 or after 19:00 Kampala). Merging starts the deploy immediately.

## B. Release

```bash
HEAD_SHA=$(gh pr view 435 --json headRefOid --jq .headRefOid)
gh pr ready 435
gh variable set STAGE1_RELEASE_APPROVED_SHA --body "$HEAD_SHA"
gh pr merge 435 --merge --match-head-commit "$HEAD_SHA"
```

`STAGE1_RELEASE_APPROVED_SHA` names the reviewed PR head. The deploy gate accepts the merged result only if its code is byte-identical to that commit.

## C. Watch the "Deploy to Production" run

- **classify:** `STAGE1_GUARD=APPROVED_IDENTICAL_TREE`. Anything else stops the release safely; nothing is deployed.
- **migrate-database:** `Private backup verified: … bytes`, then `Migration verification passed:` listing exactly
  `20261026102000_treatment_stage1_coordination, 20261130130000_treatment_followup_audit_retention, 20261130140000_treatment_deferred_contact`.
- **deploy-api / deploy-web:** success, with smoke tests passing.

## D. After release

- [ ] Remove the approval marker: `gh variable delete STAGE1_RELEASE_APPROVED_SHA`
- [ ] Run the operator `readonly-evidence` on the new `main` SHA and confirm the ledger lists the three Stage 1 migrations and the reconciliation shows the new Stage 1 counts. Pick the SHA with `git rev-parse origin/main`; it is accepted because its `scripts/deploy` matches the approved version.
- [ ] As an Administrator, open **CRM → Treatment Follow-up**: the workspace loads, historical cases sit in *Historical review*, and nothing has been activated automatically.
- [ ] Check that the existing Treatment Pipeline, Overview and patient treatment plans work as before.
- [ ] Record in the release evidence: release time, deploy run link, backup size, and who approved.

No patient messages are sent by this release. Declined, deferred and clinically held patients are excluded from automated treatment messages.

## E. If something goes wrong

- **Deploy stops at classify or before migration:** production is unchanged. Investigate, then re-run.
- **Migration fails:** the gate stops before deploying the app, and the fresh backup stays on the server (`/root/codeclinic-migration.*`). Do **not** restore over production without a separate, approved decision. Follow the recovery decision tree in `treatment-stage1-production-runbook.md`.
- **App problem after deploy:** redeploy the previous app release through the existing scripts (`deploy-web.sh` / `deploy-api.sh`). The new database columns and table are additive, and the rehearsal verifies the previous version still works with them. Leave the schema in place and never drop the history table.
