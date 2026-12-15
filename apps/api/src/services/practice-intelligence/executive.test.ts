import { describe, expect, it } from 'vitest'
import {
  EMPTY_TARGETS, decideOverride, decideVersion, goalsForRange, impliedTotals, operationalGoal, proposeOverride, proposeVersion,
  resolveDayGoal, type GoalStore,
} from './goals'
import { computeBriefing, scheduledTreatmentValue, type BriefingAppointment, type BriefingInput } from './briefing'
import { periodRange } from './periods'
import { attributeOutcomes, summariseImpact, type ImpactAppointment, type ImpactTask } from './impact'
import { answerDeterministic, classifyQuestion, SUGGESTED_QUESTIONS } from './advisor'

// Synthetic data only.
const admin = { id: 'admin-1', name: 'Synthetic Manager' }
const legacy = { weekdayProductionGoalUGX: 2_000_000, saturdayProductionGoalUGX: 1_000_000 }
const empty: GoalStore = { versions: [], overrides: [] }
const weekTable = [0, 5_000_000, 5_000_000, 5_000_000, 5_000_000, 4_000_000, 2_000_000]

function approvedStore(effectiveFrom: string, table = weekTable, today = '2026-11-01'): GoalStore {
  const p = proposeVersion(empty, { effectiveFrom, dailyProductionUGX: table, targets: EMPTY_TARGETS, note: null }, admin, today)
  return decideVersion(p.store, p.version.id, 'APPROVED', null, admin, today).store
}

describe('Kampala reporting periods', () => {
  it('uses the Kampala calendar day, not UTC', () => {
    // 22:30 UTC on 30 Nov is 01:30 on 1 Dec in Kampala.
    const now = new Date('2026-11-30T22:30:00Z')
    expect(periodRange('today', now)).toMatchObject({ startDate: '2026-12-01', endDate: '2026-12-01' })
    expect(periodRange('yesterday', now)).toMatchObject({ startDate: '2026-11-30', endDate: '2026-11-30' })
    expect(periodRange('tomorrow', now)).toMatchObject({ startDate: '2026-12-02', endDate: '2026-12-02' })
    expect(periodRange('week', now)).toMatchObject({ startDate: '2026-11-30', endDate: '2026-12-06' })
    expect(periodRange('month', now)).toMatchObject({ startDate: '2026-12-01', endDate: '2026-12-31' })
    // Sunday in Kampala belongs to the week that started on Monday.
    expect(periodRange('week', new Date('2026-12-06T10:00:00Z'))).toMatchObject({ startDate: '2026-11-30', endDate: '2026-12-06' })
  })
})

