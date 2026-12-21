import { z } from 'zod'
import { configuredShift, mergeIntervals, availableMinutes, type TimeInterval } from './practice-capacity-metrics'
import { isValidKampalaCalendarDate } from './practice-kampala-date'
export const PILOT_KEY='treatment_intelligent_scheduling_v1'
export const PILOT_LOCK=74206121
export const MINUTE=60_000
const clock=z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)
const day=z.string().refine(isValidKampalaCalendarDate)
const id=z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/)
const windowSchema=z.object({startAt:z.string().datetime(),endAt:z.string().datetime()}).strict().refine(v=>Date.parse(v.endAt)>Date.parse(v.startAt))
export const pilotConfigSchema=z.object({
 resources:z.array(z.object({id,name:z.string().trim().min(1).max(120),kind:z.enum(['CHAIR','EQUIPMENT','ASSISTANT']),windows:z.array(windowSchema).max(1000)}).strict()).max(100),
 profiles:z.array(z.object({serviceId:z.string().uuid(),qualifiedDoctorIds:z.array(z.string().uuid()).min(1).max(100),chairIds:z.array(id).min(1).max(100),equipmentIds:z.array(id).max(100),assistantIds:z.array(id).max(100),minimumDurationMins:z.number().int().min(1).max(720)}).strict()).max(100)
}).strict().superRefine((v,ctx)=>{
 const map=new Map(v.resources.map(r=>[r.id,r.kind]))
 if(map.size!==v.resources.length||new Set(v.profiles.map(p=>p.serviceId)).size!==v.profiles.length)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Duplicate resource or service identity'})
 for(const p of v.profiles)for(const [kind,ids] of [['CHAIR',p.chairIds],['EQUIPMENT',p.equipmentIds],['ASSISTANT',p.assistantIds]] as const)if(new Set(ids).size!==ids.length||ids.some(i=>map.get(i)!==kind))ctx.addIssue({code:z.ZodIssueCode.custom,message:'Invalid resource requirement'})
})
export type PilotConfig=z.infer<typeof pilotConfigSchema>
export const emptyPilotConfig:PilotConfig={resources:[],profiles:[]}
export const readinessSchema=z.object({expectedPlanVersion:z.string().datetime(),visitEvidence:z.string().regex(/^[a-f0-9]{64}$/),durationMins:z.number().int().min(1).max(720),labStatus:z.enum(['NOT_REQUIRED','READY','PENDING']),sequenceStatus:z.enum(['CLEARED','WAITING']),earliestDate:day,reason:z.string().trim().min(1).max(500)}).strict()
export const preferenceSchema=z.object({startDate:day,endDate:day,earliestTime:clock,latestTime:clock}).strict().superRefine((v,ctx)=>{
 if(v.startDate>v.endDate||Date.parse(v.endDate)-Date.parse(v.startDate)>13*86400000||v.earliestTime>=v.latestTime)ctx.addIssue({code:z.ZodIssueCode.custom,message:'Choose a valid time window within 14 days'})
})
export type Preference=z.infer<typeof preferenceSchema>
export const confirmationSchema=z.object({resourceIds:z.array(id).min(1).max(100),planVersion:z.string().datetime(),readinessId:z.string(),configVersion:z.string().datetime(),preference:preferenceSchema,confirmed:z.literal(true),reason:z.string().trim().max(500).optional()}).strict()
export type Confirmation=z.infer<typeof confirmationSchema>
type Shift={dayOfWeek:number;isOpen:boolean;openTime:string|null;closeTime:string|null;breaks:unknown;slots?:unknown}
type Special={date:Date;type:string;openTime:string|null;closeTime:string|null}
export type Slot=TimeInterval&{resourceIds:string[]}
type Occupancy=TimeInterval&{doctorId:string;patientId:string;resourceIds:string[]}
export type SlotInputs={doctorId:string;patientId:string;durationMins:number;readyFrom:string;preference:Preference;now:number;profile:PilotConfig['profiles'][number];resources:PilotConfig['resources'];clinic:Shift[];doctor:Shift[];special:Special[];blocks:TimeInterval[];occupancy:Occupancy[]}
const dayLabel=(n:number)=>new Date(n).toISOString().slice(0,10)
export const kampalaToday=(now=Date.now())=>dayLabel(now+3*3600000)
const intersect=(a:TimeInterval,b:TimeInterval):TimeInterval=>({start:Math.max(a.start,b.start),end:Math.min(a.end,b.end)})
const overlaps=(a:TimeInterval,b:TimeInterval)=>a.start<b.end&&a.end>b.start
const contains=(a:TimeInterval,b:TimeInterval)=>a.start<=b.start&&a.end>=b.end
function breaksOn(day:string,breaks:unknown):TimeInterval[]|null{
 if(!Array.isArray(breaks))return null
 const out:TimeInterval[]=[]
 for(const item of breaks){if(!item||typeof item!=='object'||Array.isArray(item))return null
 const b=item as {start?:unknown;end?:unknown}
 if(typeof b.start!=='string'||typeof b.end!=='string')return null
 const i=configuredShift(day,b.start,b.end);if(!i)return null;out.push(i)}
 return out
}
export function findTreatmentSlots(input:SlotInputs,limit=12):{slots:Slot[];excludedDays:number}{
 const {preference:p,profile,resources,occupancy,blocks}=input
 const slots:Slot[]=[]
 let excludedDays=0
 const resourceMap=new Map(resources.map(r=>[r.id,mergeIntervals(r.windows.map(w=>({start:Date.parse(w.startAt),end:Date.parse(w.endAt)})))]))
 for(let dayMs=Date.parse(p.startDate);dayMs<=Date.parse(p.endDate);dayMs+=86400000){
  const day=dayLabel(dayMs);if(day<input.readyFrom||day<kampalaToday(input.now))continue
  const dow=new Date(dayMs).getUTCDay(),clinic=input.clinic.find(s=>s.dayOfWeek===dow),doctor=input.doctor.find(s=>s.dayOfWeek===dow),special=input.special.find(s=>dayLabel(+s.date)===day)
  if(special?.type==='DAY_OFF'||doctor?.isOpen===false||(!special&&clinic?.isOpen===false))continue
  if(!clinic||!doctor||(special&&special.type!=='SPECIAL_WORKING')||(doctor.slots!==null&&doctor.slots!==undefined&&(!Array.isArray(doctor.slots)||doctor.slots.length>0))){excludedDays++;continue}
  const c=configuredShift(day,special?special.openTime:clinic.openTime,special?special.closeTime:clinic.closeTime),d=configuredShift(day,doctor.openTime,doctor.closeTime),pref=configuredShift(day,p.earliestTime,p.latestTime),cb=breaksOn(day,clinic.breaks),db=breaksOn(day,doctor.breaks)
  if(!c||!d||!pref||!cb||!db){excludedDays++;continue}
  const range=intersect(intersect(c,d),pref),duration=input.durationMins*MINUTE
  for(let start=Math.ceil(Math.max(range.start,input.now+1)/(15*MINUTE))*15*MINUTE;start+duration<=range.end;start+=15*MINUTE){
   const candidate={start,end:start+duration}
   if([...cb,...db,...blocks].some(b=>overlaps(b,candidate)))continue
   const busy=occupancy.filter(a=>overlaps(a,candidate))
   // Unallocated existing appointments have unknown resource demand: fail closed.
   if(busy.some(a=>a.doctorId===input.doctorId||a.patientId===input.patientId||!a.resourceIds.length))continue
   const occupied=new Set(busy.flatMap(a=>a.resourceIds))
   const free=(id:string)=>!occupied.has(id)&&(resourceMap.get(id)??[]).some(w=>contains(w,candidate))
   const chair=profile.chairIds.find(free),assistant=profile.assistantIds.find(free)
   if(!chair||profile.equipmentIds.some(i=>!free(i))||(profile.assistantIds.length&&!assistant))continue
   slots.push({...candidate,resourceIds:[chair,...profile.equipmentIds,...(assistant?[assistant]:[])]})
   if(slots.length>=limit)return {slots,excludedDays}
  }
 }
 return {slots,excludedDays}
}
export function summarizeChairCapacity(config:PilotConfig,appointments:{startAt:Date;endAt:Date;schedulingResourceIds:string[]}[],range:TimeInterval){
 const chairs=config.resources.filter(r=>r.kind==='CHAIR')
 let available=0,booked=0,unused=0
 for(const chair of chairs){
  const work=mergeIntervals(chair.windows.map(w=>intersect({start:Date.parse(w.startAt),end:Date.parse(w.endAt)},range)))
  const occupied=appointments.filter(a=>a.schedulingResourceIds.includes(chair.id)).map(a=>({start:+a.startAt,end:+a.endAt}))
  const mins=availableMinutes(work,[]),free=availableMinutes(work,occupied)
  available+=mins;unused+=free;booked+=mins-free
 }
 return {configuredChairCount:chairs.length,configuredChairMinutes:available,bookedChairMinutes:booked,unusedConfiguredChairMinutes:unused,scheduledUtilizationPct:available?Math.round(booked*1000/available)/10:null}
}
