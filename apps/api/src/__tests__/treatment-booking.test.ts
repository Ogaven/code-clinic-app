import { describe, expect, it } from 'vitest'
import { treatmentBookingEligibility } from '../utils/treatment-booking'

const accepted = { status: 'Planned', patientDecision: 'Accepted', clinicalReviewRequired: false }

describe('treatment booking eligibility', () => {
  it('allows an explicitly accepted active procedure', () => {
    expect(treatmentBookingEligibility(accepted, false)).toBe('eligible')
    expect(treatmentBookingEligibility({ ...accepted, status: 'In Progress' }, false)).toBe('eligible')
  })
  it('does not infer acceptance from missing or unresolved decisions', () => {
    for (const patientDecision of [null, 'Undecided', 'Deferred', 'Declined', 'unknown']) {
      expect(treatmentBookingEligibility({ ...accepted, patientDecision }, false)).toBe('not-accepted')
    }
  })
  it('requires clarification of partial acceptance', () => {
    expect(treatmentBookingEligibility({ ...accepted, patientDecision: 'Partially Accepted' }, false)).toBe('scope-required')
  })
  it('preserves clinical and historical review holds', () => {
    expect(treatmentBookingEligibility({ ...accepted, clinicalReviewRequired: true }, false)).toBe('review-required')
    expect(treatmentBookingEligibility(accepted, true)).toBe('review-required')
  })
  it('excludes inactive plans even when previously accepted', () => {
    for (const status of ['Completed', 'Cancelled', 'Declined', 'On Hold']) {
      expect(treatmentBookingEligibility({ ...accepted, status }, false)).toBe('inactive')
    }
  })
})