describe('Business Goals', () => {
  it('preserves the legacy weekday and Saturday goals until a version is approved', () => {
    expect(resolveDayGoal('2026-12-01', empty, legacy, []).businessGoalUGX).toBe(2_000_000) // Tuesday
    expect(resolveDayGoal('2026-12-05', empty, legacy, []).businessGoalUGX).toBe(1_000_000) // Saturday
    expect(resolveDayGoal('2026-12-06', empty, legacy, []).businessGoalUGX).toBe(0) // Sunday
    expect(resolveDayGoal('2026-12-01', empty, { weekdayProductionGoalUGX: null, saturdayProductionGoalUGX: null }, []).businessGoalUGX).toBeNull()
  })

  it('never activates a proposal without approval', () => {
    const p = proposeVersion(empty, { effectiveFrom: '2026-12-01', dailyProductionUGX: weekTable, targets: EMPTY_TARGETS, note: null }, admin, '2026-11-30')
    expect(resolveDayGoal('2026-12-01', p.store, legacy, []).businessGoalUGX).toBe(2_000_000)
    const rejected = decideVersion(p.store, p.version.id, 'REJECTED', 'Too high', admin, '2026-11-30')
    expect(resolveDayGoal('2026-12-01', rejected.store, legacy, []).businessGoalUGX).toBe(2_000_000)
  })

  it('keeps historical days on the goal in force at the time', () => {
    const store = approvedStore('2026-12-01')
    expect(resolveDayGoal('2026-11-30', store, legacy, []).businessGoalUGX).toBe(2_000_000) // Monday before change: legacy
    expect(resolveDayGoal('2026-12-01', store, legacy, []).businessGoalUGX).toBe(5_000_000) // Tuesday after
    expect(resolveDayGoal('2026-12-04', store, legacy, []).businessGoalUGX).toBe(4_000_000) // Friday: own goal
    // A later version does not rewrite earlier days.
    const p2 = proposeVersion(store, { effectiveFrom: '2027-01-01', dailyProductionUGX: weekTable.map(n => n * 2), targets: EMPTY_TARGETS, note: null }, admin, '2026-12-15')
    const store2 = decideVersion(p2.store, p2.version.id, 'APPROVED', null, admin, '2026-12-15').store
    expect(resolveDayGoal('2026-12-01', store2, legacy, []).businessGoalUGX).toBe(5_000_000)
    expect(resolveDayGoal('2027-01-05', store2, legacy, []).businessGoalUGX).toBe(10_000_000)
  })

  it('refuses back-dated goals and late approvals', () => {
    expect(() => proposeVersion(empty, { effectiveFrom: '2026-11-01', dailyProductionUGX: weekTable, targets: EMPTY_TARGETS, note: null }, admin, '2026-11-30')).toThrow(/past/)
    const p = proposeVersion(empty, { effectiveFrom: '2026-12-01', dailyProductionUGX: weekTable, targets: EMPTY_TARGETS, note: null }, admin, '2026-11-30')
    expect(() => decideVersion(p.store, p.version.id, 'APPROVED', null, admin, '2026-12-02')).toThrow(/passed/)
  })

  it('applies approved day overrides and closures', () => {
    const store = approvedStore('2026-12-01')
    const o = proposeOverride(store, { date: '2026-12-02', goalUGX: 1_000_000, reason: 'Staff training afternoon' }, admin, '2026-11-30')
    expect(resolveDayGoal('2026-12-02', o.store, legacy, []).businessGoalUGX).toBe(5_000_000)
    const approved = decideOverride(o.store, o.override.id, 'APPROVED', admin, '2026-11-30').store
    expect(resolveDayGoal('2026-12-02', approved, legacy, []).businessGoalUGX).toBe(1_000_000)
    const closed = resolveDayGoal('2026-12-25', approved, legacy, [{ day: '2026-12-25', type: 'DAY_OFF', note: 'Christmas Day' }])
    expect(closed).toMatchObject({ businessGoalUGX: 0, closed: true, closureNote: 'Christmas Day' })
  })

  it('derives weekly, monthly and annual goals from the daily table', () => {
    const t = impliedTotals(weekTable, '2026-12-01')
    expect(t.weekly).toBe(26_000_000)
    // December 2026: 4 Sundays, 5 Mondays..Thursdays (Tue/Wed/Thu = 5, Mon = 4), etc. Sum over the actual calendar.
    const days = goalsForRange('2026-12-01', '2026-12-31', approvedStore('2026-12-01'), legacy, [])
    expect(t.monthly).toBe(days.totalUGX)
    expect(t.annual).toBeGreaterThan(t.monthly * 11)
  })

  it('scales the operational goal to available dentist time without exceeding the business goal', () => {
    expect(operationalGoal(5_000_000, 240, 480)).toBe(2_500_000)
    expect(operationalGoal(5_000_000, 600, 480)).toBe(5_000_000)
    expect(operationalGoal(5_000_000, 0, 0)).toBe(5_000_000)
    expect(operationalGoal(null, 240, 480)).toBeNull()
  })
})

const appt = (over: Partial<BriefingAppointment>): BriefingAppointment => ({
  id: Math.random().toString(36).slice(2), patientId: 'p1', doctorId: 'd1', status: 'CONFIRMED',
  startAt: new Date('2026-12-01T07:00:00Z'), endAt: new Date('2026-12-01T08:00:00Z'), arrivedAt: null, staffConfirmedAt: null,
  treatmentPlanId: null, servicePriceUGX: 0, ...over,
})

