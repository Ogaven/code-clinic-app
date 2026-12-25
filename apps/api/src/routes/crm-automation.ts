import { enquiryDateRange, enquiryOverview, enquirySuggestions } from '../crm-automation/enquiry-overview.service'
import { growthOverview, verifiedAcquisitionForPeriod } from '../crm-automation/growth-overview.service'
// ─────────────────────────────────────────────────────────────────────────
// CRM Automation routes (Part V — server-side RBAC on every route below;
// the existing per-user `permissions` JSON blob is client-side/advisory only
// in this codebase and is never treated as authorization here).
// Mounted at /crm-automation in main.ts.
// ─────────────────────────────────────────────────────────────────────────
import { Router, Request, Response } from 'express'
import { z } from 'zod'
import { listTreatmentContactAttempts, recordTreatmentContactAttempt, validateContactAttempt } from '../crm-automation/treatment-contact-attempts.service'
import { requireAuth } from '../middleware/auth'
import { adminOnly, clinicalStaff, adminAndReceptionist, accountsOrAdmin } from '../middleware/rbac'
import { prisma } from '../lib/prisma'
import { requireDoctorPatientAccess } from '../lib/doctor-access'
import { applyPatientTagUpdate, runDailyPatientTagDerivation, type PatientTagUpdateInput } from '../crm-automation/patient-tags.service'
import { recordConsent, getConsentHistory, type ConsentSource, type ConsentStatus } from '../crm-automation/consent-log.service'
import { assignCollectionsOwner, listCollectionsCases, realOutstandingBalancePatients } from '../crm-automation/collections.service'
import { reviewsOverview } from '../crm-automation/reviews.service'
import { enrollEntityInSequence, exitActiveEnrollments } from '../crm-automation/automation-events.service'
import { processDueScheduledTouches } from '../crm-automation/sequence-dispatcher'
import { checkLeadSlas } from '../crm-automation/lead-sla.service'
import { logHumanReply, applyQualifyingIntent, markLeadLostManually, sweepStaleContactedLeads, convertLeadOnBooking } from '../crm-automation/lead-stage.service'
import { recordMissedCall } from '../crm-automation/missed-call.service'
import { notifyWaitlistForOpenSlot } from '../crm-automation/waitlist.service'
import { processDueReviewRequests } from '../crm-automation/review-request.service'
import { tagBacklogLeads, executeBacklogCampaign, sweepBacklogNoResponse, previewBacklogEligibility } from '../crm-automation/backlog-reengagement.service'
import { recordLeadConsent, getLeadConsentHistory, type LeadConsentPurpose, type LeadConsentSource, type LeadConsentStatus } from '../crm-automation/lead-consent.service'
import { createWaitlistEntry, listWaitlistEntries, pauseOrRemoveWaitlistEntry, markWaitlistEntryFulfilled, previewWaitlistMatchesForSlot } from '../crm-automation/waitlist.service'
import {
  responseTimeLeaderboard, stageConversionRates, staleLeadsByOwner, weeklyColdLeadsDigest,
  caseAcceptanceReport, sequencePerformanceReport, agingReceivablesReport, callPerformanceReport,
  sourcePerformance, lostReasonsBreakdown, campaignPerformance, leadTrend, conversionTrend,
  revenueTrend, crmInsights,
} from '../crm-automation/reporting.service'
import { buildNeedsAttentionQueue } from '../crm-automation/needs-attention.service'
import { recallOverview, treatmentFollowUpList, assignTreatmentFollowUpOwner, reactivationCandidates } from '../crm-automation/patient-engagement.service'
import { sourceReadiness } from '../crm-automation/source-readiness.service'
import { listPatientReferrals } from '../crm-automation/referrals.service'
import { buildLeadFollowUpSummary, completeLeadFollowUp } from '../crm-automation/lead-followups.service'
import { buildOwnershipAudit } from '../crm-automation/ownership-audit.service'
import { buildAcquisitionRevenueReport, acquisitionRevenueByDimension, unattributedRevenueSummary, clinicRevenueSummary } from '../crm-automation/revenue-attribution.service'
import { isCrmAutomationLive, crmFeatureStatus } from '../crm-automation/dry-run'
import { isSmsChannelActive } from '../ai-suite/sms/sms.service'
import { isCallingChannelActive } from '../services/calling-channel.service'

const router = Router()
const doctorPatientGuard = requireDoctorPatientAccess(prisma)
// Apply after authentication on patient routes only: other :id routes refer
// to leads, sequences, or routing rules, not patients.
function scopedPatientAccess(req: Request, res: Response, next: import('express').NextFunction) {
  return doctorPatientGuard(req, res, next, req.params.id)
}

// Fields that carry financial information — Part V: "Do not expose all
// financial tags to every role." DOCTOR sees clinical/lifecycle/risk tags
// but never balance/payment/value-tier data.
const FINANCIAL_TAG_FIELDS = new Set(['paymentType', 'balanceStatus', 'balanceAgingBucket', 'valueTier', 'accountBalance'])

function stripFinancialFieldsForRole(patient: Record<string, any>, role: string): Record<string, any> {
  if (role === 'ADMIN' || role === 'ACCOUNTS') return patient
  const copy = { ...patient }
  for (const field of FINANCIAL_TAG_FIELDS) delete copy[field]
  if (role === 'RECEPTIONIST') delete copy.riskFlags
  return copy
}

// ── Patient CRM tags (Part A/U) ─────────────────────────────────────────────
router.get('/patients/:id/tags', requireAuth, clinicalStaff, scopedPatientAccess, async (req: Request, res: Response) => {
  const patient = await prisma.patient.findUnique({
    where: { id: req.params.id },
    select: {
      id: true, treatmentTypes: true, treatmentPlanStatus: true, recallInterval: true, providerId: true,
      lifecycleStage: true, recallStatus: true, noShowCount: true, lateCancelCount: true,
      declineReason: true, declineReasonNote: true, paymentType: true, balanceStatus: true,
      balanceAgingBucket: true, valueTier: true, riskFlags: true, crmReferralSource: true,
      crmReferredByPatientId: true, commsChannelPref: true, languagePref: true, waitlistAvailable: true,
      negativeExperience: true, tagsUpdatedAt: true, tagsUpdatedBy: true, accountBalance: true,
      // Minimal fields only (name, not phone/DOB/balance/etc.) — the picker
      // itself never needs more than this to display who is currently linked.
      crmReferredByPatient: { select: { id: true, firstName: true, lastName: true } },
    },
  })
  if (!patient) return res.status(404).json({ error: 'Patient not found' })
  res.json(stripFinancialFieldsForRole(patient, req.user!.role))
})

