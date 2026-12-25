import { prisma } from '../lib/prisma'
import { endOfKampalaDay, startOfKampalaDay } from '../utils/kampala-time'
import { loadTreatmentConversion } from '../services/treatment-conversion-data.service'
import { enquiryOverview, type EnquiryDates } from './enquiry-overview.service'

const ATTENDED = ['ARRIVED', 'CHECKED_IN', 'WAITING', 'IN_OPERATORY', 'IN_CHAIR', 'WITH_PROVIDER', 'IN_PROGRESS', 'SESSION_COMPLETE', 'READY_CHECKOUT', 'CHECKOUT', 'COMPLETED', 'DEPARTED']
const NOT_BOOKED = ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'IMPORTED']

export type AcquisitionEvidence = {
  id: string
  name?: string | null
  assignedTo?: string | null
  createdAt: Date
  firstHumanReplyAt: Date | null
  lastInboundReplyAt: Date | null
  convertedToPatientId: string | null
  stageHistory: Array<{ toStage: string; reason: string | null; changedBy: string | null; changedAt: Date }>
  source?: string
  campaignId?: string | null
  campaignName?: string | null
}

export type AppointmentEvidence = { patientId: string; startAt: Date; createdAt: Date; status: string }

export function acquisitionMilestones(leads: AcquisitionEvidence[], appointments: AppointmentEvidence[]) {
  const appointmentsByPatient = new Map<string, AppointmentEvidence[]>()
  for (const appointment of appointments) {
    const existing = appointmentsByPatient.get(appointment.patientId) ?? []
    existing.push(appointment)
    appointmentsByPatient.set(appointment.patientId, existing)
  }

  let engaged = 0, booked = 0, attended = 0, engagedAndBooked = 0
  const records: Array<{id: string; name: string | null; assignedTo: string | null; channel: string; createdAt: Date; engaged: boolean; booked: boolean; attended: boolean}> = []
  const sources = new Map<string, { source: string; enquiries: number; engaged: number; booked: number; attended: number }>()
  const campaigns = new Map<string, { campaignId: string; campaignName: string; enquiries: number; engaged: number; booked: number; attended: number }>()
  for (const lead of leads) {
    const isEngaged = Boolean(lead.firstHumanReplyAt && lead.lastInboundReplyAt && lead.lastInboundReplyAt > lead.firstHumanReplyAt)
      || lead.stageHistory.some(h => h.toStage === 'QUALIFIED' && h.changedBy && h.reason?.startsWith('qualifying_intent:'))
    const verifiedLink = lead.stageHistory.some(h => h.toStage === 'CONVERTED' && h.reason === 'staff_verified_patient_booking' && h.changedBy)
    const visits = verifiedLink && lead.convertedToPatientId ? appointmentsByPatient.get(lead.convertedToPatientId) ?? [] : []
    const afterEnquiry = visits.filter(visit => visit.createdAt >= lead.createdAt && visit.startAt >= lead.createdAt)
    const isBooked = afterEnquiry.some(visit => !NOT_BOOKED.includes(visit.status))
    const isAttended = afterEnquiry.some(visit => ATTENDED.includes(visit.status))
    if (isEngaged) engaged++
    if (isBooked) booked++
    if (isAttended) attended++
    if (isEngaged && isBooked) engagedAndBooked++
    const source = lead.source || 'UNKNOWN'
    records.push({ id: lead.id, name: lead.name ?? null, assignedTo: lead.assignedTo ?? null, channel: source, createdAt: lead.createdAt, engaged: isEngaged, booked: isBooked, attended: isAttended })
    const bucket = sources.get(source) ?? { source, enquiries: 0, engaged: 0, booked: 0, attended: 0 }
    bucket.enquiries++; bucket.engaged += Number(isEngaged); bucket.booked += Number(isBooked); bucket.attended += Number(isAttended)
    sources.set(source, bucket)
    const campaignId = lead.campaignId || 'UNATTRIBUTED'
    const campaign = campaigns.get(campaignId) ?? { campaignId, campaignName: lead.campaignName || (lead.campaignId ? 'Campaign name not recorded' : 'Not recorded'), enquiries: 0, engaged: 0, booked: 0, attended: 0 }
    campaign.enquiries++; campaign.engaged += Number(isEngaged); campaign.booked += Number(isBooked); campaign.attended += Number(isAttended)
    campaigns.set(campaignId, campaign)
  }

  const newEnquiries = leads.length
  return {
    newEnquiries, engaged, booked, attended, records, sources: [...sources.values()], campaigns: [...campaigns.values()],
    rates: {
      enquiryToEngaged: newEnquiries ? engaged / newEnquiries : null,
      engagedToBooked: engaged ? engagedAndBooked / engaged : null,
      bookedToAttended: booked ? attended / booked : null,
      enquiryToAttended: newEnquiries ? attended / newEnquiries : null,
    },
  }
}