describe('Scheduled treatment value', () => {
  it('counts a multi-visit plan once, split across its remaining visits', () => {
    const plans = new Map([['plan-1', { remainingUGX: 3_000_000, remainingVisits: 3 }]])
    const v = scheduledTreatmentValue([
      appt({ treatmentPlanId: 'plan-1' }),
      appt({ treatmentPlanId: 'plan-1', patientId: 'p1', startAt: new Date('2026-12-01T09:00:00Z') }),
    ], plans)
    // Two of the three remaining visits fall in the period: two thirds of the plan.
    expect(v.planLinkedUGX).toBe(2_000_000)
    expect(v.plansCounted).toBe(1)
  })

  it('counts only the undelivered part of a partly completed plan', () => {
    const plans = new Map([['plan-2', { remainingUGX: 400_000, remainingVisits: 1 }]])
    expect(scheduledTreatmentValue([appt({ treatmentPlanId: 'plan-2', servicePriceUGX: 900_000 })], plans).totalUGX).toBe(400_000)
  })

  it('uses the standard fee only for unlinked visits and never counts cancelled or missed visits', () => {
    const v = scheduledTreatmentValue([
      appt({ servicePriceUGX: 150_000 }),
      appt({ servicePriceUGX: 0 }),
      appt({ servicePriceUGX: 500_000, status: 'CANCELLED' }),
      appt({ servicePriceUGX: 500_000, status: 'NO_SHOW' }),
      appt({ servicePriceUGX: 500_000, status: 'RESCHEDULED' }),
    ], new Map())
    expect(v).toMatchObject({ totalUGX: 150_000, standardFeeUGX: 150_000, standardFeeVisits: 1, unpricedVisits: 1 })
  })
})

function briefingInput(over: Partial<BriefingInput>): BriefingInput {
  const now = new Date('2026-12-01T09:00:00Z') // 12:00 Kampala, Tuesday
  return {
    range: periodRange('today', now), now,
    appointments: [], planShares: new Map(),
    days: [{ day: '2026-12-01', availableMinutes: 960, normalMinutes: 960, freeMinutesRemaining: 240, unusedMinutes: 300 }],
    dayGoals: [{ day: '2026-12-01', businessGoalUGX: 7_500_000, source: 'VERSION', versionId: 'v', overrideId: null, closed: false, closureNote: null }],
    targets: EMPTY_TARGETS,
    production: { approvedUGX: 0, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 },
    treatment: { presented: 0, accepted: 0, acceptanceRatePercent: null },
    attendance: { attended: 0, noShows: 0, ratePercent: null, unresolved: 0 },
    utilisationPercent: 70,
    unscheduled: { acceptedCount: 8, acceptedPatientCount: 6, acceptedUGX: 9_000_000, plannedCount: 4, plannedPatientCount: 3, plannedUGX: 2_000_000, onHoldCount: 1, totalPatientCount: 8 },
    noShowsNotRebooked: 0, newPatients: 0,
    satisfaction: { averageRating: null, responses: 0, lowRatings: 0 },
    collections: { recorded: false, collectedUGX: 0, invoicedUGX: 0, outstandingUGX: 0 },
    recallDue: 0, actionsAwaitingApproval: 0,
    ...over,
  }
}

