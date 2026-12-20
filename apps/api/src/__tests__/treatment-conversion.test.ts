import { describe,it,expect } from 'vitest'
import { buildTreatmentConversion,type ReportPlan,type ReportEvent } from '../services/treatment-conversion.service'
const now=new Date('2026-12-20T12:00:00Z'),start=new Date('2026-12-01T00:00:00Z'),end=new Date('2027-01-01T00:00:00Z')
const day=(n:number)=>new Date(Date.UTC(2026,11,n,9))
const plan=(id:string,extra:Partial<ReportPlan>={}):ReportPlan=>({id,patientId:id,doctorId:'dentist',coordinatorId:'staff',serviceId:'service',createdAt:day(4),status:'Planned',patientDecision:null,clinicalReviewRequired:false,followUpAt:null,costPerUnit:100000,quantity:1,discount:0,patient:{isActive:true},appointments:[],...extra})
const event=(id:string,decision:string|null,n=5,prev:string|null=null):ReportEvent=>({treatmentPlanId:id,eventType:'COORDINATION_UPDATED',createdAt:day(n),previousValues:{patientDecision:prev},newValues:{patientDecision:decision}})
const presentation=(id:string,n=4):ReportEvent=>({treatmentPlanId:id,eventType:'TREATMENT_PRESENTED',createdAt:day(n),newValues:{confirmedByStaff:true},previousValues:null})
const visit=(status:string,createdAt=day(7))=>({id:'visit',status,createdAt,createdById:'staff',startAt:day(22),endAt:day(23)})
const report=(plans:ReportPlan[],events:ReportEvent[],mode:'presentation'|'decision'='presentation')=>buildTreatmentConversion(plans,events,{start,end,mode,now})
describe('treatment conversion evidence model',()=>{
  it('never treats status or a legacy field as recorded acceptance or presentation',()=>{
    const r=report([plan('complete',{status:'Completed'}),plan('progress',{status:'In Progress'}),plan('legacy',{patientDecision:'Accepted'})],[])
    expect(r.summary).toMatchObject({presentedCount:0,acceptedCount:0,caseAcceptanceRate:null,valueAcceptanceRate:null,undocumentedPresentations:3,decisionMismatchCount:1})
  })
  it('includes declined and partial procedure outcomes in case and value denominators without assigning the full partial value',()=>{
    const r=report([plan('a',{patientDecision:'Accepted'}),plan('p',{patientDecision:'Partially Accepted'}),plan('d',{patientDecision:'Declined'})],[event('a','Accepted'),event('p','Partially Accepted'),event('d','Declined')])
    expect(r.summary).toMatchObject({presentedCount:3,acceptedCount:1,acceptedValue:100000,presentedValue:300000,partialCount:1,declinedCount:1,caseAcceptanceRate:33.3,valueAcceptanceRate:33.3})
    expect(r.rows[0]).toMatchObject({presentationSource:'decision-evidence',explicitPresentationAt:null})
  })
  it('uses explicit presentation evidence and latest verified decision for the cohort, not a later owner change',()=>{
    const p=plan('a',{patientDecision:'Declined'})
    const history=[presentation('a'),event('a','Accepted',5),event('a','Declined',8,'Accepted'),{...event('a','Declined',9,'Declined'),newValues:{coordinatorId:'new'}}]
    const r=report([p],history)
    expect(r.rows[0]).toMatchObject({presentationSource:'explicit',decision:'Declined',decisionRecordedAt:day(8)})
    expect(r.summary.acceptedCount).toBe(0)
  })
  it('allows presentation-cohort and decision-period to answer different date questions',()=>{
    const p=plan('a',{patientDecision:'Accepted'})
    const old={...presentation('a'),createdAt:new Date('2026-11-20T09:00Z')}
    expect(report([p],[old,event('a','Accepted')]).summary.presentedCount).toBe(0)
    expect(report([p],[old,event('a','Accepted')],'decision').summary.acceptedCount).toBe(1)
  })
  it('counts missing quotes, withholds a misleading total value percentage',()=>{
    const r=report([plan('a',{patientDecision:'Accepted',costPerUnit:0}),plan('b',{patientDecision:'Declined'})],[event('a','Accepted'),event('b','Declined')])
    expect(r.summary).toMatchObject({acceptedMissingValue:1,presentedMissingValue:1,caseAcceptanceRate:50,valueAcceptanceRate:null,moneyAtRiskMissingValue:1})
  })
  it('limits known money at risk to eligible first bookings and never includes completed, held, inactive, uncertain or subsequent-visit value',()=>{
    const r=report([
      plan('first',{patientDecision:'Accepted'}),plan('cancel',{patientDecision:'Accepted',appointments:[visit('CANCELLED')]}),
      plan('done',{patientDecision:'Accepted',status:'Completed'}),plan('hold',{patientDecision:'Accepted',clinicalReviewRequired:true}),
      plan('inactive',{patientDecision:'Accepted',patient:{isActive:false}}),
      plan('next',{patientDecision:'Accepted',appointments:[visit('COMPLETED')]}),
      plan('old',{patientDecision:'Accepted',createdAt:new Date('2026-09-01')}),
      plan('scheduled',{patientDecision:'Accepted',appointments:[visit('CONFIRMED')]}),
      plan('partial',{patientDecision:'Partially Accepted'}),
    ],[])
    expect(r.summary).toMatchObject({acceptedUnbookedCount:2,moneyAtRisk:200000,nextVisitCount:1,cancellationsAwaitingReschedule:1,historicalReviewCount:1})
  })
  it('uses a recorded acceptance and explicit linked booking; no duration from plan creation, imported or pre-acceptance visits',()=>{
    const a=plan('a',{patientDecision:'Accepted',appointments:[visit('CONFIRMED',day(7))]})
    const b=plan('b',{patientDecision:'Accepted',appointments:[visit('CONFIRMED',day(3))]})
    const c=plan('c',{patientDecision:'Accepted',appointments:[visit('IMPORTED',day(7))]})
    const d=plan('d',{patientDecision:'Accepted',appointments:[{...visit('CONFIRMED',day(7)),createdById:null}]})
    const r=report([a,b,c,d],[event('a','Accepted'),event('b','Accepted'),event('c','Accepted'),event('d','Accepted')])
    expect(r.summary).toMatchObject({medianDaysToSchedule:2,avgDaysToSchedule:2,bookedAfterAcceptance:1,bookedBeforeDecisionRecorded:1,acceptedToBookedRate:33.3})
    expect(report([b],[event('b','Accepted')]).summary.avgDaysToSchedule).toBeNull()
  })
  it('records missed and on-time follow-up obligations against their due-date period',()=>{
    const due=day(10)
    const completion:ReportEvent={treatmentPlanId:'a',eventType:'FOLLOW_UP_COMPLETED',createdAt:day(9),previousValues:{followUpAt:due.toISOString()},newValues:{followUpAt:null}}
    const r=report([plan('a'),plan('b',{followUpAt:due})],[completion])
    expect(r.summary).toMatchObject({followUpsAssessed:2,followUpsOnTime:1,followUpOnTimeRate:50,overdueFollowUps:1})
  })
})
