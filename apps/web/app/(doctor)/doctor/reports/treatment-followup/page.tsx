'use client'

import TreatmentFollowUpWorkspace from '@/components/crm/TreatmentFollowUpWorkspace'

export default function DoctorTreatmentFollowUpPage() {
  return <TreatmentFollowUpWorkspace dentistReview patientHref={id => `/doctor/patients/${id}`} />
}