export function growthDateRange(dateFrom?: Date, dateTo?: Date): EnquiryDates {
  const now = new Date()
  return {
    gte: dateFrom ?? startOfKampalaDay(new Date(now.getTime() - 29 * 86_400_000)),
    lte: dateTo ?? new Date(endOfKampalaDay(now).getTime() - 1),
  }
}

export async function loadAcquisitionEvidence(leads: AcquisitionEvidence[], cutoff: Date) {
  const patientIds = [...new Set(leads.map(lead => lead.convertedToPatientId).filter((id): id is string => !!id))]
  const [links, patients, appointments] = patientIds.length ? await Promise.all([
    prisma.lead.groupBy({ by: ['convertedToPatientId'], where: { convertedToPatientId: { in: patientIds } }, _count: { _all: true } }),
    prisma.patient.findMany({ where: { id: { in: patientIds }, patientType: 'NEW', importSource: null }, select: { id: true, createdAt: true } }),
    prisma.appointment.findMany({ where: { patientId: { in: patientIds }, createdAt: { lte: cutoff } }, select: { patientId: true, startAt: true, createdAt: true, status: true } }),
  ]) : [[], [], []]
  const unique = new Set(links.filter(link => link._count._all === 1).map(link => link.convertedToPatientId))
  const eligible = new Map(patients.map(patient => [patient.id, patient.createdAt]))
  const evidence = leads.map(lead => {
    const patient = lead.convertedToPatientId
    const linked = patient && unique.has(patient) && eligible.has(patient)
      && eligible.get(patient)! >= lead.createdAt
      && !appointments.some(a => a.patientId === patient && a.startAt < lead.createdAt && ATTENDED.includes(a.status))
    return { ...lead,
      firstHumanReplyAt: lead.firstHumanReplyAt && lead.firstHumanReplyAt <= cutoff ? lead.firstHumanReplyAt : null,
      lastInboundReplyAt: lead.lastInboundReplyAt && lead.lastInboundReplyAt <= cutoff ? lead.lastInboundReplyAt : null,
      convertedToPatientId: linked ? patient : null,
    }
  })
  return acquisitionMilestones(evidence, appointments.map(a => a.startAt > cutoff && ATTENDED.includes(a.status) ? { ...a, status: 'CONFIRMED' } : a))
}

export async function verifiedAcquisitionForPeriod(dates?: EnquiryDates, source?: string, includeRecords = false) {
  const cutoff = new Date()
  const leads = await prisma.lead.findMany({
    where: { acquisitionCategory:'NEW_PATIENT', acquisitionReviewedAt:{ not:null, lte:cutoff }, ...(dates ? {createdAt:dates} : {}), ...(source ? {source} : {}) },
    select: { id:true, name:includeRecords, assignedTo:includeRecords, createdAt:true, source:true, campaignId:true, campaignName:true, firstHumanReplyAt:true, lastInboundReplyAt:true, convertedToPatientId:true,
      stageHistory:{where:{changedAt:{lte:cutoff}},select:{toStage:true,reason:true,changedBy:true,changedAt:true}} },
  })
  const { records, ...summary } = await loadAcquisitionEvidence(leads, cutoff)
  return { ...summary, ...(includeRecords ? { records } : {}) }
}

