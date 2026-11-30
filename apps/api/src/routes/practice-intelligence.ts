import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { adminOnly } from '../middleware/rbac'
import { prisma } from '../lib/prisma'
import { isValidKampalaCalendarDate } from '../utils/practice-kampala-date'
import { computePracticeOverview, kampalaDayOf } from '../services/practice-intelligence/analytics'
import { computeForecasts } from '../services/practice-intelligence/forecast'
import { buildActions, gapsFromDays } from '../services/practice-intelligence/actions'
import { kampalaDays, profileDays, profileHours, resolveDoctorDay } from '../services/practice-intelligence/schedule'
import { isAttended, isUnresolvedPast, occupiesTime } from '../services/practice-intelligence/lifecycle'
import {
  kampalaEndExclusive, kampalaStart, loadAppointments, loadDoctors, loadOverviewInput, loadStatusEvents,
} from '../services/practice-intelligence/loader'
import { completeHostedText } from '../ai-suite/agent/hosted-text'
import { loadBriefing, loadGoalStore, loadUnscheduledTreatment } from '../services/practice-intelligence/briefing-loader'
import {
  BUSINESS_GOALS_KEY, GoalError, decideOverride, decideVersion, goalsForRange, impliedTotals, legacyDaily, parseStore,
  proposeOverride, proposeVersion, versionForDay, type GoalStore,
} from '../services/practice-intelligence/goals'
import { isPeriod, type PeriodKey } from '../services/practice-intelligence/periods'
import { loadDentistPerformance, loadExperience, loadFinancial, loadGrowth, loadImpact } from '../services/practice-intelligence/sections'
import { SUGGESTED_QUESTIONS, aggregateContext, answerDeterministic, classifyQuestion, INTENT_PERIOD } from '../services/practice-intelligence/advisor'

/**
 * AI Practice Intelligence API (administrators only).
 * All figures are deterministic database calculations. Reads only, except
 * the explicit, audited schedule confirmation an administrator submits.
 */
const router = Router()
router.use(requireAuth, adminOnly)

const MAX_RANGE_DAYS = 92
const DAY = 86_400_000

const rangeSchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  doctorId: z.string().uuid().optional(),
})

function parseRange(query: unknown): { startDate: string; endDate: string; doctorId: string | null } | { error: string } {
  const parsed = rangeSchema.safeParse(query)
  if (!parsed.success) return { error: 'Provide startDate and endDate (YYYY-MM-DD) and an optional doctorId' }
  const { startDate, endDate, doctorId } = parsed.data
  if (!isValidKampalaCalendarDate(startDate) || !isValidKampalaCalendarDate(endDate) || startDate > endDate) {
    return { error: 'Invalid Kampala calendar date range' }
  }
  if ((Date.parse(endDate) - Date.parse(startDate)) / DAY + 1 > MAX_RANGE_DAYS) {
    return { error: `Maximum reporting range is ${MAX_RANGE_DAYS} days` }
  }
  return { startDate, endDate, doctorId: doctorId ?? null }
}

const today = (now = new Date()) => kampalaDayOf(now)
const shiftDay = (day: string, days: number) => new Date(Date.parse(day + 'T12:00:00Z') + days * DAY).toISOString().slice(0, 10)

router.get('/doctors', async (_req, res) => {
  try {
    const doctors = await loadDoctors(prisma)
    res.json({ doctors: doctors.map(d => ({ id: d.id, name: d.name })) })
  } catch {
    res.status(500).json({ error: 'Unable to load dentists' })
  }
})

router.get('/overview', async (req, res) => {
  const range = parseRange(req.query)
  if ('error' in range) return res.status(400).json({ error: range.error })
  try {
    const input = await loadOverviewInput(prisma, { ...range, now: new Date() })
    res.json(computePracticeOverview(input))
  } catch (error) {
    console.error('[PracticeIntelligence] overview failed:', error)
    res.status(500).json({ error: 'Unable to calculate practice intelligence' })
  }
})

async function upcomingContext(doctorId: string | null, now: Date) {
  const start = today(now)
  const end = shiftDay(start, 13)
  const [doctors, upcoming, blocks, specialDays] = await Promise.all([
    loadDoctors(prisma),
    loadAppointments(prisma, kampalaStart(start), kampalaEndExclusive(end)),
    prisma.blockedTime.findMany({ where: { startAt: { lt: kampalaEndExclusive(end) }, endAt: { gt: kampalaStart(start) } }, select: { doctorId: true, startAt: true, endAt: true } }),
    prisma.specialDay.findMany({
      where: { date: { gte: new Date(start + 'T00:00:00.000Z'), lt: new Date(Date.parse(end + 'T00:00:00.000Z') + DAY) } },
      select: { date: true, type: true, openTime: true, closeTime: true },
    }),
  ])
  const scoped = doctorId ? doctors.filter(d => d.id === doctorId) : doctors
  const doctorDays = kampalaDays(start, end).flatMap(day => {
    const special = specialDays.find(s => s.date.toISOString().slice(0, 10) === day) ?? null
    return scoped.map(d => resolveDoctorDay(d, day, blocks.filter(b => b.doctorId === d.id), special))
  })
  const names = new Map(doctors.map(d => [d.id, d.name]))
  const scopedUpcoming = doctorId ? upcoming.filter(a => a.doctorId === doctorId) : upcoming
  const gaps = gapsFromDays(doctorDays, scopedUpcoming, names, now.getTime())
  return { doctors, upcoming: scopedUpcoming, doctorDays, gaps }
}

