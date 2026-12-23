#!/usr/bin/env bash
# RELEASE MIGRATION REHEARSAL. Runs ON the production host via the "Release
# migration rehearsal" workflow, never on a laptop.
#   migration-rehearsal.sh RELEASE_SHA SCRIPTS_SHA
#
# For an explicitly approved release commit, rehearses EXACTLY the migrations
# that release would apply to production, on an isolated copy restored from a
# FRESH backup taken now:
#   1. fresh read-only pg_dump, verified readable and later fully restored
#   2. production migration-ledger integrity (the deploy gate's own rules)
#   3. pending migrations = in the release, not in production; each must be
#      byte-identical to the release's approved-migrations.json entry
#   4. restore into a temporary socket-only cluster; complete restore checks
#   5. restored copy equals live production (ledger and schema)
#   6. apply the pending migrations exactly as the deploy gate does
#   7. ledger gained exactly the pending migrations; zero drift to the release
#   8. data preservation: every pre-existing table, every row, every
#      pre-existing column, compared by hash before and after
#   9. rollback compatibility: deployed schema is a subset (additive only) and
#      the DEPLOYED app's Prisma client reads every model on the migrated copy
#  10. temporary cluster removed and verified; production health checked
#
# Production is only read (read-only session). Scripts come from the approved
# SCRIPTS_SHA tree; the release commit is used only as data (its prisma/ and
# approved-migrations.json). Output is sealed by the workflow; only
# KEY=<fixed word> lines are public. No row contents are ever printed.
set -euo pipefail
umask 077
release=${1:?release SHA}; scripts_sha=${2:?scripts SHA}
[[ $release =~ ^[0-9a-f]{40}$ && $scripts_sha =~ ^[0-9a-f]{40}$ ]]
fail() { echo "REHEARSAL_FAILED: $*"; echo 'RELEASE_REHEARSAL=FAIL'; exit 1; }
blocked() { echo "REHEARSAL_BLOCKED: $*"; exit 2; }
# Overrides exist only for the GitHub Actions self-test.
ROOT=${CODECLINIC_ROOT:-/var/www/codeclinic}; BACKUP_ROOT=${CODECLINIC_BACKUP_ROOT:-/root}
HEALTH_URL=${CODECLINIC_HEALTH_URL:-https://codeclinicemr.com/login}
KEEP_BACKUPS=${CODECLINIC_KEEP_REHEARSAL_BACKUPS:-3}
cd "$ROOT"
git cat-file -e "$release^{commit}" 2>/dev/null || fail 'release commit not found on the host'
# 0. A deploy must not run during the rehearsal, and the rehearsal must not
#    start during a deploy (the same lock the deploy scripts take).
lock=$ROOT/.deploy.lock; have_lock=no
[[ -e $lock ]] && blocked 'a deployment holds the deploy lock'
mkdir "$lock" 2>/dev/null || blocked 'could not take the deploy lock'
have_lock=yes
echo $$ > "$lock/pid"; echo "release-migration-rehearsal $release started $(date -u +%FT%TZ) (pid $$)" > "$lock/info"
work=''; cluster=''; cleaned=no; bin=''
cleanup() {
  [[ $cleaned == yes ]] && return
  if [[ -n $cluster ]]; then
    runuser -u postgres -- "$bin/pg_ctl" -D "${cluster:?}/data" -m immediate stop >/dev/null 2>&1 || true
    rm -rf -- "${cluster:?}"
  fi
  if [[ -n $work ]]; then rm -f -- "$work"/*.sql "$work"/*.tsv "$work"/data-*.txt 2>/dev/null || true; fi
  [[ $have_lock == yes ]] && rm -rf -- "$lock"
  cleaned=yes
  # Retention: only the latest rehearsals (each holding its private fresh backup) are kept.
  ls -1dt "$BACKUP_ROOT"/codeclinic-release-rehearsal.?????? 2>/dev/null | tail -n +$((KEEP_BACKUPS + 1)) | while read -r old; do rm -rf -- "$old"; done
  if [[ -z $cluster || ! -e $cluster ]] && ! pgrep -f -- "${cluster:-/var/tmp/codeclinic-release-rehearsal.NONE}" >/dev/null && [[ ! -e $lock || $have_lock == no ]]; then
    echo 'CLEANUP_VERIFIED=PASS (temporary cluster and restored data removed; deploy lock released)'
  else echo 'CLEANUP_VERIFIED=FAIL'; fi
}
trap cleanup EXIT
work=$(mktemp -d "$BACKUP_ROOT/codeclinic-release-rehearsal.XXXXXX")
[[ -d ${work:?} ]]
d="$work/scripts"; mkdir -p "$d" "$work/base" "$work/release"
git archive "$scripts_sha" scripts/release-rehearsal | tar -x -C "$work" && d="$work/scripts/release-rehearsal"
deployed=$(node -e 'console.log(require(process.argv[1]).api_sha)' "$ROOT/.deploy-state.json")
[[ $deployed =~ ^[0-9a-f]{40}$ ]] || fail 'deployed API SHA unknown'
git archive "$deployed" packages/database/prisma | tar -x -C "$work/base"
git archive "$release" packages/database/prisma scripts/deploy/approved-migrations.json | tar -x -C "$work/release"
prisma=${CODECLINIC_PRISMA:-$ROOT/packages/database/node_modules/.bin/prisma}
mig="$work/release/packages/database/prisma/migrations"
attver_re='^ALTER TABLE ONLY [^ ]+ ALTER COLUMN [^ ]+ SET \(pg_attver=[0-9]+\);$'
ddl() { sed -E '/^\\(un)?restrict[[:space:]]/d; /^--/d; /^[[:space:]]*$/d' | { grep -vE "$attver_re" || true; }; }
fp() { pg_dump --schema-only --no-owner --no-privileges "$@" | ddl; }
health() {
  [[ $HEALTH_URL == skip ]] && { echo "PROD_HEALTH_$1=OK (skipped in self-test)"; return; }
  local c; c=$(curl -s -o /dev/null -m 15 -w '%{http_code}' "$HEALTH_URL" || echo 000)
  [[ $c == 200 ]] && echo "PROD_HEALTH_$1=OK" || echo "PROD_HEALTH_$1=FAIL code=$c"
}
checks_failed=0; review=0
result() {
  case $2 in
    PASS) echo "$1=PASS${3:+ $3}" ;;
    DIFF) echo "$1=DIFF${3:+ $3}"; review=1 ;;
    *) echo "$1=FAIL${3:+ $3}"; checks_failed=1 ;;
  esac
}
echo "RELEASE_SHA=$release SCRIPTS_SHA=$scripts_sha DEPLOYED_API_SHA=$deployed"

health BEFORE
[[ $(df -Pm /var/tmp | awk 'NR==2{print $4}') -gt 8000 ]] || blocked 'less than 8 GB free in /var/tmp'
[[ $(df -Pm "$BACKUP_ROOT" | awk 'NR==2{print $4}') -gt 4000 ]] || blocked 'less than 4 GB free for the fresh backup'
[[ $(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo) -gt 900 ]] || blocked 'less than 900 MB RAM available'

# 1. Live production facts and a FRESH backup (read-only session throughout).
eval "$(node "$d/db-env.cjs")"
[[ $(psql -XAtc 'SHOW default_transaction_read_only') == on ]] || fail 'production session is not read-only'
major=$(psql -XAtc 'SHOW server_version_num' | cut -c1-2)
fp > "$work/prod-schema.sql"; prod_fp=$(sha256sum < "$work/prod-schema.sql" | cut -d' ' -f1)
ledger_q="SELECT migration_name||'|'||checksum||'|'||(finished_at IS NOT NULL)::text FROM _prisma_migrations WHERE rolled_back_at IS NULL ORDER BY 1"
psql -XAtc "$ledger_q" > "$work/prod-ledger.txt"
psql -XAtc "SELECT extname||'@'||extversion FROM pg_extension ORDER BY 1" > "$work/prod-ext.txt"
echo "PRODUCTION major=$major schema_sha256=$prod_fp ledger_rows=$(wc -l < "$work/prod-ledger.txt" | tr -d ' ') extensions=$(paste -sd, "$work/prod-ext.txt")"
# 2. Ledger integrity, with the deploy gate's rules (production-migrations.cjs).
ledger_ok=1
awk -F'|' '$3 != "true" {bad=1} END {exit bad}' "$work/prod-ledger.txt" || { echo 'LEDGER: unfinished migration'; ledger_ok=0; }
[[ -z $(cut -d'|' -f1 "$work/prod-ledger.txt" | sort | uniq -d) ]] || { echo 'LEDGER: duplicate migration'; ledger_ok=0; }
grep -q '^0_init|' "$work/prod-ledger.txt" || { echo 'LEDGER: historical 0_init baseline missing'; ledger_ok=0; }
while IFS='|' read -r name sum _; do
  [[ $name == 0_init && ! -d $mig/0_init ]] && continue
  [[ -f $mig/$name/migration.sql ]] || { echo "LEDGER: applied migration $name is not in the release"; ledger_ok=0; continue; }
  [[ $(sha256sum < "$mig/$name/migration.sql" | cut -d' ' -f1) == "$sum" ]] || { echo "LEDGER: checksum mismatch for $name"; ledger_ok=0; }
done < "$work/prod-ledger.txt"
[[ $ledger_ok == 1 ]] && result LEDGER_INTEGRITY PASS || { result LEDGER_INTEGRITY FAIL; fail 'production ledger does not match the release'; }

# 3. Exactly the migrations this release would apply, each approved byte-for-byte.
pending=()
for p in $(find "$mig" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort); do
  grep -q "^$p|" "$work/prod-ledger.txt" || pending+=("$p")
done
[[ ${#pending[@]} -gt 0 ]] || { echo 'NO_PENDING_MIGRATIONS (this release applies no migration)'; blocked 'nothing to rehearse'; }
approved_ok=1
for p in "${pending[@]}"; do
  echo "PENDING $p sha256=$(sha256sum < "$mig/$p/migration.sql" | cut -d' ' -f1)"
  node -e 'const [a,f,n]=process.argv.slice(1);const fs=require("fs");process.exit(JSON.parse(fs.readFileSync(a,"utf8"))[n]===fs.readFileSync(f,"utf8")?0:1)' \
    "$work/release/scripts/deploy/approved-migrations.json" "$mig/$p/migration.sql" "$p" || { echo "NOT_APPROVED $p"; approved_ok=0; }
done
[[ $approved_ok == 1 ]] && result PENDING_MIGRATIONS_APPROVED PASS "(${#pending[@]} pending)" || { result PENDING_MIGRATIONS_APPROVED FAIL; fail 'a pending migration is not allow-listed identically'; }

# 3b. Fresh backup, taken only for a valid release.
eval "$(node "$d/db-env.cjs")"
dump="$work/production.dump"
nice -n 19 pg_dump -Fc -f "$dump" || fail 'fresh backup failed'
fp > "$work/prod-schema-after-dump.sql"
cmp -s "$work/prod-schema.sql" "$work/prod-schema-after-dump.sql" || fail 'production schema changed while the backup was taken'
pg_restore --list "$dump" > "$work/toc.txt" || fail 'fresh backup unreadable'
[[ -s $dump ]] || fail 'fresh backup is empty'
dumped_from=$(grep -m1 'Dumped from database version' "$work/toc.txt" | sed -E 's/.*version: *//')
echo "FRESH_BACKUP bytes=$(wc -c < "$dump" | tr -d ' ') sha256=$(sha256sum "$dump" | cut -d' ' -f1) taken_utc=$(date -u +%FT%TZ) dumped_from=$dumped_from"
result FRESH_BACKUP_READABLE PASS
unset PGPASSWORD PGHOST PGPORT PGUSER PGDATABASE PGOPTIONS PGSSLMODE

# 4. Temporary, socket-only cluster on this host (nothing installed).
bin=/usr/lib/postgresql/$major/bin
[[ -x $bin/initdb ]] || blocked "PostgreSQL $major server binaries are not installed on this host"
[[ -f /usr/share/postgresql/$major/extension/vector.control ]] || blocked "pgvector for PostgreSQL $major is not installed on this host"
cluster=$(mktemp -d /var/tmp/codeclinic-release-rehearsal.XXXXXX)
[[ $cluster == /var/tmp/codeclinic-release-rehearsal.* ]] || fail 'unexpected cluster path'
chown postgres "$cluster"; chmod 700 "$cluster"
runuser -u postgres -- "$bin/initdb" -D "$cluster/data" -A trust -U postgres --locale=C.UTF-8 >/dev/null
runuser -u postgres -- "$bin/pg_ctl" -D "$cluster/data" -l "$cluster/log" -w -o "-c listen_addresses='' -k $cluster -p 55434 -c shared_buffers=128MB -c maintenance_work_mem=128MB -c max_connections=20" start >/dev/null
export PGHOST=$cluster PGPORT=55434 PGUSER=postgres PGDATABASE=codeclinic_release_rehearsal PGOPTIONS='' PGSSLMODE=disable
psql -XAq -d postgres -c 'CREATE ROLE doadmin NOLOGIN' -c 'CREATE DATABASE codeclinic_release_rehearsal'
rurl="postgresql://postgres@localhost:55434/codeclinic_release_rehearsal?host=$cluster"
guard() { [[ $(psql -XAtc 'SELECT current_database()') == codeclinic_release_rehearsal && $PGHOST == /var/tmp/codeclinic-release-rehearsal.* ]] || fail 'connected to unexpected database'; }
guard
echo "TARGET_SERVER_VERSION=$(psql -XAtc 'SHOW server_version')"
[[ ${dumped_from%%.*} == "$major" ]] || fail "backup is from PostgreSQL ${dumped_from%%.*}, production runs $major"

# 5. Restore and verify completely (backup recoverability).
pg_restore --schema-only --no-owner --no-privileges -f - "$dump" | ddl > "$work/backup-schema.sql"
pg_restore --data-only -f - "$dump" | awk -v c="$work/archive-counts.tsv" -v s="$work/archive-seqs.tsv" -v q="'" '
  /^COPY .* FROM stdin;$/ { t=$2; n=0; inside=1; next }
  inside && $0 == "\\." { print t "\t" n > c; inside=0; next }
  inside { n++; next }
  index($0, "SELECT pg_catalog.setval(") == 1 { v=substr($0, 26); sub(/\);$/, "", v); gsub(q, "", v); split(v, a, ", "); print a[1] "\t" a[2] "\t" a[3] > s }'
touch "$work/archive-counts.tsv" "$work/archive-seqs.tsv"
echo "ARCHIVE tables_with_data=$(wc -l < "$work/archive-counts.tsv" | tr -d ' ') rows=$(awk -F'\t' '{s+=$2} END{print s+0}' "$work/archive-counts.tsv") sequences=$(wc -l < "$work/archive-seqs.tsv" | tr -d ' ')"
pg_restore --section=pre-data --no-owner --no-privileges -f "$work/pre-data.sql" "$dump"
echo "VENDOR_COLUMN_OPTIONS_REMOVED pg_attver=$(grep -cE "$attver_re" "$work/pre-data.sql" || true)"
grep -vE "$attver_re" "$work/pre-data.sql" > "$work/pre-data-restore.sql" || true
nice -n 19 psql -X -q -v ON_ERROR_STOP=0 -f "$work/pre-data-restore.sql" > /dev/null 2> "$work/restore.log" || true
guard
nice -n 19 pg_restore --section=data --section=post-data --no-owner --no-privileges -d "$PGDATABASE" "$dump" 2>> "$work/restore.log" || true
guard
grep -E 'pg_restore: error:|^psql:.*: ERROR:' "$work/restore.log" > "$work/restore-errors.sql" || true
unknown=$(grep -vF 'schema "public" already exists' "$work/restore-errors.sql" || true)
echo "RESTORE_ERRORS total=$(wc -l < "$work/restore-errors.sql" | tr -d ' ') unknown=$(grep -c . <<<"$unknown" || true)"
if [[ -n $unknown ]]; then
  echo '-- restore errors (sealed; DDL messages only, COPY row context removed) --'
  grep -A2 -E 'pg_restore: error:|^psql:.*: ERROR:' "$work/restore.log" | grep -vE '^--$|^CONTEXT: +COPY|^DETAIL: +Failing row' | head -60 | cut -c1-300 || true
  result RESTORE_ERRORS_CLASSIFIED FAIL
else result RESTORE_ERRORS_CLASSIFIED PASS; fi
fp > "$work/restored-schema.sql"
cmp -s "$work/backup-schema.sql" "$work/restored-schema.sql" && result RESTORE_SCHEMA_FIDELITY PASS || {
  result RESTORE_SCHEMA_FIDELITY FAIL; diff "$work/backup-schema.sql" "$work/restored-schema.sql" | grep '^[<>]' | head -40 | cut -c1-300 || true; }
data_bad=0
while IFS=$'\t' read -r tbl n; do
  got=$(psql -XAtc "SELECT count(*) FROM $tbl" 2>/dev/null || echo missing)
  [[ $got == "$n" ]] || { echo "DATA_MISMATCH $tbl archive=$n restored=$got"; data_bad=1; }
done < "$work/archive-counts.tsv"
[[ $data_bad == 0 ]] && result RESTORE_DATA_COMPLETE PASS || result RESTORE_DATA_COMPLETE FAIL
seq_bad=0
while IFS=$'\t' read -r sq v called; do
  [[ $(psql -XAtc "SELECT last_value||' '||is_called FROM $sq" 2>/dev/null || echo missing) == "$v $called" ]] || { echo "SEQUENCE_MISMATCH $sq"; seq_bad=1; }
done < "$work/archive-seqs.tsv"
[[ $seq_bad == 0 ]] && result RESTORE_SEQUENCES PASS || result RESTORE_SEQUENCES FAIL
[[ $(psql -XAtc "SELECT count(*) FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='public' AND NOT c.convalidated") == 0 ]] && result RESTORE_CONSTRAINTS_VALID PASS || result RESTORE_CONSTRAINTS_VALID FAIL
[[ $(psql -XAtc "SELECT count(*) FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND NOT (i.indisvalid AND i.indisready)") == 0 ]] && result RESTORE_INDEXES_VALID PASS || result RESTORE_INDEXES_VALID FAIL
psql -XAtc "SELECT extname||'@'||extversion FROM pg_extension ORDER BY 1" > "$work/rest-ext.txt"
[[ $(cut -d@ -f1 "$work/prod-ext.txt") == "$(cut -d@ -f1 "$work/rest-ext.txt")" ]] && result EXTENSIONS_MATCH PASS || result EXTENSIONS_MATCH FAIL
[[ $checks_failed == 0 ]] || fail 'restore verification failed (details above)'
result BACKUP_RECOVERABLE PASS "(fresh backup fully restored and verified)"

# 6. The restored copy is production as it is now.
psql -XAtc "$ledger_q" > "$work/rest-ledger.txt"
cmp -s "$work/prod-ledger.txt" "$work/rest-ledger.txt" && result LEDGER_MATCHES_PRODUCTION PASS || { result LEDGER_MATCHES_PRODUCTION FAIL; fail 'restored ledger differs from production'; }
fp > "$work/rest-schema.sql"
[[ $(sha256sum < "$work/rest-schema.sql" | cut -d' ' -f1) == "$prod_fp" ]] && result SCHEMA_MATCHES_PRODUCTION PASS || {
  result SCHEMA_MATCHES_PRODUCTION FAIL; diff "$work/prod-schema.sql" "$work/rest-schema.sql" | grep '^[<>]' | head -40 | cut -c1-300 || true
  fail 'restored schema differs from production'; }

# 7. Data fingerprints of every pre-existing table on its current columns:
#    row count plus an order-independent hash of row hashes. Only hashes and
#    counts leave PostgreSQL; nothing is printed except table names.
fingerprint() { # $1 = output file; reuses the column lists in $work/columns.tsv when $2 = reuse
  if [[ ${2:-} != reuse ]]; then
    psql -XAt -F $'\t' -c "SELECT c.relname, string_agg(quote_ident(a.attname), ',' ORDER BY a.attnum)
      FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid
      WHERE n.nspname='public' AND c.relkind='r' AND c.relname <> '_prisma_migrations' AND a.attnum > 0 AND NOT a.attisdropped
      GROUP BY c.relname ORDER BY 1" > "$work/columns.tsv"
  fi
  : > "$1"
  while IFS=$'\t' read -r tbl cols; do
    present=$(psql -XAtc "SELECT to_regclass('public.' || quote_ident('$tbl')) IS NOT NULL")
    [[ $present == t ]] || { printf '%s\tmissing\n' "$tbl" >> "$1"; continue; }
    if ! row=$(psql -XAt -F $'\t' -c "SELECT count(*), md5(coalesce(string_agg(h, '' ORDER BY h), '')) FROM (SELECT md5(ROW($cols)::text) AS h FROM public.$(printf '%s' "\"$tbl\"")) s" 2>/dev/null); then
      row=$'columns-changed\t-'
    fi
    printf '%s\t%s\n' "$tbl" "$row" >> "$1"
  done < "$work/columns.tsv"
}
fingerprint "$work/data-before.txt"
echo "DATA_FINGERPRINT tables=$(wc -l < "$work/data-before.txt" | tr -d ' ') rows=$(awk -F'\t' '{s+=$2} END{print s+0}' "$work/data-before.txt")"

