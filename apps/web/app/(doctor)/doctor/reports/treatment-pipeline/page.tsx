'use client'

import Link from 'next/link'
import TreatmentPipelineBoard from '@/components/treatment-pipeline/TreatmentPipelineBoard'

export default function DoctorTreatmentPipelinePage() {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-4">
        <Link href="/doctor/reports/treatment-followup" className="text-sm font-semibold text-blue-600 hover:underline">Treatment follow-up and clinical review</Link>
        <Link href="/doctor/reports/treatment-scheduling" className="text-sm font-semibold text-blue-600 hover:underline">Treatment scheduling</Link>
      </div>
      <TreatmentPipelineBoard patientBasePath="/doctor/patients" schedulingBasePath="/doctor/schedule" canDelete={false} />
    </div>
  )
}
