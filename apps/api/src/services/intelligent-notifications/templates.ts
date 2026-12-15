import type { Briefing } from '../practice-intelligence/briefing'
import type { Candidate, NotificationFact, NotificationLink } from './deliver'
import type { BriefingKind } from './settings'

/**
 * Deterministic briefing templates. Every sentence is assembled from figures
 * the shared Practice Intelligence briefing already calculated, so a
 * notification can never disagree with the dashboard. No language model is
 * involved. Management versions carry money; reception and dentist versions
 * never do.
 */
export type Message = Omit<Candidate, 'recipients'>

export const ugx = (n: number) => `UGX ${Math.round(n).toLocaleString('en-US')}`
export const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
export function hoursText(minutes: number): string {
  const h = Math.round(minutes / 30) / 2
  if (h === 0 && minutes > 0) return `${Math.round(minutes)} minutes`
  return `${h % 1 === 0 ? h.toFixed(0) : h.toFixed(1)} ${h === 1 ? 'hour' : 'hours'}`
}
const is = (n: number) => (n === 1 ? 'is' : 'are')
const piHref = (section: string, period: string) => `/practice-intelligence?period=${period}#${section}`
const sentence = (parts: Array<string | false | null | undefined>) => parts.filter(Boolean).join(' ')

function patientsPhrase(b: Briefing): string {
  // Unique patients and appointments are both stated when they differ.
  return b.patients.appointments > b.patients.booked
    ? `${count(b.patients.booked, 'patient')} (${count(b.patients.appointments, 'appointment')})`
    : count(b.patients.booked, 'patient')
}

function goalClause(value: number, goal: number | null, noun: string): string {
  if (!goal) return ''
  return value >= goal ? `, ${ugx(value - goal)} above your ${noun} goal of ${ugx(goal)}` : `, ${ugx(goal - value)} below your ${noun} goal of ${ugx(goal)}`
}

function topOpportunities(b: Briefing, n = 3): string[] {
  return b.opportunities.slice(0, n).map(o => `${o.title}${o.valueUGX ? ` (${ugx(o.valueUGX)})` : ''}`)
}

function attendanceText(b: Briefing): string | null {
  if (b.attendance.denominator === 0) return null
  return `${b.attendance.ratePercent ?? 0}% attendance: ${b.attendance.attended} of ${b.attendance.denominator} resolved visits`
}

function productionCaveat(b: Briefing): string | null {
  if (b.production.status !== 'INCOMPLETE') return null
  const parts: string[] = []
  if (b.production.completedVisitsWithoutEntry > 0) parts.push(`${count(b.production.completedVisitsWithoutEntry, 'completed visit')} still ${b.production.completedVisitsWithoutEntry === 1 ? 'needs' : 'need'} treatment recorded`)
  if (b.production.pendingCount > 0) parts.push(`${count(b.production.pendingCount, 'entry', 'entries')} ${is(b.production.pendingCount)} waiting for approval`)
  return parts.length ? `This figure is not final: ${parts.join(' and ')}.` : null
}

const fact = (label: string, value: string): NotificationFact => ({ label, value })
const link = (label: string, href: string): NotificationLink => ({ label, href })

// ── Management briefings ───────────────────────────────────────────────────