async function buildForecastPayload(doctorId: string | null, now: Date) {
  const historyStart = kampalaStart(shiftDay(today(now), -84))
  const [history, context] = await Promise.all([
    loadAppointments(prisma, historyStart, now),
    upcomingContext(doctorId, now),
  ])
  const scopedHistory = doctorId ? history.filter(a => a.doctorId === doctorId) : history
  const events = await loadStatusEvents(prisma, [...scopedHistory, ...context.upcoming].map(a => a.id), new Date(historyStart.getTime() - 30 * DAY))
  const production = await prisma.clinicalProductionEntry.findMany({
    where: { approvalStatus: 'APPROVED', deliveredAt: { gte: historyStart, lt: now } },
    select: { deliveredAt: true, amountUGX: true, appointment: { select: { doctorId: true } } },
  })
  const productionByWeek: number[] = []
  const attendedVisitsByWeek: number[] = []
  for (let w = 1; w <= 12; w++) {
    const from = now.getTime() - w * 7 * DAY
    const to = from + 7 * DAY
    productionByWeek.push(production.filter(p => (!doctorId || p.appointment?.doctorId === doctorId) &&
      p.deliveredAt.getTime() >= from && p.deliveredAt.getTime() < to).reduce((s, p) => s + p.amountUGX, 0))
    attendedVisitsByWeek.push(scopedHistory.filter(a => a.startAt.getTime() >= from && a.startAt.getTime() < to && isAttended(a.status, a.arrivedAt)).length)
  }
  return computeForecasts({
    now, history: scopedHistory, upcoming: context.upcoming, events, productionByWeek, attendedVisitsByWeek,
    gaps: context.gaps.map(g => ({ doctorId: g.doctorId, doctorName: g.doctorName, day: g.day, start: g.start, end: g.end, minutes: g.minutes })),
  })
}

const doctorParam = (value: unknown) => (typeof value === 'string' && z.string().uuid().safeParse(value).success ? value : null)

router.get('/forecast', async (req, res) => {
  try {
    res.json(await buildForecastPayload(doctorParam(req.query.doctorId), new Date()))
  } catch (error) {
    console.error('[PracticeIntelligence] forecast failed:', error)
    res.status(500).json({ error: 'Unable to calculate forecasts' })
  }
})

/**
 * Communication preferences shown next to suggested patients, so staff
 * contact patients only on channels they have agreed to.
 */
