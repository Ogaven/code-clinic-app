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
base_ref=${1:-origin/main}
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

# 4. Apply the exact checked-in Stage 1 SQL in ledger order, as the operator would.
for m in "${stage1[@]}"; do
  f="$migrations/$m/migration.sql"
  printf 'APPLY %s sha256=%s\n' "$m" "$(shasum -a 256 "$f" | cut -d' ' -f1)"
  if [[ $m == 20261130130000_treatment_followup_audit_retention ]]; then psqlx -f "$f"; else psqlx -1 -f "$f"; fi
done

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
