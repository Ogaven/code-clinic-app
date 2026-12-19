'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowUpRight, MessageSquareText, AlertCircle } from 'lucide-react'

type Period = 'today' | 'week' | 'month' | 'year' | 'all'
type Report = {
  enquiries: { total: number; pending: number; newPatient: number; existingPatient: number; service: number; excluded: number; historicalPending: number }
  funnel: { leadCount: number; contactedCount: number; qualifiedCount: number; convertedCount: number; bookedCount: number; payingClientCount: number }
  revenue: { collectedUGX: number }
  ambiguousPatientCount: number
}
const PERIODS: Array<{ key: Period; label: string }> = [
  { key: 'today', label: 'Today' }, { key: 'week', label: 'Week' }, { key: 'month', label: 'Month' }, { key: 'year', label: 'Year' }, { key: 'all', label: 'All time' },
]

export function dateQuery(period: Period, now = new Date()) {
  if (period === 'all') return ''
  // Shift UTC by Kampala's fixed +03:00, then operate exclusively in UTC.
  const offset = 3 * 60 * 60 * 1000
  const start = new Date(now.getTime() + offset)
  start.setUTCHours(0, 0, 0, 0)
  if (period === 'week') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7))
  else if (period === 'month') start.setUTCDate(1)
  else if (period === 'year') start.setUTCMonth(0, 1)
  return new URLSearchParams({ dateFrom: new Date(start.getTime() - offset).toISOString(), dateTo: now.toISOString() }).toString()
}

