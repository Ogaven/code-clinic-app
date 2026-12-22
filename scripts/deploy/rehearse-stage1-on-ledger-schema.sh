#!/usr/bin/env bash
# Disposable-database rehearsal of the three Stage 1 treatment migrations on
# top of the schema that the production migration ledger currently verifies.
#
# Evidence basis (issue #462): every production deploy runs
# scripts/deploy/production-migrations.cjs, which verifies the live ledger has
# a finished historical `0_init` baseline plus every checked-in migration on
# `main` with matching checksums ("Database migration ledger verified; no
# pending migrations"). The legacy chain cannot replay from an empty database
# because `0_init` exists only in the production ledger, so this script builds
# the schema those applied migrations describe from `main`'s schema.prisma.
#
# This proves the Stage 1 SQL transforms the ledger-level schema into exactly
# this branch's schema.prisma (zero drift). It is NOT a substitute for the
# operator rehearsal on a restored production backup
# (scripts/deploy/rehearse-treatment-stage1.sh), which also detects any
# undeclared production drift.
#
# Usage: REHEARSAL_DATABASE_URL=postgresql://...localhost.../<disposable_db> \
#          bash scripts/deploy/rehearse-stage1-on-ledger-schema.sh [BASE_REF]
# BASE_REF defaults to origin/main. Refuses non-local hosts.
set -euo pipefail