# 8. Apply the pending migrations exactly as the deploy gate does.
before=$(psql -XAtc 'SELECT count(*) FROM _prisma_migrations')
DATABASE_URL=$rurl nice -n 19 "$prisma" migrate deploy --schema "$work/release/packages/database/prisma/schema.prisma" > "$work/migrate.log" 2>&1 || {
  grep -vE '^\s*$' "$work/migrate.log" | tail -15 | cut -c1-300; result MIGRATIONS_APPLIED FAIL; fail 'migrate deploy failed on the restored copy'; }
guard
result MIGRATIONS_APPLIED PASS
psql -XAtc "$ledger_q" > "$work/after-ledger.txt"
added=$(comm -13 <(cut -d'|' -f1 "$work/rest-ledger.txt" | sort) <(cut -d'|' -f1 "$work/after-ledger.txt" | sort) | paste -sd, -)
expected=$(printf '%s\n' "${pending[@]}" | sort | paste -sd, -)
if [[ $added == "$expected" && $(psql -XAtc 'SELECT count(*) FROM _prisma_migrations') == $((before + ${#pending[@]})) ]] && \
   [[ -z $(comm -23 <(sort "$work/rest-ledger.txt") <(sort "$work/after-ledger.txt")) ]]; then
  result MIGRATION_LEDGER PASS "(exactly the pending migrations added; existing entries unchanged)"
else echo "LEDGER_ADDED $added EXPECTED $expected"; result MIGRATION_LEDGER FAIL; fi
if DATABASE_URL=$rurl "$prisma" migrate diff --from-url "$rurl" --to-schema-datamodel "$work/release/packages/database/prisma/schema.prisma" --exit-code > "$work/drift.sql" 2>&1; then
  result SCHEMA_COMPATIBILITY PASS "(migrated copy equals the release schema.prisma)"
else result SCHEMA_COMPATIBILITY FAIL "(statements, sealed:)"; { grep -E '^(CREATE|ALTER|DROP)' "$work/drift.sql" | head -20 | cut -c1-300 || true; }; fi

# 9. Data preservation.
fingerprint "$work/data-after.txt" reuse
changed=$(diff <(sort "$work/data-before.txt") <(sort "$work/data-after.txt") | grep '^>' | cut -f1 | sed 's/^> //' | paste -sd, - || true)
lost=$(grep -E $'\t(missing|columns-changed)\t?' "$work/data-after.txt" | cut -f1 | paste -sd, - || true)
if [[ -n $lost ]]; then echo "DATA_LOST tables=$lost"; result DATA_PRESERVATION FAIL "(a table or column that held data was removed)"
elif [[ -z $changed ]]; then result DATA_PRESERVATION PASS "(every pre-existing row and column unchanged)"
else echo "DATA_CHANGED tables=$changed (counts sealed below)"; { diff <(sort "$work/data-before.txt") <(sort "$work/data-after.txt") | grep '^[<>]' | cut -f1,2 | head -40 || true; }
  result DATA_PRESERVATION DIFF "(the migration changes existing rows: human review required)"; fi
new_tables=$(psql -XAt -F $'\t' -c "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND relname <> '_prisma_migrations' ORDER BY 1" | comm -13 <(cut -f1 "$work/columns.tsv" | sort) - | paste -sd, - || true)
[[ -n $new_tables ]] && echo "NEW_TABLES $new_tables"

# 10. Rollback compatibility.
DATABASE_URL=$rurl "$prisma" migrate diff --from-schema-datamodel "$work/base/packages/database/prisma/schema.prisma" --to-url "$rurl" --script > "$work/rollback.sql" 2>/dev/null || true
if grep -Eiq '^\s*(DROP TABLE|ALTER TABLE .* DROP COLUMN|ALTER TABLE .* ALTER COLUMN .* (TYPE|SET NOT NULL)|ALTER TABLE .* RENAME)' "$work/rollback.sql"; then
  result ROLLBACK_SCHEMA_SUBSET FAIL "(the release removes, renames or tightens an object the deployed app uses)"
else result ROLLBACK_SCHEMA_SUBSET PASS "(additive relative to the deployed schema)"; fi
if node "$d/deployed-client-probe.cjs" "${CODECLINIC_DEPLOYED_API_DIR:-$ROOT/apps/api}" "$rurl" > "$work/probe.txt" 2>&1; then
  result ROLLBACK_APP_READS PASS "(deployed app's Prisma client reads every model on the migrated copy)"
else grep -E 'failed|PROBE_ERROR|PROBE_MODELS' "$work/probe.txt" | head -20; result ROLLBACK_APP_READS FAIL; fi
grep 'PROBE_MODELS' "$work/probe.txt" || true

# 11. Remove the cluster now (verified), keep only the private fresh backup.
trap - EXIT
cleanup
health AFTER
echo "PRIVATE_BACKUP_AND_DIAGNOSTICS=$work (root-only; latest $KEEP_BACKUPS rehearsals kept)"
printf '%s release=%s scripts=%s failed=%s review=%s\n' "$(date -u +%FT%TZ)" "$release" "$scripts_sha" "$checks_failed" "$review" >> "$BACKUP_ROOT/codeclinic-release-rehearsal.audit.log"
if [[ $checks_failed != 0 ]]; then echo 'RELEASE_REHEARSAL=FAIL'; exit 1; fi
if [[ $review != 0 ]]; then echo 'RELEASE_REHEARSAL=DIFF'; exit 3; fi
echo 'RELEASE_REHEARSAL=PASS'
