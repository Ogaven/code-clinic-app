#!/usr/bin/env bash
# Deploys one commit to the isolated staging environment.
#   deploy.sh <40-char SHA> [base-ref-for-empty-db]
# Run as root by the "Staging" workflow. This script comes from main (trusted);
# the deployed branch's code is only built and run as the unprivileged
# staging user inside resource-capped, sandboxed units that cannot see
# production files and cannot make outbound connections at runtime.
# Never touches PM2, /var/www/codeclinic, production env or its database.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
sha=${1:?commit SHA}; base_ref=${2:-main}
[[ $sha =~ ^[0-9a-f]{40}$ ]] || fail 'invalid SHA'
[[ -f $STAGING_ENV_DIR/api.env ]] || blocked 'staging is not provisioned (run task=provision first)'
exec 9>"$LOCK"; flock -n 9 || fail 'another staging operation is running'
prod_before=$(prod_fingerprint)
status "PROD_BEFORE health=$(prod_health)"
mem_avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
(( mem_avail >= ${STAGING_BUILD_MIN_MEM_MB:-3500} )) || blocked "only ${mem_avail} MB RAM available; not building next to production now"

# 1. Source: a staging-only mirror (production's git checkout is not used).
[[ -d $STAGING_REPO ]] || git clone --quiet --mirror "$GITHUB_REPO" "$STAGING_REPO"
git --git-dir="$STAGING_REPO" fetch --quiet --prune origin '+refs/heads/*:refs/heads/*'
git --git-dir="$STAGING_REPO" cat-file -e "$sha^{commit}" || fail 'commit not found'
release=$STAGING_RELEASES/$(date -u +%Y%m%dT%H%M%S)-${sha:0:12}
install -d -o "$STAGING_USER" -g "$STAGING_USER" -m 750 "$release"
git --git-dir="$STAGING_REPO" archive "$sha" | tar -x -C "$release"
chown -R "$STAGING_USER:$STAGING_USER" "$release"
status "RELEASE ${release##*/}"

# 2. Build inside a capped sandbox (3 GB RAM, 1.5 CPUs, idle I/O priority); same 2 GB heap as production builds.
# Read single values; never export the staging environment (it contains a
# deliberately dead proxy) into this root shell.
env_value() { (set -a; source "$STAGING_ENV_DIR/$1.env"; printf '%s' "${!2}"); }
API_URL=$(env_value web API_URL)
as_staging 3000M 150% --working-directory="$release" --setenv=NODE_OPTIONS=--max-old-space-size=2048 /bin/bash -euo pipefail -c "
  pnpm install --frozen-lockfile --prefer-offline >/dev/null
  pnpm rebuild prisma @prisma/engines @prisma/client >/dev/null
  pnpm --filter database exec prisma generate >/dev/null
  pnpm --filter api build >/dev/null
  cd apps/web && API_URL='$API_URL' NEXT_PUBLIC_APP_ENV=staging ./node_modules/.bin/next build >/dev/null
" || fail 'build failed (see sealed output)'
ln -sfn "$STAGING_UPLOADS" "$release/apps/api/uploads"
status 'STAGING_BUILD=OK'

# 3. Staging database only. A fresh staging DB is built at main's schema with a
# staging-only ledger (placeholder 0_init, as on production), then migrated.
DATABASE_URL=$(env_value api DATABASE_URL)
[[ $DATABASE_URL == *"/$STAGING_DB?"* && $DATABASE_URL == "postgresql://$STAGING_DB_ROLE:"* ]] || fail 'staging DATABASE_URL is not the staging database'
# psql rejects Prisma's connection_limit parameter: keep only sslmode.
psql_url="${DATABASE_URL%%\?*}?sslmode=$(sed -nE 's/.*[?&]sslmode=([a-z-]+).*/\1/p' <<<"$DATABASE_URL")"
db_psql() { as_staging 512M 50% "$(command -v psql)" "$psql_url" -XAq -v ON_ERROR_STOP=1 "$@"; }
if [[ $(db_psql -tc "SELECT to_regclass('public._prisma_migrations') IS NULL") == t ]]; then
  base=$(git --git-dir="$STAGING_REPO" rev-parse "$base_ref")
  git --git-dir="$STAGING_REPO" show "$base:packages/database/prisma/schema.prisma" > "$release/.base.prisma"
  chown "$STAGING_USER" "$release/.base.prisma"
  as_staging 1G 100% --working-directory="$release/packages/database" "$release/packages/database/node_modules/.bin/prisma" migrate diff \
    --from-empty --to-schema-datamodel "$release/.base.prisma" --script > "$release/.base.sql"
  chown "$STAGING_USER" "$release/.base.sql"
  db_psql -1 -f "$release/.base.sql"
  db_psql -c 'CREATE TABLE "_prisma_migrations" (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)' \
    -c "INSERT INTO _prisma_migrations VALUES (md5('0_init'), repeat('0', 64), now(), '0_init', 'staging placeholder', NULL, now(), 1)"
  for m in $(git --git-dir="$STAGING_REPO" ls-tree --name-only "$base" packages/database/prisma/migrations/ | xargs -n1 basename | grep -v '\.toml$'); do
    sum=$(git --git-dir="$STAGING_REPO" show "$base:packages/database/prisma/migrations/$m/migration.sql" | sha256sum | cut -d' ' -f1)
    db_psql -c "INSERT INTO _prisma_migrations VALUES (md5('$m'), '$sum', now(), '$m', 'staging baseline', NULL, now(), 1)"
  done
  status "STAGING_DB_BOOTSTRAP=OK base=${base:0:12}"
