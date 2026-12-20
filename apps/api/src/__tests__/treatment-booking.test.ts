import { describe, expect, it } from 'vitest'
import {
  recordedAcceptances, treatmentBookingEligibility, treatmentBookingMetrics, treatmentSchedulingState, treatmentVisitSummary,
  hasAccountableSchedulingTask, recordedProcedureValue, summarizeTreatmentSchedulingQueue,
} from '../utils/treatment-booking'

const accepted = { status: 'Planned', patientDecision: 'Accepted', clinicalReviewRequired: false }

describe('treatment booking eligibility', () => {
  it('allows an explicitly accepted active procedure', () => {
    expect(treatmentBookingEligibility(accepted, false)).toBe('eligible')
    expect(treatmentBookingEligibility({ ...accepted, status: 'In Progress' }, false)).toBe('eligible')
  })
  it('does not infer acceptance from missing or unresolved decisions', () => {
    for (const patientDecision of [null, 'Undecided', 'Deferred', 'Declined', 'unknown']) {
      expect(treatmentBookingEligibility({ ...accepted, patientDecision }, false)).toBe('not-accepted')
    }
  })
  it('requires clarification of partial acceptance', () => {
    expect(treatmentBookingEligibility({ ...accepted, patientDecision: 'Partially Accepted' }, false)).toBe('scope-required')
  })
  it('preserves clinical and historical review holds', () => {
    expect(treatmentBookingEligibility({ ...accepted, clinicalReviewRequired: true }, false)).toBe('review-required')
    expect(treatmentBookingEligibility(accepted, true)).toBe('review-required')
  })
  it('excludes inactive plans even when previously accepted', () => {
    for (const status of ['Completed', 'Cancelled', 'Declined', 'On Hold']) {
      expect(treatmentBookingEligibility({ ...accepted, status }, false)).toBe('inactive')
    }
  })
})

const now = new Date('2026-12-10T09:00:00Z')
const visit = (id: string, status: string, startIso: string, minutes = 60) => {
  const startAt = new Date(startIso)
  return { id, status, startAt, endAt: new Date(startAt.getTime() + minutes * 60_000) }
}
const plan = { ...accepted, doctorId: 'doctor-1' }

describe('treatment scheduling worklist state', () => {
  it('puts an accepted, unbooked procedure on the worklist', () => {
    expect(treatmentSchedulingState(plan, false, [], now)).toBe('ready-to-book')
  })
  it('marks an upcoming linked visit as scheduled', () => {
    expect(treatmentSchedulingState(plan, false, [visit('a', 'CONFIRMED', '2026-12-12T07:00:00Z')], now)).toBe('scheduled')
  })
  it('returns a cancelled, no-show or rescheduled-away visit to the worklist', () => {
    for (const status of ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW']) {
      expect(treatmentSchedulingState(plan, false, [visit('a', status, '2026-12-12T07:00:00Z')], now)).toBe('ready-to-book')
    }
  })
  it('asks for the next visit after an attended visit when the procedure is still open', () => {
    expect(treatmentSchedulingState(plan, false, [visit('a', 'COMPLETED', '2026-12-01T07:00:00Z')], now)).toBe('next-visit')
    expect(treatmentSchedulingState(plan, false, [
      visit('a', 'COMPLETED', '2026-12-01T07:00:00Z'), visit('b', 'PENDING', '2026-12-15T07:00:00Z'),
    ], now)).toBe('scheduled')
  })
  it('does not rebook while a past visit has no recorded outcome', () => {
    expect(treatmentSchedulingState(plan, false, [visit('a', 'PENDING', '2026-12-09T07:00:00Z')], now)).toBe('outcome-pending')
  })
  it('treats a patient currently in the clinic as scheduled', () => {
    expect(treatmentSchedulingState(plan, false, [visit('a', 'WITH_PROVIDER', '2026-12-10T06:00:00Z')], now)).toBe('scheduled')
  })
  it('never books without a recorded presenting dentist and keeps clinical holds', () => {
    expect(treatmentSchedulingState({ ...plan, doctorId: null }, false, [], now)).toBe('dentist-required')
    expect(treatmentSchedulingState({ ...plan, clinicalReviewRequired: true }, false, [], now)).toBe('review-required')
    expect(treatmentSchedulingState({ ...plan, patientDecision: 'Partially Accepted' }, false, [], now)).toBe('scope-required')
    expect(treatmentSchedulingState(plan, true, [], now)).toBe('review-required')
  })
  it('counts sequence visits', () => {
    const summary = treatmentVisitSummary([
      visit('a', 'DEPARTED', '2026-11-20T07:00:00Z'), visit('b', 'COMPLETED', '2026-12-01T07:00:00Z'),
      visit('c', 'CANCELLED', '2026-12-05T07:00:00Z'), visit('d', 'CONFIRMED', '2026-12-20T07:00:00Z'),
    ], now)
    expect(summary.attendedCount).toBe(2)
    expect(summary.upcoming.map(v => v.id)).toEqual(['d'])
    expect(summary.unrecordedCount).toBe(0)
  })
})

