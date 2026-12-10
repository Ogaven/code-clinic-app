import { isAttended, isNoShow, isWalkIn, lifecycleStage, occupiesTime } from './lifecycle'
import type { PiAppointment, PiStatusEvent } from './analytics'
import { actualProcedureMinutes, kampalaDayOf } from './analytics'

/**
 * Transparent statistical forecasts. Every forecast states its method,
 * sample size, an 80% range and a backtest against weeks that already
 * happened. When the history is too thin the forecast is withheld and the
 * missing evidence is listed instead.
 */
export const Z80 = 1.2816

export const READINESS = Object.freeze({
  attendanceWeeks: 6,
  resolvedAppointments: 100,
  productionWeeks: 4,
  productionVisits: 30,
  riskGroupMinimum: 20,
  overrunServiceMinimum: 5,
})

export type Readiness = { ready: boolean; requirements: Array<{ label: string; have: number; need: number; met: boolean }> }

function readiness(items: Array<[string, number, number]>): Readiness {
  const requirements = items.map(([label, have, need]) => ({ label, have, need, met: have >= need }))
  return { ready: requirements.every(r => r.met), requirements }
}

const WEEK = 7 * 86_400_000

/** Wilson score interval for a proportion. */
export function wilson(successes: number, n: number, z = Z80): { p: number; low: number; high: number } {
  if (n <= 0) return { p: 0, low: 0, high: 0 }
  const p = successes / n
  const denom = 1 + (z * z) / n
  const centre = (p + (z * z) / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom
  return { p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) }
}

type Resolved = { a: PiAppointment; showed: boolean; confirmed: boolean; priorNoShows: number; leadDays: number }

function resolvedHistory(history: PiAppointment[], events: PiStatusEvent[], before: number): Resolved[] {
  const confirmedIds = new Set(events.filter(e => e.to === 'CONFIRMED').map(e => e.appointmentId))
  const sorted = history
    .filter(a => a.startAt.getTime() < before && !isWalkIn(a) && (isNoShow(a.status) || isAttended(a.status, a.arrivedAt)))
    .sort((x, y) => x.startAt.getTime() - y.startAt.getTime())
  const priorByPatient = new Map<string, number>()
  return sorted.map(a => {
    const prior = priorByPatient.get(a.patientId) ?? 0
    const showed = !isNoShow(a.status)
    if (!showed) priorByPatient.set(a.patientId, prior + 1)
    return {
      a, showed, priorNoShows: prior,
      confirmed: Boolean(a.staffConfirmedAt) || confirmedIds.has(a.id),
      leadDays: Math.max(0, (a.startAt.getTime() - a.createdAt.getTime()) / 86_400_000),
    }
  })
}

function groupKey(r: { confirmed: boolean; priorNoShows: number }): string {
  return `${r.confirmed ? 'confirmed' : 'unconfirmed'}|${r.priorNoShows > 0 ? 'prior-no-show' : 'no-prior'}`
}

/** Expected attendance for a set of booked appointments plus walk-ins, with an 80% range. */
function predictWeek(booked: Array<{ confirmed: boolean; priorNoShows: number }>, history: Resolved[], walkInsPerWeek: number[]) {
  const overall = history.filter(r => r.showed).length / Math.max(1, history.length)
  const groups = new Map<string, { n: number; s: number }>()
  for (const r of history) {
    const g = groups.get(groupKey(r)) ?? { n: 0, s: 0 }
    g.n++
    if (r.showed) g.s++
    groups.set(groupKey(r), g)
  }
  let mean = 0
  let variance = 0
  for (const b of booked) {
    const g = groups.get(groupKey(b))
    const p = g && g.n >= READINESS.riskGroupMinimum ? g.s / g.n : overall
    mean += p
    variance += p * (1 - p)
  }
  const wMean = walkInsPerWeek.length ? walkInsPerWeek.reduce((s, x) => s + x, 0) / walkInsPerWeek.length : 0
  const wVar = walkInsPerWeek.length > 1
    ? walkInsPerWeek.reduce((s, x) => s + (x - wMean) ** 2, 0) / (walkInsPerWeek.length - 1)
    : wMean
  const expected = mean + wMean
  const sd = Math.sqrt(variance + wVar)
  return { expected, low: Math.max(0, expected - Z80 * sd), high: expected + Z80 * sd, showRate: overall }
}

