#!/usr/bin/env bash
# Stage 1 isolated RESTORE REHEARSAL. Runs ON the production host via the
# "Treatment Stage 1 operator" workflow, never on a laptop.
#   stage1-restore-rehearsal.sh REVIEW_SHA host [BACKUP_DIR_NAME]
# Restores the private on-host backup into a temporary, socket-only cluster on
# this host (matching major version; installs nothing), verifies the restore
# completely, brings it to the deployed migration level, requires it to equal
# live production, applies Stage 1 exactly as the deploy gate does, and checks
# drift, data, retention, the deferred-contact constraint and rollback
# compatibility. The cluster is always removed. Production is only read.
# Output is sealed by the workflow; only KEY=<fixed word> lines are public.
set -euo pipefail
umask 077
sha=${1:?review SHA}; target=${2:?target}; pick=${3:-}
[[ $sha =~ ^[0-9a-f]{40}$ ]]
[[ -z $pick || $pick =~ ^codeclinic-migration\.[A-Za-z0-9]+$ ]]
fail() { echo "REHEARSAL_FAILED: $*"; exit 1; }
[[ $target == host ]] || { echo 'REHEARSAL_BLOCKED: only the host target is supported (managed cluster connection headroom is insufficient)'; exit 2; }
# Overrides exist only for the GitHub Actions self-test.
ROOT=${CODECLINIC_ROOT:-/var/www/codeclinic}; BACKUP_ROOT=${CODECLINIC_BACKUP_ROOT:-/root}
HEALTH_URL=${CODECLINIC_HEALTH_URL:-https://codeclinicemr.com/login}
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
# DigitalOcean's managed PostgreSQL adds a vendor-only column option, pg_attver,
# that stock PostgreSQL rejects (it aborts the whole CREATE TABLE). Exactly this
# statement form is removed and counted; any other pg_attver use is not.
attver_re='^ALTER TABLE ONLY [^ ]+ ALTER COLUMN [^ ]+ SET \(pg_attver=[0-9]+\);$'
# DDL only: comment lines (dump headers with server build strings, TOC notes),
# blank lines and the vendor option above are dropped before any comparison.
ddl() { sed -E '/^\\(un)?restrict[[:space:]]/d; /^--/d; /^[[:space:]]*$/d' | { grep -vE "$attver_re" || true; }; }
fp() { pg_dump --schema-only --no-owner --no-privileges "$@" | ddl; }
health() {
  [[ $HEALTH_URL == skip ]] && { echo "PROD_HEALTH_$1=OK (skipped in self-test)"; return; }
  local c; c=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "$HEALTH_URL" || echo 000)
  [[ $c == 200 ]] && echo "PROD_HEALTH_$1=OK" || echo "PROD_HEALTH_$1=FAIL code=$c"
}
checks_failed=0
result() { if [[ $2 == PASS ]]; then echo "$1=PASS${3:+ $3}"; else echo "$1=FAIL${3:+ $3}"; checks_failed=1; fi; }
echo "REVIEW_SHA=$sha DEPLOYED_API_SHA=$deployed TARGET=$target"
health BEFORE
# Errors retained from earlier rehearsals on this host (sealed; DDL messages only).
for old in "$BACKUP_ROOT"/codeclinic-stage1-rehearsal.*/restore.log; do
  [[ -f $old && $old != "$work/restore.log" ]] || continue
  echo "PREVIOUS_RESTORE_LOG $(basename "$(dirname "$old")") mtime_utc=$(date -u -r "$old" +%FT%TZ) errors=$(grep -c 'pg_restore: error:' "$old" || true)"
  { grep -A2 -E 'pg_restore: error:' "$old" | grep -vE '^--$' | head -30 | cut -c1-300 || true; }
done

# 1. Backup archive and compatibility.
if [[ -n $pick ]]; then dump=$BACKUP_ROOT/$pick/production.dump; else
  dump=$(ls -1t "$BACKUP_ROOT"/codeclinic-migration.*/production.dump 2>/dev/null | head -1 || true); fi
