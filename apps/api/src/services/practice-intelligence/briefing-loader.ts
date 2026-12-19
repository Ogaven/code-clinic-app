import type { PrismaClient } from '@prisma/client'
import { computePracticeOverview, kampalaDayOf } from './analytics'
import { gapsFromDays } from './actions'
import { computeBriefing, countsAsScheduled, type BriefingAppointment, type BriefingDay, type PlanShare } from './briefing'
import {
  BUSINESS_GOALS_KEY, LEGACY_SATURDAY_KEY, LEGACY_WEEKDAY_KEY, goalsForRange, parseLegacy, parseStore, targetsForDay,
  type GoalStore, type LegacyGoals,
} from './goals'
import { isAttended, isNoShow, occupiesTime } from './lifecycle'
import { kampalaEndExclusive, kampalaStart, loadOverviewInput } from './loader'
import { periodRange, type PeriodKey, type PeriodRange } from './periods'
import { resolveDoctorDay } from './schedule'

type Db = PrismaClient
const DAY = 86_400_000
const LIVE_EXCLUDED = ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'] as const

export async function loadGoalStore(db: Pick<PrismaClient, 'appSetting'>): Promise<{ store: GoalStore; legacy: LegacyGoals }> {
  const rows = await db.appSetting.findMany({ where: { key: { in: [BUSINESS_GOALS_KEY, LEGACY_WEEKDAY_KEY, LEGACY_SATURDAY_KEY] } } })
  return { store: parseStore(rows.find(r => r.key === BUSINESS_GOALS_KEY)?.value), legacy: parseLegacy(rows) }
}

export const planValue = (p: { quantity: number; costPerUnit: number; discount: number }) => Math.max(0, p.quantity * p.costPerUnit - p.discount)

/**
 * Treatment plans with value and no upcoming appointment. "Accepted" means
 * the plan is In Progress (same definition as Case Acceptance); "Planned"
 * plans are presented but not yet accepted. Declined and completed plans are
 * excluded, and so is any plan with an agreed future follow-up date, which
 * respects the date the patient and clinic agreed.
 */
export async function loadUnscheduledTreatment(db: Db, now: Date, doctorId: string | null) {
  const plans = await db.treatmentPlan.findMany({
    where: { status: { in: ['Planned', 'In Progress'] }, ...(doctorId ? { doctorId } : {}) },
    select: {
      id: true, patientId: true, doctorId: true, serviceId: true, status: true, quantity: true, costPerUnit: true, discount: true,
      createdAt: true, toothNumber: true, followUpAt: true, followUpReason: true,
      patient: { select: { firstName: true, lastName: true, isActive: true } },
      appointments: { where: { startAt: { gte: now } }, select: { status: true } },
      clinicalProductionEntries: { where: { approvalStatus: 'APPROVED' }, select: { amountUGX: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 1000,
  })
  const serviceIds = [...new Set(plans.map(p => p.serviceId).filter((x): x is string => Boolean(x)))]
  const services = serviceIds.length ? await db.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, name: true } }) : []
  const names = new Map(services.map(s => [s.id, s.name]))
  const rows = plans
    .filter(p => p.patient.isActive !== false)
    .filter(p => !p.appointments.some(a => occupiesTime(a.status)))
    .map(p => {
      const delivered = p.clinicalProductionEntries.reduce((s, e) => s + e.amountUGX, 0)
      return {
        id: p.id, patientId: p.patientId, doctorId: p.doctorId, status: p.status, createdAt: p.createdAt,
        patientName: `${p.patient.firstName} ${p.patient.lastName}`.trim(),
        // Only what has not already been delivered and approved.
        value: Math.max(0, planValue(p) - Math.max(0, delivered)),
        accepted: p.status === 'In Progress',
        followUpAt: p.followUpAt,
        onHold: Boolean(p.followUpAt && p.followUpAt.getTime() > now.getTime()),
        label: `${(p.serviceId && names.get(p.serviceId)) || 'treatment'}${p.toothNumber ? ` (tooth ${p.toothNumber})` : ''}`,
      }
    })
    .filter(p => p.value > 0)
  const actionable = rows.filter(p => !p.onHold)
  return {
    rows: actionable,
    onHold: rows.filter(p => p.onHold),
    summary: {
      acceptedCount: actionable.filter(p => p.accepted).length,
      acceptedPatientCount: new Set(actionable.filter(p => p.accepted).map(p => p.patientId)).size,
      acceptedUGX: actionable.filter(p => p.accepted).reduce((s, p) => s + p.value, 0),
      plannedCount: actionable.filter(p => !p.accepted).length,
      plannedPatientCount: new Set(actionable.filter(p => !p.accepted).map(p => p.patientId)).size,
      plannedUGX: actionable.filter(p => !p.accepted).reduce((s, p) => s + p.value, 0),
      onHoldCount: rows.filter(p => p.onHold).length,
      totalPatientCount: new Set(actionable.map(p => p.patientId)).size,
    },
  }
}