async function loadContactNotes(patientIds: string[]): Promise<Map<string, string>> {
  const notes = new Map<string, string>()
  if (!patientIds.length) return notes
  const [patients, consent] = await Promise.all([
    prisma.patient.findMany({ where: { id: { in: patientIds } }, select: { id: true, commsChannelPref: true } }),
    prisma.consentLog.findMany({ where: { patientId: { in: patientIds } }, select: { patientId: true, channel: true, status: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 5000 }),
  ])
  const label: Record<string, string> = { SMS: 'SMS', WHATSAPP: 'WhatsApp', EMAIL: 'email' }
  for (const p of patients) {
    const latest = new Map<string, string>()
    for (const c of consent) if (c.patientId === p.id && !latest.has(c.channel)) latest.set(c.channel, c.status)
    const optedOut = [...latest.entries()].filter(([, status]) => status === 'OPT_OUT').map(([ch]) => label[ch] ?? ch)
    const parts: string[] = []
    if (p.commsChannelPref) parts.push(`Prefers ${label[p.commsChannelPref] ?? p.commsChannelPref}`)
    if (optedOut.length) parts.push(`Opted out of ${optedOut.join(' and ')}`)
    if (parts.length) notes.set(p.id, parts.join('. '))
  }
  return notes
}

async function buildActionsPayload(doctorId: string | null, now: Date) {
  const context = await upcomingContext(doctorId, now)
  const [waitlist, unscheduledData, recall, tasks, missedRows] = await Promise.all([
    prisma.waitlistEntry.findMany({
      where: { isActive: true, fulfilledAt: null, cancelledAt: null },
      select: {
        id: true, patientId: true, preferredDoctorId: true, preferredDateFrom: true, preferredDateTo: true, requestedAt: true,
        patient: { select: { firstName: true, lastName: true } }, service: { select: { name: true, durationMins: true } },
      },
      orderBy: [{ priority: 'desc' }, { requestedAt: 'asc' }], take: 100,
    }),
    loadUnscheduledTreatment(prisma, now, doctorId),
    prisma.patient.findMany({
      where: {
        isActive: true,
        recallStatus: { in: ['DUE', 'OVERDUE_30', 'OVERDUE_90'] },
        appointments: { none: { startAt: { gte: now }, status: { notIn: ['CANCELLED', 'CANCELLED_RESCHEDULED', 'NO_SHOW'] } } },
      },
      select: { id: true, firstName: true, lastName: true, recallStatus: true },
      take: 40,
    }),
    prisma.task.findMany({
      where: { entityType: 'PRACTICE_INTELLIGENCE', approvalStatus: { not: null } },
      select: { id: true, entityId: true, approvalStatus: true, status: true, assignedToId: true },
      orderBy: { createdAt: 'desc' }, take: 500,
    }),
    // Missed appointments in the last 30 days.
    prisma.appointment.findMany({
      where: { status: 'NO_SHOW', startAt: { gte: new Date(now.getTime() - 30 * DAY), lt: now }, ...(doctorId ? { doctorId } : {}) },
      select: {
        id: true, patientId: true, doctorId: true, startAt: true, endAt: true,
        patient: { select: { firstName: true, lastName: true, isActive: true } }, service: { select: { name: true } },
      },
      orderBy: { startAt: 'desc' }, take: 200,
    }),
  ])
  // Do not suggest rebooking a patient who already has a later booking (prevents duplicate appointments).
  const laterBookings = missedRows.length ? await prisma.appointment.findMany({
    where: { patientId: { in: [...new Set(missedRows.map(m => m.patientId))] }, startAt: { gte: new Date(now.getTime() - 30 * DAY) }, status: { notIn: ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'] } },
    select: { patientId: true, startAt: true },
  }) : []
  const seenMissed = new Set<string>()
  const missed = missedRows
    .filter(m => m.patient.isActive !== false && !laterBookings.some(l => l.patientId === m.patientId && l.startAt > m.startAt))
    .filter(m => (seenMissed.has(m.patientId) ? false : (seenMissed.add(m.patientId), true)))
    .map(m => ({
      appointmentId: m.id, patientId: m.patientId, patientName: `${m.patient.firstName} ${m.patient.lastName}`.trim(),
      serviceName: m.service.name, doctorId: m.doctorId, startAt: m.startAt,
      durationMins: Math.max(15, Math.round((m.endAt.getTime() - m.startAt.getTime()) / 60_000)),
    }))
  const unscheduled = unscheduledData.rows
  const contactNotes = await loadContactNotes([...new Set([
    ...waitlist.map(w => w.patientId), ...unscheduled.map(u => u.patientId), ...recall.map(r => r.id), ...missed.map(m => m.patientId),
  ])])
  const actions = buildActions({
    now, gaps: context.gaps, upcoming: context.upcoming, doctorDays: context.doctorDays,
    waitlist: waitlist.map(w => ({
      id: w.id, patientId: w.patientId, patientName: `${w.patient.firstName} ${w.patient.lastName}`.trim(),
      serviceName: w.service.name, durationMins: w.service.durationMins, preferredDoctorId: w.preferredDoctorId,
      preferredDateFrom: w.preferredDateFrom, preferredDateTo: w.preferredDateTo, requestedAt: w.requestedAt,
    })),
    treatmentPlans: unscheduled.map(u => ({ ...u, label: u.followUpAt && u.followUpAt.getTime() <= now.getTime() ? `${u.label}, agreed follow-up date reached` : u.label })),
    recall: recall.map(r => ({ patientId: r.id, patientName: `${r.firstName} ${r.lastName}`.trim(), recallStatus: r.recallStatus })),
    missed,
    contactNotes,
  })
  const taskByKey = new Map<string, typeof tasks[number]>()
  for (const t of tasks) if (!taskByKey.has(t.entityId)) taskByKey.set(t.entityId, t)
  return {
    generatedAt: now.toISOString(),
    actions: actions.map(a => ({ ...a, task: taskByKey.get(a.evidenceKey) ?? null })),
    summary: {
      openSlots: context.gaps.filter(g => g.startAt < now.getTime() + 7 * DAY).length,
      openMinutes: context.gaps.filter(g => g.startAt < now.getTime() + 7 * DAY).reduce((s, g) => s + g.minutes, 0),
      unscheduledTreatmentUGX: unscheduled.reduce((s, p) => s + p.value, 0),
      unscheduledTreatments: unscheduled.length,
      acceptedUnscheduled: unscheduledData.summary.acceptedCount,
      acceptedUnscheduledUGX: unscheduledData.summary.acceptedUGX,
      onHoldUntilFollowUp: unscheduledData.summary.onHoldCount,
      activeWaitlist: waitlist.length,
      recallWithoutBooking: recall.length,
      missedNotRebooked: missed.length,
    },
    autonomousActionsEnabled: false as const,
  }
}

router.get('/actions', async (req, res) => {
  try {
    res.json(await buildActionsPayload(doctorParam(req.query.doctorId), new Date()))
  } catch (error) {
    console.error('[PracticeIntelligence] actions failed:', error)
    res.status(500).json({ error: 'Unable to build the Action Centre' })
  }
})

/**
 * Compact dashboard preview: this Kampala week's key figures, the three most
 * important findings, pending recommended actions and forecast risks when the
 * evidence is sufficient. Deterministic only; no AI call.
 */
router.get('/summary', async (_req, res) => {
  const now = new Date()
  const day = today(now)
  const weekday = new Date(day + 'T12:00:00Z').getUTCDay()
  const startDate = shiftDay(day, -((weekday + 6) % 7))
  const endDate = shiftDay(startDate, 6)
  try {
    const [overview, actions, forecast, reviewCounts] = await Promise.all([
      loadOverviewInput(prisma, { startDate, endDate, doctorId: null, now }).then(computePracticeOverview),
      buildActionsPayload(null, now),
      buildForecastPayload(null, now),
      prisma.task.groupBy({
        by: ['approvalStatus', 'status'],
        where: { entityType: 'PRACTICE_INTELLIGENCE', approvalStatus: { in: ['PENDING_REVIEW', 'APPROVED'] } },
        _count: { _all: true },
      }),
    ])
    const count = (approval: string, status?: string) => reviewCounts
      .filter(r => r.approvalStatus === approval && (!status || r.status === status))
      .reduce((s, r) => s + r._count._all, 0)
    const byType: Record<string, number> = {}
    for (const a of actions.actions) if (!a.task) byType[a.type] = (byType[a.type] ?? 0) + 1
    res.json({
      generatedAt: now.toISOString(),
      week: { startDate, endDate },
      attendance: {
        ratePercent: overview.appointments.attendanceRatePercent,
        attended: overview.appointments.attended, booked: overview.appointments.booked,
        walkIns: overview.appointments.walkIns, noShows: overview.appointments.noShows,
      },
      capacity: {
        utilizationPercent: overview.capacity.utilizationPercent,
        availableMinutes: overview.capacity.availableMinutes,
        bookedMinutes: overview.capacity.occupiedMinutes,
        treatedMinutes: overview.flow.treatedMinutes,
        treatedVisits: overview.flow.procedureSamples,
        attendedVisits: overview.appointments.attended,
      },
      treatment: {
        acceptanceRatePercent: overview.treatment.acceptanceRatePercent,
        accepted: overview.treatment.accepted, presented: overview.treatment.presented,
      },
      production: {
        approvedUGX: overview.production.netApprovedUGX,
        goalUGX: overview.production.periodGoalUGX,
        achievedPercent: overview.production.goalAchievedPercent,
        goalsConfigured: overview.production.goalsConfigured,
        pendingApproval: overview.production.pendingApprovalCount,
        visitsWithoutEntry: overview.production.completedVisitsWithoutProduction,
      },
      insights: overview.findings.slice(0, 3).map(f => ({
        key: f.key, title: f.title, metric: f.metric, severity: f.severity, category: f.category, records: f.evidenceCount,
      })),
      actions: {
        awaitingApproval: count('PENDING_REVIEW'),
        approvedOpen: count('APPROVED', 'OPEN'),
        suggestions: actions.actions.filter(a => !a.task).length,
        suggestionsByType: byType,
        highPriority: actions.actions.filter(a => !a.task && a.priority === 'high').length,
      },
      forecast: {
        attendance: forecast.attendance.forecast
          ? { expected: forecast.attendance.forecast.expected, low: forecast.attendance.forecast.low, high: forecast.attendance.forecast.high }
          : null,
        attendanceRequirements: forecast.attendance.readiness.requirements.filter(r => !r.met),
        noShowRiskReady: forecast.noShowRisk.readiness.ready,
        highNoShowRisks: forecast.noShowRisk.items.length,
        overrunRiskReady: forecast.overrunRisk.readiness.ready,
        overrunRisks: forecast.overrunRisk.items.length,
        openMinutesNext14Days: forecast.gaps.totalMinutes,
      },
    })
  } catch (error) {
    console.error('[PracticeIntelligence] summary failed:', error)
    res.status(500).json({ error: 'Unable to load the intelligence summary' })
  }
})

router.get('/data-quality', async (_req, res) => {
  const now = new Date()
  try {
    const start = shiftDay(today(now), -30)
    const end = shiftDay(today(now), 30)
    const [input, invoiceGroups, paymentAgg, paymentsAllTime, invoicesWithPaidStatus, productionStatus, invalidDurations] = await Promise.all([
      loadOverviewInput(prisma, { startDate: start, endDate: end, doctorId: null, now }),
      prisma.invoice.groupBy({ by: ['status'], where: { createdAt: { gte: kampalaStart(start), lt: now } }, _count: { _all: true }, _sum: { totalUGX: true } }),
      prisma.payment.aggregate({ where: { paidAt: { gte: kampalaStart(start), lt: now } }, _count: { _all: true }, _sum: { amountUGX: true } }),
      prisma.payment.count(),
      prisma.invoice.count({ where: { status: 'PAID' } }),
      prisma.clinicalProductionEntry.groupBy({ by: ['approvalStatus'], _count: { _all: true } }),
      prisma.$queryRaw<{ count: bigint }[]>`SELECT COUNT(*)::bigint AS count FROM appointments WHERE "endAt" <= "startAt"`,
    ])
    const overview = computePracticeOverview(input)
    const schedules = input.doctors.map(d => {
      const configuredDays = new Set(d.schedules.map(s => s.dayOfWeek))
      const proposal = [0, 1, 2, 3, 4, 5, 6].map(dayOfWeek => {
        const row = d.schedules.find(s => s.dayOfWeek === dayOfWeek)
        if (d.schedules.length > 0) {
          const fallback = profileHours(d.workingHours, dayOfWeek)
          return {
            dayOfWeek, isOpen: Boolean(row?.isOpen),
            openTime: row?.isOpen ? row.openTime ?? fallback?.start ?? '08:00' : null,
            closeTime: row?.isOpen ? row.closeTime ?? fallback?.end ?? '18:00' : null,
            breaks: Array.isArray(row?.breaks) ? row!.breaks : [],
          }
        }
        const works = profileDays(d.workingDays).includes(dayOfWeek)
        const hours = profileHours(d.workingHours, dayOfWeek)
        return { dayOfWeek, isOpen: works && Boolean(hours), openTime: works ? hours?.start ?? null : null, closeTime: works ? hours?.end ?? null : null, breaks: [] }
      })
      const weekly = proposal.reduce((s, p) => {
        if (!p.isOpen || !p.openTime || !p.closeTime) return s
        const [oh, om] = p.openTime.split(':').map(Number)
        const [ch, cm] = p.closeTime.split(':').map(Number)
        return s + Math.max(0, ch * 60 + cm - oh * 60 - om)
      }, 0)
      const status = d.schedules.length === 0 ? 'PROFILE_ONLY' : configuredDays.size < 7 ? 'PARTIAL' : 'CONFIRMED'
      return {
        doctorId: d.id, name: d.name, status, configuredDays: configuredDays.size,
        missingDays: [0, 1, 2, 3, 4, 5, 6].filter(x => !configuredDays.has(x)),
        weeklyScheduledHours: Math.round(weekly / 6) / 10, proposal,
      }
    })
    const invoiced = invoiceGroups.filter(g => g.status !== 'CANCELLED')
    const invoiceTotal = invoiced.reduce((s, g) => s + (g._sum.totalUGX ?? 0), 0)
    const pastUnresolved = input.appointments.filter(a => isUnresolvedPast(a, now)).length
    res.json({
      generatedAt: now.toISOString(),
      window: { startDate: start, endDate: end },
      schedules: {
        items: schedules,
        explanation: 'The booking engine treats a dentist with no per-day schedule as working their profile days and hours. Earlier capacity reports required seven explicit day records, so these dentists were counted as incomplete even though patients could be booked with them. Confirming a schedule saves the shown hours as explicit day records; nothing is saved until you confirm.',
      },
      overlaps: { items: overview.overlaps, totalMinutes: overview.overlaps.reduce((s, o) => s + o.minutes, 0),
        explanation: 'New bookings were never checked for conflicts, even with conflict checking switched on in Booking Settings; only rescheduling was. New bookings are now checked, with an explicit override for emergencies. Existing overlaps are listed for review and are not changed automatically.' },
      unresolvedOutcomes: { count: pastUnresolved, items: overview.unresolved,
        explanation: 'Mark each past appointment as arrived, no-show or cancelled so attendance can be measured.' },
      production: {
        byStatus: Object.fromEntries(productionStatus.map(p => [p.approvalStatus, p._count._all])),
        completedWithoutEntry: overview.completedWithoutProduction,
        explanation: 'Approved production is zero because the only way to record it was a form that needed typed patient and appointment IDs, with no link to completed visits. Completed visits are now listed here with a prefilled entry. Each entry still needs a second administrator’s approval.',
      },
      collections: {
        invoicesLast30Days: invoiced.reduce((s, g) => s + g._count._all, 0),
        invoicedLast30DaysUGX: invoiceTotal,
        invoicesByStatus: Object.fromEntries(invoiceGroups.map(g => [g.status, g._count._all])),
        paymentsLast30Days: paymentAgg._count._all,
        collectedLast30DaysUGX: paymentAgg._sum.amountUGX ?? 0,
        paymentRecordsAllTime: paymentsAllTime,
        invoicesMarkedPaid: invoicesWithPaidStatus,
        explanation: 'Collections are zero because no screen in the app records a payment. Live checkout asks for a payment method but the invoice API ignores it and saves the invoice as a draft. Payment rows can only arrive through QuickBooks sync, which is not connected. Billing has not been changed. A billing owner must decide how payments are captured.',
        billingChangeRequired: true,
      },
      invalidDurations: Number(invalidDurations[0]?.count ?? 0),
    })
  } catch (error) {
    console.error('[PracticeIntelligence] data quality failed:', error)
    res.status(500).json({ error: 'Unable to audit data quality' })
  }
})

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/
const confirmSchema = z.object({
  days: z.array(z.object({
    dayOfWeek: z.number().int().min(0).max(6),
    isOpen: z.boolean(),
    openTime: z.string().regex(CLOCK).nullable(),
    closeTime: z.string().regex(CLOCK).nullable(),
    breaks: z.array(z.object({ start: z.string().regex(CLOCK), end: z.string().regex(CLOCK) }).strict()).max(6),
  }).strict()).length(7),
}).strict()

/** Saves seven explicit day records exactly as the administrator confirmed them. */
router.post('/schedules/:doctorId/confirm', async (req, res) => {
  const parsed = confirmSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Provide all seven days with valid HH:MM times' })
  const days = parsed.data.days
  if (new Set(days.map(d => d.dayOfWeek)).size !== 7) return res.status(400).json({ error: 'Each weekday must appear once' })
  for (const d of days) {
    if (!d.isOpen) continue
    if (!d.openTime || !d.closeTime || d.closeTime <= d.openTime) return res.status(400).json({ error: `Invalid hours for day ${d.dayOfWeek}` })
    if (d.breaks.some(b => b.end <= b.start || b.start < d.openTime! || b.end > d.closeTime!)) {
      return res.status(400).json({ error: `Breaks must fall within working hours (day ${d.dayOfWeek})` })
    }
  }
  try {
    const doctor = await prisma.doctor.findUnique({ where: { id: req.params.doctorId }, select: { id: true, schedules: true } })
    if (!doctor) return res.status(404).json({ error: 'Dentist not found' })
    await prisma.$transaction(async tx => {
      for (const d of days) {
        const data = { isOpen: d.isOpen, openTime: d.isOpen ? d.openTime : null, closeTime: d.isOpen ? d.closeTime : null, breaks: d.isOpen ? d.breaks : [] }
        await tx.doctorSchedule.upsert({
          where: { doctorId_dayOfWeek: { doctorId: doctor.id, dayOfWeek: d.dayOfWeek } },
          create: { doctorId: doctor.id, dayOfWeek: d.dayOfWeek, ...data },
          update: data,
        })
      }
      await tx.auditLog.create({ data: {
        userId: req.user!.id, action: 'UPDATE', resource: 'DOCTOR_SCHEDULE', resourceId: doctor.id,
        entityType: 'DOCTOR_SCHEDULE', entityId: doctor.id, actionType: 'UPDATE',
        fieldChanges: JSON.stringify({ before: doctor.schedules.map(s => ({ dayOfWeek: s.dayOfWeek, isOpen: s.isOpen, openTime: s.openTime, closeTime: s.closeTime })), after: days }),
        notes: 'Schedule confirmed from Practice Intelligence data-quality review',
      } })
    })
    res.json({ confirmed: true })
  } catch (error) {
    console.error('[PracticeIntelligence] schedule confirmation failed:', error)
    res.status(500).json({ error: 'Unable to save the confirmed schedule' })
  }
})

/**
 * Plain-language explanation of aggregate figures. Only counts, minutes and
 * percentages are sent (no names, phone numbers, notes or record IDs), via the
 * central provider router as an internal workload.
 */
router.post('/explain', async (req, res) => {
  const range = parseRange(req.body ?? {})
  if ('error' in range) return res.status(400).json({ error: range.error })
  try {
    const o = computePracticeOverview(await loadOverviewInput(prisma, { ...range, now: new Date() }))
    const aggregate = {
      period: `${o.range.days} days`,
      scope: range.doctorId ? 'one dentist' : 'whole clinic',
      appointments: { ...o.appointments, stageCounts: undefined },
      capacity: { ...o.capacity, byDay: undefined },
      flow: o.flow,
      production: { ...o.production, byDay: undefined },
      treatment: o.treatment,
      findings: o.findings.map(f => ({ title: f.title, metric: f.metric, severity: f.severity, records: f.evidenceCount })),
    }
    const result = await completeHostedText({
      workload: 'PRACTICE_INSIGHTS',
      channel: 'STAFF',
      instructions: 'You are a dental practice operations analyst. Using ONLY the aggregate figures provided, write at most five short bullet points for the clinic owner: what stands out, the most likely operational levers, and what data is missing. Do not invent numbers, causes or patient details. Say "associated with" rather than claiming causation. Plain text bullets starting with "- ".',
      messages: [{ role: 'user', content: JSON.stringify(aggregate) }],
      maxOutputTokens: 400,
    })
    res.json({ text: result.text, provider: result.provider, model: result.model, basis: 'AGGREGATE_FIGURES_ONLY' })
  } catch (error) {
    console.error('[PracticeIntelligence] explanation failed:', (error as Error)?.message)
    res.status(503).json({ error: 'The explanation is unavailable right now. All figures above remain valid.' })
  }
})

// ── Executive briefing ──────────────────────────────────────────────────────

router.get('/briefing', async (req, res) => {
  const period = isPeriod(req.query.period) ? req.query.period : 'today'
  try {
    res.json(await loadBriefing(prisma, period, new Date(), doctorParam(req.query.doctorId)))
  } catch (error) {
    console.error('[PracticeIntelligence] briefing failed:', error)
    res.status(500).json({ error: 'Unable to prepare the briefing' })
  }
})

// ── Business Goals ──────────────────────────────────────────────────────────

const actorName = async (userId: string) => {
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, lastName: true } })
  return u ? `${u.firstName} ${u.lastName}`.trim() : 'Administrator'
}

