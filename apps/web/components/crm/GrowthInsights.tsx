'use client'

import CrmReportingWorkspace from './CrmReportingWorkspace'
import GrowthWorkspaceNav from './GrowthWorkspaceNav'

export default function GrowthInsights({ prefix = '' }: { prefix?: '' | '/receptionist' }) {
  return <div className="space-y-5 pb-10">
    <div><h1 className="text-2xl font-extrabold text-gray-900 dark:text-white">Growth Insights</h1><p className="text-sm text-gray-500 dark:text-white/55">Understand conversion, workload and outcomes without treating bookings as attendance or treatment value as cash received.</p></div>
    <GrowthWorkspaceNav prefix={prefix} />
    <CrmReportingWorkspace revenueHref={prefix ? undefined : '/crm/revenue'} referralsHref={`${prefix}/crm/referrals`} />
  </div>
}
