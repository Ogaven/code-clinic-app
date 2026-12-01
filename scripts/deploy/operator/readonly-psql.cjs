#!/usr/bin/env node
// Run one reviewed SQL file against production in a READ-ONLY session, on the
// production host, without printing the connection string.
// Usage: node readonly-psql.cjs FILE.sql
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const root = process.env.CODECLINIC_ROOT || '/var/www/codeclinic'
const file = process.argv[2]
if (!file || !fs.existsSync(file)) { console.error('SQL file required'); process.exit(1) }
const dotenv = require(root + '/apps/api/node_modules/dotenv')
const url = new URL(dotenv.parse(fs.readFileSync(process.env.CODECLINIC_ENV_FILE || root + '/.env')).DATABASE_URL)
if (!['postgres:', 'postgresql:'].includes(url.protocol)) process.exit(1)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))
Object.assign(env, {
  PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: url.pathname.slice(1),
  PGSSLMODE: url.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '10',
  PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=120000',
})
const r = spawnSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], { env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
process.stdout.write(r.stdout || '')
// NOTICE lines carry migration metadata only; errors are summarised without connection details.
process.stdout.write((r.stderr || '').split('\n').filter(l => /^(psql:.*)?(NOTICE|WARNING):/.test(l)).map(l => l.replace(/^psql:[^ ]+ /, '')).join('\n') + '\n')
if (r.status !== 0) { console.log('READONLY_SQL_STATUS=FAILED ' + require('node:path').basename(file)); process.exit(1) }
console.log('READONLY_SQL_STATUS=OK ' + require('node:path').basename(file))
