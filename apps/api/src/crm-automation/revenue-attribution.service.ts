// ─────────────────────────────────────────────────────────────────────────
// CRM Automation — acquisition-to-revenue attribution (Phase 5).
//
// Lead.CONVERTED does NOT mean revenue. This module keeps every stage
// separate and defensible:
//   Lead -> Contacted -> Qualified -> Booked -> Attended -> Treatment
//   Accepted -> Treatment Value -> Invoiced -> Collected
//
// Attribution rule (the one that matters most here): Lead.convertedToPatientId
// links a Lead to the Patient it produced, but that link is a plain string,
// not an enforced 1:1 relation — routes/crm.ts's convert handler reuses an
// existing Patient row when one already matches the phone number, so in
// principle more than one Lead can end up pointing at the same Patient
// (e.g. two separate inquiries from the same person, both later converted).
// Naively summing "this patient's lifetime payments" and crediting them to
// EVERY lead that points at that patient would double-count real money.
//
// So: a patient's revenue is only ever attributed when EXACTLY ONE lead
// (across the whole leads table, not just the current filter) points at
// that patient. Any patient linked from more than one lead is reported
// separately as ambiguous and excluded from every per-dimension total —
// never split, never guessed, never assigned to "whichever lead is newer."
// Patients with zero lead link at all (walk-ins, referrals, historical
// import) are simply outside every attribution bucket — their revenue is
// real but has no acquisition story to attach it to.
// ─────────────────────────────────────────────────────────────────────────
import { prisma } from '../lib/prisma'
import { VERIFIED_ACQUISITION } from './conversation-classification'
import { ATTENDED_STATUSES } from '../services/patient-analytics.service'

export interface AttributionFilters {
  source?: string
  campaignId?: string
  ownerId?: string   // Lead.assignedTo
  dateFrom?: Date    // Lead.createdAt >= dateFrom
  dateTo?: Date      // Lead.createdAt <= dateTo
}

interface LeadPatientLink {
  leadId: string
  patientId: string
  source: string
  campaignId: string | null
  assignedTo: string | null
  createdAt: Date
  acquisitionCategory?: string
  verified?: boolean
}

// Current explicit stage and audited stage history are both evidence; never infer skipped intermediate stages.
const OPEN_LEAD_REACHED = (toStage: string) => ({ OR: [{ status: toStage }, { stageHistory: { some: { toStage } } }] })

function matchesFilters(link: LeadPatientLink, filters: AttributionFilters): boolean {
  if (link.acquisitionCategory !== 'NEW_PATIENT' || !link.verified) return false
  if (filters.source && link.source !== filters.source) return false
  if (filters.campaignId && link.campaignId !== filters.campaignId) return false
  if (filters.ownerId && link.assignedTo !== filters.ownerId) return false
  if (filters.dateFrom && link.createdAt < filters.dateFrom) return false
  if (filters.dateTo && link.createdAt > filters.dateTo) return false
  return true
}

// Every Lead -> Patient link that exists at all, used to detect ambiguity
// (a patient pointed at by more than one lead) regardless of which lead is
// in scope for the current filter — ambiguity is a property of the patient,
// not of one lead's filter match.
async function loadLeadPatientLinks(): Promise<LeadPatientLink[]> {
  const leads = await prisma.lead.findMany({
    where:  { convertedToPatientId: { not: null } },
    select: { id: true, convertedToPatientId: true, source: true, campaignId: true, assignedTo: true, createdAt: true, acquisitionCategory: true, acquisitionReviewedAt: true, stageHistory: { where: { reason: 'staff_verified_patient_booking', changedBy: { not: null } }, select: { id: true }, take: 1 } },
  })
  return leads.map(l => ({ leadId: l.id, patientId: l.convertedToPatientId!, source: l.source, campaignId: l.campaignId, assignedTo: l.assignedTo, createdAt: l.createdAt, acquisitionCategory: l.acquisitionCategory, verified: Boolean(l.acquisitionReviewedAt && l.stageHistory?.length) }))
}

// Patient ids with exactly one linking lead that also matches `filters`, plus
// the count of patients excluded because more than one lead points at them.
async function cleanlyAttributedPatientIds(filters: AttributionFilters, allLinks: LeadPatientLink[]): Promise<{ patientIds: string[]; ambiguousPatientCount: number }> {
  const byPatient = new Map<string, LeadPatientLink[]>()
  for (const link of allLinks) {
    byPatient.set(link.patientId, [...(byPatient.get(link.patientId) ?? []), link])
  }

  const patientIds: string[] = []
  let ambiguousPatientCount = 0
  for (const [patientId, links] of byPatient) {
    const matchingInFilter = links.filter(l => matchesFilters(l, filters))
    if (matchingInFilter.length === 0) continue // this patient has no lead in scope for this filter at all
    if (links.length > 1) { ambiguousPatientCount++; continue } // multiple leads EVER point here — exclude, don't guess
    patientIds.push(patientId)
  }
  return { patientIds, ambiguousPatientCount }
}

