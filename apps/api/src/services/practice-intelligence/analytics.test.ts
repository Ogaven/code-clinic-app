import { describe, expect, it } from 'vitest'
import { computePracticeOverview, type PiAppointment, type PiInput } from './analytics'
import { freeIntervals, resolveDoctorDay, type DoctorScheduleInput } from './schedule'
import { computeForecasts, wilson } from './forecast'
import { buildActions, gapsFromDays, reminderDraft } from './actions'

// Synthetic fixtures only. 2026-11-30 is a Monday in Kampala (UTC+3).
const MONDAY = '2026-11-30'
const k = (day: string, clock: string) => new Date(`${day}T${clock}:00+03:00`)

const configured: DoctorScheduleInput = {
  id: 'doc-a', name: 'Dr Synthetic A', workingDays: '[1,2,3,4,5]', workingHours: '{"start":"08:00","end":"17:00"}',
  schedules: [0, 1, 2, 3, 4, 5, 6].map(d => ({
    dayOfWeek: d, isOpen: d >= 1 && d <= 5, openTime: d >= 1 && d <= 5 ? '09:00' : null, closeTime: d >= 1 && d <= 5 ? '17:00' : null,
    breaks: d >= 1 && d <= 5 ? [{ start: '13:00', end: '14:00' }] : [],
  })),
}
const profileOnly: DoctorScheduleInput = {
  id: 'doc-b', name: 'Dr Synthetic B', workingDays: '[1,3]', workingHours: '{"start":"10:00","end":"14:00"}', schedules: [],
}

let seq = 0
function appt(partial: Partial<PiAppointment> & { startAt: Date; endAt: Date }): PiAppointment {
  seq++
  return {
    id: `appt-${seq}`, patientId: `pat-${seq}`, patientName: `Synthetic Patient ${seq}`, doctorId: 'doc-a', serviceId: 'svc-clean',
    serviceName: 'Synthetic Cleaning', createdAt: new Date(partial.startAt.getTime() - 3 * 86_400_000), status: 'PENDING',
    arrivedAt: null, withProviderAt: null, departedAt: null, staffConfirmedAt: null, treatmentPlanId: null, ...partial,
  }
}

function input(overrides: Partial<PiInput>): PiInput {
  return {
    startDate: MONDAY, endDate: MONDAY, now: k(MONDAY, '20:00'), doctorId: null,
    doctors: [configured, profileOnly], appointments: [], blocks: [], specialDays: [], statusEvents: [], rescheduleEvents: [],
    production: [], pendingProductionCount: 0, productionEntryAppointmentIds: new Set(),
    goals: { weekdayProductionGoalUGX: 1_000_000, saturdayProductionGoalUGX: 500_000 }, treatmentPlans: [], ...overrides,
  }
}

describe('effective dentist schedules', () => {
  it('uses configured rows and subtracts breaks', () => {
    const day = resolveDoctorDay(configured, MONDAY, [], null)
    expect(day).toMatchObject({ open: true, source: 'CONFIGURED', availableMinutes: 7 * 60 })
  })

  it('falls back to profile hours exactly like the booking engine when no rows exist', () => {
    expect(resolveDoctorDay(profileOnly, MONDAY, [], null)).toMatchObject({ open: true, source: 'PROFILE', availableMinutes: 240 })
    expect(resolveDoctorDay(profileOnly, '2026-12-01', [], null).open).toBe(false) // Tuesday not in profile days
  })

  it('removes blocked time, detects full-day absence and honours clinic closures', () => {
    const blocked = resolveDoctorDay(configured, MONDAY, [{ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '11:00') }], null)
    expect(blocked.availableMinutes).toBe(5 * 60)
    expect(blocked.absent).toBe(false)
    const absent = resolveDoctorDay(configured, MONDAY, [{ startAt: k(MONDAY, '00:00'), endAt: k(MONDAY, '23:59') }], null)
    expect(absent).toMatchObject({ absent: true, availableMinutes: 0 })
    expect(resolveDoctorDay(configured, MONDAY, [], { type: 'DAY_OFF', openTime: null, closeTime: null })).toMatchObject({ open: false, closedBySpecialDay: true })
  })

  it('finds free intervals around bookings of any duration', () => {
    const day = resolveDoctorDay(configured, MONDAY, [], null)
    const free = freeIntervals(day, [
      { start: k(MONDAY, '09:00').getTime(), end: k(MONDAY, '09:05').getTime() }, // 5-minute review
      { start: k(MONDAY, '10:00').getTime(), end: k(MONDAY, '12:00').getTime() }, // 2-hour procedure
    ])
    const minutes = free.map(f => (f.end - f.start) / 60_000)
    expect(minutes).toEqual([55, 60, 180])
  })
})

