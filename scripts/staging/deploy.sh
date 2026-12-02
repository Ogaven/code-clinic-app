#!/usr/bin/env bash
# Deploys a PREBUILT staging release (built by GitHub Actions, not on this host).
#   deploy.sh <40-char SHA> <release.tar.gz>
# Run as root by the "Staging" workflow; this script comes from main (trusted).
# The tarball holds branch code, so it is unpacked and run only as the
# unprivileged staging user inside resource-capped sandboxes that cannot see
# production files and (at runtime) cannot make outbound connections.
# No compilation happens on this host. Never touches PM2, /var/www/codeclinic,
# production environment or the production database.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
sha=${1:?commit SHA}; tarball=${2:?prebuilt release tarball}
[[ $sha =~ ^[0-9a-f]{40}$ && -f $tarball ]] || fail 'invalid SHA or missing tarball'
[[ -f $STAGING_ENV_DIR/api.env ]] || blocked 'staging is not provisioned (run task=provision first)'
exec 9>"$LOCK"; flock -n 9 || fail 'another staging operation is running'
prod_before=$(prod_fingerprint)
h=$(prod_health); status "PROD_BEFORE health=$h"; [[ $h == 200 ]] && status "PROD_HEALTH_BEFORE=OK" || status "PROD_HEALTH_BEFORE=FAIL"
mem_avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
(( mem_avail >= ${STAGING_DEPLOY_MIN_MEM_MB:-600} )) || blocked "only ${mem_avail} MB RAM available; not deploying next to production now"
status "CAPACITY mem_available_mb=$mem_avail"

# Read single values; never export the staging environment (it contains a
# deliberately dead proxy) into this root shell.
env_value() { (set -a; source "$1"; printf '%s' "${!2}"); }
DATABASE_URL=$(env_value "$STAGING_ENV_DIR/api.env" DATABASE_URL)
DEMO_PASSWORD=$(env_value "$STAGING_ROOT/secrets/generated.env" DEMO_PASSWORD)
BASIC_AUTH_USER=$(env_value "$STAGING_ROOT/secrets/generated.env" BASIC_AUTH_USER)
BASIC_AUTH_PASSWORD=$(env_value "$STAGING_ROOT/secrets/generated.env" BASIC_AUTH_PASSWORD)
[[ $DATABASE_URL == "postgresql://$STAGING_DB_ROLE:"* && $DATABASE_URL == *"/$STAGING_DB?"* ]] || fail 'staging DATABASE_URL is not the staging database'

