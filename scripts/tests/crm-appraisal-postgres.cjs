// Synthetic rows only; explicitly refuse any real database.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const { collectBaseline } = require('../deploy/crm-appraisal-readonly.cjs')
async function run() {
  const url = new URL(process.env.CRM_INTEGRATION_DATABASE_URL || '')
  assert.ok(['localhost','127.0.0.1'].includes(url.hostname) && url.pathname === '/codeclinic_ci_integration', 'Isolated test database required')
  const { PrismaClient } = createRequire(require('node:path').resolve(__dirname,'../../apps/api/package.json'))('@prisma/client')
  const db = new PrismaClient({datasourceUrl:url.href})
  const ids = Array.from({length:4},()=>randomUUID())
  const taskIds = Array.from({length:2},()=>randomUUID())
  const createdAt = new Date('2026-12-20T12:00:00Z')
  const now = new Date('2026-12-22T08:00:00Z')
  try {
    const before = await collectBaseline(db,now)
    await db.lead.createMany({data:[
      {id:ids[0],source:'WHATSAPP',acquisitionCategory:'NEW_PATIENT',status:'NEW',createdAt},
      {id:ids[1],source:'WHATSAPP',acquisitionCategory:'PENDING',status:'CONVERTED',createdAt},
      {id:ids[2],source:'SYNTHETIC_PRIVATE_LABEL',acquisitionCategory:'NEW_PATIENT',status:'CONTACTED',firstHumanReplyAt:new Date('2026-12-20T12:05:00Z'),createdAt},
      {id:ids[3],source:'WEBSITE',acquisitionCategory:'NEW_PATIENT',status:'NEW',firstHumanReplyAt:new Date('2026-12-19T12:00:00Z'),createdAt}
    ]})
    await db.task.createMany({data:[
      {id:taskIds[0],entityId:ids[0],entityType:'LEAD',title:'Synthetic follow-up',dueAt:createdAt},
      {id:taskIds[1],entityId:ids[1],entityType:'LEAD',title:'Synthetic excluded follow-up',dueAt:createdAt}
    ]})
    const after = await collectBaseline(db,now)
    assert.equal(after.acquisition.monthEnquiryCategories.PENDING - before.acquisition.monthEnquiryCategories.PENDING,1)
    assert.equal(after.acquisition.verifiedLegacyStageRecords.CONVERTED,before.acquisition.verifiedLegacyStageRecords.CONVERTED)
    assert.equal(after.acquisition.verifiedLegacyStageRecords.NEW - before.acquisition.verifiedLegacyStageRecords.NEW,2)
    assert.equal(after.acquisition.response.validReplyTimestamp - before.acquisition.response.validReplyTimestamp,1)
    assert.equal(after.acquisition.response.invalidReplyTimestamp - before.acquisition.response.invalidReplyTimestamp,1)
    assert.equal(after.leadTasks.overdueBeforeKampalaToday - before.leadTasks.overdueBeforeKampalaToday,1)
    assert.equal(after.marketing.verifiedChannelLabels.UNKNOWN - before.marketing.verifiedChannelLabels.UNKNOWN,1)
    assert.ok(!JSON.stringify(after).includes('SYNTHETIC_PRIVATE_LABEL'))
    assert.ok(!JSON.stringify(after).includes(ids[0]))
    console.log('CRM aggregate PostgreSQL fixture passed')
  } finally {
    try {
      await db.task.deleteMany({where:{id:{in:taskIds}}})
      await db.lead.deleteMany({where:{id:{in:ids}}})
    } finally { await db.$disconnect() }
  }
}
run().catch(err => {console.error(err.message); process.exitCode=1})
