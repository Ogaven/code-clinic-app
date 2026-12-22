import { recordedProcedureValue, treatmentSchedulingState, treatmentBookingMetrics, type LinkedVisit } from '../utils/treatment-booking'
import { NON_ACTIONABLE_STATUSES, TREATMENT_REVIEW_ACTIVATION_EVENTS, treatmentCurrentCaseStart } from '../utils/treatment-followup'

export type ConversionMode = 'presentation' | 'decision'
export type PatientDecision = 'Accepted' | 'Partially Accepted' | 'Undecided' | 'Deferred' | 'Declined'
const DECISIONS = new Set<string>(['Accepted', 'Partially Accepted', 'Undecided', 'Deferred', 'Declined'])
const DECISION_EVENTS = new Set(['COORDINATION_UPDATED', 'CLINICAL_REVIEW_CLEARED'])
const DAY = 86_400_000

export interface ReportEvent {
  treatmentPlanId: string; eventType: string; createdAt: Date; previousValues: unknown; newValues: unknown
}
export interface ReportPlan {
  id: string; patientId: string; doctorId: string | null; coordinatorId: string | null; serviceId: string | null
  createdAt: Date; status: string; patientDecision: string | null; clinicalReviewRequired: boolean; followUpAt: Date | null
  costPerUnit: number; quantity: number; discount: number
  patient: { isActive: boolean }
  appointments: (LinkedVisit & { createdAt: Date; createdById: string | null })[]
}
type DecisionEvidence = { decision: PatientDecision | null; at: Date }
type Window = { start: Date | null; end: Date | null; mode: ConversionMode; now?: Date }
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}
function inWindow(at: Date | null, start: Date | null, end: Date | null, now: Date) {
  return !!at && at <= now && (!start || at >= start) && (!end || at < end)
}
function rate(numerator: number, denominator: number): number | null {
  return denominator > 0 ? Math.round(numerator / denominator * 1000) / 10 : null
}
export function recordedTreatmentDecisions(events: ReportEvent[]): DecisionEvidence[] {
  const out: DecisionEvidence[] = []
  for (const e of events) {
    if (!DECISION_EVENTS.has(e.eventType)) continue
    const before = fields(e.previousValues).patientDecision
    const after = fields(e.newValues).patientDecision
    if (typeof after === 'string' && DECISIONS.has(after) && before !== after) out.push({ decision: after as PatientDecision, at: e.createdAt })
    // Clearing a decision invalidates the prior recorded decision. Do not
    // silently count an older acceptance as the current decision.
    if (after === null && before !== null && before !== undefined) out.push({ decision: null, at: e.createdAt })
  }
  return out
}

/** Shared read-only model for Treatments, Overview and Conversion report.
 * One procedure row, never inferred from another appointment for a patient.
 * A documented patient decision can prove presentation occurred by that
 * recording date; it does NOT establish the actual presentation date.
 * Current quotes are not historic accepted amounts, invoices or payments.
 */