describe('Executive briefing narrative', () => {
  it('describes today from the records: patients, scheduled value, gap to goal, open time and waiting patients', () => {
    const appointments = Array.from({ length: 32 }, (_, i) => appt({ patientId: `p${i}`, servicePriceUGX: i < 31 ? 200_000 : 0, startAt: new Date('2026-12-01T10:00:00Z'), endAt: new Date('2026-12-01T10:30:00Z') }))
    const b = computeBriefing(briefingInput({ appointments }))
    expect(b.headline).toBe("Here's what's going on today!")
    expect(b.capacity.sessionsFinished).toBe(false)
    expect(b.narrative[0]).toBe('You have 32 patients coming in today, with booked treatments worth UGX 6,200,000.')
    expect(b.narrative).toContain('You still have 4 hours of dentist time available and 8 accepted treatment plans ready to schedule.')
    expect(b.hero).toMatchObject({ kind: 'production', valueUGX: 0, gapUGX: 7_500_000 })
    expect(b.narrative.join(' ')).not.toMatch(/below your daily goal/)
    expect(b.notes.join(' ')).toMatch(/standard service fees/)
    expect(b.notes.join(' ')).toMatch(/Payments are not recorded/)
  })

  it('celebrates a verified achievement yesterday using approved production only', () => {
    const now = new Date('2026-12-02T09:00:00Z')
    const b = computeBriefing(briefingInput({
      range: periodRange('yesterday', now), now,
      production: { approvedUGX: 8_000_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 },
      attendance: { attended: 20, noShows: 2, ratePercent: 90.9, unresolved: 0 },
      noShowsNotRebooked: 1,
    }))
    expect(b.hero.kind).toBe('production')
    expect(b.narrative.join(' ')).toMatch(/You saw 20 patients yesterday, and 2 patients missed their appointments\./)
    expect(b.narrative.join(' ')).toMatch(/beating your daily goal of UGX 7,500,000 by UGX 500,000/)
    expect(b.narrative.join(' ')).toMatch(/1 patient who missed has not been rebooked/)
    expect(b.mood).toBe('good')
  })

  it('does not declare a goal gap when a partial value exists but treatment records are incomplete', () => {
    const b = computeBriefing(briefingInput({
      production: { approvedUGX: 480_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 37 },
    }))
    expect(b.production.status).toBe('INCOMPLETE')
    expect(b.hero).toMatchObject({ valueUGX: 480_000, gapUGX: null, percentOfGoal: null })
    expect(b.goal).toMatchObject({ achievedPercent: null, remainingUGX: null, projectedPercent: null })
    expect(b.narrative.join(' ')).toMatch(/UGX 480,000 is recorded so far/)
    expect(b.narrative.join(' ')).toMatch(/cannot be confirmed until the missing records are completed/)
    expect(b.narrative.join(' ')).not.toMatch(/remaining to reach the goal|short of your goal|goal has been missed/i)
  })

  it('does not declare success when a partial value exceeds the goal but records remain incomplete', () => {
    const b = computeBriefing(briefingInput({
      production: { approvedUGX: 8_000_000, pendingCount: 1, pendingUGX: 240_000, completedVisitsWithoutEntry: 2 },
    }))
    expect(b.headline).toBe("Here's what's going on today!")
    expect(b.hero).toMatchObject({ valueUGX: 8_000_000, gapUGX: null, percentOfGoal: null })
    expect(b.narrative.join(' ')).toMatch(/UGX 8,000,000 is recorded so far/)
    expect(b.narrative.join(' ')).not.toMatch(/achieved|exceeded|above your daily goal|well done/i)
  })

  it('keeps yesterday goal results provisional while treatment details are incomplete', () => {
    const now = new Date('2026-12-02T09:00:00Z')
    const b = computeBriefing(briefingInput({
      range: periodRange('yesterday', now), now,
      production: { approvedUGX: 480_000, pendingCount: 1, pendingUGX: 240_000, completedVisitsWithoutEntry: 2 },
      attendance: { attended: 4, noShows: 0, ratePercent: 100, unresolved: 0 },
    }))
    expect(b.production.status).toBe('INCOMPLETE')
    expect(b.hero).toMatchObject({ gapUGX: null, percentOfGoal: null })
    expect(b.narrative.join(' ')).toMatch(/goal progress cannot be confirmed/)
    expect(b.narrative.join(' ')).not.toMatch(/short of your daily goal|beating your daily goal|% achieved/i)
  })

  it.each(['week', 'month'] as const)('keeps %s projections separate while completed treatment records are incomplete', period => {
    const now = new Date('2026-12-15T09:00:00Z')
    const b = computeBriefing(briefingInput({
      range: periodRange(period, now), now,
      appointments: [appt({ servicePriceUGX: 1_000_000, startAt: new Date('2026-12-20T07:00:00Z'), endAt: new Date('2026-12-20T08:00:00Z') })],
      production: { approvedUGX: 480_000, pendingCount: 1, pendingUGX: 240_000, completedVisitsWithoutEntry: 2 },
    }))
    expect(b.narrative.join(' ')).toMatch(/kept separate from the recorded value/)
    expect(b.narrative.join(' ')).not.toMatch(/bring you to|short of your goal|enough to reach your goal|need about/i)
    expect(b.goal).toMatchObject({ achievedPercent: null, remainingUGX: null, projectedPercent: null })
  })

  it('does not present scheduled value as production when nothing has been approved', () => {
    const now = new Date('2026-12-02T09:00:00Z')
    const b = computeBriefing(briefingInput({
      range: periodRange('yesterday', now), now,
      appointments: [appt({ servicePriceUGX: 500_000, status: 'COMPLETED', arrivedAt: new Date('2026-12-01T07:00:00Z') })],
      production: { approvedUGX: 0, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 1 },
    }))
    expect(b.hero.valueUGX).toBe(0)
    expect(b.narrative.join(' ')).toMatch(/completed treatment records are incomplete, so goal progress cannot yet be confirmed/i)
    expect(b.narrative.join(' ')).toMatch(/1 completed visit still needs treatment recorded/)
  })

  it('reports a closed day honestly', () => {
    const b = computeBriefing(briefingInput({
      dayGoals: [{ day: '2026-12-01', businessGoalUGX: 0, source: 'VERSION', versionId: 'v', overrideId: null, closed: true, closureNote: 'Public holiday' }],
    }))
    expect(b.narrative[0]).toBe('The clinic is closed today (Public holiday).')
  })

  it('projects the month from approved production plus scheduled treatment ahead', () => {
    const now = new Date('2026-12-15T09:00:00Z')
    const range = periodRange('month', now)
    const b = computeBriefing(briefingInput({
      range, now,
      appointments: [appt({ servicePriceUGX: 1_000_000, startAt: new Date('2026-12-20T07:00:00Z'), endAt: new Date('2026-12-20T08:00:00Z') })],
      dayGoals: [{ day: '2026-12-15', businessGoalUGX: 10_000_000, source: 'VERSION', versionId: 'v', overrideId: null, closed: false, closureNote: null },
        { day: '2026-12-16', businessGoalUGX: 10_000_000, source: 'VERSION', versionId: 'v', overrideId: null, closed: false, closureNote: null }],
      production: { approvedUGX: 4_000_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 },
    }))
    expect(b.goal).toMatchObject({ businessUGX: 20_000_000, projectedUGX: 5_000_000, remainingWorkingDays: 2 })
    expect(b.narrative.join(' ')).toMatch(/you need about UGX 8,000,000 per day/)
  })
})

