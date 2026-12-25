'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, ArrowRight, CalendarCheck2, CheckCircle2, CircleHelp, Clock3, MessageSquareQuote, ShieldCheck, UserCheck2, UsersRound } from 'lucide-react'
import GrowthWorkspaceNav from './GrowthWorkspaceNav'
import { cn } from '@/lib/utils'

type Overview = {
  period: { from: string; to: string; timezone: string }
  enquiries: { incomingConversations: number; awaitingClassification: number; historicalAwaitingClassification: number; verifiedNewPatientConversations: number }
  acquisition: { newEnquiries: number; engaged: number; booked: number; attended: number; independentlyReviewed: number; awaitingVerification: number; confidence: 'VERIFIED' | 'INCOMPLETE'; rates: Record<string, number | null>; sources: Array<{source: string; enquiries: number; engaged: number; booked: number; attended: number}>; campaigns: Array<{campaignId: string; campaignName: string; enquiries: number; engaged: number; booked: number; attended: number}> }
  today: { openTasks: number; unassigned: number; overdue: number; dueToday: number; noDeadline: number }
  marketing: { draftCampaigns: number; draftPlaybooks: number; activeCampaigns: number; sequenceEnrollments: number; spendAvailable: boolean; note: string }
  treatmentAcceptance: {presented: number; accepted: number; withoutPresentation: number; rate: number | null}
  retention: { scheduledTreatmentFollowUps: number; overdueTreatmentFollowUps: number; withoutCoordinator: number; withoutNextAction: number }
  limitations: string[]
}

const pct = (value: number | null) => value == null ? 'Unavailable' : `${(value * 100).toFixed(1)}%`
const isoDay = (date: Date) => new Date(date.getTime() + 3 * 3600000).toISOString().slice(0, 10)

function Metric({ label, value, detail, tone = 'blue' }: { label: string; value: string | number; detail: string; tone?: 'blue' | 'green' | 'amber' | 'violet' }) {
  const tones = { blue: 'from-blue-500/12 to-cyan-400/5 text-blue-700 dark:text-blue-300', green: 'from-emerald-500/12 to-teal-400/5 text-emerald-700 dark:text-emerald-300', amber: 'from-amber-500/15 to-orange-400/5 text-amber-700 dark:text-amber-300', violet: 'from-violet-500/12 to-fuchsia-400/5 text-violet-700 dark:text-violet-300' }
  return <div className={cn('rounded-2xl border border-gray-100 bg-gradient-to-br p-4 dark:border-white/10', tones[tone])}>
    <p className="text-[11px] font-bold uppercase tracking-wide opacity-75">{label}</p>
    <p className="mt-1 text-3xl font-black text-gray-900 dark:text-white">{value}</p>
    <p className="mt-1 text-xs text-gray-500 dark:text-white/55">{detail}</p>
  </div>
}

