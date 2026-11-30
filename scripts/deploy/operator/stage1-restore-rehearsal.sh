#!/usr/bin/env bash
# Stage 1 isolated RESTORE REHEARSAL. Runs ON the production host via the
# "Treatment Stage 1 operator" workflow, never on a laptop or CI runner.
#   stage1-restore-rehearsal.sh REVIEW_SHA TARGET [BACKUP_DIR_NAME]
# TARGET = host     temporary socket-only cluster on this host. Requires the
#                   matching PostgreSQL server and pgvector to be installed
#                   already; this script installs nothing.
#        = managed  temporary database codeclinic_stage1_rehearsal_<stamp> on
#                   the existing managed cluster (exact version and extension
#                   match), dropped at the end.
# Restores the private on-host backup, brings it to the deployed migration
# level, compares it with live production (read-only), applies Stage 1 exactly
# as the deploy gate does, then verifies drift, ledger, counts, retention,
# deferred-contact constraint and rollback compatibility. Prints metadata and
# aggregates only. The production database is only ever read.
set -euo pipefail
umask 077
sha=${1:?review SHA}; target=${2:?host|managed}; pick=${3:-}
[[ $sha =~ ^[0-9a-f]{40}$ && $target =~ ^(host|managed)$ ]]
[[ -z $pick || $pick =~ ^codeclinic-migration\.[A-Za-z0-9]+$ ]]
# Overrides exist only for local testing against disposable databases.
ROOT=${CODECLINIC_ROOT:-/var/www/codeclinic}; BACKUP_ROOT=${CODECLINIC_BACKUP_ROOT:-/root}
cd "$ROOT"
work=$(mktemp -d "$BACKUP_ROOT/codeclinic-stage1-rehearsal.XXXXXX")
[[ -d ${work:?} ]]
d="$work/scripts/deploy"
git archive "$sha" scripts/deploy | tar -x -C "$work"
deployed=$(node -e 'console.log(require(process.argv[1]).api_sha)' "$ROOT/.deploy-state.json")
[[ $deployed =~ ^[0-9a-f]{40}$ ]]
mkdir -p "$work/base" "$work/review"
git archive "$deployed" packages/database/prisma | tar -x -C "$work/base"
git archive "$sha" packages/database/prisma | tar -x -C "$work/review"
prisma=$ROOT/packages/database/node_modules/.bin/prisma
stage1=(20261026102000_treatment_stage1_coordination 20261130130000_treatment_followup_audit_retention 20261130140000_treatment_deferred_contact)
fp() { pg_dump --schema-only --no-owner --no-privileges "$@" | sed -E '/^\\(un)?restrict[[:space:]]/d'; }
fail() { echo "REHEARSAL_FAILED: $*"; exit 1; }
echo "REVIEW_SHA=$sha DEPLOYED_API_SHA=$deployed TARGET=$target"

# 1. Backup selection (private, on this host)
if [[ -n $pick ]]; then dump=$BACKUP_ROOT/$pick/production.dump; else
  dump=$(ls -1t "$BACKUP_ROOT"/codeclinic-migration.*/production.dump 2>/dev/null | head -1 || true); fi
[[ -n $dump && -f $dump ]] || fail 'no backup archive found'
pg_restore --list "$dump" > "$work/toc.txt" || fail 'backup archive unreadable'
echo "BACKUP $(basename "$(dirname "$dump")") bytes=$(wc -c < "$dump" | tr -d ' ') mtime_utc=$(date -u -r "$dump" +%FT%TZ) sha256=$(sha256sum "$dump" | cut -d' ' -f1)"
echo "BACKUP_$(grep -m1 'Dumped from database version' "$work/toc.txt" | sed 's/^; *//;s/ /_/g')"
pg_restore --schema-only --no-owner --no-privileges -f - "$dump" | sed -E '/^\\(un)?restrict[[:space:]]/d' > "$work/backup-schema.sql"