router.patch('/patients/:id/tags', requireAuth, clinicalStaff, scopedPatientAccess, async (req: Request, res: Response) => {
  try {
    const body = req.body as PatientTagUpdateInput
    if (req.user!.role === 'RECEPTIONIST' && Object.prototype.hasOwnProperty.call(body, 'riskFlags')) {
      return res.status(403).json({ error: 'Receptionist cannot set clinical risk flags' })
    }
    if (req.user!.role === 'DOCTOR') {
      for (const field of Object.keys(body)) {
        if (FINANCIAL_TAG_FIELDS.has(field)) {
          return res.status(403).json({ error: `Role DOCTOR cannot set financial tag "${field}"` })
        }
      }
    }
    const updated = await applyPatientTagUpdate(req.params.id, body, req.user!.id)
    res.json(stripFinancialFieldsForRole(updated, req.user!.role))
  } catch (e: any) {
    res.status(400).json({ error: e.message || 'Failed to update patient tags' })
  }
})

router.post('/tags/derive-run', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  const result = await runDailyPatientTagDerivation()
  res.json(result)
})

// Part D — "staff/manual resolution": lets a clinician/receptionist who has
// personally handled a patient (called them, resolved the balance in person,
// etc.) stop the automated sequence without waiting for a matching system
// event. conflictGroup is optional — omitted stops every active enrollment
// for this patient, exactly like a manual lead-lost override does for leads.
router.post('/patients/:id/resolve-sequence', requireAuth, clinicalStaff, scopedPatientAccess, async (req: Request, res: Response) => {
  const { conflictGroup } = req.body as { conflictGroup?: string }
  const stopped = await exitActiveEnrollments('PATIENT', req.params.id, 'STOPPED', 'manual_staff_resolution', conflictGroup ? { conflictGroup } : undefined)
  res.json({ stopped })
})

// ── Consent log (Part I) ─────────────────────────────────────────────────
router.get('/patients/:id/consent', requireAuth, clinicalStaff, scopedPatientAccess, async (req: Request, res: Response) => {
  const channel = req.query.channel as any
  res.json(await getConsentHistory(req.params.id, channel))
})

router.post('/patients/:id/consent', requireAuth, clinicalStaff, scopedPatientAccess, async (req: Request, res: Response) => {
  const { channel, status, source, metadata } = req.body as { channel: string; status: ConsentStatus; source: ConsentSource; metadata?: Record<string, unknown> }
  if (!channel || !status || !source) return res.status(400).json({ error: 'channel, status, and source are required' })
  const record = await recordConsent({ patientId: req.params.id, channel: channel as any, status, source, changedBy: req.user!.id, metadata })
  res.status(201).json(record)
})

// ── Collections / treatment-plan follow-up (Part E) ─────────────────────
router.get('/collections', requireAuth, accountsOrAdmin, async (req: Request, res: Response) => {
  res.json(await listCollectionsCases(req.query.ownerId as string | undefined))
})

// Real, read-only outstanding-balance list computed directly from Invoice
// rows — see collections.service.ts header for why this exists alongside
// the (currently near-empty) assigned-case list above.
router.get('/collections/outstanding-balances', requireAuth, accountsOrAdmin, async (_req: Request, res: Response) => {
  res.json(await realOutstandingBalancePatients())
})

router.post('/collections/:patientId/assign', requireAuth, accountsOrAdmin, async (req: Request, res: Response) => {
  try {
    await assignCollectionsOwner(req.params.patientId, req.body.ownerId ?? null)
    res.json({ success: true })
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

// ── Sequence definitions (Part C admin config) ───────────────────────────
router.get('/sequences', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json(await prisma.sequenceDefinition.findMany({ include: { touches: { orderBy: { order: 'asc' } } }, orderBy: { createdAt: 'desc' } }))
})

router.post('/sequences', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { key, name, description, entityType, triggerEventType, triggerCondition, audienceRule, exclusionRule, conflictGroup, channel, owner, isMarketing, touches } = req.body
  if (!key || !name || !entityType || !triggerEventType || !channel) {
    return res.status(400).json({ error: 'key, name, entityType, triggerEventType, and channel are required' })
  }
  try {
    const sequence = await prisma.sequenceDefinition.create({
      data: {
        key, name, description, entityType, triggerEventType,
        triggerCondition: triggerCondition ? JSON.stringify(triggerCondition) : null,
        audienceRule:     audienceRule ? JSON.stringify(audienceRule) : null,
        exclusionRule:    exclusionRule ? JSON.stringify(exclusionRule) : null,
        conflictGroup:    conflictGroup ?? null,
        // Defaults to true (marketing, requires explicit opt-in) when omitted
        // — matches the schema default and the safer-by-default consent posture.
        isMarketing:      typeof isMarketing === 'boolean' ? isMarketing : true,
        channel, owner: owner ?? null, status: 'DRAFT',
        touches: {
          create: (touches || []).map((t: any, i: number) => ({
            order: t.order ?? i, delayDays: t.delayDays, channel: t.channel ?? channel, messageTemplate: t.messageTemplate,
          })),
        },
      },
      include: { touches: true },
    })
    res.status(201).json(sequence)
  } catch (e: any) {
    res.status(400).json({ error: e.message || 'Failed to create sequence' })
  }
})

router.patch('/sequences/:id', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { status, name, description } = req.body
  try {
    const updated = await prisma.sequenceDefinition.update({
      where: { id: req.params.id },
      data:  { ...(status && { status }), ...(name && { name }), ...(description !== undefined && { description }), version: { increment: 1 } },
    })
    res.json(updated)
  } catch (e: any) {
    res.status(400).json({ error: e.message || 'Failed to update sequence' })
  }
})