/**
 * Read-modify-write of the goal store under a row lock, so two
 * administrators cannot overwrite each other's changes.
 */
async function mutateGoals<T>(userId: string, change: (store: GoalStore) => { store: GoalStore; result: T; audit: { action: string; notes: string; before?: unknown; after?: unknown } }): Promise<T> {
  return prisma.$transaction(async tx => {
    await tx.appSetting.upsert({ where: { key: BUSINESS_GOALS_KEY }, create: { key: BUSINESS_GOALS_KEY, value: JSON.stringify({ versions: [], overrides: [] }) }, update: {} })
    const rows = await tx.$queryRaw<{ value: string }[]>`SELECT value FROM app_settings WHERE key = ${BUSINESS_GOALS_KEY} FOR UPDATE`
    const { store, result, audit } = change(parseStore(rows[0]?.value))
    await tx.appSetting.update({ where: { key: BUSINESS_GOALS_KEY }, data: { value: JSON.stringify(store) } })
    await tx.auditLog.create({ data: {
      userId, action: audit.action, resource: 'BUSINESS_GOALS', resourceId: BUSINESS_GOALS_KEY,
      entityType: 'BUSINESS_GOALS', entityId: BUSINESS_GOALS_KEY, actionType: audit.action,
      fieldChanges: JSON.stringify({ before: audit.before ?? null, after: audit.after ?? null }), notes: audit.notes,
    } })
    return result
  })
}

