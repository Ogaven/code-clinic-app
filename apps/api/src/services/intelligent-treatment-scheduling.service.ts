import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import type { AuthUser } from '../middleware/auth'
import { prisma } from '../lib/prisma'
import { recordedTreatmentDecisions } from './treatment-conversion.service'
import { requiresHistoricalTreatmentReview } from '../utils/treatment-followup'
import { treatmentSchedulingState, treatmentVisitSummary, NOT_LIVE_APPOINTMENT_STATUSES } from '../utils/treatment-booking'
import { PILOT_KEY,PILOT_LOCK,pilotConfigSchema,emptyPilotConfig,readinessSchema,preferenceSchema,findTreatmentSlots, summarizeChairCapacity,kampalaToday, type PilotConfig,type Preference,type Confirmation } from '../utils/intelligent-treatment-scheduling'

export class IntelligentSchedulingError extends Error { constructor(public status:number,message:string){super(message)} }
const fail=(message:string,status=409):never=>{throw new IntelligentSchedulingError(status,message)}
const EVENT='TREATMENT_SCHEDULING_READINESS'
const notLive=[...NOT_LIVE_APPOINTMENT_STATUSES]
export async function lockIntelligentSchedule(tx:Prisma.TransactionClient){await tx.$queryRaw`SELECT 1 AS locked FROM (SELECT pg_advisory_xact_lock(${PILOT_LOCK}::bigint)) q`}
export function isStage6GuardError(e:unknown){return /STAGE6_(RESERVATION|RESOURCE)/.test(String((e as Error)?.message??e))}
export async function currentPilotActor(tx:Prisma.TransactionClient,user:AuthUser){
 const u=await tx.user.findUnique({where:{id:user.id},select:{id:true,role:true,isActive:true,permissions:true}})
 if(!u?.isActive||u.role!==user.role||!['ADMIN','RECEPTIONIST','DOCTOR'].includes(u.role))return null
 if(u.role==='RECEPTIONIST'){
  try{if(JSON.parse(user.permissions||'{}')?.treatmentPipeline===false||JSON.parse(u.permissions||'{}')?.treatmentPipeline===false)return null}catch{return null}
 }
 return u
}
export async function readPilotConfig(tx:Prisma.TransactionClient){
 const row=await tx.appSetting.findUnique({where:{key:PILOT_KEY}})
 if(!row)return {config:emptyPilotConfig,version:null}
 let value:unknown
 try{value=JSON.parse(row.value)}catch{return fail('Pilot configuration is invalid. Ask the administrator to review it.')}
 const parsed=pilotConfigSchema.safeParse(value)
 if(!parsed.success)return fail('Pilot configuration is invalid. Ask the administrator to review it.')
 return {config:parsed.data,version:row.updatedAt.toISOString()}
}
export async function getPilotSettings(user:AuthUser){
 if((await currentPilotActor(prisma,user))?.role!=='ADMIN')return fail('Administrator access required',403)
 const current=await readPilotConfig(prisma)
 const [services,doctors]=await Promise.all([
  prisma.service.findMany({where:{isActive:true},select:{id:true,name:true,durationMins:true},orderBy:{name:'asc'}}),
  prisma.doctor.findMany({where:{isActive:true,user:{isActive:true,role:'DOCTOR'}},select:{id:true,user:{select:{firstName:true,lastName:true}}}})
 ])
 return {...current,services,doctors:doctors.map(d=>({id:d.id,name:'Dr. '+d.user.firstName+' '+d.user.lastName}))}
}
export async function savePilotSettings(user:AuthUser,body:unknown){
 const b=body as {config?:unknown;expectedVersion?:string|null}
 const parsed=pilotConfigSchema.safeParse(b?.config)
 if(!parsed.success)return fail('Complete all resource and procedure requirements before saving.',400)
 return prisma.$transaction(async tx=>{
  await lockIntelligentSchedule(tx)
  if((await currentPilotActor(tx,user))?.role!=='ADMIN')return fail('Administrator access required',403)
  const old=await readPilotConfig(tx)
  if(b.expectedVersion!==old.version)return fail('Configuration changed. Reload before saving.')
  const config=parsed.data
  const [services,doctors]=await Promise.all([
   tx.service.findMany({where:{isActive:true},select:{id:true,durationMins:true}}),
   tx.doctor.findMany({where:{isActive:true,user:{isActive:true,role:'DOCTOR'}},select:{id:true}})
  ])
  for(const p of config.profiles){
   const service=services.find(s=>s.id===p.serviceId)
   if(!service||p.minimumDurationMins<service.durationMins||p.qualifiedDoctorIds.some(id=>!doctors.some(d=>d.id===id)))return fail('Each profile needs a current service, qualified active dentists and at least its recorded duration.',400)
  }
  const future=await tx.appointment.findMany({where:{endAt:{gt:new Date()},status:{notIn:notLive},NOT:{schedulingResourceIds:{isEmpty:true}}},select:{startAt:true,endAt:true,schedulingResourceIds:true}})
  for(const a of future)for(const id of a.schedulingResourceIds){
   const resource=config.resources.find(r=>r.id===id),prior=old.config.resources.find(r=>r.id===id)
   if(!resource||resource.kind!==prior?.kind||!resource.windows.some(w=>Date.parse(w.startAt)<=+a.startAt&&Date.parse(w.endAt)>=+a.endAt))return fail('A future verified booking uses a resource or window you are removing. Resolve that appointment first.')
  }
  const saved=await tx.appSetting.upsert({where:{key:PILOT_KEY},create:{key:PILOT_KEY,value:JSON.stringify(config)},update:{value:JSON.stringify(config)}})
  return {version:saved.updatedAt.toISOString(),config}
 })
}

