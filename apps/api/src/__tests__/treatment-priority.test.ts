import { describe, expect, it } from 'vitest'
import { applyPriorityReviews, evaluateTreatmentPriority, PRIORITY_REVIEW_EVENT, type PriorityPlan, type PriorityEvent } from '../utils/treatment-priority'
const day=86_400_000
const now=new Date('2026-12-21T08:00:00Z')
const ago=(days:number)=>new Date(+now-days*day)
const event=(decision:string|null, previous:string|null=null, at=ago(2)):PriorityEvent=>({treatmentPlanId:'tp',eventType:'COORDINATION_UPDATED',createdAt:at,previousValues:{patientDecision:previous},newValues:{patientDecision:decision}})
function plan(p:Partial<PriorityPlan>={}):PriorityPlan{return {id:'tp',patientId:'patient',doctorId:'doctor',serviceId:'service',status:'Planned',patientDecision:'Accepted',clinicalReviewRequired:false,createdAt:ago(5),followUpAt:ago(1),deferredContactAt:null,coordinatorId:'owner',nextAction:'Review work',patient:{isActive:true},appointments:[],coordinationEvents:[event('Accepted')],...p}}
const options={now,owners:new Set(['owner']),dentistAvailable:true,serviceAvailable:true,task:null}
function evaluate(p:Partial<PriorityPlan>={},o:Partial<typeof options>={}){return evaluateTreatmentPriority(plan(p),{...options,...o})}
const codes=(p:Partial<PriorityPlan>={})=>evaluate(p).rules.map(r=>r.code)
describe('explainable treatment priorities',()=>{
  it('uses verified acceptance and deadline, not stage or price',()=>{
    expect(codes()).toEqual(['ACCEPTED_UNBOOKED','SCHEDULING_OWNER','OVERDUE_FOLLOWUP'])
    const a=evaluateTreatmentPriority({...plan(),costPerUnit:0} as PriorityPlan,options)
    const b=evaluateTreatmentPriority({...plan(),costPerUnit:9999999} as PriorityPlan,options)
    expect(a).toEqual(b)
    expect(codes({coordinationEvents:[]})).toEqual(['DECISION_MISMATCH'])
    expect(codes({coordinationEvents:[event('Accepted'),event(null,'Accepted',ago(1))]})).toEqual(['DECISION_MISMATCH'])
  })
  it('blocks outreach for clinical and identity review, holds, older and inactive cases',()=>{
    expect(codes({clinicalReviewRequired:true})).toEqual(['CLINICAL_REVIEW'])
    expect(evaluate({clinicalReviewRequired:true}).rules[0].protected).toBe(true)
    expect(codes({status:'On Hold'})).toEqual(['ON_HOLD'])
    expect(codes({patient:{isActive:false}})).toEqual([])
    expect(codes({status:'Completed'})).toEqual([])
    expect(codes({createdAt:ago(60),followUpAt:null})).toEqual(['HISTORICAL_REVIEW'])
    expect(codes({appointments:[{id:'appt',patientId:'other',status:'PENDING',startAt:ago(-1),endAt:ago(-1.1),staffConfirmedAt:null}]})).toEqual(['LINK_MISMATCH'])
  })
  it('does not recommend booking partial, deferred or invalid records',()=>{
    expect(codes({patientDecision:'Partially Accepted',coordinationEvents:[event('Partially Accepted')]})).toContain('PARTIAL_SCOPE')
    expect(codes({patientDecision:'Deferred',coordinationEvents:[event('Deferred')]})).toEqual(['DEFERRED_REVIEW'])
    const deferred=event('Deferred');deferred.newValues={patientDecision:'Deferred',deferredContactAt:ago(-2).toISOString(),patientAgreedDeferredContact:true}
    expect(codes({patientDecision:'Deferred',deferredContactAt:ago(-2),coordinationEvents:[deferred]})).toEqual([])
    const due=event('Deferred');due.newValues={patientDecision:'Deferred',deferredContactAt:ago(1).toISOString(),patientAgreedDeferredContact:true}
    expect(codes({patientDecision:'Deferred',deferredContactAt:ago(1),coordinationEvents:[due]})).toEqual(['DEFERRED_DUE'])
    expect(evaluate({}, {dentistAvailable:false}).rules.map(r=>r.code)).toEqual(['INCOMPLETE_RECORD'])
  })
  it('finds upcoming unconfirmed, past unresolved and attended next visits using only explicit links',()=>{
    const visit={id:'appt',patientId:'patient',status:'PENDING',startAt:ago(-1),endAt:ago(-1.1),staffConfirmedAt:null}
    const upcoming=evaluate({appointments:[visit]})
    expect(upcoming.rules.find(r=>r.code==='UNCONFIRMED_VISIT')?.priority).toBe('Time sensitive')
    expect(codes({appointments:[{...visit,staffConfirmedAt:now}]})).not.toContain('UNCONFIRMED_VISIT')
    expect(codes({appointments:[{...visit,startAt:ago(2),endAt:ago(1)}]})).toContain('VISIT_OUTCOME')
    expect(codes({appointments:[{...visit,status:'COMPLETED',startAt:ago(2),endAt:ago(1)}]})).toContain('NEXT_VISIT')
  })
  it('uses explicit dates for pending decisions rather than creation dates',()=>{
    expect(codes({patientDecision:null,coordinationEvents:[]})).toContain('MISSING_PRESENTATION')
    expect(codes({patientDecision:'Undecided',coordinationEvents:[event('Undecided',null,ago(15))]})).toContain('PENDING_DECISION')
    expect(codes({patientDecision:'Undecided',coordinationEvents:[event('Undecided',null,ago(1))]})).not.toContain('PENDING_DECISION')
  })
  it('invalidates review when evidence changes, expires it and never dismisses a protected hold',()=>{
    const rule=evaluate().rules[0]
    const review:PriorityEvent={treatmentPlanId:'tp',eventType:PRIORITY_REVIEW_EVENT,createdAt:now,previousValues:null,newValues:{ruleCode:rule.code,fingerprint:rule.fingerprint,action:'DISMISS',expiresAt:ago(-7).toISOString()},outcome:'Staff reviewing'}
    expect(applyPriorityReviews([rule],[review],now)[0].dismissed).toBe(true)
    expect(applyPriorityReviews([rule],[review],ago(-8))[0].dismissed).toBe(false)
    expect(applyPriorityReviews(evaluate({followUpAt:ago(2)}).rules,[review],now).every(r=>!r.dismissed)).toBe(true)
    const held=evaluate({clinicalReviewRequired:true}).rules[0]
    expect(applyPriorityReviews([held],[{...review,newValues:{...(review.newValues as object),ruleCode:held.code,fingerprint:held.fingerprint}}],now)[0].dismissed).toBe(false)
  })
})
