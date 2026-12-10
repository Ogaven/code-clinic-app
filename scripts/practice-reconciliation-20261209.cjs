// Read-only, aggregate historical reconciliation. No patient IDs or notes in CI.
'use strict'
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
async function main() {
  const root = '/var/www/codeclinic'
  const load = createRequire(root + '/apps/api/package.json')
  const env = load('dotenv').parse(readFileSync(root + '/.env'))
  const { PrismaClient } = load('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL })
  try {
    const result = await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const entries = await tx.$queryRaw`
        SELECT "approvalStatus", kind, COUNT(*)::int AS count,
          SUM("amountUGX")::float8 AS value,
          COUNT(*) FILTER (WHERE "treatmentPlanId" IS NULL AND "appointmentId" IS NULL)::int AS unlinked
        FROM clinical_production_entries
        WHERE "deliveredAt" >= timestamp '2026-12-08 21:00:00'
          AND "deliveredAt" < timestamp '2026-12-09 21:00:00'
        GROUP BY 1,2
      `
      const candidates = await tx.$queryRaw`
        SELECT COUNT(*)::int AS completed_updated_that_day,
          COUNT(*) FILTER (WHERE p."quantity"*p."costPerUnit"::bigint-p.discount <= 0)::int AS nonpositive_value,
          COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM clinical_production_entries e WHERE e."treatmentPlanId"=p.id AND e.kind='DELIVERY' AND e."approvalStatus"<>'REJECTED'))::int AS has_linked_record
        FROM treatment_plans p
        WHERE p.status='Completed' AND p."updatedAt" >= timestamp '2026-12-08 21:00:00'
          AND p."updatedAt" < timestamp '2026-12-09 21:00:00'
      `
      return { entries, candidates }
    })
    console.log('December 9 reconciliation candidates (update dates are not completion evidence): '+JSON.stringify(result))
  } finally { await db.$disconnect() }
}
main().catch(() => { console.error('Historical reconciliation query unavailable'); process.exitCode = 1 })
