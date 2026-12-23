#!/usr/bin/env bash
# Builds a staging release ON A GITHUB RUNNER (never on the staging host).
#   build-release.sh <source checkout> <40-char SHA> <main checkout> <out.tar.gz>
# No secrets are used: the staging environment's values are injected only at
# runtime on the host. The tarball carries main's baseline schema so the host
# never needs git or build tools.
set -euo pipefail
src=${1:?source checkout}; sha=${2:?sha}; main=${3:?main checkout}; out=${4:?output tarball}
[[ $sha =~ ^[0-9a-f]{40}$ ]]
[[ $(git -C "$src" rev-parse HEAD) == "$sha" ]] || { echo 'checkout does not match requested SHA'; exit 1; }
cd "$src"
export NEXT_TELEMETRY_DISABLED=1 CI=1
pnpm install --frozen-lockfile >/dev/null
pnpm rebuild prisma @prisma/engines @prisma/client >/dev/null
pnpm --filter database exec prisma generate >/dev/null
pnpm --filter api build >/dev/null
# Staging-only build flags: internal API address and the visible staging banner.
(cd apps/web && API_URL=http://127.0.0.1:4200 NEXT_PUBLIC_APP_ENV=staging NODE_OPTIONS=--max-old-space-size=4096 ./node_modules/.bin/next build >/dev/null)
[[ -f apps/api/dist/main.js && -d apps/web/.next ]] || { echo 'build outputs missing'; exit 1; }

base=.staging-base
rm -rf -- "${src:?}/$base"
mkdir -p "$base/migrations"
cp "$main/packages/database/prisma/schema.prisma" "$base/schema.prisma"
cp -R "$main/packages/database/prisma/migrations/." "$base/migrations/"
git -C "$main" rev-parse HEAD > "$base/sha"
echo "sha=$sha node=$(node -p 'process.versions.node.split(".")[0]')" > .staging-build

tar -czf "$out" --exclude=./.git --exclude=./apps/web/.next/cache --exclude='./node_modules/.cache' .
echo "STAGING_BUILD=OK size_mb=$(( $(wc -c < "$out") / 1048576 )) node=$(node -v)"
