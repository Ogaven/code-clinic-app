'use client'

import TreatmentFollowUpWorkspace from '@/components/crm/TreatmentFollowUpWorkspace'

export default function ReceptionistTreatmentFollowUpPage() {
  return (
    <div className="pb-28 xl:pr-20">
      <TreatmentFollowUpWorkspace patientHref={id => `/receptionist/patients/${id}`} />
    </div>
  )
}
