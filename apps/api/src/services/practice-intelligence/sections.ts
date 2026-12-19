import type { PrismaClient } from '@prisma/client'
import { computePracticeOverview, kampalaDayOf } from './analytics'
import { attributeOutcomes, summariseImpact, ATTRIBUTION_WINDOW_DAYS, type ImpactTask } from './impact'
import { kampalaEndExclusive, kampalaStart, loadOverviewInput } from './loader'
import { loadCollections, loadUnscheduledTreatment } from './briefing-loader'
import { shiftDay } from './periods'

type Db = PrismaClient
const DAY = 86_400_000

export function monthBounds(month: string) {
  const y = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  const startDate = `${month}-01`
  const endDate = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
  return { startDate, endDate, start: kampalaStart(startDate), end: kampalaEndExclusive(endDate) }
}

export function previousMonth(month: string) {
  const y = Number(month.slice(0, 4))
  const m = Number(month.slice(5, 7))
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7)
}

async function completionOutcomes(db: Db, taskIds: string[]) {
  if (!taskIds.length) return new Map<string, string | null>()
  const logs = await db.auditLog.findMany({
    where: { resource: 'PRACTICE_INTELLIGENCE_TASK', resourceId: { in: taskIds }, actionType: 'STATUS_CHANGE', fieldChanges: { contains: '"status":"DONE"' } },
    select: { resourceId: true, metadata: true }, take: 5000,
  })
  const out = new Map<string, string | null>()
  for (const l of logs) {
    if (!l.resourceId || out.has(l.resourceId)) continue
    try { out.set(l.resourceId, (JSON.parse(l.metadata ?? '{}') as { outcome?: string }).outcome ?? null) } catch { out.set(l.resourceId, null) }
  }
  return out
}

