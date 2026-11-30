// Read-only production measurements. No patient, conversation, text or error fields.
'use strict'

const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { spawnSync } = require('node:child_process')

try {
  const load = createRequire('/var/www/codeclinic/apps/api/package.json')
  const config = load('dotenv').parse(readFileSync('/var/www/codeclinic/.env'))
  const database = new URL(config.DATABASE_URL)
  const result = spawnSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1', '-c', `
    SELECT json_agg(usage) FROM (
      SELECT CASE WHEN model IN ('gpt-5.6-sol','gpt-5.6-luna','deepseek-flash','deepseek-v4-pro')
        THEN model ELSE 'other' END AS model,
        count(*) AS requests, sum("inputTokens") AS input,
        sum("cachedInputTokens") AS cached, sum("outputTokens") AS output
      FROM ai_usage_logs
      WHERE "createdAt" >= now() - interval '28 days' AND succeeded
      GROUP BY 1 ORDER BY 1
    ) AS usage
  `], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, PGHOST: database.hostname, PGPORT: database.port || '5432',
      PGUSER: decodeURIComponent(database.username), PGPASSWORD: decodeURIComponent(database.password),
      PGDATABASE: decodeURIComponent(database.pathname.slice(1)),
      PGSSLMODE: database.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '5',
      PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=5000',
    },
  })
  if (result.status !== 0) throw new Error()
  const rows = JSON.parse(result.stdout)
  console.log('AI usage log, last 28 days, successful logged requests: ' + JSON.stringify(rows ?? []))
} catch {
  console.error('Aggregate AI usage unavailable')
  process.exitCode = 1
}
