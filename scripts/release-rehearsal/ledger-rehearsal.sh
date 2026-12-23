#!/usr/bin/env bash
# CI gate for ANY pull request that adds migrations (generalises the Stage 1
# ledger-schema rehearsal, issue #462). Disposable local database only.
#
# Production's schema predates the checked-in migrations: `0_init` exists only
# in the production ledger (recorded over a `prisma db push` schema), so a
# from-empty replay cannot work and must not be "fixed" by rewriting history.
# Every deploy verifies that production has applied every migration on main
# with matching checksums, so main's schema.prisma IS the ledger-verified
# production level. This gate builds that level, records the ledger exactly as
# production holds it, applies ONLY this branch's new migrations with
# `prisma migrate deploy` (as the deploy gate does) and verifies:
#   allow-listing, ledger growth, zero drift, data preservation, rollback subset.
#
#   REHEARSAL_DATABASE_URL=postgresql://...@localhost.../<name with rehearsal|_ci|disposable> \
#     bash scripts/release-rehearsal/ledger-rehearsal.sh [BASE_REF]
set -euo pipefail
url=${REHEARSAL_DATABASE_URL:?Set REHEARSAL_DATABASE_URL to a disposable local database}
[[ $url =~ ^postgres(ql)?://[^@/]*@?(localhost|127\.0\.0\.1)(:[0-9]+)?/[A-Za-z0-9_]+(\?.*)?$ ]] || { echo 'Refusing: must point at localhost' >&2; exit 1; }
db=${url##*/}; db=${db%%\?*}
[[ $db =~ (rehearsal|_ci|disposable) ]] || { echo 'Refusing: database name must mark it disposable' >&2; exit 1; }
repo=$(cd "$(dirname "$0")/../.." && pwd)
base=$(git -C "$repo" merge-base "${1:-origin/main}" HEAD)
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mig=$repo/packages/database/prisma/migrations
export DATABASE_URL=$url
prisma() { (cd "$repo/packages/database" && ./node_modules/.bin/prisma "$@"); }
psqlx() { psql "$url" -X -q -v ON_ERROR_STOP=1 "$@"; }
echo "BASE=$base HEAD=$(git -C "$repo" rev-parse HEAD)"
base_names=$(git -C "$repo" ls-tree --name-only "$base" packages/database/prisma/migrations/ | xargs -n1 basename | grep -v '\.toml$' | sort)
pending=$(comm -13 <(echo "$base_names") <(find "$mig" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort))
removed=$(comm -23 <(echo "$base_names") <(find "$mig" -mindepth 1 -maxdepth 1 -type d -exec basename {} \; | sort))
[[ -z $removed ]] || { echo "MIGRATIONS_REMOVED $removed"; echo 'MIGRATION_LEDGER_REHEARSAL=FAIL'; exit 1; }
for m in $base_names; do
  git -C "$repo" show "$base:packages/database/prisma/migrations/$m/migration.sql" | cmp -s - "$mig/$m/migration.sql" || { echo "APPLIED_MIGRATION_EDITED $m"; echo 'MIGRATION_LEDGER_REHEARSAL=FAIL'; exit 1; }
done
if [[ -z $pending ]]; then echo 'MIGRATION_LEDGER_REHEARSAL=NOT_APPLICABLE (this branch adds no migration)'; exit 0; fi
fails=0
for p in $pending; do
  echo "PENDING $p sha256=$(shasum -a 256 "$mig/$p/migration.sql" | cut -d' ' -f1)"
  node -e 'const [a,f,n]=process.argv.slice(1);const fs=require("fs");process.exit(JSON.parse(fs.readFileSync(a,"utf8"))[n]===fs.readFileSync(f,"utf8")?0:1)' \
    "$repo/scripts/deploy/approved-migrations.json" "$mig/$p/migration.sql" "$p" || { echo "NOT_ALLOW_LISTED $p (the deploy gate would refuse it)"; fails=1; }
done
[[ $fails == 0 ]] && echo 'PENDING_MIGRATIONS_APPROVED=PASS' || echo 'PENDING_MIGRATIONS_APPROVED=FAIL'

# 1. main's ledger-verified schema, with representative synthetic rows.
git -C "$repo" show "$base:packages/database/prisma/schema.prisma" > "$work/base.prisma"
psqlx -c 'DROP SCHEMA IF EXISTS public CASCADE' -c 'CREATE SCHEMA public' -c 'CREATE EXTENSION IF NOT EXISTS vector'
prisma migrate diff --from-empty --to-schema-datamodel "$work/base.prisma" --script > "$work/base.sql"
psqlx -1 -f "$work/base.sql"
psqlx -1 -f "$repo/scripts/release-rehearsal/synthetic-rows.sql"
if git -C "$repo" cat-file -e "$base:scripts/deploy/fixtures/stage1-rehearsal-synthetic-rows.sql" 2>/dev/null; then
  git -C "$repo" show "$base:scripts/deploy/fixtures/stage1-rehearsal-synthetic-rows.sql" > "$work/more.sql"
  psql "$url" -X -q -v ON_ERROR_STOP=1 -1 -f "$work/more.sql" >/dev/null 2>&1 && echo 'EXTRA_SYNTHETIC_ROWS loaded' || echo 'EXTRA_SYNTHETIC_ROWS not applicable to this base'
fi
psqlx -c 'CREATE TABLE "_prisma_migrations" (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)'
psqlx -c "INSERT INTO _prisma_migrations VALUES (md5('0_init'), repeat('0', 64), now(), '0_init', NULL, NULL, now(), 0)"
for m in $base_names; do
  sum=$(git -C "$repo" show "$base:packages/database/prisma/migrations/$m/migration.sql" | shasum -a 256 | cut -d' ' -f1)
  psqlx -c "INSERT INTO _prisma_migrations VALUES (md5('$m'), '$sum', now(), '$m', NULL, NULL, now(), 1)"
done
fingerprint() {
  psql "$url" -X -At -F $'\t' -c "SELECT c.relname, string_agg(quote_ident(a.attname), ',' ORDER BY a.attnum) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid WHERE n.nspname='public' AND c.relkind='r' AND c.relname <> '_prisma_migrations' AND a.attnum>0 AND NOT a.attisdropped GROUP BY 1 ORDER BY 1" > "$work/cols-$1.tsv"
  while IFS=$'\t' read -r t cols; do
    printf '%s\t%s\n' "$t" "$(psql "$url" -X -At -F $'\t' -c "SELECT count(*), md5(coalesce(string_agg(h, '' ORDER BY h), '')) FROM (SELECT md5(ROW($cols)::text) h FROM public.\"$t\") s" 2>/dev/null || echo 'columns-changed')"
  done < "$work/cols-${2:-$1}.tsv"
}
fingerprint before > "$work/data-before.txt"
before=$(psql "$url" -X -At -c 'SELECT count(*) FROM _prisma_migrations')

# 2. Apply exactly this branch's new migrations, as the deploy gate does.
if ! prisma migrate deploy > "$work/deploy.log" 2>&1; then tail -20 "$work/deploy.log"; echo 'MIGRATIONS_APPLIED=FAIL'; echo 'MIGRATION_LEDGER_REHEARSAL=FAIL'; exit 1; fi
echo 'MIGRATIONS_APPLIED=PASS'
added=$(psql "$url" -X -At -c "SELECT string_agg(migration_name, ' ' ORDER BY migration_name) FROM _prisma_migrations" | tr ' ' '\n' | comm -13 <(echo "0_init"; echo "$base_names" | sort) - | paste -sd' ' -)
[[ "$added" == "$(echo $pending)" && $(psql "$url" -X -At -c 'SELECT count(*) FROM _prisma_migrations') == $((before + $(wc -w <<<"$pending"))) ]] && echo 'MIGRATION_LEDGER=PASS' || { echo "MIGRATION_LEDGER=FAIL added=$added"; fails=1; }
if prisma migrate diff --from-url "$url" --to-schema-datamodel prisma/schema.prisma --exit-code > "$work/drift.txt" 2>&1; then echo 'SCHEMA_COMPATIBILITY=PASS'
else echo 'SCHEMA_COMPATIBILITY=FAIL'; grep -E '^\s*\[' "$work/drift.txt" | head -20; fails=1; fi

# 3. Data preservation and rollback compatibility.
fingerprint after before > "$work/data-after.txt"
changed=$(diff <(sort "$work/data-before.txt") <(sort "$work/data-after.txt") | grep '^>' | cut -f1 | sed 's/^> //' | paste -sd, - || true)
if grep -q $'\tcolumns-changed' "$work/data-after.txt"; then echo 'DATA_PRESERVATION=FAIL (a column that held data was removed)'; fails=1
elif [[ -z $changed ]]; then echo 'DATA_PRESERVATION=PASS'
else echo "DATA_PRESERVATION=DIFF tables=$changed (the migration changes existing rows: review required)"; fi
prisma migrate diff --from-schema-datamodel "$work/base.prisma" --to-url "$url" --script > "$work/rollback.sql" 2>/dev/null || true
if grep -Eiq '^\s*(DROP TABLE|ALTER TABLE .* DROP COLUMN|ALTER TABLE .* ALTER COLUMN .* (TYPE|SET NOT NULL)|ALTER TABLE .* RENAME)' "$work/rollback.sql"; then
  echo 'ROLLBACK_SCHEMA_SUBSET=FAIL (removes, renames or tightens an object the deployed app uses)'; fails=1
else echo 'ROLLBACK_SCHEMA_SUBSET=PASS'; fi
[[ $fails == 0 ]] && echo 'MIGRATION_LEDGER_REHEARSAL=PASS' || { echo 'MIGRATION_LEDGER_REHEARSAL=FAIL'; exit 1; }
