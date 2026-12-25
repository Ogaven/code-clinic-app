import { beforeEach,describe,expect,it,vi } from 'vitest'
const mocks=vi.hoisted(()=>({conversation:vi.fn(),conversationUpdate:vi.fn(),lead:vi.fn(),leadUpdate:vi.fn(),inbound:vi.fn(),intent:vi.fn(),qualify:vi.fn()}))
vi.mock('../lib/prisma',()=>({prisma:{aiConversation:{findUnique:mocks.conversation,updateMany:mocks.conversationUpdate},lead:{findUnique:mocks.lead,update:mocks.leadUpdate}}}))
vi.mock('./lead-stage.service',()=>({recordInboundLeadMessage:mocks.inbound,detectCrmQualifyingIntent:mocks.intent,applyAutomatedQualifyingIntent:mocks.qualify}))
import { recordVerifiedConversationInbound } from './verified-conversation-intake'
beforeEach(()=>{vi.clearAllMocks();mocks.conversation.mockResolvedValue({enquiryCategory:'PENDING'});mocks.lead.mockResolvedValue({id:'lead',acquisitionCategory:'NEW_PATIENT',acquisitionReviewedAt:new Date(),status:'CONTACTED'});mocks.intent.mockReturnValue('wants_appointment')})
describe('acquisition gate',()=>{
  it.each(['Hi','I have toothache','Can you send my invoice?','Any job available?'])('does not add an unverified enquiry: %s',async message=>{
    expect(await recordVerifiedConversationInbound('conv',message)).toBe(false)
    expect(mocks.lead).not.toHaveBeenCalled()
    expect(mocks.leadUpdate).not.toHaveBeenCalled()
  })
  it('advances only the explicitly linked verified acquisition record',async()=>{
    mocks.conversation.mockResolvedValue({enquiryCategory:'NEW_PATIENT',acquisitionLeadId:'lead'})
    expect(await recordVerifiedConversationInbound('conv','book an appointment')).toBe(true)
    expect(mocks.lead).toHaveBeenCalledWith({where:{id:'lead'}})
    expect(mocks.qualify).toHaveBeenCalledWith('lead','wants_appointment')
  })
  it('returns a changed conversation purpose for review instead of treating it as acquisition activity',async()=>{
    mocks.conversation.mockResolvedValue({enquiryCategory:'NEW_PATIENT',acquisitionLeadId:'lead'})
    expect(await recordVerifiedConversationInbound('conv','send my invoice')).toBe(false)
    expect(mocks.conversationUpdate).toHaveBeenCalledWith(expect.objectContaining({data:{enquiryCategory:'PENDING'}}))
    expect(mocks.lead).not.toHaveBeenCalled()
  })
})