async function sumTreatmentValueUGX(patientIds: string[]): Promise<number> {
  if (patientIds.length === 0) return 0
  const plans = await prisma.treatmentPlan.findMany({
    where:  { patientId: { in: patientIds } },
    select: { costPerUnit: true, quantity: true, discount: true },
  })
  return plans.reduce((sum, p) => sum + Math.max(0, p.costPerUnit * p.quantity - p.discount), 0)
}

async function sumInvoicedUGX(patientIds: string[]): Promise<number> {
  if (patientIds.length === 0) return 0
  const agg = await prisma.invoice.aggregate({ where: { patientId: { in: patientIds } }, _sum: { totalUGX: true } })
  return agg._sum.totalUGX ?? 0
}

async function sumCollectedUGX(patientIds: string[]): Promise<number> {
  if (patientIds.length === 0) return 0
  const agg = await prisma.payment.aggregate({ where: { patientId: { in: patientIds } }, _sum: { amountUGX: true } })
  return agg._sum.amountUGX ?? 0
}

export interface AcquisitionRevenueReport {
  filters: AttributionFilters
  funnel: {
    leadCount: number
    contactedCount: number
    qualifiedCount: number
    convertedCount: number
    linkedPatientCount: number
    bookedCount: number
    attendedCount: number
    treatmentAcceptedCount: number
    payingClientCount: number
  }
  revenue: {
    treatmentValueUGX: number
    invoicedUGX: number
    collectedUGX: number
  }
  ambiguousPatientCount: number
  note: string
}

export async function buildAcquisitionRevenueReport(filters: AttributionFilters = {}): Promise<AcquisitionRevenueReport> {
  const leadWhere: Record<string, unknown> = { ...VERIFIED_ACQUISITION }
  if (filters.source) leadWhere.source = filters.source
  if (filters.campaignId) leadWhere.campaignId = filters.campaignId
  if (filters.ownerId) leadWhere.assignedTo = filters.ownerId
  if (filters.dateFrom || filters.dateTo) {
    leadWhere.createdAt = {
      ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
      ...(filters.dateTo ? { lte: filters.dateTo } : {}),
    }
  }

  const [leadCount, contactedCount, qualifiedCount, convertedCount, allLinks] = await Promise.all([
    prisma.lead.count({ where: leadWhere }),
    prisma.lead.count({ where: { AND: [leadWhere, OPEN_LEAD_REACHED('CONTACTED')] } }),
    prisma.lead.count({ where: { AND: [leadWhere, OPEN_LEAD_REACHED('QUALIFIED')] } }),
    prisma.lead.count({ where: { AND: [leadWhere, OPEN_LEAD_REACHED('CONVERTED')] } }),
    loadLeadPatientLinks(),
  ])

  const { patientIds, ambiguousPatientCount } = await cleanlyAttributedPatientIds(filters, allLinks)

  const [appointments, treatmentAcceptedCount, payingPatients, treatmentValueUGX, invoicedUGX, collectedUGX] = await Promise.all([
    patientIds.length
      ? prisma.appointment.findMany({ where: { patientId: { in: patientIds } }, select: { patientId: true, status: true } })
      : Promise.resolve([]),
    patientIds.length
      ? prisma.patient.count({ where: { id: { in: patientIds }, treatmentPlanStatus: 'ACCEPTED' } })
      : Promise.resolve(0),
    patientIds.length
      ? prisma.payment.findMany({ where: { patientId: { in: patientIds }, amountUGX: { gt: 0 } }, select: { patientId: true } })
      : Promise.resolve([]),
    sumTreatmentValueUGX(patientIds),
    sumInvoicedUGX(patientIds),
    sumCollectedUGX(patientIds),
  ])

  const bookedPatientIds = new Set(appointments.filter(a => !['CANCELLED','CANCELLED_RESCHEDULED','RESCHEDULED','IMPORTED'].includes(a.status)).map(a => a.patientId))
  const attendedPatientIds = new Set(appointments.filter(a => (ATTENDED_STATUSES as string[]).includes(a.status)).map(a => a.patientId))

  return {
    filters,
    funnel: {
      leadCount,
      contactedCount,
      qualifiedCount,
      convertedCount,
      linkedPatientCount: patientIds.length,
      bookedCount: bookedPatientIds.size,
      attendedCount: attendedPatientIds.size,
      treatmentAcceptedCount,
      payingClientCount: new Set(payingPatients.map(p => p.patientId)).size,
    },
    revenue: { treatmentValueUGX, invoicedUGX, collectedUGX },
    ambiguousPatientCount,
    note:
      'Booked/Attended/Treatment Accepted/revenue figures cover only patients with EXACTLY ONE linking lead — patients ' +
      `linked from more than one lead (${ambiguousPatientCount} in this cohort) are excluded rather than having their ` +
      'revenue guessed or split. Revenue figures are lifetime totals for the attributed patients, not activity within ' +
      'dateFrom/dateTo (that window only scopes which leads count toward Lead/Contacted/Qualified). ' +
      'Converted != revenue: booked/attended/treatment-accepted/paying/invoiced/collected are tracked separately on purpose. ' +
      'Paying clients are distinct cleanly-attributed patients with at least one positive Payment row.',
  }
}