export function buildTreatmentConversion(plans: ReportPlan[], events: ReportEvent[], window: Window) {
  const now = window.now ?? new Date()
  const byPlan = new Map<string, ReportEvent[]>()
  for (const e of events) {
    if (e.createdAt > now) continue
    const list = byPlan.get(e.treatmentPlanId) ?? []
    list.push(e); byPlan.set(e.treatmentPlanId, list)
  }
  for (const list of byPlan.values()) list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  const firstBookingCandidates: { treatmentPlanId: string; at: Date }[] = []
  const acceptanceDates = new Map<string, Date>()
  const rows = plans.map(plan => {
    const history = byPlan.get(plan.id) ?? []
    const decisionHistory = recordedTreatmentDecisions(history)
    const explicitPresentation = history.find(e => e.eventType === 'TREATMENT_PRESENTED')
    const firstDecision = decisionHistory.find(d => d.decision !== null)
    const evidenceAt = explicitPresentation && (!firstDecision || explicitPresentation.createdAt < firstDecision.at) ? explicitPresentation.createdAt : firstDecision?.at ?? explicitPresentation?.createdAt ?? null
    const presentationSource = evidenceAt ? explicitPresentation?.createdAt === evidenceAt ? 'explicit' as const : 'decision-evidence' as const : null
    const latest = decisionHistory[decisionHistory.length-1]
    const periodDecisions = decisionHistory.filter(d => inWindow(d.at,window.start,window.end,now))
    const scopedDecision = window.mode === 'decision' ? periodDecisions[periodDecisions.length-1] : latest
    const mismatch = (latest?.decision ?? null) !== (plan.patientDecision ?? null)
    // For a presentation cohort use the latest verified decision (as of
    // today); for a decision period use the last transition inside the window.
    const verifiedDecision = window.mode === 'presentation' && mismatch ? null : scopedDecision?.decision ?? null
    const cohort = window.mode === 'presentation'
      ? inWindow(evidenceAt, window.start, window.end, now)
      : !!scopedDecision && scopedDecision.decision !== null
    const recordedAt = scopedDecision?.at ?? null
    const acceptedAt = verifiedDecision === 'Accepted' ? recordedAt : null
    const bookingEvents = history.filter(e => e.eventType === 'TREATMENT_APPOINTMENT_BOOKED').map(e => e.createdAt)
    const createdBookings = plan.appointments
      .filter(a => a.createdById && a.status !== 'IMPORTED' && a.createdAt <= now)
      .map(a => a.createdAt)
    const bookings = [...bookingEvents, ...createdBookings].sort((a,b) => a.getTime()-b.getTime())
    const firstBooking = acceptedAt ? bookings.find(at => at >= acceptedAt) ?? null : null
    const bookedBefore = !!acceptedAt && !firstBooking && bookings.some(at => at < acceptedAt)
    if (cohort && acceptedAt) {
      acceptanceDates.set(plan.id, acceptedAt)
      firstBookingCandidates.push(...bookings.map(at => ({ treatmentPlanId: plan.id, at })))
    }
    const historical = !plan.followUpAt && plan.createdAt < treatmentCurrentCaseStart(now) &&
      !history.some(e => TREATMENT_REVIEW_ACTIVATION_EVENTS.includes(e.eventType))
    const active = plan.patient.isActive !== false && ['Planned', 'In Progress'].includes(plan.status)
    const schedulingState = active ? treatmentSchedulingState(plan, historical, plan.appointments, now) : 'inactive'
    const followUpEligible = plan.patient.isActive !== false && !NON_ACTIONABLE_STATUSES.includes(plan.status) &&
      plan.patientDecision !== 'Declined' && plan.patientDecision !== 'Deferred' && !plan.clinicalReviewRequired
    const overdue = followUpEligible && !!plan.followUpAt && plan.followUpAt < now
    const quote = recordedProcedureValue(plan)
    return {
      id: plan.id, cohort, decision: verifiedDecision, decisionRecordedAt: recordedAt,
      presentationEvidenceAt: evidenceAt, presentationSource, explicitPresentationAt: explicitPresentation?.createdAt ?? null,
      acceptedAt, firstBookingAt: firstBooking, bookedBeforeDecision: bookedBefore, quote,
      schedulingState, overdue, historicalReview: active && historical && plan.patientDecision !== 'Declined' && plan.patientDecision !== 'Deferred', decisionMismatch: mismatch,
      recordCreatedInWindow: inWindow(plan.createdAt,window.start,window.end,now),
      cancelledAwaitingRebooking: (schedulingState === 'ready-to-book' || schedulingState === 'next-visit') && plan.appointments.some(a => ['CANCELLED','CANCELLED_RESCHEDULED','NO_SHOW','RESCHEDULED'].includes(a.status)),
    }
  })
  const cohort = rows.filter(r => r.cohort)
  const accepted = cohort.filter(r => r.decision === 'Accepted')
  const partial = cohort.filter(r => r.decision === 'Partially Accepted')
  const known = (subset: typeof rows) => subset.reduce((s,r) => s + (r.quote ?? 0),0)
  const missing = (subset: typeof rows) => subset.filter(r => r.quote === null).length
  const first = rows.filter(r => r.schedulingState === 'ready-to-book')
  const next = rows.filter(r => r.schedulingState === 'next-visit')
  const booking = treatmentBookingMetrics({ acceptances: acceptanceDates, bookings: firstBookingCandidates, windowStart: null, now })
  // The denominator includes declines and all other recorded outcomes;
  // unknown price rows are counted in case metrics, not silently valued at 0.
  const measuredDays = accepted.filter(r => r.acceptedAt && r.firstBookingAt).map(r => (r.firstBookingAt!.getTime() - r.acceptedAt!.getTime()) / DAY)
  let assessed = 0, onTime = 0
  const rowById = new Map(rows.map(r => [r.id,r]))
  for (const plan of plans) {
    if (rowById.get(plan.id)?.overdue && inWindow(plan.followUpAt, window.start, window.end, now)) assessed++
    for (const event of byPlan.get(plan.id) ?? []) {
      const prior = fields(event.previousValues).followUpAt
      if (typeof prior !== 'string') continue
      const deadline = new Date(prior)
      if (!inWindow(deadline, window.start, window.end, now)) continue
      if (event.eventType === 'FOLLOW_UP_COMPLETED') { assessed++; if (event.createdAt <= deadline) onTime++; continue }
      const current = fields(event.newValues)
      if ('followUpAt' in current && current.followUpAt !== prior && event.createdAt > deadline) assessed++
    }
  }
  return {
    rows,
    summary: {
      mode: window.mode,
      presentedCount: cohort.length, presentedValue: known(cohort), presentedMissingValue: missing(cohort),
      acceptedCount: accepted.length, acceptedValue: known(accepted), acceptedMissingValue: missing(accepted),
      partialCount: partial.length, declinedCount: cohort.filter(r => r.decision === 'Declined').length,
      undecidedCount: cohort.filter(r => !r.decision || r.decision === 'Undecided' || r.decision === 'Deferred').length,
      caseAcceptanceRate: rate(accepted.length, cohort.length),
      // Avoid presenting the known-value subtotal ratio as the full value
      // acceptance rate when a quote is missing anywhere in the cohort.
      valueAcceptanceRate: missing(cohort) ? null : rate(known(accepted), known(cohort)),
      moneyAtRisk: known(first), moneyAtRiskMissingValue: missing(first),
      acceptedUnbookedCount: first.length, nextVisitCount: next.length,
      cancellationsAwaitingReschedule: rows.filter(r => r.cancelledAwaitingRebooking).length,
      overdueFollowUps: rows.filter(r => r.overdue).length,
      historicalReviewCount: rows.filter(r => r.historicalReview).length,
      undocumentedPresentations: rows.filter(r => r.recordCreatedInWindow && !r.presentationEvidenceAt).length,
      decisionMismatchCount: rows.filter(r => r.decisionMismatch).length,
      presentationDateUnknown: cohort.filter(r => !r.explicitPresentationAt).length,
      bookedAfterAcceptance: booking.bookedAfterAcceptance,
      bookedBeforeDecisionRecorded: booking.bookedBeforeDecisionRecorded,
      acceptedToBookedRate: rate(booking.bookedAfterAcceptance, booking.acceptedRecorded - booking.bookedBeforeDecisionRecorded),
      sevenDayBookingRate: booking.sevenDayBookingRatePct,
      medianDaysToSchedule: booking.medianDaysAcceptanceToBooking,
      avgDaysToSchedule: measuredDays.length ? Math.round(measuredDays.reduce((a,b) => a+b,0)/measuredDays.length*10)/10 : null,
      followUpOnTimeRate: rate(onTime,assessed), followUpsAssessed: assessed, followUpsOnTime: onTime,
    },
  }
}
