import { isAttended, isCancelled, isNoShow, isRescheduled, lifecycleStage } from './lifecycle'
import { operationalGoal, type DayGoal, type GoalTargets } from './goals'
import { timeframe, type PeriodKey, type PeriodRange } from './periods'

/**
 * Executive briefing. Deterministic: every sentence is assembled from
 * figures calculated from clinic records. Scheduled treatment value and
 * approved (completed) production are kept apart throughout.
 */

export type BriefingAppointment = {
  id: string
  patientId: string
  doctorId: string
  status: string
  startAt: Date
  endAt: Date
  arrivedAt: Date | null
  staffConfirmedAt: Date | null
  treatmentPlanId: string | null
  /** Standard fee of the booked service. Used only for visits not linked to a treatment plan. */
  servicePriceUGX: number
}

/**
 * For each treatment plan linked to a visit: the plan value not yet delivered
 * before the period started, and how many live or attended visits are linked
 * to it from the period start onward. The remaining value is shared evenly
 * across those visits, so a multi-visit plan is never counted more than once
 * and a partly completed plan only counts what is left.
 */
export type PlanShare = { remainingUGX: number; remainingVisits: number }

export type ScheduledValue = {
  totalUGX: number
  planLinkedUGX: number
  standardFeeUGX: number
  planLinkedVisits: number
  standardFeeVisits: number
  unpricedVisits: number
  plansCounted: number
}

/** Appointments that represent intended treatment: not cancelled, rescheduled or missed. */
export function countsAsScheduled(status: string): boolean {
  return !isCancelled(status) && !isRescheduled(status) && !isNoShow(status) && lifecycleStage(status) !== 'IMPORTED'
}

export function scheduledTreatmentValue(appointments: BriefingAppointment[], plans: Map<string, PlanShare>): ScheduledValue {
  const out: ScheduledValue = { totalUGX: 0, planLinkedUGX: 0, standardFeeUGX: 0, planLinkedVisits: 0, standardFeeVisits: 0, unpricedVisits: 0, plansCounted: 0 }
  const plansSeen = new Set<string>()
  for (const a of appointments) {
    if (!countsAsScheduled(a.status)) continue
    const plan = a.treatmentPlanId ? plans.get(a.treatmentPlanId) : undefined
    if (plan) {
      const share = plan.remainingUGX > 0 ? plan.remainingUGX / Math.max(1, plan.remainingVisits) : 0
      out.planLinkedUGX += share
      out.planLinkedVisits++
      plansSeen.add(a.treatmentPlanId!)
    } else if (a.servicePriceUGX > 0) {
      out.standardFeeUGX += a.servicePriceUGX
      out.standardFeeVisits++
    } else {
      out.unpricedVisits++
    }
  }
  out.planLinkedUGX = Math.round(out.planLinkedUGX)
  out.totalUGX = out.planLinkedUGX + out.standardFeeUGX
  out.plansCounted = plansSeen.size
  return out
}

export type BriefingDay = {
  day: string
  /** Dentist minutes available after absences, blocked time and closures. */
  availableMinutes: number
  /** Dentist minutes on a normal day of this weekday (no absences or closures). */
  normalMinutes: number
  /** Open, bookable minutes in slots of at least 15 minutes, counted from now onward. */
  freeMinutesRemaining: number
  /** Available minutes with no booking (whole day, past or future). */
  unusedMinutes: number
  /** Scheduled dentist minutes still ahead of now (0 once every session has ended). */
  remainingShiftMinutes?: number
}

export type BriefingInput = {
  range: PeriodRange
  now: Date
  appointments: BriefingAppointment[]
  planShares: Map<string, PlanShare>
  days: BriefingDay[]
  dayGoals: DayGoal[]
  targets: GoalTargets
  production: { approvedUGX: number; pendingCount: number; pendingUGX: number; completedVisitsWithoutEntry: number }
  treatment: { presented: number; accepted: number; acceptanceRatePercent: number | null }
  attendance: { attended: number; noShows: number; ratePercent: number | null; unresolved: number }
  utilisationPercent: number | null
  unscheduled: { acceptedCount: number; acceptedPatientCount: number; acceptedUGX: number; plannedCount: number; plannedPatientCount: number; plannedUGX: number; onHoldCount: number; totalPatientCount: number }
  noShowsNotRebooked: number
  newPatients: number
  satisfaction: { averageRating: number | null; responses: number; lowRatings: number }
  collections: { recorded: boolean; collectedUGX: number; invoicedUGX: number; outstandingUGX: number }
  recallDue: number
  actionsAwaitingApproval: number
}