/** Payments received are reported only when the clinic actually records payments in Code Clinic. */
export async function loadCollections(db: Db, start: Date, end: Date) {
  const [paymentsAllTime, collected, invoiced, outstanding] = await Promise.all([
    db.payment.count(),
    db.payment.aggregate({ where: { paidAt: { gte: start, lt: end } }, _sum: { amountUGX: true }, _count: { _all: true } }),
    db.invoice.aggregate({ where: { createdAt: { gte: start, lt: end }, status: { not: 'CANCELLED' } }, _sum: { totalUGX: true }, _count: { _all: true } }),
    db.invoice.findMany({ where: { status: { in: ['SENT', 'UNPAID', 'PARTIAL', 'OVERDUE'] } }, select: { totalUGX: true, paidUGX: true }, take: 20_000 }),
  ])
  return {
    recorded: paymentsAllTime > 0,
    paymentRecordsAllTime: paymentsAllTime,
    collectedUGX: collected._sum.amountUGX ?? 0,
    payments: collected._count._all,
    invoicedUGX: invoiced._sum.totalUGX ?? 0,
    invoices: invoiced._count._all,
    outstandingUGX: outstanding.reduce((s, i) => s + Math.max(0, i.totalUGX - i.paidUGX), 0),
    outstandingInvoices: outstanding.length,
  }
}

/**
 * `rangeOverride` lets scheduled summaries (last week, last month) reuse the
 * exact same calculations as the dashboard for a completed period.
 */