[[ -n $dump && -f $dump ]] || fail 'no backup archive found'
pg_restore --list "$dump" > "$work/toc.txt" || fail 'backup archive unreadable'
dumped_from=$(grep -m1 'Dumped from database version' "$work/toc.txt" | sed -E 's/.*version: *//')
dumped_by=$(grep -m1 'Dumped by pg_dump version' "$work/toc.txt" | sed -E 's/.*version: *//')
echo "BACKUP $(basename "$(dirname "$dump")") bytes=$(wc -c < "$dump" | tr -d ' ') mtime_utc=$(date -u -r "$dump" +%FT%TZ) sha256=$(sha256sum "$dump" | cut -d' ' -f1)"
echo "BACKUP_VERSIONS dumped_from=$dumped_from dumped_by=$dumped_by restore_client=$(pg_restore --version | sed -E "s/^pg_restore \(PostgreSQL\) //")"
pg_restore --schema-only --no-owner --no-privileges -f - "$dump" | ddl > "$work/backup-schema.sql"
# Exact per-table row counts and sequence values, read from the archive itself.
pg_restore --data-only -f - "$dump" | awk -v c="$work/archive-counts.tsv" -v s="$work/archive-seqs.tsv" -v q="'" '
  /^COPY .* FROM stdin;$/ { t=$2; n=0; inside=1; next }
  inside && $0 == "\\." { print t "\t" n > c; inside=0; next }
  inside { n++; next }
  index($0, "SELECT pg_catalog.setval(") == 1 { v=substr($0, 26); sub(/\);$/, "", v); gsub(q, "", v); split(v, a, ", "); print a[1] "\t" a[2] "\t" a[3] > s }'
touch "$work/archive-counts.tsv" "$work/archive-seqs.tsv"
echo "ARCHIVE tables_with_data=$(wc -l < "$work/archive-counts.tsv" | tr -d ' ') rows=$(awk -F'\t' '{s+=$2} END{print s+0}' "$work/archive-counts.tsv") sequences=$(wc -l < "$work/archive-seqs.tsv" | tr -d ' ')"

# 2. Live production facts (read-only session).
eval "$(node "$d/operator/db-env.cjs" prod-readonly)"
major=$(psql -XAtc 'SHOW server_version_num' | cut -c1-2)
fp > "$work/prod-schema.sql"; prod_fp=$(sha256sum < "$work/prod-schema.sql" | cut -d' ' -f1)
psql -XAtc "SELECT migration_name||'|'||checksum FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY 1" > "$work/prod-ledger.txt"
psql -XAtc "SELECT extname||'@'||extversion FROM pg_extension ORDER BY 1" > "$work/prod-ext.txt"
echo "PRODUCTION major=$major schema_sha256=$prod_fp ledger_rows=$(wc -l < "$work/prod-ledger.txt" | tr -d ' ') extensions=$(paste -sd, "$work/prod-ext.txt")"
if grep -q "^${stage1[0]}|" "$work/prod-ledger.txt"; then fail 'Stage 1 already in production ledger; stop and review'; fi
[[ ${dumped_from%%.*} == "$major" ]] || fail "backup is from PostgreSQL ${dumped_from%%.*}, production runs $major"