export function morningBriefing(b: Briefing): Message {
  const unconfirmed = b.patients.unconfirmed
  const body = sentence([
    `Good morning! You have ${patientsPhrase(b)} expected today, with booked treatments worth ${ugx(b.scheduled.totalUGX)}${goalClause(b.scheduled.totalUGX, b.goal.businessUGX, 'daily')}.`,
    b.capacity.freeMinutesRemaining >= 15 && `There ${b.capacity.freeMinutesRemaining >= 90 ? 'are' : 'is'} ${hoursText(b.capacity.freeMinutesRemaining)} of dentist time still available.`,
    unconfirmed > 0 && `${count(unconfirmed, 'appointment')} ${is(unconfirmed)} not confirmed yet.`,
    b.opportunities.length > 0 && `Today's priorities: ${topOpportunities(b).join('; ')}.`,
  ])
  return {
    category: 'PRACTICE_INTELLIGENCE', priority: 'NORMAL', briefing: 'morning',
    title: `Morning briefing: ${count(b.patients.booked, 'patient')} expected today`,
    body, pushBody: 'Your morning business briefing is ready.',
    href: piHref('briefing', 'today'), rule: 'briefing-morning', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'today',
      why: 'A quick picture of the day so the team can fill open time and confirm patients early.',
      facts: [
        fact('Patients expected', String(b.patients.booked)), fact('Appointments', String(b.patients.appointments)),
        fact('Value of booked treatments', ugx(b.scheduled.totalUGX)), fact('Daily treatment value goal', b.goal.businessUGX === null ? 'Not set' : ugx(b.goal.businessUGX)),
        fact('Available dentist time', hoursText(b.capacity.freeMinutesRemaining)), fact('Unconfirmed appointments', String(unconfirmed)),
      ],
      links: [link("Today's briefing", piHref('briefing', 'today')), link('Smart Scheduling', piHref('scheduling', 'today')), link('Action Centre', piHref('actions', 'today'))],
      nextSteps: topOpportunities(b),
    },
  }
}

export function middayBriefing(b: Briefing): Message {
  const goal = b.goal.businessUGX
  const confirmed = b.production.status !== 'INCOMPLETE'
  const body = sentence([
    `Midday check-in: ${count(b.attendance.attended, 'patient')} ${b.attendance.attended === 1 ? 'has' : 'have'} attended so far, and ${ugx(b.production.approvedUGX)} in completed treatments has been recorded`
      + (goal && confirmed ? ` — ${b.goal.achievedPercent ?? 0}% of today's goal of ${ugx(goal)}.` : '.'),
    productionCaveat(b),
    b.patients.appointmentsAhead > 0 ? `${count(b.patients.appointmentsAhead, 'appointment')} ${b.patients.appointmentsAhead === 1 ? 'remains' : 'remain'} this afternoon, with ${ugx(b.scheduled.aheadUGX)} of scheduled treatment still ahead.` : 'No further appointments are booked today.',
    b.opportunities.length > 0 && `Needs attention: ${topOpportunities(b, 2).join('; ')}.`,
  ])
  return {
    category: 'PRACTICE_INTELLIGENCE', priority: 'NORMAL', briefing: 'midday',
    title: goal && confirmed ? `Midday: ${b.goal.achievedPercent ?? 0}% of today's goal recorded` : confirmed ? `Midday: ${count(b.attendance.attended, 'patient')} seen so far` : 'Midday: treatment value not confirmed',
    body, pushBody: 'Your midday progress update is ready.',
    href: piHref('briefing', 'today'), rule: 'briefing-midday', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'today',
      why: 'Half-way through the day there is still time to act on gaps.',
      facts: [
        fact('Patients attended so far', String(b.attendance.attended)), fact('Value of completed treatments', ugx(b.production.approvedUGX)),
        fact('Progress towards goal', goal ? (confirmed ? `${b.goal.achievedPercent ?? 0}% of ${ugx(goal)}` : 'Not confirmed — treatment records are incomplete') : 'No goal set'),
        fact('Remaining appointments', String(b.patients.appointmentsAhead)), fact('Treatment records', b.production.status === 'INCOMPLETE' ? 'Incomplete' : 'Up to date'),
      ],
      links: [link("Today's briefing", piHref('briefing', 'today')), link('Treatment Performance', piHref('production', 'today')), link('Action Centre', piHref('actions', 'today'))],
      nextSteps: topOpportunities(b, 2),
    },
  }
}

