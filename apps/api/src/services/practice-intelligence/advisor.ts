import { ugxText, type Briefing } from './briefing'
import type { PeriodKey } from './periods'

/**
 * Ask Your Advisor. Recognised business questions are answered
 * deterministically from the same calculations as the dashboard. Only
 * unrecognised questions fall back to the language model, and then only with
 * aggregate figures (no patient names, phone numbers or record IDs).
 */
export type AdvisorIntent =
  | 'yesterday' | 'today' | 'tomorrow' | 'week' | 'month-goal' | 'below-target' | 'dentist-time' | 'focus' | 'impact'
  | 'satisfaction' | 'fill-time' | 'payments' | 'top-treatment-dentist' | 'figure-source' | 'unknown'

const RULES: Array<{ intent: AdvisorIntent; test: RegExp }> = [
  { intent: 'payments', test: /money.*(received|collected)|payments? (received|collected)|how much.*paid/i },
  { intent: 'top-treatment-dentist', test: /(dentist|doctor).*(completed|delivered).*(most|highest)|(most|highest).*(completed treatment|treatment value)/i },
  { intent: 'figure-source', test: /where.*figure.*(from|come)|how.*(figure|value).*calculat/i },
  { intent: 'impact', test: /(value|benefit|roi|worth|deliver|impact).*(practice intelligence|intelligence|advisor|this (tool|system))|intelligence.*(deliver|value|impact)/i },
  { intent: 'below-target', test: /\bwhy\b.*(below|behind|short|miss|under|low)|(below|behind).*(target|goal)/i },
  { intent: 'satisfaction', test: /satisf|feedback|review|rating|patient experience|happier/i },
  { intent: 'fill-time', test: /\bfill\b|empty (slots?|chairs?|appointments?)|available (appointments?|slots?)|open (slots?|appointments?)|\bgaps?\b/i },
  { intent: 'dentist-time', test: /dentist|doctor|chair ?time|utili[sz]|capacity|time better|make better use/i },
  { intent: 'month-goal', test: /(on track|track|reach|achieve|hit).*(month|monthly)|month.*(goal|target)/i },
  { intent: 'focus', test: /focus|priorit|what should (we|our team|i) do|opportunit/i },
  { intent: 'yesterday', test: /yesterday/i },
  { intent: 'tomorrow', test: /tomorrow/i },
  { intent: 'week', test: /\bweek\b/i },
  { intent: 'today', test: /\btoday\b|right now|this morning|this afternoon/i },
]

export function classifyQuestion(question: string): AdvisorIntent {
  for (const rule of RULES) if (rule.test.test(question)) return rule.intent
  return 'unknown'
}

export const INTENT_PERIOD: Record<AdvisorIntent, PeriodKey> = {
  yesterday: 'yesterday', today: 'today', tomorrow: 'tomorrow', week: 'week', 'month-goal': 'month',
  'below-target': 'month', 'dentist-time': 'week', focus: 'today', impact: 'month', satisfaction: 'month', 'fill-time': 'today', payments: 'today', 'top-treatment-dentist': 'week', 'figure-source': 'today', unknown: 'month',
}

/**
 * The period a question is about. An explicit "yesterday", "tomorrow",
 * "this week" etc. wins over the intent's default, so "Why did we miss
 * yesterday's goal?" is answered from yesterday's figures.
 */
export function periodFor(intent: AdvisorIntent, question: string): PeriodKey {
  if (['yesterday', 'today', 'tomorrow', 'week', 'month-goal', 'impact'].includes(intent)) return INTENT_PERIOD[intent]
  if (/yesterday/i.test(question)) return 'yesterday'
  if (/tomorrow/i.test(question)) return 'tomorrow'
  if (/\btoday\b|right now/i.test(question)) return 'today'
  if (/\bweek\b/i.test(question)) return 'week'
  if (/\bmonth\b/i.test(question)) return 'month'
  return INTENT_PERIOD[intent]
}

export const SUGGESTED_QUESTIONS = [
  'How did we perform yesterday?',
  "Are we on track to achieve this month's goal?",
  'Why are we below our completed treatment value goal?',
  "How can we make better use of our dentists' time?",
  'Which opportunities should our team focus on today?',
  'What value has Practice Intelligence delivered this month?',
]

export type AdvisorLink = { label: string; section: string; period: PeriodKey }
export type AdvisorAnswer = {
  intent: AdvisorIntent
  period: PeriodKey
  answer: string[]
  figures: Array<{ label: string; value: string }>
  links: AdvisorLink[]
  basis: 'CLINIC_RECORDS' | 'AI_FROM_AGGREGATES'
}

