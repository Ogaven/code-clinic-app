// Aggregate-only Phase 0 CRM appraisal. No patient rows, messages, names,
// identifiers, free-text labels, or secrets leave the database.
'use strict'
const OFFSET = 3 * 60 * 60 * 1000
function boundaries(now) {
  const local = new Date(now.getTime() + OFFSET)
  return {
    today: new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - OFFSET),
    month: new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - OFFSET),
    stale: new Date(now.getTime() - 24 * 60 * 60 * 1000),
  }
}
function groups(rows, key, allowed) {
  const out = Object.fromEntries([...allowed, 'UNKNOWN'].map(x => [x, 0]))
  for (const row of rows) {
    const value = allowed.includes(row[key]) ? row[key] : 'UNKNOWN'
    out[value] += row._count._all
  }
  return out
}
async function collectBaseline(db, now = new Date()) {
  const { today, month, stale } = boundaries(now)
  const categories = ['PENDING', 'NEW_PATIENT', 'EXISTING_PATIENT', 'ADMIN_ENQUIRY', 'SPAM_JOBS']
  const stages = ['NEW', 'CONTACTED', 'QUALIFIED', 'CONVERTED', 'LOST']
  const verified = { acquisitionCategory: 'NEW_PATIENT' }
  const open = { ...verified, status: { notIn: ['CONVERTED', 'LOST'] } }
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`
    await tx.$executeRaw`SET LOCAL statement_timeout = '8s'`
    const enquiryGroups = await tx.lead.groupBy({ by: ['acquisitionCategory'], _count: { _all: true } })
    const monthGroups = await tx.lead.groupBy({ by: ['acquisitionCategory'], where: { createdAt: { gte: month, lte: now } }, _count: { _all: true } })
    const stagesAll = await tx.lead.groupBy({ by: ['status'], _count: { _all: true } })
    const stagesVerified = await tx.lead.groupBy({ by: ['status'], where: verified, _count: { _all: true } })
    const inboundGroups = await tx.aiConversation.groupBy({
      by: ['enquiryCategory'],
      where: { channel: { in: ['WHATSAPP','FACEBOOK','INSTAGRAM','FACEBOOK_COMMENT','INSTAGRAM_COMMENT','WEBSITE','VOICE','SMS'] },
        messages: { some: { role: 'USER', createdAt: { gte: month, lte: now } } } },
      _count: { _all: true },
    })
    const [ownership] = await tx.$queryRaw`
      SELECT COUNT(*)::int AS "verifiedOpen",
        COUNT(*) FILTER (WHERE l."assignedTo" IS NULL)::int AS "unassigned",
        COUNT(*) FILTER (WHERE l."assignedTo" IS NOT NULL AND (u.id IS NULL OR NOT u."isActive"))::int AS "inactiveOrMissingOwner"
      FROM leads l LEFT JOIN users u ON u.id = l."assignedTo"
      WHERE l."acquisitionCategory" = 'NEW_PATIENT' AND l.status NOT IN ('CONVERTED','LOST')
    `
    const [taskCoverage] = await tx.$queryRaw`
      SELECT COUNT(*) FILTER (WHERE t.status = 'OPEN')::int AS "open",
        COUNT(*) FILTER (WHERE t.status = 'OPEN' AND t."dueAt" < ${today})::int AS "overdueBeforeKampalaToday",
        COUNT(*) FILTER (WHERE t.status = 'OPEN' AND t."dueAt" IS NULL)::int AS "missingDueTime",
        COUNT(*) FILTER (WHERE t.status = 'OPEN' AND t."assignedToId" IS NULL)::int AS "unassigned",
        COUNT(*) FILTER (WHERE t.status = 'OPEN' AND t."assignedToId" IS NOT NULL AND (u.id IS NULL OR NOT u."isActive"))::int AS "inactiveOrMissingOwner",
        COUNT(*) FILTER (WHERE t.status = 'DONE')::int AS "markedDone",
        COUNT(*) FILTER (WHERE t.status = 'DONE' AND t."completedAt" IS NULL)::int AS "doneWithoutTimestamp"
      FROM tasks t JOIN leads l ON l.id = t."entityId"
      LEFT JOIN users u ON u.id = t."assignedToId"
      WHERE t."entityType" = 'LEAD' AND l."acquisitionCategory" = 'NEW_PATIENT'
    `
    const [response] = await tx.$queryRaw`
      SELECT COUNT(*) FILTER (WHERE "firstHumanReplyAt" IS NULL)::int AS "noRecordedHumanReply",
        COUNT(*) FILTER (WHERE "firstHumanReplyAt" < "createdAt" OR "firstHumanReplyAt" > ${now})::int AS "invalidReplyTimestamp",
        COUNT(*) FILTER (WHERE "firstHumanReplyAt" >= "createdAt" AND "firstHumanReplyAt" <= ${now})::int AS "validReplyTimestamp",
        AVG(EXTRACT(EPOCH FROM ("firstHumanReplyAt"-"createdAt"))/60) FILTER (WHERE "firstHumanReplyAt" >= "createdAt" AND "firstHumanReplyAt" <= ${now})::float8 AS "meanElapsedMinutes",
        PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM ("firstHumanReplyAt"-"createdAt"))/60) FILTER (WHERE "firstHumanReplyAt" >= "createdAt" AND "firstHumanReplyAt" <= ${now})::float8 AS "medianElapsedMinutes"
      FROM leads WHERE "acquisitionCategory" = 'NEW_PATIENT'
    `
    const [treatment] = await tx.$queryRaw`
      SELECT COUNT(*)::int AS "activeScheduledFollowUpPlans",
        COUNT(*) FILTER (WHERE p."coordinatorId" IS NULL)::int AS "noPlanCoordinator",
        COUNT(*) FILTER (WHERE p."coordinatorId" IS NOT NULL AND (u.id IS NULL OR NOT u."isActive"))::int AS "inactiveOrMissingCoordinator",
        COUNT(*) FILTER (WHERE NULLIF(BTRIM(p."nextAction"), '') IS NULL)::int AS "noNextAction",
        COUNT(*) FILTER (WHERE p."followUpAt" < ${now})::int AS "pastRecordedFollowUpTime"
      FROM treatment_plans p JOIN patients pat ON pat.id = p."patientId"
      LEFT JOIN users u ON u.id = p."coordinatorId"
      WHERE pat."isActive" AND p."followUpAt" IS NOT NULL AND p.status NOT IN ('Completed','Cancelled','Declined')
        AND NOT p."clinicalReviewRequired" AND (p."patientDecision" IS NULL OR p."patientDecision" NOT IN ('Declined','Deferred'))
    `
    const [legacyPatientTags, sources, sequences, enrollments, callRows, verifiedWithoutHistory, staleUnanswered, linkedCampaign, activeRoutingRules, sourcePatients, missingReferrer, recallIntervals] = await Promise.all([
      tx.patient.groupBy({ by: ['treatmentPlanStatus'], _count: { _all: true } }),
      tx.lead.groupBy({ by: ['source'], where: verified, _count: { _all: true } }),
      tx.sequenceDefinition.groupBy({ by: ['status'], _count: { _all: true } }),
      tx.sequenceEnrollment.count(),
      tx.callEvent.groupBy({ by: ['status'], _count: { _all: true } }),
      tx.lead.count({ where: { ...verified, stageHistory: { none: {} } } }),
      tx.lead.count({ where: { ...open, firstHumanReplyAt: null, createdAt: { lte: stale } } }),
      tx.lead.count({ where: { ...verified, campaignId: { not: null } } }),
      tx.routingRule.count({ where: { entityType: 'LEAD', isActive: true } }),
      tx.patient.count({ where: { OR: [{ crmReferralSource: { not: null } }, { referralSource: { not: null } }] } }),
      tx.patient.count({ where: { crmReferralSource: 'PATIENT_REFERRAL', crmReferredByPatientId: null } }),
      tx.patient.count({ where: { isActive: true, recallInterval: { not: null } } }),
    ])
    return {
      schemaVersion: 1,
      asOf: now.toISOString(),
      monthStart: month.toISOString(),
      scope: 'Lifetime except explicit month-to-date; patient/lead/task/plan counts are different units',
      acquisition: { allEnquiryCategories: groups(enquiryGroups, 'acquisitionCategory', categories), monthEnquiryCategories: groups(monthGroups, 'acquisitionCategory', categories),
        allLegacyStageRecords: groups(stagesAll, 'status', stages), verifiedLegacyStageRecords: groups(stagesVerified, 'status', stages),
        monthIncomingConversations: groups(inboundGroups, 'enquiryCategory', categories),
        verifiedWithoutHistory, staleUnanswered, ownership, activeRoutingRules,
        response: { ...response, definition: 'Elapsed time, not working-hours SLA; unanswered excluded from elapsed-time statistics' } },
      leadTasks: { ...taskCoverage, completionEvidence: 'Not established by DONE or completedAt; generic task outcome proof not collected' },
      treatment: { ...treatment, legacyPatientTags: groups(legacyPatientTags, 'treatmentPlanStatus', ['NONE','PROPOSED','INCOMPLETE','ACCEPTED','DECLINED']),
        definition: 'Current scheduled follow-up plans, not unique patients or all historical proposals; recorded due times, not CRM contact-attempt reminder overrides' },
      marketing: { verifiedChannelLabels: groups(sources, 'source', ['WHATSAPP','FACEBOOK','INSTAGRAM','WEBSITE','VOICE','PHONE','SMS','WALKIN','WALK_IN','QUIZ','SCOREAPP','FB_LEAD_AD','OTHER']),
        verifiedWithCampaignId: linkedCampaign, sequences: groups(sequences, 'status', ['DRAFT','ACTIVE','PAUSED','ARCHIVED']), enrollments,
        patientSourceFieldPresent: sourcePatients, structuredReferralWithoutLinkedReferrer: missingReferrer },
      retention: { activePatientsWithRecallInterval: recallIntervals, confirmedDue: null, note: 'Recall interval presence is not confirmed recall eligibility' },
      telephony: { loggedEventCounts: groups(callRows, 'status', ['MISSED','ANSWERED','VOICEMAIL']), clinicAnswerRate: null, note: 'Provider/event coverage unverified; raw counts are not patient call outcomes' },
      actualCollections: null,
      financialNote: 'Use separate invoice/payment aggregate and accountant reconciliation; local missing payments do not establish actual collections.',
    }
  }, { isolationLevel: 'RepeatableRead', timeout: 25000 })
}
async function main() {
  const { readFileSync } = require('node:fs')
  const { createRequire } = require('node:module')
  const root = '/var/www/codeclinic'
  const load = createRequire(root + '/apps/api/package.json')
  const env = load('dotenv').parse(readFileSync(root + '/.env'))
  const { PrismaClient } = load('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL })
  try { console.log('CRM_APPRAISAL_AGGREGATE=' + JSON.stringify(await collectBaseline(db))) }
  finally { await db.$disconnect() }
}
module.exports = { collectBaseline, boundaries, groups }
if (require.main === module || (module.id === '[stdin]' && process.argv[1] === '-')) main().catch(() => { console.error('CRM appraisal aggregate unavailable'); process.exitCode = 1 })