export function tomorrowBriefing(b: Briefing): Message {
  const body = sentence([
    `Getting ready for tomorrow: ${patientsPhrase(b)} ${b.patients.booked === 1 ? 'is' : 'are'} booked, with booked treatments worth ${ugx(b.scheduled.totalUGX)}${goalClause(b.scheduled.totalUGX, b.goal.businessUGX, 'daily')}.`,
    b.capacity.freeMinutesRemaining >= 15 && `${hoursText(b.capacity.freeMinutesRemaining)} of dentist time is still open.`,
    b.patients.unconfirmed > 0 && `${count(b.patients.unconfirmed, 'appointment')} ${is(b.patients.unconfirmed)} not confirmed yet.`,
    b.opportunities.length > 0 && `To improve tomorrow: ${topOpportunities(b).join('; ')}.`,
  ])
  return {
    category: 'PRACTICE_INTELLIGENCE', priority: 'NORMAL', briefing: 'tomorrow',
    title: `Tomorrow: ${count(b.patients.booked, 'patient')} booked`,
    body, pushBody: "Tomorrow's preparation briefing is ready.",
    href: piHref('briefing', 'tomorrow'), rule: 'briefing-tomorrow', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'tomorrow',
      why: 'Confirming patients and filling gaps the afternoon before is the cheapest way to protect tomorrow.',
      facts: [
        fact("Tomorrow's patients", String(b.patients.booked)), fact('Appointments', String(b.patients.appointments)),
        fact('Value of booked treatments', ugx(b.scheduled.totalUGX)), fact('Daily goal', b.goal.businessUGX === null ? 'Not set' : ugx(b.goal.businessUGX)),
        fact('Available dentist time', hoursText(b.capacity.freeMinutesRemaining)), fact('Unconfirmed appointments', String(b.patients.unconfirmed)),
      ],
      links: [link("Tomorrow's briefing", piHref('briefing', 'tomorrow')), link('Smart Scheduling', piHref('scheduling', 'tomorrow'))],
      nextSteps: topOpportunities(b),
    },
  }
}

export function endOfDayBriefing(b: Briefing, extra: { overdueTasks: number }): Message {
  const goal = b.goal.businessUGX
  const approved = b.production.approvedUGX
  const att = attendanceText(b)
  const missed: string[] = []
  if (b.capacity.unusedMinutes >= 60) missed.push(`${hoursText(b.capacity.unusedMinutes)} of dentist time went unbooked`)
  const rebook = b.opportunities.find(o => o.key === 'rebook-no-shows')
  if (rebook) missed.push(rebook.title.toLowerCase())
  const todo: string[] = []
  if (b.production.completedVisitsWithoutEntry > 0) todo.push(`${count(b.production.completedVisitsWithoutEntry, 'completed visit')} need${b.production.completedVisitsWithoutEntry === 1 ? 's' : ''} treatment recorded`)
  if (b.production.pendingCount > 0) todo.push(`${count(b.production.pendingCount, 'production entry', 'production entries')} awaiting approval`)
  const approvals = b.opportunities.find(o => o.key === 'approvals')
  if (approvals) todo.push(approvals.title.toLowerCase())
  if (extra.overdueTasks > 0) todo.push(`${count(extra.overdueTasks, 'staff task')} overdue`)
  const body = sentence([
    `Today ${count(b.attendance.attended, 'patient')} attended${b.attendance.noShows ? ` and ${count(b.attendance.noShows, 'patient')} missed ${b.attendance.noShows === 1 ? 'their appointment' : 'their appointments'}` : ''}${att ? ` (${att})` : ''}.`,
    b.production.status === 'INCOMPLETE'
      ? `Completed treatment records are incomplete. ${ugx(approved)} is recorded so far, but the result against the goal cannot be confirmed yet.`
      : goal ? (approved >= goal
      ? `Value of completed treatments was ${ugx(approved)}, ${ugx(approved - goal)} above your daily goal of ${ugx(goal)}. Well done!`
      : `Value of completed treatments was ${ugx(approved)}, ${ugx(goal - approved)} short of your daily goal of ${ugx(goal)} (${b.goal.achievedPercent ?? 0}%).`)
      : `Value of completed treatments was ${ugx(approved)}.`,
    b.production.status === 'ZERO' && 'All completed visits are recorded, so this is a genuine zero, not missing data.',
    missed.length > 0 && `Missed opportunities: ${missed.join('; ')}.`,
    todo.length > 0 && `Still to do: ${todo.join('; ')}.`,
  ])
  return {
    category: 'PRACTICE_INTELLIGENCE', priority: 'NORMAL', briefing: 'endOfDay',
    title: b.production.status === 'INCOMPLETE' ? "Today's treatment value is not confirmed" : goal ? `Today's results: ${b.goal.achievedPercent ?? 0}% of goal approved` : `Today's results: ${count(b.attendance.attended, 'patient')} seen`,
    body, pushBody: "Today's end-of-day summary is ready.",
    href: piHref('briefing', 'today'), rule: 'briefing-end-of-day', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'today',
      why: 'Closing the day with complete records keeps tomorrow’s figures and goals accurate.',
      facts: [
        fact('Attended', String(b.attendance.attended)), fact('Missed', String(b.attendance.noShows)),
        fact('Attendance', att ?? 'No resolved visits'), fact('Value of completed treatments', ugx(approved)),
        fact('Daily goal', goal === null ? 'Not set' : ugx(goal)), fact('Completed visits without production', String(b.production.completedVisitsWithoutEntry)),
        fact('Entries awaiting approval', String(b.production.pendingCount)),
      ],
      links: [link("Today's briefing", piHref('briefing', 'today')), link('Treatment Performance', piHref('production', 'today')), link('Action Centre', piHref('actions', 'today'))],
      nextSteps: todo,
    },
  }
}