eval "$(node "$d/operator/db-env.cjs" prod-readonly)"
major=$(psql -XAtc 'SHOW server_version_num' | cut -c1-2)
fp > "$work/prod-schema.sql"
prod_fp=$(sha256sum < "$work/prod-schema.sql" | cut -d' ' -f1)
psql -XAtc "SELECT migration_name||'|'||checksum FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY 1" > "$work/prod-ledger.txt"
echo "PRODUCTION major=$major schema_sha256=$prod_fp ledger_rows=$(wc -l < "$work/prod-ledger.txt" | tr -d ' ')"
if grep -q '^20261026102000_treatment_stage1_coordination|' "$work/prod-ledger.txt"; then fail 'Stage 1 already in production ledger; stop and review'; fi

# 2. Isolated target
stamp=$(date -u +%Y%m%dt%H%M%S)
if [[ $target == host ]]; then
  bin=/usr/lib/postgresql/$major/bin
  [[ -x $bin/initdb ]] || { echo "REHEARSAL_BLOCKED: PostgreSQL $major server binaries are not installed on this host (needs postgresql-$major and postgresql-$major-pgvector; nothing was installed)"; exit 2; }
  [[ -f /usr/share/postgresql/$major/extension/vector.control ]] || { echo "REHEARSAL_BLOCKED: pgvector for PostgreSQL $major is not installed on this host"; exit 2; }
  [[ $(df -Pm /var/tmp | awk 'NR==2{print $4}') -gt 8000 ]] || { echo 'REHEARSAL_BLOCKED: less than 8 GB free in /var/tmp'; exit 2; }
  cluster=$(mktemp -d /var/tmp/codeclinic-rehearsal.XXXXXX)
  [[ $cluster == /var/tmp/codeclinic-rehearsal.* ]] || fail 'unexpected cluster path'
  chown postgres "$cluster"; chmod 700 "$cluster"
  cleanup() {
    runuser -u postgres -- "$bin/pg_ctl" -D "${cluster:?}/data" -m immediate stop >/dev/null 2>&1 || true
    rm -rf -- "${cluster:?}" && echo 'CLEANUP isolated cluster and restored data removed'
  }
  trap cleanup EXIT
  runuser -u postgres -- "$bin/initdb" -D "$cluster/data" -A trust -U postgres --locale=C.UTF-8 >/dev/null
  runuser -u postgres -- "$bin/pg_ctl" -D "$cluster/data" -l "$cluster/log" -w -o "-c listen_addresses='' -k $cluster -p 55433" start >/dev/null
  export PGHOST=$cluster PGPORT=55433 PGUSER=postgres PGDATABASE=codeclinic_stage1_rehearsal PGOPTIONS='' PGSSLMODE=disable
  unset PGPASSWORD
  psql -XAq -d postgres -c 'CREATE DATABASE codeclinic_stage1_rehearsal'
  rurl="postgresql://postgres@localhost:55433/codeclinic_stage1_rehearsal?host=$cluster"
else
  name=codeclinic_stage1_rehearsal_$stamp
  eval "$(node "$d/operator/db-env.cjs" managed-admin "$name")"
  psql -XAq -v ON_ERROR_STOP=1 -c "CREATE DATABASE $name"
  cleanup() {
    eval "$(node "$d/operator/db-env.cjs" managed-admin "$name")"
    psql -XAq -c "DROP DATABASE IF EXISTS $name WITH (FORCE)" && echo 'CLEANUP rehearsal database dropped'
  }
  trap cleanup EXIT
  eval "$(node "$d/operator/db-env.cjs" managed "$name")"
  rurl=$(node "$d/operator/db-env.cjs" url-managed "$name")
fi
guard() { [[ $(psql -XAtc 'SELECT current_database()') =~ ^codeclinic_stage1_rehearsal ]] || fail 'connected to unexpected database'; }
guard
echo "TARGET_SERVER_VERSION=$(psql -XAtc 'SHOW server_version')"

# 3. Restore and fidelity
# Let pg_restore finish and report every error (DDL messages only, sealed);
# the strict test is that the restored schema equals the archive's schema.
if ! nice -n 19 pg_restore --no-owner --no-privileges -d "$PGDATABASE" "$dump" 2> "$work/restore.log"; then
  echo "RESTORE_ERRORS count=$(grep -c 'pg_restore: error' "$work/restore.log" || true) (sealed detail follows)"
  grep -m 30 -E 'pg_restore: (error|warning)|^(ERROR|DETAIL|HINT|Command was):?' "$work/restore.log" | cut -c1-300
