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

async function buildActionsPayload(doctorId: string | null, now: Date) {
  const context = await upcomingContext(doctorId, now)
  const [waitlist, plans, recall, tasks] = await Promise.all([
    prisma.waitlistEntry.findMany({
      where: { isActive: true, fulfilledAt: null, cancelledAt: null },
      select: {
        id: true, patientId: true, preferredDoctorId: true, preferredDateFrom: true, preferredDateTo: true, requestedAt: true,
        patient: { select: { firstName: true, lastName: true } }, service: { select: { name: true, durationMins: true } },
      },
      orderBy: [{ priority: 'desc' }, { requestedAt: 'asc' }], take: 100,
    }),
    prisma.treatmentPlan.findMany({
      where: { status: { in: ['Planned', 'In Progress'] }, ...(doctorId ? { doctorId } : {}) },
      select: {
        id: true, patientId: true, doctorId: true, serviceId: true, status: true, quantity: true, costPerUnit: true, discount: true, createdAt: true, toothNumber: true,
        patient: { select: { firstName: true, lastName: true } },
        appointments: { where: { startAt: { gte: now } }, select: { status: true } },
      },
      orderBy: { createdAt: 'desc' }, take: 300,
    }),
    prisma.patient.findMany({
      where: {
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
  ])
  const serviceIds = [...new Set(plans.map(p => p.serviceId).filter((x): x is string => Boolean(x)))]
  const services = serviceIds.length ? await prisma.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, name: true } }) : []
  const serviceNames = new Map(services.map(s => [s.id, s.name]))
  const unscheduled = plans
    .filter(p => !p.appointments.some(a => occupiesTime(a.status)))
    .map(p => ({
      id: p.id, patientId: p.patientId, doctorId: p.doctorId, status: p.status, createdAt: p.createdAt,
      patientName: `${p.patient.firstName} ${p.patient.lastName}`.trim(),
      value: Math.max(0, p.quantity * p.costPerUnit - p.discount),
      label: `${(p.serviceId && serviceNames.get(p.serviceId)) || 'treatment'}${p.toothNumber ? ` (tooth ${p.toothNumber})` : ''}`,
    }))
    .filter(p => p.value > 0)
  const actions = buildActions({
    now, gaps: context.gaps, upcoming: context.upcoming, doctorDays: context.doctorDays,
    waitlist: waitlist.map(w => ({
      id: w.id, patientId: w.patientId, patientName: `${w.patient.firstName} ${w.patient.lastName}`.trim(),
      serviceName: w.service.name, durationMins: w.service.durationMins, preferredDoctorId: w.preferredDoctorId,
      preferredDateFrom: w.preferredDateFrom, preferredDateTo: w.preferredDateTo, requestedAt: w.requestedAt,
    })),
    treatmentPlans: unscheduled,
    recall: recall.map(r => ({ patientId: r.id, patientName: `${r.firstName} ${r.lastName}`.trim(), recallStatus: r.recallStatus })),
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
      activeWaitlist: waitlist.length,
      recallWithoutBooking: recall.length,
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

export default router
