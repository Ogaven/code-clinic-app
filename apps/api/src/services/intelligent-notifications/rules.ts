import type { Briefing } from '../practice-intelligence/briefing'
import type { Audience } from './categories'
import type { Schedule } from './settings'
import { count, hoursText, ugx, type Message } from './templates'

/**
 * Event-driven notification rules. Pure: each rule reads a snapshot of
 * verified clinic records (built by snapshot.ts from the same services as
 * Practice Intelligence) and returns messages addressed to audiences. The
 * delivery engine then applies preferences, deduplication and cooldowns.
 *
 * A message's fingerprint encodes the condition it reports; while that does
 * not change, the message is never repeated.
 */
export type Overlap = { doctorId: string; doctorName: string; doctorUserId: string | null; day: string; first: { id: string; start: Date; end: Date }; second: { id: string; start: Date; end: Date } }
export type OverdueTask = { id: string; title: string; assignedToId: string; assigneeRole: string; entityType: string; dueAt: Date }

/** Where an assignee works on a task, by task type and the assignee's role. */
export function taskHref(task: Pick<OverdueTask, 'entityType' | 'assigneeRole'>): string {
  const pi = task.entityType === 'PRACTICE_INTELLIGENCE'
  switch (task.assigneeRole) {
    case 'RECEPTIONIST': return pi ? '/receptionist/practice-assignments' : '/receptionist/crm/follow-ups'
    case 'DOCTOR': return pi ? '/doctor/practice-assignments' : '/doctor/dashboard'
    default: return pi ? '/practice-intelligence/my-assignments' : '/crm/follow-ups'
  }
}
export type FeedbackItem = { id: string; rating: number; submittedAt: Date }
export type ImpactCounts = { month: string; slotsFilled: number; hoursFilled: number; treatmentsBooked: number; appointmentsRecovered: number; patientsReactivated: number; deliveredValueUGX: number }
export type DentistDay = { doctorId: string; userId: string; name: string; today: Briefing }

export type Snapshot = {
  now: Date
  /** Minutes since Kampala midnight. */
  minuteOfDay: number
  today: Briefing
  tomorrow: Briefing
  week: Briefing
  month: Briefing
  overlaps: Overlap[]
  overdueTasks: OverdueTask[]
  recentFeedback: FeedbackItem[]
  impact: ImpactCounts | null
  dentists: DentistDay[]
}

export type Addressed = Message & { audience: Audience; /** Restricts a DENTIST message to one dentist, or any message to one user. */ userId?: string }

const piHref = (section: string, period: string) => `/practice-intelligence?period=${period}#${section}`
const hm = (d: Date) => new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(11, 16)
const dayLabel = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
const NOON = 12 * 60