# 3. Temporary, socket-only cluster on this host (nothing installed).
bin=/usr/lib/postgresql/$major/bin
[[ -x $bin/initdb ]] || { echo "REHEARSAL_BLOCKED: PostgreSQL $major server binaries are not installed on this host"; exit 2; }
[[ -f /usr/share/postgresql/$major/extension/vector.control ]] || { echo "REHEARSAL_BLOCKED: pgvector for PostgreSQL $major is not installed on this host"; exit 2; }
[[ $(df -Pm /var/tmp | awk 'NR==2{print $4}') -gt 8000 ]] || { echo 'REHEARSAL_BLOCKED: less than 8 GB free in /var/tmp'; exit 2; }
[[ $(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo) -gt 900 ]] || { echo 'REHEARSAL_BLOCKED: less than 900 MB RAM available'; exit 2; }
cluster=$(mktemp -d /var/tmp/codeclinic-rehearsal.XXXXXX)
[[ $cluster == /var/tmp/codeclinic-rehearsal.* ]] || fail 'unexpected cluster path'
chown postgres "$cluster"; chmod 700 "$cluster"
cleaned=no
cleanup() {
  [[ $cleaned == yes ]] && return
  runuser -u postgres -- "$bin/pg_ctl" -D "${cluster:?}/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf -- "${cluster:?}"; cleaned=yes
  if [[ ! -e $cluster ]] && ! pgrep -f -- "$cluster" >/dev/null; then echo 'CLEANUP_VERIFIED=PASS (temporary cluster and restored data removed)'; else echo 'CLEANUP_VERIFIED=FAIL'; fi
}
trap cleanup EXIT
runuser -u postgres -- "$bin/initdb" -D "$cluster/data" -A trust -U postgres --locale=C.UTF-8 >/dev/null
runuser -u postgres -- "$bin/pg_ctl" -D "$cluster/data" -l "$cluster/log" -w -o "-c listen_addresses='' -k $cluster -p 55433 -c shared_buffers=128MB -c maintenance_work_mem=128MB -c max_connections=20" start >/dev/null
export PGHOST=$cluster PGPORT=55433 PGUSER=postgres PGDATABASE=codeclinic_stage1_rehearsal PGOPTIONS='' PGSSLMODE=disable
unset PGPASSWORD
# The managed cluster's owner role, so objects that name it restore faithfully.
psql -XAq -d postgres -c 'CREATE ROLE doadmin NOLOGIN' -c 'CREATE DATABASE codeclinic_stage1_rehearsal'
rurl="postgresql://postgres@localhost:55433/codeclinic_stage1_rehearsal?host=$cluster"
guard() { [[ $(psql -XAtc 'SELECT current_database()') == codeclinic_stage1_rehearsal && $PGHOST == /var/tmp/codeclinic-rehearsal.* ]] || fail 'connected to unexpected database'; }
guard
echo "TARGET_SERVER_VERSION=$(psql -XAtc 'SHOW server_version')"

# 4. Restore, then verify it completely. Unknown restore errors are failures.
# Table definitions go through psql with only the vendor option removed; data,
# indexes and constraints are then restored by pg_restore. Errors from both count.
pg_restore --section=pre-data --no-owner --no-privileges -f "$work/pre-data.sql" "$dump"
vendor=$(grep -cE "$attver_re" "$work/pre-data.sql" || true)
grep -vE "$attver_re" "$work/pre-data.sql" > "$work/pre-data-restore.sql" || true
echo "VENDOR_COLUMN_OPTIONS_REMOVED pg_attver=$vendor"
nice -n 19 psql -X -q -v ON_ERROR_STOP=0 -f "$work/pre-data-restore.sql" > /dev/null 2> "$work/restore.log" || true
guard
nice -n 19 pg_restore --section=data --section=post-data --no-owner --no-privileges -d "$PGDATABASE" "$dump" 2>> "$work/restore.log" || true
guard
benign='schema "public" already exists'
grep -E 'pg_restore: error:|^psql:.*: ERROR:' "$work/restore.log" > "$work/restore-errors.txt" || true
unknown=$(grep -vF "$benign" "$work/restore-errors.txt" || true)
echo "RESTORE_ERRORS total=$(wc -l < "$work/restore-errors.txt" | tr -d ' ') unknown=$(grep -c . <<<"$unknown" || true)"
if [[ -n $unknown ]]; then
  echo '-- restore errors (sealed; DDL messages only) --'
  grep -A2 -E 'pg_restore: error:|^psql:.*: ERROR:' "$work/restore.log" | grep -vE '^--$|^CONTEXT: +COPY' | head -60 | cut -c1-300 || true
  result RESTORE_ERRORS_CLASSIFIED FAIL