export interface SourceOutcomeEvidence {
  source: string
  leadCount: number
  directLinkedPatientCount: number
  evidenceMatchedPatientCount: number
  ambiguousIdentityCount: number
  bookedCount: number
  attendedCount: number
  note: string
}

// Period-scoped operational outcomes by acquisition source.
//
// Use the canonical staff-verified acquisition cohort. A shared contact
// number or historical link is not verified acquisition evidence.
export async function buildSourceOutcomeEvidence(source: string, start: Date, end: Date): Promise<SourceOutcomeEvidence> {
  const { verifiedAcquisitionForPeriod } = await import('./growth-overview.service')
  const result = await verifiedAcquisitionForPeriod({gte:start,lte:new Date(end.getTime()-1)}, source)
  return {
    source, leadCount:result.newEnquiries, directLinkedPatientCount:result.booked,
    evidenceMatchedPatientCount:0, ambiguousIdentityCount:0,
    bookedCount:result.booked, attendedCount:result.attended,
    note:'Only staff-verified unique new-patient links and appointment evidence count. Telephone-only and unverified links are excluded.',
  }
}

export interface AcquisitionRevenueBucket {
  key: string
  leadCount: number
  bookedCount: number
  attendedCount: number
  treatmentAcceptedCount: number
  treatmentValueUGX: number
  invoicedUGX: number
  collectedUGX: number
}

// Clinic-wide breakdown by a single dimension (source, campaign, or owner) —
// one pass, reusing the same clean-attribution rule as the single-cohort
// report above, for building a dashboard without N sequential report calls.
export async function acquisitionRevenueByDimension(dimension: 'source' | 'campaignId' | 'ownerId'): Promise<{ buckets: AcquisitionRevenueBucket[]; ambiguousPatientCount: number }> {
  const allLinks = await loadLeadPatientLinks()
  const keyOf = (l: LeadPatientLink): string | null =>
    dimension === 'source' ? l.source : dimension === 'campaignId' ? l.campaignId : l.assignedTo

  const byPatient = new Map<string, LeadPatientLink[]>()
  for (const link of allLinks) byPatient.set(link.patientId, [...(byPatient.get(link.patientId) ?? []), link])

  const patientIdsByKey = new Map<string, string[]>()
  let ambiguousPatientCount = 0
  for (const [patientId, links] of byPatient) {
    if (links.length > 1) { ambiguousPatientCount++; continue }
    if (!matchesFilters(links[0], {})) continue
    const key = keyOf(links[0])
    if (key === null) continue
    patientIdsByKey.set(key, [...(patientIdsByKey.get(key) ?? []), patientId])
  }

  const leadWhereDimension = (key: string) => (dimension === 'source' ? { source: key } : dimension === 'campaignId' ? { campaignId: key } : { assignedTo: key })

  const buckets: AcquisitionRevenueBucket[] = []
  for (const [key, patientIds] of patientIdsByKey) {
    const [leadCount, appointments, treatmentAcceptedCount, treatmentValueUGX, invoicedUGX, collectedUGX] = await Promise.all([
      prisma.lead.count({ where: { ...VERIFIED_ACQUISITION, ...leadWhereDimension(key) } }),
      prisma.appointment.findMany({ where: { patientId: { in: patientIds } }, select: { patientId: true, status: true } }),
      prisma.patient.count({ where: { id: { in: patientIds }, treatmentPlanStatus: 'ACCEPTED' } }),
      sumTreatmentValueUGX(patientIds),
      sumInvoicedUGX(patientIds),
      sumCollectedUGX(patientIds),
    ])
    const bookedCount = new Set(appointments.filter(a => !['CANCELLED','CANCELLED_RESCHEDULED','RESCHEDULED','IMPORTED'].includes(a.status)).map(a => a.patientId)).size
    const attendedCount = new Set(appointments.filter(a => (ATTENDED_STATUSES as string[]).includes(a.status)).map(a => a.patientId)).size
    buckets.push({ key, leadCount, bookedCount, attendedCount, treatmentAcceptedCount, treatmentValueUGX, invoicedUGX, collectedUGX })
  }

  return { buckets: buckets.sort((a, b) => b.collectedUGX - a.collectedUGX), ambiguousPatientCount }
}