const at = (iso: string) => new Date(iso)
const decision = (planId: string, iso: string, from: string | null, to: string | null, eventType = 'COORDINATION_UPDATED') => ({
  treatmentPlanId: planId, eventType, createdAt: at(iso), previousValues: { patientDecision: from }, newValues: { patientDecision: to },
})

describe('recorded acceptance evidence', () => {
  it('uses the first recorded change to Accepted, including clarified partial acceptance', () => {
    const acceptances = recordedAcceptances([
      decision('p1', '2026-12-02T08:00:00Z', 'Undecided', 'Accepted'),
      decision('p1', '2026-12-03T08:00:00Z', 'Accepted', 'Accepted'),
      decision('p2', '2026-12-01T08:00:00Z', null, 'Partially Accepted'),
      decision('p2', '2026-12-04T08:00:00Z', 'Partially Accepted', 'Accepted'),
      decision('p3', '2026-12-04T08:00:00Z', null, 'Declined'),
      { treatmentPlanId: 'p4', eventType: 'FOLLOW_UP_COMPLETED', createdAt: at('2026-12-04T08:00:00Z'), previousValues: null, newValues: { patientDecision: 'Accepted' } },
    ])
    expect([...acceptances.keys()].sort()).toEqual(['p1', 'p2'])
    expect(acceptances.get('p1')!.toISOString()).toBe('2026-12-02T08:00:00.000Z')
    expect(acceptances.get('p2')!.toISOString()).toBe('2026-12-04T08:00:00.000Z')
  })
  it('ignores events without a decision change', () => {
    expect(recordedAcceptances([{ treatmentPlanId: 'p', eventType: 'COORDINATION_UPDATED', createdAt: now, previousValues: null, newValues: { nextAction: 'Call' } }]).size).toBe(0)
  })
})