// Replace the full touch list. Blocked while ACTIVE — an in-place edit to a
// touch an enrollment has already scheduled against (delayDays, template,
// channel) would corrupt already-scheduled ScheduledTouch rows silently.
// Pause the sequence first, edit touches, then reactivate; new enrollments
// pick up the new touches, and the (now-cancelled-on-pause) old scheduled
// touches for already-active enrollments are never mutated out from under them.
router.put('/sequences/:id/touches', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { touches } = req.body as { touches: Array<{ order?: number; delayDays: number; channel: string; messageTemplate: string }> }
  if (!Array.isArray(touches) || touches.length === 0) {
    return res.status(400).json({ error: 'touches must be a non-empty array' })
  }
  const sequence = await prisma.sequenceDefinition.findUnique({ where: { id: req.params.id } })
  if (!sequence) return res.status(404).json({ error: 'Sequence not found' })
  if (sequence.status === 'ACTIVE') {
    return res.status(409).json({ error: 'Pause this sequence before editing its touches — editing an active sequence could corrupt already-scheduled sends' })
  }
  try {
    await prisma.$transaction([
      prisma.sequenceTouchTemplate.deleteMany({ where: { sequenceId: req.params.id } }),
      prisma.sequenceTouchTemplate.createMany({
        data: touches.map((t, i) => ({ sequenceId: req.params.id, order: t.order ?? i, delayDays: t.delayDays, channel: t.channel, messageTemplate: t.messageTemplate })),
      }),
      prisma.sequenceDefinition.update({ where: { id: req.params.id }, data: { version: { increment: 1 } } }),
    ])
    const result = await prisma.sequenceDefinition.findUnique({ where: { id: req.params.id }, include: { touches: { orderBy: { order: 'asc' } } } })
    res.json(result)
  } catch (e: any) {
    res.status(400).json({ error: e.message || 'Failed to update touches' })
  }
})

// Manual/test-time enrollment — lets an admin verify a sequence against a
// specific patient/lead without waiting for a real trigger event.
router.post('/sequences/:id/enroll', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { entityType, entityId } = req.body as { entityType: 'PATIENT' | 'LEAD'; entityId: string }
  const sequence = await prisma.sequenceDefinition.findUnique({ where: { id: req.params.id } })
  if (!sequence) return res.status(404).json({ error: 'Sequence not found' })
  const result = await enrollEntityInSequence(sequence, entityType, entityId)
  res.json(result)
})

// ── Owner routing config (Part L) ────────────────────────────────────────

// Prevents saving a rule that would silently route nowhere: every user id
// named in sourceMap/eligibleUserIds must exist and be active.
async function validateRoutingTargets(mode: string, sourceMap?: Record<string, string>, eligibleUserIds?: string[]): Promise<string | null> {
  const ids = mode === 'SOURCE_BASED' ? Object.values(sourceMap ?? {}) : (eligibleUserIds ?? [])
  const uniqueIds = [...new Set(ids.filter(Boolean))]
  if (uniqueIds.length === 0) return null
  const users = await prisma.user.findMany({ where: { id: { in: uniqueIds } }, select: { id: true, isActive: true } })
  const found = new Map(users.map(u => [u.id, u.isActive]))
  for (const id of uniqueIds) {
    if (!found.has(id)) return `Unknown staff id in routing config: ${id}`
    if (!found.get(id)) return `Staff member ${id} is inactive and cannot be a routing target`
  }
  return null
}

router.get('/routing-rules', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json(await prisma.routingRule.findMany({ orderBy: { updatedAt: 'desc' } }))
})

router.post('/routing-rules', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { name, mode, sourceMap, eligibleUserIds } = req.body
  if (!name || !mode) return res.status(400).json({ error: 'name and mode are required' })
  if (!['SOURCE_BASED', 'ROUND_ROBIN'].includes(mode)) return res.status(400).json({ error: 'mode must be SOURCE_BASED or ROUND_ROBIN' })
  const validationError = await validateRoutingTargets(mode, sourceMap, eligibleUserIds)
  if (validationError) return res.status(400).json({ error: validationError })
  const rule = await prisma.routingRule.create({
    data: {
      name, mode, entityType: 'LEAD',
      sourceMap: sourceMap ? JSON.stringify(sourceMap) : null,
      eligibleUserIds: eligibleUserIds ? JSON.stringify(eligibleUserIds) : null,
      createdBy: req.user!.id,
    },
  })
  res.status(201).json(rule)
})

router.patch('/routing-rules/:id', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { name, mode, sourceMap, eligibleUserIds, isActive } = req.body
  if (sourceMap !== undefined || eligibleUserIds !== undefined) {
    const existing = await prisma.routingRule.findUnique({ where: { id: req.params.id } })
    if (!existing) return res.status(404).json({ error: 'Routing rule not found' })
    const validationError = await validateRoutingTargets(mode ?? existing.mode, sourceMap, eligibleUserIds)
    if (validationError) return res.status(400).json({ error: validationError })
  }
  const updated = await prisma.routingRule.update({
    where: { id: req.params.id },
    data: {
      ...(name !== undefined && { name }),
      ...(mode !== undefined && { mode }),
      ...(sourceMap !== undefined && { sourceMap: JSON.stringify(sourceMap) }),
      ...(eligibleUserIds !== undefined && { eligibleUserIds: JSON.stringify(eligibleUserIds) }),
      ...(isActive !== undefined && { isActive }),
    },
  })
  res.json(updated)
})

// Archive/delete safely: refuse while active (deactivate first), then remove
// its round-robin cursor row before the rule itself to satisfy the FK.
router.delete('/routing-rules/:id', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const existing = await prisma.routingRule.findUnique({ where: { id: req.params.id } })
  if (!existing) return res.status(404).json({ error: 'Routing rule not found' })
  if (existing.isActive) return res.status(409).json({ error: 'Deactivate this rule before deleting it' })
  await prisma.routingState.deleteMany({ where: { routingRuleId: req.params.id } })
  await prisma.routingRule.delete({ where: { id: req.params.id } })
  res.json({ success: true })
})

