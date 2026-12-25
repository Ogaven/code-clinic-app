import Link from 'next/link'
import { ArrowUpRight, CalendarClock, ClipboardCheck, HeartHandshake, Megaphone, MessageSquareText, SearchCheck, Share2, Users, WalletCards } from 'lucide-react'
import GrowthWorkspaceNav from './GrowthWorkspaceNav'
import GrowthAcquisition from './GrowthAcquisition'

type Kind = 'acquisition' | 'marketing' | 'retention'
const CONTENT = {
  acquisition: {
    title: 'Leads & Patient Acquisition', description: 'Classify every conversation first, then follow confirmed new-patient enquiries from first enquiry to attendance.',
    cards: [
      ['Review conversations','Separate new-patient enquiries from existing-patient care, administration, jobs and spam.','/leads/review',SearchCheck],
      ['Acquisition pipeline','Work only with verified new-patient enquiry records.','/leads',Users],
      ['Follow-ups','See due, overdue and completed lead follow-up work.','/crm/follow-ups',CalendarClock],
      ['Sources & referrals','Understand how patients found the clinic without confusing channel with source.','/crm/sources',Share2],
    ],
  },
  marketing: {
    title: 'Marketing', description: 'Plan and measure approved campaigns while preserving consent, unknown attribution and inactive playbooks.',
    cards: [
      ['Campaigns','Prepare approved content and audiences. Deployment does not activate drafts or historical sends.','/campaigns',Megaphone],
      ['Sources & attribution','Compare recorded acquisition sources and identify missing source information.','/crm/sources',Share2],
      ['Referrals','Review recorded patient referrals separately from general source answers.','/crm/referrals',HeartHandshake],
      ['Marketing results','Review campaign enquiries, conversion and attributable outcomes where evidence exists.','/crm/insights',ClipboardCheck],
    ],
  },
  retention: {
    title: 'Patient Retention', description: 'Bring the right patients back using existing clinical and treatment-coordination safeguards.',
    cards: [
      ['Patients due for check-up','Keep confirmed and estimated check-up eligibility separate.','/crm/recall',CalendarClock],
      ['Treatment coordination','Use the existing six-stage workflow for accepted, deferred and incomplete treatment.','/crm/treatment-priority',ClipboardCheck],
      ['Treatment scheduling','Find appropriate appointments without creating a competing treatment record.','/crm/treatment-scheduling',WalletCards],
      ['Missed visits','Review missed appointments and follow-up work.','/crm/today',MessageSquareText],
      ['Waitlist','Find patients awaiting suitable appointment time.','/waitlist',Users],
    ],
  },
} satisfies Record<Kind, { title: string; description: string; cards: Array<[string,string,string,typeof Users]> }>

export default function GrowthWorkspaceHub({ kind, prefix = '' }: { kind: Kind; prefix?: '' | '/receptionist' }) {
  const content = CONTENT[kind]
  const path = (href: string) => prefix ? `${prefix}${href}` : href
  return <div className="space-y-4 pb-10">
    <div><h1 className="text-2xl font-extrabold text-gray-900 dark:text-white">{content.title}</h1><p className="text-sm text-gray-500 dark:text-white/55">{content.description}</p></div>
    <GrowthWorkspaceNav prefix={prefix}/>
    <div className="grid gap-3 md:grid-cols-2">{content.cards.map(([title,description,href,Icon]) => <Link key={title} href={path(href)} className="group rounded-2xl border border-gray-100 bg-white p-5 transition hover:border-cyan-300 hover:shadow-sm dark:border-white/10 dark:bg-white/5"><div className="flex items-start justify-between"><span className="grid h-10 w-10 place-items-center rounded-xl bg-cyan-50 text-cyan-700 dark:bg-cyan-400/10 dark:text-cyan-300"><Icon size={19}/></span><ArrowUpRight className="text-gray-300 transition group-hover:text-cyan-600" size={18}/></div><h2 className="mt-4 font-bold text-gray-900 dark:text-white">{title}</h2><p className="mt-1 text-sm text-gray-500 dark:text-white/55">{description}</p></Link>)}</div>
    {kind === 'acquisition' && <GrowthAcquisition prefix={prefix}/>}
    {kind === 'marketing' && <div className="rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200"><b>Safe release:</b> No draft campaign, bulk historical audience or additional chargeable messaging route is activated by these workspaces.</div>}
  </div>
}