describe('treatment booking metrics', () => {
  const nowM = at('2026-12-20T12:00:00Z')
  it('reports nulls, never invented values, when there is no evidence', () => {
    const m = treatmentBookingMetrics({ acceptances: new Map(), bookings: [], windowStart: null, now: nowM })
    expect(m.sevenDayBookingRatePct).toBeNull()
    expect(m.medianDaysAcceptanceToBooking).toBeNull()
    expect(m.acceptedRecorded).toBe(0)
  })
  it('computes the seven-day booking rate only over acceptances at least seven days old', () => {
    const acceptances = new Map([
      ['a', at('2026-12-01T08:00:00Z')], // booked after 2 days
      ['b', at('2026-12-02T08:00:00Z')], // booked after 10 days
      ['c', at('2026-12-03T08:00:00Z')], // never booked
      ['d', at('2026-12-18T08:00:00Z')], // too recent for the 7-day rate, booked after 1 day
    ])
    const m = treatmentBookingMetrics({
      acceptances,
      bookings: [
        { treatmentPlanId: 'a', at: at('2026-12-03T08:00:00Z') },
        { treatmentPlanId: 'a', at: at('2026-12-05T08:00:00Z') },
        { treatmentPlanId: 'b', at: at('2026-12-12T08:00:00Z') },
        { treatmentPlanId: 'd', at: at('2026-12-19T08:00:00Z') },
      ],
      windowStart: null,
      now: nowM,
    })
    expect(m.acceptedRecorded).toBe(4)
    expect(m.maturedForSevenDayRate).toBe(3)
    expect(m.bookedWithinSevenDays).toBe(1)
    expect(m.sevenDayBookingRatePct).toBe(33)
    expect(m.bookedAfterAcceptance).toBe(3)
    expect(m.medianDaysAcceptanceToBooking).toBe(2) // intervals 1, 2, 10 days
    expect(m.awaitingBooking).toBe(1)
  })
  it('reports bookings made before the acceptance was recorded separately instead of guessing', () => {
    const m = treatmentBookingMetrics({
      acceptances: new Map([['a', at('2026-12-05T08:00:00Z')]]),
      bookings: [{ treatmentPlanId: 'a', at: at('2026-12-04T08:00:00Z') }],
      windowStart: null,
      now: nowM,
    })
    expect(m.bookedBeforeDecisionRecorded).toBe(1)
    expect(m.maturedForSevenDayRate).toBe(0)
    expect(m.sevenDayBookingRatePct).toBeNull()
    expect(m.medianDaysAcceptanceToBooking).toBeNull()
  })
  it('limits the cohort to acceptances inside the reporting window', () => {
    const m = treatmentBookingMetrics({
      acceptances: new Map([['old', at('2026-08-01T08:00:00Z')], ['new', at('2026-12-01T08:00:00Z')]]),
      bookings: [],
      windowStart: at('2026-11-20T00:00:00Z'),
      now: nowM,
    })
    expect(m.acceptedRecorded).toBe(1)
  })
})

describe('current accepted scheduling queue', () => {
  it('requires an active authorised coordinator, a valid deadline and a documented next action', () => {
    const owners = new Set(['owner'])
    const good = { coordinatorId: 'owner', followUpAt: now, nextAction: 'Arrange a booking' }
    expect(hasAccountableSchedulingTask(good, owners)).toBe(true)
    for (const change of [{ coordinatorId: null }, { coordinatorId: 'inactive' }, { followUpAt: null }, { followUpAt: new Date(NaN) }, { nextAction: '  ' }]) {
      expect(hasAccountableSchedulingTask({ ...good, ...change }, owners)).toBe(false)
    }
  })
  it('does not treat missing or invalid quotes as zero and honours an explicit full discount', () => {
    expect(recordedProcedureValue({ quantity: 2, costPerUnit: 100000, discount: 25000 })).toBe(175000)
    expect(recordedProcedureValue({ quantity: 1, costPerUnit: 0, discount: 0 })).toBeNull()
    expect(recordedProcedureValue({ quantity: 0, costPerUnit: 100000, discount: 0 })).toBeNull()
    expect(recordedProcedureValue({ quantity: 1, costPerUnit: 100000, discount: 120000 })).toBeNull()
    expect(recordedProcedureValue({ quantity: 1, costPerUnit: 100000, discount: 100000 })).toBe(0)
  })
  it('separates first bookings from further visits and held, partial or scheduled cases', () => {
    expect(summarizeTreatmentSchedulingQueue([
      { state: 'ready-to-book', taskAssigned: true, firstBookingValueUGX: 600000 },
      { state: 'ready-to-book', taskAssigned: false, firstBookingValueUGX: null },
      { state: 'next-visit', taskAssigned: false, firstBookingValueUGX: null },
      { state: 'scheduled', taskAssigned: false, firstBookingValueUGX: 900000 },
      { state: 'scope-required', taskAssigned: false, firstBookingValueUGX: 900000 },
      { state: 'review-required', taskAssigned: false, firstBookingValueUGX: 900000 },
      { state: 'inactive', taskAssigned: false, firstBookingValueUGX: 900000 },
    ])).toEqual({ firstBookingCount: 2, nextVisitCount: 1, missingTaskCount: 2, firstBookingKnownValueUGX: 600000, firstBookingMissingValueCount: 1 })
  })
})