const DAY = 86_400_000
describe('Intelligence Impact attribution', () => {
  const approvedAt = new Date('2026-11-10T08:00:00Z')
  const task = (id: string, entityId: string, over: Partial<ImpactTask> = {}): ImpactTask => ({
    id, entityId, title: id, status: 'OPEN', approvalStatus: 'APPROVED', createdAt: new Date(approvedAt.getTime() - DAY),
    reviewedAt: approvedAt, completedAt: null, assignedToId: null, outcome: null, ...over,
  })
  const a = (over: Partial<ImpactAppointment>): ImpactAppointment => ({
    id: 'a1', patientId: 'p1', doctorId: 'd1', treatmentPlanId: null, status: 'CONFIRMED',
    startAt: new Date('2026-11-20T07:00:00Z'), endAt: new Date('2026-11-20T08:00:00Z'), createdAt: new Date('2026-11-12T07:00:00Z'),
    arrivedAt: null, staffConfirmedAt: null, ...over,
  })
  const now = new Date('2026-11-30T12:00:00Z')

  it('credits a booking once, to the earliest approval, and ignores bookings made before approval', () => {
    const outcomes = attributeOutcomes({
      tasks: [task('t-recall', 'recall:p1'), task('t-rebook', 'rebook:p1', { reviewedAt: new Date(approvedAt.getTime() + 3_600_000) })],
      appointments: [a({ id: 'before', createdAt: new Date('2026-11-01T00:00:00Z') }), a({ id: 'after' })],
      production: [], payments: [], now,
    })
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ taskId: 't-recall', type: 'PATIENT_REACTIVATED', recordId: 'after' })
  })

  it('ignores unapproved recommendations and counts delivered value only from approved production', () => {
    const outcomes = attributeOutcomes({
      tasks: [task('t1', 'treatment:plan-1'), task('t2', 'treatment:plan-2', { approvalStatus: 'PENDING_REVIEW', reviewedAt: null })],
      appointments: [a({ id: 'x', treatmentPlanId: 'plan-1' }), a({ id: 'y', treatmentPlanId: 'plan-2' })],
      production: [{ id: 'e1', amountUGX: 750_000, deliveredAt: new Date('2026-11-20T09:00:00Z'), appointmentId: 'x', treatmentPlanId: 'plan-1' }],
      payments: [], now,
    })
    expect(outcomes.map(o => o.type).sort()).toEqual(['TREATMENT_BOOKED', 'TREATMENT_DELIVERED'])
    const summary = summariseImpact({
      tasks: [task('t1', 'treatment:plan-1')], outcomes, appointments: [], monthStart: new Date('2026-10-31T21:00:00Z'), monthEnd: new Date('2026-11-30T21:00:00Z'),
      potentialOpenUGX: 5_000_000, collectionsRecorded: false, clinicProduction: { thisMonthUGX: 1, lastMonthUGX: 1 },
    })
    expect(summary.attribution).toMatchObject({ treatmentsBooked: 1, deliveredValueUGX: 750_000, collectedUGX: null })
    expect(summary.potential.openRecommendationValueUGX).toBe(5_000_000)
  })

  it('counts a filled slot only for the dentist and time recommended, within the attribution window', () => {
    const outcomes = attributeOutcomes({
      tasks: [task('t-slot', 'slot:d1:2026-11-20:1000')],
      appointments: [
        a({ id: 'other-doctor', doctorId: 'd2' }),
        a({ id: 'match', startAt: new Date('2026-11-20T07:00:00Z'), endAt: new Date('2026-11-20T07:45:00Z') }),
      ],
      production: [], payments: [], now,
    })
    expect(outcomes).toEqual([expect.objectContaining({ type: 'SLOT_FILLED', recordId: 'match', minutes: 45 })])
    const late = attributeOutcomes({
      tasks: [task('t-late', 'recall:p1')],
      appointments: [a({ createdAt: new Date(approvedAt.getTime() + 61 * DAY) })],
      production: [], payments: [], now: new Date(approvedAt.getTime() + 90 * DAY),
    })
    expect(late).toHaveLength(0)
  })
})

