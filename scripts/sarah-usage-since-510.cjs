// Read-only production report. Contains aggregate model usage only.
'use strict'

const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { spawnSync } = require('node:child_process')

try {
  const load = createRequire('/var/www/codeclinic/apps/api/package.json')
  const config = load('dotenv').parse(readFileSync('/var/www/codeclinic/.env'))
  const database = new URL(config.DATABASE_URL)
  const result = spawnSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1', '-c', `
    WITH boundaries AS (
      SELECT timestamp '2026-11-29 18:42:00' AS deployed,
             statement_timestamp() AT TIME ZONE 'UTC' AS observed
    ), periods AS (
      SELECT 'before' AS period, deployed - (observed - deployed) AS starts, deployed AS ends FROM boundaries
      UNION ALL
      SELECT 'after', deployed, observed FROM boundaries
    ), totals AS (
      SELECT period, starts, ends, model,
        CASE WHEN channel IN ('WHATSAPP','WEBSITE','FACEBOOK','INSTAGRAM','SMS','VOICE')
          THEN channel ELSE 'OTHER' END AS channel,
        count(*) AS requests, count(*) FILTER (WHERE succeeded) AS succeeded,
        sum("inputTokens") AS input, sum("cachedInputTokens") AS cached, sum("outputTokens") AS output,
        sum("toolCallCount") AS tool_calls
      FROM periods JOIN ai_usage_logs ON "createdAt" >= starts AND "createdAt" < ends
      WHERE model IN ('gpt-5.6-luna', 'gpt-5.6-sol')
      GROUP BY 1,2,3,4,5
    )
    SELECT json_build_object('windows', (SELECT json_agg(periods) FROM periods),
      'usage', COALESCE((SELECT json_agg(totals) FROM totals), '[]'::json));
  `], {
    encoding: 'utf8',
    timeout: 15000,
    env: {
      PATH: process.env.PATH, PGHOST: database.hostname, PGPORT: database.port || '5432',
      PGUSER: decodeURIComponent(database.username), PGPASSWORD: decodeURIComponent(database.password),
      PGDATABASE: decodeURIComponent(database.pathname.slice(1)),
      PGSSLMODE: database.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '5',
      PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=5000',
    },
  })
  if (result.status !== 0) throw new Error()
  console.log('Sarah PR #510 matched usage windows: ' + JSON.stringify(JSON.parse(result.stdout)))
  console.log('Provider spending credential present: ' + JSON.stringify({
    openAiAdminKey: Boolean(config.OPENAI_ADMIN_KEY || config.OPENAI_ADMIN_API_KEY),
    deepSeekApiKey: Boolean(config.DEEPSEEK_API_KEY),
  }))
} catch {
  console.error('Matched production usage unavailable')
  process.exitCode = 1
}
