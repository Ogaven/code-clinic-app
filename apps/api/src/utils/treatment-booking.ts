import { NON_ACTIONABLE_STATUSES } from './treatment-followup'

// A plan is a procedure row. Partial acceptance is not evidence that this
// entire row was accepted: staff must clarify the accepted scope first.
export type BookingEligibility = 'eligible' | 'review-required' | 'scope-required' | 'not-accepted' | 'inactive'

export function treatmentBookingEligibility(plan: {
  status: string
  patientDecision: string | null
  clinicalReviewRequired: boolean
}, historicalReviewRequired: boolean): BookingEligibility {
  if (NON_ACTIONABLE_STATUSES.includes(plan.status) || plan.status === 'On Hold') return 'inactive'
  if (plan.clinicalReviewRequired || historicalReviewRequired) return 'review-required'
  if (plan.patientDecision === 'Partially Accepted') return 'scope-required'
  if (plan.patientDecision !== 'Accepted') return 'not-accepted'
  return 'eligible'
}

// Appointment statuses that no longer occupy the slot (same list as
// scheduling.ts LIVE_BOOKING_EXCLUDED_STATUSES). A cancelled, rescheduled-away
// or missed visit therefore returns the procedure to the worklist.
export const NOT_LIVE_APPOINTMENT_STATUSES = ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'] as const
// The patient was seen: the visit counts towards the treatment sequence.
export const ATTENDED_APPOINTMENT_STATUSES = ['SESSION_COMPLETE', 'CHECKOUT', 'READY_CHECKOUT', 'DEPARTED', 'COMPLETED'] as const
// The patient is in the clinic right now.
const IN_CLINIC_STATUSES = ['ARRIVED', 'CHECKED_IN', 'WAITING', 'IN_OPERATORY', 'IN_CHAIR', 'WITH_PROVIDER', 'IN_PROGRESS']

export type SchedulingState =
  | 'ready-to-book'      // accepted, eligible, no visit booked yet
  | 'next-visit'         // at least one visit attended, procedure still open: book the next visit
  | 'scheduled'          // an upcoming (or in-clinic) visit is booked
  | 'outcome-pending'    // a past visit is still Pending/Confirmed: record what happened before rebooking
  | 'scope-required'     // partially accepted: clarify the accepted scope first
  | 'review-required'    // clinical or historical review hold: a dentist must clear it
  | 'dentist-required'   // no presenting dentist recorded: never guessed or auto-assigned
  | 'not-accepted'
  | 'inactive'

export interface LinkedVisit { id: string; status: string; startAt: Date; endAt: Date }

export function treatmentVisitSummary(visits: LinkedVisit[], now = new Date()) {
  const live = visits.filter(v => !(NOT_LIVE_APPOINTMENT_STATUSES as readonly string[]).includes(v.status))
  const attended = live.filter(v => (ATTENDED_APPOINTMENT_STATUSES as readonly string[]).includes(v.status))
  const open = live.filter(v => !(ATTENDED_APPOINTMENT_STATUSES as readonly string[]).includes(v.status))
  const upcoming = open
    .filter(v => v.endAt > now || IN_CLINIC_STATUSES.includes(v.status))
    .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
  const unrecorded = open.filter(v => !upcoming.includes(v))
  return { attendedCount: attended.length, upcoming, unrecordedCount: unrecorded.length }
}

export function treatmentSchedulingState(
  plan: { status: string; patientDecision: string | null; clinicalReviewRequired: boolean; doctorId: string | null },
  historicalReviewRequired: boolean,
  visits: LinkedVisit[],
  now = new Date(),
): SchedulingState {
  const eligibility = treatmentBookingEligibility(plan, historicalReviewRequired)
  if (eligibility !== 'eligible') return eligibility
  if (!plan.doctorId) return 'dentist-required'
  const summary = treatmentVisitSummary(visits, now)
  if (summary.upcoming.length) return 'scheduled'
  if (summary.unrecordedCount) return 'outcome-pending'
  return summary.attendedCount ? 'next-visit' : 'ready-to-book'
}

// ── Evidence-based booking metrics ─────────────────────────────────────────
// Only recorded events count. Acceptance time = the coordination event that
// changed a procedure's decision to Accepted (including a clarified partial
// acceptance). Booking time = a recorded treatment booking event or the
// creation time of a staff-created appointment explicitly linked to the plan.
// Nothing is inferred from plan creation dates, stages or unlinked visits.

export interface DecisionEvent { treatmentPlanId: string; eventType: string; createdAt: Date; previousValues: unknown; newValues: unknown }
export interface BookingEvidence { treatmentPlanId: string; at: Date }

function decisionOf(values: unknown): unknown {
  return values && typeof values === 'object' && !Array.isArray(values) ? (values as Record<string, unknown>).patientDecision : undefined
}