// ── Lead automation actions (Parts J-P) ──────────────────────────────────
router.post('/leads/:id/log-human-reply', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  try {
    const lead = await logHumanReply(req.params.id, req.user!.id)
    res.json(lead)
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

router.post('/leads/:id/qualify', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const { intent } = req.body as { intent: string }
  if (!intent) return res.status(400).json({ error: 'intent is required (e.g. "asked_pricing", "wants_appointment")' })
  try {
    const lead = await applyQualifyingIntent(req.params.id, req.user!.id, intent)
    res.json(lead)
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

router.post('/leads/:id/lost', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const { reason } = req.body as { reason: string }
  if (!reason) return res.status(400).json({ error: 'A loss reason is required' })
  try {
    const lead = await markLeadLostManually(req.params.id, req.user!.id, reason)
    res.json(lead)
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

// Manual/fallback trigger for QUALIFIED -> CONVERTED — the real automatic
// path is checkAndConvertLeadOnBooking/OnTreatmentStart (lead-patient-link.
// service.ts), wired into scheduling.ts, agent-tools.ts, assistant.ts, and
// pipeline.ts's single + bulk treatment-status endpoints. This stays for
// cases those matchers can't reach.
router.post('/leads/:id/converted', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  try {
    const lead = await convertLeadOnBooking(req.params.id)
    res.json(lead)
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

router.get('/leads/:id/stage-history', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  res.json(await prisma.leadStageHistory.findMany({ where: { leadId: req.params.id }, orderBy: { changedAt: 'asc' } }))
})

// ── Missed-call text-back (Part F) — MOCK provider only; see file header in
// missed-call.service.ts for the real-provider gap this reports honestly.
router.post('/missed-calls/simulate', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { fromNumber, toNumber } = req.body
  if (!fromNumber || !toNumber) return res.status(400).json({ error: 'fromNumber and toNumber are required' })
  const call = await recordMissedCall({ provider: 'MOCK', fromNumber, toNumber })
  res.status(201).json(call)
})

router.get('/missed-calls', requireAuth, adminAndReceptionist, async (_req: Request, res: Response) => {
  res.json(await prisma.callEvent.findMany({ orderBy: { occurredAt: 'desc' }, take: 100 }))
})

// ── Same-day waitlist (Part G) ────────────────────────────────────────────
router.post('/waitlist/notify', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const { cancelledAppointmentId } = req.body
  if (!cancelledAppointmentId) return res.status(400).json({ error: 'cancelledAppointmentId is required' })
  res.json(await notifyWaitlistForOpenSlot(cancelledAppointmentId))
})

router.post('/waitlist/preview', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const { cancelledAppointmentId } = req.body
  if (!cancelledAppointmentId) return res.status(400).json({ error: 'cancelledAppointmentId is required' })
  res.json(await previewWaitlistMatchesForSlot(cancelledAppointmentId))
})

// ── Post-visit review request config (Part H) ─────────────────────────────
router.get('/review-config', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json(await prisma.reviewRequestConfig.findFirst())
})

router.post('/review-config', requireAuth, adminOnly, async (req: Request, res: Response) => {
  const { delayHours, isActive, gbpPlaceId, reviewLinkOverride } = req.body
  if (delayHours !== undefined && (typeof delayHours !== 'number' || delayHours <= 0)) {
    return res.status(400).json({ error: 'delayHours must be a positive number' })
  }
  if (isActive && !gbpPlaceId && !reviewLinkOverride) {
    return res.status(400).json({ error: 'Set a Google place id or a manual review link before activating review requests' })
  }
  const existing = await prisma.reviewRequestConfig.findFirst()
  const data = { delayHours, isActive, gbpPlaceId, reviewLinkOverride, updatedBy: req.user!.id }
  const config = existing
    ? await prisma.reviewRequestConfig.update({ where: { id: existing.id }, data })
    : await prisma.reviewRequestConfig.create({ data })
  res.json(config)
})

// Real review/feedback activity — see reviews.service.ts header for why
// this is separate from the config endpoints above.
router.get('/reviews/overview', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json(await reviewsOverview())
})

// ── Backlog re-engagement (Part Q) — admin-only, three explicit steps ─────
router.post('/backlog/tag', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  try {
    res.json(await tagBacklogLeads())
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

// Dry-run count of how many tagged leads would ACTUALLY receive a message —
// call this before /execute so an admin never activates blind.
router.get('/backlog/:runId/preview', requireAuth, adminOnly, async (req: Request, res: Response) => {
  res.json(await previewBacklogEligibility(req.params.runId))
})

router.post('/backlog/:runId/execute', requireAuth, adminOnly, async (req: Request, res: Response) => {
  try {
    res.json(await executeBacklogCampaign(req.params.runId, req.user!.id))
  } catch (e: any) {
    res.status(400).json({ error: e.message })
  }
})

router.post('/backlog/sweep-no-response', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json({ movedToLost: await sweepBacklogNoResponse() })
})

router.get('/backlog/runs', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json(await prisma.backlogCampaignRun.findMany({ orderBy: { createdAt: 'desc' } }))
})

// ── Ownership audit (read-only preview — see ownership-audit.service.ts) ──
// adminOnly — same gate as routing-rules config, which this reads alongside
// current owner distribution. Never mutates anything; backfillPreview is a
// simulation, not an executable action.
router.get('/ownership-audit', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  res.json(await buildOwnershipAudit())
})

// ── Needs Attention (unified operational queue) ──────────────────────────
// ?ownerId scopes lead-based categories to one CRM lead owner (Lead.
// assignedTo); appointment/patient-based categories stay clinic-wide
// regardless — see needs-attention.service.ts header for why.
router.get('/needs-attention', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const ownerId = typeof req.query.ownerId === 'string' && req.query.ownerId ? req.query.ownerId : undefined
  res.json(await buildNeedsAttentionQueue({ ownerId }))
})

