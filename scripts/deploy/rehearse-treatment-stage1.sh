#!/usr/bin/env bash
# Runs exclusively against a locally restored, disposable backup.
set -euo pipefail

expected_schema_sha=${1:?Usage: rehearse-treatment-stage1.sh EXPECTED_PRODUCTION_SCHEMA_SHA256}
[[ $expected_schema_sha =~ ^[0-9a-f]{64}$ ]] || { echo 'Invalid source schema fingerprint' >&2; exit 1; }
[[ -z ${PGSERVICE:-} && -z ${PGHOSTADDR:-} && -z ${PGOPTIONS:-} ]] || {
  echo 'Unset PGSERVICE, PGHOSTADDR and PGOPTIONS for this local rehearsal' >&2; exit 1;
}
[[ ${PGHOST:-} == /* ]] || { echo 'PGHOST must point to the isolated local PostgreSQL Unix socket' >&2; exit 1; }
export PGDATABASE=codeclinic_stage1_rehearsal
repo=$(cd "$(dirname "$0")/../.." && pwd)
sql="packages/database/prisma/migrations"
psql=(psql -X -v ON_ERROR_STOP=1)
target=$("${psql[@]}" -Atc "SELECT current_database() || ':' || (inet_server_addr() IS NULL)::text")
[[ $target == codeclinic_stage1_rehearsal:true ]] || { echo 'Unexpected restore target' >&2; exit 1; }

# Use the identical pg_dump binary and filter for the source and restored schema.
schema_sha=$(pg_dump --schema-only --no-owner --no-privileges |
  sed -E '/^\\(un)?restrict[[:space:]]/d' | sha256sum | cut -d' ' -f1)
[[ $schema_sha == "$expected_schema_sha" ]] || { echo 'Restore schema differs from the verified source' >&2; exit 1; }
printf 'RESTORE_SCHEMA_SHA256=%s\n' "$schema_sha"

ready=$("${psql[@]}" -Atc "SELECT count(*) = 0 AND EXISTS (
  SELECT 1 FROM public._prisma_migrations WHERE migration_name = '0_init'
    AND finished_at IS NOT NULL AND rolled_back_at IS NULL
) FROM public._prisma_migrations WHERE
  (finished_at IS NULL AND rolled_back_at IS NULL) OR
  (rolled_back_at IS NULL AND migration_name IN (
    '20261026102000_treatment_stage1_coordination',
    '20261130130000_treatment_followup_audit_retention',
    '20261130140000_treatment_deferred_contact'
  ))")
[[ $ready == t ]] || { echo 'Restore migration ledger requires review' >&2; exit 1; }

cd "$repo"
"${psql[@]}" -f scripts/deploy/treatment-stage1-readonly-preflight.sql
"${psql[@]}" -f scripts/deploy/treatment-followup-readonly-counts.sql
for migration in \
  20261026102000_treatment_stage1_coordination \
  20261130130000_treatment_followup_audit_retention \
  20261130140000_treatment_deferred_contact; do
  sha256sum "$sql/$migration/migration.sql"
  # The retention migration owns its transaction. Each other migration is applied atomically.
  if [[ $migration == 20261130130000_treatment_followup_audit_retention ]]; then
    "${psql[@]}" -f "$sql/$migration/migration.sql"
  else
    "${psql[@]}" -1 -f "$sql/$migration/migration.sql"
  fi
done
"${psql[@]}" -f scripts/deploy/treatment-followup-readonly-counts.sql
echo 'STAGE1_SQL_REHEARSAL=PASS'
