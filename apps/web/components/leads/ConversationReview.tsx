'use client'
import { useCallback, useEffect, useState } from 'react'

const categories = [
  ['PENDING','Needs review'], ['NEW_PATIENT','New patient'], ['EXISTING_PATIENT','Existing patient care'],
  ['ADMIN_ENQUIRY','Service enquiries'], ['SPAM_JOBS','Jobs / spam / suppliers'],
] as const
const display = (key: string) => categories.find(c=>c[0]===key)?.[1] || key
type Suggestion = { category:string; reason:string }
type Conv = {id:string; channel:string; displayName:string|null; waDisplayName:string|null; phoneNumber:string; archivedAt:string|null; messages:{id:string;content:string}[]; suggestion:Suggestion}
type History = {id:string;name:string|null;phone:string|null;source:string;lastMessage:string|null;status:string;updatedAt:string;suggestion:Suggestion}
type Data = {total:number;historicalTotal:number;conversations:Conv[];historical:History[]}

export default function ConversationReview({ token, inboxPath, onSaved, initialConversation, standalone = false, initialCategory = "PENDING", initialView = "all", dateQuery = "" }: {token:string|null;inboxPath:string;onSaved:()=>void;initialConversation?:string|null;standalone?:boolean;initialCategory?:string;initialView?:string;dateQuery?:string}) {
  const [open,setOpen] = useState(standalone || !!initialConversation)
  const [target,setTarget]=useState(initialConversation||'')
  const [category,setCategory] = useState(categories.some(c=>c[0]===initialCategory)?initialCategory:'PENDING')
  const [view,setView] = useState(initialView)
  const [page,setPage] = useState(1)
  const [data,setData] = useState<Data|null>(null)
  const [error,setError] = useState('')
  const [busy,setBusy] = useState(false)
  const [loading,setLoading] = useState(false)
  const [review,setReview] = useState<{kind:'conversations'|'history';row:Conv|History}|null>(null)
  const [choice,setChoice] = useState('')
  const [confirmed,setConfirmed] = useState(false)
  const [sameExistingLead,setSameExistingLead] = useState(false)
  const load = useCallback(async()=>{
    setLoading(true); setError('')
    try {
      const r=await fetch('/api-proxy/crm/enquiries?category='+category+'&page='+page+(target?'&conversationId='+encodeURIComponent(target):'')+(dateQuery?'&'+dateQuery:''),{headers:{Authorization:'Bearer '+token},cache:'no-store'})
      if(!r.ok) throw new Error('Could not load enquiries. Try again.')
      setData(await r.json())
    } catch(e){setError((e as Error).message)}
    finally{setLoading(false)}
  },[token,category,page,target,dateQuery])
  useEffect(()=>{if(open) void load()},[open,load])
  const start=(kind:'conversations'|'history',row:Conv|History)=>{
    setReview({kind,row});setChoice(row.suggestion.category==='PENDING'?'':row.suggestion.category);setConfirmed(false);setSameExistingLead(false);setError('')
  }
  async function save(){
    if(!review||!choice||!confirmed||busy)return
    setBusy(true);setError('')
    try{
      const row=review.row
      const res=await fetch('/api-proxy/crm/enquiries/'+review.kind+'/'+encodeURIComponent(row.id),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({category:choice,confirmed,sameExistingLead,...('messages' in row?{messageId:row.messages[0]?.id}:{updatedAt:row.updatedAt})})})
      const body=await res.json()
      if(!res.ok)throw new Error(body.error||'Could not save')
      setReview(null);onSaved();await load()
    }catch(e){setError((e as Error).message)}finally{setBusy(false)}
  }
  return <section className="rounded-2xl border border-sky-200 dark:border-sky-900 bg-white dark:bg-white/5 p-4 space-y-3">
    <div className="flex items-center justify-between gap-3 flex-wrap">
      <div><h2 className="font-semibold text-gray-800 dark:text-white">Conversation review</h2><p className="text-sm text-gray-500 dark:text-gray-300">Check why someone contacted the clinic. Only confirmed new-patient enquiries count towards new patient statistics.</p></div>
      {!standalone&&<button className="rounded-xl bg-sky-600 px-4 py-2 text-white text-sm font-semibold" onClick={()=>setOpen(v=>!v)}>{open?'Close review':'Review conversations'}</button>}
    </div>
    {open&&<>
      {dateQuery&&<p className="text-xs text-gray-500">Showing the dates selected on the dashboard.</p>}
      <div className="flex flex-wrap gap-2">{[['all','All records'],['conversations','Conversations'],['history','Earlier enquiry records']].map(([key,label])=><button key={key} onClick={()=>{setView(key);setPage(1)}} aria-pressed={view===key} className={'rounded-lg px-3 py-2 text-sm border '+(view===key?'bg-slate-700 text-white':'border-gray-200')}>{label}</button>)}</div>
      <div className="flex flex-wrap gap-2">{categories.map(([key,label])=><button key={key} onClick={()=>{setTarget('');setCategory(key);setPage(1);setReview(null)}} className={'rounded-lg px-3 py-2 text-sm border '+(category===key?'bg-sky-600 text-white border-sky-600':'border-gray-200 dark:border-white/20')}>{label}</button>)}</div>
      {target&&<button className="text-sm text-sky-600 underline" onClick={()=>setTarget('')}>Show all conversations needing review</button>}
      <p className="text-xs text-gray-500">Suggestions are based on the messages, not proof of patient identity. Read the conversation before confirming. Historical leads need separate review.</p>
      {error&&<p role="alert" className="text-sm text-red-600">{error}</p>}
      {loading?<p className="text-sm">Loading enquiries…</p>:data&&<>
        {view!=='history'&&<><h3 className="font-semibold text-sm">Conversations ({data.total})</h3>
        {!data.conversations.length&&<p className="text-sm text-gray-500">No conversations in this category on this page.</p>}
        {data.conversations.map(c=><div key={c.id} className="rounded-xl border border-gray-200 dark:border-white/10 p-3 flex items-start gap-3 justify-between flex-wrap"><div className="min-w-0 flex-1"><p className="font-medium text-sm">{c.displayName||c.waDisplayName||(['WHATSAPP','VOICE','SMS'].includes(c.channel)?c.phoneNumber:'Visitor')} · {c.channel.replace('_COMMENT',' comment').replace('VOICE','Phone')}</p><p className="text-xs text-sky-700 dark:text-sky-300">{display(c.suggestion.category)} — {c.suggestion.reason}</p><p className="text-sm text-gray-600 dark:text-gray-300 line-clamp-2 break-words">{c.messages[0]?.content}</p></div><button className="text-sm font-semibold text-sky-600" onClick={()=>start('conversations',c)}>Review</button></div>)}
        </>}{view!=='conversations'&&<><h3 className="font-semibold text-sm">Earlier enquiry records ({data.historicalTotal})</h3>
        {!data.historical.length&&<p className="text-sm text-gray-500">No earlier records in this category on this page.</p>}
        {data.historical.map(h=><div key={h.id} className="rounded-xl border border-gray-200 dark:border-white/10 p-3 flex gap-3 justify-between"><div className="min-w-0"><p className="text-sm font-medium">{h.name||h.phone||'Unknown contact'} · {h.source}</p><p className="text-xs text-gray-500">Original enquiry: {h.lastMessage||'No message available — verify against the original conversation.'}</p></div><button className="text-sm font-semibold text-sky-600" onClick={()=>start('history',h)}>Review</button></div>)}
        </>}<div className="flex gap-3 items-center text-sm"><button disabled={page===1} onClick={()=>setPage(p=>p-1)} className="disabled:opacity-40">Previous</button><span>Page {page}</span><button disabled={page*25>=(view==='history'?data.historicalTotal:view==='conversations'?data.total:Math.max(data.total,data.historicalTotal))} onClick={()=>setPage(p=>p+1)} className="disabled:opacity-40">Next</button></div>
      </>}
    </>}
    {review&&<div role="dialog" aria-modal="true" aria-label="Confirm enquiry type" className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"><div className="bg-white dark:bg-slate-900 rounded-2xl p-5 max-w-xl w-full max-h-[90vh] overflow-y-auto space-y-3">
      <h3 className="font-semibold text-lg">What did this person contact us about?</h3>
      {'messages' in review.row?<><div className="space-y-2 text-sm">{[...review.row.messages].reverse().map(m=><p key={m.id} className="bg-slate-100 dark:bg-white/10 rounded-lg p-2 whitespace-pre-wrap break-words">{m.content}</p>)}</div>{!['VOICE','SMS'].includes(review.row.channel)&&!review.row.archivedAt&&<a href={inboxPath+'?channel='+review.row.channel.toLowerCase()+'&conv='+encodeURIComponent(review.row.id)} target="_blank" rel="noreferrer" className="text-sky-600 text-sm underline">Open full conversation</a>}</>:<p className="text-sm break-words">{review.row.lastMessage||'No original message. Check the source before verifying.'}</p>}
      <div className="space-y-2">{categories.slice(1).map(([key,label],i)=><label key={key} className="flex gap-2 border rounded-lg p-2 text-sm"><input type="radio" name="category" checked={choice===key} onChange={()=>{setChoice(key);setConfirmed(false)}}/><span><strong>{label}</strong><br/>{['First-time patient interested in dental care. Counts towards acquisition.','Already a patient, checking a visit, treatment or account.','General questions, invoices or clinic services.','Recruitment, sales pitches or irrelevant messages.'][i]}</span></label>)}</div>
      {choice==='NEW_PATIENT'&&review.kind==='conversations'&&<label className="flex gap-2 text-xs"><input type="checkbox" checked={sameExistingLead} onChange={e=>setSameExistingLead(e.target.checked)}/>If there is exactly one matching earlier lead, I have verified it is the same person and enquiry.</label>}
      <label className="flex gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>I reviewed the original enquiry and verified this category.</label>
      {error&&<p role="alert" className="text-sm text-red-600">{error}</p>}
      <div className="flex justify-end gap-3"><button disabled={busy} onClick={()=>setReview(null)}>Cancel</button><button disabled={!choice||!confirmed||busy} onClick={save} className="bg-sky-600 text-white rounded-lg px-4 py-2 disabled:opacity-40">{busy?'Saving…':'Confirm classification'}</button></div>
    </div></div>}
  </section>
}