// Evidence-based management summary for the six Growth workspaces. This is
// deliberately separate from the legacy five-stage lead report: Booked and
// Attended are established from linked appointment evidence, never inferred
// from Lead.CONVERTED.
router.get('/growth/overview', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  if (req.user?.role === 'RECEPTIONIST') {
    try { if (JSON.parse(req.user.permissions || '{}').leads === false) return res.status(403).json({error:'Growth access denied'}) }
    catch { return res.status(403).json({error:'Growth access denied'}) }
  }
  const parse = (value: unknown, end = false) => {
    if (value === undefined) return undefined
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('invalid')
    const date = new Date(`${value}T${end ? '23:59:59.999' : '00:00:00'}+03:00`)
    if (!Number.isFinite(date.getTime()) || new Date(date.getTime() + 3 * 3600000).toISOString().slice(0, 10) !== value) throw new Error('invalid')
    return date
  }
  try {
    const from = parse(req.query.dateFrom), to = parse(req.query.dateTo, true)
    if (from && to && from > to) return res.status(400).json({ error: 'dateFrom must not be after dateTo' })
    try { res.json(await growthOverview(from, to)) } catch { res.status(500).json({ error: 'Growth information is currently unavailable' }) }
  } catch {
    res.status(400).json({ error: 'Use dateFrom and dateTo in YYYY-MM-DD format' })
  }
})

// The operational acquisition list uses the same verified milestones as
// Overview, with exact lead links rather than inferred five-stage labels.
router.get('/growth/acquisition', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  if (req.user?.role === 'RECEPTIONIST') {
    try { if (JSON.parse(req.user.permissions || '{}').leads === false) return res.status(403).json({ error: 'Growth access denied' }) }
    catch { return res.status(403).json({ error: 'Growth access denied' }) }
  }
  let dates
  try { dates = enquiryDateRange(req.query.dateFrom, req.query.dateTo) }
  catch { return res.status(400).json({ error: 'Invalid date range' }) }
  try {
    const result = await verifiedAcquisitionForPeriod(dates, undefined, true)
    const ownerIds = [...new Set((result.records ?? []).map(record => record.assignedTo).filter((id): id is string => !!id))]
    const owners = ownerIds.length ? await prisma.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, firstName: true, lastName: true } }) : []
    const ownerNames = new Map(owners.map(owner => [owner.id, `${owner.firstName} ${owner.lastName}`.trim()]))
    res.json({ ...result, records: (result.records ?? []).map(record => ({ ...record, ownerName: record.assignedTo ? ownerNames.get(record.assignedTo) ?? null : null })) })
  } catch { res.status(500).json({ error: 'Acquisition information is currently unavailable' }) }
})

// ── Reporting (Part R) ────────────────────────────────────────────────────
router.get('/reports/response-time-leaderboard', requireAuth, adminAndReceptionist, async (_req, res) => res.json(await responseTimeLeaderboard()))
router.get('/reports/stage-conversion-rates',     requireAuth, adminAndReceptionist, async (_req, res) => res.json(await stageConversionRates()))
router.get('/reports/stale-leads',                requireAuth, adminAndReceptionist, async (_req, res) => res.json(await staleLeadsByOwner()))
router.get('/reports/weekly-cold-leads',          requireAuth, adminAndReceptionist, async (_req, res) => res.json(await weeklyColdLeadsDigest()))
router.get('/reports/case-acceptance',            requireAuth, clinicalStaff,        async (_req, res) => res.json(await caseAcceptanceReport()))
router.get('/reports/sequence-performance',       requireAuth, adminAndReceptionist, async (_req, res) => res.json(await sequencePerformanceReport()))
router.get('/reports/aging-receivables',          requireAuth, accountsOrAdmin,      async (_req, res) => res.json(await agingReceivablesReport()))
router.get('/reports/call-performance',           requireAuth, adminAndReceptionist, async (_req, res) => res.json(await callPerformanceReport()))
router.get('/reports/source-performance',         requireAuth, adminAndReceptionist, async (_req, res) => res.json(await sourcePerformance()))
router.get('/reports/lost-reasons',               requireAuth, adminAndReceptionist, async (_req, res) => res.json(await lostReasonsBreakdown()))
router.get('/reports/campaign-performance',       requireAuth, accountsOrAdmin, async (_req, res) => res.json(await campaignPerformance()))
// Clamp upper bound is 366 (not 180) so the Dashboard's "year" range option
// is genuinely supported, not silently truncated to ~6 months.
router.get('/reports/lead-trend',                 requireAuth, adminAndReceptionist, async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 7), 366)
  res.json(await leadTrend(days))
})
router.get('/reports/conversion-trend',           requireAuth, adminAndReceptionist, async (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 7), 366)
  res.json(await conversionTrend(days))
})
router.get('/reports/revenue-trend',              requireAuth, accountsOrAdmin,      async (req, res) => {
  const months = Math.min(Math.max(Number(req.query.months) || 6, 1), 24)
  res.json(await revenueTrend(months))
})
router.get('/insights',                           requireAuth, adminAndReceptionist, async (_req, res) => res.json(await crmInsights()))

// ── Patient Engagement (Product Experience Closure, Part 13) ─────────────
// Existing-patient lifecycle views — Recall/Treatment Follow-up/
// Reactivation. Reads only; never enrols or activates any sequence.
router.get('/patient-engagement/recall', requireAuth, clinicalStaff, async (_req: Request, res: Response) => {
  res.json(await recallOverview())
})
router.get('/patient-engagement/treatment-followup', requireAuth, clinicalStaff, async (_req: Request, res: Response) => {
  res.json(await treatmentFollowUpList())
})
router.post('/patient-engagement/treatment-followup/:patientId/assign', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  await assignTreatmentFollowUpOwner(req.params.patientId, req.body.ownerId ?? null)
  res.json({ success: true })
})
// Append-only internal outreach log. No automatic messaging or stage changes.
router.get('/patient-engagement/treatment-followup/plans/:planId/attempts', requireAuth, clinicalStaff, async (req: Request, res: Response) => {
  try {
    const attempts = await listTreatmentContactAttempts(req.params.planId)
    if (!attempts) { res.status(404).json({ error: 'Treatment plan not found' }); return }
    res.json(attempts)
  } catch { res.status(500).json({ error: 'Failed to load contact attempts' }) }
})
router.post('/patient-engagement/treatment-followup/plans/:planId/attempts', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const error = validateContactAttempt(req.body ?? {})
  if (error) { res.status(400).json({ error }); return }
  try {
    const attempt = await recordTreatmentContactAttempt(req.params.planId, req.body, req.user!)
    if (!attempt) { res.status(404).json({ error: 'Active follow-up treatment plan not found' }); return }
    res.status(201).json({ id: attempt.id, createdAt: attempt.createdAt })
  } catch { res.status(500).json({ error: 'Failed to save contact attempt' }) }
})
router.get('/patient-engagement/reactivation', requireAuth, clinicalStaff, async (_req: Request, res: Response) => {
  res.json(await reactivationCandidates())
})

