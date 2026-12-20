import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { isSchedulingCoordinator, schedulingTaskId, SCHEDULING_TASK_TYPE } from './treatment-scheduling-task.service'
import { evaluateTreatmentPriority, applyPriorityReviews, PRIORITIES, PRIORITY_ACTIONS, PRIORITY_EVENT_TYPES, PRIORITY_REVIEW_EVENT, REVIEW_DURATION_MS, priorityFields } from '../utils/treatment-priority'

export class PriorityError extends Error { constructor(public status: number, message: string) { super(message) } }

async function readCases(tx: Prisma.TransactionClient, now: Date, planId?: string) {
  const plans = await tx.treatmentPlan.findMany({
    where: { ...(planId ? {id:planId} : {}), patient:{isActive:true}, status:{in:['Planned','In Progress','On Hold']} },
    select: { id:true,patientId:true,doctorId:true,serviceId:true,status:true,toothNumber:true,patientDecision:true,clinicalReviewRequired:true,
      createdAt:true,followUpAt:true,deferredContactAt:true,coordinatorId:true,nextAction:true,
      patient:{select:{isActive:true,firstName:true,lastName:true,patientNumber:true}},
      doctor:{select:{isActive:true,user:{select:{firstName:true,lastName:true,isActive:true,role:true}}}},
      appointments:{select:{id:true,patientId:true,status:true,startAt:true,endAt:true,staffConfirmedAt:true}},
      coordinationEvents:{where:{eventType:{in:PRIORITY_EVENT_TYPES},createdAt:{lte:now}},orderBy:[{createdAt:'asc'},{id:'asc'}],
        select:{treatmentPlanId:true,eventType:true,createdAt:true,previousValues:true,newValues:true,actorId:true,outcome:true}},
    },
  })
  const [staff, services, tasks] = await Promise.all([
    tx.user.findMany({where:{isActive:true,role:{in:['ADMIN','RECEPTIONIST']}},select:{id:true,firstName:true,lastName:true,role:true,permissions:true}}),
    tx.service.findMany({where:{id:{in:[...new Set(plans.flatMap(p=>p.serviceId?[p.serviceId]:[]))]}},select:{id:true,name:true,isActive:true}}),
    tx.task.findMany({where:{entityType:SCHEDULING_TASK_TYPE,id:{in:plans.map(p=>schedulingTaskId(p.id))}},select:{id:true,entityId:true,status:true,assignedToId:true,dueAt:true,description:true}}),
  ])
  const owners = staff.filter(isSchedulingCoordinator).map(s=>({id:s.id,name:s.firstName+' '+s.lastName}))
  const ownerMap = new Map(owners.map(s=>[s.id,s.name]))
  const eligible = new Set(ownerMap.keys())
  const serviceMap = new Map(services.map(s=>[s.id,s]))
  const taskMap = new Map(tasks.filter(t=>t.id===schedulingTaskId(t.entityId)).map(t=>[t.entityId,t]))
  const cases = plans.map(plan=>{
    const service = serviceMap.get(plan.serviceId??'')
    const task = taskMap.get(plan.id)??null
    const evaluated = evaluateTreatmentPriority(plan,{now,owners:eligible,dentistAvailable:!!plan.doctor?.isActive&&!!plan.doctor.user.isActive&&plan.doctor.user.role==='DOCTOR',serviceAvailable:!!service?.isActive,task})
    const rules = applyPriorityReviews(evaluated.rules,plan.coordinationEvents,now)
    const ownerId = task?.status==='OPEN' && evaluated.rules.some(r=>['ACCEPTED_UNBOOKED','NEXT_VISIT'].includes(r.code)) ? task.assignedToId : plan.coordinatorId
    return {id:plan.id,patientId:plan.patientId,patientName:plan.patient.firstName+' '+plan.patient.lastName,patientNumber:plan.patient.patientNumber,
      treatmentName:service?.name??'Unrecorded procedure',toothNumber:plan.toothNumber,doctorId:plan.doctorId,doctorName:plan.doctor?'Dr. '+plan.doctor.user.firstName+' '+plan.doctor.user.lastName:null,
      ownerId:ownerId&&eligible.has(ownerId)?ownerId:null,ownerName:ownerMap.get(ownerId??'')??null,
      historical:evaluated.historical,rules,decisionDays:evaluated.decisionDays}
  })
  return {cases,owners}
}

