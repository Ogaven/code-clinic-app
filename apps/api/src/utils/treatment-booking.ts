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