export function computeForecasts(input: {
  now: Date
  history: PiAppointment[]
  upcoming: PiAppointment[]
  events: PiStatusEvent[]
  productionByWeek: number[]
  attendedVisitsByWeek: number[]
  gaps: Array<{ doctorId: string; doctorName: string; day: string; start: string; end: string; minutes: number }>
}) {
  const now = input.now.getTime()
  const history = resolvedHistory(input.history, input.events, now)
  const weeksWithData = new Set(history.map(r => Math.floor((now - r.a.startAt.getTime()) / WEEK))).size
  const walkInsPerWeek: number[] = []
  for (let w = 1; w <= 12; w++) {
    const from = now - w * WEEK
    walkInsPerWeek.push(input.history.filter(a => a.startAt.getTime() >= from && a.startAt.getTime() < from + WEEK && isWalkIn(a)).length)
  }

  // ── Expected weekly attendance (next 7 days) ─────────────────────────────
  const attendanceReadiness = readiness([
    ['Weeks with recorded attendance outcomes', weeksWithData, READINESS.attendanceWeeks],
    ['Resolved appointments (attended or no-show)', history.length, READINESS.resolvedAppointments],
  ])
  const nextWeek = input.upcoming.filter(a => a.startAt.getTime() >= now && a.startAt.getTime() < now + WEEK && occupiesTime(a.status))
  const priorNoShowsByPatient = new Map<string, number>()
  for (const r of history) if (!r.showed) priorNoShowsByPatient.set(r.a.patientId, (priorNoShowsByPatient.get(r.a.patientId) ?? 0) + 1)
  const confirmedIds = new Set(input.events.filter(e => e.to === 'CONFIRMED').map(e => e.appointmentId))
  const bookedFeatures = nextWeek.map(a => ({
    a, confirmed: Boolean(a.staffConfirmedAt) || confirmedIds.has(a.id) || a.status === 'CONFIRMED',
    priorNoShows: priorNoShowsByPatient.get(a.patientId) ?? 0,
  }))

  // Backtest: for each of the last 4 complete weeks, predict from what was
  // booked before that week began and from history before it, then compare.
  const backtest: Array<{ weekStart: string; predicted: number; low: number; high: number; actual: number }> = []
  for (let w = 4; w >= 1; w--) {
    const weekStart = now - w * WEEK
    const weekEnd = weekStart + WEEK
    const prior = resolvedHistory(input.history, input.events, weekStart)
    if (prior.length < 30) continue
    const bookedThen = input.history.filter(a => a.startAt.getTime() >= weekStart && a.startAt.getTime() < weekEnd &&
      a.createdAt.getTime() < weekStart && lifecycleStage(a.status) !== 'IMPORTED')
    const priorNs = new Map<string, number>()
    for (const r of prior) if (!r.showed) priorNs.set(r.a.patientId, (priorNs.get(r.a.patientId) ?? 0) + 1)
    const priorWalkIns = walkInsPerWeek.slice(w)
    const prediction = predictWeek(bookedThen.map(a => ({ confirmed: Boolean(a.staffConfirmedAt), priorNoShows: priorNs.get(a.patientId) ?? 0 })), prior, priorWalkIns)
    const actual = input.history.filter(a => a.startAt.getTime() >= weekStart && a.startAt.getTime() < weekEnd && isAttended(a.status, a.arrivedAt)).length
    backtest.push({ weekStart: kampalaDayOf(new Date(weekStart)), predicted: Math.round(prediction.expected), low: Math.round(prediction.low), high: Math.round(prediction.high), actual })
  }
  const backtestMae = backtest.length ? backtest.reduce((s, b) => s + Math.abs(b.predicted - b.actual), 0) / backtest.length : null
  const backtestCoverage = backtest.length ? backtest.filter(b => b.actual >= b.low && b.actual <= b.high).length / backtest.length : null
  const meanActual = backtest.length ? backtest.reduce((s, b) => s + b.actual, 0) / backtest.length : 0
  // A forecast that fails its own historical check must not be presented as a
  // dependable business number. Same-week bookings are a known source of
  // error because the historical test uses only bookings known at each week's
  // start, matching what management would actually have known then.
  const validationReliable = backtest.length >= 3 && backtestMae !== null && backtestCoverage !== null &&
    backtestMae <= Math.max(15, meanActual * 0.3) && backtestCoverage >= 0.5
  const validationMessage = !backtest.length
    ? 'There are not enough completed weeks to test this forecast.'
    : validationReliable
      ? 'Recent historical checks are within the reliability limits.'
      : `This forecast is not reliable enough for planning yet. Across ${backtest.length} completed weeks it missed by ${Math.round(backtestMae ?? 0)} visits on average, and the displayed range contained the actual result ${Math.round((backtestCoverage ?? 0) * 100)}% of the time.`

  const attendance = attendanceReadiness.ready ? (() => {
    const p = predictWeek(bookedFeatures, history, walkInsPerWeek)
    return {
      expected: Math.round(p.expected), low: Math.round(p.low), high: Math.round(p.high),
      bookedAppointments: nextWeek.length, historicalShowRatePercent: Math.round(p.showRate * 1000) / 10,
      method: 'Expected attendance from appointments already booked, recent attendance for similar bookings, and the recent weekly average for walk-ins. The range shows uncertainty; it is not a promise.',
    }
  })() : null

  // ── Expected completed treatment value ───────────────────────────────────
  const productionWeeks = input.productionByWeek.filter(v => v !== 0).length
  const productionVisits = input.attendedVisitsByWeek.reduce((s, v) => s + v, 0)
  const productionReadiness = readiness([
    ['Weeks with completed treatment values', productionWeeks, READINESS.productionWeeks],
    ['Attended visits in the same weeks', productionVisits, READINESS.productionVisits],
    ['Attendance forecast available', attendance ? 1 : 0, 1],
    ['Attendance forecast passed historical checks', validationReliable ? 1 : 0, 1],
  ])
  const production = productionReadiness.ready && attendance ? (() => {
    const perVisit = input.productionByWeek.map((v, i) => input.attendedVisitsByWeek[i] > 0 ? v / input.attendedVisitsByWeek[i] : null)
      .filter((v): v is number => v !== null)
    const mean = perVisit.reduce((s, v) => s + v, 0) / perVisit.length
    const sd = Math.sqrt(perVisit.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, perVisit.length - 1))
    return {
      expectedUGX: Math.round(mean * attendance.expected),
      lowUGX: Math.max(0, Math.round((mean - Z80 * sd) * attendance.low)),
      highUGX: Math.round((mean + Z80 * sd) * attendance.high),
      perVisitUGX: Math.round(mean),
      method: 'Expected attendance multiplied by the recent average completed treatment value per attended visit.',
    }
  })() : null

  // ── No-show risk for upcoming appointments ───────────────────────────────
  const groups = new Map<string, { n: number; noShow: number }>()
  for (const r of history) {
    const g = groups.get(groupKey(r)) ?? { n: 0, noShow: 0 }
    g.n++
    if (!r.showed) g.noShow++
    groups.set(groupKey(r), g)
  }
  const noShowReadiness = readiness([['Resolved appointments (attended or no-show)', history.length, READINESS.resolvedAppointments]])
  const overall = history.length ? history.filter(r => !r.showed).length / history.length : 0
  const noShowRisks = noShowReadiness.ready ? bookedFeatures.map(f => {
    const g = groups.get(groupKey(f))
    const usable = g && g.n >= READINESS.riskGroupMinimum
    const interval = usable ? wilson(g.noShow, g.n) : wilson(history.filter(r => !r.showed).length, history.length)
    const reasons = [
      f.confirmed ? null : 'not yet confirmed',
      f.priorNoShows > 0 ? `${f.priorNoShows} earlier no-show${f.priorNoShows > 1 ? 's' : ''}` : null,
    ].filter(Boolean) as string[]
    return {
      appointmentId: f.a.id, patientId: f.a.patientId, patientName: f.a.patientName, serviceName: f.a.serviceName,
      startAt: f.a.startAt.toISOString(), day: kampalaDayOf(f.a.startAt),
      riskPercent: Math.round((usable ? interval.p : overall) * 1000) / 10,
      lowPercent: Math.round(interval.low * 1000) / 10, highPercent: Math.round(interval.high * 1000) / 10,
      basisSize: usable ? g.n : history.length, reasons,
      href: `/scheduling?date=${kampalaDayOf(f.a.startAt)}&appointment=${encodeURIComponent(f.a.id)}`,
    }
  }).filter(r => r.riskPercent >= Math.max(10, overall * 100)).sort((a, b) => b.riskPercent - a.riskPercent).slice(0, 25) : []

  // ── Overrun risk by service ──────────────────────────────────────────────
  const byService = new Map<string, { name: string; samples: number; over: number }>()
  for (const a of input.history) {
    const actual = actualProcedureMinutes(a, input.events)
    if (actual === null) continue
    const scheduled = (a.endAt.getTime() - a.startAt.getTime()) / 60_000
    const s = byService.get(a.serviceId) ?? { name: a.serviceName, samples: 0, over: 0 }
    s.samples++
    if (actual > scheduled + 10) s.over++
    byService.set(a.serviceId, s)
  }
  const timedSamples = [...byService.values()].reduce((s, v) => s + v.samples, 0)
  const overrunReadiness = readiness([['Visits with seating and completion times', timedSamples, READINESS.overrunServiceMinimum * 3]])
  const overrunRisks = input.upcoming
    .filter(a => a.startAt.getTime() >= now && a.startAt.getTime() < now + WEEK && occupiesTime(a.status))
    .map(a => {
      const s = byService.get(a.serviceId)
      if (!s || s.samples < READINESS.overrunServiceMinimum) return null
      const w = wilson(s.over, s.samples)
      if (w.p < 0.3) return null
      return {
        appointmentId: a.id, patientName: a.patientName, serviceName: a.serviceName, day: kampalaDayOf(a.startAt),
        startAt: a.startAt.toISOString(), riskPercent: Math.round(w.p * 1000) / 10,
        lowPercent: Math.round(w.low * 1000) / 10, highPercent: Math.round(w.high * 1000) / 10, basisSize: s.samples,
        href: `/scheduling?date=${kampalaDayOf(a.startAt)}&appointment=${encodeURIComponent(a.id)}`,
      }
    })
    .filter((x): x is NonNullable<typeof x> => x !== null)
    .sort((a, b) => b.riskPercent - a.riskPercent)
    .slice(0, 25)

  return {
    generatedAt: input.now.toISOString(),
    attendance: { readiness: attendanceReadiness, forecast: attendance, backtest, backtestMae, backtestCoveragePercent: backtestCoverage === null ? null : Math.round(backtestCoverage * 100), validationReliable, validationMessage },
    production: { readiness: productionReadiness, forecast: production },
    noShowRisk: { readiness: noShowReadiness, items: noShowRisks, overallRatePercent: Math.round(overall * 1000) / 10 },
    overrunRisk: { readiness: overrunReadiness, items: overrunRisks },
    gaps: {
      method: 'Known available dentist time in the next 14 days after subtracting breaks, blocked time and current appointments. This is calculated from the diary, not predicted.',
      totalMinutes: input.gaps.reduce((s, g) => s + g.minutes, 0),
      items: input.gaps.slice(0, 60),
    },
  }
}