export async function loadBriefing(db: Db, period: PeriodKey, now: Date, doctorId: string | null = null, rangeOverride?: PeriodRange) {
  const range = rangeOverride ?? periodRange(period, now)
  const start = kampalaStart(range.startDate)
  const end = kampalaEndExclusive(range.endDate)
  const [input, goalData, specialNotes, services, pending, unscheduled, newPatients, feedback, collections, recallDue, awaiting] = await Promise.all([
    loadOverviewInput(db, { startDate: range.startDate, endDate: range.endDate, doctorId, now }),
    loadGoalStore(db),
    db.specialDay.findMany({ where: { date: { gte: new Date(range.startDate + 'T00:00:00.000Z'), lt: new Date(Date.parse(range.endDate + 'T00:00:00.000Z') + DAY) } }, select: { date: true, type: true, note: true } }),
    db.service.findMany({ select: { id: true, priceUGX: true } }),
    db.clinicalProductionEntry.aggregate({
      where: { approvalStatus: 'PENDING', deliveredAt: { gte: start, lt: end }, ...(doctorId ? { OR: [{ appointment: { doctorId } }, { appointmentId: null, treatmentPlan: { doctorId } }] } : {}) },
      _sum: { amountUGX: true }, _count: { _all: true },
    }),
    loadUnscheduledTreatment(db, now, doctorId),
    db.patient.count({ where: { createdAt: { gte: start, lt: end } } }),
    db.patientFeedback.findMany({
      where: { submittedAt: { gte: start, lt: end }, ...(doctorId ? { appointment: { doctorId } } : {}) },
      select: { rating: true }, take: 5000,
    }),
    loadCollections(db, start, end),
    db.patient.count({
      where: {
        isActive: true, recallStatus: { in: ['DUE', 'OVERDUE_30', 'OVERDUE_90'] },
        appointments: { none: { startAt: { gte: now }, status: { notIn: [...LIVE_EXCLUDED] } } },
      },
    }),
    db.task.count({ where: { entityType: 'PRACTICE_INTELLIGENCE', approvalStatus: 'PENDING_REVIEW' } }),
  ])
  const overview = computePracticeOverview(input)
  const price = new Map(services.map(s => [s.id, s.priceUGX]))
  const appts = input.appointments.filter(a => !doctorId || a.doctorId === doctorId)

  // ── Plan shares (remaining value spread over remaining linked visits) ────
  const planIds = [...new Set(appts.map(a => a.treatmentPlanId).filter((x): x is string => Boolean(x)))]
  const planShares = new Map<string, PlanShare>()
  if (planIds.length) {
    const [plans, linked] = await Promise.all([
      db.treatmentPlan.findMany({
        where: { id: { in: planIds } },
        select: { id: true, status: true, quantity: true, costPerUnit: true, discount: true, clinicalProductionEntries: { where: { approvalStatus: 'APPROVED', deliveredAt: { lt: start } }, select: { amountUGX: true } } },
      }),
      db.appointment.findMany({ where: { treatmentPlanId: { in: planIds }, startAt: { gte: start } }, select: { treatmentPlanId: true, status: true }, take: 20_000 }),
    ])
    for (const p of plans) {
      const delivered = p.clinicalProductionEntries.reduce((s, e) => s + e.amountUGX, 0)
      const visits = linked.filter(l => l.treatmentPlanId === p.id && countsAsScheduled(l.status)).length
      planShares.set(p.id, { remainingUGX: p.status === 'Cancelled' ? 0 : Math.max(0, planValue(p) - Math.max(0, delivered)), remainingVisits: Math.max(1, visits) })
    }
  }

  // ── Capacity by day ──────────────────────────────────────────────────────
  const doctors = doctorId ? input.doctors.filter(d => d.id === doctorId) : input.doctors
  const names = new Map(input.doctors.map(d => [d.id, d.name]))
  const days: BriefingDay[] = overview.capacity.byDay.map(row => {
    const special = input.specialDays.find(s => s.day === row.day) ?? null
    const actual = doctors.map(d => resolveDoctorDay(d, row.day, input.blocks.filter(b => b.doctorId === d.id), special))
    const normal = doctors.map(d => resolveDoctorDay(d, row.day, [], null))
    const gaps = gapsFromDays(actual, appts, names, now.getTime(), 15)
    return {
      day: row.day,
      availableMinutes: row.availableMinutes,
      normalMinutes: normal.reduce((s, d) => s + d.availableMinutes, 0),
      freeMinutesRemaining: gaps.reduce((s, g) => s + g.minutes, 0),
      unusedMinutes: Math.max(0, row.availableMinutes - row.occupiedMinutes),
      remainingShiftMinutes: Math.round(actual.reduce((s, d) => s + (d.open && d.shift ? Math.max(0, d.shift.end - Math.max(now.getTime(), d.shift.start)) : 0), 0) / 60_000),
    }
  })

  // ── Missed appointments not rebooked ─────────────────────────────────────
  const missed = appts.filter(a => isNoShow(a.status) && a.startAt.getTime() <= now.getTime())
  let noShowsNotRebooked = 0
  if (missed.length) {
    const later = await db.appointment.findMany({
      where: { patientId: { in: [...new Set(missed.map(m => m.patientId))] }, startAt: { gt: missed.reduce((m, a) => (a.startAt < m ? a.startAt : m), missed[0].startAt) }, status: { notIn: [...LIVE_EXCLUDED] } },
      select: { patientId: true, startAt: true },
    })
    noShowsNotRebooked = missed.filter(m => !later.some(l => l.patientId === m.patientId && l.startAt > m.startAt)).length
  }

  const closures = specialNotes.map(s => ({ day: s.date.toISOString().slice(0, 10), type: s.type, note: s.note }))
  const goals = goalsForRange(range.startDate, range.endDate, goalData.store, goalData.legacy, closures)
  const briefingAppts: BriefingAppointment[] = appts.map(a => ({
    id: a.id, patientId: a.patientId, doctorId: a.doctorId, status: a.status, startAt: a.startAt, endAt: a.endAt,
    arrivedAt: a.arrivedAt, staffConfirmedAt: a.staffConfirmedAt, treatmentPlanId: a.treatmentPlanId,
    servicePriceUGX: price.get(a.serviceId) ?? 0,
  }))
  const completedToday = overview.completedWithoutProduction.length

  const briefing = computeBriefing({
    range, now,
    appointments: briefingAppts,
    planShares,
    days,
    dayGoals: goals.days,
    targets: targetsForDay(goalData.store, range.today < range.startDate ? range.startDate : range.today > range.endDate ? range.endDate : range.today),
    production: {
      approvedUGX: overview.production.netApprovedUGX,
      pendingCount: pending._count._all,
      pendingUGX: pending._sum.amountUGX ?? 0,
      completedVisitsWithoutEntry: completedToday,
    },
    treatment: { presented: overview.treatment.presented, accepted: overview.treatment.accepted, acceptanceRatePercent: overview.treatment.acceptanceRatePercent },
    attendance: {
      attended: appts.filter(a => isAttended(a.status, a.arrivedAt) && a.startAt.getTime() <= now.getTime()).length,
      noShows: missed.length,
      ratePercent: overview.appointments.attendanceRatePercent,
      unresolved: overview.appointments.unresolvedOutcomes,
    },
    utilisationPercent: overview.capacity.utilizationPercent,
    unscheduled: unscheduled.summary,
    noShowsNotRebooked,
    newPatients,
    satisfaction: {
      averageRating: feedback.length ? Math.round((feedback.reduce((s, f) => s + f.rating, 0) / feedback.length) * 10) / 10 : null,
      responses: feedback.length,
      lowRatings: feedback.filter(f => f.rating <= 3).length,
    },
    collections: { recorded: collections.recorded, collectedUGX: collections.collectedUGX, invoicedUGX: collections.invoicedUGX, outstandingUGX: collections.outstandingUGX },
    recallDue,
    actionsAwaitingApproval: awaiting,
  })
  return {
    ...briefing,
    doctorId,
    topFindings: overview.findings.slice(0, 3).map(f => ({ key: f.key, title: f.title, metric: f.metric, severity: f.severity, category: f.category, records: f.evidenceCount })),
    kampalaNow: kampalaDayOf(now),
  }
}