else result RESTORE_ERRORS_CLASSIFIED PASS; fi
fp > "$work/restored-schema.sql"
if cmp -s "$work/backup-schema.sql" "$work/restored-schema.sql"; then result RESTORE_SCHEMA_FIDELITY PASS
else
  result RESTORE_SCHEMA_FIDELITY FAIL "(differences, sealed:)"
  diff "$work/backup-schema.sql" "$work/restored-schema.sql" | grep '^[<>]' | head -40 | cut -c1-300 || true
fi
data_bad=0
while IFS=$'\t' read -r tbl n; do
  got=$(psql -XAtc "SELECT count(*) FROM $tbl" 2>/dev/null || echo missing)
  [[ $got == "$n" ]] || { echo "DATA_MISMATCH $tbl archive=$n restored=$got"; data_bad=1; }
done < "$work/archive-counts.tsv"
[[ $data_bad == 0 ]] && result RESTORE_DATA_COMPLETE PASS "(every table's row count equals the archive)" || result RESTORE_DATA_COMPLETE FAIL
seq_bad=0
while IFS=$'\t' read -r sq v called; do
  got=$(psql -XAtc "SELECT last_value||' '||is_called FROM $sq" 2>/dev/null || echo missing)
  want="$v $called"   # boolean || text yields true/false, matching pg_dump's setval
  [[ $got == "$want" ]] || { echo "SEQUENCE_MISMATCH $sq archive=$want restored=$got"; seq_bad=1; }
done < "$work/archive-seqs.tsv"
[[ $seq_bad == 0 ]] && result RESTORE_SEQUENCES PASS || result RESTORE_SEQUENCES FAIL
[[ $(psql -XAtc "SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public' AND NOT c.convalidated") == 0 ]] &&
  result RESTORE_CONSTRAINTS_VALID PASS || result RESTORE_CONSTRAINTS_VALID FAIL
[[ $(psql -XAtc "SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT (i.indisvalid AND i.indisready)") == 0 ]] &&
  result RESTORE_INDEXES_VALID PASS || result RESTORE_INDEXES_VALID FAIL
psql -XAtc "SELECT extname||'@'||extversion FROM pg_extension ORDER BY 1" > "$work/rest-ext.txt"
echo "EXTENSIONS production=$(paste -sd, "$work/prod-ext.txt") restored=$(paste -sd, "$work/rest-ext.txt")"
[[ $(cut -d@ -f1 "$work/prod-ext.txt") == "$(cut -d@ -f1 "$work/rest-ext.txt")" ]] && result EXTENSIONS_MATCH PASS || result EXTENSIONS_MATCH FAIL
[[ $checks_failed == 0 ]] || fail 'restore verification failed (details above)'
result RESTORE_VERIFIED PASS
counts() { psql -XAtc "SELECT string_agg(format('%s=%s', relname, n_live), ' ' ORDER BY relname) FROM (SELECT c.relname, (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text AS n_live FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND c.relname <> '_prisma_migrations') t"; }
c0=$(counts)

# 5. Bring the restore to the deployed migration level; it must equal production.
DATABASE_URL=$rurl "$prisma" migrate deploy --schema "$work/base/packages/database/prisma/schema.prisma" > "$work/base-deploy.log" 2>&1 || { tail -20 "$work/base-deploy.log"; fail 'deployed-level migrations failed on restore'; }
psql -XAtc "SELECT migration_name||'|'||checksum FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY 1" > "$work/rest-ledger.txt"
if cmp -s "$work/prod-ledger.txt" "$work/rest-ledger.txt"; then result LEDGER_MATCHES_PRODUCTION PASS
else result LEDGER_MATCHES_PRODUCTION FAIL; { diff "$work/prod-ledger.txt" "$work/rest-ledger.txt" | head -20 || true; }; fail 'restored migration ledger differs from production'; fi
fp > "$work/rest-schema.sql"; rest_fp=$(sha256sum < "$work/rest-schema.sql" | cut -d' ' -f1)
if [[ $rest_fp == "$prod_fp" ]]; then result SCHEMA_MATCHES_PRODUCTION PASS "sha256=$rest_fp"
else
  result SCHEMA_MATCHES_PRODUCTION FAIL "(differences, sealed:)"
  diff "$work/prod-schema.sql" "$work/rest-schema.sql" | grep '^[<>]' | head -40 | cut -c1-300 || true
  fail 'restored schema at the deployed level differs from production'