url=${REHEARSAL_DATABASE_URL:?Set REHEARSAL_DATABASE_URL to a disposable local database}
base_ref=${1:-d3a6ce4b1010b04debe783988793937f15f160e7}
[[ $url =~ ^postgres(ql)?://[^@/]*@?(localhost|127\.0\.0\.1)(:[0-9]+)?/[A-Za-z0-9_]+(\?.*)?$ ]] || {
  echo 'Refusing: REHEARSAL_DATABASE_URL must point at localhost' >&2; exit 1; }
db=${url##*/}; db=${db%%\?*}
[[ $db =~ (rehearsal|_ci|_test|disposable) ]] || { echo 'Refusing: database name must mark it disposable' >&2; exit 1; }

repo=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
migrations="$repo/packages/database/prisma/migrations"
stage1=(
  20261026102000_treatment_stage1_coordination
  20261130130000_treatment_followup_audit_retention
  20261130140000_treatment_deferred_contact
  20261201120000_intelligent_notifications
  20261219160000_conversation_classification
  20261219210000_recover_verified_acquisition
  20261221090000_intelligent_treatment_scheduling
)
prisma() { (cd "$repo/packages/database" && pnpm exec prisma "$@"); }
psqlx() { psql "$url" -X -q -v ON_ERROR_STOP=1 "$@"; }

# 1. The ledger-verified base must not already contain any Stage 1 migration.
for m in "${stage1[@]}"; do
  if git -C "$repo" cat-file -e "$base_ref:packages/database/prisma/migrations/$m/migration.sql" 2>/dev/null; then
    echo "Base $base_ref already contains $m; nothing to rehearse" >&2; exit 1
  fi
done
git -C "$repo" show "$base_ref:packages/database/prisma/schema.prisma" > "$work/base.prisma"
printf 'BASE_REF=%s BASE_SHA=%s\n' "$base_ref" "$(git -C "$repo" rev-parse "$base_ref")"

# 2. Fresh disposable schema at the ledger-verified level.
psqlx -c 'DROP SCHEMA IF EXISTS public CASCADE' -c 'CREATE SCHEMA public' -c 'CREATE EXTENSION IF NOT EXISTS vector'
prisma migrate diff --from-empty --to-schema-datamodel "$work/base.prisma" --script > "$work/base.sql"
psqlx -1 -f "$work/base.sql"

# 3. Representative synthetic pre-existing rows (no real patient data).
psqlx -f "$repo/scripts/deploy/fixtures/stage1-rehearsal-synthetic-rows.sql"
# Historical conversational acquisition rows must not be treated as verified;
# actual manual entries retain their explicitly entered acquisition status.
psqlx -c "INSERT INTO leads (id, source, status, stage, \"updatedAt\") VALUES ('rehearsal-chat-lead','WHATSAPP','CONVERTED','CONVERTED',now()), ('rehearsal-manual-lead','WALKIN','NEW','NEW',now())"

psqlx -f "$repo/scripts/deploy/fixtures/acquisition-recovery-synthetic.sql"

# 4. Apply Stage 1 exactly as production does: production-migrations.cjs runs
# `prisma migrate deploy` against a ledger holding the historical 0_init plus
# every main migration. Reproduce that ledger shape in this DISPOSABLE database
# (0_init gets a placeholder checksum: it is absent locally, as on the server).
psqlx -c 'CREATE TABLE "_prisma_migrations" (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL,
  finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz,
  started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)'
psqlx -c "INSERT INTO _prisma_migrations VALUES (md5('0_init'), repeat('0', 64), now(), '0_init', NULL, NULL, now(), 1)"
for m in $(git -C "$repo" ls-tree --name-only "$base_ref" packages/database/prisma/migrations/ | xargs -n1 basename | grep -v '\.toml$'); do
  sum=$(git -C "$repo" show "$base_ref:packages/database/prisma/migrations/$m/migration.sql" | shasum -a 256 | cut -d' ' -f1)
  psqlx -c "INSERT INTO _prisma_migrations VALUES (md5('$m'), '$sum', now(), '$m', NULL, NULL, now(), 1)"
done
psqlx -Atc "SELECT json_agg(m ORDER BY id) FROM _prisma_migrations m" > "$work/ledger-before.json"
for m in "${stage1[@]}"; do
  printf 'PENDING %s sha256=%s\n' "$m" "$(shasum -a 256 "$migrations/$m/migration.sql" | cut -d' ' -f1)"
  # Must be byte-identical to the deploy gate's allow-list entry.
  node -e 'const [a,f,n]=process.argv.slice(1);const fs=require("fs");if(JSON.parse(fs.readFileSync(a,"utf8"))[n]!==fs.readFileSync(f,"utf8"))process.exit(1)' \
    "$repo/scripts/deploy/approved-migrations.json" "$migrations/$m/migration.sql" "$m" ||
    { echo "$m is not in approved-migrations.json with identical content" >&2; exit 1; }
done
(cd "$repo/packages/database" && DATABASE_URL="$url" pnpm exec prisma migrate deploy --schema prisma/schema.prisma) > "$work/deploy.log" 2>&1 ||
  { cat "$work/deploy.log" >&2; exit 1; }
added=$(psqlx -Atc "SELECT string_agg(migration_name, ',' ORDER BY migration_name) FROM _prisma_migrations
  WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND migration_name LIKE '20261%' AND id NOT IN (
  SELECT x->>'id' FROM json_array_elements('$(cat "$work/ledger-before.json")'::json) x)")
[[ $added == "$(IFS=,; echo "${stage1[*]}")" ]] || { echo "Unexpected ledger additions: $added" >&2; exit 1; }
[[ $(psqlx -Atc "SELECT json_agg(m ORDER BY id) FROM _prisma_migrations m WHERE id IN (
  SELECT x->>'id' FROM json_array_elements('$(cat "$work/ledger-before.json")'::json) x)") == "$(cat "$work/ledger-before.json")" ]] ||
  { echo 'Existing ledger rows changed' >&2; exit 1; }
echo 'PRISMA_DEPLOY_PATH=PASS (approved allow-list, exact reviewed ledger additions, existing ledger unchanged)'

# 5. Zero drift: resulting database must equal this branch's schema.prisma.
if ! prisma migrate diff --from-url "$url" --to-schema-datamodel "$repo/packages/database/prisma/schema.prisma" --exit-code > "$work/drift.txt" 2>&1; then
  echo 'DRIFT between migrated database and schema.prisma:' >&2; cat "$work/drift.txt" >&2; exit 1
fi
echo 'DRIFT_CHECK=PASS (migrated database matches schema.prisma)'

# 6. Existing rows preserved, defaults applied, no data invented.
psqlx -At <<'SQL'
DO $$ BEGIN
  IF (SELECT count(*) FROM treatment_plans WHERE id LIKE 'rehearsal-%') <> 3 THEN RAISE EXCEPTION 'pre-existing plans changed'; END IF;
  IF EXISTS (SELECT 1 FROM treatment_plans WHERE id LIKE 'rehearsal-%' AND ("patientDecision" IS NOT NULL OR "coordinatorId" IS NOT NULL
      OR "nextAction" IS NOT NULL OR "decisionReason" IS NOT NULL OR "deferredContactAt" IS NOT NULL OR "clinicalReviewRequired")) THEN
    RAISE EXCEPTION 'migration fabricated coordination data on historical rows';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM leads WHERE id='rehearsal-chat-lead' AND "acquisitionCategory"='PENDING' AND status='CONVERTED' AND stage='CONVERTED') THEN RAISE EXCEPTION 'Unverified historical chat lead was not withheld or history changed'; END IF;
  IF NOT EXISTS (SELECT 1 FROM leads WHERE id='rehearsal-manual-lead' AND "acquisitionCategory"='NEW_PATIENT') THEN RAISE EXCEPTION 'Manual acquisition record was not preserved'; END IF;
  IF NOT EXISTS (SELECT 1 FROM leads WHERE id='recovery-verified' AND "acquisitionCategory"='NEW_PATIENT' AND status='CONVERTED') THEN RAISE EXCEPTION 'Verified acquisition not recovered'; END IF;
  IF NOT EXISTS (SELECT 1 FROM leads WHERE id='recovery-existing' AND "acquisitionCategory"='PENDING') THEN RAISE EXCEPTION 'Existing patient incorrectly recovered'; END IF;
  IF NOT EXISTS (SELECT 1 FROM audit_logs WHERE "resourceId"='recovery-verified' AND metadata LIKE '%historical_staff_verified_booking_and_new_registration%') THEN RAISE EXCEPTION 'Recovery audit missing'; END IF;
  IF (SELECT count(*) FROM treatment_follow_up_events) <> 0 THEN RAISE EXCEPTION 'migration fabricated history events'; END IF;
END $$;
SQL
echo 'HISTORICAL_ROWS_CHECK=PASS (no fabricated decisions or events)'

# 7. Rollback compatibility: the previous application's schema must still be a
# subset (only Stage 1 additions differ), so an app-only rollback stays safe.
prisma migrate diff --from-schema-datamodel "$work/base.prisma" --to-url "$url" --script > "$work/rollback.sql"
if grep -Eiq '^\s*(DROP TABLE|ALTER TABLE .* DROP COLUMN|ALTER TABLE .* ALTER COLUMN)' "$work/rollback.sql"; then
  echo 'Stage 1 changed or removed a pre-existing object:' >&2; cat "$work/rollback.sql" >&2; exit 1
fi
echo 'ROLLBACK_COMPATIBILITY=PASS (previous release schema is a strict subset)'
echo 'STAGE1_LEDGER_SCHEMA_REHEARSAL=PASS'