async function context(tx:Prisma.TransactionClient,user:AuthUser,planId:string){
 const actor=await currentPilotActor(tx,user)
 if(!actor)return fail('Treatment scheduling access required',403)
 const doctorScope=actor.role==='DOCTOR'?(await tx.doctor.findUnique({where:{userId:actor.id},select:{id:true}}))?.id??null:null
 if(actor.role==='DOCTOR'&&!doctorScope)return fail('Dentist record not found',404)
 const plan=await tx.treatmentPlan.findFirst({where:{id:planId,...(doctorScope?{doctorId:doctorScope}:{})},select:{
  id:true,patientId:true,doctorId:true,serviceId:true,status:true,patientDecision:true,clinicalReviewRequired:true,createdAt:true,followUpAt:true,updatedAt:true,
  patient:{select:{isActive:true}},doctor:{select:{isActive:true,user:{select:{isActive:true,role:true}}}},
  appointments:{select:{id:true,patientId:true,status:true,startAt:true,endAt:true},orderBy:{id:'asc'}},
  coordinationEvents:{where:{eventType:{in:['COORDINATION_UPDATED','CLINICAL_REVIEW_CLEARED',EVENT]}},orderBy:[{createdAt:'asc'},{id:'asc'}],select:{id:true,treatmentPlanId:true,eventType:true,createdAt:true,previousValues:true,newValues:true}}
 }})
 if(!plan)return fail('Procedure not found',404)
 const {config,version}=await readPilotConfig(tx)
 const profile=config.profiles.find(p=>p.serviceId===plan.serviceId)
 const service=plan.serviceId?await tx.service.findUnique({where:{id:plan.serviceId},select:{isActive:true,durationMins:true}}):null
 const canRecordReadiness=actor.role==='DOCTOR'&&doctorScope===plan.doctorId
 const visits= treatmentVisitSummary(plan.appointments)
 const visitEvidence=createHash('sha256').update(JSON.stringify(plan.appointments)).digest('hex')
 const decisionHistory=recordedTreatmentDecisions(plan.coordinationEvents)
 const decision=decisionHistory[decisionHistory.length-1]?.decision
 const state=treatmentSchedulingState(plan,await requiresHistoricalTreatmentReview(tx,plan),plan.appointments)
 const minimumDuration=Math.max(profile?.minimumDurationMins??0,service?.durationMins??0)
 let blocker:string|null=null
 if(!profile)blocker='This procedure has not been configured for the scheduling pilot.'
 else if(!plan.patient.isActive||plan.appointments.some(a=>a.patientId!==plan.patientId))blocker='Patient identity or linked visits require staff review.'
 else if(!['ready-to-book','next-visit'].includes(state)||decision!=='Accepted')blocker='A recorded acceptance and a clinically cleared, unresolved procedure without an outstanding visit are required.'
 else if(!plan.doctorId||!plan.doctor?.isActive||!plan.doctor.user.isActive||plan.doctor.user.role!=='DOCTOR'||!profile.qualifiedDoctorIds.includes(plan.doctorId)||!service?.isActive||!minimumDuration)blocker='The assigned dentist or service is not verified for this procedure.'
 const latest=[...plan.coordinationEvents].reverse().find(e=>e.eventType===EVENT)
 const value=latest?.newValues as Record<string,unknown>|null|undefined
 const parsed=readinessSchema.safeParse(value?.readiness)
 const readiness=parsed.success&&value?.doctorId===plan.doctorId&&value?.serviceId===plan.serviceId&&parsed.data.expectedPlanVersion===plan.updatedAt.toISOString()&&parsed.data.visitEvidence===visitEvidence&&parsed.data.durationMins>=minimumDuration?parsed.data:null
 const ready=!!readiness&&readiness.labStatus!=='PENDING'&&readiness.sequenceStatus==='CLEARED'
 return {plan,config,version,profile,blocker,readiness,readinessId:readiness?latest!.id:null,canRecordReadiness,visitEvidence,minimumDuration,visitNumber:visits.attendedCount+1,ready}
}
export async function getIntelligentReadiness(user:AuthUser,planId:string){
 const c=await context(prisma,user,planId)
 return {enabled:!!c.profile,blocker:c.blocker,canRecordReadiness:c.canRecordReadiness,planVersion:c.plan.updatedAt.toISOString(),visitEvidence:c.visitEvidence,minimumDuration:c.minimumDuration,visitNumber:c.visitNumber,readiness:c.readiness,ready:c.ready}
}
export async function recordIntelligentReadiness(user:AuthUser,planId:string,body:unknown){
 const parsed=readinessSchema.safeParse(body)
 if(!parsed.success)return fail('Specify the clinical duration, lab readiness, sequence and earliest date.',400)
 return prisma.$transaction(async tx=>{
  await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${planId} FOR UPDATE`
  await lockIntelligentSchedule(tx)
  const c=await context(tx,user,planId)
  if(!c.canRecordReadiness)return fail('Only the assigned dentist can record clinical readiness.',403)
  if(c.blocker)return fail(c.blocker)
  const r=parsed.data
  if(r.expectedPlanVersion!==c.plan.updatedAt.toISOString()||r.visitEvidence!==c.visitEvidence)return fail('The procedure or its visits changed. Refresh before reviewing.')
  if(r.durationMins<c.minimumDuration)return fail('Do not shorten the required procedure duration.',400)
  await tx.treatmentFollowUpEvent.create({data:{treatmentPlanId:planId,actorId:user.id,eventType:EVENT,newValues:{doctorId:c.plan.doctorId,serviceId:c.plan.serviceId,readiness:r},outcome:r.reason}})
  return {ok:true}
 })
}
async function compute(tx:Prisma.TransactionClient,c:Awaited<ReturnType<typeof context>>,pref:Preference,limit=12){
 if(c.blocker)return fail(c.blocker)
 if(!c.ready||!c.readiness||!c.profile||!c.plan.doctorId||!c.version||!c.readinessId)return fail('Assigned dentist must record current duration, lab and sequence readiness.')
 const now=Date.now()
 if(pref.startDate<kampalaToday(now)||Date.parse(pref.endDate)>Date.parse(kampalaToday(now))+90*86400000)return fail('Search future dates within the next 90 days.',400)
 const from=new Date(pref.startDate+'T00:00:00+03:00'),to=new Date(+new Date(pref.endDate+'T00:00:00+03:00')+86400000)
 const [clinic,doctor,special,blocked,appointments]=await Promise.all([
  tx.workingHours.findMany(),tx.doctorSchedule.findMany({where:{doctorId:c.plan.doctorId}}),
  tx.specialDay.findMany({where:{date:{gte:new Date(pref.startDate+'T00:00:00Z'),lte:new Date(pref.endDate+'T00:00:00Z')}}}),
  tx.blockedTime.findMany({where:{doctorId:c.plan.doctorId,startAt:{lt:to},endAt:{gt:from}},select:{startAt:true,endAt:true}}),
  tx.appointment.findMany({where:{startAt:{lt:to},endAt:{gt:from},status:{notIn:notLive}},select:{doctorId:true,patientId:true,startAt:true,endAt:true,schedulingResourceIds:true}})
 ])
 const result=findTreatmentSlots({doctorId:c.plan.doctorId,patientId:c.plan.patientId,durationMins:c.readiness.durationMins,readyFrom:c.readiness.earliestDate,preference:pref,now,profile:c.profile,resources:c.config.resources,
 clinic,doctor,special,blocks:blocked.map(b=>({start:+b.startAt,end:+b.endAt})),occupancy:appointments.map(a=>({doctorId:a.doctorId,patientId:a.patientId,start:+a.startAt,end:+a.endAt,resourceIds:a.schedulingResourceIds}))},limit)
 return {...result,planVersion:c.plan.updatedAt.toISOString(),configVersion:c.version,readinessId:c.readinessId,durationMins:c.readiness.durationMins,visitNumber:c.visitNumber}
}
export async function recommendIntelligentSlots(user:AuthUser,planId:string,query:unknown){
 const pref=preferenceSchema.safeParse(query)
 if(!pref.success)return fail('Enter a valid patient preference window (up to 14 days).',400)
 const c=await context(prisma,user,planId)
 const result=await compute(prisma,c,pref.data)
 return {...result,slots:result.slots.map(s=>({startAt:new Date(s.start).toISOString(),endAt:new Date(s.end).toISOString(),resourceIds:s.resourceIds,resources:s.resourceIds.map(id=>c.config.resources.find(r=>r.id===id)!.name)}))}
}
// Called inside the existing appointment transaction, after locking the plan.
// The same advisory lock is used by the SQL trigger and configuration writes.
export async function validateIntelligentBooking(tx:Prisma.TransactionClient,user:AuthUser,input:{planId:string;patientId:string;doctorId:string;serviceId:string;start:Date;end:Date;confirmation?:Confirmation;allowOverlap?:boolean;additionalVisit?:boolean}){
 const {config}=await readPilotConfig(tx)
 const profile=config.profiles.find(p=>p.serviceId===input.serviceId)
 if(!profile&&!input.confirmation)return null
 if(!profile||!input.confirmation||input.allowOverlap||input.additionalVisit)return fail('Use a verified intelligent scheduling recommendation for this pilot procedure.')
 const b=input.confirmation
 const c=await context(tx,user,input.planId)
 if(c.plan.patientId!==input.patientId||c.plan.doctorId!==input.doctorId||c.plan.serviceId!==input.serviceId||c.plan.updatedAt.toISOString()!==b.planVersion||c.version!==b.configVersion||c.readinessId!==b.readinessId)return fail('The recommendation is stale or belongs to another procedure. Search again.')
 // Re-run the original preference window without a display limit; require
 // the exact duration, provider, slot and resource allocation to match.
 const result=await compute(tx,c,b.preference,14*96)
 const match=result.slots.find(s=>s.start===+input.start&&s.end===+input.end&&JSON.stringify(s.resourceIds)===JSON.stringify(b.resourceIds))
 if(!match)return fail('The time, duration or resource availability changed. Search again.')
 return {schedulingResourceIds:match.resourceIds,schedulingEvidence:{readinessId:b.readinessId,configVersion:b.configVersion,planVersion:b.planVersion,preference:b.preference,confirmedBy:user.id,confirmedAt:new Date().toISOString(),reason:b.reason??null,visitNumber:c.visitNumber}}
}
export async function pilotCapacity(user:AuthUser,query:unknown){
 if((await currentPilotActor(prisma,user))?.role!=='ADMIN')return fail('Administrator access required',403)
 const parsed=preferenceSchema.safeParse(query)
 if(!parsed.success)return fail('Choose up to 14 calendar days.',400)
 const {config}=await readPilotConfig(prisma)
 const from=new Date(parsed.data.startDate+'T00:00:00+03:00'),to=new Date(+new Date(parsed.data.endDate+'T00:00:00+03:00')+86400000)
 const appointments=await prisma.appointment.findMany({where:{startAt:{lt:to},endAt:{gt:from}},select:{id:true,status:true,startAt:true,endAt:true,withProviderAt:true,schedulingResourceIds:true}})
 const verified=appointments.filter(a=>a.schedulingResourceIds.length)
 const live=verified.filter(a=>!notLive.includes(a.status as typeof notLive[number]))
 const attended=live.filter(a=>['SESSION_COMPLETE','CHECKOUT','READY_CHECKOUT','DEPARTED','COMPLETED'].includes(a.status)&&a.withProviderAt&&a.withProviderAt>=from&&a.withProviderAt<to)
 const events=await prisma.auditLog.findMany({where:{resource:'APPOINTMENT_STATUS',resourceId:{in:attended.map(a=>a.id)},createdAt:{gte:from,lt:to}},select:{resourceId:true,createdAt:true,fieldChanges:true},orderBy:{createdAt:'asc'}})
 const measured=attended.flatMap(a=>{
  const finish=events.find(e=>{if(e.resourceId!==a.id||e.createdAt<=a.withProviderAt!)return false;try{return ['SESSION_COMPLETE','READY_CHECKOUT'].includes(JSON.parse(e.fieldChanges??'{}')?.after?.status)}catch{return false}})
  return finish?[{id:a.id,minutes:(+finish.createdAt-+a.withProviderAt!)/60000}]:[]
 })
 const totalMinutes=measured.reduce((sum,a)=>sum+a.minutes,0)
 const delivered=await prisma.clinicalProductionEntry.aggregate({where:{appointmentId:{in:measured.map(a=>a.id)},approvalStatus:'APPROVED',deliveredAt:{gte:from,lt:to}},_sum:{amountUGX:true},_count:{id:true}})
 return {...summarizeChairCapacity(config,live,{start:+from,end:+to}),verifiedAppointments:verified.length,unallocatedAppointments:appointments.filter(a=>!a.schedulingResourceIds.length&&!notLive.includes(a.status as typeof notLive[number])).length,cancelledOrMissed:verified.filter(a=>['CANCELLED','CANCELLED_RESCHEDULED','NO_SHOW','RESCHEDULED'].includes(a.status)).length,measuredVisits:measured.length,actualProductiveMinutes:measured.length?Math.round(totalMinutes):null,productionPerChairHour:totalMinutes>0&&delivered._count.id?Math.round((delivered._sum.amountUGX??0)*60/totalMinutes):null}
}