describe('descriptive and diagnostic analytics', () => {
  it('counts attendance once, separates walk-ins and never treats 276 as a target', () => {
    const appointments = [
      appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '09:30'), status: 'DEPARTED', arrivedAt: k(MONDAY, '08:55'), withProviderAt: k(MONDAY, '09:05'), departedAt: k(MONDAY, '09:40') }),
      appt({ startAt: k(MONDAY, '10:00'), endAt: k(MONDAY, '12:00'), status: 'NO_SHOW' }),
      appt({ startAt: k(MONDAY, '14:00'), endAt: k(MONDAY, '14:20'), status: 'ARRIVED', arrivedAt: k(MONDAY, '14:00'), createdAt: k(MONDAY, '13:30') }),
      appt({ startAt: k(MONDAY, '15:00'), endAt: k(MONDAY, '15:45'), status: 'CANCELLED' }),
      appt({ startAt: k(MONDAY, '16:00'), endAt: k(MONDAY, '16:30'), status: 'CONFIRMED' }),
    ]
    const o = computePracticeOverview(input({ appointments }))
    expect(o.appointments).toMatchObject({ attended: 2, walkIns: 1, noShows: 1, cancellations: 1, unresolvedOutcomes: 1, weeklyReference: 276 })
    expect(o.appointments.attendanceRatePercent).toBeCloseTo(66.7, 1)
    expect(o.appointments.scheduledAttendanceRatePercent).toBe(50)
    // Doctor A: 420 available; doctor B (profile): 240 available.
    expect(o.capacity.availableMinutes).toBe(660)
    expect(o.capacity.profileScheduleDoctorDays).toBe(1)
    expect(o.findings.map(f => f.key)).toEqual(expect.arrayContaining(['unresolved-outcomes', 'cancellations-not-refilled']))
    const cancelled = o.findings.find(f => f.key === 'cancellations-not-refilled')!
    expect(cancelled.evidence[0].href).toMatch(/^\/scheduling\?date=2026-11-30&appointment=/)
  })

  it('never reports attendance above 100% when future appointments are already marked completed', () => {
    const appointments = [
      appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '09:30'), status: 'DEPARTED', arrivedAt: k(MONDAY, '09:00') }),
      appt({ startAt: k(MONDAY, '10:00'), endAt: k(MONDAY, '10:30'), status: 'NO_SHOW' }),
      // Data anomaly: future visits recorded as completed.
      appt({ startAt: k('2026-12-02', '09:00'), endAt: k('2026-12-02', '09:30'), status: 'COMPLETED' }),
      appt({ startAt: k('2026-12-03', '09:00'), endAt: k('2026-12-03', '09:30'), status: 'COMPLETED' }),
    ]
    const o = computePracticeOverview(input({ appointments, endDate: '2026-12-06', now: k(MONDAY, '20:00') }))
    expect(o.appointments.attendanceRatePercent).toBe(50)
    expect(o.appointments.scheduledAttendanceRatePercent).toBe(50)
    expect(o.findings.find(f => f.key === 'future-outcomes')?.evidenceCount).toBe(2)
  })

  it('measures overlapping minutes per dentist and flags same-patient duplicates', () => {
    const a = appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '10:00'), status: 'CONFIRMED' })
    const b = appt({ startAt: k(MONDAY, '09:30'), endAt: k(MONDAY, '10:30'), status: 'CONFIRMED', patientId: a.patientId })
    const other = appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '10:00'), status: 'CONFIRMED', doctorId: 'doc-b' })
    const o = computePracticeOverview(input({ appointments: [a, b, other] }))
    expect(o.overlaps).toHaveLength(1)
    expect(o.overlaps[0]).toMatchObject({ minutes: 30, samePatient: true })
    // Occupied time counts the overlap once.
    expect(o.capacity.occupiedMinutes).toBe(90 + 0) // doctor B 09:00 booking is before his 10:00 start
    expect(o.capacity.bookedOutsideAvailabilityMinutes).toBe(60)
  })

  it('reports approved production against goals and completed visits with no entry', () => {
    const done = appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '09:30'), status: 'COMPLETED', arrivedAt: k(MONDAY, '09:00') })
    const recorded = appt({ startAt: k(MONDAY, '11:00'), endAt: k(MONDAY, '11:30'), status: 'DEPARTED', arrivedAt: k(MONDAY, '11:00') })
    const o = computePracticeOverview(input({
      appointments: [done, recorded],
      production: [{ deliveredAt: k(MONDAY, '11:30'), amountUGX: 250_000, appointmentId: recorded.id, doctorId: 'doc-a', kind: 'DELIVERY' }],
      productionEntryAppointmentIds: new Set([recorded.id]),
    }))
    expect(o.production).toMatchObject({ netApprovedUGX: 250_000, periodGoalUGX: 1_000_000, goalAchievedPercent: 25, completedVisitsWithoutProduction: 1 })
    expect(o.completedWithoutProduction[0].id).toBe(done.id)
  })

  it('uses the Case Acceptance definition for treatment acceptance', () => {
    const plans = ['Planned', 'In Progress', 'Completed', 'Declined'].map((status, i) => ({
      id: `plan-${i}`, patientId: `pat-${i}`, doctorId: 'doc-a', status, value: 100_000, createdAt: k(MONDAY, '09:00'),
    }))
    expect(computePracticeOverview(input({ treatmentPlans: plans })).treatment).toMatchObject({ presented: 4, accepted: 2, declined: 1, acceptanceRatePercent: 50 })
  })

  it('measures waiting time, lateness and overruns from recorded timestamps only', () => {
    const late = appt({
      startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '09:30'), status: 'DEPARTED',
      arrivedAt: k(MONDAY, '09:20'), withProviderAt: k(MONDAY, '09:30'), departedAt: k(MONDAY, '10:30'),
    })
    const o = computePracticeOverview(input({
      appointments: [late],
      statusEvents: [{ appointmentId: late.id, from: 'WITH_PROVIDER', to: 'SESSION_COMPLETE', at: k(MONDAY, '10:15'), reason: null }],
    }))
    expect(o.flow).toMatchObject({ medianWaitMinutes: 10, lateArrivals: 1, medianProcedureMinutes: 45, overruns: 1 })
    expect(o.findings.map(f => f.key)).toEqual(expect.arrayContaining(['late-arrivals', 'procedure-overruns']))
  })

  it('scopes every figure to the selected dentist', () => {
    const appointments = [
      appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '09:30'), status: 'DEPARTED', arrivedAt: k(MONDAY, '09:00') }),
      appt({ startAt: k(MONDAY, '10:00'), endAt: k(MONDAY, '10:30'), status: 'DEPARTED', arrivedAt: k(MONDAY, '10:00'), doctorId: 'doc-b' }),
    ]
    const o = computePracticeOverview(input({ appointments, doctorId: 'doc-b' }))
    expect(o.appointments.attended).toBe(1)
    expect(o.capacity.availableMinutes).toBe(240)
    expect(o.doctors.map(d => d.doctorId)).toEqual(['doc-b'])
  })
})