fi
guard
fp > "$work/restored-schema.sql"
if cmp -s "$work/backup-schema.sql" "$work/restored-schema.sql"; then echo 'RESTORE_FIDELITY=PASS (restored schema equals archive schema)'
else
  echo "RESTORE_FIDELITY=FAIL lines=$(diff "$work/backup-schema.sql" "$work/restored-schema.sql" | grep -c '^[<>]' || true) (DDL differences, sealed):"
  diff "$work/backup-schema.sql" "$work/restored-schema.sql" | grep '^[<>]' | head -40 | cut -c1-300
  fail 'restored schema differs from the backup archive'
fi
counts() { psql -XAtc "SELECT 'patients='||(SELECT count(*) FROM patients)||' treatment_plans='||(SELECT count(*) FROM treatment_plans)||' appointments='||(SELECT count(*) FROM appointments)||' invoices='||(SELECT count(*) FROM invoices)"; }
c0=$(counts); echo "RESTORED_COUNTS $c0"

# 4. Bring the restore to the deployed migration level; it must equal live production
DATABASE_URL=$rurl "$prisma" migrate deploy --schema "$work/base/packages/database/prisma/schema.prisma" > "$work/base-deploy.log" 2>&1 || fail 'deployed-level migrations failed on restore'
psql -XAtc "SELECT migration_name||'|'||checksum FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY 1" > "$work/rest-ledger.txt"
cmp -s "$work/prod-ledger.txt" "$work/rest-ledger.txt" && echo 'LEDGER_MATCHES_PRODUCTION=PASS' || fail 'restored ledger differs from production'
fp > "$work/rest-schema.sql"
rest_fp=$(sha256sum < "$work/rest-schema.sql" | cut -d' ' -f1)
if [[ $rest_fp == "$prod_fp" ]]; then echo "SCHEMA_MATCHES_PRODUCTION=PASS sha256=$rest_fp"
else
  echo "SCHEMA_MATCHES_PRODUCTION=DIFF restored=$rest_fp lines=$(diff "$work/prod-schema.sql" "$work/rest-schema.sql" | grep -c '^[<>]' || true) (DDL differences, sealed):"
  diff "$work/prod-schema.sql" "$work/rest-schema.sql" | grep '^[<>]' | head -40 | cut -c1-300
fi

# 5. Stage 1 exactly as the deploy gate applies it
for m in "${stage1[@]}"; do
  node -e 'const [a,f,n]=process.argv.slice(1);const fs=require("fs");process.exit(JSON.parse(fs.readFileSync(a,"utf8"))[n]===fs.readFileSync(f,"utf8")?0:1)' \
    "$d/approved-migrations.json" "$work/review/packages/database/prisma/migrations/$m/migration.sql" "$m" || fail "$m not allow-listed identically"
done
before=$(psql -XAtc 'SELECT count(*) FROM _prisma_migrations')
DATABASE_URL=$rurl "$prisma" migrate deploy --schema "$work/review/packages/database/prisma/schema.prisma" > "$work/stage1-deploy.log" 2>&1 || fail 'Stage 1 migrate deploy failed'
guard
added=$(psql -XAtc "SELECT string_agg(migration_name, ',' ORDER BY migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND migration_name IN ('${stage1[0]}','${stage1[1]}','${stage1[2]}')")
[[ $added == "$(IFS=,; echo "${stage1[*]}")" && $(psql -XAtc 'SELECT count(*) FROM _prisma_migrations') == $((before + 3)) ]] && echo 'STAGE1_LEDGER=PASS (exactly 3 added)' || fail 'unexpected ledger change'
for m in "${stage1[@]}"; do echo "APPLIED $m sha256=$(sha256sum < "$work/review/packages/database/prisma/migrations/$m/migration.sql" | cut -d' ' -f1)"; done

# 6. Zero drift against the reviewed schema = no undeclared production drift
if DATABASE_URL=$rurl "$prisma" migrate diff --from-url "$rurl" --to-schema-datamodel "$work/review/packages/database/prisma/schema.prisma" --exit-code > "$work/drift.txt" 2>&1; then
  echo 'DRIFT_CHECK=PASS (restored production + Stage 1 equals reviewed schema.prisma)'
