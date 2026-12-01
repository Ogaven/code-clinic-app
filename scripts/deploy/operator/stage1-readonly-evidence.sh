#!/usr/bin/env bash
# Stage 1 operator evidence — READ-ONLY. Runs ON the production host via the
# "Treatment Stage 1 operator" workflow. Prints metadata and aggregates only:
# no credentials, connection strings, patient rows or file contents.
set -euo pipefail
umask 077
sha=${1:?reviewed SHA required}
[[ $sha =~ ^[0-9a-f]{40}$ ]]
# Overrides exist only for local testing.
ROOT=${CODECLINIC_ROOT:-/var/www/codeclinic}; BACKUP_ROOT=${CODECLINIC_BACKUP_ROOT:-/root}
cd "$ROOT"
work=$(mktemp -d "$BACKUP_ROOT/codeclinic-stage1-evidence.XXXXXX")
[[ -d ${work:?} ]]
trap 'rm -rf -- "${work:?}/scripts"' EXIT
git archive "$sha" scripts/deploy | tar -x -C "$work"
d="$work/scripts/deploy"
echo "== DEPLOYMENT"
echo "REVIEW_SHA=$sha"
node -e 'const s=require(process.argv[1]);console.log("DEPLOYED_API_SHA="+s.api_sha+"\nDEPLOYED_WEB_SHA="+s.web_sha)' "$ROOT/.deploy-state.json"
{ pm2 jlist 2>/dev/null || echo '[]'; } | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{for(const p of JSON.parse(d))console.log("PM2 "+p.name+" "+p.pm2_env.status)}catch{console.log("PM2 unavailable")}})'
( set +e +o pipefail  # host facts are informational; never abort evidence collection
echo "== HOST CAPABILITY (for an isolated restore on this host)"
echo "OS=$(. /etc/os-release && echo "$PRETTY_NAME") CPUS=$(nproc) MEM_MB=$(free -m | awk '/Mem:/{print $2}') MEM_AVAILABLE_MB=$(free -m | awk '/Mem:/{print $7}')"
df -Pm / /var/tmp /root 2>/dev/null | awk 'NR>1{print "DISK "$6" free_mb="$4" used_pct="$5}' | sort -u
echo "PSQL=$(psql --version) PG_DUMP=$(pg_dump --version)"
echo "LOCAL_PG_SERVER_VERSIONS=$(ls /usr/lib/postgresql 2>/dev/null | tr '\n' ' ' || true)"
for v in /usr/lib/postgresql/*; do [ -x "$v/bin/initdb" ] && echo "LOCAL_INITDB=$v/bin/initdb"; ls "$v/lib" 2>/dev/null | grep -q '^vector' && echo "LOCAL_PGVECTOR=$(basename "$v")"; done || true
echo "POSTGRES_OS_USER=$(id -u postgres >/dev/null 2>&1 && echo yes || echo no) DOCKER=$(command -v docker >/dev/null && echo yes || echo no)"
dpkg-query -W -f='PKG ${Package} ${Version}\n' 'postgresql*' 2>/dev/null | grep -E 'postgresql(-client)?-[0-9]+|pgvector' || true
) 2>/dev/null
( set +e +o pipefail  # staging co-hosting capacity; informational only
echo "== STAGING CAPACITY (read-only host facts; sealed)"
uptime; free -m; swapon --show 2>/dev/null
echo "CGROUP_FS=$(stat -fc %T /sys/fs/cgroup) SYSTEMD=$(systemctl --version | head -1)"
echo "NODE=$(node -v) PNPM=$(pnpm -v 2>/dev/null) PNPM_PATH=$(command -v pnpm) CERTBOT=$(certbot --version 2>&1 | head -1) HTPASSWD=$(command -v htpasswd || echo none)"
du -sh /var/www/* 2>/dev/null
ls -1 /var/www
echo "-- listening TCP ports (port, process)"; ss -Hltnp 2>/dev/null | awk '{split($4,a,":"); p=a[length(a)]; match($0,/users:\(\("[^"]+/); print p, substr($0,RSTART+9,RLENGTH-9)}' | sort -un
echo "-- nginx"; nginx -v 2>&1; ls -1 /etc/nginx/sites-enabled 2>/dev/null
grep -rhoE '^\s*(server_name|listen|ssl_certificate|client_max_body_size|limit_req_zone)[^;]*' /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null | sed 's/^\s*//' | sort -u
for c in $(grep -rhoE '^\s*ssl_certificate\s+[^;]+' /etc/nginx/sites-enabled /etc/nginx/conf.d 2>/dev/null | awk '{print $2}' | sort -u); do
  echo "CERT $c"; openssl x509 -in "$c" -noout -subject -issuer -enddate -ext subjectAltName 2>/dev/null; done
ls -1 /etc/letsencrypt/live 2>/dev/null
echo "-- firewall"; ufw status 2>/dev/null | head -20
echo "-- redis"; redis-cli INFO server 2>/dev/null | grep -E '^redis_version'; redis-cli INFO memory 2>/dev/null | grep -E '^(used_memory_human|maxmemory_human|maxmemory_policy)'; redis-cli CONFIG GET databases 2>/dev/null | tail -1
echo "-- pm2"; pm2 jlist 2>/dev/null | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{for(const p of JSON.parse(d))console.log(p.name,p.pm2_env.status,"mem_mb="+Math.round((p.monit?.memory||0)/1048576),"cpu="+(p.monit?.cpu??""),"restarts="+p.pm2_env.restart_time)}catch{}})'
echo "-- production environment variable NAMES (values never read)"
for f in /var/www/codeclinic/.env /var/www/codeclinic/apps/api/.env /var/www/codeclinic/apps/web/.env /var/www/codeclinic/apps/web/.env.production; do
  [ -f "$f" ] && echo "$f: $(grep -oE '^\s*(export\s+)?[A-Z][A-Z0-9_]*=' "$f" | sed -E 's/^\s*(export\s+)?//;s/=$//' | sort -u | tr '\n' ' ')"; done