export async function getTreatmentPriority(input:{view:string; owner:string; doctor:string; search:string; page:number},now=new Date()) {
  const {cases,owners}=await readCases(prisma,now)
  const current=cases.filter(c=>!c.historical)
  const count=(codes:string[])=>current.filter(c=>c.rules.some(r=>codes.includes(r.code))).length
  const measured=current.flatMap(c=>c.decisionDays===null?[]:[c.decisionDays]).sort((a,b)=>a-b)
  const mid=Math.floor(measured.length/2)
  const median=measured.length ? Math.round((measured.length%2?measured[mid]:(measured[mid-1]+measured[mid])/2)*10)/10 : null
  // Feedback from the most recent assessment of each recommendation/evidence
  // version in the last 30 days, including cases that have since resolved.
  const feedback=await prisma.treatmentFollowUpEvent.findMany({where:{eventType:PRIORITY_REVIEW_EVENT,createdAt:{gte:new Date(+now-30*86_400_000),lte:now}},
    orderBy:[{createdAt:'asc'},{id:'asc'}],select:{treatmentPlanId:true,newValues:true}})
  const assessed=new Map<string,string>()
  for(const e of feedback){const f=priorityFields(e.newValues);if(f.action==='USEFUL'||f.action==='INCORRECT')assessed.set(JSON.stringify([e.treatmentPlanId,f.ruleCode,f.fingerprint]),f.action)}
  const selected=cases.filter(c=>input.view==='historical'?c.historical:!c.historical)
    .filter(c=>!input.owner||(input.owner==='unassigned'?!c.ownerId:c.ownerId===input.owner))
    .filter(c=>!input.doctor||c.doctorId===input.doctor)
    .filter(c=>!input.search||[c.patientName,c.treatmentName,String(c.patientNumber??'')].some(s=>s.toLowerCase().includes(input.search.toLowerCase())))
    .map(c=>({...c,rules:c.rules.filter(r=>input.view==='dismissed'?r.dismissed:!r.dismissed).sort((a,b)=>PRIORITIES.indexOf(a.priority)-PRIORITIES.indexOf(b.priority)||+(a.anchorAt??now)-+(b.anchorAt??now))}))
    .filter(c=>c.rules.length)
    .sort((a,b)=>PRIORITIES.indexOf(a.rules[0].priority)-PRIORITIES.indexOf(b.rules[0].priority)||+(a.rules[0].anchorAt??now)-+(b.rules[0].anchorAt??now)||a.id.localeCompare(b.id))
  const doctors=Array.from(new Map(cases.filter(c=>c.doctorId&&c.doctorName).map(c=>[c.doctorId!,c.doctorName!])).entries()).map(([id,name])=>({id,name}))
  const page=Math.min(input.page,Math.max(1,Math.ceil(selected.length/50)))
  return {rows:selected.slice((page-1)*50,page*50).map(({decisionDays,...c})=>c),total:selected.length,page,pageSize:50,owners,doctors,
    counts:{current:current.filter(c=>c.rules.some(r=>!r.dismissed)).length,historical:cases.filter(c=>c.historical&&c.rules.length).length,
      dismissed:current.filter(c=>c.rules.some(r=>r.dismissed)).length,overdueFollowups:count(['OVERDUE_FOLLOWUP']),acceptedUnscheduled:count(['ACCEPTED_UNBOOKED','NEXT_VISIT']),
      timeSensitive:current.filter(c=>c.rules.some(r=>!r.dismissed&&r.priority==='Time sensitive')).length,reviewRequired:current.filter(c=>c.rules.some(r=>!r.dismissed&&r.priority==='Review required')).length,
      measuredDecisionCases:measured.length,medianDecisionDays:median,useful:[...assessed.values()].filter(v=>v==='USEFUL').length,incorrect:[...assessed.values()].filter(v=>v==='INCORRECT').length},
    asOf:now.toISOString()}
}

export async function reviewTreatmentPriority(planId:string,actorId:string,body:unknown,now=new Date()){
  const b=priorityFields(body)
  const action=PRIORITY_ACTIONS.find(a=>a===b.action)
  const priority=PRIORITIES.find(p=>p===b.priority)
  const reason=typeof b.reason==='string'?b.reason.trim():''
  if(!action||typeof b.ruleCode!=='string'||typeof b.fingerprint!=='string'||!/^[a-f0-9]{64}$/.test(b.fingerprint)||!reason||reason.length>500||(action==='OVERRIDE'&&!priority))throw new PriorityError(400,'Select a review action and provide a reason (1–500 characters).')
  return prisma.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${planId} FOR UPDATE`
    const actor=await tx.user.findUnique({where:{id:actorId},select:{role:true,isActive:true,permissions:true}})
    if(!actor?.isActive||!isSchedulingCoordinator(actor))throw new PriorityError(403,'Coordinator access required')
    const {cases}=await readCases(tx,now,planId)
    const rule=cases[0]?.rules.find(r=>r.code===b.ruleCode&&r.fingerprint===b.fingerprint)
    if(!rule)throw new PriorityError(409,'This recommendation has changed. Refresh the worklist before reviewing.')
    if(rule.protected&&(action==='DISMISS'||(action==='OVERRIDE'&&PRIORITIES.indexOf(priority!)>PRIORITIES.indexOf(rule.defaultPriority))))throw new PriorityError(409,'Protected reviews cannot be dismissed or lowered. Resolve the underlying record instead.')
    await tx.treatmentFollowUpEvent.create({data:{treatmentPlanId:planId,actorId,eventType:PRIORITY_REVIEW_EVENT,outcome:reason,
      newValues:{ruleCode:rule.code,fingerprint:rule.fingerprint,action,priority:action==='OVERRIDE'?priority!:null,
        expiresAt:action==='OVERRIDE'||action==='DISMISS'?new Date(+now+REVIEW_DURATION_MS).toISOString():null}}})
    return {ok:true}
  },{isolationLevel:'Serializable'})
}