export function trendText(current: number, previous: number): string | null {
  if (previous <= 0) return current > 0 ? null : null
  const change = Math.round(((current - previous) / previous) * 1000) / 10
  if (change === 0) return 'level with'
  return `${change > 0 ? 'up' : 'down'} ${Math.abs(change)}% on`
}

/** Weekly or monthly management summary for a completed period. */
export function periodSummary(kind: 'weekly' | 'monthly', last: Briefing, prior: Briefing, current: Briefing): Message {
  const noun = kind === 'weekly' ? 'week' : 'month'
  const goal = last.goal.businessUGX
  const approved = last.production.approvedUGX
  const trend = trendText(approved, prior.production.approvedUGX)
  const achievements: string[] = []
  if (goal && last.production.status !== 'INCOMPLETE' && approved >= goal) achievements.push(`${kind === 'weekly' ? 'weekly' : 'monthly'} treatment value goal achieved`)
  if (last.treatment.acceptanceRatePercent !== null && prior.treatment.acceptanceRatePercent !== null && last.treatment.acceptanceRatePercent > prior.treatment.acceptanceRatePercent) {
    achievements.push(`treatment acceptance improved from ${prior.treatment.acceptanceRatePercent}% to ${last.treatment.acceptanceRatePercent}%`)
  }
  if (last.attendance.ratePercent !== null && prior.attendance.ratePercent !== null && last.attendance.ratePercent > prior.attendance.ratePercent) {
    achievements.push(`attendance rose from ${prior.attendance.ratePercent}% to ${last.attendance.ratePercent}%`)
  }
  if (last.attendance.attended > prior.attendance.attended && prior.attendance.attended > 0) achievements.push(`${last.attendance.attended - prior.attendance.attended} more patients attended than the ${noun} before`)
  const priorities = topOpportunities(current)
  const body = sentence([
    `Last ${noun} ${last.production.status === 'INCOMPLETE' ? `${ugx(approved)} was recorded so far in completed treatments` : `you delivered ${ugx(approved)} in completed treatments`}${goal && last.production.status !== 'INCOMPLETE' ? ` — ${last.goal.achievedPercent ?? 0}% of the ${ugx(goal)} goal` : ''}${trend && last.production.status !== 'INCOMPLETE' ? `, ${trend} the ${noun} before` : ''}.`,
    productionCaveat(last),
    `${count(last.attendance.attended, 'patient')} attended${attendanceText(last) ? ` (${attendanceText(last)})` : ''}${last.patients.newPatients ? `, and ${count(last.patients.newPatients, 'new patient')} registered` : ''}.`,
    last.treatment.acceptanceRatePercent !== null && `Treatment acceptance was ${last.treatment.acceptanceRatePercent}% (${last.treatment.accepted} of ${last.treatment.presented} plans).`,
    achievements.length > 0 && `Achievements: ${achievements.join('; ')}.`,
    current.unscheduled.totalCount > 0 && `${count(current.unscheduled.acceptedCount, 'accepted treatment')} ${current.unscheduled.acceptedCount === 1 ? 'is' : 'are'} not scheduled yet and ${count(current.unscheduled.plannedCount, 'plan')} ${current.unscheduled.plannedCount === 1 ? 'is' : 'are'} awaiting a decision.`,
    priorities.length > 0 && `Recommended priorities: ${priorities.join('; ')}.`,
  ])
  return {
    category: 'BUSINESS', priority: 'NORMAL', briefing: kind,
    title: last.production.status === 'INCOMPLETE'
      ? `${kind === 'weekly' ? 'Weekly' : 'Monthly'} summary: treatment value not confirmed`
      : `${kind === 'weekly' ? 'Weekly' : 'Monthly'} summary: ${ugx(approved)} recorded${goal ? ` (${last.goal.achievedPercent ?? 0}% of goal)` : ''}`,
    body, pushBody: `Your ${kind} business summary is ready.`,
    href: piHref('briefing', kind === 'weekly' ? 'week' : 'month'), rule: `briefing-${kind}`, scope: last.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: kind === 'weekly' ? 'week' : 'month',
      why: `A ${noun}-on-${noun} view of growth, with the opportunities that matter most next.`,
      facts: [
        fact(`Value of completed treatments (last ${noun})`, ugx(approved)), fact(`Previous ${noun}`, ugx(prior.production.approvedUGX)),
        fact('Goal', goal === null ? 'Not set' : ugx(goal)), fact('Patients attended', String(last.attendance.attended)),
        fact('Treatment acceptance', last.treatment.acceptanceRatePercent === null ? 'No plans presented' : `${last.treatment.acceptanceRatePercent}%`),
        fact('New patients', String(last.patients.newPatients)),
      ],
      links: [link('Performance board', piHref('performance', kind === 'weekly' ? 'week' : 'month')), link('Intelligence Impact', piHref('impact', 'month')), link('Business Goals', piHref('goals', 'month'))],
      nextSteps: priorities,
    },
  }
}

