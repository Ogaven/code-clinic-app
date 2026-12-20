import { describe,expect,it } from 'vitest'
import { draftBlock,draftIntent,renderDraft,choice,GENERIC_DRAFT_PROMPT,nextStep,validDraftText } from '../utils/treatment-draft-policy'
const now=new Date('2026-12-20T09:00:00Z')
const base={status:'Planned',patientDecision:'Undecided',clinicalReviewRequired:false,followUpAt:now,deferredContactAt:null,patient:{isActive:true,isMinor:false,dob:new Date('1985-01-01')}}
describe('treatment draft safety policy',()=>{
  it('blocks decline, inactive, hold and missing active followup',()=>{
    for(const patch of [{patientDecision:'Declined'},{patientDecision:null},{status:'Completed'},{clinicalReviewRequired:true},{status:'On Hold'},{followUpAt:null},{patient:{...base.patient,isActive:false}}])expect(draftBlock({...base,...patch},'WHATSAPP',now)).not.toBeNull()
  })
  it('blocks unknown adult/guardian identity',()=>{
    for(const patch of [{isMinor:true},{dob:null},{dob:new Date('2010-01-01')}])expect(draftBlock({...base,patient:{...base.patient,...patch}},'CALL',now)).not.toBeNull()
  })
  it('honours agreed deferred contact dates',()=>{
    expect(draftBlock({...base,patientDecision:'Deferred'},'WHATSAPP',now)).not.toBeNull()
    expect(draftBlock({...base,patientDecision:'Deferred',deferredContactAt:new Date('2027-01-01')},'CALL',now)).not.toBeNull()
    expect(draftBlock({...base,patientDecision:'Deferred',deferredContactAt:new Date('2026-12-19')},'CALL',now)).toBeNull()
  })
  it('uses decision and existing booking qualifiers without clinical guidance',()=>{
    expect(draftIntent('Accepted')).toBe('booking')
    expect(draftIntent('Partially Accepted')).toBe('clarify')
    expect(renderDraft('scheduled',0,'WHATSAPP','Synthetic')).toContain('upcoming appointment')
    expect(nextStep.scheduled).toContain('do not create a duplicate')
    expect(renderDraft('decision',1,'CALL','Synthetic')).toContain('Verify identity before continuing')
    expect(renderDraft('decision',0,'WHATSAPP','Synthetic')).toContain('Hello Synthetic')
  })
  it('accepts only allowed hosted choice and never puts patient information in hosted prompt',()=>{
    expect(choice(' A ')).toBe(0);expect(choice('B')).toBe(1)
    expect(choice('Offer a discount or medication')).toBeNull()
    expect(GENERIC_DRAFT_PROMPT).not.toContain('Synthetic')
    expect(renderDraft('booking',0,'WHATSAPP','Price 150000')).not.toContain('150000')
    expect(validDraftText('short')).toBe(false)
    expect(validDraftText('A staff-reviewed neutral message')).toBe(true)
  })
})
