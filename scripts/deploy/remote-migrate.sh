#!/bin/bash
set -euo pipefail
umask 077
cd /var/www/codeclinic
source scripts/deploy/lib.sh
target="${1:?target SHA required}"
[[ "$target" =~ ^[0-9a-f]{40}$ ]]
acquire_lock "database migration to $target"
work=$(mktemp -d /root/codeclinic-migration.XXXXXX)
git archive "$target" packages/database/prisma scripts/deploy/production-migrations.cjs scripts/deploy/approved-migrations.json | tar -x -C "$work"
# Keep all backups and diagnostics on the production server, not CI.
node "$work/scripts/deploy/production-migrations.cjs" "$work" apply
