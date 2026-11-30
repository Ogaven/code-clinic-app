#!/usr/bin/env bash
# Stage 1 release guard (PR #435, issue #462). Called by deploy.yml's classify
# step with: stage1-release-guard.sh PREVIOUS_API_SHA TARGET_SHA
# and the repository variable STAGE1_RELEASE_APPROVED_SHA in the environment.
#
# If the Stage 1 migrations or the automatic-migration allow-list differ
# between the deployed API and the target, the target must be approved.
# Approval = the reviewed commit SHA. Because GitHub merges create a NEW commit
# (merge, squash or rebase), an exact SHA match is impossible to set in
# advance. Instead the target's complete source tree must be byte-identical to
# the reviewed commit's tree: nothing unreviewed can ride along, whichever
# merge strategy is used. An exact SHA match is also accepted.
set -euo pipefail
prev=${1:?previous API SHA required}
target=${2:?target SHA required}
approved=${STAGE1_RELEASE_APPROVED_SHA:-}
guarded=(
  packages/database/prisma/migrations/20261026102000_treatment_stage1_coordination/migration.sql
  packages/database/prisma/migrations/20261130130000_treatment_followup_audit_retention/migration.sql
  packages/database/prisma/migrations/20261130140000_treatment_deferred_contact/migration.sql
)
if git diff --quiet "$prev" "$target" -- "${guarded[@]}"; then
  echo "STAGE1_GUARD=NOT_APPLICABLE"; exit 0
fi
block() { echo "::error::Stage 1 release blocked: $1. Set STAGE1_RELEASE_APPROVED_SHA to the reviewed PR head commit ONLY after verified backup, restore rehearsal and clinical release approval (PR #435, issue #462)."; exit 1; }
[[ $approved =~ ^[0-9a-f]{40}$ ]] || block 'no valid approval SHA'
git cat-file -e "$approved^{commit}" 2>/dev/null || block 'approved commit not found in repository history'
if [[ $approved == "$target" ]]; then
  echo "STAGE1_GUARD=APPROVED_EXACT_SHA"; exit 0
fi
[[ $(git rev-parse "$approved^{tree}") == "$(git rev-parse "$target^{tree}")" ]] ||
  block 'target content differs from the reviewed commit (main changed after review, or unreviewed changes were merged)'
echo "STAGE1_GUARD=APPROVED_IDENTICAL_TREE"