// ── Reception and dentist briefings (no financial figures) ─────────────────

export function receptionMorning(b: Briefing): Message {
  const body = sentence([
    `Good morning! ${patientsPhrase(b)} ${b.patients.booked === 1 ? 'is' : 'are'} expected today.`,
    b.patients.unconfirmed > 0 && `${count(b.patients.unconfirmed, 'appointment')} ${is(b.patients.unconfirmed)} not confirmed yet.`,
    b.capacity.freeMinutesRemaining >= 30 && `There ${b.capacity.freeMinutesRemaining >= 90 ? 'are' : 'is'} ${hoursText(b.capacity.freeMinutesRemaining)} of open dentist time to fill.`,
    b.unscheduled.acceptedCount > 0 && `${count(b.unscheduled.acceptedCount, 'patient')} ${b.unscheduled.acceptedCount === 1 ? 'has' : 'have'} accepted treatment that is not booked yet.`,
  ])
  return {
    category: 'APPOINTMENTS', priority: 'NORMAL', briefing: 'morning',
    title: `Today: ${count(b.patients.booked, 'patient')} expected`, body, pushBody: "Today's schedule summary is ready.",
    href: '/receptionist/appointments', rule: 'briefing-morning-reception', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'today', why: 'Confirm patients early and fill open time from patients ready to book.',
      facts: [fact('Patients expected', String(b.patients.booked)), fact('Appointments', String(b.patients.appointments)), fact('Unconfirmed', String(b.patients.unconfirmed)), fact('Open dentist time', hoursText(b.capacity.freeMinutesRemaining)), fact('Accepted treatment not booked', String(b.unscheduled.acceptedCount))],
      links: [link('Appointments', '/receptionist/appointments'), link('Confirmations', '/receptionist/ai-suite/confirmation-dashboard'), link('Treatment follow-up', '/receptionist/crm/treatment-followup')],
    },
  }
}

