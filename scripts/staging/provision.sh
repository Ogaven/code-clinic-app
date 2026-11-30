#!/usr/bin/env bash
# One-time, idempotent provisioning of the isolated staging environment on the
# staging host. Run as root by the "Staging" workflow (task=provision), which
# requires environment approval and seals this script's output.
#
# Creates: OS user ccstaging, /srv/codeclinic-staging, a dedicated database
# role + database on the managed cluster (no access to production), generated
# secrets, hardened systemd services with memory/CPU caps and a kernel-level
# outbound block, and an nginx HTTPS site behind basic authentication.
# Never touches /var/www/codeclinic, PM2, production .env or production data.
# shellcheck source=lib.sh
source "$(dirname "$0")/lib.sh"
exec 9>"$LOCK"; flock -n 9 || fail 'another staging operation is running'

prod_before=$(prod_fingerprint); health_before=$(prod_health)
status "PROD_BEFORE health=$health_before"; [[ $health_before == 200 ]] && status "PROD_HEALTH_BEFORE=OK" || status "PROD_HEALTH_BEFORE=FAIL"

# 1. Capacity: refuse rather than squeeze production.
mem_avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
disk_free=$(df -Pm / | awk 'NR==2{print $4}')
cpus=$(nproc); load1=$(cut -d' ' -f1 /proc/loadavg)
status "CAPACITY mem_available_mb=$mem_avail disk_free_mb=$disk_free cpus=$cpus load1=$load1"
# Staging's hard caps plus a reserve for production must actually be free now.
need_mb=$(( ${API_MEM_MAX_MB:-450} + ${WEB_MEM_MAX_MB:-400} + ${PROD_RESERVE_MB:-400} ))
(( mem_avail >= need_mb )) || blocked "only ${mem_avail} MB RAM available; staging caps + production reserve need ${need_mb} MB"
(( disk_free >= ${STAGING_MIN_DISK_MB:-8000} )) || blocked "only ${disk_free} MB disk free (needs ${STAGING_MIN_DISK_MB:-8000} MB)"
awk -v l="$load1" -v c="$cpus" 'BEGIN{exit !(l < c*0.7)}' || blocked "host load $load1 is too high for $cpus CPUs"
[[ $(stat -fc %T /sys/fs/cgroup) == cgroup2fs ]] || blocked 'cgroup v2 is required for enforced resource caps and egress blocking'
(( $(systemctl --version | awk 'NR==1{print $2}') >= 240 )) || blocked 'systemd 240+ is required'
node_bin=$(command -v node) || blocked 'node is not installed'
[[ $node_bin != /root/* ]] || blocked "node is installed under /root ($node_bin); the sandbox hides /root, install a system-wide Node first"
command -v psql >/dev/null && command -v nginx >/dev/null || blocked 'psql and nginx are required'
for p in "$STAGING_API_PORT" "$STAGING_WEB_PORT"; do
  if ss -Hltn "sport = :$p" | grep -q . && ! systemctl is-active --quiet "codeclinic-staging-$([[ $p == "$STAGING_API_PORT" ]] && echo api || echo web)"; then
    blocked "port $p is already in use"
  fi
done
status 'CAPACITY_CHECK=PASS'

# 2. OS user and directories (production tree stays root-only and invisible).
id "$STAGING_USER" >/dev/null 2>&1 || useradd --system --home-dir "$STAGING_HOME" --shell /usr/sbin/nologin "$STAGING_USER"
install -d -o root -g "$STAGING_USER" -m 750 "$STAGING_ROOT" "$STAGING_ROOT/shared"
install -d -o root -g "$STAGING_USER" -m 750 "$STAGING_ENV_DIR"
install -d -o "$STAGING_USER" -g "$STAGING_USER" -m 750 "$STAGING_UPLOADS" "$STAGING_HOME" "$STAGING_RELEASES"
install -d -o root -g root -m 700 "$STAGING_ROOT/secrets"

# 3. Secrets (generated here, never printed in logs; sealed output only).
gen() { openssl rand -hex "$1"; }
secret_file=$STAGING_ROOT/secrets/generated.env
if [[ ! -f $secret_file ]]; then
  {
    echo "JWT_SECRET=$(gen 48)"
    echo "JWT_REFRESH_SECRET=$(gen 48)"
    echo "STAGING_DB_PASSWORD=$(gen 24)"
    echo "DEMO_PASSWORD=Cc-$(gen 8)-Demo"
    echo "BASIC_AUTH_USER=codeclinic"
    echo "BASIC_AUTH_PASSWORD=$(gen 12)"
  } > "$secret_file"
  chmod 600 "$secret_file"
fi
# shellcheck disable=SC1090
source "$secret_file"

# 4. Dedicated database role and database on the existing managed cluster.
eval "$(node "$(dirname "$0")/cluster-admin-env.cjs" postgres)"
psql -XAq -v ON_ERROR_STOP=1 -v role="$STAGING_DB_ROLE" -v pw="$STAGING_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 15', :'role', :'pw')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role') \gexec
SELECT format('ALTER ROLE %I PASSWORD %L', :'role', :'pw') \gexec
SQL
if [[ $(psql -XAtc "SELECT count(*) FROM pg_database WHERE datname = '$STAGING_DB'") == 0 ]]; then
  psql -XAq -v ON_ERROR_STOP=1 -c "CREATE DATABASE $STAGING_DB OWNER $STAGING_DB_ROLE"
fi
eval "$(node "$(dirname "$0")/cluster-admin-env.cjs" codeclinic_staging)"
psql -XAq -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION IF NOT EXISTS vector' -c "ALTER SCHEMA public OWNER TO $STAGING_DB_ROLE"
db_host=$PGHOST; db_port=$PGPORT; db_ssl=$PGSSLMODE; prod_db=$PROD_DB_NAME
# Isolation proof: the staging role must not be able to read production tables.
probe=$(PGUSER=$STAGING_DB_ROLE PGPASSWORD=$STAGING_DB_PASSWORD PGDATABASE=$prod_db \
  psql -XAtc 'SELECT count(*) FROM patients' 2>&1 || true)
if [[ $probe =~ ^[0-9]+$ ]]; then fail 'staging role can read production patients; isolation not achieved'; fi
status 'STAGING_DB_ISOLATION=PASS (staging role cannot read production tables)'
unset PGPASSWORD

# 5. Application environment (no messaging, AI, payment, storage or push keys).
# Values are double-quoted: read identically by systemd EnvironmentFile and bash.
db_url="postgresql://$STAGING_DB_ROLE:$STAGING_DB_PASSWORD@$db_host:$db_port/$STAGING_DB?sslmode=$db_ssl&connection_limit=5"
cat > "$STAGING_ENV_DIR/api.env" <<ENV
NODE_ENV="production"
CODECLINIC_ENV="staging"
TZ="Africa/Kampala"
PORT="$STAGING_API_PORT"
APP_URL="https://$STAGING_DOMAIN"
DATABASE_URL="$db_url"
JWT_SECRET="$JWT_SECRET"
JWT_REFRESH_SECRET="$JWT_REFRESH_SECRET"
JWT_EXPIRES_IN="12h"
OPENAI_API_KEY="staging-disabled"
OPENAI_BASE_URL="http://127.0.0.1:9/v1"
ANTHROPIC_BASE_URL="http://127.0.0.1:9"
HTTPS_PROXY="http://127.0.0.1:9"
HTTP_PROXY="http://127.0.0.1:9"
NO_PROXY="127.0.0.1,localhost"
NODE_OPTIONS="--require $STAGING_ROOT/shared/runtime-shim.cjs --max-old-space-size=${API_HEAP_MB:-320}"
ENV
cat > "$STAGING_ENV_DIR/web.env" <<ENV
NODE_ENV="production"
PORT="$STAGING_WEB_PORT"
HOSTNAME="127.0.0.1"
API_URL="http://127.0.0.1:$STAGING_API_PORT"
NEXT_PUBLIC_APP_ENV="staging"
NEXT_TELEMETRY_DISABLED="1"
NODE_OPTIONS="--max-old-space-size=${WEB_HEAP_MB:-256}"
ENV
chown root:"$STAGING_USER" "$STAGING_ENV_DIR"/*.env; chmod 640 "$STAGING_ENV_DIR"/*.env
install -o root -g "$STAGING_USER" -m 644 "$(dirname "$0")/runtime-shim.cjs" "$STAGING_ROOT/shared/runtime-shim.cjs"

# 6. Hardened services: caps protect production; IPAddressDeny blocks every
# outbound connection except localhost and the staging database host.
mapfile -t db_ips < <(getent ahostsv4 "$db_host" | awk '{print $1}' | sort -u)
(( ${#db_ips[@]} )) || fail 'cannot resolve database host'
allow="localhost ${db_ips[*]}"
for svc in api web; do
  if [[ $svc == api ]]; then dir=apps/api; cmd="$node_bin dist/main.js"; max=${API_MEM_MAX_MB:-450}; high=${API_MEM_HIGH_MB:-380}; else dir=apps/web; cmd="$node_bin node_modules/next/dist/bin/next start -p $STAGING_WEB_PORT -H 127.0.0.1"; max=${WEB_MEM_MAX_MB:-400}; high=${WEB_MEM_HIGH_MB:-320}; fi
  cat > "/etc/systemd/system/codeclinic-staging-$svc.service" <<UNIT
[Unit]
Description=Code Clinic STAGING $svc (synthetic data; isolated from production)
After=network-online.target

[Service]
User=$STAGING_USER
Group=$STAGING_USER
WorkingDirectory=$STAGING_ROOT/current/$dir
EnvironmentFile=$STAGING_ENV_DIR/$svc.env
ExecStart=$cmd
Restart=on-failure
RestartSec=5
MemoryMax=${max}M
MemoryHigh=${high}M
MemorySwapMax=0
CPUQuota=${STAGING_CPU_QUOTA:-30%}
OOMScoreAdjust=900
Nice=10
IOSchedulingClass=idle
TasksMax=256
IPAddressDeny=any
IPAddressAllow=$allow
InaccessiblePaths=$PROD_ROOT /root
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$STAGING_UPLOADS
PrivateTmp=yes
NoNewPrivileges=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes

[Install]
WantedBy=multi-user.target
UNIT
done
systemctl daemon-reload
systemctl enable codeclinic-staging-api codeclinic-staging-web >/dev/null 2>&1
status "STAGING_SERVICES=OK (MemoryMax ${API_MEM_MAX_MB:-450}M/${WEB_MEM_MAX_MB:-400}M, CPUQuota ${STAGING_CPU_QUOTA:-30%} each, OOMScoreAdjust 900, outbound limited to localhost + staging DB)"

# 7. HTTPS site behind basic authentication.
cert=; key=
directive() { grep -rhoE "(^|[;{[:space:]])$1[[:space:]]+[^;[:space:]]+" /etc/nginx/sites-enabled/ /etc/nginx/conf.d/ 2>/dev/null | awk '{print $NF}' | sort -u; }
mapfile -t certs < <(directive ssl_certificate)
mapfile -t keys < <(directive ssl_certificate_key)
for f in "${certs[@]}"; do
  [[ -f $f ]] || continue
  sans=$(openssl x509 -in "$f" -noout -ext subjectAltName 2>/dev/null || true)
  grep -qE "DNS:(${STAGING_DOMAIN//./\\.}|\\*\\.${STAGING_DOMAIN#*.})([,[:space:]]|$)" <<<"$sans" || continue
  pub=$(openssl x509 -in "$f" -noout -pubkey 2>/dev/null)
  for k in "${keys[@]}"; do   # pair by public key, not by directory naming
    [[ -f $k && $(openssl pkey -in "$k" -pubout 2>/dev/null) == "$pub" ]] && { cert=$f; key=$k; break 2; }
  done
done
[[ -n $cert && -n $key && -f $key ]] || blocked "no existing certificate covers $STAGING_DOMAIN (a Cloudflare Origin certificate for *.${STAGING_DOMAIN#*.} or a Let's Encrypt certificate is needed)"
htfile=/etc/nginx/codeclinic-staging.htpasswd
printf '%s:%s\n' "$BASIC_AUTH_USER" "$(openssl passwd -apr1 "$BASIC_AUTH_PASSWORD")" > "$htfile"
chown root:www-data "$htfile"; chmod 640 "$htfile"
site=/etc/nginx/sites-available/codeclinic-staging
cat > "$site" <<NGINX
# Code Clinic STAGING (synthetic data). Managed by scripts/staging/provision.sh.
server {
    listen 80;
    listen [::]:80;
    server_name $STAGING_DOMAIN;
    return 301 https://\$host\$request_uri;
}
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $STAGING_DOMAIN;
    ssl_certificate $cert;
    ssl_certificate_key $key;
    auth_basic "Code Clinic STAGING - authorised testers only";
    auth_basic_user_file $htfile;
    add_header X-Robots-Tag "noindex, nofollow" always;
    add_header X-Environment "staging" always;
    client_max_body_size 10m;
    location / {
        proxy_pass http://127.0.0.1:$STAGING_WEB_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 60s;
    }
}
NGINX
ln -sfn "$site" /etc/nginx/sites-enabled/codeclinic-staging
if ! nginx -t >/dev/null 2>&1; then rm -f /etc/nginx/sites-enabled/codeclinic-staging; fail 'nginx configuration test failed; staging site removed, production config untouched'; fi
systemctl reload nginx
status 'STAGING_NGINX=OK (HTTPS + basic auth, graceful reload)'

prod_after=$(prod_fingerprint); health_after=$(prod_health)
[[ $prod_after == "$prod_before" ]] && status 'PROD_PROCESSES_UNCHANGED=PASS' || fail 'production PM2 processes changed during provisioning'
status "PROD_AFTER health=$health_after"; [[ $health_after == 200 ]] && status "PROD_HEALTH_AFTER=OK" || status "PROD_HEALTH_AFTER=FAIL"
echo "-- sealed credentials (operator only) --"
echo "STAGING_URL=https://$STAGING_DOMAIN"
echo "BASIC_AUTH_USER=$BASIC_AUTH_USER BASIC_AUTH_PASSWORD=$BASIC_AUTH_PASSWORD"
echo "DEMO_PASSWORD=$DEMO_PASSWORD (all demo.*@codeclinic-demo.invalid accounts)"
status 'STAGING_PROVISION=COMPLETE'