# 1. Unpack as the staging user (no network, production invisible).
release=$STAGING_RELEASES/$(date -u +%Y%m%dT%H%M%S)-${sha:0:12}
install -d -o "$STAGING_USER" -g "$STAGING_USER" -m 750 "$release"
install -o "$STAGING_USER" -g "$STAGING_USER" -m 640 "$tarball" "$release.tar.gz"
as_staging 512M 50% -p IPAddressDeny=any /bin/tar -xzf "$release.tar.gz" -C "$release" --no-same-owner
rm -f -- "${release:?}.tar.gz"
marker=$(head -c 200 "$release/.staging-build" 2>/dev/null || true)
[[ $marker == "sha=$sha node="* ]] || fail 'release marker does not match the requested commit'
built_node=${marker##*node=}; built_node=${built_node%%[^0-9]*}
host_node=$("$(command -v node)" -p 'process.versions.node.split(".")[0]')
[[ $built_node == "$host_node" ]] || fail "release built for Node $built_node but host runs Node $host_node"
ln -sfn "$STAGING_UPLOADS" "$release/apps/api/uploads"
status "RELEASE ${release##*/}"
status 'STAGING_PREBUILT_RELEASE=OK (built on GitHub Actions; no compilation on this host)'

# 2. Staging database only. A fresh staging DB is built at main's schema (shipped
# in the release by the build job) with a staging-only ledger, then migrated.
psql_url="${DATABASE_URL%%\?*}?sslmode=$(sed -nE 's/.*[?&]sslmode=([a-z-]+).*/\1/p' <<<"$DATABASE_URL")"
db_psql() { as_staging 256M 30% "$(command -v psql)" "$psql_url" -XAq -v ON_ERROR_STOP=1 "$@"; }
prisma_bin=$release/packages/database/node_modules/.bin/prisma
if [[ $(db_psql -tc "SELECT to_regclass('public._prisma_migrations') IS NULL") == t ]]; then
  base=$release/.staging-base
  [[ -f $base/schema.prisma && -d $base/migrations ]] || fail 'release lacks the main baseline schema'
  as_staging 768M 50% --working-directory="$release/packages/database" "$prisma_bin" migrate diff \
    --from-empty --to-schema-datamodel "$base/schema.prisma" --script > "$STAGING_ROOT/shared/.base.sql"
  chown "$STAGING_USER" "$STAGING_ROOT/shared/.base.sql"
  db_psql -1 -f "$STAGING_ROOT/shared/.base.sql"
  db_psql -c 'CREATE TABLE "_prisma_migrations" (id varchar(36) PRIMARY KEY, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)' \
    -c "INSERT INTO _prisma_migrations VALUES (md5('0_init'), repeat('0', 64), now(), '0_init', 'staging placeholder', NULL, now(), 1)"
  for dir in "$base"/migrations/*/; do
    m=$(basename "$dir"); [[ $m =~ ^[0-9]{14}_[A-Za-z0-9_]+$ ]] || continue
    sum=$(sha256sum "$dir/migration.sql" | cut -d' ' -f1)
    db_psql -c "INSERT INTO _prisma_migrations VALUES (md5('$m'), '$sum', now(), '$m', 'staging baseline', NULL, now(), 1)"
  done
  status "STAGING_DB_BOOTSTRAP=OK base=$(head -c 12 "$base/sha" 2>/dev/null)"
fi
as_staging 768M 50% --working-directory="$release/packages/database" --setenv=DATABASE_URL="$DATABASE_URL" \
  "$prisma_bin" migrate deploy >/dev/null || fail 'staging migrations failed'
status 'STAGING_MIGRATIONS=OK (staging database only)'

# 3. Synthetic demonstration data (fictitious patients and staff only).
if [[ -f $release/scripts/demo/treatment-stage1-demo-seed.cjs ]]; then
  as_staging 512M 50% --working-directory="$release" --setenv=DATABASE_URL="$DATABASE_URL" --setenv=CODECLINIC_ENV=staging \
    --setenv=DEMO_PASSWORD="$DEMO_PASSWORD" "$(command -v node)" scripts/demo/treatment-stage1-demo-seed.cjs >/dev/null || fail 'demo seed failed'
  status 'STAGING_DEMO_SEED=OK'
fi

# 4. Switch, verify, roll back on failure.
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
[[ $code_noauth == 401 && $code_auth == 200 ]] && status 'STAGING_ACCESS_CONTROL=PASS (HTTPS; 401 without credentials, 200 with)' || fail "nginx access check unexpected ($code_noauth/$code_auth)"

# 5. Isolation proofs.
egress=$(systemd-run --quiet --wait --pipe --collect --uid="$STAGING_USER" -p IPAddressDeny=any -p IPAddressAllow=localhost \
  curl -s -m 8 -o /dev/null -w '%{http_code}' https://graph.facebook.com/ 2>/dev/null || true)
[[ $(systemctl show codeclinic-staging-api -p IPAddressDeny --value) == *0.0.0.0/0* && ${egress:-000} == 000 ]] &&
  status 'STAGING_OUTBOUND_BLOCKED=PASS (WhatsApp/SMS/e-mail/AI endpoints unreachable from staging services)' || fail 'outbound block not effective'
if as_staging 128M 10% /bin/sh -c "ls $PROD_ROOT >/dev/null 2>&1"; then fail 'staging can see production files'; fi
status 'STAGING_CANNOT_READ_PRODUCTION_FILES=PASS'
host_ip=$(hostname -I | awk '{print $1}')
if curl -s -m 5 -o /dev/null "http://$host_ip:$STAGING_API_PORT/health"; then fail 'staging API reachable from a non-loopback address'; fi
status 'STAGING_API_NOT_PUBLIC=PASS (only reachable via localhost; public entry is nginx with authentication)'
for svc in api web; do
  status "STAGING_LIMITS_$svc=OK $(systemctl show "codeclinic-staging-$svc" -p MemoryMax -p MemoryHigh -p CPUQuotaPerSecUSec -p OOMScoreAdjust | tr '\n' ' ')"
done
prod_after=$(prod_fingerprint)
[[ $prod_after == "$prod_before" ]] && status 'PROD_PROCESSES_UNCHANGED=PASS' || fail 'production PM2 processes changed during staging deploy'
h=$(prod_health); status "PROD_AFTER health=$h mem_available_mb=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)"; [[ $h == 200 ]] && status "PROD_HEALTH_AFTER=OK" || status "PROD_HEALTH_AFTER=FAIL"

# Keep the two newest releases (disk on a shared host).
ls -1dt "$STAGING_RELEASES"/*/ 2>/dev/null | tail -n +3 | while read -r old; do
  [[ $old == "$STAGING_RELEASES"/* && $(readlink -f "$old") != "$(readlink -f "$STAGING_ROOT/current")" ]] && rm -rf -- "${old:?}"
done
status "STAGING_DEPLOY=COMPLETE sha=$sha"