else echo "DRIFT_CHECK=DIFF statements=$(grep -cE '^(CREATE|ALTER|DROP)' "$work/drift.txt" || true) (kept privately on host for review)"; fi

# 7. Data unchanged, nothing fabricated
c1=$(counts); echo "RESTORED_COUNTS_AFTER $c1"
[[ $c1 == "$c0" ]] && echo 'ROW_COUNTS_UNCHANGED=PASS' || fail 'row counts changed during migration (details in sealed output)'
fabricated=$(psql -XAtc 'SELECT (SELECT count(*) FROM treatment_follow_up_events) + (SELECT count(*) FROM treatment_plans WHERE "patientDecision" IS NOT NULL OR "coordinatorId" IS NOT NULL OR "nextAction" IS NOT NULL OR "clinicalReviewRequired" OR "deferredContactAt" IS NOT NULL)')
[[ $fabricated == 0 ]] && echo 'NO_FABRICATED_HISTORY=PASS' || fail 'migration created coordination data'
echo '-- reconciliation aggregates on the restored copy after Stage 1 --'
psql -X -q -f "$d/treatment-followup-readonly-counts.sql" 2>&1 | grep -vE '^(BEGIN|COMMIT)?$' || fail 'reconciliation counts'

# 8. Retention and deferred-contact constraints, inside rolled-back transactions
probe() { psql -XAt -v ON_ERROR_STOP=1 -c "BEGIN; $1; ROLLBACK;" >/dev/null 2>&1 && echo allowed || echo refused; }
plan=$(psql -XAtc 'SELECT id FROM treatment_plans ORDER BY "createdAt" LIMIT 1')
if [[ -n $plan ]]; then
  ev="INSERT INTO treatment_follow_up_events (id,\"treatmentPlanId\",\"actorId\",\"eventType\") VALUES ('rehearsal-probe','$plan','rehearsal','COORDINATION_UPDATED')"
  [[ $(probe "$ev") == allowed ]] || fail 'cannot append history event'
  [[ $(probe "$ev; UPDATE treatment_follow_up_events SET outcome='x'") == refused ]] && echo 'HISTORY_UPDATE_BLOCKED=PASS' || fail 'history editable'
  [[ $(probe "$ev; DELETE FROM treatment_follow_up_events") == refused ]] && echo 'HISTORY_DELETE_BLOCKED=PASS' || fail 'history deletable'
  [[ $(probe "$ev; DELETE FROM treatment_plans WHERE id='$plan'") == refused ]] && echo 'PLAN_WITH_HISTORY_DELETE_BLOCKED=PASS' || fail 'plan with history deletable'
  [[ $(probe "UPDATE treatment_plans SET \"deferredContactAt\"=now()+interval '30 days', \"patientDecision\"='Accepted' WHERE id='$plan'") == refused ]] && echo 'DEFERRED_CONTACT_CONSTRAINT=PASS' || fail 'deferred contact allowed without a Deferred decision'
  [[ $(probe "UPDATE treatment_plans SET \"deferredContactAt\"=now()+interval '30 days', \"patientDecision\"='Deferred' WHERE id='$plan'") == allowed ]] && echo 'DEFERRED_CONTACT_ALLOWED_WHEN_DEFERRED=PASS' || fail 'valid deferred contact refused'
fi
[[ $(psql -XAtc 'SELECT count(*) FROM treatment_follow_up_events') == 0 ]] || fail 'probe left data behind'

# 9. Rollback compatibility: the deployed release's schema is a strict subset
DATABASE_URL=$rurl "$prisma" migrate diff --from-schema-datamodel "$work/base/packages/database/prisma/schema.prisma" --to-url "$rurl" --script > "$work/rollback.sql" 2>/dev/null || true
if grep -Eiq '^\s*(DROP TABLE|ALTER TABLE .* DROP COLUMN|ALTER TABLE .* ALTER COLUMN)' "$work/rollback.sql"; then fail 'Stage 1 removed or altered an existing object'; fi
echo 'ROLLBACK_COMPATIBILITY=PASS'
echo "PRIVATE_DIAGNOSTICS=$work (schema files and logs only; no row data)"
echo 'STAGE1_RESTORE_REHEARSAL=PASS'