describe('Ask Your Advisor routing', () => {
  it('routes each suggested question to a deterministic answer', () => {
    expect(SUGGESTED_QUESTIONS.map(classifyQuestion)).toEqual(['yesterday', 'month-goal', 'below-target', 'dentist-time', 'focus', 'impact'])
    expect(classifyQuestion('Should we open on Sundays?')).toBe('unknown')
  })

  it('does not tell management that an incomplete treatment figure missed its goal', () => {
    const b = computeBriefing(briefingInput({
      production: { approvedUGX: 480_000, pendingCount: 4, pendingUGX: 19_640_000, completedVisitsWithoutEntry: 37 },
    }))
    const answer = answerDeterministic('below-target', { briefing: b })!
    expect(answer.answer.join(' ')).toContain('I cannot confirm a shortfall or say the goal was missed yet')
    expect(answer.figures[0]).toMatchObject({ label: 'Completed treatment value recorded so far', value: 'UGX 480,000' })
  })

  it('marks the leading dentist as provisional while completed treatment records are incomplete', () => {
    const b = computeBriefing(briefingInput({
      production: { approvedUGX: 480_000, pendingCount: 1, pendingUGX: 240_000, completedVisitsWithoutEntry: 2 },
    }))
    const answer = answerDeterministic('top-treatment-dentist', { briefing: b, dentists: [
      { name: 'Dr Synthetic', productionUGX: 480_000, utilizationPercent: 50, availableMinutes: 480, occupiedMinutes: 240, overruns: 0, timedVisits: 1, medianProcedureMinutes: 30, medianBookedMinutes: 30 },
    ] })!
    expect(answer.answer.join(' ')).toContain('this ranking is provisional')
  })
})

