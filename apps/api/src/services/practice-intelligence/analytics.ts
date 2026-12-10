import { mergeIntervals, type TimeInterval } from '../../utils/practice-capacity-metrics'
import {
  isAttended, isCancelled, isNoShow, isRescheduled, isUnresolvedPast, isWalkIn, lifecycleStage, occupiesTime,
  LIFECYCLE_ORDER, type LifecycleStage,
} from './lifecycle'
import { freeIntervals, kampalaDays, resolveDoctorDay, weekdayOf, type DoctorDay, type DoctorScheduleInput } from './schedule'

/**
 * Deterministic Practice Intelligence analytics. Every figure is calculated
 * from stored records; nothing is estimated with a language model. Each
 * diagnostic finding carries the records that support it.
 */
export type PiAppointment = {
  id: string
  patientId: string
  patientName: string
  doctorId: string
  serviceId: string
  serviceName: string
  startAt: Date
  endAt: Date
  createdAt: Date
  status: string
  arrivedAt: Date | null
  withProviderAt: Date | null
  departedAt: Date | null
  staffConfirmedAt: Date | null
  treatmentPlanId: string | null
}

export type PiStatusEvent = { appointmentId: string; to: string; from: string | null; at: Date; reason: string | null }

export type PiInput = {
  startDate: string
  endDate: string
  now: Date
  doctorId: string | null
  doctors: DoctorScheduleInput[]
  appointments: PiAppointment[]
  blocks: Array<{ doctorId: string; startAt: Date; endAt: Date; reason: string | null }>
  specialDays: Array<{ day: string; type: string; openTime: string | null; closeTime: string | null }>
  statusEvents: PiStatusEvent[]
  rescheduleEvents: Array<{ appointmentId: string; at: Date }>
  production: Array<{ deliveredAt: Date; amountUGX: number; appointmentId: string | null; doctorId: string | null; kind: string }>
  pendingProductionCount: number
  productionEntryAppointmentIds: Set<string>
  goals: { weekdayProductionGoalUGX: number | null; saturdayProductionGoalUGX: number | null }
  /** Business goal per day from approved Business Goals versions (overrides and closures applied). Takes precedence over goals. */
  dayGoals?: Map<string, number | null>
  treatmentPlans: Array<{ id: string; patientId: string; doctorId: string | null; status: string; value: number; createdAt: Date }>
}

export type EvidenceRecord = { kind: 'appointment' | 'patient' | 'doctor' | 'day'; id: string; label: string; href: string }
export type Finding = {
  key: string
  category: 'capacity' | 'attendance' | 'production' | 'treatment' | 'scheduling' | 'data'
  severity: 'info' | 'warning' | 'critical'
  title: string
  detail: string
  metric: string
  evidence: EvidenceRecord[]
  evidenceCount: number
  action: { label: string; href: string } | null
}

export const WEEKLY_APPOINTMENT_REFERENCE = 276
export const LATE_ARRIVAL_MINUTES = 10
export const OVERRUN_MINUTES = 10
const MAX_EVIDENCE = 25

export function kampalaDayOf(date: Date): string {
  return new Date(date.getTime() + 3 * 3_600_000).toISOString().slice(0, 10)
}

const minutesBetween = (a: Date, b: Date) => (b.getTime() - a.getTime()) / 60_000
const pct = (n: number, d: number) => (d > 0 ? Math.round((1000 * n) / d) / 10 : null)

export function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function apptEvidence(a: PiAppointment, note = ''): EvidenceRecord {
  const day = kampalaDayOf(a.startAt)
  const time = new Date(a.startAt.getTime() + 3 * 3_600_000).toISOString().slice(11, 16)
  return {
    kind: 'appointment', id: a.id,
    label: `${day} ${time} · ${a.patientName} · ${a.serviceName}${note ? ` · ${note}` : ''}`,
    href: `/scheduling?date=${day}&appointment=${encodeURIComponent(a.id)}`,
  }
}

