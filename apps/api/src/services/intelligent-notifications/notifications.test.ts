import { describe, expect, it } from 'vitest'
import { computeBriefing, type BriefingInput } from '../practice-intelligence/briefing'
import { EMPTY_TARGETS, hasDirectGoalAuthority, proposeVersion, resolveDayGoal, saveOverrideDirect, saveVersionDirect, goalsForRange, type GoalStore } from '../practice-intelligence/goals'
import { lastMonthRange, lastWeekRange, periodRange, precedingRange } from '../practice-intelligence/periods'
import { categoriesForRole, categoryOf } from './categories'
import { dedupeKeyOf, planGrouping, shouldSend, type Candidate } from './deliver'
import { address, dueBriefings, type Staff } from './engine'
import { effectiveView } from './explain'
import { evaluateRules, findOverlaps, taskHref, type Snapshot } from './rules'
import { DEFAULT_SCHEDULE, normalisePreferences, normaliseSchedule, wants } from './settings'
import { dentistMorning, endOfDayBriefing, middayBriefing, morningBriefing, periodSummary, receptionMorning, receptionTomorrow, tomorrowBriefing } from './templates'

// Synthetic data only. No real patients, staff or clinic figures.
const NOON_KAMPALA = new Date('2026-12-01T09:00:00Z') // Tuesday 12:00 Kampala

function input(over: Partial<BriefingInput> = {}, period: 'today' | 'tomorrow' | 'yesterday' | 'week' | 'month' = 'today', now = NOON_KAMPALA): BriefingInput {
  const range = periodRange(period, now)
  return {
    range, now,
    appointments: [], planShares: new Map(),
    days: [{ day: range.startDate, availableMinutes: 960, normalMinutes: 960, freeMinutesRemaining: 630, unusedMinutes: 630, remainingShiftMinutes: 300 }],
    dayGoals: [{ day: range.startDate, businessGoalUGX: 5_000_000, source: 'VERSION', versionId: 'v', overrideId: null, closed: false, closureNote: null }],
    targets: EMPTY_TARGETS,
    production: { approvedUGX: 1_200_000, pendingCount: 1, pendingUGX: 300_000, completedVisitsWithoutEntry: 2 },
    treatment: { presented: 10, accepted: 6, acceptanceRatePercent: 60 },
    attendance: { attended: 6, noShows: 1, ratePercent: 85.7, unresolved: 0 },
    utilisationPercent: 55,
    unscheduled: {
      acceptedCount: 3,
      acceptedPatientCount: 3,
      acceptedUGX: 2_400_000,
      plannedCount: 2,
      plannedPatientCount: 2,
      plannedUGX: 900_000,
      onHoldCount: 0,
      totalPatientCount: 5,
    },
    noShowsNotRebooked: 1, newPatients: 2,
    satisfaction: { averageRating: 4.5, responses: 4, lowRatings: 0 },
    collections: { recorded: false, collectedUGX: 0, invoicedUGX: 0, outstandingUGX: 0 },
    recallDue: 0, actionsAwaitingApproval: 1,
    ...over,
  }
}
const appt = (id: string, patientId: string, startUtc: string, minutes = 30, status = 'PENDING') => ({
  id, patientId, doctorId: 'd1', status, startAt: new Date(startUtc), endAt: new Date(new Date(startUtc).getTime() + minutes * 60_000),
  arrivedAt: null, staffConfirmedAt: null, treatmentPlanId: null, servicePriceUGX: 400_000,
})

function snapshot(over: Partial<Snapshot> = {}): Snapshot {
  const today = computeBriefing(input())
  return {
    now: NOON_KAMPALA, minuteOfDay: 12 * 60, today,
    tomorrow: computeBriefing(input({ appointments: [appt('t1', 'p1', '2026-12-02T07:00:00Z'), appt('t2', 'p2', '2026-12-02T08:00:00Z')] }, 'tomorrow')),
    week: computeBriefing(input({}, 'week')), month: computeBriefing(input({}, 'month')),
    overlaps: [], overdueTasks: [], recentFeedback: [], impact: null, dentists: [],
    ...over,
  }
}

const candidate = (over: Partial<Candidate> = {}): Candidate => ({
  recipients: ['u1'], category: 'APPOINTMENTS', priority: 'NORMAL', title: 't', body: 'b', href: '/x',
  rule: 'open-time', scope: '2026-12-01', fingerprint: '10', context: { kind: 'event', facts: [], links: [] }, ...over,
})