// ── Lead source integration readiness (Part 12) ───────────────────────────
router.get('/source-readiness', requireAuth, adminAndReceptionist, async (_req: Request, res: Response) => {
  res.json(await sourceReadiness())
})

// ── Patient referrals (Part 17 — reuses the prior milestone's data) ──────
router.get('/referrals', requireAuth, clinicalStaff, async (_req: Request, res: Response) => {
  res.json(await listPatientReferrals())
})

// ── Lead follow-ups (Task model, entityType='LEAD') ──────────────────────
router.get('/follow-ups', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const ownerId = typeof req.query.ownerId === 'string' && req.query.ownerId ? req.query.ownerId : undefined
  res.json(await buildLeadFollowUpSummary({ ownerId }))
})

router.post('/follow-ups/:id/complete', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  try {
    res.json(await completeLeadFollowUp(req.params.id, {
      actorId: req.user!.id, role: req.user!.role, outcome: req.body?.outcome, evidence: req.body?.evidence,
      nextDueAt: typeof req.body?.nextDueAt === 'string' ? new Date(req.body.nextDueAt) : undefined,
    }))
  } catch (e: any) {
    res.status(400).json({ error: e.message || 'Follow-up could not be updated' })
  }
})

// ── Acquisition-to-revenue attribution (Phase 5) — accountsOrAdmin, same
// gate as aging-receivables: this exposes real collected-revenue figures,
// not just lead-pipeline counts. See revenue-attribution.service.ts for the
// single-linking-lead attribution rule and why ambiguous patients are
// excluded rather than guessed at.
router.get('/reports/acquisition-revenue', requireAuth, accountsOrAdmin, async (req: Request, res: Response) => {
  const { source, campaignId, ownerId, dateFrom, dateTo } = req.query as Record<string, string | undefined>
  res.json(await buildAcquisitionRevenueReport({
    source, campaignId, ownerId,
    dateFrom: dateFrom ? new Date(dateFrom) : undefined,
    dateTo:   dateTo ? new Date(dateTo) : undefined,
  }))
})

router.get('/reports/enquiry-overview', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  let dates
  try { dates = enquiryDateRange(req.query.dateFrom, req.query.dateTo) }
  catch { return res.status(400).json({ error: 'Invalid date range' }) }
  try {
    const [enquiries, report, suggestions] = await Promise.all([
      enquiryOverview(dates),
      verifiedAcquisitionForPeriod(dates),
      enquirySuggestions(dates),
    ])
    res.json({ acquisition: report, enquiries, suggestions })
  } catch (error) {
    console.error('[Enquiry overview]', error)
    res.status(500).json({ error: 'Could not load patient enquiries' })
  }
})

router.get('/reports/acquisition-revenue-by/:dimension', requireAuth, accountsOrAdmin, async (req: Request, res: Response) => {
  const dimension = req.params.dimension
  if (!['source', 'campaignId', 'ownerId'].includes(dimension)) {
    return res.status(400).json({ error: 'dimension must be one of: source, campaignId, ownerId' })
  }
  res.json(await acquisitionRevenueByDimension(dimension as 'source' | 'campaignId' | 'ownerId'))
})

router.get('/reports/unattributed-revenue', requireAuth, accountsOrAdmin, async (_req: Request, res: Response) => {
  res.json(await unattributedRevenueSummary())
})

// Clinic-wide Invoiced/Collected/Outstanding — independent of lead
// attribution, so the Revenue workspace still shows real numbers for the
// large majority of patients with no Lead link. Same guard as the
// attribution reports above.
router.get('/reports/clinic-revenue-summary', requireAuth, accountsOrAdmin, async (_req: Request, res: Response) => {
  res.json(await clinicRevenueSummary())
})

// ── Manual dispatcher triggers (testing/admin only — the real triggers are
// the setInterval schedulers wired in main.ts) ────────────────────────────
router.post('/dispatch/run', requireAuth, adminOnly, async (_req: Request, res: Response) => {
  const touches = await processDueScheduledTouches()
  const sla = await checkLeadSlas()
  const staleContacted = await sweepStaleContactedLeads()
  const reviews = await processDueReviewRequests()
  res.json({ live: isCrmAutomationLive(), features: crmFeatureStatus(), touches, sla, staleContacted, reviews })
})

// ── Automation mode status (Part 11 — Admin visibility) ───────────────────
// Read-only booleans only, never raw env values/secrets. Backing the Admin
// CRM Automation Settings page's "current mode" panel.
// Communication channel status — WhatsApp/Instagram/Facebook/Website Chat are
// Code Clinic's currently active patient-communication channels; SMS and
// Calling are built but not currently in active business use. SMS is
// genuinely derived (isSmsChannelActive() — the real gate sendSMS() checks,
// not a guess); Calling reflects the real 'calling_agents_enabled' setting
// the SIP voice pipeline itself checks before answering — so this can never
// silently drift from what the system is actually doing.
router.get('/automation-status', requireAuth, adminAndReceptionist, async (_req: Request, res: Response) => {
  res.json({
    masterLive: isCrmAutomationLive(),
    features:   crmFeatureStatus(),
    channels: {
      WHATSAPP:     'ACTIVE',
      INSTAGRAM:    'ACTIVE',
      FACEBOOK:     'ACTIVE',
      WEBSITE_CHAT: 'ACTIVE',
      SMS:          isSmsChannelActive() ? 'ACTIVE' : 'PAUSED',
      CALLING:      (await isCallingChannelActive()) ? 'ACTIVE' : 'PAUSED',
    },
  })
})

// ── Lead consent (release-blocker fix) ────────────────────────────────────
router.get('/leads/:id/consent', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const channel = req.query.channel as any
  res.json(await getLeadConsentHistory(req.params.id, channel))
})