describe('Briefing wording at the end of the day', () => {
  it('says the sessions have finished instead of calling the diary full', () => {
    const b = computeBriefing(briefingInput({
      days: [{ day: '2026-12-01', availableMinutes: 960, normalMinutes: 960, freeMinutesRemaining: 0, unusedMinutes: 120, remainingShiftMinutes: 0 }],
    }))
    expect(b.narrative.join(' ')).toMatch(/Today's clinic sessions have finished, and 8 accepted treatment plans are ready to schedule\./)
    expect(b.capacity.sessionsFinished).toBe(true)
    expect(b.narrative.join(' ')).not.toMatch(/diary is full/)
  })
})

describe('Impact never credits work booked before the recommendation', () => {
  it('ignores production on plan visits that were already booked when the recommendation was approved', () => {
    const approvedAt = new Date('2026-11-10T08:00:00Z')
    const t: ImpactTask = { id: 't', entityId: 'treatment:plan-9', title: 't', status: 'OPEN', approvalStatus: 'APPROVED', createdAt: approvedAt, reviewedAt: approvedAt, completedAt: null, assignedToId: null, outcome: null }
    const base = { patientId: 'p', doctorId: 'd', treatmentPlanId: 'plan-9', status: 'DEPARTED', arrivedAt: new Date('2026-11-20T07:00:00Z'), staffConfirmedAt: null, startAt: new Date('2026-11-20T07:00:00Z'), endAt: new Date('2026-11-20T08:00:00Z') }
    const outcomes = attributeOutcomes({
      tasks: [t],
      appointments: [{ ...base, id: 'old', createdAt: new Date('2026-11-01T00:00:00Z') }, { ...base, id: 'new', createdAt: new Date('2026-11-11T00:00:00Z') }],
      production: [
        { id: 'p-old', amountUGX: 900_000, deliveredAt: new Date('2026-11-20T09:00:00Z'), appointmentId: 'old', treatmentPlanId: 'plan-9' },
        { id: 'p-new', amountUGX: 400_000, deliveredAt: new Date('2026-11-20T09:00:00Z'), appointmentId: 'new', treatmentPlanId: 'plan-9' },
        { id: 'p-plan', amountUGX: 700_000, deliveredAt: new Date('2026-11-20T09:00:00Z'), appointmentId: null, treatmentPlanId: 'plan-9' },
      ],
      payments: [], now: new Date('2026-11-30T00:00:00Z'),
    })
    expect(outcomes.filter(o => o.type === 'TREATMENT_DELIVERED').map(o => o.recordId)).toEqual(['p-new'])
  })
})

describe('Today when approved production already meets the goal', () => {
  it('celebrates the verified achievement instead of reporting a scheduled shortfall', () => {
    const b = computeBriefing(briefingInput({
      appointments: [appt({ servicePriceUGX: 1_000_000 })],
      production: { approvedUGX: 8_000_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 },
    }))
    expect(b.narrative.join(' ')).not.toMatch(/below your daily goal/)
    expect(b.narrative.join(' ')).toMatch(/UGX 500,000 above your daily goal/)
    expect(b.hero).toMatchObject({ kind: 'production', valueUGX: 8_000_000 })
    expect(b.mood).toBe('good')
  })
})