export interface ClinicRevenueSummary {
  invoicedUGX: number
  collectedUGX: number
  outstandingUGX: number
  invoiceCount: number
  unpaidInvoiceCount: number
  note: string
}

// Clinic-wide Invoiced/Collected/Outstanding, independent of lead
// attribution — every real Invoice/Payment row counts here, including the
// large majority of patients with no Lead link at all (walk-ins,
// referrals, historical/imported patients), so this never goes blank just
// because a patient's acquisition source wasn't a tracked Lead. Collected
// reads the local Payment table only — if the clinic's real payment
// activity is recorded in QuickBooks instead, that has not been synced
// back into this table (sync is one-way, Code Clinic -> QuickBooks), so it
// is honestly not reflected here rather than guessed at.
export async function clinicRevenueSummary(): Promise<ClinicRevenueSummary> {
  const [invoicedAgg, collectedAgg, outstandingAgg, invoiceCount, unpaidInvoiceCount] = await Promise.all([
    prisma.invoice.aggregate({ _sum: { totalUGX: true }, where: { status: { not: 'CANCELLED' } } }),
    prisma.payment.aggregate({ _sum: { amountUGX: true } }),
    prisma.invoice.aggregate({ _sum: { totalUGX: true }, _count: true, where: { status: { in: ['UNPAID', 'SENT', 'PARTIAL', 'OVERDUE'] } } }),
    prisma.invoice.count({ where: { status: { not: 'CANCELLED' } } }),
    prisma.invoice.count({ where: { status: { in: ['UNPAID', 'SENT', 'PARTIAL', 'OVERDUE'] } } }),
  ])

  return {
    invoicedUGX: invoicedAgg._sum.totalUGX ?? 0,
    collectedUGX: collectedAgg._sum.amountUGX ?? 0,
    outstandingUGX: outstandingAgg._sum.totalUGX ?? 0,
    invoiceCount,
    unpaidInvoiceCount,
    note:
      'Invoiced and Outstanding cover every active invoice, regardless of whether the patient came from a tracked lead. ' +
      'Collected reads only Code Clinic\'s own Payment records — if payments are recorded in QuickBooks instead, that ' +
      'activity is not synced back into this app and will not appear here.',
  }
}

export interface UnattributedRevenueSummary {
  totalCollectedUGX: number
  attributedToLeadUGX: number
  ambiguousMultiLeadUGX: number
  unattributedUGX: number
  note: string
}

// Clinic-wide: of every UGX actually collected, how much can be traced back
// to a single, unambiguous lead? The remainder is real revenue this report
// simply cannot explain the origin of — reported honestly, not hidden.
export async function unattributedRevenueSummary(): Promise<UnattributedRevenueSummary> {
  const [totalAgg, allLinks] = await Promise.all([
    prisma.payment.aggregate({ _sum: { amountUGX: true } }),
    loadLeadPatientLinks(),
  ])
  const totalCollectedUGX = totalAgg._sum.amountUGX ?? 0

  const byPatient = new Map<string, LeadPatientLink[]>()
  for (const link of allLinks) byPatient.set(link.patientId, [...(byPatient.get(link.patientId) ?? []), link])

  const cleanPatientIds = [...byPatient.entries()].filter(([, links]) => links.length === 1 && matchesFilters(links[0], {})).map(([id]) => id)
  const ambiguousPatientIds = [...byPatient.entries()].filter(([, links]) => links.length > 1).map(([id]) => id)

  const [attributedToLeadUGX, ambiguousMultiLeadUGX] = await Promise.all([
    sumCollectedUGX(cleanPatientIds),
    sumCollectedUGX(ambiguousPatientIds),
  ])

  return {
    totalCollectedUGX,
    attributedToLeadUGX,
    ambiguousMultiLeadUGX,
    unattributedUGX: Math.max(0, totalCollectedUGX - attributedToLeadUGX - ambiguousMultiLeadUGX),
    note:
      'unattributedUGX covers payments without a verified acquisition link (walk-ins, referrals, unreviewed or historical/imported ' +
      'patients) — real collected revenue this report has no acquisition story for. ambiguousMultiLeadUGX is money for ' +
      'patients linked from more than one lead, deliberately not attributed to any single one of them.',
  }
}