router.post('/leads/:id/consent', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const { channel, status, purpose, source, metadata } = req.body as {
    channel: string; status: LeadConsentStatus; purpose: LeadConsentPurpose; source: LeadConsentSource; metadata?: Record<string, unknown>
  }
  if (!channel || !status || !purpose || !source) {
    return res.status(400).json({ error: 'channel, status, purpose, and source are required' })
  }
  const record = await recordLeadConsent({ leadId: req.params.id, channel: channel as any, status, purpose, source, recordedByUserId: req.user!.id, metadata })
  res.status(201).json(record)
})

// ── Waitlist entries (Part 7/8 — explicit per-patient requests) ──────────
router.get('/waitlist', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const isActive = req.query.isActive === 'false' ? false : true
  res.json(await listWaitlistEntries({ isActive }))
})

router.post('/waitlist', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const { patientId, serviceId, preferredDoctorId, preferredDateFrom, preferredDateTo, timePreference, priority, notes } = req.body
  if (!patientId || !serviceId) return res.status(400).json({ error: 'patientId and serviceId are required' })
  try {
    const entry = await createWaitlistEntry({
      patientId, serviceId,
      preferredDoctorId: preferredDoctorId || null,
      preferredDateFrom: preferredDateFrom ? new Date(preferredDateFrom) : null,
      preferredDateTo:   preferredDateTo ? new Date(preferredDateTo) : null,
      timePreference: timePreference || null,
      priority: typeof priority === 'number' ? priority : null,
      notes: notes || null,
      createdByUserId: req.user!.id,
    })
    res.status(201).json(entry)
  } catch (e: any) {
    res.status(400).json({ error: e.message || 'Failed to create waitlist entry' })
  }
})

router.post('/waitlist/:id/pause', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  await pauseOrRemoveWaitlistEntry(req.params.id, 'pause')
  res.json({ success: true })
})

router.post('/waitlist/:id/cancel', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  await pauseOrRemoveWaitlistEntry(req.params.id, 'cancel')
  res.json({ success: true })
})

router.post('/waitlist/:id/fulfilled', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  await markWaitlistEntryFulfilled(req.params.id)
  res.json({ success: true })
})


const recareCallSchema = z.object({
  patientId: z.string().uuid(),
  contactMethod: z.enum(['Call', 'Text', 'WhatsApp', 'Other']),
  contactedAt: z.string().datetime({ offset: true }),
  reached: z.enum(['Yes', 'No', 'Not Tried']),
  appointmentSet: z.boolean(),
  appointmentDate: z.string().datetime({ offset: true }).nullable().optional(),
  attendance: z.enum(['PENDING', 'CAME', 'NO_SHOW', 'RESCHEDULED', 'CANCELED']).default('PENDING'),
  rescheduledDate: z.string().datetime({ offset: true }).nullable().optional(),
  comment: z.string().max(2000).nullable().optional(),
}).strict()


// Weekly recare summary is calculated from the persisted outreach ledger.
// Inclusive Kampala calendar dates; caller metrics count individual outreach entries.
router.get('/patient-engagement/recare-calls/weekly', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const start = typeof req.query.start === 'string' ? req.query.start : ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) {
    res.status(400).json({ error: 'Provide start as YYYY-MM-DD' }); return
  }
  const startAt = new Date(`${start}T00:00:00+03:00`)
  if (Number.isNaN(startAt.getTime()) || new Date(`${start}T00:00:00Z`).toISOString().slice(0, 10) !== start) {
    res.status(400).json({ error: 'Invalid calendar date' }); return
  }
  const endAt = new Date(startAt.getTime() + 7 * 86400000)
  try {
    const calls = await prisma.patientRecareCall.findMany({
      where: { contactedAt: { gte: startAt, lt: endAt } },
      orderBy: { contactedAt: 'asc' },
      select: {
        id: true, contactedAt: true, contactMethod: true, reached: true, appointmentSet: true,
        attendance: true, appointmentDate: true, rescheduledDate: true, recordedByName: true,
        patient: { select: { id: true, firstName: true, lastName: true } },
      },
    })
    res.json({
      start, endExclusive: endAt.toISOString(),
      totals: {
        contacted: calls.length,
        answered: calls.filter(c => c.reached === 'Yes').length,
        booked: calls.filter(c => c.appointmentSet).length,
        came: calls.filter(c => c.attendance === 'CAME').length,
        rescheduled: calls.filter(c => c.attendance === 'RESCHEDULED').length,
      },
      calls,
    })
  } catch {
    res.status(500).json({ error: 'Failed to load weekly recare report' })
  }
})