export default function GrowthCrmCard({ basePath = '/receptionist/leads' }: { basePath?: string }) {
  const [period, setPeriod] = useState<Period>('month')
  const [result, setResult] = useState<{ period: Period; report: Report; query: string } | null>(null)
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    const token = localStorage.getItem('cc_token')
    setError(false); setResult(null)
    const query = dateQuery(period)
    fetch('/api-proxy/crm-automation/reports/enquiry-overview'+(query?'?'+query:''), {
      headers: { Authorization: 'Bearer '+token }, cache:'no-store', signal:controller.signal,
    }).then(async r => {
      if (!r.ok) throw new Error('Unavailable')
      const report = await r.json()
      if (!report?.enquiries || !report?.funnel || !report?.revenue) throw new Error('Unavailable')
      if (!controller.signal.aborted) setResult({ period, report, query })
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [period, retry])
  const report = result?.period === period ? result.report : null
  const e = report?.enquiries, f = report?.funnel
  const rate = (v?: number) => f && f.leadCount > 0 && v !== undefined ? ((v / f.leadCount) * 100).toFixed(1)+'%' : '—'
  const number = (v?: number) => v === undefined ? '—' : v.toLocaleString('en-UG')
  const reviewLink = (category: string, view = 'conversations') => basePath+'/review?category='+category+'&view='+view+(result?.period===period && result.query?'&'+result.query:'')
  return <section className="flex flex-col rounded-2xl p-4 text-white shadow-sm gap-3" style={{ background: 'linear-gradient(135deg,#0c1e50,#1A237E 48%,#29ABE2)' }}>
    <div className="flex items-start justify-between gap-2">
      <div><h2 className="text-sm font-bold">Patient enquiries &amp; growth</h2><p className="text-[11px] text-blue-100">From first contact to patient care</p></div>
      <Link href={basePath} className="flex items-center gap-1 text-[11px] font-semibold shrink-0 hover:underline">Pipeline <ArrowUpRight size={12}/></Link>
    </div>
    <div className="flex flex-wrap gap-1" aria-label="Reporting period">{PERIODS.map(p=><button key={p.key} type="button" aria-pressed={period===p.key} onClick={()=>setPeriod(p.key)} className={'rounded-full px-2 py-1 text-[10px] font-semibold '+(period===p.key?'bg-white text-[#1A237E]':'bg-white/10 hover:bg-white/20')}>{p.label}</button>)}</div>
    {error && <p role="alert" className="text-xs text-amber-100">Could not load figures. <button onClick={()=>setRetry(v=>v+1)} className="underline">Try again</button></p>}
    <div className="rounded-xl bg-white/10 p-3">
      <div className="flex items-center justify-between gap-2">
        <div><p className="text-xs text-blue-100">Incoming conversations</p><p className="text-2xl font-bold">{number(e?.total)}</p></div><MessageSquareText size={24} className="text-blue-200"/>
      </div>
      <div className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-white/10" aria-hidden="true">{e && e.total>0 && [ [e.newPatient,'#67e8f9'],[e.existingPatient,'#86efac'],[e.service,'#c4b5fd'],[e.excluded,'#fda4af'],[e.pending,'#fcd34d'] ].map(([n,c])=><span key={String(c)} style={{width:(Number(n)/e.total*100)+'%',background:String(c)}}/>)}</div>
      <div className="mt-2 grid grid-cols-2 gap-x-3 gap-y-2 text-[11px]">
        {[
          ['New patient',e?.newPatient,'NEW_PATIENT','#67e8f9'],['Existing patient care',e?.existingPatient,'EXISTING_PATIENT','#86efac'],
          ['Service enquiries',e?.service,'ADMIN_ENQUIRY','#c4b5fd'],['Jobs / spam',e?.excluded,'SPAM_JOBS','#fda4af'],
        ].map(([label,value,category,color])=><Link key={String(category)} href={reviewLink(String(category))} className="flex justify-between items-center gap-1 hover:underline"><span className="flex items-center gap-1"><i className="w-1.5 h-1.5 rounded-full shrink-0" style={{background:String(color)}}/>{label}</span><strong>{number(value as number|undefined)}</strong></Link>)}
      </div>
    </div>
    <div className="rounded-xl bg-amber-100/15 border border-amber-200/25 px-3 py-2 text-[11px]">
      <Link href={reviewLink('PENDING')} className="flex justify-between gap-2 font-semibold text-amber-100 hover:underline"><span className="flex items-center gap-1"><AlertCircle size={13}/> Conversations to review</span><span>{number(e?.pending)} ↗</span></Link>
      <Link href={reviewLink('PENDING','history')} className="mt-1 flex justify-between gap-2 text-amber-100 hover:underline"><span>Earlier enquiry records to review</span><strong>{number(e?.historicalPending)} ↗</strong></Link>
      <p className="mt-1 text-[10px] text-blue-100">These queues may overlap. Unverified records are not counted as new patients.</p>
    </div>
    <div>
      <p className="text-[11px] font-semibold text-blue-100 mb-1.5">Confirmed new-patient enquiries</p>
      <div className="grid grid-cols-3 gap-1.5">{[
        ['Enquiries',f?.leadCount],['Contacted',f?.contactedCount],['Interested',f?.qualifiedCount],
        ['Booked',f?.bookedCount],['Registered',f?.convertedCount],['Paid',f?.payingClientCount],
      ].map(([label,value])=><div key={String(label)} className="rounded-lg bg-white/10 p-2"><p className="text-[10px] text-blue-100">{label}</p><p className="text-base font-bold">{number(value as number|undefined)}</p></div>)}</div>
    </div>
    <div className="space-y-1 border-t border-white/20 pt-2 text-[11px]">
      <div className="flex justify-between"><span>Enquiry to appointment</span><strong>{rate(f?.bookedCount)}</strong></div>
      <div className="flex justify-between"><span>Enquiry to paying patient</span><strong>{rate(f?.payingClientCount)}</strong></div>
      <div className="flex justify-between gap-2"><span>Payments from linked patients</span><strong>{report?'UGX '+number(report.revenue.collectedUGX):'—'}</strong></div>
      <p className="text-[10px] text-blue-100">Conversations active in period; pipeline uses enquiry date. Outcomes and payments are lifetime for linked patients.</p>
      {!!report?.ambiguousPatientCount && <p className="text-[10px] text-amber-100">{report.ambiguousPatientCount} unclear patient links excluded.</p>}
    </div>
  </section>
}