function dayGoal(day: string, goals: PiInput['goals']): number | null {
  const weekday = weekdayOf(day)
  if (weekday === 0) return 0
  return weekday === 6 ? goals.saturdayProductionGoalUGX : goals.weekdayProductionGoalUGX
}

/** Actual chair time: seated until session completion (or checkout when no completion event exists). */
export function actualProcedureMinutes(a: PiAppointment, events: PiStatusEvent[]): number | null {
  if (!a.withProviderAt) return null
  const completion = events
    .filter(e => e.appointmentId === a.id && ['SESSION_COMPLETE', 'READY_CHECKOUT', 'CHECKOUT', 'COMPLETED'].includes(e.to))
    .sort((x, y) => x.at.getTime() - y.at.getTime())[0]?.at ?? a.departedAt
  if (!completion) return null
  const minutes = minutesBetween(a.withProviderAt, completion)
  return minutes > 0 && minutes < 8 * 60 ? Math.round(minutes) : null
}

export function computePracticeOverview(input: PiInput) {
  const days = kampalaDays(input.startDate, input.endDate)
  const rangeStart = Date.parse(input.startDate + 'T00:00:00+03:00')
  const rangeEnd = Date.parse(input.endDate + 'T00:00:00+03:00') + 86_400_000
  const doctors = input.doctorId ? input.doctors.filter(d => d.id === input.doctorId) : input.doctors
  const doctorName = new Map(input.doctors.map(d => [d.id, d.name]))
  const appts = input.appointments.filter(a => (!input.doctorId || a.doctorId === input.doctorId) && lifecycleStage(a.status) !== 'IMPORTED')
  const now = input.now
  const eventsByAppt = new Map<string, PiStatusEvent[]>()
  for (const e of input.statusEvents) eventsByAppt.set(e.appointmentId, [...(eventsByAppt.get(e.appointmentId) ?? []), e])

  // ── Availability ─────────────────────────────────────────────────────────
  const doctorDays: DoctorDay[] = []
  for (const day of days) {
    const special = input.specialDays.find(s => s.day === day) ?? null
    for (const doctor of doctors) {
      doctorDays.push(resolveDoctorDay(doctor, day, input.blocks.filter(b => b.doctorId === doctor.id), special))
    }
  }
  const liveIntervalsByDoctorDay = new Map<string, TimeInterval[]>()
  for (const a of appts) {
    if (!occupiesTime(a.status)) continue
    const key = `${a.doctorId}|${kampalaDayOf(a.startAt)}`
    liveIntervalsByDoctorDay.set(key, [...(liveIntervalsByDoctorDay.get(key) ?? []), { start: a.startAt.getTime(), end: a.endAt.getTime() }])
  }
  let availableMinutes = 0
  let occupiedMinutes = 0
  let bookedOutsideMinutes = 0
  const perDoctor = new Map<string, { available: number; occupied: number; openDays: number; absentDays: number; profileDays: number }>()
  const perDay = new Map<string, { available: number; occupied: number; free: number }>()
  for (const dd of doctorDays) {
    const bookings = mergeIntervals(liveIntervalsByDoctorDay.get(`${dd.doctorId}|${dd.day}`) ?? [])
    const bookedTotal = bookings.reduce((s, b) => s + (b.end - b.start) / 60_000, 0)
    let occupied = 0
    if (dd.open && dd.shift) {
      const free = freeIntervals(dd, bookings).reduce((s, f) => s + (f.end - f.start) / 60_000, 0)
      occupied = Math.max(0, dd.availableMinutes - free)
    }
    bookedOutsideMinutes += Math.max(0, bookedTotal - occupied)
    availableMinutes += dd.availableMinutes
    occupiedMinutes += occupied
    const d = perDoctor.get(dd.doctorId) ?? { available: 0, occupied: 0, openDays: 0, absentDays: 0, profileDays: 0 }
    d.available += dd.availableMinutes
    d.occupied += occupied
    if (dd.open) d.openDays++
    if (dd.absent) d.absentDays++
    if (dd.open && dd.source === 'PROFILE') d.profileDays++
    perDoctor.set(dd.doctorId, d)
    const pd = perDay.get(dd.day) ?? { available: 0, occupied: 0, free: 0 }
    pd.available += dd.availableMinutes
    pd.occupied += occupied
    pd.free += Math.max(0, dd.availableMinutes - occupied)
    perDay.set(dd.day, pd)
  }

  // ── Appointment outcomes ─────────────────────────────────────────────────
  const stageCounts = Object.fromEntries(LIFECYCLE_ORDER.map(s => [s, 0])) as Record<LifecycleStage, number>
  const rescheduledIds = new Set<string>()
  let booked = 0, attended = 0, walkIns = 0, noShows = 0, cancellations = 0, lateCancellations = 0, rescheduled = 0
  let pastEligible = 0, pastEligibleScheduled = 0, attendedScheduled = 0, unresolved = 0
  // Rates use one population: appointments that have started, with a recorded outcome.
  let attendedPast = 0, attendedScheduledPast = 0
  const noShowList: PiAppointment[] = [], unresolvedList: PiAppointment[] = [], lateList: PiAppointment[] = []
  const unconfirmedNoShow: PiAppointment[] = []
  let confirmedResolved = 0, confirmedNoShow = 0, unconfirmedResolved = 0, unconfirmedNoShowCount = 0
  const waits: number[] = [], lateness: number[] = []
  const overruns: Array<{ a: PiAppointment; actual: number; scheduled: number }> = []
  const durations: Array<{ actual: number; scheduled: number; doctorId: string }> = []
  const cancelledNotRefilled: PiAppointment[] = []
  const attendedByDay = new Map<string, number>()
  for (const a of appts) {
    const stage = lifecycleStage(a.status)
    if (stage in stageCounts) stageCounts[stage]++
    const walkIn = isWalkIn(a)
    if (!walkIn) booked++
    const events = eventsByAppt.get(a.id) ?? []
    if (isCancelled(a.status)) {
      cancellations++
      const cancelledAt = events.filter(e => e.to === 'CANCELLED').at(-1)?.at
      if (cancelledAt && a.startAt.getTime() - cancelledAt.getTime() < 24 * 3_600_000) lateCancellations++
      if (a.startAt.getTime() < now.getTime()) {
        const sameDoctor = appts.some(o => o.id !== a.id && o.doctorId === a.doctorId && occupiesTime(o.status) &&
          o.startAt < a.endAt && o.endAt > a.startAt)
        if (!sameDoctor) cancelledNotRefilled.push(a)
      }
      continue
    }
    if (isRescheduled(a.status)) { rescheduledIds.add(a.id); continue }
    const attendedNow = isAttended(a.status, a.arrivedAt)
    if (a.startAt.getTime() <= now.getTime()) {
      if (isNoShow(a.status) || attendedNow) {
        pastEligible++
        if (!walkIn) pastEligibleScheduled++
        if (attendedNow) { attendedPast++; if (!walkIn) attendedScheduledPast++ }
        const confirmed = Boolean(a.staffConfirmedAt) || events.some(e => e.to === 'CONFIRMED') || a.status === 'CONFIRMED'
        if (!walkIn) {
          if (confirmed) { confirmedResolved++; if (isNoShow(a.status)) confirmedNoShow++ }
          else { unconfirmedResolved++; if (isNoShow(a.status)) { unconfirmedNoShowCount++; unconfirmedNoShow.push(a) } }
        }
      } else if (isUnresolvedPast(a, now)) {
        unresolved++
        unresolvedList.push(a)
      }
    }
    if (isNoShow(a.status)) { noShows++; noShowList.push(a); continue }
    if (attendedNow) {
      attended++
      if (walkIn) walkIns++
      else attendedScheduled++
      const day = kampalaDayOf(a.startAt)
      attendedByDay.set(day, (attendedByDay.get(day) ?? 0) + 1)
      if (a.arrivedAt) {
        const late = minutesBetween(a.startAt, a.arrivedAt)
        if (!walkIn) {
          lateness.push(late)
          if (late > LATE_ARRIVAL_MINUTES) lateList.push(a)
        }
        if (a.withProviderAt) {
          const wait = minutesBetween(a.arrivedAt, a.withProviderAt)
          if (wait >= 0 && wait <= 240) waits.push(Math.round(wait))
        }
      }
      const actual = actualProcedureMinutes(a, events)
      if (actual !== null) {
        const scheduled = Math.round(minutesBetween(a.startAt, a.endAt))
        durations.push({ actual, scheduled, doctorId: a.doctorId })
        if (actual > scheduled + OVERRUN_MINUTES) overruns.push({ a, actual, scheduled })
      }
    }
  }
  // An appointment moved to a new time stays live; count each one once.
  const apptIds = new Set(appts.map(a => a.id))
  for (const e of input.rescheduleEvents) if (apptIds.has(e.appointmentId)) rescheduledIds.add(e.appointmentId)
  rescheduled = rescheduledIds.size

  // ── Overlapping bookings (same dentist) ──────────────────────────────────
  const overlaps: Array<{ a: PiAppointment; b: PiAppointment; minutes: number; samePatient: boolean }> = []
  const live = appts.filter(a => occupiesTime(a.status)).sort((x, y) => x.startAt.getTime() - y.startAt.getTime())
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length && live[j].startAt < live[i].endAt; j++) {
      if (live[j].doctorId !== live[i].doctorId) continue
      const minutes = Math.round(minutesBetween(live[j].startAt, live[i].endAt < live[j].endAt ? live[i].endAt : live[j].endAt))
      if (minutes > 0) overlaps.push({ a: live[i], b: live[j], minutes, samePatient: live[i].patientId === live[j].patientId })
    }
  }

  // ── Production ───────────────────────────────────────────────────────────
  const production = input.production.filter(p => !input.doctorId || p.doctorId === input.doctorId)
  const productionByDay = new Map<string, number>()
  for (const p of production) {
    const day = kampalaDayOf(p.deliveredAt)
    productionByDay.set(day, (productionByDay.get(day) ?? 0) + p.amountUGX)
  }
  const netProduction = production.reduce((s, p) => s + p.amountUGX, 0)
  const goalDays = days.map(day => ({ day, goal: input.dayGoals ? input.dayGoals.get(day) ?? null : dayGoal(day, input.goals), actual: productionByDay.get(day) ?? 0 }))
  const goalsConfigured = input.dayGoals
    ? goalDays.some(d => d.goal !== null)
    : input.goals.weekdayProductionGoalUGX !== null && input.goals.saturdayProductionGoalUGX !== null
  const periodGoal = goalsConfigured ? goalDays.reduce((s, d) => s + (d.goal ?? 0), 0) : null
  const completedVisits = appts.filter(a => ['COMPLETED', 'CHECKED_OUT'].includes(lifecycleStage(a.status)))
  const completedWithoutProduction = completedVisits.filter(a => !input.productionEntryAppointmentIds.has(a.id))

  // ── Treatment acceptance (same definition as Case Acceptance) ───────────
  const plans = input.treatmentPlans.filter(p => !input.doctorId || p.doctorId === input.doctorId)
  const accepted = plans.filter(p => p.status === 'In Progress' || p.status === 'Completed')
  const declined = plans.filter(p => p.status === 'Declined')
  // Share of all presented value (declined plans stay in the denominator).
  const presentedValue = plans.reduce((s, p) => s + p.value, 0)
  const acceptedValue = accepted.reduce((s, p) => s + p.value, 0)

  // ── Weekly reference (276 is a reference, never a target) ───────────────
  const weeks = days.length / 7
  const bookedPerWeek = weeks > 0 ? Math.round((booked + walkIns) / weeks) : 0

  // ── Findings ─────────────────────────────────────────────────────────────
  const findings: Finding[] = []
  const unusedMinutes = Math.max(0, availableMinutes - occupiedMinutes)
  const pastDays = days.filter(day => Date.parse(day + 'T00:00:00+03:00') < now.getTime())
  if (availableMinutes > 0) {
    const util = occupiedMinutes / availableMinutes
    const emptiest = [...perDay.entries()].filter(([day]) => pastDays.includes(day))
      .sort((a, b) => b[1].free - a[1].free).slice(0, 5)
    if (util < 0.7 && emptiest.length) {
      findings.push({
        key: 'unfilled-time', category: 'capacity', severity: util < 0.5 ? 'critical' : 'warning',
        title: 'Unfilled clinical time',
        detail: `${Math.round(unusedMinutes / 60)} of ${Math.round(availableMinutes / 60)} available dentist hours had no booking. The emptiest days are listed.`,
        metric: `${Math.round(util * 100)}% occupied`,
        evidence: emptiest.map(([day, v]) => ({ kind: 'day', id: day, label: `${day}: ${Math.round(v.free / 60 * 10) / 10} h free`, href: `/scheduling?date=${day}` })),
        evidenceCount: emptiest.length,
        action: { label: 'Open Action Centre', href: '#actions' },
      })
    }
  }
  const absences = doctorDays.filter(dd => dd.absent)
  if (absences.length) {
    findings.push({
      key: 'dentist-absences', category: 'capacity', severity: 'info',
      title: 'Dentist days removed by blocked time',
      detail: 'These scheduled working days were fully blocked (leave, training or absence) and contributed no clinical capacity.',
      metric: `${absences.length} dentist-days`,
      evidence: absences.slice(0, MAX_EVIDENCE).map(dd => {
        const reason = input.blocks.find(b => b.doctorId === dd.doctorId && kampalaDayOf(b.startAt) <= dd.day && kampalaDayOf(b.endAt) >= dd.day)?.reason
        return { kind: 'doctor', id: dd.doctorId, label: `${dd.day} · ${doctorName.get(dd.doctorId) ?? 'Dentist'}${reason ? ` · ${reason}` : ''}`, href: `/scheduling?date=${dd.day}` }
      }),
      evidenceCount: absences.length, action: null,
    })
  }
  if (cancelledNotRefilled.length) {
    findings.push({
      key: 'cancellations-not-refilled', category: 'capacity', severity: cancelledNotRefilled.length >= 5 ? 'warning' : 'info',
      title: 'Cancelled time that was not refilled',
      detail: 'No other booking for the same dentist took any of these cancelled slots.',
      metric: `${cancelledNotRefilled.length} slots · ${Math.round(cancelledNotRefilled.reduce((s, a) => s + minutesBetween(a.startAt, a.endAt), 0))} min`,
      evidence: cancelledNotRefilled.slice(0, MAX_EVIDENCE).map(a => apptEvidence(a)),
      evidenceCount: cancelledNotRefilled.length,
      action: { label: 'Review the waitlist', href: '/waitlist' },
    })
  }
  if (overruns.length) {
    findings.push({
      key: 'procedure-overruns', category: 'scheduling', severity: overruns.length / Math.max(1, durations.length) > 0.3 ? 'warning' : 'info',
      title: 'Procedures that ran over their booked time',
      detail: `Measured from seating to session completion, ${overruns.length} of ${durations.length} timed visits ran more than ${OVERRUN_MINUTES} minutes over.`,
      metric: `${pct(overruns.length, durations.length)}% of timed visits`,
      evidence: overruns.slice(0, MAX_EVIDENCE).map(o => apptEvidence(o.a, `${o.actual} min vs ${o.scheduled} booked`)),
      evidenceCount: overruns.length,
      action: { label: 'Review service durations', href: '/scheduling' },
    })
  }
  if (unconfirmedResolved >= 5 && confirmedResolved >= 5) {
    const unconfirmedRate = unconfirmedNoShowCount / unconfirmedResolved
    const confirmedRate = confirmedNoShow / confirmedResolved
    if (unconfirmedRate > confirmedRate) {
      findings.push({
        key: 'unconfirmed-no-shows', category: 'attendance', severity: unconfirmedRate - confirmedRate > 0.1 ? 'warning' : 'info',
        title: 'Unconfirmed appointments missed more often',
        detail: `No-show rate was ${Math.round(unconfirmedRate * 100)}% for unconfirmed appointments and ${Math.round(confirmedRate * 100)}% for confirmed ones. This is an association in this period, not proof of cause.`,
        metric: `${unconfirmedNoShowCount} unconfirmed no-shows`,
        evidence: unconfirmedNoShow.slice(0, MAX_EVIDENCE).map(a => apptEvidence(a, 'unconfirmed no-show')),
        evidenceCount: unconfirmedNoShow.length,
        action: { label: 'Prepare reminders', href: '#actions' },
      })
    }
  }
  if (lateList.length) {
    findings.push({
      key: 'late-arrivals', category: 'attendance', severity: lateList.length / Math.max(1, lateness.length) > 0.25 ? 'warning' : 'info',
      title: 'Late arrivals',
      detail: `${lateList.length} of ${lateness.length} scheduled patients arrived more than ${LATE_ARRIVAL_MINUTES} minutes after their start time.`,
      metric: `median ${Math.round(median(lateness) ?? 0)} min`,
      evidence: lateList.slice(0, MAX_EVIDENCE).map(a => apptEvidence(a, `${Math.round(minutesBetween(a.startAt, a.arrivedAt!))} min late`)),
      evidenceCount: lateList.length, action: null,
    })
  }
  if (plans.length >= 5 && accepted.length / plans.length < 0.5) {
    const open = plans.filter(p => p.status === 'Planned' || p.status === 'Declined')
    findings.push({
      key: 'low-acceptance', category: 'treatment', severity: 'warning',
      title: 'Low treatment acceptance',
      detail: `${accepted.length} of ${plans.length} treatment plans presented in this period are in progress or completed.`,
      metric: `${Math.round((accepted.length / plans.length) * 100)}% of plans`,
      evidence: open.slice(0, MAX_EVIDENCE).map(p => ({ kind: 'patient', id: p.patientId, label: `Plan ${p.status} · UGX ${p.value.toLocaleString()}`, href: `/patients/${p.patientId}?tab=treatment` })),
      evidenceCount: open.length,
      action: { label: 'Open treatment pipeline', href: '/treatment-pipeline' },
    })
  }
  if (overlaps.length) {
    const minutes = overlaps.reduce((s, o) => s + o.minutes, 0)
    const dup = overlaps.filter(o => o.samePatient).length
    findings.push({
      key: 'overlapping-bookings', category: 'scheduling', severity: 'warning',
      title: 'Overlapping bookings for the same dentist',
      detail: `${overlaps.length} pairs overlap by ${minutes} minutes in total${dup ? `; ${dup} pairs are the same patient booked twice` : ''}.`,
      metric: `${minutes} min`,
      evidence: overlaps.slice(0, MAX_EVIDENCE).map(o => apptEvidence(o.b, `overlaps ${o.minutes} min${o.samePatient ? ' · same patient' : ''}`)),
      evidenceCount: overlaps.length,
      action: { label: 'Open Data Quality', href: '#data-quality' },
    })
  }
  if (unresolved) {
    findings.push({
      key: 'unresolved-outcomes', category: 'data', severity: 'warning',
      title: 'Past appointments with no recorded outcome',
      detail: 'These appointments ended without arrival, no-show or cancellation being recorded, so attendance cannot be measured for them.',
      metric: `${unresolved} appointments`,
      evidence: unresolvedList.slice(0, MAX_EVIDENCE).map(a => apptEvidence(a)),
      evidenceCount: unresolved,
      action: { label: 'Open Data Quality', href: '#data-quality' },
    })
  }
  const futureOutcomes = appts.filter(a => a.startAt.getTime() > now.getTime() && isAttended(a.status, a.arrivedAt))
  if (futureOutcomes.length) {
    findings.push({
      key: 'future-outcomes', category: 'data', severity: 'warning',
      title: 'Visits marked attended before they happened',
      detail: 'These appointments have not started yet but already show an attended or completed status. They are excluded from attendance rates until corrected.',
      metric: `${futureOutcomes.length} appointments`,
      evidence: futureOutcomes.slice(0, MAX_EVIDENCE).map(a => apptEvidence(a)),
      evidenceCount: futureOutcomes.length,
      action: { label: 'Review in the calendar', href: `/scheduling?date=${kampalaDayOf(futureOutcomes[0].startAt)}` },
    })
  }
  if (completedVisits.length && netProduction === 0) {
    findings.push({
      key: 'production-not-recorded', category: 'production', severity: 'critical',
      title: 'Completed visits missing treatment values',
      detail: `${completedWithoutProduction.length} completed visits do not yet have a completed treatment record, so treatment-value goals cannot be measured reliably.`,
      metric: `${input.pendingProductionCount} incomplete treatment records`,
      evidence: completedWithoutProduction.slice(0, MAX_EVIDENCE).map(a => apptEvidence(a)),
      evidenceCount: completedWithoutProduction.length,
      action: { label: 'Review treatment records', href: '#data-quality' },
    })
  }
  const severityRank = { critical: 0, warning: 1, info: 2 }
  findings.sort((a, b) => severityRank[a.severity] - severityRank[b.severity])

  const doctorRows = doctors.map(d => {
    const v = perDoctor.get(d.id) ?? { available: 0, occupied: 0, openDays: 0, absentDays: 0, profileDays: 0 }
    const theirs = appts.filter(a => a.doctorId === d.id)
    const timed = durations.filter(x => x.doctorId === d.id)
    const theirPlans = plans.filter(p => p.doctorId === d.id)
    const theirAccepted = theirPlans.filter(p => p.status === 'In Progress' || p.status === 'Completed').length
    const pastResolved = theirs.filter(a => a.startAt.getTime() <= now.getTime() && (isNoShow(a.status) || isAttended(a.status, a.arrivedAt)))
    const productionUGX = production.filter(p => p.doctorId === d.id).reduce((s, p) => s + p.amountUGX, 0)
    const bookedMinutes = Math.round(mergeIntervals(theirs.filter(a => occupiesTime(a.status)).map(a => ({ start: a.startAt.getTime(), end: a.endAt.getTime() })))
      .reduce((s, i) => s + (i.end - i.start) / 60_000, 0))
    return {
      bookedMinutes,
      measuredTreatmentMinutes: timed.reduce((s, x) => s + x.actual, 0),
      timedVisits: timed.length,
      medianProcedureMinutes: median(timed.map(x => x.actual)),
      medianBookedMinutes: median(timed.map(x => x.scheduled)),
      overruns: timed.filter(x => x.actual > x.scheduled + OVERRUN_MINUTES).length,
      attendanceRatePercent: pct(pastResolved.filter(a => isAttended(a.status, a.arrivedAt)).length, pastResolved.length),
      plansPresented: theirPlans.length,
      plansAccepted: theirAccepted,
      acceptanceRatePercent: pct(theirAccepted, theirPlans.length),
      // Capacity-adjusted: production per available hour, so absences and part-time schedules are not penalised.
      productionPerAvailableHourUGX: v.available > 0 ? Math.round(productionUGX / (v.available / 60)) : null,
      doctorId: d.id, name: d.name,
      availableMinutes: v.available, occupiedMinutes: Math.round(v.occupied),
      utilizationPercent: pct(v.occupied, v.available),
      openDays: v.openDays, absentDays: v.absentDays, profileScheduleDays: v.profileDays,
      attended: theirs.filter(a => isAttended(a.status, a.arrivedAt)).length,
      noShows: theirs.filter(a => isNoShow(a.status)).length,
      cancellations: theirs.filter(a => isCancelled(a.status)).length,
      productionUGX,
    }
  })

  return {
    range: { startDate: input.startDate, endDate: input.endDate, days: days.length, doctorId: input.doctorId },
    appointments: {
      booked, attended, walkIns, noShows, cancellations, lateCancellations, rescheduled, unresolvedOutcomes: unresolved,
      attendanceRatePercent: pct(attendedPast, pastEligible),
      scheduledAttendanceRatePercent: pct(attendedScheduledPast, pastEligibleScheduled),
      noShowRatePercent: pct(noShows, pastEligible),
      cancellationRatePercent: pct(cancellations, appts.length),
      stageCounts,
      bookedPerWeek,
      weeklyReference: WEEKLY_APPOINTMENT_REFERENCE,
      confirmation: { confirmedResolved, confirmedNoShow, unconfirmedResolved, unconfirmedNoShow: unconfirmedNoShowCount },
    },
    capacity: {
      availableMinutes, occupiedMinutes: Math.round(occupiedMinutes), unusedMinutes: Math.round(unusedMinutes),
      bookedOutsideAvailabilityMinutes: Math.round(bookedOutsideMinutes),
      utilizationPercent: pct(occupiedMinutes, availableMinutes),
      absentDoctorDays: absences.length,
      profileScheduleDoctorDays: doctorDays.filter(d => d.open && d.source === 'PROFILE').length,
      byDay: days.map(day => ({
        day,
        availableMinutes: perDay.get(day)?.available ?? 0,
        occupiedMinutes: Math.round(perDay.get(day)?.occupied ?? 0),
        attended: attendedByDay.get(day) ?? 0,
      })),
    },
    flow: {
      medianWaitMinutes: median(waits), waitSamples: waits.length,
      medianLatenessMinutes: lateness.length ? Math.round(median(lateness)!) : null, lateArrivals: lateList.length, arrivalSamples: lateness.length,
      medianProcedureMinutes: median(durations.map(d => d.actual)), procedureSamples: durations.length,
      // Measured chair time (seated → session complete) only for visits where both were recorded.
      treatedMinutes: durations.reduce((sum, d) => sum + d.actual, 0),
      medianScheduledMinutes: median(durations.map(d => d.scheduled)), overruns: overruns.length,
    },
    production: {
      netApprovedUGX: netProduction,
      periodGoalUGX: periodGoal,
      goalAchievedPercent: periodGoal ? pct(netProduction, periodGoal) : null,
      goalsConfigured,
      pendingApprovalCount: input.pendingProductionCount,
      completedVisits: completedVisits.length,
      completedVisitsWithoutProduction: completedWithoutProduction.length,
      byDay: goalDays,
    },
    treatment: {
      presented: plans.length, accepted: accepted.length, declined: declined.length,
      presentedValueUGX: presentedValue, acceptedValueUGX: acceptedValue,
      // Same definition as the Case Acceptance report: accepted plans / presented plans.
      acceptanceRatePercent: pct(accepted.length, plans.length),
      acceptedValuePercent: pct(acceptedValue, presentedValue),
    },
    doctors: doctorRows,
    findings,
    overlaps: overlaps.slice(0, 200).map(o => ({
      doctorId: o.a.doctorId, minutes: o.minutes, samePatient: o.samePatient,
      first: apptEvidence(o.a), second: apptEvidence(o.b),
    })),
    unresolved: unresolvedList.slice(0, 200).map(a => apptEvidence(a)),
    completedWithoutProduction: completedWithoutProduction.slice(0, 200).map(a => ({
      ...apptEvidence(a), patientId: a.patientId, deliveredAt: (a.departedAt ?? a.endAt).toISOString(),
    })),
    generatedAt: now.toISOString(),
    rangeInstants: { start: new Date(rangeStart).toISOString(), end: new Date(rangeEnd).toISOString() },
  }
}

export type PracticeOverview = ReturnType<typeof computePracticeOverview>