export default function GrowthOverview({ prefix = '' }: { prefix?: '' | '/receptionist' }) {
  const now = new Date()
  const [from, setFrom] = useState(isoDay(new Date(now.getTime() - 29 * 86_400_000)))
  const [to, setTo] = useState(isoDay(now))
  const [data, setData] = useState<Overview | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const base = `${prefix}/crm`

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
    setLoading(true); setError(''); setData(null)
    try {
      const token = localStorage.getItem('cc_token')
      const response = await fetch(`/api-proxy/crm-automation/growth/overview?dateFrom=${from}&dateTo=${to}`, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store', signal: controller.signal })
      if (!response.ok) throw new Error('Unable to load Growth information')
      const result = await response.json()
      if (!controller.signal.aborted) setData(result)
    } catch (error) { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'Unable to load Growth information') }
    finally { if (!controller.signal.aborted) setLoading(false) }
    }
    void load()
    return () => controller.abort()
  }, [from, to])

  return <div className="space-y-4 pb-10">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div><h1 className="text-2xl font-extrabold text-gray-900 dark:text-white">Growth</h1><p className="text-sm text-gray-500 dark:text-white/55">Understand enquiries, patient acquisition, today’s work, marketing and retention from one place.</p></div>
      <div className="flex flex-wrap items-end gap-2 rounded-2xl border border-gray-100 bg-white p-2 dark:border-white/10 dark:bg-white/5">
        <label className="text-[11px] font-semibold text-gray-500">From<input className="ml-2 rounded-lg border px-2 py-1.5 dark:border-white/10 dark:bg-white/5" type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
        <label className="text-[11px] font-semibold text-gray-500">To<input className="ml-2 rounded-lg border px-2 py-1.5 dark:border-white/10 dark:bg-white/5" type="date" value={to} onChange={event => setTo(event.target.value)} /></label>
      </div>
    </div>
    <GrowthWorkspaceNav prefix={prefix} />
    {loading && <p className="rounded-2xl border p-6 text-sm text-gray-500 dark:border-white/10">Loading verified Growth information…</p>}
    {error && <p role="alert" className="rounded-2xl bg-red-50 p-4 text-sm text-red-700 dark:bg-red-500/10 dark:text-red-300">{error}</p>}
    {data && <>
      {data.acquisition.confidence === 'INCOMPLETE' && <div className="flex gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200"><AlertTriangle className="shrink-0" size={18}/><div><p className="font-bold">Acquisition information is incomplete</p><p>{data.acquisition.awaitingVerification} new-patient record(s) still need staff verification. Unclassified incoming and historical records are also excluded. Recorded figures are shown, but Code Clinic will not treat unverified conversations as confirmed acquisitions.</p></div></div>}
      <section aria-labelledby="funnel-title" className="rounded-3xl bg-gradient-to-r from-[#102166] via-[#12388c] to-[#15a9d7] p-5 text-white shadow-lg">
        <div className="flex items-start justify-between gap-3"><div><h2 id="funnel-title" className="text-lg font-extrabold">Patient acquisition</h2><p className="text-xs text-white/70">Selected enquiry dates; outcomes observed as of today. Booking and attendance are separate milestones. Direct bookings do not imply engagement.</p></div><Link href={`${base}/acquisition`} className="inline-flex items-center gap-1 rounded-full bg-white/15 px-3 py-1.5 text-xs font-semibold">Review <ArrowRight size={13}/></Link></div>
        <div className="mt-5 grid grid-cols-2 gap-3 lg:grid-cols-4">
          {([{Icon:MessageSquareQuote,label:'New Enquiry',value:data.acquisition.newEnquiries},{Icon:UsersRound,label:'Engaged',value:data.acquisition.engaged},{Icon:CalendarCheck2,label:'Booked',value:data.acquisition.booked},{Icon:UserCheck2,label:'Attended',value:data.acquisition.attended}]).map(({Icon,label,value}) => <div key={String(label)} className="rounded-2xl bg-white/10 p-3 ring-1 ring-white/15"><div className="flex items-center gap-2 text-xs text-white/70"><Icon size={15}/>{label}</div><p className="mt-2 text-3xl font-black">{String(value)}</p></div>)}
        </div>
        <div className="mt-3 grid gap-2 text-xs text-white/80 sm:grid-cols-4"><span>Enquiry → Engaged: <b>{pct(data.acquisition.rates.enquiryToEngaged)}</b></span><span>Engaged → Booked: <b>{pct(data.acquisition.rates.engagedToBooked)}</b></span><span>Booked → Attended: <b>{pct(data.acquisition.rates.bookedToAttended)}</b></span><span>Overall acquisition: <b>{pct(data.acquisition.rates.enquiryToAttended)}</b></span></div>
      </section>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Metric label="Incoming conversations" value={data.enquiries.incomingConversations} detail={`${data.enquiries.awaitingClassification} conversations need classification`} />
        <Metric label="Work due today" value={data.today.dueToday} detail={`${data.today.overdue} overdue · ${data.today.unassigned} unassigned`} tone="amber" />
        <Metric label="Treatment follow-ups" value={data.retention.scheduledTreatmentFollowUps} detail={`${data.retention.overdueTreatmentFollowUps} overdue · ${data.retention.withoutCoordinator} unassigned`} tone="violet" />
        <Metric label="Active marketing" value={data.marketing.activeCampaigns || 'None'} detail={`${data.marketing.draftPlaybooks} draft playbook(s); no campaign activated here`} tone="green" />
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Metric label="Treatment acceptance" value={data.treatmentAcceptance.rate === null ? 'Unavailable' : `${data.treatmentAcceptance.rate}%`} detail={`${data.treatmentAcceptance.accepted} accepted of ${data.treatmentAcceptance.presented} documented presentations · ${data.treatmentAcceptance.withoutPresentation} without presentation evidence`} tone="green"/>
        {!prefix && <Link href="/practice-intelligence" className="rounded-2xl border bg-white p-4 dark:border-white/10 dark:bg-white/5"><h3 className="font-bold">Business goals</h3><p className="text-sm text-gray-500">Open Practice Intelligence for authoritative completed treatment value, business targets and progress.</p></Link>}
      </div>
      <section className="rounded-2xl border border-gray-100 bg-white p-4 dark:border-white/10 dark:bg-white/5">
        <h2 className="font-bold">Verified acquisition by communication channel</h2>
        <p className="text-xs text-gray-500">A channel is not proof of how the patient discovered the clinic.</p>
        <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>{['Channel','Enquiries','Engaged','Booked','Attended'].map(label=><th key={label} className="p-2 text-xs text-gray-500">{label}</th>)}</tr></thead><tbody>{data.acquisition.sources.map(row=><tr key={row.source} className="border-t dark:border-white/10"><td className="p-2">{row.source.replaceAll('_',' ')}</td><td className="p-2">{row.enquiries}</td><td className="p-2">{row.engaged}</td><td className="p-2">{row.booked}</td><td className="p-2">{row.attended}</td></tr>)}</tbody></table>{!data.acquisition.sources.length && <p className="p-2 text-sm text-gray-500">No verified acquisition records for this period.</p>}</div>
      </section>
      <section className="rounded-2xl border border-gray-100 bg-white p-4 dark:border-white/10 dark:bg-white/5">
        <h2 className="font-bold">Campaign acquisition</h2>
        <p className="text-xs text-gray-500">Campaigns use recorded attribution only. Cost and return are unavailable until independently reconciled.</p>
        <div className="mt-3 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr>{['Campaign','Enquiries','Engaged','Booked','Attended'].map(label=><th key={label} className="p-2 text-xs text-gray-500">{label}</th>)}</tr></thead><tbody>{data.acquisition.campaigns.map(row=><tr key={row.campaignId} className="border-t dark:border-white/10"><td className="p-2">{row.campaignName}</td><td className="p-2">{row.enquiries}</td><td className="p-2">{row.engaged}</td><td className="p-2">{row.booked}</td><td className="p-2">{row.attended}</td></tr>)}</tbody></table>{!data.acquisition.campaigns.length && <p className="p-2 text-sm text-gray-500">No verified campaign enquiries for this period.</p>}</div>
      </section>
      <div className="grid gap-3 md:grid-cols-3">
        <Link href={`${base}/today`} className="rounded-2xl border bg-white p-4 dark:border-white/10 dark:bg-white/5"><Clock3 className="text-amber-500"/><h3 className="mt-3 font-bold dark:text-white">Today</h3><p className="text-sm text-gray-500">Priorities, ownership, deadlines and overdue work.</p></Link>
        <Link href={`${base}/retention`} className="rounded-2xl border bg-white p-4 dark:border-white/10 dark:bg-white/5"><CheckCircle2 className="text-emerald-500"/><h3 className="mt-3 font-bold dark:text-white">Patient Retention</h3><p className="text-sm text-gray-500">Check-ups, missed visits and treatment coordination.</p></Link>
        <Link href={`${base}/insights`} className="rounded-2xl border bg-white p-4 dark:border-white/10 dark:bg-white/5"><ShieldCheck className="text-blue-500"/><h3 className="mt-3 font-bold dark:text-white">Insights</h3><p className="text-sm text-gray-500">Definitions, conversion, workload and reliable business measures.</p></Link>
      </div>
      <details className="rounded-2xl border border-gray-100 bg-white p-4 text-sm dark:border-white/10 dark:bg-white/5"><summary className="flex cursor-pointer items-center gap-2 font-bold text-gray-800 dark:text-white"><CircleHelp size={16}/>How these figures are protected</summary><ul className="mt-3 list-disc space-y-1 pl-5 text-gray-500 dark:text-white/55">{data.limitations.map(item => <li key={item}>{item}</li>)}</ul></details>
    </>}
  </div>
}