export function evaluateRules(s: Snapshot, schedule: Schedule): Addressed[] {
  const out: Addressed[] = []
  const t = s.today
  const th = schedule.thresholds
  const openToday = !t.closed

  // ── Achievements: goals reached ──────────────────────────────────────────
  for (const [b, noun, period] of [[t, 'daily', 'today'], [s.week, 'weekly', 'week'], [s.month, 'monthly', 'month']] as const) {
    const goal = b.goal.businessUGX
    if (!goal || goal <= 0 || b.production.approvedUGX < goal) continue
    const above = b.production.approvedUGX - goal
    out.push({
      audience: 'MANAGEMENT', category: 'ACHIEVEMENTS', priority: 'NORMAL',
      title: `${noun[0].toUpperCase()}${noun.slice(1)} treatment value goal ${above > 0 ? 'exceeded' : 'achieved'}`,
      body: `Congratulations! Your team has delivered ${ugx(b.production.approvedUGX)} in completed treatments ${period === 'today' ? 'today' : `this ${period}`}${above > 0 ? `, ${ugx(above)} above` : ', exactly meeting'} the ${noun} goal of ${ugx(goal)}.`,
      pushBody: `The ${noun} treatment value goal has been achieved.`,
      href: piHref('briefing', period), rule: `goal-achieved-${noun}`, scope: b.startDate, fingerprint: above > 0 ? 'exceeded' : 'met',
      context: { kind: 'event', period, why: 'The value comes from recorded completed treatments and reviewed corrections.', facts: [{ label: 'Value of completed treatments', value: ugx(b.production.approvedUGX) }, { label: `${noun} goal`, value: ugx(goal) }], links: [{ label: 'Open the briefing', href: piHref('briefing', period) }] },
    })
    out.push({
      audience: 'RECEPTION', category: 'ACHIEVEMENTS', priority: 'LOW',
      title: `The ${noun} treatment value goal has been achieved`, body: `Great teamwork! The clinic has reached its ${noun} treatment value goal.`,
      href: '/receptionist/dashboard', rule: `goal-achieved-${noun}`, scope: b.startDate, fingerprint: above > 0 ? 'exceeded' : 'met',
      context: { kind: 'event', period, facts: [], links: [] },
    })
    out.push({
      audience: 'DENTIST', category: 'ACHIEVEMENTS', priority: 'LOW',
      title: `The ${noun} treatment value goal has been achieved`, body: `Great teamwork! The clinic has reached its ${noun} treatment value goal.`,
      href: '/doctor/dashboard', rule: `goal-achieved-${noun}`, scope: b.startDate, fingerprint: above > 0 ? 'exceeded' : 'met',
      context: { kind: 'event', period, facts: [], links: [] },
    })
  }

  // ── Significant production shortfall (from midday, while there is time to act) ─
  const goal = t.goal.businessUGX
  if (openToday && goal && goal > 0 && s.minuteOfDay >= NOON && !t.sessionsOver && t.production.approvedUGX < goal) {
    const projected = t.goal.projectedUGX
    const gapPct = Math.round(((goal - projected) / goal) * 100)
    if (gapPct >= th.shortfallPercent) {
      out.push({
        audience: 'MANAGEMENT', category: 'BUSINESS', priority: 'HIGH',
        title: `Today is tracking ${gapPct}% below the treatment value goal`,
        body: `Value of completed treatments is ${ugx(t.production.approvedUGX)} and booked treatments still ahead is ${ugx(t.scheduled.aheadUGX)}, which would bring today to ${ugx(projected)}: ${ugx(goal - projected)} below the daily goal of ${ugx(goal)}.${t.capacity.freeMinutesRemaining >= 30 ? ` ${hoursText(t.capacity.freeMinutesRemaining)} of dentist time is still open.` : ''}${t.production.status === 'INCOMPLETE' ? ' Some completed visits are not recorded yet, so the real figure may be higher.' : ''}`,
        pushBody: "Today's treatment value is tracking below goal.",
        href: piHref('briefing', 'today'), rule: 'shortfall-day', scope: t.startDate, fingerprint: String(Math.floor(gapPct / 10) * 10), cooldownHours: 4,
        context: {
          kind: 'event', period: 'today', why: 'There is still time today to fill open slots or bring forward accepted treatment.',
          facts: [{ label: 'Value of completed treatments', value: ugx(t.production.approvedUGX) }, { label: 'Scheduled still ahead', value: ugx(t.scheduled.aheadUGX) }, { label: 'Projected', value: ugx(projected) }, { label: 'Daily goal', value: ugx(goal) }],
          links: [{ label: 'Smart Scheduling', href: piHref('scheduling', 'today') }, { label: 'Treatment Performance', href: piHref('production', 'today') }],
          nextSteps: ['Offer open time to patients with accepted treatment', 'Record treatment for completed visits'],
        },
      })
    }
  }

  // ── Available dentist time today (until mid-afternoon) ───────────────────
  if (openToday && s.minuteOfDay < 15 * 60 && t.capacity.freeMinutesRemaining >= th.openTimeMinutes) {
    const hours = hoursText(t.capacity.freeMinutesRemaining)
    const ready = t.unscheduled.acceptedCount
    const base = `You still have ${hours} of dentist time available today. Let's identify patients who are ready to schedule their treatment.`
    const fp = String(Math.floor(t.capacity.freeMinutesRemaining / 60))
    const facts = [{ label: 'Open dentist time today', value: hours }, { label: 'Accepted treatment not booked', value: String(ready) }]
    out.push({
      audience: 'MANAGEMENT', category: 'PRACTICE_INTELLIGENCE', priority: 'NORMAL',
      title: `${hours} of dentist time available today`,
      body: `${base}${ready > 0 ? ` ${count(ready, 'patient')} ${ready === 1 ? 'has' : 'have'} accepted treatment worth ${ugx(t.unscheduled.acceptedUGX)} that is not booked.` : ''}`,
      pushBody: 'There is open dentist time today.',
      href: piHref('scheduling', 'today'), rule: 'open-time', scope: t.startDate, fingerprint: fp,
      context: { kind: 'event', period: 'today', why: 'Unused dentist time cannot be recovered once the day has passed.', facts, links: [{ label: 'Smart Scheduling', href: piHref('scheduling', 'today') }, { label: 'Action Centre', href: piHref('actions', 'today') }], nextSteps: ['Open Smart Scheduling to see suggested patients for each gap'] },
    })
    out.push({
      audience: 'RECEPTION', category: 'APPOINTMENTS', priority: 'NORMAL',
      title: `${hours} of dentist time available today`,
      body: `${base}${ready > 0 ? ` ${count(ready, 'patient')} ${ready === 1 ? 'has' : 'have'} accepted treatment that is not booked.` : ''}`,
      pushBody: 'There is open dentist time today.',
      href: '/receptionist/crm/treatment-followup', rule: 'open-time', scope: t.startDate, fingerprint: fp,
      context: { kind: 'event', period: 'today', facts, links: [{ label: 'Treatment follow-up', href: '/receptionist/crm/treatment-followup' }, { label: 'Waitlist', href: '/receptionist/waitlist' }] },
    })
  }

  // ── Upcoming appointments awaiting confirmation (escalates late afternoon) ─
  const tm = s.tomorrow
  if (!tm.closed && tm.patients.unconfirmed > 0 && s.minuteOfDay >= 10 * 60) {
    const late = s.minuteOfDay >= 15 * 60
    const n = tm.patients.unconfirmed
    for (const audience of ['RECEPTION', 'MANAGEMENT'] as const) {
      out.push({
        audience, category: 'APPOINTMENTS', priority: late ? 'HIGH' : 'NORMAL',
        title: `${count(n, 'appointment')} tomorrow ${n === 1 ? 'is' : 'are'} not confirmed`,
        body: `${count(n, 'appointment')} for tomorrow (${dayLabel(tm.startDate)}) ${n === 1 ? 'has' : 'have'} not been confirmed yet.${late ? ' The clinic closes soon, so please confirm them now.' : ' Confirming them today protects tomorrow’s schedule.'}`,
        pushBody: 'Some of tomorrow’s appointments are not confirmed.',
        href: audience === 'RECEPTION' ? '/receptionist/ai-suite/confirmation-dashboard' : piHref('actions', 'tomorrow'),
        rule: 'unconfirmed-tomorrow', scope: tm.startDate, fingerprint: `${n}:${late ? 'late' : 'early'}`,
        context: { kind: 'event', period: 'tomorrow', why: 'Unconfirmed appointments are the most common cause of empty chairs.', facts: [{ label: 'Unconfirmed tomorrow', value: String(n) }, { label: 'Patients booked tomorrow', value: String(tm.patients.booked) }], links: [{ label: 'Confirmations', href: audience === 'RECEPTION' ? '/receptionist/ai-suite/confirmation-dashboard' : '/ai-suite/confirmation-dashboard' }] },
      })
    }
  }

  // ── Dentist absence reducing capacity ───────────────────────────────────
  for (const [b, when] of [[t, 'today'], [tm, 'tomorrow']] as const) {
    if (b.closed || b.capacity.lostToAbsenceMinutes < th.absenceMinutes) continue
    const lost = hoursText(b.capacity.lostToAbsenceMinutes)
    const fp = String(Math.round(b.capacity.lostToAbsenceMinutes / 30))
    out.push({
      audience: 'MANAGEMENT', category: 'BUSINESS', priority: 'NORMAL',
      title: `Dentist capacity reduced ${when}`,
      body: `${lost} of normal dentist time is unavailable ${when} because of absences or blocked time.${b.goal.operationalUGX !== null && b.goal.businessUGX ? ` Your adjusted daily goal is ${ugx(b.goal.operationalUGX)} instead of ${ugx(b.goal.businessUGX)}.` : ''}`,
      href: piHref('dentists', when), rule: 'absence', scope: b.startDate, fingerprint: fp,
      context: { kind: 'event', period: when, facts: [{ label: 'Unavailable dentist time', value: lost }, { label: 'Available dentist time', value: hoursText(b.capacity.availableMinutes) }], links: [{ label: 'Dentist performance', href: piHref('dentists', when) }] },
    })
    out.push({
      audience: 'RECEPTION', category: 'APPOINTMENTS', priority: 'NORMAL',
      title: `Dentist time reduced ${when}`,
      body: `${lost} of dentist time is unavailable ${when}. Please check that no booked patient is affected.`,
      href: '/receptionist/scheduling', rule: 'absence', scope: b.startDate, fingerprint: fp,
      context: { kind: 'event', period: when, facts: [{ label: 'Unavailable dentist time', value: lost }], links: [{ label: 'Scheduling', href: '/receptionist/scheduling' }] },
    })
  }

  // ── Overlapping appointments ────────────────────────────────────────────
  for (const o of s.overlaps) {
    const text = `Two appointments for Dr. ${o.doctorName} overlap on ${dayLabel(o.day)}: ${hm(o.first.start)}–${hm(o.first.end)} and ${hm(o.second.start)}–${hm(o.second.end)}. Please check whether one should be moved.`
    const common = { category: 'APPOINTMENTS' as const, priority: 'HIGH' as const, title: `Overlapping appointments for Dr. ${o.doctorName}`, body: text, pushBody: 'Two appointments overlap. Please review.', rule: 'overlap', scope: `${o.first.id}:${o.second.id}`, fingerprint: 'open' }
    const ctx = { kind: 'event' as const, facts: [{ label: 'Dentist', value: `Dr. ${o.doctorName}` }, { label: 'Day', value: dayLabel(o.day) }, { label: 'First', value: `${hm(o.first.start)}–${hm(o.first.end)}` }, { label: 'Second', value: `${hm(o.second.start)}–${hm(o.second.end)}` }], doctorId: o.doctorId }
    out.push({ ...common, audience: 'RECEPTION', href: '/receptionist/scheduling', context: { ...ctx, links: [{ label: 'Scheduling', href: '/receptionist/scheduling' }] } })
    out.push({ ...common, audience: 'MANAGEMENT', href: '/scheduling', context: { ...ctx, links: [{ label: 'Scheduling', href: '/scheduling' }] } })
    if (o.doctorUserId) out.push({ ...common, priority: 'NORMAL', audience: 'DENTIST', userId: o.doctorUserId, href: '/doctor/my-schedule', context: { ...ctx, links: [{ label: 'My schedule', href: '/doctor/my-schedule' }] } })
  }

  // ── Treatment awaiting scheduling (once a day, low priority) ────────────
  if (t.unscheduled.acceptedCount > 0) {
    const n = t.unscheduled.acceptedCount
    out.push({
      audience: 'MANAGEMENT', category: 'TREATMENT', priority: 'LOW',
      title: `${count(n, 'accepted treatment')} awaiting scheduling`,
      body: `${count(n, 'patient')} ${n === 1 ? 'has' : 'have'} accepted treatment worth ${ugx(t.unscheduled.acceptedUGX)} with no upcoming appointment. Separately, ${count(t.unscheduled.plannedCount, 'plan')} ${t.unscheduled.plannedCount === 1 ? 'is' : 'are'} still awaiting the patient's decision.`,
      href: piHref('scheduling', 'today'), rule: 'accepted-unscheduled', scope: t.startDate, fingerprint: String(n), cooldownHours: 24,
      context: { kind: 'event', period: 'today', facts: [{ label: 'Accepted, not scheduled', value: `${n} (${ugx(t.unscheduled.acceptedUGX)})` }, { label: 'Plans awaiting a decision', value: `${t.unscheduled.plannedCount} (${ugx(t.unscheduled.plannedUGX)})` }], links: [{ label: 'Smart Scheduling', href: piHref('scheduling', 'today') }] },
    })
    out.push({
      audience: 'RECEPTION', category: 'TREATMENT', priority: 'LOW',
      title: `${count(n, 'patient')} ready to schedule treatment`,
      body: `${count(n, 'patient')} ${n === 1 ? 'has' : 'have'} accepted treatment but no appointment yet.`,
      href: '/receptionist/crm/treatment-followup', rule: 'accepted-unscheduled', scope: t.startDate, fingerprint: String(n), cooldownHours: 24,
      context: { kind: 'event', period: 'today', facts: [{ label: 'Accepted, not scheduled', value: String(n) }], links: [{ label: 'Treatment follow-up', href: '/receptionist/crm/treatment-followup' }] },
    })
  }

  // ── Outstanding clinical treatment records (from late afternoon) ───────
  const yesterdayLike = t.sessionsOver || s.minuteOfDay >= 17 * 60
  if (yesterdayLike && t.production.completedVisitsWithoutEntry > 0) {
    const n = t.production.completedVisitsWithoutEntry
    out.push({
      audience: 'MANAGEMENT', category: 'TASKS', priority: 'NORMAL',
      title: `${count(n, 'completed visit')} without treatment recorded`,
      body: `${count(n, 'visit')} completed today ${n === 1 ? 'has' : 'have'} no completed treatment record yet. Until ${n === 1 ? 'it is' : 'they are'} recorded, today's production and goal progress are understated.`,
      href: piHref('production', 'today'), rule: 'production-missing', scope: t.startDate, fingerprint: String(n),
      context: { kind: 'event', period: 'today', why: 'Missing records mean the completed treatment value is incomplete.', facts: [{ label: 'Completed visits without an entry', value: String(n) }, { label: 'Entries awaiting approval', value: String(t.production.pendingCount) }], links: [{ label: 'Treatment Performance', href: piHref('production', 'today') }] },
    })
  }
  if (t.production.pendingCount > 0) {
    out.push({
      audience: 'MANAGEMENT', category: 'TASKS', priority: 'LOW',
      title: `${count(t.production.pendingCount, 'treatment record', 'treatment records')} to approve`,
      body: `${count(t.production.pendingCount, 'entry', 'entries')} worth ${ugx(t.production.pendingUGX)} ${t.production.pendingCount === 1 ? 'is' : 'are'} waiting for review or reconciliation.`,
      href: piHref('production', 'today'), rule: 'production-pending', scope: t.startDate, fingerprint: String(t.production.pendingCount), cooldownHours: 6,
      context: { kind: 'event', period: 'today', facts: [{ label: 'Awaiting approval', value: `${t.production.pendingCount} (${ugx(t.production.pendingUGX)})` }], links: [{ label: 'Treatment Performance', href: piHref('production', 'today') }] },
    })
  }

  // ── Patient feedback ────────────────────────────────────────────────────
  for (const f of s.recentFeedback.filter(f => f.rating <= th.lowRatingMax)) {
    out.push({
      audience: 'MANAGEMENT', category: 'PATIENT_EXPERIENCE', priority: 'HIGH',
      title: `A patient rated their visit ${f.rating}/5`,
      body: `A patient gave a rating of ${f.rating} out of 5 on ${dayLabel(new Date(f.submittedAt.getTime() + 3 * 3_600_000).toISOString().slice(0, 10))}. A personal follow-up within a day often recovers the relationship.`,
      pushBody: 'Important patient feedback received.',
      href: piHref('experience', 'week'), rule: 'feedback-low', scope: f.id, fingerprint: 'received',
      context: { kind: 'event', period: 'week', facts: [{ label: 'Rating', value: `${f.rating} / 5` }], links: [{ label: 'Patient experience', href: piHref('experience', 'week') }], nextSteps: ['Call the patient to understand what went wrong'] },
    })
  }
  const todayKey = t.startDate
  const fiveStars = s.recentFeedback.filter(f => f.rating === 5 && new Date(f.submittedAt.getTime() + 3 * 3_600_000).toISOString().slice(0, 10) === todayKey).length
  if (fiveStars > 0) {
    for (const audience of ['MANAGEMENT', 'RECEPTION'] as const) {
      out.push({
        audience, category: 'ACHIEVEMENTS', priority: 'LOW',
        title: `${count(fiveStars, 'patient')} rated their visit 5 stars today`,
        body: `Lovely work: ${count(fiveStars, 'patient')} gave today's visit the top rating.`,
        href: audience === 'MANAGEMENT' ? piHref('experience', 'today') : '/receptionist/dashboard', rule: 'feedback-positive', scope: todayKey, fingerprint: String(fiveStars), cooldownHours: 4,
        context: { kind: 'event', period: 'today', facts: [{ label: '5-star ratings today', value: String(fiveStars) }], links: [] },
      })
    }
  }

  // ── Overdue staff actions, escalating to management ─────────────────────
  for (const task of s.overdueTasks) {
    const overdueHours = (s.now.getTime() - task.dueAt.getTime()) / 3_600_000
    out.push({
      audience: 'MANAGEMENT', userId: task.assignedToId, category: 'TASKS', priority: 'NORMAL',
      title: 'An assigned task is overdue', body: `"${task.title}" was due ${hm(task.dueAt)} on ${dayLabel(new Date(task.dueAt.getTime() + 3 * 3_600_000).toISOString().slice(0, 10))}.`,
      pushBody: 'You have an overdue task.',
      href: taskHref(task), rule: 'task-overdue', scope: task.id, fingerprint: 'overdue',
      context: { kind: 'event', facts: [{ label: 'Task', value: task.title }], links: [{ label: 'Open my tasks', href: taskHref(task) }] },
    })
    if (overdueHours >= th.taskEscalationHours) {
      out.push({
        audience: 'MANAGEMENT', category: 'TASKS', priority: 'HIGH',
        title: 'A staff task is significantly overdue', body: `"${task.title}" has been overdue for ${Math.floor(overdueHours / 24) >= 1 ? count(Math.floor(overdueHours / 24), 'day') : count(Math.floor(overdueHours), 'hour')}. You may want to reassign it.`,
        pushBody: 'A staff task is significantly overdue.',
        href: task.entityType === 'PRACTICE_INTELLIGENCE' ? '/practice-intelligence/reviews' : '/crm/follow-ups', rule: 'task-escalated', scope: task.id, fingerprint: 'escalated',
        context: { kind: 'event', facts: [{ label: 'Task', value: task.title }, { label: 'Overdue for', value: `${Math.floor(overdueHours)} hours` }], links: [{ label: 'Review tasks', href: task.entityType === 'PRACTICE_INTELLIGENCE' ? '/practice-intelligence/reviews' : '/crm/follow-ups' }] },
      })
    }
  }

  // ── Verified Practice Intelligence outcomes ─────────────────────────────
  const i = s.impact
  if (i && (i.slotsFilled + i.treatmentsBooked + i.appointmentsRecovered + i.patientsReactivated) > 0) {
    const parts: string[] = []
    if (i.slotsFilled) parts.push(`${count(i.slotsFilled, 'open slot')} filled (${i.hoursFilled} h)`)
    if (i.treatmentsBooked) parts.push(`${count(i.treatmentsBooked, 'unscheduled treatment')} booked`)
    if (i.appointmentsRecovered) parts.push(`${count(i.appointmentsRecovered, 'missed or at-risk appointment')} recovered`)
    if (i.patientsReactivated) parts.push(`${count(i.patientsReactivated, 'patient')} reactivated`)
    out.push({
      audience: 'MANAGEMENT', category: 'ACHIEVEMENTS', priority: 'NORMAL',
      title: 'Verified results from Practice Intelligence',
      body: `This month, actions taken on Practice Intelligence recommendations are linked to: ${parts.join(', ')}.${i.deliveredValueUGX > 0 ? ` ${ugx(i.deliveredValueUGX)} of approved treatment has been delivered on those visits.` : ''}`,
      href: piHref('impact', 'month'), rule: 'impact', scope: i.month,
      fingerprint: `${i.slotsFilled}-${i.treatmentsBooked}-${i.appointmentsRecovered}-${i.patientsReactivated}`, cooldownHours: 24,
      context: { kind: 'event', period: 'month', why: 'Each outcome is linked to a completed recommendation and a later clinic record; open recommendations are not counted.', facts: parts.map(p => ({ label: 'Outcome', value: p })).concat(i.deliveredValueUGX > 0 ? [{ label: 'Approved treatment delivered', value: ugx(i.deliveredValueUGX) }] : []), links: [{ label: 'Intelligence Impact', href: piHref('impact', 'month') }] },
    })
  }

  // ── Dentist: open time in their own schedule ────────────────────────────
  for (const d of s.dentists) {
    const b = d.today
    // Only for dentists seeing patients today (a dentist with nothing booked may simply not be in).
    if (b.closed || b.patients.booked === 0 || s.minuteOfDay >= 15 * 60 || b.capacity.freeMinutesRemaining < th.openTimeMinutes) continue
    out.push({
      audience: 'DENTIST', userId: d.userId, category: 'APPOINTMENTS', priority: 'LOW',
      title: `${hoursText(b.capacity.freeMinutesRemaining)} open in your schedule today`,
      body: `You have ${hoursText(b.capacity.freeMinutesRemaining)} of open time today. Reception can see these gaps and fill them from patients ready for treatment.`,
      href: '/doctor/my-schedule', rule: 'open-time-dentist', scope: b.startDate, fingerprint: String(Math.floor(b.capacity.freeMinutesRemaining / 60)),
      context: { kind: 'event', period: 'today', doctorId: d.doctorId, facts: [{ label: 'Open time in your schedule', value: hoursText(b.capacity.freeMinutesRemaining) }], links: [{ label: 'My schedule', href: '/doctor/my-schedule' }] },
    })
  }

  return out
}

/** Overlaps between live appointments of the same dentist on the same day. */
export function findOverlaps(appts: Array<{ id: string; doctorId: string; startAt: Date; endAt: Date; status: string }>, live: (status: string) => boolean): Array<{ doctorId: string; first: { id: string; start: Date; end: Date }; second: { id: string; start: Date; end: Date } }> {
  const byDoctor = new Map<string, typeof appts>()
  for (const a of appts.filter(a => live(a.status))) byDoctor.set(a.doctorId, [...(byDoctor.get(a.doctorId) ?? []), a])
  const out: ReturnType<typeof findOverlaps> = []
  for (const [doctorId, list] of byDoctor) {
    const sorted = [...list].sort((a, b) => a.startAt.getTime() - b.startAt.getTime() || a.id.localeCompare(b.id))
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length && sorted[j].startAt < sorted[i].endAt; j++) {
        out.push({ doctorId, first: { id: sorted[i].id, start: sorted[i].startAt, end: sorted[i].endAt }, second: { id: sorted[j].id, start: sorted[j].startAt, end: sorted[j].endAt } })
      }
    }
  }
  return out
}