export async function growthOverview(dateFrom?: Date, dateTo?: Date) {
  const dates = growthDateRange(dateFrom, dateTo)
  const cutoff = new Date()
  const leadWhere = { acquisitionCategory: 'NEW_PATIENT', createdAt: dates }
  const [enquiries, leads, unreviewedNewPatient, tasks, campaigns, sequenceEnrollments, playbooks, treatmentFollowUps, treatmentConversion] = await Promise.all([
    enquiryOverview(dates),
    prisma.lead.findMany({
      where: { ...leadWhere, acquisitionReviewedAt: { not: null, lte: cutoff } },
      select: { id: true, createdAt: true, source: true, campaignId: true, campaignName: true, firstHumanReplyAt: true, lastInboundReplyAt: true, convertedToPatientId: true, stageHistory: { where: { changedAt: { lte: cutoff } }, select: { toStage: true, reason: true, changedBy: true, changedAt: true } } },
    }),
    prisma.lead.count({ where: { ...leadWhere, acquisitionReviewedAt: null } }),
    prisma.task.findMany({
      where: { status: 'OPEN', entityType: { in: ['LEAD', 'PATIENT'] } },
      select: { assignedToId: true, dueAt: true },
    }),
    prisma.campaign.groupBy({ by: ['status'], _count: { _all: true } }),
    prisma.sequenceEnrollment.count(),
    prisma.sequenceDefinition.groupBy({ by: ['status'], where: { isMarketing: true }, _count: { _all: true } }),
    prisma.treatmentPlan.findMany({
      where: { status: { in: ['Planned', 'In Progress'] }, patient: { isActive: true }, clinicalReviewRequired: false, OR: [{ patientDecision: null }, { patientDecision: { notIn: ['Declined', 'Deferred', 'On Hold'] } }], followUpAt: { not: null } },
      select: { followUpAt: true, coordinatorId: true, nextAction: true },
    }),
    loadTreatmentConversion({start:dates.gte ?? null,end:dates.lte ? new Date(dates.lte.getTime()+1) : null,mode:'presentation'}),
  ])

  const { records: _records, ...acquisition } = await loadAcquisitionEvidence(leads, cutoff)
  const now = new Date()
  const todayStart = startOfKampalaDay(now), tomorrow = endOfKampalaDay(now)
  const campaignCount = (status: string) => campaigns.find(campaign => campaign.status === status)?._count._all ?? 0

  return {
    generatedAt: now.toISOString(),
    period: { from: dates.gte?.toISOString(), to: dates.lte?.toISOString(), timezone: 'Africa/Kampala' },
    enquiries: {
      incomingConversations: enquiries.total,
      awaitingClassification: enquiries.pending,
      historicalAwaitingClassification: enquiries.historicalPending,
      verifiedNewPatientConversations: enquiries.newPatient,
      existingPatientCare: enquiries.existingPatient,
      administrative: enquiries.service,
      excluded: enquiries.excluded,
    },
    acquisition: {
      ...acquisition,
      independentlyReviewed: leads.length,
      awaitingVerification: unreviewedNewPatient,
      confidence: unreviewedNewPatient === 0 && enquiries.pending === 0 && enquiries.historicalPending === 0 ? 'VERIFIED' : 'INCOMPLETE',
      definitions: {
        newEnquiries: 'New-patient acquisition records in the selected cohort.',
        engaged: 'A two-way staff conversation or documented staff qualification.',
        booked: 'A staff-verified, uniquely linked new patient with a non-cancelled appointment created after the enquiry.',
        attended: 'A linked appointment with reliable arrival or clinical attendance evidence after the enquiry.',
      },
    },
    today: {
      openTasks: tasks.length,
      unassigned: tasks.filter(task => !task.assignedToId).length,
      overdue: tasks.filter(task => task.dueAt && task.dueAt < todayStart).length,
      dueToday: tasks.filter(task => task.dueAt && task.dueAt >= todayStart && task.dueAt < tomorrow).length,
      noDeadline: tasks.filter(task => !task.dueAt).length,
    },
    marketing: {
      draftCampaigns: campaignCount('DRAFT'),
      activeCampaigns: campaignCount('ACTIVE'),
      pausedCampaigns: campaignCount('PAUSED'),
      sequenceEnrollments,
      draftPlaybooks: playbooks.find(item => item.status === 'DRAFT')?._count._all ?? 0,
      activePlaybooks: playbooks.find(item => item.status === 'ACTIVE')?._count._all ?? 0,
      spendAvailable: false,
      note: 'Campaign cost and return are unavailable until verified expenditure and payment attribution are recorded.',
    },
    treatmentAcceptance: {
      presented: treatmentConversion.summary.presentedCount, accepted: treatmentConversion.summary.acceptedCount,
      withoutPresentation: treatmentConversion.summary.undocumentedPresentations,
      rate: treatmentConversion.summary.caseAcceptanceRate,
    },
    retention: {
      scheduledTreatmentFollowUps: treatmentFollowUps.length,
      overdueTreatmentFollowUps: treatmentFollowUps.filter(plan => plan.followUpAt! < now).length,
      withoutCoordinator: treatmentFollowUps.filter(plan => !plan.coordinatorId).length,
      withoutNextAction: treatmentFollowUps.filter(plan => !plan.nextAction).length,
    },
    limitations: [
      'A booking is not counted as attendance. The selected dates define enquiry creation; outcomes are observed as of today, not reconstructed historical states.',
      'Completed Treatment Value is not presented as Payments Received.',
      'Telephone answer rate is unavailable until answered-call provider coverage is verified.',
      'Unknown acquisition sources and unclassified conversations are retained instead of guessed.',
    ],
  }
}