echo "-- peak-usage indicators (read-only)"
echo "BOOTED=$(uptime -s) KAMPALA_NOW=$(TZ=Africa/Kampala date +%FT%H:%M)"
for r in memory cpu io; do echo "PSI_$r $(tr '\n' ' ' < /proc/pressure/$r)"; done
grep -E '^(pswpin|pswpout|oom_kill) ' /proc/vmstat | tr '\n' ' '; echo
echo "OOM_EVENTS_30D=$(journalctl -k --since '30 days ago' --no-pager 2>/dev/null | grep -ciE 'out of memory|oom-kill|killed process')"
min=999999; for _ in $(seq 1 60); do a=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo); (( a < min )) && min=$a; sleep 1; done
echo "MEM_AVAILABLE_MIN_60S_MB=$min SWAP_USED_MB=$(free -m | awk '/Swap:/{print $3}')"
if command -v sar >/dev/null; then
  for f in $(ls -1t /var/log/sysstat/sa[0-9]* 2>/dev/null | head -30); do sar -r -f "$f" 2>/dev/null | awk -v f="$(basename "$f")" '/^[0-9]/ && $NF ~ /^[0-9.]+$/ && NR>3 {if($5+0>m)m=$5+0} END{if(m)print "SAR_MAX_MEMUSED_PCT " f " " m}'; done
else echo 'SAR=not-installed'; fi
for log in /var/log/nginx/access.log /var/log/nginx/access.log.1; do
  [ -f "$log" ] && awk '{split($4,a,":"); h=substr(a[1],2)":"a[2]; c[h]++} END{for(k in c) print c[k], k}' "$log" | sort -rn | head -3 | sed "s#^#NGINX_PEAK_HOUR_REQUESTS($(basename "$log")) #"
done
echo "STAGING_CAPACITY_FACTS=COMPLETE"
) 2>/dev/null
echo "== BACKUP ARCHIVES (metadata only)"
for f in "$BACKUP_ROOT"/codeclinic-migration.*/production.dump /var/backups/codeclinic-db/*.dump; do
  [ -f "$f" ] || continue
  toc=$(pg_restore --list "$f" 2>/dev/null) && ok=VALID || ok=INVALID
  echo "BACKUP $(dirname "$f" | xargs basename)/$(basename "$f") bytes=$(wc -c < "$f" | tr -d ' ') mtime_utc=$(date -u -r "$f" +%FT%TZ) sha256=$(sha256sum "$f" | cut -d' ' -f1) archive=$ok" \
    "table_data_entries=$(grep -c ' TABLE DATA ' <<<"$toc" || true)" \
    "$(grep -m1 'Dumped from database version' <<<"$toc" | sed 's/^; *//;s/ /_/g')" \
    "$(grep -m1 'Dumped by pg_dump version' <<<"$toc" | sed 's/^; *//;s/ /_/g')"
done
echo "== MIGRATION BASELINE (#462)"
CODECLINIC_EVIDENCE_DIR=$work node "$d/capture-migration-baseline-evidence.cjs" --write-schema
echo "== STAGE 1 PREFLIGHT"
node "$d/operator/readonly-psql.cjs" "$d/treatment-stage1-readonly-preflight.sql"
echo "== TREATMENT RECONCILIATION (aggregates)"
node "$d/operator/readonly-psql.cjs" "$d/treatment-followup-readonly-counts.sql"
echo "== MANAGED DATABASE CAPACITY"
node "$d/operator/readonly-psql.cjs" "$d/operator/managed-db-capacity.sql"
echo "EVIDENCE_DIR=$work (schema-only dump kept private on this host)"
echo "STAGE1_READONLY_EVIDENCE=COMPLETE"