describe('Kampala scheduling of briefings', () => {
  const at = (iso: string) => new Date(iso)
  it('sends each briefing from its Kampala time, not UTC', () => {
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T03:55:00Z'), { sessionsOver: false })).toEqual([]) // 06:55
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T04:05:00Z'), { sessionsOver: false })).toEqual(['morning']) // 07:05
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T09:00:00Z'), { sessionsOver: false })).toEqual(['midday'])
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T13:10:00Z'), { sessionsOver: false })).toEqual(['tomorrow']) // 16:10
  })
  it('sends the end-of-day briefing once sessions end, with an evening fallback', () => {
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T14:30:00Z'), { sessionsOver: false })).not.toContain('endOfDay')
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T14:30:00Z'), { sessionsOver: true })).toContain('endOfDay') // 17:30
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T17:05:00Z'), { sessionsOver: false })).toContain('endOfDay') // 20:05 fallback
  })
  it('runs weekly summaries on the configured weekday and monthly on the configured day', () => {
    // Monday 30 Nov 2026 07:35 Kampala
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-11-30T04:35:00Z'), { sessionsOver: false })).toEqual(['morning', 'weekly'])
    // Tuesday 1 Dec 08:05 Kampala
    expect(dueBriefings(DEFAULT_SCHEDULE, at('2026-12-01T05:05:00Z'), { sessionsOver: false })).toEqual(['morning', 'monthly'])
  })
  it('respects a configured schedule and switched-off briefings', () => {
    const s = normaliseSchedule({ times: { morning: '06:30' }, briefings: { midday: false } })
    expect(dueBriefings(s, at('2026-12-01T03:35:00Z'), { sessionsOver: false })).toEqual(['morning'])
    expect(dueBriefings(s, at('2026-12-01T09:00:00Z'), { sessionsOver: false })).toEqual([])
    expect(dueBriefings({ ...s, enabled: false }, at('2026-12-01T03:35:00Z'), { sessionsOver: false })).toEqual([])
  })
})

describe('Settings validation', () => {
  it('fills defaults and rejects invalid values', () => {
    const s = normaliseSchedule({ times: { morning: '25:00', endOfDay: 'auto' }, thresholds: { openTimeMinutes: 5, shortfallPercent: 500 }, monthly: { day: 31 } })
    expect(s.times.morning).toBe('07:00')
    expect(s.times.endOfDay).toBe('auto')
    expect(s.thresholds.openTimeMinutes).toBe(30)
    expect(s.thresholds.shortfallPercent).toBe(90)
    expect(s.monthly.day).toBe(28)
  })
  it('honours muted categories and switched-off briefings', () => {
    const p = normalisePreferences({ muted: ['ACHIEVEMENTS', 'NOT_A_CATEGORY'], briefings: { midday: false } })
    expect(p.muted).toEqual(['ACHIEVEMENTS'])
    expect(wants(p, 'ACHIEVEMENTS')).toBe(false)
    expect(wants(p, 'APPOINTMENTS')).toBe(true)
    expect(wants(p, 'PRACTICE_INTELLIGENCE', 'midday')).toBe(false)
    expect(wants(p, 'PRACTICE_INTELLIGENCE', 'morning')).toBe(true)
  })
})