describe('forecasts', () => {
  it('withholds forecasts and lists the missing evidence when history is thin', () => {
    const f = computeForecasts({ now: k(MONDAY, '08:00'), history: [], upcoming: [], events: [], productionByWeek: [], attendedVisitsByWeek: [], gaps: [] })
    expect(f.attendance.forecast).toBeNull()
    expect(f.attendance.readiness.ready).toBe(false)
    expect(f.attendance.readiness.requirements.every(r => r.need > 0)).toBe(true)
    expect(f.production.forecast).toBeNull()
    expect(f.noShowRisk.items).toEqual([])
  })

  it('forecasts attendance with an 80% range and a backtest once history is sufficient', () => {
    const now = k(MONDAY, '08:00')
    const history: PiAppointment[] = []
    for (let w = 1; w <= 10; w++) {
      for (let i = 0; i < 20; i++) {
        const start = new Date(now.getTime() - w * 7 * 86_400_000 + i * 3_600_000)
        history.push(appt({ startAt: start, endAt: new Date(start.getTime() + 30 * 60_000), status: i % 5 === 0 ? 'NO_SHOW' : 'DEPARTED', arrivedAt: i % 5 === 0 ? null : start }))
      }
    }
    const upcoming = Array.from({ length: 10 }, (_, i) => {
      const start = new Date(now.getTime() + (i + 1) * 3_600_000)
      return appt({ startAt: start, endAt: new Date(start.getTime() + 30 * 60_000), status: 'PENDING' })
    })
    const f = computeForecasts({ now, history, upcoming, events: [], productionByWeek: [], attendedVisitsByWeek: [], gaps: [] })
    expect(f.attendance.readiness.ready).toBe(true)
    expect(f.attendance.forecast!.expected).toBe(8)
    expect(f.attendance.forecast!.low).toBeLessThanOrEqual(8)
    expect(f.attendance.forecast!.high).toBeGreaterThanOrEqual(8)
    expect(f.attendance.backtest.length).toBeGreaterThan(0)
    expect(f.attendance.backtestMae).not.toBeNull()
    expect(f.attendance.validationReliable).toBe(true)
    expect(f.attendance.validationMessage).toMatch(/historical checks/i)
    expect(f.production.readiness.ready).toBe(false) // no approved production history
  })

  it('computes a Wilson interval that contains the observed rate', () => {
    const w = wilson(20, 100)
    expect(w.low).toBeLessThan(0.2)
    expect(w.high).toBeGreaterThan(0.2)
  })
})