function goalErrorResponse(res: import('express').Response, error: unknown, fallback: string) {
  if (error instanceof GoalError) return res.status(error.status).json({ error: error.message })
  console.error('[PracticeIntelligence] goals:', error)
  return res.status(500).json({ error: fallback })
}

router.get('/goals', async (_req, res) => {
  const now = new Date()
  const day = today(now)
  try {
    const { store, legacy } = await loadGoalStore(prisma)
    const current = versionForDay(store, day)
    const daily = current?.dailyProductionUGX ?? legacyDaily(legacy)
    const specials = await prisma.specialDay.findMany({
      where: { date: { gte: new Date(day + 'T00:00:00.000Z'), lt: new Date(Date.parse(day + 'T00:00:00.000Z') + 120 * DAY) } },
      select: { date: true, type: true, note: true }, orderBy: { date: 'asc' },
    })
    const monthEnd = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10)
    const month = goalsForRange(`${day.slice(0, 7)}-01`, monthEnd, store, legacy, specials.map(s => ({ day: s.date.toISOString().slice(0, 10), type: s.type, note: s.note })))
    res.json({
      today: day,
      source: current ? 'VERSION' : daily ? 'LEGACY' : 'NONE',
      current: current ?? null,
      upcoming: store.versions.filter(v => v.status === 'APPROVED' && v.effectiveFrom > day).sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0] ?? null,
      dailyProductionUGX: daily,
      targets: current?.targets ?? null,
      implied: daily ? impliedTotals(daily, day) : null,
      monthGoalAfterClosuresUGX: month.totalUGX,
      legacy,
      pending: store.versions.filter(v => v.status === 'PENDING'),
      history: [...store.versions].sort((a, b) => b.proposedAt.localeCompare(a.proposedAt)),
      overrides: [...store.overrides].sort((a, b) => b.date.localeCompare(a.date)),
      upcomingClosures: specials.filter(s => s.type === 'DAY_OFF').map(s => ({ date: s.date.toISOString().slice(0, 10), note: s.note })),
    })
  } catch (error) {
    console.error('[PracticeIntelligence] goals failed:', error)
    res.status(500).json({ error: 'Unable to load business goals' })
  }
})