describe('Deduplication, cooldown and grouping', () => {
  const now = new Date('2026-12-01T10:00:00Z')
  it('never repeats an unchanged condition', () => {
    const c = candidate()
    expect(shouldSend([], c, 3, now)).toEqual({ send: true, reason: 'new' })
    expect(shouldSend([{ dedupeKey: dedupeKeyOf(c), createdAt: new Date('2026-12-01T01:00:00Z') }], c, 3, now)).toEqual({ send: false, reason: 'unchanged' })
  })
  it('waits for the cooldown before announcing a changed condition', () => {
    const before = candidate({ fingerprint: '10' })
    const after = candidate({ fingerprint: '7' })
    expect(shouldSend([{ dedupeKey: dedupeKeyOf(before), createdAt: new Date('2026-12-01T09:00:00Z') }], after, 3, now).reason).toBe('cooldown')
    expect(shouldSend([{ dedupeKey: dedupeKeyOf(before), createdAt: new Date('2026-12-01T06:00:00Z') }], after, 3, now)).toEqual({ send: true, reason: 'changed' })
  })
  it('treats a different day as a different condition', () => {
    const yesterday = candidate({ scope: '2026-11-30' })
    expect(shouldSend([{ dedupeKey: dedupeKeyOf(yesterday), createdAt: now }], candidate(), 3, now).send).toBe(true)
  })
  it('folds several low-priority items into one digest, but never briefings or important items', () => {
    const plan = planGrouping([
      { userId: 'u1', candidate: candidate({ priority: 'LOW', rule: 'a' }) },
      { userId: 'u1', candidate: candidate({ priority: 'LOW', rule: 'b' }) },
      { userId: 'u1', candidate: candidate({ priority: 'HIGH', rule: 'c' }) },
      { userId: 'u1', candidate: candidate({ priority: 'LOW', rule: 'd', briefing: 'morning' }) },
      { userId: 'u2', candidate: candidate({ priority: 'LOW', rule: 'a' }) },
    ])
    expect(plan.digests).toHaveLength(1)
    expect(plan.digests[0].items.map(i => i.candidate.rule)).toEqual(['a', 'b'])
    expect(plan.single.map(s => `${s.userId}:${s.candidate.rule}`).sort()).toEqual(['u1:c', 'u1:d', 'u2:a'])
  })
})

describe('Flood prevention', () => {
  it('caps individual event notifications per person per run and folds the rest into one digest', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ userId: 'u1', candidate: candidate({ rule: `r${i}`, priority: 'NORMAL' }) }))
    items.push({ userId: 'u1', candidate: candidate({ rule: 'urgent', priority: 'HIGH' }) })
    items.push({ userId: 'u1', candidate: candidate({ rule: 'brief', briefing: 'morning' }) })
    const plan = planGrouping(items)
    expect(plan.single.filter(s => !s.candidate.briefing).length).toBe(6)
    expect(plan.single.some(s => s.candidate.rule === 'urgent')).toBe(true)
    expect(plan.single.some(s => s.candidate.rule === 'brief')).toBe(true)
    expect(plan.digests[0].items).toHaveLength(5)
  })
  it('records existing conditions silently on the first run after deployment', async () => {
    const { deliver } = await import('./deliver')
    const created: any[] = []
    const db = { appSetting: { findMany: async () => [] }, notification: { findMany: async () => [], create: async ({ data }: any) => { created.push(data); return data } } } as any
    const r = await deliver(db, [candidate({ recipients: ['a', 'b'], priority: 'HIGH' })], { now: new Date(), cooldownHours: 3, baseline: true })
    expect(r.created).toBe(0)
    expect(created.every(c => c.priority === 'GROUPED' && c.isRead === true)).toBe(true)
    // The baseline rows then dedupe the same condition on the next run.
    expect(shouldSend(created.filter(c => c.userId === 'a').map(c => ({ dedupeKey: c.dedupeKey, createdAt: new Date() })), candidate(), 3, new Date()).send).toBe(false)
  })
})

describe('Role-based delivery', () => {
  const staff: Staff[] = [
    { id: 'admin', role: 'ADMIN', firstName: 'A', doctorId: null },
    { id: 'reception', role: 'RECEPTIONIST', firstName: 'R', doctorId: null },
    { id: 'dentist-1', role: 'DOCTOR', firstName: 'D', doctorId: 'd1' },
    { id: 'dentist-2', role: 'DOCTOR', firstName: 'E', doctorId: 'd2' },
    { id: 'accounts', role: 'ACCOUNTS', firstName: 'C', doctorId: null },
  ]
  it('never sends business or Practice Intelligence categories to reception or dentists', () => {
    const out = address([
      { ...candidate({ category: 'BUSINESS' }), audience: 'RECEPTION' },
      { ...candidate({ category: 'PRACTICE_INTELLIGENCE' }), audience: 'DENTIST' },
      { ...candidate({ category: 'BUSINESS' }), audience: 'MANAGEMENT' },
    ], staff)
    expect(out.map(c => c.recipients)).toEqual([['admin']])
    expect(categoriesForRole('RECEPTIONIST')).not.toContain('BUSINESS')
    expect(categoriesForRole('DOCTOR')).not.toContain('PRACTICE_INTELLIGENCE')
  })
  it('sends dentist notifications only to the dentist concerned', () => {
    const out = address([{ ...candidate(), audience: 'DENTIST', userId: 'dentist-2' }, { ...candidate(), audience: 'DENTIST', context: { kind: 'event', facts: [], links: [], doctorId: 'd1' } }], staff)
    expect(out.map(c => c.recipients)).toEqual([['dentist-2'], ['dentist-1']])
  })
  it('maps legacy notification types into categories', () => {
    expect(categoryOf({ type: 'APPOINTMENT', category: null })).toBe('APPOINTMENTS')
    expect(categoryOf({ type: 'ESCALATION', category: null })).toBe('PATIENT_EXPERIENCE')
    expect(categoryOf({ type: 'SYSTEM', category: 'ACHIEVEMENTS' })).toBe('ACHIEVEMENTS')
  })
})

