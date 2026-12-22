'use client'

import TreatmentSchedulingWorkspace from '@/components/crm/TreatmentSchedulingWorkspace'

export default function DoctorTreatmentSchedulingPage() {
  return <TreatmentSchedulingWorkspace patientHref={id => `/doctor/patients/${id}`} calendarHref="/doctor/schedule" followUpHref="/doctor/reports/treatment-followup" />
}
