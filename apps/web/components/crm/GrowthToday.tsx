'use client'

import NeedsAttentionWorkspace from './NeedsAttentionWorkspace'
import FollowUpsWorkspace from './FollowUpsWorkspace'
import GrowthWorkspaceNav from './GrowthWorkspaceNav'

export default function GrowthToday({ prefix = '' }: { prefix?: '' | '/receptionist' }) {
  const leads = `${prefix}/leads`
  return <div className="space-y-6 pb-10">
    <div><h1 className="text-2xl font-extrabold text-gray-900 dark:text-white">Today</h1><p className="text-sm text-gray-500 dark:text-white/55">Priorities that need an owner, a deadline and a recorded outcome.</p></div>
    <GrowthWorkspaceNav prefix={prefix} />
    <NeedsAttentionWorkspace
      leadsHref={leads}
      patientHref={id => `${prefix}/patients/${id}`}
      inboxHref={phone => `${prefix}/ai-suite/inbox?phone=${encodeURIComponent(phone)}`}
    />
    <FollowUpsWorkspace leadsHref={leads} />
  </div>
}