describe('Digest privacy', () => {
  it('labels a mixed digest with one of its own items\' categories, never a broader one', async () => {
    const { deliver } = await import('./deliver')
    const created: Array<{ category: string; priority: string }> = []
    const db = {
      appSetting: { findMany: async () => [] },
      notification: { findMany: async () => [], create: async ({ data }: any) => { created.push(data); return data } },
    } as any
    await deliver(db, [
      candidate({ recipients: ['reception'], priority: 'LOW', category: 'TREATMENT', rule: 'x' }),
      candidate({ recipients: ['reception'], priority: 'LOW', category: 'ACHIEVEMENTS', rule: 'y' }),
    ], { now: new Date('2026-12-01T06:00:00Z'), cooldownHours: 3, push: false })
    const digest = created.find(c => c.priority === 'LOW')!
    expect(['TREATMENT', 'ACHIEVEMENTS']).toContain(digest.category)
    expect(created.filter(c => c.priority === 'GROUPED')).toHaveLength(2)
  })
})

describe('Deterministic briefings', () => {
  it('builds the morning briefing from verified figures, never fixed examples', () => {
    const b = computeBriefing(input({ appointments: [appt('a1', 'p1', '2026-12-01T10:00:00Z'), appt('a2', 'p1', '2026-12-01T11:00:00Z'), appt('a3', 'p2', '2026-12-01T12:00:00Z')] }))
    const m = morningBriefing(b)
    expect(m.title).toBe('Morning briefing: 2 patients expected today')
    // Unique patients and appointments are reconciled, not conflated.
    expect(m.body).toContain('2 patients (3 appointments) expected today')
    expect(m.body).toContain('UGX 1,200,000')
    expect(m.body).toContain('10.5 hours of dentist time still available')
    expect(m.body).toContain('3 appointments are not confirmed yet')
    expect(m.context.facts.find(f => f.label === 'Daily treatment value goal')?.value).toBe('UGX 5,000,000')
  })
  it('keeps reception and dentist briefings free of financial figures', () => {
    const b = computeBriefing(input({ appointments: [appt('a1', 'p1', '2026-12-01T10:00:00Z')] }))
    for (const m of [receptionMorning(b), receptionTomorrow(b), dentistMorning(b, 'Synthetic')]) {
      expect(JSON.stringify(m)).not.toMatch(/UGX|production|goal/i)
    }
  })
  it('distinguishes missing production entries from a genuine zero', () => {
    const incomplete = computeBriefing(input({ production: { approvedUGX: 0, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 3 } }))
    expect(incomplete.production.status).toBe('INCOMPLETE')
    expect(middayBriefing(incomplete).body).toContain('This figure is not final: 3 completed visits still need treatment recorded')
    expect(middayBriefing(incomplete).title).toBe('Midday: treatment value not confirmed')
    expect(endOfDayBriefing(incomplete, { overdueTasks: 0 }).body).toContain('the result against the goal cannot be confirmed yet')
    expect(endOfDayBriefing(incomplete, { overdueTasks: 0 }).body).not.toMatch(/short of your daily goal|above your daily goal/)
    const zero = computeBriefing(input({ production: { approvedUGX: 0, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 } }))
    expect(zero.production.status).toBe('ZERO')
    expect(endOfDayBriefing(zero, { overdueTasks: 0 }).body).toContain('genuine zero')
    const notYet = computeBriefing(input({ production: { approvedUGX: 0, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 }, attendance: { attended: 0, noShows: 0, ratePercent: null, unresolved: 0 } }))
    expect(notYet.production.status).toBe('NOT_YET')
  })
  it('explains attendance with its real denominator', () => {
    const b = computeBriefing(input())
    expect(b.attendance.denominator).toBe(7)
    expect(endOfDayBriefing(b, { overdueTasks: 2 }).body).toContain('(85.7% attendance: 6 of 7 resolved visits)')
    expect(endOfDayBriefing(b, { overdueTasks: 2 }).body).toContain('2 staff tasks overdue')
  })
  it("prepares tomorrow's briefing with unconfirmed appointments", () => {
    const b = computeBriefing(input({ appointments: [appt('t1', 'p1', '2026-12-02T07:00:00Z')] }, 'tomorrow'))
    const m = tomorrowBriefing(b)
    expect(m.title).toBe('Tomorrow: 1 patient booked')
    expect(m.body).toContain('1 appointment is not confirmed yet')
    expect(m.href).toBe('/practice-intelligence?period=tomorrow#briefing')
  })
  it('summarises a week with growth against the week before and verified achievements', () => {
    const now = new Date('2026-11-30T05:00:00Z')
    const last = computeBriefing(input({ production: { approvedUGX: 30_000_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 }, attendance: { attended: 60, noShows: 3, ratePercent: 95.2, unresolved: 0 },
      dayGoals: [{ day: '2026-11-23', businessGoalUGX: 25_000_000, source: 'VERSION', versionId: 'v', overrideId: null, closed: false, closureNote: null }] }, 'week', new Date('2026-11-26T09:00:00Z')))
    const prior = computeBriefing(input({ production: { approvedUGX: 24_000_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 }, attendance: { attended: 50, noShows: 6, ratePercent: 89.3, unresolved: 0 } }, 'week', new Date('2026-11-19T09:00:00Z')))
    const m = periodSummary('weekly', last, prior, computeBriefing(input({}, 'today', now)))
    expect(m.body).toContain('Last week you delivered UGX 30,000,000 in completed treatments — 120% of the UGX 25,000,000 goal, up 25% on the week before.')
    expect(m.body).toContain('weekly treatment value goal achieved')
    expect(m.body).toContain('attendance rose from 89.3% to 95.2%')
    expect(m.body).toContain('60 patients attended (95.2% attendance: 60 of 63 resolved visits)')
  })
})