const amount = z.number().int().min(0).max(1_000_000_000)
const percentField = z.number().min(0).max(100).nullable()
const versionSchema = z.object({
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dailyProductionUGX: z.array(amount).length(7),
  targets: z.object({
    treatmentAcceptancePercent: percentField,
    attendancePercent: percentField,
    capacityUtilisationPercent: percentField,
    satisfactionRating: z.number().min(1).max(5).nullable(),
    collectionPercent: percentField,
  }).strict(),
  note: z.string().trim().max(500).nullable().optional(),
}).strict()

router.post('/goals/versions', async (req, res) => {
  const parsed = versionSchema.safeParse(req.body)
  if (!parsed.success || !isValidKampalaCalendarDate(parsed.data.effectiveFrom)) return res.status(400).json({ error: 'Provide a valid effective date, seven whole UGX daily goals and targets within range' })
  const now = new Date()
  try {
    const name = await actorName(req.user!.id)
    const version = await mutateGoals(req.user!.id, store => {
      const r = proposeVersion(store, { ...parsed.data, note: parsed.data.note ?? null }, { id: req.user!.id, name }, today(now), now)
      return { store: r.store, result: r.version, audit: { action: 'PROPOSE', notes: 'Business goal change proposed; not active until approved', after: r.version } }
    })
    res.status(201).json({ version, active: false })
  } catch (error) { goalErrorResponse(res, error, 'Unable to propose the goal change') }
})

