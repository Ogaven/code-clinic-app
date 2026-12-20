'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { ClipboardList, RefreshCw } from 'lucide-react'

const priorities=['Review required','Time sensitive','Next action','Routine'] as const
type Priority=typeof priorities[number]
type Action='DISMISS'|'OVERRIDE'|'RESTORE'|'USEFUL'|'INCORRECT'
type Rule={code:string;reason:string;action:string;priority:Priority;defaultPriority:Priority;protected:boolean;destination:'followup'|'scheduling'|'patient';anchorAt:string|null;fingerprint:string;dismissed:boolean;expiresAt:string|null;reviewReason:string|null;feedback:'USEFUL'|'INCORRECT'|null}
type Case={id:string;patientId:string;patientName:string;patientNumber:number|null;treatmentName:string;toothNumber:string|null;doctorName:string|null;ownerName:string|null;historical:boolean;rules:Rule[]}
type Data={rows:Case[];total:number;page:number;pageSize:number;owners:{id:string;name:string}[];doctors:{id:string;name:string}[];counts:{current:number;historical:number;dismissed:number;overdueFollowups:number;acceptedUnscheduled:number;reviewRequired:number;timeSensitive:number;measuredDecisionCases:number;medianDecisionDays:number|null;useful:number;incorrect:number};asOf:string}
const styles:Record<Priority,string>={'Review required':'bg-amber-100 text-amber-900','Time sensitive':'bg-rose-100 text-rose-900','Next action':'bg-blue-100 text-blue-900','Routine':'bg-gray-100 text-gray-700'}
const selectStyle='rounded-lg border bg-white px-3 py-2 text-sm text-gray-900'
const buttonStyle='rounded-lg border px-3 py-2 text-sm font-semibold hover:bg-gray-50 dark:hover:bg-white/5 disabled:opacity-50'
const formatDate=(value:string)=>new Date(value).toLocaleString('en-GB',{timeZone:'Africa/Kampala',dateStyle:'medium',timeStyle:'short'})

