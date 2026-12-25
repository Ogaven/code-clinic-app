import { describe, it, expect, vi } from 'vitest'
const { groupBy, count, findMany } = vi.hoisted(() => ({groupBy:vi.fn(),count:vi.fn(),findMany:vi.fn()}))
vi.mock('../lib/prisma',()=>({ prisma:{ aiConversation:{groupBy,findMany}, lead:{count} } }))
import { enquiryOverview, enquiryDateRange, enquirySuggestions } from './enquiry-overview.service'
describe('enquiry overview',()=>{
  it('counts distinct conversations by category and keeps earlier records separate',async()=>{
    groupBy.mockResolvedValue([
      {enquiryCategory:'NEW_PATIENT',_count:{_all:3}},
      {enquiryCategory:'EXISTING_PATIENT',_count:{_all:5}},
      {enquiryCategory:'ADMIN_ENQUIRY',_count:{_all:2}},
      {enquiryCategory:'SPAM_JOBS',_count:{_all:1}},
      {enquiryCategory:'PENDING',_count:{_all:7}},
    ])
    count.mockResolvedValue(11)
    const dates=enquiryDateRange('2026-12-01T00:00:00Z','2026-12-19T00:00:00Z')
    expect(await enquiryOverview(dates)).toEqual({total:18,newPatient:3,existingPatient:5,service:2,excluded:1,pending:7,historicalPending:11})
    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({messages:{some:{role:'USER',createdAt:dates}}})}))
    expect(count).toHaveBeenCalledWith({where:{OR:[{acquisitionCategory:'PENDING'},{acquisitionCategory:'NEW_PATIENT',acquisitionReviewedAt:null}],createdAt:dates}})
  })
  it('counts unverified suggestions separately without creating acquisitions',async()=>{
    findMany.mockResolvedValue([
      {id:'a',patientId:null,messages:[{content:'Can I book a dental appointment?'}]},
      {id:'b',patientId:'patient',messages:[{content:'Hello'}]},
      {id:'c',patientId:null,messages:[{content:'Hello'}]},
    ])
    expect(await enquirySuggestions()).toEqual({NEW_PATIENT:1,EXISTING_PATIENT:1,ADMIN_ENQUIRY:0,SPAM_JOBS:0,PENDING:1})
  })
  it('rejects invalid or reversed range',()=>{
    expect(()=>enquiryDateRange('invalid',undefined)).toThrow()
    expect(()=>enquiryDateRange('2026-12-20','2026-12-19')).toThrow()
    expect(()=>enquiryDateRange(['2026-12-20'],undefined)).toThrow()
  })
})