const decisionSchema = z.object({ decision: z.enum(['APPROVED', 'REJECTED']), note: z.string().trim().max(500).optional() }).strict()

router.post('/goals/versions/:id/decision', async (req, res) => {
  const parsed = decisionSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Decision must be APPROVED or REJECTED' })
  const now = new Date()
  try {
    const name = await actorName(req.user!.id)
    const version = await mutateGoals(req.user!.id, store => {
      const r = decideVersion(store, req.params.id, parsed.data.decision, parsed.data.note ?? null, { id: req.user!.id, name }, today(now), now)
      return { store: r.store, result: r.version, audit: { action: parsed.data.decision === 'APPROVED' ? 'APPROVE' : 'REJECT', notes: `Business goal change ${parsed.data.decision.toLowerCase()} by management, effective ${r.version.effectiveFrom}`, after: r.version } }
    })
    res.json({ version })
  } catch (error) { goalErrorResponse(res, error, 'Unable to record the decision') }
})

const overrideSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  goalUGX: amount,
  reason: z.string().trim().min(3).max(300),
}).strict()

router.post('/goals/overrides', async (req, res) => {
  const parsed = overrideSchema.safeParse(req.body)
  if (!parsed.success || !isValidKampalaCalendarDate(parsed.data.date)) return res.status(400).json({ error: 'Provide a valid date, a whole UGX goal and a reason' })
  const now = new Date()
  try {
    const name = await actorName(req.user!.id)
    const override = await mutateGoals(req.user!.id, store => {
      const r = proposeOverride(store, parsed.data, { id: req.user!.id, name }, today(now), now)
      return { store: r.store, result: r.override, audit: { action: 'PROPOSE', notes: `Day goal override proposed for ${r.override.date}; not active until approved`, after: r.override } }
    })
    res.status(201).json({ override, active: false })
  } catch (error) { goalErrorResponse(res, error, 'Unable to propose the day goal') }
})