export default function TreatmentPriorityWorkspace({prefix=''}:{prefix?:string}) {
  const [data,setData]=useState<Data|null>(null)
  const [view,setView]=useState('current')
  const [owner,setOwner]=useState('')
  const [doctor,setDoctor]=useState('')
  const [search,setSearch]=useState('')
  const [query,setQuery]=useState('')
  const [page,setPage]=useState(1)
  const [loading,setLoading]=useState(true)
  const [error,setError]=useState('')
  const [review,setReview]=useState<{item:Case;rule:Rule;action:Action}|null>(null)
  const [reason,setReason]=useState('')
  const [priority,setPriority]=useState<Priority>('Next action')
  const [saving,setSaving]=useState(false)
  const [reviewError,setReviewError]=useState('')
  const followup=prefix+'/crm/treatment-followup'
  const scheduling=prefix+'/crm/treatment-scheduling'
  const patient=(id:string)=>prefix+'/patients/'+encodeURIComponent(id)
  const load=useCallback(async(signal?:AbortSignal)=>{
    setLoading(true);setError('')
    try{
      const params=new URLSearchParams({view,owner,doctor,search:query,page:String(page)})
      const res=await fetch('/api-proxy/pipeline/treatment/priority?'+params,{headers:{Authorization:'Bearer '+localStorage.getItem('cc_token')},cache:'no-store',signal})
      const payload=await res.json()
      if(!res.ok)throw new Error(payload.error||'Unable to load priorities')
      if(!signal?.aborted)setData(payload)
    }catch(e){if(!signal?.aborted){setData(null);setError(e instanceof Error?e.message:'Unable to load priorities')}}
    finally{if(!signal?.aborted)setLoading(false)}
  },[view,owner,doctor,query,page])
  useEffect(()=>{const controller=new AbortController();void load(controller.signal);return()=>controller.abort()},[load])
  function openReview(item:Case,rule:Rule,action:Action){setReview({item,rule,action});setReason('');setPriority(rule.priority);setReviewError('')}
  async function saveReview(){
    if(!review||!reason.trim())return
    setSaving(true);setReviewError('')
    try{
      const res=await fetch('/api-proxy/pipeline/treatment/'+encodeURIComponent(review.item.id)+'/priority/review',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+localStorage.getItem('cc_token')},body:JSON.stringify({ruleCode:review.rule.code,fingerprint:review.rule.fingerprint,action:review.action,priority,reason})})
      const payload=await res.json()
      if(!res.ok)throw new Error(payload.error||'Unable to save review')
      setReview(null);await load()
    }catch(e){setReviewError(e instanceof Error?e.message:'Unable to save review')}finally{setSaving(false)}
  }
  return <div className="space-y-4 pb-8">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div><h1 className="flex items-center gap-2 text-xl font-extrabold text-gray-800 dark:text-white"><ClipboardList size={20} className="text-blue-600"/> Treatment priorities</h1><p className="text-sm text-gray-500 dark:text-gray-400">Allocate staff work using documented treatment decisions, appointments and deadlines. Operational priorities, not clinical urgency.</p></div>
      <div className="flex flex-wrap gap-2"><Link href={prefix+'/treatment-pipeline'} className={buttonStyle}>Treatment Pipeline</Link><Link href={followup} className={buttonStyle}>Follow-up</Link><Link href={scheduling} className={buttonStyle}>Scheduling</Link><button className={buttonStyle} disabled={loading} onClick={()=>void load()}><RefreshCw className="mr-1 inline" size={14}/> Refresh</button></div>
    </header>
    {data&&<><div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {([['Review required',data.counts.reviewRequired],['Time sensitive',data.counts.timeSensitive],['Eligible overdue follow-ups',data.counts.overdueFollowups],['Accepted needing a visit',data.counts.acceptedUnscheduled]] as const).map(([label,value])=><div key={label} className="rounded-xl border bg-white p-4 dark:border-white/10 dark:bg-white/5"><div className="text-xs text-gray-500 dark:text-gray-400">{label}</div><div className="mt-1 text-2xl font-bold dark:text-white">{value}</div></div>)}
    </div><div className="flex flex-wrap gap-x-6 gap-y-2 rounded-xl border px-4 py-3 text-sm dark:border-white/10"><span>Median recorded decision time: <strong>{data.counts.medianDecisionDays===null?'Not measurable':data.counts.medianDecisionDays+'d'}</strong> <span className="text-xs text-gray-500">({data.counts.measuredDecisionCases} open cases with dated evidence)</span></span><span>Recommendation feedback · last 30 days: <strong>{data.counts.useful} useful / {data.counts.incorrect} incorrect</strong></span></div></>}
    <div className="flex flex-wrap gap-2">
      {(['current','historical','dismissed'] as const).map(v=><button key={v} onClick={()=>{setView(v);setPage(1)}} className={buttonStyle+(view===v?' border-blue-600 bg-blue-50 text-blue-800 dark:bg-blue-900/30 dark:text-blue-200':'')}>{v==='current'?'Current':v==='historical'?'Historical review':'Temporarily dismissed'}{data?' · '+data.counts[v]:''}</button>)}
    </div>
    <div className="flex flex-wrap gap-2">
      <form className="flex flex-1 gap-2" onSubmit={e=>{e.preventDefault();setQuery(search.trim());setPage(1)}}><input aria-label="Search patient or treatment" placeholder="Search patient or treatment" value={search} onChange={e=>setSearch(e.target.value)} maxLength={100} className={selectStyle+' min-w-0 flex-1'}/><button type="submit" className={buttonStyle}>Search</button>{query&&<button type="button" className={buttonStyle} onClick={()=>{setSearch('');setQuery('');setPage(1)}}>Clear</button>}</form>
      <select aria-label="Coordinator" className={selectStyle} value={owner} onChange={e=>{setOwner(e.target.value);setPage(1)}}><option value="">All coordinators</option><option value="unassigned">Unassigned</option>{data?.owners.map(o=><option key={o.id} value={o.id}>{o.name}</option>)}</select>
      <select aria-label="Presenting dentist" className={selectStyle} value={doctor} onChange={e=>{setDoctor(e.target.value);setPage(1)}}><option value="">All dentists</option>{data?.doctors.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select>
    </div>
    {error&&<p role="alert" className="rounded-xl bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
    {loading?<p className="text-sm text-gray-500">Loading treatment priorities…</p>:data&&<div className="space-y-2">
      <p className="text-xs text-gray-500">{data.total} procedures · reviewed as of {formatDate(data.asOf)} · dismissing a suggestion never resolves treatment or follow-up.</p>
      {!data.rows.length&&<div className="rounded-xl border p-5 text-sm text-gray-500">No recommendations match this view.</div>}
      {data.rows.map(item=><article key={item.id} data-plan-id={item.id} className="rounded-xl border bg-white p-4 dark:border-white/10 dark:bg-white/5">
        <div className="flex flex-wrap items-start justify-between gap-2"><div><Link href={patient(item.patientId)} className="font-bold text-blue-700 hover:underline dark:text-blue-300">{item.patientName}</Link><span className="ml-2 text-xs text-gray-500">{item.patientNumber!==null?'CC-'+item.patientNumber:''}</span><p className="text-sm dark:text-white">{item.treatmentName}{item.toothNumber?' · Tooth '+item.toothNumber:''}</p><p className="text-xs text-gray-500">{item.doctorName??'No dentist recorded'} · {item.ownerName??'Unassigned'}</p></div></div>
        <div className="mt-3 divide-y dark:divide-white/10">{item.rules.map(rule=><section key={rule.code} data-rule={rule.code} className="py-3 first:pt-0 last:pb-0">
          <div className="flex flex-wrap items-center gap-2"><span className={'rounded-md px-2 py-1 text-xs font-semibold '+styles[rule.priority]}>{rule.priority}</span>{rule.protected&&<span className="text-xs font-medium text-amber-700 dark:text-amber-300">Protected review</span>}{rule.feedback&&<span className="text-xs text-gray-500">Marked {rule.feedback.toLowerCase()}</span>}</div>
          <p className="mt-2 text-sm font-semibold dark:text-white">{rule.reason}</p><p className="mt-1 text-sm text-gray-600 dark:text-gray-300">{rule.action}</p>
          {rule.expiresAt&&<p className="mt-1 text-xs text-gray-500">{rule.dismissed?'Dismissed':'Priority overridden'} until {formatDate(rule.expiresAt)} · {rule.reviewReason}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <Link href={rule.destination==='scheduling'?scheduling+'?plan='+encodeURIComponent(item.id):rule.destination==='followup'?followup+'?plan='+encodeURIComponent(item.id)+(item.historical?'&historical=1':''):patient(item.patientId)} className="rounded-lg bg-blue-700 px-3 py-2 text-xs font-semibold text-white">{rule.destination==='scheduling'?'Open scheduling':rule.destination==='followup'?'Open case coordination':'Open patient record'}</Link>
            {!rule.protected&&!rule.dismissed&&<><button className={buttonStyle} onClick={()=>openReview(item,rule,'DISMISS')}>Dismiss 7 days</button><button className={buttonStyle} onClick={()=>openReview(item,rule,'OVERRIDE')}>Change priority</button></>}
            {rule.expiresAt&&<button className={buttonStyle} onClick={()=>openReview(item,rule,'RESTORE')}>Restore</button>}
            <button className={buttonStyle} onClick={()=>openReview(item,rule,'USEFUL')}>Useful</button><button className={buttonStyle} onClick={()=>openReview(item,rule,'INCORRECT')}>Incorrect</button>
          </div>
        </section>)}</div>
      </article>)}
      {data.total>data.pageSize&&<div className="flex justify-between"><button className={buttonStyle} disabled={data.page<=1} onClick={()=>setPage(data.page-1)}>Previous</button><span className="self-center text-sm">Page {data.page} of {Math.ceil(data.total/data.pageSize)}</span><button className={buttonStyle} disabled={data.page*data.pageSize>=data.total} onClick={()=>setPage(data.page+1)}>Next</button></div>}
    </div>}
    {review&&<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"><section role="dialog" aria-modal="true" aria-labelledby="priority-review-title" className="w-full max-w-lg rounded-2xl bg-white p-5 shadow-xl dark:bg-gray-900"><h2 id="priority-review-title" className="text-lg font-bold dark:text-white">{({DISMISS:'Dismiss recommendation',OVERRIDE:'Change priority',RESTORE:'Restore recommendation',USEFUL:'Record useful recommendation',INCORRECT:'Record incorrect recommendation'})[review.action]}</h2><p className="mt-1 text-sm text-gray-500">{review.item.patientName} · {review.item.treatmentName}</p>
      {review.action==='OVERRIDE'&&<label className="mt-4 block text-sm">New operational priority<select value={priority} onChange={e=>setPriority(e.target.value as Priority)} className={selectStyle+' mt-1 block w-full'}>{priorities.map(v=><option key={v}>{v}</option>)}</select></label>}
      <label className="mt-4 block text-sm">Reason (required)<textarea autoFocus value={reason} onChange={e=>setReason(e.target.value)} rows={3} maxLength={500} className={selectStyle+' mt-1 block w-full'} placeholder="Explain your review of this recommendation."/></label>
      <p className="mt-2 text-xs text-gray-500">Only recommendation review is recorded. No patient message, treatment decision, appointment or clinical hold is changed.</p>{reviewError&&<p role="alert" className="mt-2 text-sm text-red-600">{reviewError}</p>}
      <div className="mt-4 flex justify-end gap-2"><button className={buttonStyle} disabled={saving} onClick={()=>{setReview(null);void load()}}>Cancel</button><button className="rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" disabled={saving||!reason.trim()} onClick={()=>void saveReview()}>{saving?'Saving…':'Save review'}</button></div>
    </section></div>}
  </div>
}
