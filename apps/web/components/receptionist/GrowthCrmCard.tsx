'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { ArrowUpRight, Info } from 'lucide-react'

type Period = 'today' | 'week' | 'month' | 'year' | 'all'
type Report = {
  enquiries: { total: number; pending: number; newPatient: number; existingPatient: number; service: number; excluded: number; historicalPending: number }
  suggestions?: Record<string, number>
  funnel: { leadCount: number; contactedCount: number; qualifiedCount: number; convertedCount: number; linkedPatientCount: number; bookedCount: number; payingClientCount: number }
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
  const number = (v?: number) => typeof v !== 'number' || !Number.isFinite(v) ? '—' : v.toLocaleString('en-UG')
  const reviewLink = (category: string, view = 'conversations') => basePath+'/review?category='+category+'&view='+view+(result?.period===period && result.query?'&'+result.query:'')
  const reviewed = e ? e.total - e.pending : undefined
  const linked = f?.linkedPatientCount
  const hasLinked = linked !== undefined && linked > 0
  const categories = [
    ['New patient', e?.newPatient, 'NEW_PATIENT', '#67e8f9'],
    ['Existing patient', e?.existingPatient, 'EXISTING_PATIENT', '#86efac'],
    ['Service enquiries', e?.service, 'ADMIN_ENQUIRY', '#c4b5fd'],
    ['Jobs / spam', e?.excluded, 'SPAM_JOBS', '#fda4af'],
  ] as const
  return (
    <section aria-label="Patient enquiries and growth" className="min-w-0 self-start rounded-2xl p-3.5 text-white shadow-sm space-y-2.5" style={{ background: 'linear-gradient(135deg,#0c1e50,#1A237E 52%,#145e8d)' }}>
      <div className="flex items-center justify-between gap-2">
        <h2 style={{ color: '#fff' }} className="min-w-0 text-sm font-bold leading-tight">Patient enquiries &amp; growth</h2>
        <Link href={basePath} className="flex items-center gap-1 text-[11px] text-white font-semibold shrink-0 hover:underline">Pipeline <ArrowUpRight size={12}/></Link>
      </div>
      <div className="flex flex-wrap gap-1" aria-label="Reporting period">{PERIODS.map(p=><button key={p.key} type="button" aria-pressed={period===p.key} onClick={()=>setPeriod(p.key)} className={'rounded-full px-2.5 py-1 text-[10px] font-semibold '+(period===p.key?'bg-white text-[#1A237E]':'bg-white/10 text-white hover:bg-white/20')}>{p.label}</button>)}</div>
      {error && <p role="alert" className="text-xs text-amber-100">Could not load figures. <button onClick={()=>setRetry(v=>v+1)} className="underline">Try again</button></p>}
      <div className="rounded-xl bg-white/10 p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div><p className="text-[11px] text-blue-50">Incoming conversations</p><p className="text-2xl font-bold leading-tight text-white tabular-nums">{number(e?.total)}</p></div>
          <Link href={reviewLink('PENDING')} className="text-right hover:underline"><p className="text-[11px] font-semibold text-amber-100">Awaiting review ↗</p><p className="text-xl font-bold leading-tight text-amber-100 tabular-nums">{number(e?.pending)}</p></Link>
        </div>
        <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-white/10" aria-hidden="true">{e && e.total>0 && [ ...categories.map(([,n,,c])=>[n,c]),[e.pending,'#fcd34d'] ].map(([n,c])=><span key={String(c)} style={{width:(Number(n)/e.total*100)+'%',background:String(c)}}/>)}</div>
        <p className="mt-1 text-[10px] text-blue-50">{reviewed===undefined?'Reviewed conversations —':`${number(reviewed)} of ${number(e?.total)} reviewed`}{reviewed===0 && e && e.total>0?' · categories not yet verified':''}</p>
        <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] leading-tight">
          {categories.map(([label,value,category,color])=><Link key={category} href={reviewLink(category)} className="flex justify-between items-start gap-1 text-white hover:underline"><span className="flex items-center gap-1"><i className="w-1.5 h-1.5 rounded-full shrink-0" style={{background:color}}/>{label}</span><strong className="tabular-nums">{number(value)}</strong></Link>)}
        </div>
      </div>
      {report?.suggestions && !!e?.pending && <div className="rounded-xl bg-white/10 p-2.5">
        <div className="flex justify-between items-center gap-2"><p className="text-[11px] font-semibold text-white">Suggested enquiry types</p><Link className="text-[11px] text-amber-100 hover:underline" href={reviewLink('PENDING')}>Review suggestions ↗</Link></div>
        <div className="mt-1.5 grid grid-cols-2 gap-1.5 text-[11px] text-white">{categories.map(([label,,category,color])=><div className="flex gap-1 justify-between" key={category}><span><i className="inline-block w-1.5 h-1.5 rounded-full mr-1" style={{background:color}}/>{label}</span><strong>{number(report.suggestions?.[category])}</strong></div>)}</div>
        <p className="mt-1 text-[10px] text-amber-100">{number(report.suggestions.PENDING)} unclear · Suggestions only, not confirmed new patients.</p>
      </div>}
      <Link href={reviewLink('PENDING','history')} className="flex items-center justify-between gap-2 rounded-lg border border-amber-200/30 bg-white/10 px-2.5 py-1.5 text-[11px] text-amber-100 hover:underline" title="Older enquiry records may overlap with conversations awaiting review; do not add the two counts.">
        <span>Earlier enquiry records to review</span><strong className="shrink-0 tabular-nums">{number(e?.historicalPending)} ↗</strong>
      </Link>
      <div>
        <div className="flex items-center justify-between gap-2 mb-1.5">
          <p className="text-[11px] font-semibold text-white">Verified new-patient enquiries</p>
          <span title="Unreviewed conversations and historical records are excluded. Pipeline counts are based on enquiry date; outcomes and payments are lifetime for uniquely linked patients. Review queues may overlap." aria-label="Unreviewed records are excluded. Pipeline outcomes are lifetime. Review queues may overlap."><Info size={13} className="text-blue-100" /></span>
        </div>
        <div className="grid grid-cols-3 gap-1">{[
          ['Enquiries',f?.leadCount],['Contacted',f?.contactedCount],['Interested',f?.qualifiedCount],
          ['Ever booked',f?.bookedCount],['Linked patients',linked],['Paid',f?.payingClientCount],
        ].map(([label,value])=><div key={String(label)} className="min-w-0 rounded-lg bg-white/10 px-2 py-1.5"><p className="text-[10px] leading-tight text-blue-50">{label}</p><p className="text-base leading-tight font-bold text-white tabular-nums">{number(value as number|undefined)}</p></div>)}</div>
        {!!e && (e.pending>0 || e.historicalPending>0) && <p className="mt-1 text-[10px] leading-snug text-amber-100">Unreviewed enquiries excluded.</p>}
      </div>
      <div className="grid grid-cols-2 gap-x-2 gap-y-1 border-t border-white/20 pt-2 text-[10px] leading-snug text-white">
        <div className="flex justify-between gap-2"><span>Booked rate</span><strong>{rate(f?.bookedCount)}</strong></div>
        <div className="flex justify-between gap-2"><span>Paying rate</span><strong>{rate(f?.payingClientCount)}</strong></div>
        <div className="col-span-2 flex justify-between gap-2"><span>Recorded payments · linked patients</span><strong className="shrink-0">{report && hasLinked?'UGX '+number(report.revenue.collectedUGX):'—'}</strong></div>
        {!!report?.ambiguousPatientCount && <p className="col-span-2 text-amber-100">{report.ambiguousPatientCount} unclear patient links excluded.</p>}
      </div>
    </section>
  )
}
