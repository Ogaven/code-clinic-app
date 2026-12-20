// Aggregate-only production dashboard evidence; no patient identifiers or message text.
'use strict'
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const root = '/var/www/codeclinic'
async function main() {
  const load = createRequire(root + '/apps/api/package.json')
  const env = load('dotenv').parse(readFileSync(root + '/.env'))
  const { PrismaClient } = load('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL })
  const now = new Date()
  const offset = 3 * 3600000
  const local = new Date(now.getTime() + offset)
  const start = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - offset)
  const end = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - offset)
  try {
    const result = await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const conversations = await tx.aiConversation.groupBy({
        by: ['enquiryCategory'],
        where: { channel: { in: ['WHATSAPP','FACEBOOK','INSTAGRAM','FACEBOOK_COMMENT','INSTAGRAM_COMMENT','WEBSITE','VOICE','SMS'] },
          messages: { some: { role: 'USER', createdAt: { gte: start, lte: now } } } },
        _count: { _all: true },
      })
      const leadGroups = await tx.lead.groupBy({ by: ['acquisitionCategory'], where: { createdAt: { gte: start, lte: now } }, _count: { _all: true } })
      const invoices = await tx.invoice.aggregate({where:{createdAt:{gte:start,lt:end},status:{notIn:['DRAFT','CANCELLED']}},_sum:{totalUGX:true,paidUGX:true},_count:{_all:true}})
      const payments = await tx.payment.aggregate({where:{paidAt:{gte:start,lt:end}},_sum:{amountUGX:true},_count:{_all:true}})
      const completed = await tx.clinicalProductionEntry.groupBy({by:['kind'],where:{deliveredAt:{gte:start,lt:end},approvalStatus:'APPROVED'},_count:{id:true},_sum:{amountUGX:true}})
      // Compare invoice cumulative paid balances against all associated local
      // payment rows, never against the month-only cash total.
      const discrepancies = await tx.$queryRaw`
        SELECT COUNT(*)::int AS "invoicesWithUnmatchedPaidBalance"
        FROM invoices i
        LEFT JOIN (SELECT "invoiceId", SUM("amountUGX") AS total FROM payments GROUP BY "invoiceId") p ON p."invoiceId" = i.id
        WHERE i."createdAt" >= ${start} AND i."createdAt" < ${end}
          AND i.status NOT IN ('DRAFT','CANCELLED')
          AND i."paidUGX" <> COALESCE(p.total,0)
      `
      const restored = await tx.auditLog.count({where:{resource:'LEAD',metadata:{contains:'historical_staff_verified_booking_and_new_registration'}}})
      return {
        asOf: now.toISOString(), monthStart: start.toISOString(),
        conversationCount: conversations.reduce((s,c)=>s+c._count._all,0),
        conversationCategories: Object.fromEntries(conversations.map(c=>[c.enquiryCategory,c._count._all])),
        enquiryRecordCategories: Object.fromEntries(leadGroups.map(c=>[c.acquisitionCategory,c._count._all])),
        historicalAcquisitionsRecovered: restored,
        invoices: {count:invoices._count._all, invoicedUGX:invoices._sum.totalUGX??0, cumulativeInvoicePaidUGX:invoices._sum.paidUGX??0},
        recordedPayments: {count:payments._count._all, collectedUGX:payments._sum.amountUGX??0},
        invoicesWithUnmatchedPaidBalance: discrepancies[0].invoicesWithUnmatchedPaidBalance,
        completedTreatment: {deliveries:completed.find(c=>c.kind==='DELIVERY')?._count.id??0, netUGX:completed.reduce((s,c)=>s+(c._sum.amountUGX??0),0)},
      }
    }, { isolationLevel: 'RepeatableRead', timeout: 15000 })
    console.log('DASHBOARD_AGGREGATE_EVIDENCE=' + JSON.stringify(result))
  } finally { await db.$disconnect() }
}
main().catch(()=>{console.error('Dashboard aggregate verification unavailable');process.exitCode=1})