export async function loadImpact(db: Db, month: string, now: Date) {
  const bounds = monthBounds(month)
  const prev = monthBounds(previousMonth(month))
  // Recommendations approved up to the attribution window before this month can still produce outcomes in it.
  const since = new Date(bounds.start.getTime() - ATTRIBUTION_WINDOW_DAYS * DAY)
  const tasks = await db.task.findMany({
    where: { entityType: 'PRACTICE_INTELLIGENCE', approvalStatus: { not: null }, OR: [{ createdAt: { gte: since } }, { reviewedAt: { gte: since } }] },
    select: { id: true, entityId: true, title: true, status: true, approvalStatus: true, createdAt: true, reviewedAt: true, completedAt: true, assignedToId: true },
    take: 5000,
  })
  const outcomes = await completionOutcomes(db, tasks.filter(t => t.status === 'DONE').map(t => t.id))
  const impactTasks: ImpactTask[] = tasks.map(t => ({ ...t, outcome: outcomes.get(t.id) ?? null }))
  const approved = impactTasks.filter(t => t.approvalStatus === 'APPROVED' && t.reviewedAt)
  const planIds = approved.filter(t => t.entityId.startsWith('treatment:')).map(t => t.entityId.slice('treatment:'.length))
  const patientIds = approved.filter(t => t.entityId.startsWith('recall:') || t.entityId.startsWith('rebook:')).map(t => t.entityId.split(':').slice(1).join(':'))
  const apptIds = approved.filter(t => t.entityId.startsWith('reminder:') || t.entityId.startsWith('reschedule:')).map(t => t.entityId.split(':').slice(1).join(':'))
  const slotDoctorIds = [...new Set(approved.filter(t => t.entityId.startsWith('slot:')).map(t => t.entityId.split(':')[1]))]
  const orFilters = [
    ...(planIds.length ? [{ treatmentPlanId: { in: planIds } }] : []),
    ...(patientIds.length ? [{ patientId: { in: patientIds }, createdAt: { gte: since } }] : []),
    ...(apptIds.length ? [{ id: { in: apptIds } }] : []),
    ...(slotDoctorIds.length ? [{ doctorId: { in: slotDoctorIds }, createdAt: { gte: since } }] : []),
  ]
  const appointments = orFilters.length ? await db.appointment.findMany({
    where: { OR: orFilters },
    select: { id: true, patientId: true, doctorId: true, treatmentPlanId: true, status: true, startAt: true, endAt: true, createdAt: true, arrivedAt: true, staffConfirmedAt: true },
    take: 20_000,
  }) : []
  const ids = appointments.map(a => a.id)
  const [production, payments, collections, thisMonth, lastMonth, unscheduled] = await Promise.all([
    ids.length || planIds.length ? db.clinicalProductionEntry.findMany({
      where: { approvalStatus: 'APPROVED', deliveredAt: { gte: since }, OR: [...(ids.length ? [{ appointmentId: { in: ids } }] : []), ...(planIds.length ? [{ treatmentPlanId: { in: planIds } }] : [])] },
      select: { id: true, amountUGX: true, deliveredAt: true, appointmentId: true, treatmentPlanId: true },
    }) : Promise.resolve([]),
    ids.length ? db.payment.findMany({
      where: { paidAt: { gte: since }, invoice: { appointmentId: { in: ids } } },
      select: { id: true, amountUGX: true, paidAt: true, invoice: { select: { appointmentId: true } } },
    }) : Promise.resolve([]),
    loadCollections(db, bounds.start, bounds.end),
    db.clinicalProductionEntry.aggregate({ where: { approvalStatus: 'APPROVED', deliveredAt: { gte: bounds.start, lt: bounds.end } }, _sum: { amountUGX: true } }),
    db.clinicalProductionEntry.aggregate({ where: { approvalStatus: 'APPROVED', deliveredAt: { gte: prev.start, lt: prev.end } }, _sum: { amountUGX: true } }),
    loadUnscheduledTreatment(db, now, null),
  ])
  const attributed = attributeOutcomes({
    tasks: impactTasks, appointments,
    production,
    payments: payments.map(p => ({ id: p.id, amountUGX: p.amountUGX, paidAt: p.paidAt, appointmentId: p.invoice.appointmentId })),
    now,
  })
  const openPlanTasks = new Set(impactTasks.filter(t => t.status === 'OPEN' && t.entityId.startsWith('treatment:')).map(t => t.entityId.slice('treatment:'.length)))
  const potential = unscheduled.rows.filter(r => openPlanTasks.has(r.id)).reduce((s, r) => s + r.value, 0)
  const summary = summariseImpact({
    tasks: impactTasks, outcomes: attributed, appointments, monthStart: bounds.start, monthEnd: bounds.end,
    potentialOpenUGX: potential, collectionsRecorded: collections.recorded,
    clinicProduction: { thisMonthUGX: thisMonth._sum.amountUGX ?? 0, lastMonthUGX: lastMonth._sum.amountUGX ?? 0 },
  })
  const taskTitle = new Map(impactTasks.map(t => [t.id, t.title]))
  // Six-month trend of directly attributed outcomes.
  const trend: Array<{ month: string; outcomes: number; deliveredUGX: number; hoursFilled: number }> = []
  let cursor = month
  for (let i = 0; i < 6; i++) {
    const b = monthBounds(cursor)
    const o = attributed.filter(x => Date.parse(x.at) >= b.start.getTime() && Date.parse(x.at) < b.end.getTime())
    trend.unshift({
      month: cursor,
      outcomes: o.filter(x => x.type !== 'TREATMENT_DELIVERED' && x.type !== 'COLLECTED').length,
      deliveredUGX: o.filter(x => x.type === 'TREATMENT_DELIVERED').reduce((s, x) => s + (x.valueUGX ?? 0), 0),
      hoursFilled: Math.round(o.filter(x => x.type === 'SLOT_FILLED').reduce((s, x) => s + (x.minutes ?? 0), 0) / 6) / 10,
    })
    cursor = previousMonth(cursor)
  }
  return {
    month, startDate: bounds.startDate, endDate: bounds.endDate, generatedAt: now.toISOString(),
    attributionWindowDays: ATTRIBUTION_WINDOW_DAYS,
    ...summary,
    outcomes: summary.outcomes.slice(0, 200).map(o => ({ ...o, recommendation: taskTitle.get(o.taskId) ?? 'Recommendation' })),
    trend,
    rules: [
      'Only approved recommendations count, and only outcomes recorded after approval and within 60 days.',
      'Each appointment, production entry or payment is credited to one recommendation at most.',
      'Treatment value counts only once production is delivered and approved. Open recommendations are shown as potential value.',
      'Clinic-wide trends are shown for context and are not credited to Practice Intelligence.',
    ],
  }
}

