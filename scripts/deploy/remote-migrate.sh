#!/bin/bash
set -euo pipefail
umask 077
cd /var/www/codeclinic
source scripts/deploy/lib.sh
target="${1:?target SHA required}"
mode="${2:?mode required}"
[[ "$target" =~ ^[0-9a-f]{40}$ ]]
[[ "$mode" == apply || "$mode" == verify ]]
acquire_lock "database migration to $target"
work=$(mktemp -d /root/codeclinic-migration.XXXXXX)
git archive "$target" packages/database/prisma scripts/deploy/production-migrations.cjs scripts/deploy/approved-migrations.json | tar -x -C "$work"
# Keep all backups and diagnostics on the production server, not CI.
node "$work/scripts/deploy/production-migrations.cjs" "$work" "$mode"

# Report response evidence without exposing IPs, query strings, or payloads.
shopt -s nullglob
logs=(/var/log/nginx/*access*.log*)
if (( ${#logs[@]} )); then
  { zgrep -hE '"POST /ai-suite/webhook(\?[^" ]*)? HTTP/[^"]+" 2[0-9]{2} ' "${logs[@]}" 2>/dev/null || true; } |
    sed -nE 's/^[^[]*\[([^]]+)\].*"POST [^"]+" (2[0-9]{2}) .*/WhatsApp webhook access log: \1 HTTP \2/p' |
    sort -u | tail -5
fi