type DentistRow = { name: string; productionUGX?: number; utilizationPercent: number | null; availableMinutes: number; occupiedMinutes: number; overruns: number; timedVisits: number; medianProcedureMinutes: number | null; medianBookedMinutes: number | null }
type ImpactLite = {
  attribution: { appointmentsRecovered: number; slotsFilled: number; hoursFilled: number; treatmentsBooked: number; patientsReactivated: number; deliveredValueUGX: number; collectedUGX: number | null; remindedAttended: number }
  activity: { recommendationsCreated: number; approved: number; completed: number; medianHoursToDecision: number | null; medianHoursToComplete: number | null }
  potential: { openRecommendationValueUGX: number }
}
type FindingLite = { title: string; metric: string; detail: string; severity: string }

const pct = (v: number | null | undefined) => (v === null || v === undefined ? 'not available' : `${v}%`)
const h = (m: number) => `${Math.round(m / 6) / 10} h`

export function answerDeterministic(intent: AdvisorIntent, ctx: {
  briefing: Briefing
  findings?: FindingLite[]
  dentists?: DentistRow[]
  impact?: ImpactLite
}): AdvisorAnswer | null {
  const b = ctx.briefing
  const period: PeriodKey = b.period
  const incomplete = b.production.status === 'INCOMPLETE'
  const goalFigures = [
    { label: incomplete ? 'Completed treatment value recorded so far' : b.hero.label, value: incomplete && b.hero.valueUGX === 0 ? 'Not yet available' : ugxText(b.hero.valueUGX) },
    ...(b.goal.businessUGX !== null ? [{ label: `${b.label} goal`, value: ugxText(b.goal.businessUGX) }] : []),
  ]
  switch (intent) {
    case 'payments':
      return {
        intent, period, answer: [b.collections.recorded
          ? `Payments received in this period total ${ugxText(b.collections.collectedUGX)}.`
          : 'Payments received cannot be confirmed from the available records.'],
        figures: [], links: [{ label: 'Financial performance', section: 'financial', period }], basis: 'CLINIC_RECORDS',
      }
    case 'top-treatment-dentist': {
      const ranked = [...(ctx.dentists ?? [])].filter(d => typeof d.productionUGX === 'number' && d.productionUGX > 0)
        .sort((a, z) => z.productionUGX! - a.productionUGX!)
      return {
        intent, period, answer: [ranked.length
          ? `${ranked[0].name} has the highest recorded completed treatment value, ${ugxText(ranked[0].productionUGX!)}.${incomplete ? ' Some completed treatment records are still incomplete, so this ranking is provisional.' : ''}`
          : 'There is no confirmed completed treatment value to rank for this period.'],
        figures: [], links: [{ label: 'Team performance', section: 'dentists', period }], basis: 'CLINIC_RECORDS',
      }
    }
    case 'figure-source':
      return {
        intent, period, answer: ['Completed treatment value comes from recorded treatment procedures and approved corrections, using the completion date. Booked treatment estimates and payments received are reported separately. Older incomplete records need review.'],
        figures: [], links: [{ label: 'Completed treatment records', section: 'production', period }], basis: 'CLINIC_RECORDS',
      }
    case 'yesterday': case 'today': case 'tomorrow': case 'week':
      return {
        intent, period, answer: [...b.narrative, ...b.notes.slice(0, 1)],
        figures: [...goalFigures, { label: 'Patients booked', value: String(b.patients.booked) }, { label: 'Attendance', value: pct(b.attendance.ratePercent) }],
        links: [{ label: 'Open the daily briefing', section: 'briefing', period }, { label: 'Performance board', section: 'performance', period }],
        basis: 'CLINIC_RECORDS',
      }
    case 'month-goal': {
      const answer: string[] = []
      if (b.goal.businessUGX === null) answer.push("There is no monthly treatment value goal set yet, so I can't say whether you're on track. Set one in Business Goals.")
      else if (incomplete) {
        answer.push(`${ugxText(b.production.approvedUGX)} is recorded so far, but ${b.production.completedVisitsWithoutEntry} completed visit${b.production.completedVisitsWithoutEntry === 1 ? '' : 's'} and ${b.production.pendingCount} older record${b.production.pendingCount === 1 ? '' : 's'} still need attention.`)
        answer.push(`I cannot confirm whether the monthly goal of ${ugxText(b.goal.businessUGX)} has been achieved until those records are resolved.`)
      }
      else {
        const projected = b.goal.projectedUGX
        answer.push(`You've delivered ${ugxText(b.production.approvedUGX)} in completed treatment value this month, ${b.goal.achievedPercent ?? 0}% of your ${ugxText(b.goal.businessUGX)} goal.`)
        if (b.production.approvedUGX >= b.goal.businessUGX) answer.push("You've already reached this month's goal with completed, approved treatment. Congratulations!")
        else answer.push(projected >= b.goal.businessUGX
          ? `Including treatment already scheduled (${ugxText(b.scheduled.aheadUGX)}), you are on track to reach it, if those visits go ahead and are completed.`
          : `Including treatment already scheduled (${ugxText(b.scheduled.aheadUGX)}), you'd reach ${ugxText(projected)}, leaving a gap of ${ugxText(b.goal.businessUGX - projected)}.`)
        if (b.production.approvedUGX < b.goal.businessUGX && b.goal.remainingWorkingDays > 0) {
          answer.push(`That means about ${ugxText((b.goal.businessUGX - b.production.approvedUGX) / b.goal.remainingWorkingDays)} of completed treatment value per working day for the remaining ${b.goal.remainingWorkingDays} days.`)
        }
        if (b.unscheduled.totalCount > 0) answer.push(`${b.unscheduled.totalCount} patients have unscheduled treatment worth ${ugxText(b.unscheduled.totalUGX)}. Booking some of it is the most direct way to close the gap.`)
      }
      return { intent, period, answer, figures: [...goalFigures, { label: 'Projected with scheduled treatment', value: ugxText(b.goal.projectedUGX) }], links: [{ label: 'Monthly briefing', section: 'briefing', period: 'month' }, { label: 'Business Goals', section: 'goals', period: 'month' }, { label: 'Smart Scheduling', section: 'scheduling', period: 'month' }], basis: 'CLINIC_RECORDS' }
    }
    case 'below-target': {
      const answer: string[] = []
      const goalName = period === 'yesterday' ? "yesterday's goal" : period === 'today' ? "today's goal" : period === 'tomorrow' ? "tomorrow's goal" : period === 'week' ? "this week's goal" : "this month's goal"
      if (b.goal.businessUGX === null) answer.push('No treatment value goal is set, so there is no target to compare against yet.')
      else if (incomplete) answer.push(`The recorded value is ${ugxText(b.production.approvedUGX)}, but treatment records are incomplete. I cannot confirm a shortfall or say the goal was missed yet.`)
      else if (b.production.approvedUGX >= b.goal.businessUGX) answer.push(`You are not below target: completed treatment value of ${ugxText(b.production.approvedUGX)} has already reached ${goalName}.`)
      else answer.push(`Completed treatment value is ${ugxText(b.production.approvedUGX)} against a goal of ${ugxText(b.goal.businessUGX)}. These factors are associated with the gap. They are evidence-backed associations, not proven causes:`)
      const factors: string[] = []
      if (b.production.completedVisitsWithoutEntry > 0) factors.push(`${b.production.completedVisitsWithoutEntry} completed visits have no treatment records, so delivered work is missing from the figures.`)
        if (b.production.pendingCount > 0) factors.push(`${b.production.pendingCount} older treatment records (${ugxText(b.production.pendingUGX)}) still need review.`)
      if (b.capacity.utilisationPercent !== null && b.capacity.utilisationPercent < 75) factors.push(`Only ${b.capacity.utilisationPercent}% of available dentist time was booked.`)
      if (b.capacity.lostToAbsenceMinutes >= 120) factors.push(`${h(b.capacity.lostToAbsenceMinutes)} of normal dentist time was unavailable (absences, blocked time or closures).`)
      if (b.attendance.noShows > 0) factors.push(`${b.attendance.noShows} patients missed appointments.`)
      if (b.treatment.acceptanceRatePercent !== null && b.treatment.acceptanceRatePercent < 60) factors.push(`Treatment acceptance is ${b.treatment.acceptanceRatePercent}%.`)
      if (b.unscheduled.acceptedCount > 0) factors.push(`${b.unscheduled.acceptedCount} accepted treatments (${ugxText(b.unscheduled.acceptedUGX)}) are not scheduled.`)
      for (const f of (ctx.findings ?? []).slice(0, 2)) factors.push(`${f.title}: ${f.metric}.`)
      if (!factors.length && b.goal.businessUGX !== null && b.production.approvedUGX < b.goal.businessUGX) factors.push('No single factor stands out in the records. The gap may reflect case mix or timing.')
      return { intent, period, answer: [...answer, ...factors.map(f => `• ${f}`)], figures: goalFigures, links: [{ label: 'Performance board', section: 'performance', period }, { label: 'Treatment Performance', section: 'production', period }, { label: 'Records Needing Attention', section: 'data-quality', period }], basis: 'CLINIC_RECORDS' }
    }
    case 'dentist-time': {
      const rows = (ctx.dentists ?? []).filter(d => d.availableMinutes > 0)
      const answer: string[] = []
      if (!rows.length) answer.push('No dentist schedules with available time were found for this week.')
      else {
        const low = [...rows].sort((a, b2) => (a.utilizationPercent ?? 0) - (b2.utilizationPercent ?? 0))
        answer.push(`This week, ${pct(b.capacity.utilisationPercent)} of available dentist time is booked, and ${h(b.capacity.freeMinutesRemaining)} is still open.`)
        for (const d of low.slice(0, 3)) answer.push(`• ${d.name}: ${pct(d.utilizationPercent)} booked (${h(d.occupiedMinutes)} of ${h(d.availableMinutes)}).`)
        const over = rows.filter(d => d.timedVisits >= 5 && d.overruns / d.timedVisits > 0.3)
        for (const d of over) answer.push(`• ${Math.round((d.overruns / d.timedVisits) * 100)}% of ${d.name}'s timed procedures ran more than 10 minutes past their booked time. Reviewing the booked length for those procedures may reduce waiting.`)
        if (b.unscheduled.totalCount > 0) answer.push(`Fill the open time from ${b.unscheduled.totalCount} patients with unscheduled treatment, starting with accepted plans.`)
        answer.push('These figures are adjusted for each dentist’s own schedule and approved absences. They do not measure clinical quality.')
      }
      return { intent, period, answer, figures: [{ label: 'Booked share of available time', value: pct(b.capacity.utilisationPercent) }, { label: 'Open dentist time', value: h(b.capacity.freeMinutesRemaining) }], links: [{ label: 'Dentist performance', section: 'dentists', period: 'week' }, { label: 'Smart Scheduling', section: 'scheduling', period: 'week' }], basis: 'CLINIC_RECORDS' }
    }
    case 'focus': {
      const top = b.opportunities.slice(0, 4)
      const answer = top.length
        ? ['Here is where your team can make the biggest difference today:', ...top.map((o, i) => `${i + 1}. ${o.title}${o.valueUGX ? ` (${ugxText(o.valueUGX)})` : ''}. ${o.detail}`)]
        : ['Nothing urgent stands out today. The diary, production records and follow-ups are up to date.']
      return { intent, period, answer, figures: goalFigures, links: [{ label: 'Action Centre', section: 'actions', period: 'today' }, { label: 'Smart Scheduling', section: 'scheduling', period: 'today' }], basis: 'CLINIC_RECORDS' }
    }
    case 'satisfaction': {
      const sat = b.satisfaction
      const answer: string[] = []
      if (!sat.responses) answer.push(`No patient ratings were received ${b.label.toLowerCase() === 'this month' ? 'this month' : `for ${b.label.toLowerCase()}`}, so satisfaction cannot be measured yet. Asking every patient for feedback after their visit is the first step.`)
      else {
        answer.push(`${b.label}: ${sat.responses} ${sat.responses === 1 ? 'patient' : 'patients'} rated their visit, averaging ${sat.averageRating?.toFixed(1)} out of 5${sat.targetRating ? ` against a target of ${sat.targetRating}` : ''}.`)
        if (sat.lowRatings > 0) answer.push(`${sat.lowRatings} ${sat.lowRatings === 1 ? 'rating was' : 'ratings were'} 3 or below.`)
      }
      if (b.attendance.noShows > 0) answer.push(`${b.attendance.noShows} patients missed appointments in the same period.`)
      const recs: string[] = []
      if (sat.lowRatings > 0) recs.push('Call each patient who rated 3 or below within a day to understand what went wrong.')
      if (b.capacity.utilisationPercent !== null && b.capacity.utilisationPercent > 90) recs.push('The diary is very full; review whether waiting times are affecting experience.')
      recs.push('Ask every patient for a rating after their visit so trends are reliable.')
      return { intent, period, answer: [...answer, ...recs.map(r => `• ${r}`)], figures: [{ label: 'Average rating', value: sat.averageRating === null ? 'No ratings' : `${sat.averageRating.toFixed(1)} / 5` }, { label: 'Ratings received', value: String(sat.responses) }], links: [{ label: 'Patient experience', section: 'experience', period }], basis: 'CLINIC_RECORDS' }
    }
    case 'fill-time': {
      const when = period === 'tomorrow' ? 'tomorrow' : period === 'today' ? 'today' : b.label.toLowerCase()
      const answer: string[] = []
      if (b.closed) answer.push(`The clinic is closed ${when}.`)
      else if (b.capacity.freeMinutesRemaining < 15) answer.push(`There is no open dentist time left ${when}; the diary is full.`)
      else {
        answer.push(`There ${b.capacity.freeMinutesRemaining >= 90 ? 'are' : 'is'} ${h(b.capacity.freeMinutesRemaining)} of open dentist time ${when}.`)
        const sources: string[] = []
        if (b.unscheduled.acceptedCount) sources.push(`${b.unscheduled.acceptedCount} patients with accepted treatment that is not booked (${ugxText(b.unscheduled.acceptedUGX)}) — start with these`)
        if (b.unscheduled.plannedCount) sources.push(`${b.unscheduled.plannedCount} presented plans awaiting a decision (${ugxText(b.unscheduled.plannedUGX)})`)
        const rebook = b.opportunities.find(o => o.key === 'rebook-no-shows')
        if (rebook) sources.push(rebook.title)
        const recall = b.opportunities.find(o => o.key === 'recall')
        if (recall) sources.push(recall.title)
        if (sources.length) answer.push('Patients you could offer this time to:', ...sources.map(x => `• ${x}`))
        if (b.patients.unconfirmed > 0) answer.push(`• Also confirm the ${b.patients.unconfirmed} unconfirmed appointments so existing bookings are protected.`)
        answer.push('Smart Scheduling lists suggested patients for each gap; staff approve every contact and booking.')
      }
      return { intent, period, answer, figures: [{ label: 'Open dentist time', value: h(b.capacity.freeMinutesRemaining) }, { label: 'Accepted, not booked', value: String(b.unscheduled.acceptedCount) }], links: [{ label: 'Smart Scheduling', section: 'scheduling', period }, { label: 'Action Centre', section: 'actions', period }], basis: 'CLINIC_RECORDS' }
    }
    case 'impact': {
      const i = ctx.impact
      if (!i) return null
      const a = i.attribution
      const answer = [
        `This month, ${i.activity.recommendationsCreated} recommendations were raised, ${i.activity.approved} approved and ${i.activity.completed} completed.`,
        `Directly linked outcomes: ${a.treatmentsBooked} unscheduled treatments booked, ${a.slotsFilled} open slots filled (${a.hoursFilled} h), ${a.patientsReactivated} patients reactivated, ${a.appointmentsRecovered} missed or at-risk appointments recovered, and ${a.remindedAttended} reminded patients who attended.`,
        `Approved treatment value delivered after these recommendations: ${ugxText(a.deliveredValueUGX)}.`,
        a.collectedUGX === null ? 'Payments received cannot be linked yet because payment records are not captured in Code Clinic.' : `Payments received for those visits: ${ugxText(a.collectedUGX)}.`,
        `Open recommendations carry ${ugxText(i.potential.openRecommendationValueUGX)} of potential treatment value. This is not earned revenue.`,
      ]
      return { intent, period, answer, figures: [{ label: 'Completed Treatment Value', value: ugxText(a.deliveredValueUGX) }, { label: 'Available dentist time filled', value: `${a.hoursFilled} h` }], links: [{ label: 'Business Impact', section: 'impact', period: 'month' }], basis: 'CLINIC_RECORDS' }
    }
    default:
      return null
  }
}

/** Aggregate-only context for the language model fallback. */
export function aggregateContext(b: Briefing) {
  return {
    period: b.label,
    approvedProductionUGX: b.production.approvedUGX,
    scheduledTreatmentUGX: b.scheduled.totalUGX,
    goalUGX: b.goal.businessUGX,
    goalAchievedPercent: b.goal.achievedPercent,
    patientsBooked: b.patients.booked,
    attended: b.attendance.attended,
    noShows: b.attendance.noShows,
    attendanceRatePercent: b.attendance.ratePercent,
    utilisationPercent: b.capacity.utilisationPercent,
    openDentistMinutes: b.capacity.freeMinutesRemaining,
    treatmentAcceptancePercent: b.treatment.acceptanceRatePercent,
    unscheduledTreatments: b.unscheduled.totalCount,
    unscheduledTreatmentUGX: b.unscheduled.totalUGX,
    newPatients: b.patients.newPatients,
    averageFeedbackRating: b.satisfaction.averageRating,
    collectionsRecorded: b.collections.recorded,
  }
}

