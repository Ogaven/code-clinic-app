'use client'
import { useEffect,useState } from 'react'

const field='rounded-lg border bg-white px-3 py-2 text-sm text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-white'
const action='rounded-lg border px-3 py-2 text-sm font-semibold disabled:opacity-50'
const primary='rounded-lg bg-blue-700 px-3 py-2 text-sm font-semibold text-white disabled:opacity-50'
const today=()=>new Date(Date.now()+3*3600000).toISOString().slice(0,10)
const localDate=(iso:string)=>new Date(Date.parse(iso)+3*3600000).toISOString().slice(0,16)
const instant=(value:string)=>new Date(value+':00+03:00').toISOString()
const fmt=(value:string)=>new Date(value).toLocaleString('en-GB',{timeZone:'Africa/Kampala',dateStyle:'medium',timeStyle:'short'})
const headers=()=>({Authorization:'Bearer '+localStorage.getItem('cc_token'),'Content-Type':'application/json'})
async function request(path:string,method='GET',body?:unknown){
 const res=await fetch('/api-proxy/scheduling/intelligent'+path,{method,headers:headers(),cache:'no-store',...(body!==undefined?{body:JSON.stringify(body)}:{})})
 const data=await res.json().catch(()=>({}))
 if(!res.ok)throw Error(data.error||'Unable to complete scheduling request')
 return data
}
type Item={id:string;patientId:string;patient:{firstName:string;lastName:string};doctorId:string|null;serviceId:string|null;treatmentName:string;doctorName:string|null}
type Readiness={enabled:boolean;blocker:string|null;canRecordReadiness:boolean;planVersion:string;visitEvidence:string;minimumDuration:number;visitNumber:number;ready:boolean;readiness:null|{durationMins:number;labStatus:string;sequenceStatus:string;earliestDate:string;reason:string}}
type Slot={startAt:string;endAt:string;resourceIds:string[];resources:string[]}
type Result={slots:Slot[];excludedDays:number;planVersion:string;configVersion:string;readinessId:string;durationMins:number;visitNumber:number}
const message=(e:unknown)=>e instanceof Error?e.message:'Unable to complete request'
export function IntelligentTreatmentPanel({item,onClose,onBooked}:{item:Item;onClose:()=>void;onBooked:()=>void}){
 const [readiness,setReadiness]=useState<Readiness|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[duration,setDuration]=useState(30)
 const [lab,setLab]=useState(''),[sequence,setSequence]=useState(''),[earliest,setEarliest]=useState(today),[reason,setReason]=useState('')
 const [pref,setPref]=useState({startDate:today(),endDate:new Date(Date.now()+6*86400000+3*3600000).toISOString().slice(0,10),earliestTime:'08:00',latestTime:'18:00'})
 const [results,setResults]=useState<Result|null>(null),[chosen,setChosen]=useState<Slot|null>(null),[confirmed,setConfirmed]=useState(false),[notify,setNotify]=useState(false),[selectionReason,setSelectionReason]=useState('')
 const path='/'+encodeURIComponent(item.id)
 async function load(){
  setBusy(true);setError('');setResults(null);setChosen(null);setConfirmed(false)
  try{const data:Readiness=await request(path+'/readiness');setReadiness(data);setDuration(data.readiness?.durationMins??data.minimumDuration??30);setLab(data.readiness?.labStatus??'');setSequence(data.readiness?.sequenceStatus??'');setEarliest(data.readiness?.earliestDate??today());setReason(data.readiness?.reason??'')}catch(e){setError(message(e))}finally{setBusy(false)}
 }
 useEffect(()=>{void load()},[item.id])
 async function saveReadiness(){
  if(!readiness)return
  setBusy(true);setError('')
  try{await request(path+'/readiness','POST',{expectedPlanVersion:readiness.planVersion,visitEvidence:readiness.visitEvidence,durationMins:duration,labStatus:lab,sequenceStatus:sequence,earliestDate:earliest,reason});await load()}catch(e){setError(message(e));setBusy(false)}
 }
 function updatePref(key:keyof typeof pref,value:string){setPref(p=>({...p,[key]:value}));setResults(null);setChosen(null);setConfirmed(false)}
 async function search(){
  setBusy(true);setError('');setResults(null);setChosen(null);setConfirmed(false)
  try{setResults(await request(path+'/recommendations?'+new URLSearchParams(pref)))}catch(e){setError(message(e))}finally{setBusy(false)}
 }
 async function book(){
  if(!chosen||!results||!confirmed)return
  setBusy(true);setError('')
  try{
   const res=await fetch('/api-proxy/scheduling/appointments',{method:'POST',headers:headers(),body:JSON.stringify({patientId:item.patientId,doctorId:item.doctorId,serviceId:item.serviceId,startAt:chosen.startAt,endAt:chosen.endAt,treatmentPlanId:item.id,treatmentCoordination:true,notify,intelligent:{resourceIds:chosen.resourceIds,planVersion:results.planVersion,configVersion:results.configVersion,readinessId:results.readinessId,preference:pref,confirmed:true,reason:selectionReason}})})
   const data=await res.json().catch(()=>({}));if(!res.ok)throw Error(data.error||'Booking failed')
   window.dispatchEvent(new Event('appointment-updated'));onBooked()
  }catch(e){setError(message(e));setConfirmed(false)}finally{setBusy(false)}
 }
 return <div role="dialog" aria-modal="true" aria-label="Intelligent scheduling" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3">
  <section className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-5 dark:bg-gray-900">
   <div className="flex items-start justify-between gap-3"><div><h2 className="text-lg font-bold">Intelligent scheduling</h2><p className="text-sm text-gray-500">{item.patient.firstName} {item.patient.lastName} · {item.treatmentName}</p><p className="text-xs text-gray-500">{item.doctorName??'No assigned dentist'}{readiness?' · Visit '+readiness.visitNumber:''}</p></div><button className={action} disabled={busy} onClick={onClose}>Close</button></div>
   {error&&<p role="alert" className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</p>}
   {!readiness&&busy&&<p className="mt-3 text-sm">Loading clinical readiness…</p>}
   {readiness?.blocker&&<p className="mt-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{readiness.blocker}</p>}
   {readiness&&!readiness.blocker&&<>
    <div className="my-4 rounded-xl border p-3"><h3 className="font-semibold">Clinical readiness</h3><p className="text-sm text-gray-500">{readiness.ready?'Current dentist clearance recorded · '+readiness.readiness?.durationMins+' min':'Assigned dentist must confirm duration, lab and visit sequence.'}</p>
     {readiness.canRecordReadiness&&<div className="mt-3 grid gap-3 sm:grid-cols-2">
      <label className="flex flex-col gap-1 text-sm">Required duration (minutes)<input type="number" min={readiness.minimumDuration} max={720} value={duration} onChange={e=>setDuration(+e.target.value)} className={field}/></label>
      <label className="flex flex-col gap-1 text-sm">Lab readiness<select value={lab} onChange={e=>setLab(e.target.value)} className={field}><option value="">Select</option><option value="NOT_REQUIRED">Not required</option><option value="READY">Lab work ready</option><option value="PENDING">Waiting for lab</option></select></label>
      <label className="flex flex-col gap-1 text-sm">Treatment sequence<select value={sequence} onChange={e=>setSequence(e.target.value)} className={field}><option value="">Select</option><option value="CLEARED">Next visit cleared</option><option value="WAITING">Prior step pending</option></select></label>
      <label className="flex flex-col gap-1 text-sm">Earliest appropriate date<input type="date" value={earliest} onChange={e=>setEarliest(e.target.value)} className={field}/></label>
      <label className="flex flex-col gap-1 text-sm sm:col-span-2">Clinical readiness note<textarea value={reason} maxLength={500} onChange={e=>setReason(e.target.value)} className={field}/></label>
      <button disabled={busy||!reason.trim()||!lab||!sequence||!earliest||duration<readiness.minimumDuration} className={primary} onClick={()=>void saveReadiness()}>Record readiness</button>
     </div>}
    </div>
    {readiness.ready&&<><h3 className="font-semibold">Patient's preferred appointment window (Kampala)</h3><div className="mt-2 grid grid-cols-2 gap-2">
      <label className="flex flex-col text-sm">From<input className={field} type="date" value={pref.startDate} onChange={e=>updatePref('startDate',e.target.value)}/></label>
      <label className="flex flex-col text-sm">Until<input className={field} type="date" value={pref.endDate} onChange={e=>updatePref('endDate',e.target.value)}/></label>
      <label className="flex flex-col text-sm">Earliest time<input className={field} type="time" value={pref.earliestTime} onChange={e=>updatePref('earliestTime',e.target.value)}/></label>
      <label className="flex flex-col text-sm">Latest end time<input className={field} type="time" value={pref.latestTime} onChange={e=>updatePref('latestTime',e.target.value)}/></label>
     </div><button disabled={busy} className={primary+' mt-3'} onClick={()=>void search()}>Find suitable slots</button>
     {results&&<div className="mt-4 space-y-2"><p className="text-sm text-gray-500">{results.slots.length?'Earliest suitable slots · '+results.durationMins+' minutes':'No verified slot fits this window. Check schedules, resource availability or another patient-agreed date.'}{results.excludedDays?' · '+results.excludedDays+' day(s) had incomplete schedules.':''}</p>
      {results.slots.map(s=><button disabled={busy} key={s.startAt} className={'block w-full rounded-lg border p-3 text-left text-sm '+(chosen?.startAt===s.startAt?'border-blue-600 bg-blue-50 text-blue-900':'')} onClick={()=>{setChosen(s);setConfirmed(false)}}><strong>{fmt(s.startAt)} – {new Date(s.endAt).toLocaleTimeString('en-GB',{timeZone:'Africa/Kampala',hour:'2-digit',minute:'2-digit'})}</strong><div className="text-xs text-gray-500">{s.resources.join(' · ')}</div></button>)}
     </div>}
     {chosen&&<div className="mt-4 space-y-2 rounded-xl border p-3"><label className="flex flex-col text-sm">Optional booking explanation<textarea className={field} value={selectionReason} maxLength={500} onChange={e=>setSelectionReason(e.target.value)}/></label><label className="flex gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I have confirmed this exact slot with the patient or responsible staff.</label><label className="flex gap-2 text-sm"><input type="checkbox" checked={notify} onChange={e=>setNotify(e.target.checked)}/> Send standard booking notification</label><button className={primary} disabled={!confirmed||busy} onClick={()=>void book()}>{busy?'Checking availability…':'Confirm appointment'}</button></div>}
    </>}
   </>}
  </section></div>
}
type Resource={id:string;name:string;kind:'CHAIR'|'EQUIPMENT'|'ASSISTANT';windows:{startAt:string;endAt:string}[]}
type Profile={serviceId:string;qualifiedDoctorIds:string[];chairIds:string[];equipmentIds:string[];assistantIds:string[];minimumDurationMins:number}
type Config={resources:Resource[];profiles:Profile[]}
type Settings={config:Config;version:string|null;services:{id:string;name:string;durationMins:number}[];doctors:{id:string;name:string}[]}
type Capacity={configuredChairCount:number;configuredChairMinutes:number;bookedChairMinutes:number;unusedConfiguredChairMinutes:number;scheduledUtilizationPct:number|null;unallocatedAppointments:number;verifiedAppointments:number;cancelledOrMissed:number;measuredVisits:number;actualProductiveMinutes:number|null;productionPerChairHour:number|null}
export function IntelligentSchedulingSettings({onClose}:{onClose:()=>void}){
 const [settings,setSettings]=useState<Settings|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[confirmed,setConfirmed]=useState(false),[saved,setSaved]=useState(false)
 const [capacity,setCapacity]=useState<Capacity|null>(null),[metricFrom,setMetricFrom]=useState(today),[metricTo,setMetricTo]=useState(today)
 useEffect(()=>{request('/config').then(setSettings).catch(e=>setError(message(e)))},[])
 const setConfig=(config:Config)=>{setSettings(s=>s?{...s,config}:s);setConfirmed(false);setSaved(false)}
 const config=settings?.config
 const addResource=()=>{if(config)setConfig({...config,resources:[...config.resources,{id:crypto.randomUUID(),name:'',kind:'CHAIR',windows:[]}]})}
 const editResource=(index:number,resource:Resource)=>{if(config)setConfig({...config,resources:config.resources.map((r,i)=>i===index?resource:r)})}
 const editProfile=(index:number,profile:Profile)=>{if(config)setConfig({...config,profiles:config.profiles.map((r,i)=>i===index?profile:r)})}
 async function save(){
  if(!settings||!confirmed)return
  setBusy(true);setError('')
  try{const data=await request('/config','PUT',{expectedVersion:settings.version,config:settings.config});setSettings({...settings,...data});setConfirmed(false);setSaved(true)}catch(e){setError(message(e))}finally{setBusy(false)}
 }
 async function loadCapacity(){
  setError('');setBusy(true);setCapacity(null)
  try{setCapacity(await request('/capacity?'+new URLSearchParams({startDate:metricFrom,endDate:metricTo,earliestTime:'00:00',latestTime:'23:59'})))}catch(e){setError(message(e))}finally{setBusy(false)}
 }
 const options=(list:{id:string;name:string}[],selected:string[],onChange:(ids:string[])=>void)=><select multiple aria-label="Select eligible resources or dentists" value={selected} className={field+' min-h-[78px] w-full'} onChange={e=>onChange(Array.from(e.target.selectedOptions).map(o=>o.value))}>{list.map(r=><option key={r.id} value={r.id}>{r.name||'Unnamed resource'}</option>)}</select>
 return <div role="dialog" aria-modal="true" aria-label="Scheduling pilot settings" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3"><section className="max-h-[91vh] w-full max-w-4xl overflow-y-auto rounded-2xl bg-white p-5 dark:bg-gray-900">
  <header className="flex justify-between gap-2"><div><h2 className="text-lg font-bold">Scheduling pilot settings</h2><p className="text-sm text-gray-500">Only explicitly configured procedures enter the pilot. Register actual resource availability; never assume a chair or assistant is free.</p></div><button className={action} onClick={onClose} disabled={busy}>Close</button></header>
  {error&&<p className="my-3 rounded-lg bg-red-50 p-3 text-sm text-red-800" role="alert">{error}</p>}{saved&&<p className="my-3 text-sm text-emerald-700">Configuration saved.</p>}
  {config&&settings&&<>
  <div className="my-4 flex items-center justify-between"><h3 className="font-semibold">Resources</h3><button className={action} onClick={addResource}>Add resource</button></div>
  {config.resources.map((r,i)=><div className="mb-3 rounded-xl border p-3" key={r.id}><div className="flex flex-wrap gap-2"><input aria-label="Resource name" className={field+' flex-1'} value={r.name} placeholder="Resource name" onChange={e=>editResource(i,{...r,name:e.target.value})}/><select aria-label="Resource type" className={field} value={r.kind} onChange={e=>editResource(i,{...r,kind:e.target.value as Resource['kind']})}><option value="CHAIR">Chair</option><option value="EQUIPMENT">Equipment</option><option value="ASSISTANT">Assistant</option></select><button className={action} onClick={()=>setConfig({...config,resources:config.resources.filter(x=>x.id!==r.id)})}>Remove</button></div>
    <div className="mt-2 text-xs text-gray-500">Verified availability (Kampala)</div>{r.windows.map((w,j)=><div key={j} className="mt-2 flex flex-wrap gap-2"><input aria-label="Available from" type="datetime-local" className={field} value={localDate(w.startAt)} onChange={e=>{if(e.target.value)editResource(i,{...r,windows:r.windows.map((x,k)=>k===j?{...x,startAt:instant(e.target.value)}:x)})}}/><input aria-label="Available until" type="datetime-local" className={field} value={localDate(w.endAt)} onChange={e=>{if(e.target.value)editResource(i,{...r,windows:r.windows.map((x,k)=>k===j?{...x,endAt:instant(e.target.value)}:x)})}}/><button className={action} onClick={()=>editResource(i,{...r,windows:r.windows.filter((_,k)=>j!==k)})}>Remove window</button></div>)}
    <button className={action+' mt-2'} onClick={()=>editResource(i,{...r,windows:[...r.windows,{startAt:instant(today()+'T08:00'),endAt:instant(today()+'T17:00')}]})}>Add availability window</button></div>)}
  <div className="my-4 flex items-center justify-between"><h3 className="font-semibold">Procedure requirements</h3><button className={action} disabled={!settings.services.some(s=>!config.profiles.some(p=>p.serviceId===s.id))} onClick={()=>{const service=settings.services.find(s=>!config.profiles.some(p=>p.serviceId===s.id));if(service)setConfig({...config,profiles:[...config.profiles,{serviceId:service.id,qualifiedDoctorIds:[],chairIds:[],equipmentIds:[],assistantIds:[],minimumDurationMins:service.durationMins}]})}}>Add procedure</button></div>
  {config.profiles.map((p,i)=><div key={i} className="mb-3 rounded-xl border p-3"><div className="flex gap-2"><select className={field+' flex-1'} aria-label="Procedure service" value={p.serviceId} onChange={e=>{const service=settings.services.find(s=>s.id===e.target.value);if(service)editProfile(i,{...p,serviceId:service.id,minimumDurationMins:service.durationMins})}}>{settings.services.filter(s=>s.id===p.serviceId||!config.profiles.some(x=>x.serviceId===s.id)).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select><button className={action} onClick={()=>setConfig({...config,profiles:config.profiles.filter((_,j)=>i!==j)})}>Remove</button></div><div className="mt-3 grid gap-2 sm:grid-cols-2"><label className="text-sm">Minimum duration (minutes)<input type="number" min={settings.services.find(s=>s.id===p.serviceId)?.durationMins??1} max={720} value={p.minimumDurationMins} className={field+' w-full'} onChange={e=>editProfile(i,{...p,minimumDurationMins:+e.target.value})}/></label><label className="text-sm">Qualified dentists{options(settings.doctors,p.qualifiedDoctorIds,ids=>editProfile(i,{...p,qualifiedDoctorIds:ids}))}</label><label className="text-sm">Eligible chairs (one required){options(config.resources.filter(r=>r.kind==='CHAIR'),p.chairIds,ids=>editProfile(i,{...p,chairIds:ids}))}</label><label className="text-sm">Required equipment (all selected){options(config.resources.filter(r=>r.kind==='EQUIPMENT'),p.equipmentIds,ids=>editProfile(i,{...p,equipmentIds:ids}))}</label><label className="text-sm">Eligible assistants (one, if needed){options(config.resources.filter(r=>r.kind==='ASSISTANT'),p.assistantIds,ids=>editProfile(i,{...p,assistantIds:ids}))}</label></div></div>)}
  <label className="my-3 flex gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> I verified resource identities, roster windows, clinical duration, qualifications and any procedures requiring no equipment or assistant.</label><button className={primary} disabled={!confirmed||busy} onClick={()=>void save()}>Save pilot configuration</button>
  <div className="mt-5 border-t pt-4"><h3 className="font-semibold">Pilot production and chair capacity</h3><p className="text-xs text-gray-500">Based on recorded resource windows and booked allocations, not estimated clinic-wide utilization. Actual provider minutes require recorded treatment completion evidence.</p><div className="mt-2 flex flex-wrap gap-2"><input aria-label="Capacity from" type="date" className={field} value={metricFrom} onChange={e=>setMetricFrom(e.target.value)}/><input aria-label="Capacity to" type="date" className={field} value={metricTo} onChange={e=>setMetricTo(e.target.value)}/><button className={action} disabled={busy} onClick={()=>void loadCapacity()}>View metrics</button></div>
  {capacity&&<div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">{[['Configured chair hours',(capacity.configuredChairMinutes/60).toFixed(1)],['Booked chair hours',(capacity.bookedChairMinutes/60).toFixed(1)],['Unallocated chair hours',(capacity.unusedConfiguredChairMinutes/60).toFixed(1)],['Scheduled chair utilization',capacity.scheduledUtilizationPct===null?'—':capacity.scheduledUtilizationPct+'%'],['Cancelled or missed',capacity.cancelledOrMissed],['Unallocated visits (excluded)',capacity.unallocatedAppointments],['Recorded provider hours',capacity.actualProductiveMinutes===null?'—':(capacity.actualProductiveMinutes/60).toFixed(1)],['Measured visits',capacity.measuredVisits],['Approved production / measured chair hour',capacity.productionPerChairHour===null?'—':'UGX '+capacity.productionPerChairHour.toLocaleString()]].map(([label,value])=><div key={label} className="rounded-lg border p-3"><p className="text-xs text-gray-500">{label}</p><strong>{value}</strong></div>)}</div>}</div>
  </>}
 </section></div>
}
