// Aggregate-only post-deploy check for analytics schema and recent records.
'use strict'

const { createRequire } = require('node:module')
const { readFileSync } = require('node:fs')

async function main() {
  const root = '/var/www/codeclinic'
  const load = createRequire(root + '/apps/api/package.json')
  const env = load('dotenv').parse(readFileSync(root + '/.env'))
  const { PrismaClient } = load('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL })
  try {
    const [usage] = await db.$queryRaw`
      SELECT COUNT(*) FILTER (WHERE "provider" IS NOT NULL AND "workload" IS NOT NULL)::int AS attributed,
             COUNT(*) FILTER (WHERE "durationMs" IS NOT NULL)::int AS timed,
             COUNT(*) FILTER (WHERE "model" = 'local')::int AS "localReplies"
      FROM ai_usage_logs
      WHERE "createdAt" >= (now() AT TIME ZONE 'UTC') - interval '1 hour'
    `
    console.log('AI usage schema and last-hour attributed counts: ' + JSON.stringify(usage))
    const models = await db.$queryRaw`
      SELECT model, COUNT(*)::int AS requests,
             COALESCE(SUM("inputTokens"), 0)::float8 AS input,
             COALESCE(SUM("cachedInputTokens"), 0)::float8 AS cached,
             COALESCE(SUM("outputTokens"), 0)::float8 AS output
      FROM ai_usage_logs
      WHERE "createdAt" >= (now() AT TIME ZONE 'UTC') - interval '24 hours'
        AND model IN ('gpt-5.6-luna', 'gpt-5.6-sol', 'deepseek-flash')
      GROUP BY model ORDER BY model
    `
    console.log('Logged model usage over the last 24 hours: ' + JSON.stringify(models))
    const routing = await db.$queryRaw`
      SELECT provider, model,
             COUNT(*)::int AS requests,
             COUNT(*) FILTER (WHERE workload LIKE '%\_FALLBACK' ESCAPE '\')::int AS fallbacks,
             COUNT(*) FILTER (WHERE workload LIKE '%\_ESCALATION' ESCAPE '\')::int AS escalations
      FROM ai_usage_logs
      WHERE "createdAt" >= (now() AT TIME ZONE 'UTC') - interval '24 hours'
      GROUP BY provider, model ORDER BY requests DESC
    `
    console.log('Provider distribution over the last 24 hours: ' + JSON.stringify(routing))
    const [setting] = await db.$queryRaw`SELECT value FROM app_settings WHERE key = 'sarah_provider_routing'`
    let effective = 'default'
    try { if (setting) effective = JSON.parse(setting.value) } catch { effective = 'unreadable' }
    console.log('Administrator provider routing: ' + JSON.stringify(effective))
  } finally {
    await db.$disconnect()
  }
}

main().catch(() => {
  console.error('AI usage readiness check failed')
  process.exitCode = 1
})
