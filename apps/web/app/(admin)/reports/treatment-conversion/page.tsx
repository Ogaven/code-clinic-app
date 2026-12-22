'use client'
import { useEffect,useState } from 'react'
import Link from 'next/link'
import { ArrowLeft,ArrowUpRight,RefreshCw } from 'lucide-react'

type Summary={mode:string;presentedCount:number;presentedValue:number;presentedMissingValue:number;acceptedCount:number;acceptedValue:number;acceptedMissingValue:number;partialCount:number;declinedCount:number;undecidedCount:number;caseAcceptanceRate:number|null;valueAcceptanceRate:number|null;moneyAtRisk:number;moneyAtRiskMissingValue:number;acceptedUnbookedCount:number;nextVisitCount:number;overdueFollowUps:number;historicalReviewCount:number;undocumentedPresentations:number;decisionMismatchCount:number;presentationDateUnknown:number;bookedAfterAcceptance:number;bookedBeforeDecisionRecorded:number;acceptedToBookedRate:number|null;sevenDayBookingRate:number|null;medianDaysToSchedule:number|null;followUpOnTimeRate:number|null;followUpsAssessed:number;cancellationsAwaitingReschedule:number}
type Row={id:string;patientId:string;patientName:string;doctorName:string;coordinatorName:string;treatmentName:string;toothNumber:string|null;status:string;decision:string|null;currentDecision:string|null;quote:number|null;presentationEvidenceAt:string|null;presentationSource:string|null;explicitPresentationAt:string|null;decisionRecordedAt:string|null;acceptedAt:string|null;firstBookingAt:string|null;planCreatedAt:string;followUpAt:string|null;schedulingState:string;historicalReview:boolean;decisionMismatch:boolean;deliveryEvidenceDates:string[];invoiceDates:string[];paymentDates:string[]}
type Data={summary:Summary;rows:Row[];totalRows:number;page:number;pageSize:number;filters:{doctors:{id:string;name:string}[];coordinators:{id:string;name:string}[];categories:string[]}}
const date=(v:string|null)=>v?new Date(v).toLocaleDateString('en-GB',{timeZone:'Africa/Kampala',day:'numeric',month:'short',year:'numeric'}):'—'
const money=(v:number|null)=>v===null?'—':'UGX '+v.toLocaleString('en-UG')
const pct=(v:number|null)=>v===null?'—':v+'%'
function monthRange(){const n=new Date(Date.now()+10_800_000);const y=n.getUTCFullYear(),m=n.getUTCMonth();return {from:new Date(Date.UTC(y,m,1)).toISOString().slice(0,10),to:new Date(Date.UTC(y,m+1,0)).toISOString().slice(0,10)}}
const FILTERS=[['cohort','Reporting cohort'],['accepted','Fully accepted'],['unbooked','Accepted, first visit needed'],['next-visit','Next visit needed'],['overdue','Overdue follow-ups'],['review','Historical review'],['undocumented','Undocumented presentation'],['all','All scoped records']]
const inputClass='w-full rounded-lg border border-gray-200 bg-white px-2.5 py-2 text-sm dark:border-white/10 dark:bg-gray-900 dark:text-white'
export default function TreatmentConversionPage(){
  const defaults=monthRange()
  const [ready,setReady]=useState(false)
  const [from,setFrom]=useState(defaults.from),[to,setTo]=useState(defaults.to)
  const [all,setAll]=useState(false),[mode,setMode]=useState('presentation'),[doctor,setDoctor]=useState(''),[coordinator,setCoordinator]=useState(''),[category,setCategory]=useState('')
  const [view,setView]=useState('cohort'),[page,setPage]=useState(1),[refresh,setRefresh]=useState(0)
  const [data,setData]=useState<Data|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true)
  const [expanded,setExpanded]=useState<string|null>(null)
  useEffect(()=>{const q=new URLSearchParams(window.location.search);setFrom(q.get('from')||defaults.from);setTo(q.get('to')||defaults.to);setAll(q.get('period')==='all');setMode(q.get('mode')==='decision'?'decision':'presentation');setView(FILTERS.some(x=>x[0]===q.get('view'))?q.get('view')!:'cohort');setReady(true)},[])
  useEffect(()=>{
    if(!ready)return
    const controller=new AbortController()
    const q=new URLSearchParams({mode,view,page:String(page),...(all?{period:'all'}:{from,to}),...(doctor?{doctorId:doctor}:{}),...(coordinator?{coordinatorId:coordinator}:{}),...(category?{category}:{})})
    setLoading(true);setError('')
    fetch('/api-proxy/reports/treatment-conversion?'+q,{signal:controller.signal,headers:{Authorization:'Bearer '+localStorage.getItem('cc_token')}})
      .then(async r=>{const d=await r.json();if(!r.ok)throw new Error(d.error||'Unable to load conversion');return d})
      .then(d=>{setData(d);setLoading(false)})
      .catch(e=>{if(e.name!=='AbortError'){setError(e.message);setData(null);setLoading(false)}})
    return()=>controller.abort()
  },[ready,from,to,all,mode,doctor,coordinator,category,view,page,refresh])
  const selectView=(v:string)=>{setPage(1);setView(v);setExpanded(null)}
  const s=data?.summary
  const card=(label:string,value:string|number,sub:string,v:string)=><button key={label} onClick={()=>selectView(v)} className="min-w-0 rounded-xl border border-gray-200 bg-white p-3 text-left hover:border-blue-400 dark:border-white/10 dark:bg-white/5"><p className="text-xs font-semibold text-gray-500">{label}</p><p className="mt-1 text-xl font-bold text-clinic-navy dark:text-white">{value}</p><p className="mt-1 text-xs text-gray-500">{sub}</p></button>
  return <main className="space-y-4 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-2"><div className="flex items-center gap-3"><Link aria-label="Back to reports" href="/reports" className="rounded-lg border p-2"><ArrowLeft size={16}/></Link><div><h1 className="text-xl font-bold text-clinic-navy dark:text-white">Treatment Conversion</h1><p className="text-xs text-gray-500">Documented patient decisions, linked bookings and accountable follow-up</p></div></div><button onClick={()=>setRefresh(x=>x+1)} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"><RefreshCw size={14}/>Refresh</button></header>
    <section className="rounded-xl border border-gray-200 bg-white p-3 dark:border-white/10 dark:bg-white/5">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <label className="text-xs font-semibold">Reporting basis<select value={mode} onChange={e=>{setPage(1);setMode(e.target.value)}} className={inputClass}><option value="presentation">Presentation cohort</option><option value="decision">Decision period</option></select></label>
        <label className="text-xs font-semibold">Dentist<select value={doctor} onChange={e=>{setPage(1);setDoctor(e.target.value)}} className={inputClass}><option value="">All dentists</option>{data?.filters.doctors.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label className="text-xs font-semibold">Coordinator<select value={coordinator} onChange={e=>{setPage(1);setCoordinator(e.target.value)}} className={inputClass}><option value="">All coordinators</option>{data?.filters.coordinators.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label className="text-xs font-semibold">Treatment category<select value={category} onChange={e=>{setPage(1);setCategory(e.target.value)}} className={inputClass}><option value="">All categories</option>{data?.filters.categories.map(d=><option key={d} value={d}>{d}</option>)}</select></label>
        <label className="text-xs font-semibold">From (Kampala)<input type="date" disabled={all} value={from} onChange={e=>{setPage(1);setFrom(e.target.value)}} className={inputClass}/></label>
        <label className="text-xs font-semibold">To (Kampala)<input type="date" disabled={all} value={to} onChange={e=>{setPage(1);setTo(e.target.value)}} className={inputClass}/></label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={all} onChange={e=>{setPage(1);setAll(e.target.checked)}}/>All time</label>
      </div>
      <p className="mt-2 text-xs text-gray-500">{mode==='presentation'?'Cohort uses the first documented presentation or patient decision; latest verified decision as of today. A decision proves presentation occurred by that date, not the actual presentation date.':'One procedure per period, using its last recorded patient decision within the date range.'} Prices are current known quotes, not historic values or revenue. Current work queues ignore the date range.</p>
    </section>
    {error&&<p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {loading&&<p role="status" className="text-sm text-gray-500">Loading verified metrics…</p>}
    {!loading&&data&&s&&<>
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
        {card(mode==='presentation'?'Documented presentations':'Recorded decisions',s.presentedCount,money(s.presentedValue)+' known · '+s.presentedMissingValue+' missing quotes','cohort')}
        {card('Fully accepted',s.acceptedCount,money(s.acceptedValue)+' known · '+s.acceptedMissingValue+' missing quotes','accepted')}
        {card('Case / value acceptance',pct(s.caseAcceptanceRate)+' / '+pct(s.valueAcceptanceRate),s.partialCount+' partial · '+s.declinedCount+' declined','cohort')}
        {card('Accepted → booked',pct(s.acceptedToBookedRate),s.bookedAfterAcceptance+' booked · 7-day rate '+pct(s.sevenDayBookingRate),'accepted')}
        {card('Accepted, first visit needed',s.acceptedUnbookedCount,money(s.moneyAtRisk)+' known · '+s.moneyAtRiskMissingValue+' missing quotes','unbooked')}
        {card('Next visit needed',s.nextVisitCount,s.cancellationsAwaitingReschedule+' first/next visits need rebooking','next-visit')}
        {card('Overdue follow-ups',s.overdueFollowUps,'On-time: '+pct(s.followUpOnTimeRate)+' · '+s.followUpsAssessed+' assessed','overdue')}
        {card('Historical review',s.historicalReviewCount,s.undocumentedPresentations+' new records lack evidence','review')}
      </div>
      <div className="flex flex-wrap gap-3 rounded-xl border border-gray-200 px-3 py-2 text-xs dark:border-white/10">
        <span>Median acceptance → booking: <strong>{s.medianDaysToSchedule===null?'Not measured':s.medianDaysToSchedule+' days'}</strong></span>
        <span>{s.bookedBeforeDecisionRecorded} booked before recorded acceptance</span><span>{s.presentationDateUnknown} actual presentation dates not recorded</span><span>{s.decisionMismatchCount} current decision/history inconsistencies</span>
        <Link href="/crm/treatment-scheduling" className="font-semibold text-blue-600">Scheduling worklist</Link><Link href="/reports/case-acceptance" className="font-semibold text-blue-600">Adjusted doctor performance</Link>
      </div>
      <section className="overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-white/10 dark:bg-white/5">
        <div className="flex flex-wrap items-center justify-between gap-2 p-3"><label className="flex items-center gap-2 text-sm font-semibold">Records<select value={view} onChange={e=>selectView(e.target.value)} className={inputClass}>{FILTERS.map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></label><span className="text-xs text-gray-500">{data.totalRows} records</span></div>
        <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead className="bg-gray-50 text-xs text-gray-500 dark:bg-white/5"><tr>{['Patient / procedure','Dentist / coordinator','Presentation evidence','Decision / recorded','Booking','Current status','Known quote','History'].map(x=><th key={x} className="whitespace-nowrap px-3 py-2 font-semibold">{x}</th>)}</tr></thead>
        <tbody>{data.rows.map(r=><RecordRow key={r.id} r={r} open={expanded===r.id} toggle={()=>setExpanded(expanded===r.id?null:r.id)}/>)}</tbody></table></div>
        {!data.rows.length&&<p className="p-5 text-sm text-gray-500">No records in this view. Select another filter or reporting period.</p>}
        <div className="flex items-center justify-between border-t p-3 text-xs dark:border-white/10"><button disabled={page<=1} onClick={()=>setPage(x=>x-1)} className="rounded border px-3 py-1 disabled:opacity-40">Previous</button><span>Page {page} of {Math.max(1,Math.ceil(data.totalRows/data.pageSize))}</span><button disabled={page*data.pageSize>=data.totalRows} onClick={()=>setPage(x=>x+1)} className="rounded border px-3 py-1 disabled:opacity-40">Next</button></div>
      </section>
    </>}
  </main>
}
function RecordRow({r,open,toggle}:{r:Row;open:boolean;toggle:()=>void}){
  const dateList=(values:string[])=>values.length?values.map(date).join(', '):'Not recorded'
  return <><tr className="border-t border-gray-100 dark:border-white/10"><td className="px-3 py-2"><Link href={'/patients/'+r.patientId+'?tab=treatment'} className="font-semibold text-blue-600 hover:underline">{r.patientName} <ArrowUpRight size={12} className="inline"/></Link><p className="text-xs text-gray-500">{r.treatmentName}{r.toothNumber?' · Tooth '+r.toothNumber:''}</p></td><td className="px-3 py-2"><p>{r.doctorName}</p><p className="text-xs text-gray-500">{r.coordinatorName}</p></td><td className="px-3 py-2 whitespace-nowrap">{date(r.presentationEvidenceAt)}<p className="text-xs text-gray-500">{r.presentationSource==='decision-evidence'?'Decision evidence':r.presentationSource==='explicit'?'Confirmed':'Unrecorded'}</p></td><td className="px-3 py-2">{r.decision??'Not verified'}<p className="text-xs text-gray-500">{date(r.decisionRecordedAt)}</p></td><td className="px-3 py-2 whitespace-nowrap">{date(r.firstBookingAt)}</td><td className="px-3 py-2">{r.status}<p className="text-xs text-gray-500">{r.schedulingState.replaceAll('-',' ')}</p></td><td className="px-3 py-2 whitespace-nowrap">{money(r.quote)}</td><td className="px-3 py-2"><button type="button" onClick={toggle} className="font-semibold text-blue-600">{open?'Close':'Details'}</button></td></tr>{open&&<tr><td colSpan={8} className="bg-gray-50 p-3 text-xs dark:bg-white/5"><div className="grid grid-cols-2 gap-2 md:grid-cols-4"><div><strong>Recommendation recorded</strong><p>{date(r.planCreatedAt)}</p></div><div><strong>Explicit presentation</strong><p>{date(r.explicitPresentationAt)}</p></div><div><strong>Current decision</strong><p>{r.currentDecision??'Not recorded'}{r.decisionMismatch?' · history mismatch':''}</p></div><div><strong>Follow-up due</strong><p>{date(r.followUpAt)}</p></div><div><strong>Approved delivery evidence</strong><p>{dateList(r.deliveryEvidenceDates)}</p></div><div><strong>Linked invoice recorded</strong><p>{dateList(r.invoiceDates)}</p></div><div><strong>Linked payment received</strong><p>{dateList(r.paymentDates)}</p></div><div><strong>Acceptance recorded</strong><p>{date(r.acceptedAt)}</p></div></div><p className="mt-2 text-gray-500">Delivery evidence does not imply full clinical completion. Invoices and payments are linked appointment evidence only, not amounts attributable to this procedure.</p></td></tr>}</>
}
