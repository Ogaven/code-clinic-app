'use client'

import TreatmentSchedulingWorkspace from '@/components/crm/TreatmentSchedulingWorkspace'

export default function TreatmentSchedulingPage() {
  return <TreatmentSchedulingWorkspace patientHref={id => `/patients/${id}`} calendarHref="/scheduling" followUpHref="/crm/treatment-followup" />
}
