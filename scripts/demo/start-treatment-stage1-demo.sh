#!/usr/bin/env bash
# Starts a LOCAL, synthetic-only Stage 1 treatment follow-up demonstration.
#   DEMO_PG=postgresql://postgres@localhost:55432 bash scripts/demo/start-treatment-stage1-demo.sh
# Requires a local PostgreSQL with pgvector (DEMO_PG points at its server).
# Builds codeclinic_demo_disposable through the real migration SQL (so the
# append-only history trigger exists), seeds fictitious data, builds the web
# app and starts:  web http://localhost:3100   api http://localhost:4100
# The API runs with a clean environment: no WhatsApp, SMS, e-mail, push or AI
# credentials, and outbound HTTP(S) is pointed at a closed local port, so
# nothing can reach a real patient or provider. Stop with: bash ... stop
set -euo pipefail
repo=$(cd "$(dirname "$0")/../.." && pwd)
state=${DEMO_STATE_DIR:-$HOME/.codeclinic-demo}
mkdir -p "$state"
if [[ ${1:-} == stop ]]; then
  for f in api web; do [[ -f $state/$f.pid ]] && kill "$(cat "$state/$f.pid")" 2>/dev/null || true; done
  lsof -tiTCP:3100 -sTCP:LISTEN | xargs kill 2>/dev/null || true
  lsof -tiTCP:4100 -sTCP:LISTEN | xargs kill 2>/dev/null || true
  echo 'Demo stopped'; exit 0
fi
pg=${DEMO_PG:?Set DEMO_PG, e.g. postgresql://postgres@localhost:55432}
[[ $pg =~ ^postgres(ql)?://[^@/]*@?(localhost|127\.0\.0\.1)(:[0-9]+)?$ ]] || { echo 'DEMO_PG must be a local server URL without a database' >&2; exit 1; }
db="$pg/codeclinic_demo_disposable"
export PATH="$HOME/.local/bin:$PATH"

if [[ ${DEMO_RESET:-0} == 1 ]] || ! psql "$db" -XAtc 'SELECT 1' >/dev/null 2>&1; then
  psql "$pg/postgres" -XAq -c 'DROP DATABASE IF EXISTS codeclinic_demo_disposable WITH (FORCE)' -c 'CREATE DATABASE codeclinic_demo_disposable'
  REHEARSAL_DATABASE_URL=$db bash "$repo/scripts/deploy/rehearse-stage1-on-ledger-schema.sh" | grep -E 'PASS|FAIL'
  psql "$db" -XAq -c "DELETE FROM treatment_plans WHERE id LIKE 'rehearsal-%'" -c "DELETE FROM patients WHERE id LIKE 'rehearsal-%'"
fi
DATABASE_URL=$db node "$repo/scripts/demo/treatment-stage1-demo-seed.cjs" | tee "$state/accounts.txt"

if [[ ${DEMO_SKIP_BUILD:-0} != 1 ]]; then
  (cd "$repo/apps/web" && env -i HOME="$HOME" PATH="$PATH" API_URL=http://localhost:4100 NEXT_TELEMETRY_DISABLED=1 ./node_modules/.bin/next build > "$state/web-build.log" 2>&1) ||
    { echo "Web build failed: $state/web-build.log" >&2; exit 1; }
fi
bash "$0" stop >/dev/null
(cd "$repo/apps/api" && env -i HOME="$HOME" PATH="$PATH" NODE_OPTIONS="--require $repo/scripts/demo/local-dev-shim.cjs" \
  TZ=Africa/Kampala NODE_ENV=development PORT=4100 APP_URL=http://localhost:3100 DATABASE_URL="$db" \
  JWT_SECRET=local-demo-only-jwt-secret-minimum-32-characters JWT_REFRESH_SECRET=local-demo-only-refresh-secret-minimum-32-chars JWT_EXPIRES_IN=12h \
  OPENAI_API_KEY=local-demo-not-a-real-key OPENAI_BASE_URL=http://127.0.0.1:9/v1 ANTHROPIC_BASE_URL=http://127.0.0.1:9 \
  HTTPS_PROXY=http://127.0.0.1:9 HTTP_PROXY=http://127.0.0.1:9 NO_PROXY=localhost,127.0.0.1 \
  nohup ./node_modules/.bin/tsx src/main.ts > "$state/api.log" 2>&1 & echo $! > "$state/api.pid")
(cd "$repo/apps/web" && env -i HOME="$HOME" PATH="$PATH" API_URL=http://localhost:4100 NEXT_TELEMETRY_DISABLED=1 \
  nohup ./node_modules/.bin/next start -p 3100 > "$state/web.log" 2>&1 & echo $! > "$state/web.pid")
for _ in $(seq 1 60); do curl -sf localhost:4100/health >/dev/null && curl -sf -o /dev/null localhost:3100/login && break; sleep 2; done
curl -sf localhost:4100/health >/dev/null || { echo "API did not start: $state/api.log" >&2; exit 1; }
echo "DEMO_READY  open http://localhost:3100/login  (accounts: $state/accounts.txt)"
