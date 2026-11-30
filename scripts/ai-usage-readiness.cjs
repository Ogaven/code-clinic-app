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
  } finally {
    await db.$disconnect()
  }
}

main().catch(() => {
  console.error('AI usage readiness check failed')
  process.exitCode = 1
})
