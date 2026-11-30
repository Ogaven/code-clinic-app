# Shared settings for the Code Clinic staging environment. Sourced by the
# provision and deploy scripts, which run as root on the staging host.
# Nothing here touches the production application (/var/www/codeclinic, PM2,
# its .env, its nginx site or its database).
set -euo pipefail
umask 027

STAGING_DOMAIN=${STAGING_DOMAIN:-staging.codeclinicemr.com}
STAGING_USER=ccstaging
STAGING_ROOT=/srv/codeclinic-staging
STAGING_ENV_DIR=$STAGING_ROOT/shared/env
STAGING_UPLOADS=$STAGING_ROOT/shared/uploads
STAGING_HOME=$STAGING_ROOT/home
STAGING_REPO=$STAGING_ROOT/repo.git
STAGING_RELEASES=$STAGING_ROOT/releases
STAGING_API_PORT=4200
STAGING_WEB_PORT=3200
STAGING_DB=codeclinic_staging
STAGING_DB_ROLE=codeclinic_staging
PROD_ROOT=/var/www/codeclinic
GITHUB_REPO=https://github.com/Ogaven/code-clinic-app.git
LOCK=/run/lock/codeclinic-staging.lock

status() { echo "$*"; }
blocked() { echo "STAGING_BLOCKED: $*"; exit 2; }
fail() { echo "STAGING_FAILED: $*"; exit 1; }

# Runs a command as the staging user inside a resource-capped, sandboxed
# transient unit. Production paths and /root are invisible to it.
as_staging() {
  local mem=$1 cpu=$2; shift 2
  systemd-run --quiet --wait --pipe --collect --uid="$STAGING_USER" --gid="$STAGING_USER" \
    -p MemoryMax="$mem" -p CPUQuota="$cpu" -p Nice=15 -p IOSchedulingClass=idle \
    -p InaccessiblePaths="$PROD_ROOT" -p InaccessiblePaths=/root -p ProtectHome=yes \
    -p PrivateTmp=yes -p NoNewPrivileges=yes \
    --setenv=HOME="$STAGING_HOME" --setenv=PATH="$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin" \
    --setenv=NEXT_TELEMETRY_DISABLED=1 --setenv=CI=1 "$@"
}

# Snapshot of the production application's processes, for before/after proof.
prod_fingerprint() {
  { pm2 jlist 2>/dev/null || echo '[]'; } | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{console.log(JSON.parse(d).map(p=>p.name+":"+p.pid+":"+p.pm2_env.restart_time+":"+p.pm2_env.status).sort().join(" "))}catch{console.log("pm2-unavailable")}})'
}
prod_health() {
  curl -s -o /dev/null -m 15 -w '%{http_code}' https://codeclinicemr.com/ || echo 000
}