export const HEADLINES: Record<PeriodKey, string> = {
  yesterday: "Here's how you performed yesterday!",
  today: "Here's what's going on today!",
  tomorrow: "Let's make tomorrow a great day!",
  week: "Here's how your week is shaping up!",
  month: "Here's how your business is growing!",
}

export const ugxText = (n: number) => `UGX ${Math.round(n).toLocaleString('en-US')}`
const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`
const hoursText = (minutes: number) => {
  const h = Math.round(minutes / 30) / 2
  if (h === 0 && minutes > 0) return `${Math.round(minutes)} minutes`
  return `${h % 1 === 0 ? h.toFixed(0) : h.toFixed(1)} ${h === 1 ? 'hour' : 'hours'}`
}

export type Opportunity = {
  key: string
  title: string
  detail: string
  count: number
  valueUGX: number | null
  section: string
  priority: 'high' | 'medium' | 'low'
}

/**
 * Distinguishes genuine zero production from production that is missing
 * because completed visits have no entry yet.
 *  RECORDED   approved production exists and no completed visit lacks an entry
 *  INCOMPLETE completed visits still need treatment recorded (figures are provisional)
 *  ZERO       visits were completed, all recorded, and nothing was approved
 *  NOT_YET    the period has not happened yet / no completed visits
 */
export type ProductionStatus = 'RECORDED' | 'INCOMPLETE' | 'ZERO' | 'NOT_YET'
export function productionStatus(tf: 'past' | 'future' | 'current', approvedUGX: number, p: { pendingCount: number; completedVisitsWithoutEntry: number }, attended: number): ProductionStatus {
  if (p.completedVisitsWithoutEntry > 0 || p.pendingCount > 0) return 'INCOMPLETE'
  if (approvedUGX > 0) return 'RECORDED'
  if (tf === 'future' || attended === 0) return p.pendingCount > 0 ? 'INCOMPLETE' : 'NOT_YET'
  return p.pendingCount > 0 ? 'INCOMPLETE' : 'ZERO'
}

export function computeBriefing(input: BriefingInput) {
  const { range, now } = input
  const tf = timeframe(range)
  const nowMs = now.getTime()
  const scheduledAppts = input.appointments.filter(a => countsAsScheduled(a.status))
  const scheduled = scheduledTreatmentValue(input.appointments, input.planShares)
  const ahead = scheduledTreatmentValue(input.appointments.filter(a => a.startAt.getTime() > nowMs && !isAttended(a.status, a.arrivedAt)), input.planShares)
  const patientsBooked = new Set(scheduledAppts.map(a => a.patientId)).size
  const patientsAhead = new Set(scheduledAppts.filter(a => a.startAt.getTime() > nowMs && !isAttended(a.status, a.arrivedAt)).map(a => a.patientId)).size
  const unconfirmed = scheduledAppts.filter(a => a.startAt.getTime() > nowMs && a.status === 'PENDING' && !a.staffConfirmedAt).length

  // ── Goals ────────────────────────────────────────────────────────────────
  const dayInfo = new Map(input.days.map(d => [d.day, d]))
  const goalRows = input.dayGoals.map(g => {
    const info = dayInfo.get(g.day)
    return {
      ...g,
      operationalGoalUGX: operationalGoal(g.businessGoalUGX, info?.availableMinutes ?? 0, info?.normalMinutes ?? 0),
    }
  })
  const configured = goalRows.some(g => g.businessGoalUGX !== null)
  const businessGoal = configured ? goalRows.reduce((s, g) => s + (g.businessGoalUGX ?? 0), 0) : null
  const opGoal = configured ? goalRows.reduce((s, g) => s + (g.operationalGoalUGX ?? 0), 0) : null
  const closedDays = goalRows.filter(g => g.closed).length
  const remainingWorkingDays = goalRows.filter(g => g.day >= range.today && (g.businessGoalUGX ?? 0) > 0).length
  const approved = input.production.approvedUGX
  const status = productionStatus(tf, approved, input.production, input.attendance.attended)
  const productionComplete = status !== 'INCOMPLETE'
  const projected = approved + ahead.totalUGX
  const freeRemaining = input.days.reduce((s, d) => s + d.freeMinutesRemaining, 0)
  const unused = input.days.reduce((s, d) => s + d.unusedMinutes, 0)
  const lostToAbsence = input.days.reduce((s, d) => s + Math.max(0, d.normalMinutes - d.availableMinutes), 0)
  const unscheduledCount = input.unscheduled.acceptedCount + input.unscheduled.plannedCount
  const unscheduledUGX = input.unscheduled.acceptedUGX + input.unscheduled.plannedUGX
  const pctOf = (n: number, d: number | null) => (d && d > 0 ? Math.round((n / d) * 1000) / 10 : null)

  // ── Narrative ────────────────────────────────────────────────────────────
  const narrative: string[] = []
  const notes: string[] = []
  let mood: 'good' | 'warn' | 'neutral' = 'neutral'
  const allClosed = goalRows.length > 0 && goalRows.every(g => g.closed)

  const scheduleVsGoal = (value: number, goal: number | null, noun: string) => {
    if (!goal) return ''
    if (value >= goal) { mood = 'good'; return `, which is ${ugxText(value - goal)} above your ${noun} goal` }
    mood = 'warn'
    return `, which is ${ugxText(goal - value)} still to be booked to reach your ${noun} goal`
  }
  const acceptedWaitingClause = input.unscheduled.acceptedCount > 0
    ? ` and ${plural(input.unscheduled.acceptedCount, 'accepted treatment plan')} ready to schedule`
    : ''

  const sessionsOver = range.period === 'today' && input.days.length > 0 && input.days.every(d => (d.remainingShiftMinutes ?? 1) === 0)
  if (range.period === 'today' || range.period === 'tomorrow') {
    const when = range.period === 'today' ? 'today' : 'tomorrow'
    if (allClosed) {
      narrative.push(`The clinic is closed ${when}${goalRows[0]?.closureNote ? ` (${goalRows[0].closureNote})` : ''}.`)
    } else if (patientsBooked === 0) {
      narrative.push(`No patients are booked ${when} yet.`)
      if (businessGoal) { mood = 'warn'; narrative.push(`Your ${when === 'today' ? 'daily' : 'daily'} goal is ${ugxText(businessGoal)}.`) }
    } else {
      const lead = range.period === 'today'
        ? sessionsOver ? `You had ${plural(patientsBooked, 'patient')} booked today` : `You have ${plural(patientsBooked, 'patient')} coming in today` : `Tomorrow you have ${plural(patientsBooked, 'patient')} booked`
      narrative.push(`${lead}, with booked treatments worth ${ugxText(scheduled.totalUGX)}.`)
    }
    if (range.period === 'today') {
      if (status === 'INCOMPLETE') {
        narrative.push(approved > 0
          ? `Completed treatment records are incomplete. ${ugxText(approved)} is recorded so far, but progress towards the goal cannot be confirmed until the missing records are completed.`
          : 'Completed treatment records are incomplete. Progress towards the goal is not yet available.')
      } else if (businessGoal && approved >= businessGoal) {
        mood = 'good'
        narrative.push(`Your team completed treatments worth ${ugxText(approved)} today, ${ugxText(approved - businessGoal)} above your daily goal. Well done to the team!`)
      } else if (approved > 0) {
        narrative.push(`Recorded completed treatments are worth ${ugxText(approved)} today${businessGoal ? `, with ${ugxText(businessGoal - approved)} remaining to reach the goal` : ''}.`)
      } else if (businessGoal) {
        narrative.push(`Today's treatment value goal is ${ugxText(businessGoal)}.`)
      }

    }
    if (!allClosed && sessionsOver) {
      narrative.push(`Today's clinic sessions have finished${input.unscheduled.acceptedCount > 0 ? `, and ${plural(input.unscheduled.acceptedCount, 'accepted treatment plan')} ${input.unscheduled.acceptedCount === 1 ? 'is' : 'are'} ready to schedule` : ''}.`)
    } else if (!allClosed) {
      if (freeRemaining >= 15) narrative.push(`You still have ${hoursText(freeRemaining)} of dentist time available${acceptedWaitingClause}.`)
      else if (unused >= 15) narrative.push(`The remaining appointment time today is booked. ${hoursText(unused)} was unbooked earlier in the day.`)
      else narrative.push('The remaining appointment time today is booked.')
    }
    if (range.period === 'today' && input.production.completedVisitsWithoutEntry > 0) {
      narrative.push(`${plural(input.production.completedVisitsWithoutEntry, 'completed visit')} still ${input.production.completedVisitsWithoutEntry === 1 ? 'needs' : 'need'} treatment recorded.`)
    }
    if (unconfirmed > 0) narrative.push(`${plural(unconfirmed, 'appointment')} ${unconfirmed === 1 ? 'is' : 'are'} not confirmed yet.`)
    if (businessGoal && opGoal !== null && opGoal < businessGoal && lostToAbsence >= 60) {
      narrative.push(`Your original daily goal is ${ugxText(businessGoal)}. Because ${hoursText(lostToAbsence)} of dentist time is unavailable, the time-adjusted guide is ${ugxText(opGoal)}. Your approved business goal has not changed.`)
    }
  } else if (range.period === 'yesterday') {
    const seen = input.attendance.attended
    if (allClosed) narrative.push('The clinic was closed yesterday.')
    else if (seen === 0 && input.attendance.noShows === 0 && patientsBooked === 0) narrative.push('No patients were booked yesterday.')
    else {
      narrative.push(`You saw ${plural(seen, 'patient')} yesterday${input.attendance.noShows ? `, and ${plural(input.attendance.noShows, 'patient')} missed ${input.attendance.noShows === 1 ? 'their appointment' : 'their appointments'}` : ''}.`)
    }
    if (status === 'INCOMPLETE') {
      narrative.push(approved > 0
        ? `Yesterday's completed treatment records are incomplete. ${ugxText(approved)} is recorded so far, but goal progress cannot be confirmed until the missing records are completed.`
        : `Yesterday's completed treatment records are incomplete, so goal progress cannot yet be confirmed.`)
    } else if (approved > 0 && businessGoal) {
      if (approved >= businessGoal) {
        mood = 'good'
        narrative.push(`Recorded completed treatment value was ${ugxText(approved)}, beating your daily goal of ${ugxText(businessGoal)} by ${ugxText(approved - businessGoal)}. Great work!`)
      } else {
        mood = 'warn'
        narrative.push(`Recorded completed treatment value was ${ugxText(approved)}, ${ugxText(businessGoal - approved)} short of your daily goal of ${ugxText(businessGoal)} (${pctOf(approved, businessGoal)}% achieved).`)
      }
    } else if (approved > 0) {
      narrative.push(`Recorded completed treatment value was ${ugxText(approved)}.`)
    } else if (scheduled.totalUGX > 0) {
      narrative.push(`Scheduled treatment was worth ${ugxText(scheduled.totalUGX)}, but no completed treatment value has been recorded for the day yet.`)
    }
    if (input.production.completedVisitsWithoutEntry > 0) {
      narrative.push(`Yesterday's results are not final: ${plural(input.production.completedVisitsWithoutEntry, 'completed visit')} still ${input.production.completedVisitsWithoutEntry === 1 ? 'needs' : 'need'} treatment recorded.`)
    }
    if (input.production.pendingCount > 0) narrative.push(`${plural(input.production.pendingCount, 'treatment record', 'treatment records')} worth ${ugxText(input.production.pendingUGX)} ${input.production.pendingCount === 1 ? 'is' : 'are'} waiting for approval.`)
    if (unused >= 60 && !allClosed) narrative.push(`${hoursText(unused)} of dentist time went unbooked.`)
    if (input.noShowsNotRebooked > 0) narrative.push(`${plural(input.noShowsNotRebooked, 'patient')} who missed ${input.noShowsNotRebooked === 1 ? 'has' : 'have'} not been rebooked yet.`)
  } else {
    const noun = range.period === 'week' ? 'weekly' : 'monthly'
    const span = range.period === 'week' ? 'this week' : 'this month'
    if (tf === 'future') {
      narrative.push(`${range.period === 'week' ? 'This week' : 'This month'} has booked treatment worth ${ugxText(scheduled.totalUGX)} so far${scheduleVsGoal(scheduled.totalUGX, businessGoal, noun)}.`)
    } else {
      const achieved = businessGoal && status !== 'INCOMPLETE' ? ` — ${pctOf(approved, businessGoal)}% of your ${noun} goal of ${ugxText(businessGoal)}` : ''
      narrative.push(status === 'INCOMPLETE'
        ? `Completed treatment records for ${span} are incomplete, so progress against the ${noun} goal cannot yet be confirmed.`
        : `So far ${span} you've completed treatments worth ${ugxText(approved)}${achieved}.`)
      if (status === 'INCOMPLETE') {
        if (ahead.totalUGX > 0) narrative.push(`Booked treatment worth ${ugxText(ahead.totalUGX)} is still ahead. It is kept separate from the recorded value until the missing treatment details are completed.`)
      } else if (businessGoal && approved >= businessGoal) {
        mood = 'good'
        narrative.push(`You've already reached your ${noun} goal — congratulations!`)
      } else if (ahead.totalUGX > 0) {
        const reach = businessGoal
          ? projected >= businessGoal ? ', enough to reach your goal if every visit goes ahead' : `, still ${ugxText(businessGoal - projected)} short of your goal`
          : ''
        mood = businessGoal ? (projected >= businessGoal ? 'good' : 'warn') : 'neutral'
        narrative.push(`Booked treatment worth ${ugxText(ahead.totalUGX)} is still ahead, which would bring you to ${ugxText(projected)}${reach}.`)
      } else if (businessGoal) {
        mood = 'warn'
      }
      if (range.period === 'month' && productionComplete && businessGoal && approved < businessGoal && remainingWorkingDays > 0) {
        narrative.push(`With ${plural(remainingWorkingDays, 'working day')} left, you need about ${ugxText((businessGoal - approved) / remainingWorkingDays)} per day to reach it.`)
      }
    }
    if (input.attendance.attended > 0) {
      narrative.push(`${plural(input.attendance.attended, 'patient')} attended${input.attendance.ratePercent !== null ? ` (${input.attendance.ratePercent}% attendance)` : ''}.`)
    }
    if (range.period === 'month' && (input.newPatients > 0 || input.treatment.acceptanceRatePercent !== null)) {
      const parts: string[] = []
      if (input.newPatients > 0) parts.push(`${plural(input.newPatients, 'new patient')} joined`)
      if (input.treatment.acceptanceRatePercent !== null) parts.push(`treatment acceptance is ${input.treatment.acceptanceRatePercent}%`)
      narrative.push(`${parts.join(' and ').replace(/^./, c => c.toUpperCase())}.`)
    }
    if (freeRemaining >= 60) {
      narrative.push(`${hoursText(freeRemaining)} of dentist time is still open${unscheduledCount > 0 ? `, and ${plural(unscheduledCount, 'patient')} ${unscheduledCount === 1 ? 'is' : 'are'} waiting to schedule treatment` : ''}.`)
    }
  }

  // ── Data notes (honest labelling) ────────────────────────────────────────
  if (scheduled.standardFeeVisits > 0) {
    notes.push(`${ugxText(scheduled.standardFeeUGX)} of scheduled value comes from standard service fees, because ${plural(scheduled.standardFeeVisits, 'visit')} ${scheduled.standardFeeVisits === 1 ? 'is' : 'are'} not linked to a treatment plan. ${ugxText(scheduled.planLinkedUGX)} comes from linked treatment plans.`)
  }
  if (scheduled.unpricedVisits > 0) notes.push(`${plural(scheduled.unpricedVisits, 'visit')} ${scheduled.unpricedVisits === 1 ? 'has' : 'have'} no price and ${scheduled.unpricedVisits === 1 ? 'is' : 'are'} not counted in scheduled value.`)
  if (!configured) notes.push('No treatment value goal is configured yet. Set one in Business Goals.')
  if (closedDays > 0 && !allClosed) notes.push(`${plural(closedDays, 'closed day')} ${closedDays === 1 ? 'has' : 'have'} no goal.`)
  if (!input.collections.recorded) notes.push('Payments are not recorded in Code Clinic yet, so Payments Received is shown as unavailable.')

  // ── Opportunities ────────────────────────────────────────────────────────
  const opportunities: Opportunity[] = []
  if (tf !== 'past' && freeRemaining >= 30 && !allClosed) {
    opportunities.push({ key: 'open-time', title: `${hoursText(freeRemaining)} of available dentist time`, detail: 'Use accepted treatments ready to book, the waitlist and patients due for routine check-ups.', count: Math.round(freeRemaining), valueUGX: null, section: 'scheduling', priority: range.period === 'today' || range.period === 'tomorrow' ? 'high' : 'medium' })
  }
  if (input.unscheduled.acceptedCount > 0) {
    opportunities.push({ key: 'accepted-unscheduled', title: `${plural(input.unscheduled.acceptedCount, 'accepted treatment')} not scheduled`, detail: 'Patients have agreed to treatment that has no upcoming appointment.', count: input.unscheduled.acceptedCount, valueUGX: input.unscheduled.acceptedUGX, section: 'scheduling', priority: 'high' })
  }
  if (input.unscheduled.plannedCount > 0) {
    opportunities.push({ key: 'planned-unscheduled', title: `${plural(input.unscheduled.plannedCount, 'treatment plan')} awaiting a decision`, detail: 'Presented plans with no appointment. Follow up respectfully; agreed follow-up dates are excluded.', count: input.unscheduled.plannedCount, valueUGX: input.unscheduled.plannedUGX, section: 'actions', priority: 'medium' })
  }
  if (unconfirmed > 0) opportunities.push({ key: 'unconfirmed', title: `${plural(unconfirmed, 'unconfirmed appointment')}`, detail: 'Reminder drafts are ready for staff to review and send.', count: unconfirmed, valueUGX: null, section: 'actions', priority: 'high' })
  if (input.production.completedVisitsWithoutEntry > 0) opportunities.push({ key: 'record-production', title: `${plural(input.production.completedVisitsWithoutEntry, 'completed visit')} without a treatment record`, detail: 'Record what was delivered so results are complete.', count: input.production.completedVisitsWithoutEntry, valueUGX: null, section: 'production', priority: 'high' })
  if (input.production.pendingCount > 0) opportunities.push({ key: 'approve-production', title: `${plural(input.production.pendingCount, 'treatment record', 'treatment records')} to approve`, detail: 'Review older entries against the treatment records before counting them.', count: input.production.pendingCount, valueUGX: input.production.pendingUGX, section: 'production', priority: 'medium' })
  if (input.noShowsNotRebooked > 0) opportunities.push({ key: 'rebook-no-shows', title: `${plural(input.noShowsNotRebooked, 'missed appointment')} not rebooked`, detail: 'Offer these patients a new time.', count: input.noShowsNotRebooked, valueUGX: null, section: 'scheduling', priority: 'medium' })
  if (input.recallDue > 0) opportunities.push({ key: 'recall', title: `${plural(input.recallDue, 'patient')} due for a routine check-up`, detail: 'A routine dental check-up is due or overdue and no appointment is booked.', count: input.recallDue, valueUGX: null, section: 'growth', priority: 'low' })
  if (input.satisfaction.lowRatings > 0) opportunities.push({ key: 'low-ratings', title: `${plural(input.satisfaction.lowRatings, 'low rating')} to follow up`, detail: 'Patients who rated their visit 3 or below.', count: input.satisfaction.lowRatings, valueUGX: null, section: 'experience', priority: 'medium' })
  if (input.actionsAwaitingApproval > 0) opportunities.push({ key: 'approvals', title: `${plural(input.actionsAwaitingApproval, 'recommendation')} awaiting approval`, detail: 'Approve and assign them in the Action Centre.', count: input.actionsAwaitingApproval, valueUGX: null, section: 'actions', priority: 'medium' })
  const rank = { high: 0, medium: 1, low: 2 }
  opportunities.sort((a, b) => rank[a.priority] - rank[b.priority] || (b.valueUGX ?? 0) - (a.valueUGX ?? 0))

  // ── Hero figure ──────────────────────────────────────────────────────────
  const hero = tf === 'future'
    ? { kind: 'scheduled' as const, label: 'Expected value of booked treatments', valueUGX: scheduled.totalUGX, goalUGX: businessGoal }
    : { kind: 'production' as const, label: 'Value of completed treatments', valueUGX: approved, goalUGX: businessGoal }
  const heroGap = productionComplete || hero.kind === 'scheduled'
    ? (hero.goalUGX ? hero.goalUGX - hero.valueUGX : null)
    : null

  return {
    period: range.period,
    label: range.label,
    headline: range.period === 'today' && productionComplete && businessGoal !== null && businessGoal > 0 && approved >= businessGoal
      ? (approved === businessGoal ? 'You have achieved today’s goal!' : 'You have exceeded today’s goal!')
      : HEADLINES[range.period],
    startDate: range.startDate,
    endDate: range.endDate,
    today: range.today,
    timeframe: tf,
    /** Every day in the period is a clinic closure (working calendar). */
    closed: allClosed,
    /** Today only: every dentist session has ended. */
    sessionsOver,
    mood,
    narrative,
    notes,
    hero: { ...hero, gapUGX: heroGap, percentOfGoal: productionComplete || hero.kind === 'scheduled' ? (hero.goalUGX ? pctOf(hero.valueUGX, hero.goalUGX) : null) : null },
    goal: {
      configured,
      businessUGX: businessGoal,
      operationalUGX: opGoal,
      achievedPercent: productionComplete ? pctOf(approved, businessGoal) : null,
      remainingUGX: productionComplete && businessGoal !== null ? Math.max(0, businessGoal - approved) : null,
      projectedUGX: projected,
      projectedPercent: productionComplete ? pctOf(projected, businessGoal) : null,
      remainingWorkingDays,
      closedDays,
      sources: [...new Set(goalRows.map(g => g.source))],
      days: goalRows.map(g => ({ day: g.day, businessGoalUGX: g.businessGoalUGX, operationalGoalUGX: g.operationalGoalUGX, closed: g.closed, source: g.source })),
    },
    scheduled: { ...scheduled, aheadUGX: ahead.totalUGX },
    production: { ...input.production, status },
    // Unique patients and appointment counts are reported side by side: one
    // patient can hold several appointments in a period.
    patients: {
      booked: patientsBooked, appointments: scheduledAppts.length, ahead: patientsAhead, appointmentsAhead: scheduledAppts.filter(a => a.startAt.getTime() > nowMs && !isAttended(a.status, a.arrivedAt)).length,
      attended: input.attendance.attended, noShows: input.attendance.noShows, unconfirmed, newPatients: input.newPatients,
    },
    // The rate's denominator is resolved visits (attended + missed); visits
    // still awaiting an outcome are excluded and shown separately.
    attendance: { ...input.attendance, denominator: input.attendance.attended + input.attendance.noShows, targetPercent: input.targets.attendancePercent },
    capacity: {
      availableMinutes: input.days.reduce((s, d) => s + d.availableMinutes, 0),
      normalMinutes: input.days.reduce((s, d) => s + d.normalMinutes, 0),
      freeMinutesRemaining: freeRemaining,
      unusedMinutes: unused,
      lostToAbsenceMinutes: lostToAbsence,
      sessionsFinished: sessionsOver,
      utilisationPercent: input.utilisationPercent,
      targetPercent: input.targets.capacityUtilisationPercent,
    },
    treatment: { ...input.treatment, targetPercent: input.targets.treatmentAcceptancePercent },
    unscheduled: { ...input.unscheduled, totalCount: unscheduledCount, totalUGX: unscheduledUGX },
    satisfaction: { ...input.satisfaction, targetRating: input.targets.satisfactionRating },
    collections: { ...input.collections, targetPercent: input.targets.collectionPercent, collectionPercent: input.collections.recorded ? pctOf(input.collections.collectedUGX, approved) : null },
    opportunities,
    generatedAt: now.toISOString(),
  }
}

export type Briefing = ReturnType<typeof computeBriefing>