// First recorded change to "Accepted" per plan.
export function recordedAcceptances(events: DecisionEvent[]): Map<string, Date> {
  const accepted = new Map<string, Date>()
  for (const event of [...events].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    if (event.eventType !== 'COORDINATION_UPDATED' && event.eventType !== 'CLINICAL_REVIEW_CLEARED') continue
    if (decisionOf(event.newValues) !== 'Accepted' || decisionOf(event.previousValues) === 'Accepted') continue
    if (!accepted.has(event.treatmentPlanId)) accepted.set(event.treatmentPlanId, event.createdAt)
  }
  return accepted
}

const DAY_MS = 86_400_000

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

export function treatmentBookingMetrics(input: {
  acceptances: Map<string, Date>
  bookings: BookingEvidence[]
  windowStart: Date | null
  now?: Date
}) {
  const now = input.now ?? new Date()
  const cohort = [...input.acceptances].filter(([, at]) => (!input.windowStart || at >= input.windowStart) && at <= now)
  const firstBookingAfter = new Map<string, Date>()
  const bookedBefore = new Set<string>()
  for (const [planId, acceptedAt] of cohort) {
    for (const booking of input.bookings) {
      if (booking.treatmentPlanId !== planId) continue
      if (booking.at < acceptedAt) { bookedBefore.add(planId); continue }
      const current = firstBookingAfter.get(planId)
      if (!current || booking.at < current) firstBookingAfter.set(planId, booking.at)
    }
  }
  // A plan booked before the acceptance was recorded has no measurable
  // acceptance-to-booking interval; it is reported separately, not guessed.
  const measurable = cohort.filter(([planId]) => !(bookedBefore.has(planId) && !firstBookingAfter.has(planId)))
  const matured = measurable.filter(([, at]) => now.getTime() - at.getTime() >= 7 * DAY_MS)
  const bookedWithin7 = matured.filter(([planId, at]) => {
    const booked = firstBookingAfter.get(planId)
    return !!booked && booked.getTime() - at.getTime() <= 7 * DAY_MS
  })
  const intervals = measurable.flatMap(([planId, at]) => {
    const booked = firstBookingAfter.get(planId)
    return booked ? [booked.getTime() - at.getTime()] : []
  })
  const medianMs = median(intervals)
  return {
    acceptedRecorded: cohort.length,
    maturedForSevenDayRate: matured.length,
    bookedWithinSevenDays: bookedWithin7.length,
    sevenDayBookingRatePct: matured.length ? Math.round(bookedWithin7.length / matured.length * 100) : null,
    bookedAfterAcceptance: intervals.length,
    medianDaysAcceptanceToBooking: medianMs === null ? null : Math.round(medianMs / DAY_MS * 10) / 10,
    bookedBeforeDecisionRecorded: cohort.length - measurable.length,
    awaitingBooking: measurable.filter(([planId]) => !firstBookingAfter.has(planId)).length,
  }
}

// Current operational queue, distinct from the historical acceptance cohort.
// A completed/held/partial procedure or an unresolved visit must not be
// presented as an immediately bookable opportunity.
export function needsTreatmentScheduling(state: SchedulingState): boolean {
  return state === 'ready-to-book' || state === 'next-visit'
}

export function hasAccountableSchedulingTask(plan: {
  coordinatorId: string | null
  followUpAt: Date | null
  nextAction: string | null
}, eligibleOwners: ReadonlySet<string>): boolean {
  return !!plan.coordinatorId && eligibleOwners.has(plan.coordinatorId) &&
    !!plan.followUpAt && Number.isFinite(plan.followUpAt.getTime()) &&
    !!plan.nextAction?.trim()
}

// A zero default or invalid price is evidence of an unavailable quote,
// not proof that the patient has a zero-value procedure.
export function recordedProcedureValue(plan: {
  quantity: number
  costPerUnit: number
  discount: number
}): number | null {
  const { quantity, costPerUnit, discount } = plan
  if (![quantity, costPerUnit, discount].every(Number.isSafeInteger) ||
      quantity < 1 || costPerUnit <= 0 || discount < 0) return null
  const value = quantity * costPerUnit - discount
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function summarizeTreatmentSchedulingQueue(items: ReadonlyArray<{
  state: SchedulingState
  taskAssigned: boolean
  firstBookingValueUGX: number | null
}>) {
  const pending = items.filter(item => needsTreatmentScheduling(item.state))
  const first = pending.filter(item => item.state === 'ready-to-book')
  const known = first.filter(item => item.firstBookingValueUGX !== null)
  return {
    firstBookingCount: first.length,
    nextVisitCount: pending.length - first.length,
    missingTaskCount: pending.filter(item => !item.taskAssigned).length,
    firstBookingKnownValueUGX: known.reduce((sum, item) => sum + item.firstBookingValueUGX!, 0),
    firstBookingMissingValueCount: first.length - known.length,
  }
}