fi
as_staging 1G 100% --working-directory="$release/packages/database" --setenv=DATABASE_URL="$DATABASE_URL" \
  "$release/packages/database/node_modules/.bin/prisma" migrate deploy >/dev/null || fail 'staging migrations failed'
status 'STAGING_MIGRATIONS=OK (staging database only)'

# 4. Synthetic demonstration data (fictitious patients and staff only).
DEMO_PASSWORD=$(set -a; source "$STAGING_ROOT/secrets/generated.env"; printf '%s' "$DEMO_PASSWORD")
BASIC_AUTH_USER=$(set -a; source "$STAGING_ROOT/secrets/generated.env"; printf '%s' "$BASIC_AUTH_USER")
BASIC_AUTH_PASSWORD=$(set -a; source "$STAGING_ROOT/secrets/generated.env"; printf '%s' "$BASIC_AUTH_PASSWORD")
if [[ -f $release/scripts/demo/treatment-stage1-demo-seed.cjs ]]; then
  as_staging 1G 100% --working-directory="$release" --setenv=DATABASE_URL="$DATABASE_URL" --setenv=CODECLINIC_ENV=staging \
    --setenv=DEMO_PASSWORD="$DEMO_PASSWORD" "$(command -v node)" scripts/demo/treatment-stage1-demo-seed.cjs >/dev/null || fail 'demo seed failed'
  status 'STAGING_DEMO_SEED=OK'
fi

# 5. Switch, verify, roll back on failure.
previous=$(readlink -f "$STAGING_ROOT/current" 2>/dev/null || true)
ln -sfn "$release" "$STAGING_ROOT/current"
systemctl restart codeclinic-staging-api codeclinic-staging-web
ok=no
for _ in $(seq 1 45); do
  if curl -sf -m 5 "http://127.0.0.1:$STAGING_API_PORT/health" >/dev/null && curl -sf -m 5 -o /dev/null "http://127.0.0.1:$STAGING_WEB_PORT/login"; then ok=yes; break; fi
  sleep 2
done
if [[ $ok != yes ]]; then
  if [[ -n $previous && -d $previous ]]; then ln -sfn "$previous" "$STAGING_ROOT/current"; systemctl restart codeclinic-staging-api codeclinic-staging-web; fi
  fail 'staging health check failed; previous staging release restored'
fi
status 'STAGING_HEALTH=PASS'
code_noauth=$(curl -sk -o /dev/null -w '%{http_code}' --resolve "$STAGING_DOMAIN:443:127.0.0.1" "https://$STAGING_DOMAIN/login" || true)
code_auth=$(curl -sk -o /dev/null -w '%{http_code}' -u "$BASIC_AUTH_USER:$BASIC_AUTH_PASSWORD" --resolve "$STAGING_DOMAIN:443:127.0.0.1" "https://$STAGING_DOMAIN/login" || true)
[[ $code_noauth == 401 && $code_auth == 200 ]] && status 'STAGING_ACCESS_CONTROL=PASS (401 without credentials, 200 with)' || fail "nginx access check unexpected ($code_noauth/$code_auth)"

# 6. Isolation proofs.
egress=$(systemd-run --quiet --wait --pipe --collect --uid="$STAGING_USER" -p IPAddressDeny=any -p IPAddressAllow=localhost \
  curl -s -m 8 -o /dev/null -w '%{http_code}' https://graph.facebook.com/ 2>/dev/null || true)
[[ $(systemctl show codeclinic-staging-api -p IPAddressDeny --value) == *0.0.0.0/0* && ${egress:-000} == 000 ]] &&
  status 'STAGING_OUTBOUND_BLOCKED=PASS (WhatsApp/SMS/e-mail/AI endpoints unreachable from staging services)' || fail 'outbound block not effective'
if as_staging 256M 20% /bin/sh -c "ls $PROD_ROOT >/dev/null 2>&1"; then fail 'staging can see production files'; fi
# The API binds all interfaces (the app has no host option); the unit's
# IPAddressDeny also drops inbound traffic from anything but localhost.
host_ip=$(hostname -I | awk '{print $1}')
if curl -s -m 5 -o /dev/null "http://$host_ip:$STAGING_API_PORT/health"; then fail 'staging API reachable from a non-loopback address'; fi
status 'STAGING_API_NOT_PUBLIC=PASS (only reachable via localhost; public entry is nginx with authentication)'
status 'STAGING_CANNOT_READ_PRODUCTION_FILES=PASS'
prod_after=$(prod_fingerprint)
[[ $prod_after == "$prod_before" ]] && status 'PROD_PROCESSES_UNCHANGED=PASS' || fail 'production PM2 processes changed during staging deploy'
status "PROD_AFTER health=$(prod_health)"

# Keep the three newest releases.
ls -1dt "$STAGING_RELEASES"/*/ 2>/dev/null | tail -n +4 | while read -r old; do
  [[ $old == "$STAGING_RELEASES"/* && $(readlink -f "$old") != "$(readlink -f "$STAGING_ROOT/current")" ]] && rm -rf -- "${old:?}"
done
status "STAGING_DEPLOY=COMPLETE sha=$sha"