fi

# 6. Stage 1 exactly as the deploy gate applies it.
for m in "${stage1[@]}"; do
  node -e 'const [a,f,n]=process.argv.slice(1);const fs=require("fs");process.exit(JSON.parse(fs.readFileSync(a,"utf8"))[n]===fs.readFileSync(f,"utf8")?0:1)' \
    "$d/approved-migrations.json" "$work/review/packages/database/prisma/migrations/$m/migration.sql" "$m" || fail "$m not allow-listed identically"
done
before=$(psql -XAtc 'SELECT count(*) FROM _prisma_migrations')
DATABASE_URL=$rurl "$prisma" migrate deploy --schema "$work/review/packages/database/prisma/schema.prisma" > "$work/stage1-deploy.log" 2>&1 || { tail -20 "$work/stage1-deploy.log"; fail 'Stage 1 migrate deploy failed'; }
guard
added=$(psql -XAtc "SELECT string_agg(migration_name, ',' ORDER BY migration_name) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL AND migration_name IN ('${stage1[0]}','${stage1[1]}','${stage1[2]}')")
if [[ $added == "$(IFS=,; echo "${stage1[*]}")" && $(psql -XAtc 'SELECT count(*) FROM _prisma_migrations') == $((before + 3)) ]]; then result STAGE1_LEDGER PASS "(exactly 3 added)"; else fail 'unexpected ledger change'; fi
for m in "${stage1[@]}"; do echo "APPLIED $m sha256=$(sha256sum < "$work/review/packages/database/prisma/migrations/$m/migration.sql" | cut -d' ' -f1)"; done
if DATABASE_URL=$rurl "$prisma" migrate diff --from-url "$rurl" --to-schema-datamodel "$work/review/packages/database/prisma/schema.prisma" --exit-code > "$work/drift.txt" 2>&1; then
  result DRIFT_CHECK PASS "(restored production + Stage 1 equals reviewed schema.prisma)"
else result DRIFT_CHECK FAIL "(statements, sealed:)"; { grep -E '^(CREATE|ALTER|DROP)' "$work/drift.txt" | head -20 | cut -c1-300 || true; }; fail 'schema drift after Stage 1'; fi

# 7. Data unchanged, nothing fabricated.
c1=$(counts)
# Every pre-existing table keeps its exact row count; tables Stage 1 creates must be empty.
count_diff=$(awk -v before="$c0" -v after="$c1" 'BEGIN {
  n = split(before, b, " "); for (i = 1; i <= n; i++) { split(b[i], kv, "="); old[kv[1]] = kv[2] }
  n = split(after, a, " ");  for (i = 1; i <= n; i++) { split(a[i], kv, "="); now[kv[1]] = kv[2] }
  for (t in old) if (!(t in now) || now[t] != old[t]) print "COUNT_CHANGED " t " before=" old[t] " after=" ((t in now) ? now[t] : "missing")
  for (t in now) if (!(t in old) && now[t] != 0) print "NEW_TABLE_NOT_EMPTY " t " rows=" now[t]
}')
if [[ -z $count_diff ]]; then result ROW_COUNTS_UNCHANGED PASS "(existing tables unchanged; new tables empty)"; else echo "$count_diff"; fail 'row counts changed during migration'; fi
fabricated=$(psql -XAtc 'SELECT (SELECT count(*) FROM treatment_follow_up_events) + (SELECT count(*) FROM treatment_plans WHERE "patientDecision" IS NOT NULL OR "coordinatorId" IS NOT NULL OR "nextAction" IS NOT NULL OR "clinicalReviewRequired" OR "deferredContactAt" IS NOT NULL)')
if [[ $fabricated == 0 ]]; then result NO_FABRICATED_HISTORY PASS; else fail 'migration created coordination data'; fi
echo '-- reconciliation aggregates on the restored copy after Stage 1 (sealed) --'
psql -X -q -f "$d/treatment-followup-readonly-counts.sql" 2>&1 | grep -vE '^(BEGIN|COMMIT)?$' || fail 'reconciliation counts'