router.post('/goals/overrides/:id/decision', async (req, res) => {
  const parsed = decisionSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Decision must be APPROVED or REJECTED' })
  const now = new Date()
  try {
    const name = await actorName(req.user!.id)
    const override = await mutateGoals(req.user!.id, store => {
      const r = decideOverride(store, req.params.id, parsed.data.decision, { id: req.user!.id, name }, today(now), now)
      return { store: r.store, result: r.override, audit: { action: parsed.data.decision === 'APPROVED' ? 'APPROVE' : 'REJECT', notes: `Day goal override for ${r.override.date} ${parsed.data.decision.toLowerCase()}`, after: r.override } }
    })
    res.json({ override })
  } catch (error) { goalErrorResponse(res, error, 'Unable to record the decision') }
})

// ── Workspace sections ──────────────────────────────────────────────────────

const monthParam = (value: unknown, now: Date) => (typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? value : today(now).slice(0, 7))

router.get('/impact', async (req, res) => {
  const now = new Date()
  try {
    res.json(await loadImpact(prisma, monthParam(req.query.month, now), now))
  } catch (error) {
    console.error('[PracticeIntelligence] impact failed:', error)
    res.status(500).json({ error: 'Unable to measure intelligence impact' })
  }
})

function sectionRoute(path: string, loader: (startDate: string, endDate: string, now: Date) => Promise<unknown>, label: string) {
  router.get(path, async (req, res) => {
    const range = parseRange(req.query)
    if ('error' in range) return res.status(400).json({ error: range.error })
    try {
      res.json(await loader(range.startDate, range.endDate, new Date()))
    } catch (error) {
      console.error(`[PracticeIntelligence] ${label} failed:`, error)
      res.status(500).json({ error: `Unable to load ${label}` })
    }
  })
}
sectionRoute('/financial', (s, e, n) => loadFinancial(prisma, s, e, n), 'financial intelligence')
sectionRoute('/experience', (s, e, n) => loadExperience(prisma, s, e, n), 'patient experience')
sectionRoute('/growth', (s, e, n) => loadGrowth(prisma, s, e, n), 'patient growth')
sectionRoute('/dentists', (s, e, n) => loadDentistPerformance(prisma, s, e, n), 'dentist performance')

// ── Ask Your Advisor ────────────────────────────────────────────────────────

const advisorSchema = z.object({ question: z.string().trim().min(3).max(500) }).strict()

router.get('/advisor/suggestions', (_req, res) => { res.json({ questions: SUGGESTED_QUESTIONS }) })

router.post('/advisor', async (req, res) => {
  const parsed = advisorSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Ask a question of 3 to 500 characters' })
  const now = new Date()
  const intent = classifyQuestion(parsed.data.question)
  const period: PeriodKey = INTENT_PERIOD[intent]
  try {
    const briefing = await loadBriefing(prisma, period, now)
    const ctx: Parameters<typeof answerDeterministic>[1] = { briefing }
    if (intent === 'below-target') {
      const o = computePracticeOverview(await loadOverviewInput(prisma, { startDate: briefing.startDate, endDate: briefing.endDate, doctorId: null, now }))
      ctx.findings = o.findings.map(f => ({ title: f.title, metric: f.metric, detail: f.detail, severity: f.severity }))
    }
    if (intent === 'dentist-time') ctx.dentists = (await loadDentistPerformance(prisma, briefing.startDate, briefing.endDate, now)).dentists
    if (intent === 'impact') ctx.impact = await loadImpact(prisma, today(now).slice(0, 7), now)
    const answer = answerDeterministic(intent, ctx)
    if (answer) return res.json(answer)
    // Genuine reasoning needed: aggregate figures only, through the central provider router.
    try {
      const result = await completeHostedText({
        workload: 'PRACTICE_INSIGHTS',
        channel: 'STAFF',
        instructions: 'You are a business advisor to a dental clinic owner. Answer the question in at most five short sentences of plain English, using ONLY the aggregate figures provided. Never invent numbers, patients or causes; say "associated with" rather than claiming causation. If the figures cannot answer the question, say so and suggest which Practice Intelligence section to open. Never recommend actions that compromise clinical care.',
        messages: [{ role: 'user', content: `Question: ${parsed.data.question}\n\nAggregate figures for ${briefing.label.toLowerCase()} (${briefing.startDate} to ${briefing.endDate}): ${JSON.stringify(aggregateContext(briefing))}` }],
        maxOutputTokens: 350,
      })
      return res.json({
        intent, period, basis: 'AI_FROM_AGGREGATES',
        answer: result.text.split(/\n+/).map(l => l.trim()).filter(Boolean),
        figures: [{ label: briefing.hero.label, value: `UGX ${briefing.hero.valueUGX.toLocaleString('en-US')}` }],
        links: [{ label: 'Open the briefing', section: 'briefing', period }],
      })
    } catch {
      return res.json({
        intent, period, basis: 'CLINIC_RECORDS',
        answer: ["I can answer questions about performance, goals, dentist time, today's priorities and the value of Practice Intelligence. Try one of the suggested questions."],
        figures: [], links: [{ label: 'Open the briefing', section: 'briefing', period }],
      })
    }
  } catch (error) {
    console.error('[PracticeIntelligence] advisor failed:', error)
    res.status(500).json({ error: 'The advisor is unavailable right now' })
  }
})

export default router