// Recare visit summary derived from existing EMR appointment records only.
// It deliberately excludes the unverified historic HTML export and avoids name-based joins.
router.get('/patient-engagement/recare-visit-summary', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200)
  const offset = Number(req.query.offset ?? 0)
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : ''
  if (search.length > 100) { res.status(400).json({ error: 'Search is too long' }); return }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) { res.status(400).json({ error: 'Invalid recare offset' }); return }
  try {
    const completedStatuses = ['COMPLETED', 'SESSION_COMPLETE', 'DEPARTED'] as const
    const matchingPatients = search ? await prisma.patient.findMany({
      where: { OR: [{ firstName: { contains: search, mode: 'insensitive' } }, { lastName: { contains: search, mode: 'insensitive' } }, { id: { equals: search } }] },
      select: { id: true },
    }) : null
    const visitWhere = { status: { in: [...completedStatuses] }, startAt: { lte: new Date() },
      ...(matchingPatients ? { patientId: { in: matchingPatients.map(p => p.id) } } : {}) }
    const grouped = await prisma.appointment.groupBy({
      by: ['patientId'],
      where: visitWhere,
      _count: { id: true }, _min: { startAt: true }, _max: { startAt: true },
      orderBy: [{ _max: { startAt: 'asc' } }, { patientId: 'asc' }],
      skip: offset,
      take: limit + 1,
    })
    // Clinic-wide counts are calculated before pagination and respect patient search.
    // These are provisional visit-age bands, not clinically prescribed recall intervals.
    const allVisitGroups = await prisma.appointment.groupBy({
      by: ['patientId'], where: visitWhere,
      _count: { id: true }, _max: { startAt: true },
    })
    const summaryNow = Date.now()
    const totals = {
      patients: allVisitGroups.length,
      repeatPatients: allVisitGroups.filter(g => g._count.id >= 2).length,
      days180Plus: allVisitGroups.filter(g => g._max.startAt && summaryNow - g._max.startAt.getTime() >= 180 * 86400000).length,
    }
    const hasMore = grouped.length > limit
    const page = grouped.slice(0, limit)
    const patientIds = page.map(g => g.patientId)
    const patientRows = await prisma.patient.findMany({
      where: { id: { in: patientIds } },
      select: { id: true, firstName: true, lastName: true },
    })
    // Fetch latest outreach for every patient on this page, independent of the
    // clinic-wide recent-call limit. Never infer contact history by name/phone.
    const pageCalls = patientIds.length ? await prisma.patientRecareCall.findMany({
      where: { patientId: { in: patientIds } },
      orderBy: [{ contactedAt: 'desc' }, { createdAt: 'desc' }],
      select: { patientId: true, contactedAt: true, contactMethod: true, reached: true,
        recordedByName: true, appointmentSet: true, appointmentDate: true,
        attendance: true, rescheduledDate: true, comment: true },
    }) : []
    const latestCallByPatient = new Map<string, (typeof pageCalls)[number]>()
    for (const call of pageCalls) {
      if (!latestCallByPatient.has(call.patientId)) latestCallByPatient.set(call.patientId, call)
    }
    const patientById = new Map(patientRows.map(p => [p.id, p]))
    const now = Date.now()
    res.json({
      source: 'EMR_COMPLETED_APPOINTMENTS',
      scope: 'Oldest last completed appointment first across EMR patients; up to 200 patients, not the historic periodontal therapy export',
      pagination: { offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null },
      totals,
      patients: page.flatMap(g => {
        const p = patientById.get(g.patientId)
        if (!p) return []
        const first = g._min.startAt
        const last = g._max.startAt
        const daysSince = last ? Math.max(0, Math.floor((now - last.getTime()) / 86400000)) : null
        return [{
          id: p.id, firstName: p.firstName, lastName: p.lastName,
          totalVisits: g._count.id, firstVisit: first?.toISOString() ?? null,
          lastVisit: last?.toISOString() ?? null, daysSince,
          latestRecareCall: latestCallByPatient.get(p.id) ?? null,
          priority: daysSince === null ? 'Unknown' : daysSince >= 365 ? 'High' : daysSince >= 180 ? 'Medium' : daysSince >= 90 ? 'Low' : 'Recent',
        }]
      }),
    })
  } catch {
    res.status(500).json({ error: 'Failed to load recare visit summary' })
  }
})

// Staff-only recare call ledger. Every entry is linked to an existing EMR patient;
// this endpoint does not create patients or send outbound communications.
router.get('/patient-engagement/recare-calls', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const patientId = typeof req.query.patientId === 'string' ? req.query.patientId : undefined
  if (patientId && !z.string().uuid().safeParse(patientId).success) {
    res.status(400).json({ error: 'Invalid patient ID' }); return
  }
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 200)
  try {
    const calls = await prisma.patientRecareCall.findMany({
      where: patientId ? { patientId } : undefined,
      orderBy: [{ contactedAt: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      include: { patient: { select: { id: true, firstName: true, lastName: true, phone: true } } },
    })
    res.json({ calls })
  } catch {
    res.status(500).json({ error: 'Failed to load recare calls' })
  }
})

router.post('/patient-engagement/recare-calls', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const parsed = recareCallSchema.safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: 'Invalid recare call details' }); return }
  const input = parsed.data
  if (input.attendance === 'RESCHEDULED' && !input.rescheduledDate) {
    res.status(400).json({ error: 'Rescheduled date is required' }); return
  }
  try {
    const patient = await prisma.patient.findUnique({ where: { id: input.patientId }, select: { id: true } })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    const call = await prisma.patientRecareCall.create({
      data: {
        patientId: input.patientId,
        contactMethod: input.contactMethod,
        contactedAt: new Date(input.contactedAt),
        reached: input.reached,
        appointmentSet: input.appointmentSet,
        appointmentDate: input.appointmentDate ? new Date(input.appointmentDate) : null,
        attendance: input.attendance,
        rescheduledDate: input.rescheduledDate ? new Date(input.rescheduledDate) : null,
        comment: input.comment ?? null,
        recordedById: req.user!.id,
        recordedByName: [req.user!.firstName, req.user!.lastName].filter(Boolean).join(' '),
      },
    })
    res.status(201).json({ call })
  } catch {
    res.status(500).json({ error: 'Failed to record recare call' })
  }
})

 
// Staff may correct a recare entry after a patient responds or attends later.
// Preserve the original patient, contact date and recorder for accountability.
router.patch('/patient-engagement/recare-calls/:id', requireAuth, adminAndReceptionist, async (req: Request, res: Response) => {
  const id = String(req.params.id || '')
  if (!z.string().uuid().safeParse(id).success) { res.status(400).json({ error: 'Invalid recare call ID' }); return }
  const updateSchema = recareCallSchema.omit({ patientId: true, contactedAt: true }).strict()
  const parsed = updateSchema.safeParse(req.body)
  if (!parsed.success) { res.status(400).json({ error: 'Invalid recare update details' }); return }
  const input = parsed.data
  if (input.attendance === 'RESCHEDULED' && !input.rescheduledDate) {
    res.status(400).json({ error: 'Rescheduled date is required' }); return
  }
  try {
    const existing = await prisma.patientRecareCall.findUnique({ where: { id }, select: { id: true } })
    if (!existing) { res.status(404).json({ error: 'Recare call not found' }); return }
    const call = await prisma.patientRecareCall.update({
      where: { id },
      data: {
        contactMethod: input.contactMethod, reached: input.reached,
        appointmentSet: input.appointmentSet,
        appointmentDate: input.appointmentDate ? new Date(input.appointmentDate) : null,
        attendance: input.attendance,
        rescheduledDate: input.rescheduledDate ? new Date(input.rescheduledDate) : null,
        comment: input.comment ?? null,
      },
    })
    res.json({ call })
  } catch {
    res.status(500).json({ error: 'Failed to update recare call' })
  }
})

export default router