# 8. Retention and deferred-contact constraints, inside rolled-back transactions.
probe() { psql -XAt -v ON_ERROR_STOP=1 -c "BEGIN; $1; ROLLBACK;" >/dev/null 2>&1 && echo allowed || echo refused; }
plan=$(psql -XAtc 'SELECT id FROM treatment_plans ORDER BY "createdAt" LIMIT 1')
[[ -n $plan ]] || fail 'no treatment plan available for constraint probes'
ev="INSERT INTO treatment_follow_up_events (id,\"treatmentPlanId\",\"actorId\",\"eventType\") VALUES ('rehearsal-probe','$plan','rehearsal','COORDINATION_UPDATED')"
[[ $(probe "$ev") == allowed ]] || fail 'cannot append history event'
if [[ $(probe "$ev; UPDATE treatment_follow_up_events SET outcome='x'") == refused ]]; then result HISTORY_UPDATE_BLOCKED PASS; else fail 'history editable'; fi
if [[ $(probe "$ev; DELETE FROM treatment_follow_up_events") == refused ]]; then result HISTORY_DELETE_BLOCKED PASS; else fail 'history deletable'; fi
if [[ $(probe "$ev; DELETE FROM treatment_plans WHERE id='$plan'") == refused ]]; then result PLAN_WITH_HISTORY_DELETE_BLOCKED PASS; else fail 'plan with history deletable'; fi
if [[ $(probe "UPDATE treatment_plans SET \"deferredContactAt\"=now()+interval '30 days', \"patientDecision\"='Accepted' WHERE id='$plan'") == refused ]]; then result DEFERRED_CONTACT_CONSTRAINT PASS; else fail 'deferred contact allowed without a Deferred decision'; fi
if [[ $(probe "UPDATE treatment_plans SET \"deferredContactAt\"=now()+interval '30 days', \"patientDecision\"='Deferred' WHERE id='$plan'") == allowed ]]; then result DEFERRED_CONTACT_ALLOWED_WHEN_DEFERRED PASS; else fail 'valid deferred contact refused'; fi
[[ $(psql -XAtc 'SELECT count(*) FROM treatment_follow_up_events') == 0 ]] || fail 'probe left data behind'

# 9. Rollback compatibility: the deployed release's schema is a strict subset.
DATABASE_URL=$rurl "$prisma" migrate diff --from-schema-datamodel "$work/base/packages/database/prisma/schema.prisma" --to-url "$rurl" --script > "$work/rollback.sql" 2>/dev/null || true
if grep -Eiq '^\s*(DROP TABLE|ALTER TABLE .* DROP COLUMN|ALTER TABLE .* ALTER COLUMN)' "$work/rollback.sql"; then fail 'Stage 1 removed or altered an existing object'; fi
result ROLLBACK_COMPATIBILITY PASS

# 10. Remove the cluster now (verified), then confirm production health.
trap - EXIT
cleanup
rm -f -- "$work"/*-schema.sql
health AFTER
echo "PRIVATE_DIAGNOSTICS=$work (logs and counts only; no row data)"
echo 'STAGE1_RESTORE_REHEARSAL=PASS'
