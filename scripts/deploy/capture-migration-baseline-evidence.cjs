#!/usr/bin/env node
// Issue #462 — READ-ONLY baseline evidence for the historical `0_init` migration.
// Run ONLY by the authorized production operator, on the production server:
//   cd /var/www/codeclinic && node scripts/deploy/capture-migration-baseline-evidence.cjs [--write-schema]
// Prints aggregate migration metadata and hashes only: never credentials,
// connection strings, SQL row data or patient information. The database
// session is forced read-only. With --write-schema it also saves a
// schema-only dump (DDL, no rows) to /root with mode 0600 for private review.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { spawnSync } = require('node:child_process')
// Overrides exist only for local testing against a disposable database.
const root = process.env.CODECLINIC_ROOT || '/var/www/codeclinic'
process.chdir(root)
process.umask(0o077)
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const dotenv = require(root + '/apps/api/node_modules/dotenv')
const url = new URL(dotenv.parse(fs.readFileSync(process.env.CODECLINIC_ENV_FILE || '.env')).DATABASE_URL)
if (!['postgres:', 'postgresql:'].includes(url.protocol)) throw Error('Unexpected database protocol')
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PG')))
Object.assign(env, {
  PGHOST: url.hostname, PGPORT: url.port, PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: url.pathname.slice(1),
  PGSSLMODE: url.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '10',
  PGOPTIONS: '-c default_transaction_read_only=on',
})
function run(tool, args) {
  const r = spawnSync(tool, args, { env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
  if (r.status !== 0) { console.error(`${tool} failed (output suppressed)`); process.exit(1) }
  return r.stdout
}
const q = sql => run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-Atc', sql]).trim()

console.log('SERVER_VERSION=' + q('SHOW server_version'))
console.log('EXTENSIONS=' + q("SELECT string_agg(extname || '@' || extversion, ',' ORDER BY extname) FROM pg_extension"))
console.log('READ_ONLY_SESSION=' + q('SHOW default_transaction_read_only'))
const ledger = q(`SELECT migration_name || '|' || checksum || '|' || coalesce(to_char(finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"'),'') || '|' || (rolled_back_at IS NOT NULL) || '|' || applied_steps_count
  FROM _prisma_migrations ORDER BY started_at, migration_name`).split('\n').filter(Boolean).map(line => {
  const [name, checksum, finished, rolledBack, steps] = line.split('|')
  return { name, checksum, finished, rolledBack: rolledBack === 'true', steps: Number(steps) }
})
const dir = path.join(root, 'packages/database/prisma/migrations')
for (const row of ledger) {
  const file = path.join(dir, row.name, 'migration.sql')
  const local = fs.existsSync(file) ? sha(fs.readFileSync(file)) : null
  console.log(`LEDGER ${row.name} finished=${row.finished || 'NO'} rolled_back=${row.rolledBack} steps=${row.steps} ` +
    `checksum=${row.checksum} server_file=${local ? (local === row.checksum ? 'MATCH' : 'DIFFERENT:' + local) : 'ABSENT'}`)
}
// Where the untracked baseline may still exist from before migrations were committed (see c177d944).
const tracked = new Set(run('git', ['ls-files', 'packages/database/prisma/migrations']).split('\n'))
for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
  const file = path.join('packages/database/prisma/migrations', name, 'migration.sql')
  if (fs.existsSync(path.join(root, file)) && !tracked.has(file)) console.log(`UNTRACKED_MIGRATION_FILE ${name} sha256=${sha(fs.readFileSync(path.join(root, file)))}`)
}
// Same pipeline as scripts/deploy/rehearse-treatment-stage1.sh for comparable fingerprints.
const schema = run('pg_dump', ['--schema-only', '--no-owner', '--no-privileges']).replace(/^\\(un)?restrict\s.*\n/gm, '')
console.log('PG_DUMP_VERSION=' + spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout.trim())
console.log('SCHEMA_SHA256=' + sha(schema))
if (process.argv.includes('--write-schema')) {
  const out = `${process.env.CODECLINIC_EVIDENCE_DIR || '/root'}/codeclinic-schema-only-${new Date().toISOString().slice(0, 10)}.sql`
  fs.writeFileSync(out, schema, { mode: 0o600 })
  console.log('SCHEMA_ONLY_DUMP_WRITTEN=' + out + ' (DDL only; keep private; review before sharing)')
}
console.log('BASELINE_EVIDENCE=COMPLETE')