export function receptionTomorrow(b: Briefing): Message {
  const body = sentence([
    `Tomorrow ${patientsPhrase(b)} ${b.patients.booked === 1 ? 'is' : 'are'} booked.`,
    b.patients.unconfirmed > 0 ? `${count(b.patients.unconfirmed, 'appointment')} still ${b.patients.unconfirmed === 1 ? 'needs' : 'need'} confirming before the clinic closes.` : 'Every appointment is confirmed.',
    b.capacity.freeMinutesRemaining >= 30 && `${hoursText(b.capacity.freeMinutesRemaining)} of dentist time is still open.`,
  ])
  return {
    category: 'APPOINTMENTS', priority: 'NORMAL', briefing: 'tomorrow',
    title: `Tomorrow: ${count(b.patients.booked, 'patient')} booked`, body, pushBody: "Tomorrow's schedule summary is ready.",
    href: '/receptionist/ai-suite/confirmation-dashboard', rule: 'briefing-tomorrow-reception', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'tomorrow', why: 'Unconfirmed appointments are the most common cause of empty chairs.',
      facts: [fact("Tomorrow's patients", String(b.patients.booked)), fact('Unconfirmed', String(b.patients.unconfirmed)), fact('Open dentist time', hoursText(b.capacity.freeMinutesRemaining))],
      links: [link('Confirmations', '/receptionist/ai-suite/confirmation-dashboard'), link('Appointments', '/receptionist/appointments')],
    },
  }
}

export function dentistMorning(b: Briefing, name: string): Message {
  const body = sentence([
    `Good morning, Dr. ${name}. You have ${patientsPhrase(b)} booked today.`,
    b.capacity.freeMinutesRemaining >= 30 ? `There ${b.capacity.freeMinutesRemaining >= 90 ? 'are' : 'is'} ${hoursText(b.capacity.freeMinutesRemaining)} of open time in your schedule; reception can fill it from patients ready for treatment.` : 'Your schedule is fully booked.',
    b.patients.unconfirmed > 0 && `${count(b.patients.unconfirmed, 'of your appointments', 'of your appointments')} ${is(b.patients.unconfirmed)} not confirmed yet.`,
  ])
  return {
    category: 'APPOINTMENTS', priority: 'NORMAL', briefing: 'morning',
    title: `Your day: ${count(b.patients.booked, 'patient')}`, body, pushBody: 'Your schedule for today is ready.',
    href: '/doctor/my-schedule', rule: 'briefing-morning-dentist', scope: b.startDate, fingerprint: 'sent',
    context: {
      kind: 'briefing', period: 'today', why: 'Your own schedule for the day.',
      facts: [fact('Your patients today', String(b.patients.booked)), fact('Your appointments', String(b.patients.appointments)), fact('Open time in your schedule', hoursText(b.capacity.freeMinutesRemaining)), fact('Unconfirmed', String(b.patients.unconfirmed))],
      links: [link('My schedule', '/doctor/my-schedule'), link('Live flow', '/doctor/flow')],
    },
  }
}

export const BRIEFING_TITLES: Record<BriefingKind, string> = {
  morning: 'Morning briefing', midday: 'Midday briefing', tomorrow: "Tomorrow's preparation", endOfDay: 'End-of-day briefing',
  weekly: 'Weekly summary', monthly: 'Monthly summary',
}
