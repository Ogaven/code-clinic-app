#!/usr/bin/env node
// Emits shell exports for a CLUSTER-ADMIN session used only by the staging
// provisioner to create the staging role and database (and, as an isolation
// test, to confirm that role cannot read production). Values never reach
// logs: the caller captures this with eval "$(node cluster-admin-env.cjs DB)".
// DB must be 'codeclinic_staging' or 'postgres'; the production application
// database is never selected here.
const fs = require('node:fs')
const root = '/var/www/codeclinic'
const dotenv = require(root + '/apps/api/node_modules/dotenv')
const url = new URL(dotenv.parse(fs.readFileSync(root + '/.env')).DATABASE_URL)
const db = process.argv[2]
if (!['codeclinic_staging', 'postgres'].includes(db)) { console.error('Refusing: unexpected database'); process.exit(1) }
if (db === url.pathname.slice(1)) { console.error('Refusing: production database'); process.exit(1) }
const q = v => "'" + String(v).replace(/'/g, "'\\''") + "'"
const vars = {
  PGHOST: url.hostname, PGPORT: url.port || '5432', PGUSER: decodeURIComponent(url.username),
  PGPASSWORD: decodeURIComponent(url.password), PGDATABASE: db,
  PGSSLMODE: url.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '10', PGOPTIONS: '',
  PROD_DB_NAME: url.pathname.slice(1),
}
console.log(Object.entries(vars).map(([k, v]) => `export ${k}=${q(v)}`).join('\n') + '\nunset PGSERVICE PGHOSTADDR')
