import { ugxText, type Briefing } from './briefing'
import type { PeriodKey } from './periods'

/**
 * Ask Your Advisor. Recognised business questions are answered
 * deterministically from the same calculations as the dashboard. Only
 * unrecognised questions fall back to the language model, and then only with
 * aggregate figures (no patient names, phone numbers or record IDs).
 */
export type AdvisorIntent =
  | 'yesterday' | 'today' | 'tomorrow' | 'week' | 'month-goal' | 'below-target' | 'dentist-time' | 'focus' | 'impact' | 'unknown'

const RULES: Array<{ intent: AdvisorIntent; test: RegExp }> = [
  { intent: 'impact', test: /(value|benefit|roi|worth|deliver|impact).*(practice intelligence|intelligence|advisor|this (tool|system))|intelligence.*(deliver|value|impact)/i },
  { intent: 'below-target', test: /\bwhy\b.*(below|behind|short|miss|under|low)|(below|behind).*(target|goal)/i },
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
  'below-target': 'month', 'dentist-time': 'week', focus: 'today', impact: 'month', unknown: 'month',
}

export const SUGGESTED_QUESTIONS = [
  'How did we perform yesterday?',
  "Are we on track to achieve this month's goal?",
  'Why are we below our production target?',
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

type DentistRow = { name: string; utilizationPercent: number | null; availableMinutes: number; occupiedMinutes: number; overruns: number; timedVisits: number; medianProcedureMinutes: number | null; medianBookedMinutes: number | null }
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
  const period = INTENT_PERIOD[intent]
  const goalFigures = [
    { label: b.hero.label, value: ugxText(b.hero.valueUGX) },
    ...(b.goal.businessUGX !== null ? [{ label: `${b.label} goal`, value: ugxText(b.goal.businessUGX) }] : []),
  ]
  switch (intent) {
    case 'yesterday': case 'today': case 'tomorrow': case 'week':
      return {
        intent, period, answer: [...b.narrative, ...b.notes.slice(0, 1)],
        figures: [...goalFigures, { label: 'Patients booked', value: String(b.patients.booked) }, { label: 'Attendance', value: pct(b.attendance.ratePercent) }],
        links: [{ label: 'Open the daily briefing', section: 'briefing', period }, { label: 'Performance board', section: 'performance', period }],
        basis: 'CLINIC_RECORDS',
      }
    case 'month-goal': {
      const answer: string[] = []
      if (b.goal.businessUGX === null) answer.push("There is no monthly production goal set yet, so I can't say whether you're on track. Set one in Business Goals.")
      else {
        const projected = b.goal.projectedUGX
        answer.push(`You've delivered ${ugxText(b.production.approvedUGX)} in approved production this month, ${b.goal.achievedPercent ?? 0}% of your ${ugxText(b.goal.businessUGX)} goal.`)
        if (b.production.approvedUGX >= b.goal.businessUGX) answer.push("You've already reached this month's goal with completed, approved treatment. Congratulations!")
        else answer.push(projected >= b.goal.businessUGX
          ? `Including treatment already scheduled (${ugxText(b.scheduled.aheadUGX)}), you are on track to reach it, if those visits go ahead and are completed.`
          : `Including treatment already scheduled (${ugxText(b.scheduled.aheadUGX)}), you'd reach ${ugxText(projected)}, leaving a gap of ${ugxText(b.goal.businessUGX - projected)}.`)
        if (b.production.approvedUGX < b.goal.businessUGX && b.goal.remainingWorkingDays > 0) {
          answer.push(`That means about ${ugxText((b.goal.businessUGX - b.production.approvedUGX) / b.goal.remainingWorkingDays)} of approved production per working day for the remaining ${b.goal.remainingWorkingDays} days.`)
        }
        if (b.unscheduled.totalCount > 0) answer.push(`${b.unscheduled.totalCount} patients have unscheduled treatment worth ${ugxText(b.unscheduled.totalUGX)}. Booking some of it is the most direct way to close the gap.`)
      }
      return { intent, period, answer, figures: [...goalFigures, { label: 'Projected with scheduled treatment', value: ugxText(b.goal.projectedUGX) }], links: [{ label: 'Monthly briefing', section: 'briefing', period: 'month' }, { label: 'Business Goals', section: 'goals', period: 'month' }, { label: 'Smart Scheduling', section: 'scheduling', period: 'month' }], basis: 'CLINIC_RECORDS' }
    }
    case 'below-target': {
      const answer: string[] = []
      if (b.goal.businessUGX === null) answer.push('No production goal is set, so there is no target to compare against yet.')
      else if (b.production.approvedUGX >= b.goal.businessUGX) answer.push(`You are not below target: approved production of ${ugxText(b.production.approvedUGX)} has already reached this month's goal.`)
      else answer.push(`Approved production is ${ugxText(b.production.approvedUGX)} against a goal of ${ugxText(b.goal.businessUGX)}. These factors are associated with the gap. They are evidence-backed associations, not proven causes:`)
      const factors: string[] = []
      if (b.production.completedVisitsWithoutEntry > 0) factors.push(`${b.production.completedVisitsWithoutEntry} completed visits have no production recorded, so delivered work is missing from the figures.`)
      if (b.production.pendingCount > 0) factors.push(`${b.production.pendingCount} production entries (${ugxText(b.production.pendingUGX)}) are waiting for approval.`)
      if (b.capacity.utilisationPercent !== null && b.capacity.utilisationPercent < 75) factors.push(`Only ${b.capacity.utilisationPercent}% of available dentist time was booked.`)
      if (b.capacity.lostToAbsenceMinutes >= 120) factors.push(`${h(b.capacity.lostToAbsenceMinutes)} of normal dentist time was unavailable (absences, blocked time or closures).`)
      if (b.attendance.noShows > 0) factors.push(`${b.attendance.noShows} patients missed appointments.`)
      if (b.treatment.acceptanceRatePercent !== null && b.treatment.acceptanceRatePercent < 60) factors.push(`Treatment acceptance is ${b.treatment.acceptanceRatePercent}%.`)
      if (b.unscheduled.acceptedCount > 0) factors.push(`${b.unscheduled.acceptedCount} accepted treatments (${ugxText(b.unscheduled.acceptedUGX)}) are not scheduled.`)
      for (const f of (ctx.findings ?? []).slice(0, 2)) factors.push(`${f.title}: ${f.metric}.`)
      if (!factors.length && b.goal.businessUGX !== null && b.production.approvedUGX < b.goal.businessUGX) factors.push('No single factor stands out in the records. The gap may reflect case mix or timing.')
      return { intent, period, answer: [...answer, ...factors.map(f => `• ${f}`)], figures: goalFigures, links: [{ label: 'Performance board', section: 'performance', period: 'month' }, { label: 'Clinical production', section: 'production', period: 'month' }, { label: 'Data quality', section: 'data-quality', period: 'month' }], basis: 'CLINIC_RECORDS' }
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
    case 'impact': {
      const i = ctx.impact
      if (!i) return null
      const a = i.attribution
      const answer = [
        `This month, ${i.activity.recommendationsCreated} recommendations were raised, ${i.activity.approved} approved and ${i.activity.completed} completed.`,
        `Directly linked outcomes: ${a.treatmentsBooked} unscheduled treatments booked, ${a.slotsFilled} open slots filled (${a.hoursFilled} h), ${a.patientsReactivated} patients reactivated, ${a.appointmentsRecovered} missed or at-risk appointments recovered, and ${a.remindedAttended} reminded patients who attended.`,
        `Approved treatment value delivered after these recommendations: ${ugxText(a.deliveredValueUGX)}.`,
        a.collectedUGX === null ? 'Collections cannot be linked yet because payments are not recorded in Code Clinic.' : `Payments collected on those visits: ${ugxText(a.collectedUGX)}.`,
        `Open recommendations carry ${ugxText(i.potential.openRecommendationValueUGX)} of potential treatment value. This is not earned revenue.`,
      ]
      return { intent, period, answer, figures: [{ label: 'Delivered value (approved)', value: ugxText(a.deliveredValueUGX) }, { label: 'Hours filled', value: `${a.hoursFilled} h` }], links: [{ label: 'Intelligence Impact', section: 'impact', period: 'month' }], basis: 'CLINIC_RECORDS' }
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
