'use client'

import TreatmentSchedulingWorkspace from '@/components/crm/TreatmentSchedulingWorkspace'

export default function ReceptionistTreatmentSchedulingPage() {
  return (
    <div className="pb-28 xl:pr-20">
      <TreatmentSchedulingWorkspace patientHref={id => `/receptionist/patients/${id}`} calendarHref="/receptionist/scheduling" followUpHref="/receptionist/crm/treatment-followup" />
    </div>
  )
}