export async function loadFinancial(db: Db, startDate: string, endDate: string, now: Date) {
  const start = kampalaStart(startDate)
  const end = kampalaEndExclusive(endDate)
  const [approved, pending, collections, byMethod, invoiceStatus, productionHistory, invoiceHistory, paymentHistory] = await Promise.all([
    db.clinicalProductionEntry.aggregate({ where: { approvalStatus: 'APPROVED', deliveredAt: { gte: start, lt: end } }, _sum: { amountUGX: true }, _count: { _all: true } }),
    db.clinicalProductionEntry.aggregate({ where: { approvalStatus: 'PENDING', deliveredAt: { gte: start, lt: end } }, _sum: { amountUGX: true }, _count: { _all: true } }),
    loadCollections(db, start, end),
    db.payment.groupBy({ by: ['method'], where: { paidAt: { gte: start, lt: end } }, _sum: { amountUGX: true }, _count: { _all: true } }),
    db.invoice.groupBy({ by: ['status'], where: { createdAt: { gte: start, lt: end } }, _sum: { totalUGX: true }, _count: { _all: true } }),
    db.clinicalProductionEntry.findMany({ where: { approvalStatus: 'APPROVED', deliveredAt: { gte: kampalaStart(shiftDay(endDate, -183)), lt: end } }, select: { amountUGX: true, deliveredAt: true } }),
    db.invoice.findMany({ where: { status: { not: 'CANCELLED' }, createdAt: { gte: kampalaStart(shiftDay(endDate, -183)), lt: end } }, select: { totalUGX: true, createdAt: true }, take: 50_000 }),
    db.payment.findMany({ where: { paidAt: { gte: kampalaStart(shiftDay(endDate, -183)), lt: end } }, select: { amountUGX: true, paidAt: true }, take: 50_000 }),
  ])
  const months = new Map<string, { month: string; approvedUGX: number; invoicedUGX: number; collectedUGX: number }>()
  const bucket = (d: Date) => {
    const key = kampalaDayOf(d).slice(0, 7)
    if (!months.has(key)) months.set(key, { month: key, approvedUGX: 0, invoicedUGX: 0, collectedUGX: 0 })
    return months.get(key)!
  }
  productionHistory.forEach(p => { bucket(p.deliveredAt).approvedUGX += p.amountUGX })
  invoiceHistory.forEach(i => { bucket(i.createdAt).invoicedUGX += i.totalUGX })
  paymentHistory.forEach(p => { bucket(p.paidAt).collectedUGX += p.amountUGX })
  return {
    startDate, endDate, generatedAt: now.toISOString(),
    approvedProductionUGX: approved._sum.amountUGX ?? 0,
    approvedEntries: approved._count._all,
    pendingProductionUGX: pending._sum.amountUGX ?? 0,
    pendingEntries: pending._count._all,
    invoicedUGX: collections.invoicedUGX,
    invoices: collections.invoices,
    collectionsRecorded: collections.recorded,
    collectedUGX: collections.recorded ? collections.collectedUGX : null,
    payments: collections.payments,
    outstandingUGX: collections.outstandingUGX,
    outstandingInvoices: collections.outstandingInvoices,
    paymentMethods: byMethod.map(m => ({ method: m.method, amountUGX: m._sum.amountUGX ?? 0, count: m._count._all })),
    invoiceStatus: invoiceStatus.map(s => ({ status: s.status, count: s._count._all, totalUGX: s._sum.totalUGX ?? 0 })),
    trend: [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map(m => ({ ...m, collectedUGX: collections.recorded ? m.collectedUGX : null })),
    definitions: [
      { term: 'Scheduled treatment value', meaning: 'Treatment booked in the diary. Not yet delivered. Shown in the briefing.' },
      { term: 'Completed Treatment Value', meaning: 'The value of treatment the clinic has recorded as completed. Corrections remain auditable.' },
      { term: 'Invoiced', meaning: 'Invoices raised in the period. Invoice date can differ from the treatment date.' },
      { term: 'Collected', meaning: 'Payments actually recorded against invoices. Shown only when payments are recorded in Code Clinic.' },
      { term: 'Outstanding', meaning: 'Unpaid balance on sent, unpaid, partly paid and overdue invoices (all dates).' },
    ],
    collectionsExplanation: collections.recorded ? null
      : 'No payment records exist in Code Clinic yet. Checkout asks for a payment method, but the invoice is saved as a draft and no payment is recorded. Payments would only arrive through QuickBooks, which is not connected. Payments Received is therefore shown as unavailable instead of zero. A billing decision is needed to start recording payments.',
  }
}

export async function loadExperience(db: Db, startDate: string, endDate: string, now: Date) {
  const start = kampalaStart(startDate)
  const end = kampalaEndExclusive(endDate)
  const trendStart = kampalaStart(shiftDay(endDate, -83))
  const [feedback, trendRows, reviewLogs, reviewConfig] = await Promise.all([
    db.patientFeedback.findMany({
      where: { submittedAt: { gte: start, lt: end } },
      select: { id: true, rating: true, comment: true, channel: true, submittedAt: true, patientId: true, patient: { select: { firstName: true, lastName: true } }, appointment: { select: { id: true, startAt: true, doctor: { select: { user: { select: { firstName: true, lastName: true } } } } } } },
      orderBy: { submittedAt: 'desc' }, take: 2000,
    }),
    db.patientFeedback.findMany({ where: { submittedAt: { gte: trendStart, lt: end } }, select: { rating: true, submittedAt: true }, take: 20_000 }),
    db.reviewRequestLog.groupBy({ by: ['status'], where: { scheduledFor: { gte: start, lt: end } }, _count: { _all: true } }),
    db.reviewRequestConfig.findFirst({ select: { isActive: true } }),
  ])
  const weeks: Array<{ weekStart: string; responses: number; averageRating: number | null }> = []
  for (let w = 11; w >= 0; w--) {
    const from = Date.parse(shiftDay(endDate, -7 * w - 6) + 'T00:00:00+03:00')
    const to = from + 7 * DAY
    const rows = trendRows.filter(r => r.submittedAt.getTime() >= from && r.submittedAt.getTime() < to)
    weeks.push({ weekStart: new Date(from + 3 * 3_600_000).toISOString().slice(0, 10), responses: rows.length, averageRating: rows.length ? Math.round((rows.reduce((s, r) => s + r.rating, 0) / rows.length) * 10) / 10 : null })
  }
  const low = feedback.filter(f => f.rating <= 3)
  return {
    startDate, endDate, generatedAt: now.toISOString(),
    responses: feedback.length,
    averageRating: feedback.length ? Math.round((feedback.reduce((s, f) => s + f.rating, 0) / feedback.length) * 10) / 10 : null,
    distribution: [1, 2, 3, 4, 5].map(r => ({ rating: r, count: feedback.filter(f => f.rating === r).length })),
    withComments: feedback.filter(f => f.comment?.trim()).length,
    lowRatings: low.slice(0, 50).map(f => ({
      id: f.id, rating: f.rating, comment: f.comment, channel: f.channel, submittedAt: f.submittedAt.toISOString(),
      patientName: `${f.patient.firstName} ${f.patient.lastName}`.trim(),
      dentist: f.appointment ? `Dr ${f.appointment.doctor.user.firstName} ${f.appointment.doctor.user.lastName}` : null,
      href: `/patients/${f.patientId}`,
    })),
    lowRatingCount: low.length,
    recentComments: feedback.filter(f => f.rating >= 4 && f.comment?.trim()).slice(0, 8).map(f => ({ rating: f.rating, comment: f.comment, submittedAt: f.submittedAt.toISOString() })),
    trend: weeks,
    reviewRequests: { active: reviewConfig?.isActive ?? false, byStatus: Object.fromEntries(reviewLogs.map(r => [r.status, r._count._all])) },
    guardrail: 'Growth recommendations never override clinical judgement. Low ratings are surfaced for service recovery, not for marketing.',
  }
}

export async function loadGrowth(db: Db, startDate: string, endDate: string, now: Date) {
  const start = kampalaStart(startDate)
  const end = kampalaEndExclusive(endDate)
  const [newPatients, bySource, recall, recallNoBooking, leads, seen, firstVisits] = await Promise.all([
    db.patient.count({ where: { createdAt: { gte: start, lt: end } } }),
    db.patient.groupBy({ by: ['crmReferralSource'], where: { createdAt: { gte: start, lt: end } }, _count: { _all: true } }),
    db.patient.groupBy({ by: ['recallStatus', 'recallInterval'], where: { isActive: true }, _count: { _all: true } }),
    db.patient.count({ where: { isActive: true, recallInterval: { not: null }, recallStatus: { in: ['DUE', 'OVERDUE_30', 'OVERDUE_90', 'OVERDUE_180_PLUS'] }, appointments: { none: { startAt: { gte: now }, status: { notIn: ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'] } } } } }),
    db.lead.groupBy({ by: ['status'], where: { acquisitionCategory: 'NEW_PATIENT', createdAt: { gte: start, lt: end } }, _count: { _all: true } }),
    db.appointment.findMany({
      where: { startAt: { gte: start, lt: end }, status: { in: ['ARRIVED', 'CHECKED_IN', 'WAITING', 'IN_OPERATORY', 'IN_CHAIR', 'WITH_PROVIDER', 'IN_PROGRESS', 'SESSION_COMPLETE', 'READY_CHECKOUT', 'CHECKOUT', 'COMPLETED', 'DEPARTED'] } },
      select: { patientId: true }, distinct: ['patientId'], take: 20_000,
    }),
    db.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*)::bigint AS count FROM (
        SELECT "patientId", MIN("startAt") AS first FROM appointments
        WHERE status::text IN ('ARRIVED','CHECKED_IN','WAITING','IN_OPERATORY','IN_CHAIR','WITH_PROVIDER','IN_PROGRESS','SESSION_COMPLETE','READY_CHECKOUT','CHECKOUT','COMPLETED','DEPARTED')
        GROUP BY "patientId"
      ) f WHERE f.first >= ${start} AND f.first < ${end}`,
  ])
  const firstVisitCount = Number(firstVisits[0]?.count ?? 0)
  return {
    startDate, endDate, generatedAt: now.toISOString(),
    newPatients,
    newBySource: bySource.map(s => ({ source: s.crmReferralSource ?? 'NOT_RECORDED', count: s._count._all })).sort((a, b) => b.count - a.count),
    patientsSeen: seen.length,
    firstVisits: firstVisitCount,
    returningPatientsSeen: Math.max(0, seen.length - firstVisitCount),
    recall: recall.reduce<Record<string, number>>((out, r) => {
      // The historical default is NOT_DUE even when no check-up interval was
      // ever recorded. Keep those patients separate so missing information is
      // never presented as a confirmed "not due" result.
      const key = r.recallInterval === null ? 'CHECKUP_INFORMATION_MISSING' : r.recallStatus
      out[key] = (out[key] ?? 0) + r._count._all
      return out
    }, {}),
    recallDueWithoutBooking: recallNoBooking,
    leads: { total: leads.reduce((s, l) => s + l._count._all, 0), byStatus: Object.fromEntries(leads.map(l => [l.status, l._count._all])) },
  }
}

export async function loadDentistPerformance(db: Db, startDate: string, endDate: string, now: Date) {
  const input = await loadOverviewInput(db, { startDate, endDate, doctorId: null, now })
  const overview = computePracticeOverview(input)
  const doctors = await db.doctor.findMany({ where: { id: { in: overview.doctors.map(d => d.doctorId) } }, select: { id: true, userId: true } })
  const userByDoctor = new Map(doctors.map(d => [d.id, d.userId]))
  const tasks = await db.task.groupBy({
    by: ['assignedToId', 'status'],
    where: { entityType: 'PRACTICE_INTELLIGENCE', approvalStatus: 'APPROVED', assignedToId: { in: doctors.map(d => d.userId) } },
    _count: { _all: true },
  })
  const taskCount = (userId: string | undefined, status: string) => tasks.filter(t => t.assignedToId === userId && t.status === status).reduce((s, t) => s + t._count._all, 0)
  return {
    startDate, endDate, generatedAt: now.toISOString(),
    clinic: {
      availableMinutes: overview.capacity.availableMinutes,
      occupiedMinutes: overview.capacity.occupiedMinutes,
      utilizationPercent: overview.capacity.utilizationPercent,
      productionUGX: overview.production.netApprovedUGX,
    },
    dentists: overview.doctors.map(d => ({
      ...d,
      openActions: taskCount(userByDoctor.get(d.doctorId), 'OPEN'),
      completedActions: taskCount(userByDoctor.get(d.doctorId), 'DONE'),
    })),
    fairness: [
      'Figures are adjusted for each dentist’s own available hours. Approved leave and blocked time reduce availability, not performance.',
      'Completed treatment value per available hour reflects case mix and procedure complexity. It is not a measure of clinical quality.',
      'Measured treatment time uses seating and completion times only where both were recorded.',
    ],
  }
}