describe('Event rules', () => {
  it('announces open dentist time in plain English from the records', () => {
    const out = evaluateRules(snapshot(), DEFAULT_SCHEDULE)
    const mgmt = out.find(m => m.rule === 'open-time' && m.audience === 'MANAGEMENT')!
    expect(mgmt.body).toMatch(/^You still have 10\.5 hours of dentist time available today\. Let's identify patients who are ready to schedule their treatment\./)
    const reception = out.find(m => m.rule === 'open-time' && m.audience === 'RECEPTION')!
    expect(reception.body).not.toMatch(/UGX/)
    // Below the threshold: nothing.
    const quiet = evaluateRules(snapshot({ today: computeBriefing(input({ days: [{ day: '2026-12-01', availableMinutes: 960, normalMinutes: 960, freeMinutesRemaining: 60, unusedMinutes: 60, remainingShiftMinutes: 300 }] })) }), DEFAULT_SCHEDULE)
    expect(quiet.some(m => m.rule === 'open-time')).toBe(false)
  })
  it('celebrates a goal only when approved production reaches it', () => {
    const met = computeBriefing(input({ production: { approvedUGX: 5_600_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 } }))
    const out = evaluateRules(snapshot({ today: met }), DEFAULT_SCHEDULE)
    const a = out.find(m => m.rule === 'goal-achieved-daily' && m.audience === 'MANAGEMENT')!
    expect(a.category).toBe('ACHIEVEMENTS')
    expect(a.body).toContain('UGX 5,600,000')
    expect(a.body).toContain('UGX 600,000 above')
    expect(out.find(m => m.rule === 'goal-achieved-daily' && m.audience === 'RECEPTION')!.body).not.toMatch(/UGX/)
    expect(evaluateRules(snapshot(), DEFAULT_SCHEDULE).some(m => m.rule === 'goal-achieved-daily')).toBe(false)
  })
  it('never declares an achievement or shortfall while treatment records are incomplete', () => {
    const incompleteAboveGoal = computeBriefing(input({ production: { approvedUGX: 5_600_000, pendingCount: 1, pendingUGX: 300_000, completedVisitsWithoutEntry: 2 } }))
    const above = evaluateRules(snapshot({ today: incompleteAboveGoal }), DEFAULT_SCHEDULE)
    expect(above.some(m => m.rule === 'goal-achieved-daily')).toBe(false)

    const incompleteBelowGoal = computeBriefing(input({ production: { approvedUGX: 1_200_000, pendingCount: 1, pendingUGX: 300_000, completedVisitsWithoutEntry: 2 } }))
    const below = evaluateRules(snapshot({ today: incompleteBelowGoal }), DEFAULT_SCHEDULE)
    expect(below.some(m => m.rule === 'shortfall-day')).toBe(false)
  })
  it('raises a production shortfall only after midday and beyond the threshold', () => {
    const confirmedLow = computeBriefing(input({ production: { approvedUGX: 1_200_000, pendingCount: 0, pendingUGX: 0, completedVisitsWithoutEntry: 0 } }))
    expect(evaluateRules(snapshot({ today: confirmedLow }), DEFAULT_SCHEDULE).find(m => m.rule === 'shortfall-day')?.priority).toBe('HIGH')
    expect(evaluateRules(snapshot({ today: confirmedLow, minuteOfDay: 9 * 60 }), DEFAULT_SCHEDULE).some(m => m.rule === 'shortfall-day')).toBe(false)
    expect(evaluateRules(snapshot({ today: confirmedLow }), normaliseSchedule({ thresholds: { shortfallPercent: 90 } })).some(m => m.rule === 'shortfall-day')).toBe(false)
  })
  it('escalates unconfirmed appointments for tomorrow late in the afternoon', () => {
    expect(evaluateRules(snapshot(), DEFAULT_SCHEDULE).find(m => m.rule === 'unconfirmed-tomorrow')?.priority).toBe('NORMAL')
    const late = evaluateRules(snapshot({ minuteOfDay: 15 * 60 + 30 }), DEFAULT_SCHEDULE).find(m => m.rule === 'unconfirmed-tomorrow' && m.audience === 'RECEPTION')!
    expect(late.priority).toBe('HIGH')
    expect(late.fingerprint).toBe('2:late')
  })
  it('finds overlapping appointments for the same dentist only', () => {
    const live = (s: string) => s !== 'CANCELLED'
    const overlaps = findOverlaps([
      { id: 'a', doctorId: 'd1', startAt: new Date('2026-12-01T07:00:00Z'), endAt: new Date('2026-12-01T07:45:00Z'), status: 'CONFIRMED' },
      { id: 'b', doctorId: 'd1', startAt: new Date('2026-12-01T07:30:00Z'), endAt: new Date('2026-12-01T08:00:00Z'), status: 'PENDING' },
      { id: 'c', doctorId: 'd1', startAt: new Date('2026-12-01T07:30:00Z'), endAt: new Date('2026-12-01T08:00:00Z'), status: 'CANCELLED' },
      { id: 'd', doctorId: 'd2', startAt: new Date('2026-12-01T07:30:00Z'), endAt: new Date('2026-12-01T08:00:00Z'), status: 'PENDING' },
      { id: 'e', doctorId: 'd1', startAt: new Date('2026-12-01T08:00:00Z'), endAt: new Date('2026-12-01T08:30:00Z'), status: 'PENDING' },
    ], live)
    expect(overlaps.map(o => `${o.first.id}-${o.second.id}`)).toEqual(['a-b'])
    const out = evaluateRules(snapshot({ overlaps: [{ ...overlaps[0], day: '2026-12-01', doctorName: 'Synthetic', doctorUserId: 'dentist-user' }] }), DEFAULT_SCHEDULE)
    const msgs = out.filter(m => m.rule === 'overlap')
    expect(msgs.map(m => m.audience).sort()).toEqual(['DENTIST', 'MANAGEMENT', 'RECEPTION'])
    expect(msgs[0].body).toContain('10:00–10:45 and 10:30–11:00')
  })
  it('flags important feedback and celebrates top ratings without patient details', () => {
    const out = evaluateRules(snapshot({ recentFeedback: [
      { id: 'f1', rating: 1, submittedAt: new Date('2026-12-01T08:00:00Z') },
      { id: 'f2', rating: 5, submittedAt: new Date('2026-12-01T08:30:00Z') },
      { id: 'f3', rating: 4, submittedAt: new Date('2026-12-01T08:40:00Z') },
    ] }), DEFAULT_SCHEDULE)
    expect(out.find(m => m.rule === 'feedback-low')).toMatchObject({ priority: 'HIGH', scope: 'f1', audience: 'MANAGEMENT' })
    expect(out.filter(m => m.rule === 'feedback-positive').map(m => m.title)).toEqual(['1 patient rated their visit 5 stars today', '1 patient rated their visit 5 stars today'])
  })
  it('reminds the assignee of an overdue task and escalates to management later', () => {
    const task = { id: 'task1', title: 'Synthetic follow-up', assignedToId: 'reception', assigneeRole: 'RECEPTIONIST', entityType: 'PRACTICE_INTELLIGENCE', dueAt: new Date('2026-11-28T09:00:00Z') }
    const out = evaluateRules(snapshot({ overdueTasks: [task] }), DEFAULT_SCHEDULE)
    expect(out.find(m => m.rule === 'task-overdue')).toMatchObject({ userId: 'reception', href: '/receptionist/practice-assignments' })
    expect(out.find(m => m.rule === 'task-escalated')).toMatchObject({ priority: 'HIGH', audience: 'MANAGEMENT' })
    expect(taskHref({ entityType: 'LEAD', assigneeRole: 'ADMIN' })).toBe('/crm/follow-ups')
  })
  it('reports Practice Intelligence outcomes only when there are verified results', () => {
    expect(evaluateRules(snapshot({ impact: { month: '2026-12', slotsFilled: 0, hoursFilled: 0, treatmentsBooked: 0, appointmentsRecovered: 0, patientsReactivated: 0, deliveredValueUGX: 0 } }), DEFAULT_SCHEDULE).some(m => m.rule === 'impact')).toBe(false)
    const m = evaluateRules(snapshot({ impact: { month: '2026-12', slotsFilled: 3, hoursFilled: 4.5, treatmentsBooked: 2, appointmentsRecovered: 0, patientsReactivated: 0, deliveredValueUGX: 1_500_000 } }), DEFAULT_SCHEDULE).find(x => x.rule === 'impact')!
    expect(m.body).toBe('This month, actions taken on Practice Intelligence recommendations are linked to: 3 open slots filled (4.5 h), 2 unscheduled treatments booked. UGX 1,500,000 of approved treatment has been delivered on those visits.')
  })
  it('stays quiet on a clinic closure', () => {
    const closed = computeBriefing(input({ dayGoals: [{ day: '2026-12-01', businessGoalUGX: 0, source: 'VERSION', versionId: 'v', overrideId: null, closed: true, closureNote: 'Public holiday' }] }))
    const out = evaluateRules(snapshot({ today: closed }), DEFAULT_SCHEDULE)
    expect(out.some(m => ['open-time', 'shortfall-day'].includes(m.rule))).toBe(false)
  })
})

describe('Revalidating notifications for Sarah', () => {
  it('checks a "tomorrow" notification against today when opened the next day, and treats past days as history', () => {
    expect(effectiveView({ rule: 'briefing-tomorrow', scope: '2026-12-02', period: 'tomorrow' }, '2026-12-01')).toMatchObject({ historical: false, period: 'tomorrow' })
    expect(effectiveView({ rule: 'briefing-tomorrow', scope: '2026-12-02', period: 'tomorrow' }, '2026-12-02')).toMatchObject({ historical: false, period: 'today' })
    expect(effectiveView({ rule: 'briefing-morning', scope: '2026-12-01', period: 'today' }, '2026-12-03')).toMatchObject({ historical: true })
    expect(effectiveView({ rule: 'briefing-weekly', scope: '2026-11-23', period: 'week' }, '2026-12-01')).toMatchObject({ historical: true })
  })
})

describe('Reporting periods for summaries', () => {
  it('finds last week, last month and the period before', () => {
    const now = new Date('2026-12-01T05:00:00Z')
    expect(lastWeekRange(now)).toMatchObject({ startDate: '2026-11-23', endDate: '2026-11-29' })
    expect(lastMonthRange(now)).toMatchObject({ startDate: '2026-11-01', endDate: '2026-11-30' })
    expect(precedingRange(lastMonthRange(now), 'p')).toMatchObject({ startDate: '2026-10-01', endDate: '2026-10-31' })
    expect(precedingRange(lastWeekRange(now), 'p')).toMatchObject({ startDate: '2026-11-16', endDate: '2026-11-22' })
  })
})

describe('Business Goals: direct saves by authorised administrators', () => {
  const admin = { id: 'admin-1', name: 'Synthetic Manager' }
  const legacy = { weekdayProductionGoalUGX: 2_000_000, saturdayProductionGoalUGX: 1_000_000 }
  const empty: GoalStore = { versions: [], overrides: [] }
  const table = [0, 5_000_000, 5_000_000, 5_000_000, 5_000_000, 4_000_000, 2_000_000]

  it('grants direct authority to administrators by default, revocable per user', () => {
    expect(hasDirectGoalAuthority({ role: 'ADMIN', permissions: '{}' })).toBe(true)
    expect(hasDirectGoalAuthority({ role: 'ADMIN', permissions: '{"businessGoalsDirect":false}' })).toBe(false)
    expect(hasDirectGoalAuthority({ role: 'RECEPTIONIST', permissions: '{"businessGoalsDirect":true}' })).toBe(false)
  })
  it('applies a direct save from its effective date without rewriting history', () => {
    const r = saveVersionDirect(empty, { effectiveFrom: '2026-12-02', dailyProductionUGX: table, targets: EMPTY_TARGETS, note: null }, admin, '2026-12-01')
    expect(r.version).toMatchObject({ status: 'APPROVED', proposedById: 'admin-1', decidedById: 'admin-1' })
    expect(resolveDayGoal('2026-12-01', r.store, legacy, []).businessGoalUGX).toBe(2_000_000)
    expect(resolveDayGoal('2026-12-02', r.store, legacy, []).businessGoalUGX).toBe(5_000_000)
    expect(() => saveVersionDirect(empty, { effectiveFrom: '2026-11-30', dailyProductionUGX: table, targets: EMPTY_TARGETS, note: null }, admin, '2026-12-01')).toThrow(/past/)
  })
  it('leaves a delegated proposal waiting while the authorised administrator saves', () => {
    const p = proposeVersion(empty, { effectiveFrom: '2026-12-05', dailyProductionUGX: table.map(n => n / 2), targets: EMPTY_TARGETS, note: null }, { id: 'delegate', name: 'Delegate' }, '2026-12-01')
    const r = saveVersionDirect(p.store, { effectiveFrom: '2026-12-02', dailyProductionUGX: table, targets: EMPTY_TARGETS, note: null }, admin, '2026-12-01')
    expect(r.store.versions.map(v => v.status)).toEqual(['PENDING', 'APPROVED'])
  })
  it('applies one-day goals directly, latest save winning', () => {
    const a = saveOverrideDirect(empty, { date: '2026-12-03', goalUGX: 1_000_000, reason: 'Half day' }, admin, '2026-12-01', new Date('2026-12-01T08:00:00Z'))
    const b = saveOverrideDirect(a.store, { date: '2026-12-03', goalUGX: 1_500_000, reason: 'Revised' }, admin, '2026-12-01', new Date('2026-12-01T09:00:00Z'))
    expect(resolveDayGoal('2026-12-03', b.store, legacy, []).businessGoalUGX).toBe(1_500_000)
    expect(() => saveOverrideDirect(empty, { date: '2026-11-30', goalUGX: 1, reason: 'x' }, admin, '2026-12-01')).toThrow(/past/)
  })
  it('adds up period goals consistently from the daily goals', () => {
    const r = saveVersionDirect(empty, { effectiveFrom: '2026-12-01', dailyProductionUGX: table, targets: EMPTY_TARGETS, note: null }, admin, '2026-12-01')
    const week = goalsForRange('2026-11-30', '2026-12-06', r.store, legacy, [])
    const days = ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06'].map(d => resolveDayGoal(d, r.store, legacy, []).businessGoalUGX ?? 0)
    expect(week.totalUGX).toBe(days.reduce((s, n) => s + n, 0))
    expect(week.totalUGX).toBe(2_000_000 + 5_000_000 * 3 + 4_000_000 + 2_000_000 + 0)
  })
})
