#!/usr/bin/env node
// Emits shell exports for a database session. Callers capture it with
// eval "$(node db-env.cjs ...)" so values never reach logs. Modes:
//   prod-readonly        production app database, read-only session
//   managed-admin NAME   production cluster session used ONLY to CREATE/DROP rehearsal DB NAME
//   managed NAME         isolated rehearsal database NAME on the same cluster
//   url-managed NAME     Prisma URL for rehearsal database NAME
const fs = require('node:fs')
const root = process.env.CODECLINIC_ROOT || '/var/www/codeclinic'
const dotenv = require(root + '/apps/api/node_modules/dotenv')
const url = new URL(dotenv.parse(fs.readFileSync(process.env.CODECLINIC_ENV_FILE || root + '/.env')).DATABASE_URL)
const [mode, name] = process.argv.slice(2)
const prodDb = url.pathname.slice(1)
if (mode !== 'prod-readonly' && !/^codeclinic_stage1_rehearsal_[0-9]{8}t[0-9]{6}$/.test(name || '')) { console.error('Refusing: rehearsal database name'); process.exit(1) }
if (name === prodDb) { console.error('Refusing: production database'); process.exit(1) }
const q = v => "'" + String(v).replace(/'/g, "'\\''") + "'"
const base = {
  PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password),
  PGSSLMODE: url.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '10',
}
const out = vars => console.log(Object.entries(vars).map(([k, v]) => `export ${k}=${q(v)}`).join('\n') + '\nunset PGSERVICE PGHOSTADDR')
if (mode === 'prod-readonly') out({ ...base, PGDATABASE: prodDb, PGOPTIONS: '-c default_transaction_read_only=on' })
else if (mode === 'managed-admin') out({ ...base, PGDATABASE: prodDb, PGOPTIONS: '' })
else if (mode === 'managed') out({ ...base, PGDATABASE: name, PGOPTIONS: '' })
else if (mode === 'url-managed') { const u = new URL(url.href); u.pathname = '/' + name; console.log(u.href) }
else process.exit(1)
