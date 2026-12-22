'use client'
import { useEffect, useState, useCallback } from 'react'
import { Loader2, MessageSquare, Phone, Sparkles, X } from 'lucide-react'

type Draft = {
  id:string; channel:'WHATSAPP'|'CALL'; source:string; state:string; text:string; approvedText:string|null;
  suggestedNextStep:string; createdAt:string; approvedAt:string|null; stale:boolean
}
type DraftResult={version:string;draft:Draft|null;whatsappBlock:string|null;callBlock:string|null;sendBlock:string|null;previousOutcome:{eventType:string;createdAt:string}|null;recordedNextAction:string|null;recordedFollowUpNote:string|null}
const labels:Record<string,string>={DRAFT:'Draft awaiting review',APPROVED:'Staff approved — not sent',REJECTED:'Rejected',ACCEPTED_BY_PROVIDER:'Accepted by WhatsApp — delivery not confirmed',SEND_PENDING:'Send pending reconciliation',SEND_REVIEW:'Send needs review — do not resend',OUTCOME_RECORDED:'Outcome recorded'}
const outcomeOptions=[['REACHED','Reached / responded'],['NO_ANSWER','No response'],['CALL_BACK','Requested a call back'],['DECLINED','Declined'],['CLINICAL_QUESTION','Clinical question — dentist review'],['COMPLAINT','Complaint'],['OTHER','Other']]
export default function TreatmentDraftAssistant({planId,patientName,onClose,onOutcome}:{planId:string;patientName:string;onClose:()=>void;onOutcome:(draftId:string,response:string)=>void}){
  const [data,setData]=useState<DraftResult|null>(null)
  const [channel,setChannel]=useState<'WHATSAPP'|'CALL'>('WHATSAPP')
  const [useAi,setUseAi]=useState(false)
  const [text,setText]=useState('')
  const [confirmed,setConfirmed]=useState(false)
  const [sendConfirmed,setSendConfirmed]=useState(false)
  const [reason,setReason]=useState('')
  const [rejecting,setRejecting]=useState(false)
  const [response,setResponse]=useState('REACHED')
  const [busy,setBusy]=useState(true)
  const [error,setError]=useState('')
  const url='/api-proxy/pipeline/treatment/'+encodeURIComponent(planId)+'/follow-up/draft'
  const request=useCallback(async(path:string='',body?:object)=>{
    const r=await fetch(url+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+localStorage.getItem('cc_token'),'Content-Type':'application/json'},cache:'no-store',...(body?{body:JSON.stringify(body)}:{})})
    const result=await r.json().catch(()=>({}))
    if(!r.ok)throw new Error(result.error||'Unable to load or update draft')
    return result
  },[url])
  const load=useCallback(async()=>{
    const result=await request() as DraftResult
    setData(result)
    setText(result.draft?.approvedText||result.draft?.text||'')
    if(result.draft)setChannel(result.draft.channel)
    setConfirmed(false);setSendConfirmed(false);setReason('');setRejecting(false)
  },[request])
  useEffect(()=>{let alive=true;setBusy(true);void load().catch(e=>{if(alive)setError(e.message)}).finally(()=>{if(alive)setBusy(false)});return()=>{alive=false}},[load])
  const act=async(path:string,body:object)=>{
    if(busy)return
    setBusy(true);setError('')
    try{await request(path,body);await load()}catch(e){setError(e instanceof Error?e.message:'Unable to update draft');try{await load()}catch{}}finally{setBusy(false)}
  }
  const d=data?.draft
  const canGenerate=!d||d.state==='REJECTED'||d.state==='OUTCOME_RECORDED'||(d.stale&&!['SEND_PENDING','SEND_REVIEW','ACCEPTED_BY_PROVIDER'].includes(d.state))
  const blocked=channel==='WHATSAPP'?data?.whatsappBlock:data?.callBlock
  const mayRecord=d&&['APPROVED','ACCEPTED_BY_PROVIDER','SEND_PENDING','SEND_REVIEW'].includes(d.state)
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-6">
    <section role="dialog" aria-modal="true" aria-labelledby="draft-title" className="flex max-h-[92vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl dark:bg-gray-900">
      <div className="flex items-start justify-between border-b p-4 dark:border-gray-700">
        <div><h2 id="draft-title" className="flex items-center gap-2 text-lg font-bold text-gray-900 dark:text-white"><Sparkles size={17} className="text-blue-600"/> Follow-up assistant</h2><p className="text-sm text-gray-500">{patientName}</p></div>
        <button type="button" aria-label="Close assistant" disabled={busy} onClick={onClose} className="rounded-lg p-2 hover:bg-gray-100 dark:text-white dark:hover:bg-gray-800"><X size={18}/></button>
      </div>
      <div className="space-y-4 overflow-y-auto p-4 text-sm text-gray-700 dark:text-gray-200">
        {error&&<p role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-red-700">{error}</p>}
        {!data&&busy&&<div className="flex justify-center py-8"><Loader2 className="animate-spin text-blue-600"/></div>}
        {data&&<>
          {data.previousOutcome&&<p className="text-xs text-gray-500">Previous case follow-up: {data.previousOutcome.eventType.replace('FOLLOW_UP_','').toLowerCase()} · {new Date(data.previousOutcome.createdAt).toLocaleString('en-GB',{timeZone:'Africa/Kampala'})}</p>}
          {(data.recordedNextAction||data.recordedFollowUpNote)&&<details className="rounded-lg border p-2 dark:border-gray-700"><summary className="cursor-pointer font-medium">Recorded follow-up context (staff only)</summary>{data.recordedNextAction&&<p className="mt-2 whitespace-pre-wrap">Next action: {data.recordedNextAction}</p>}{data.recordedFollowUpNote&&<p className="mt-2 whitespace-pre-wrap">{data.recordedFollowUpNote}</p>}</details>}
          {d&&<div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2"><span className="rounded-full bg-blue-50 px-2.5 py-1 text-xs font-semibold text-blue-800">{labels[d.state]||d.state}</span><span className="text-xs text-gray-500">{d.source==='AI_ASSISTED'?'AI-assisted, approved wording':d.source==='LOCAL_FALLBACK'?'Safe local fallback':'Approved local wording'}</span></div>
            {d.stale&&<p className="rounded-lg bg-amber-50 p-2 text-amber-800">The patient or case changed. This draft cannot be sent or approved.</p>}
            <div className="rounded-lg bg-slate-50 p-3 dark:bg-white/5"><p className="text-xs font-semibold text-gray-500">Suggested next action</p><p className="mt-1">{d.suggestedNextStep}</p></div>
            <label htmlFor="draft-message" className="block font-semibold">{d.channel==='CALL'?'Staff call script':'WhatsApp message'}</label>
            <textarea id="draft-message" rows={5} maxLength={900} readOnly={d.state!=='DRAFT'||d.stale} value={text} onChange={e=>{setText(e.target.value);setConfirmed(false)}} className="w-full resize-y rounded-lg border bg-white p-3 text-gray-900 read-only:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-white"/>
            {d.state==='DRAFT'&&!d.stale&&<><p className="text-xs text-gray-500">Do not add clinical advice, unapproved prices, discounts, guarantees or financing promises. Refer clinical questions to the dentist.</p><label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)} className="mt-1"/><span>I verified the content, recipient and contact permission{d.channel==='CALL'?' (including permission to call)':''}.</span></label><button type="button" disabled={busy||!confirmed||text.trim().length<10} onClick={()=>void act('/review',{draftId:d.id,decision:'APPROVE',text,confirmed:true,expectedUpdatedAt:data.version})} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50">Approve draft</button></>}
            {['DRAFT','APPROVED'].includes(d.state)&&<div>{rejecting?<div className="space-y-2"><label htmlFor="draft-reason" className="block font-semibold">Rejection reason</label><input id="draft-reason" value={reason} maxLength={900} onChange={e=>setReason(e.target.value)} className="w-full rounded-lg border p-2 dark:bg-gray-800"/><button disabled={busy||!reason.trim()} type="button" onClick={()=>void act('/review',{draftId:d.id,decision:'REJECT',reason})} className="rounded-lg border px-3 py-2 font-semibold disabled:opacity-50">Confirm rejection</button></div>:<button type="button" disabled={busy} onClick={()=>setRejecting(true)} className="text-sm font-semibold text-red-700">Reject draft</button>}</div>}
            {d.state==='APPROVED'&&d.channel==='WHATSAPP'&&!d.stale&&<div className="space-y-2 rounded-lg border p-3 dark:border-gray-700">
              {data.sendBlock?<p className="text-amber-700">{data.sendBlock}</p>:<><label className="flex items-start gap-2"><input type="checkbox" checked={sendConfirmed} onChange={e=>setSendConfirmed(e.target.checked)} className="mt-1"/><span>Send this exact approved message now to the verified patient.</span></label><button disabled={busy||!sendConfirmed} type="button" onClick={()=>void act('/send',{draftId:d.id,confirmed:true,expectedUpdatedAt:data.version})} className="rounded-lg bg-emerald-700 px-4 py-2 font-semibold text-white disabled:opacity-50">Send approved WhatsApp</button></>}
            </div>}
            {mayRecord&&<div className="space-y-2 rounded-lg border p-3 dark:border-gray-700"><label htmlFor="draft-outcome" className="block font-semibold">Actual communication outcome</label><p className="text-xs text-gray-500">Record only what actually happened, not approval or provider acceptance. Reconcile an uncertain send in the inbox first.</p><select id="draft-outcome" value={response} onChange={e=>setResponse(e.target.value)} className="w-full rounded-lg border p-2 dark:bg-gray-800">{outcomeOptions.map(([v,l])=><option key={v} value={v}>{l}</option>)}</select><button type="button" disabled={busy} onClick={()=>onOutcome(d.id,response)} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50">Record outcome &amp; next action</button></div>}
          </div>}
          {canGenerate&&<div className="space-y-3 border-t pt-3 dark:border-gray-700">
            <div className="grid grid-cols-2 gap-2">{(['WHATSAPP','CALL'] as const).map(c=><button key={c} type="button" onClick={()=>setChannel(c)} disabled={busy} aria-pressed={channel===c} className={'flex items-center justify-center gap-2 rounded-lg border p-2.5 font-semibold '+(channel===c?'border-blue-600 bg-blue-50 text-blue-800':'dark:border-gray-700')}>{c==='WHATSAPP'?<MessageSquare size={15}/>:<Phone size={15}/>} {c==='WHATSAPP'?'WhatsApp':'Call script'}</button>)}</div>
            {blocked&&<p className="rounded-lg bg-amber-50 p-2 text-amber-800">{blocked}</p>}
            <label className="flex items-start gap-2"><input type="checkbox" checked={useAi} onChange={e=>setUseAi(e.target.checked)} className="mt-1"/><span>AI-assisted wording selection <span className="block text-xs text-gray-500">No identifiable information is shared. Local preparation works without a provider.</span></span></label>
            <button type="button" disabled={busy||!!blocked} onClick={()=>void act('',{channel,useAi,expectedUpdatedAt:data.version})} className="flex items-center gap-2 rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50">{busy?<Loader2 size={16} className="animate-spin"/>:<Sparkles size={16}/>} Prepare draft</button>
          </div>}
        </>}
      </div>
    </section>
  </div>
}