describe('Action Centre', () => {
  const now = k(MONDAY, '08:00')
  const days = [resolveDoctorDay(configured, MONDAY, [], null)]

  it('finds open slots and proposes waitlist, treatment and recall patients without acting', () => {
    const booked = [appt({ startAt: k(MONDAY, '09:00'), endAt: k(MONDAY, '12:00'), status: 'CONFIRMED' })]
    const gaps = gapsFromDays(days, booked, new Map([['doc-a', 'Dr Synthetic A']]), now.getTime())
    expect(gaps.map(g => `${g.start}-${g.end}`)).toEqual(['12:00-13:00', '14:00-17:00'])
    const actions = buildActions({
      now, gaps, doctorDays: days, upcoming: [],
      waitlist: [{ id: 'w1', patientId: 'pat-w', patientName: 'Waitlisted Synthetic', serviceName: 'Synthetic Filling', durationMins: 45, preferredDoctorId: null, preferredDateFrom: null, preferredDateTo: null, requestedAt: now }],
      treatmentPlans: [{ id: 'tp1', patientId: 'pat-t', patientName: 'Planned Synthetic', doctorId: 'doc-a', status: 'Planned', value: 600_000, label: 'crown', createdAt: now }],
      recall: [{ patientId: 'pat-r', patientName: 'Recall Synthetic', recallStatus: 'OVERDUE_30' }],
    })
    const slot = actions.find(a => a.type === 'FILL_SLOT')!
    expect(slot.candidates!.map(c => c.source)).toEqual(['WAITLIST', 'TREATMENT_PLAN', 'RECALL'])
    expect(slot.evidenceKey).toMatch(/^[a-zA-Z0-9:_-]{1,120}$/)
    expect(actions.find(a => a.type === 'SCHEDULE_TREATMENT')).toMatchObject({ priority: 'high', valueUGX: 600_000 })
    for (const a of actions) for (const l of a.links) expect(l.href.startsWith('/')).toBe(true)
  })

  it('drafts (never sends) reminders for unconfirmed appointments and flags bookings on blocked days', () => {
    const blockedDay = [resolveDoctorDay(configured, MONDAY, [{ startAt: k(MONDAY, '00:00'), endAt: k(MONDAY, '23:59') }], null)]
    const upcoming = [{
      ...appt({ startAt: k(MONDAY, '10:00'), endAt: k(MONDAY, '10:30'), status: 'PENDING' }),
      patientFirstName: 'Synthetic', doctorName: 'Dr Synthetic A', patientPhone: null,
    }]
    const actions = buildActions({ now, gaps: [], doctorDays: blockedDay, upcoming, waitlist: [], treatmentPlans: [], recall: [] })
    const reminder = actions.find(a => a.type === 'SEND_REMINDER')
    const reschedule = actions.find(a => a.type === 'RESCHEDULE_APPOINTMENT')
    expect(reminder?.draft).toContain('Synthetic')
    expect(reminder?.title).toContain('Monday 30 November at 10:00')
    expect(reminder?.title).not.toContain(MONDAY)
    expect(reschedule?.detail).toContain('blocked')
    expect(reschedule?.title).toContain('Monday 30 November at 10:00')
    expect(reschedule?.title).not.toContain(MONDAY)
  })

  it('writes a plain reminder in Kampala time', () => {
    expect(reminderDraft({ patientFirstName: 'Ada', doctorName: 'Dr Synthetic A', serviceName: 'Cleaning', startAt: k(MONDAY, '10:30') }))
      .toContain('Monday 30 November at 10:30')
  })
})
