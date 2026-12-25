'use client'

import Link from 'next/link'
import NeedsAttentionWorkspace from './NeedsAttentionWorkspace'
import FollowUpsWorkspace from './FollowUpsWorkspace'
import GrowthWorkspaceNav from './GrowthWorkspaceNav'

export default function GrowthToday({ prefix = '' }: { prefix?: '' | '/receptionist' }) {
  const leads = `${prefix}/leads`
  return <div className="space-y-6 pb-10">
    <div><h1 className="text-2xl font-extrabold text-gray-900 dark:text-white">Today</h1><p className="text-sm text-gray-500 dark:text-white/55">Priorities that need an owner, a deadline and a recorded outcome.</p></div>
    <GrowthWorkspaceNav prefix={prefix} />
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {[
        ['Review enquiries', '/leads/review'],
        ['Appointment confirmations', '/ai-suite/confirmation-dashboard'],
        ['Treatment follow-ups', '/crm/treatment-priority'],
        ['Patients due for check-up', '/crm/recall'],
      ].map(([label,href]) => <Link key={href} href={prefix+href} className="rounded-xl border border-gray-100 bg-white p-3 text-sm font-semibold text-gray-700 hover:border-cyan-300 dark:border-white/10 dark:bg-white/5 dark:text-white/75">{label}</Link>)}
    </div>
    <NeedsAttentionWorkspace
      leadsHref={leads}
      patientHref={id => `${prefix}/patients/${id}`}
      inboxHref={(id, channel) => `${prefix}/ai-suite/inbox?channel=${encodeURIComponent(channel)}&conv=${encodeURIComponent(id)}`}
    />
    <FollowUpsWorkspace leadsHref={leads} />
  </div>
}
