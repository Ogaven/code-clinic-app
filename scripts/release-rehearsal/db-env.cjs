#!/usr/bin/env node
// Emits shell exports for a READ-ONLY production session. Callers capture it
// with eval "$(node db-env.cjs)" so values never reach any log or artifact.
// This is the only production access the release rehearsal has.
const fs = require('node:fs')
const root = process.env.CODECLINIC_ROOT || '/var/www/codeclinic'
const dotenv = require(root + '/apps/api/node_modules/dotenv')
const url = new URL(dotenv.parse(fs.readFileSync(root + '/.env')).DATABASE_URL)
if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') { console.error('Refusing: unexpected database protocol'); process.exit(1) }
const q = v => "'" + String(v).replace(/'/g, "'\\''") + "'"
const vars = {
  PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
  PGDATABASE: url.pathname.slice(1), PGSSLMODE: url.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '10',
  // Every statement in this session is read-only, including pg_dump's.
  PGOPTIONS: '-c default_transaction_read_only=on',
}
console.log(Object.entries(vars).map(([k, v]) => `export ${k}=${q(v)}`).join('\n') + '\nunset PGSERVICE PGHOSTADDR')
