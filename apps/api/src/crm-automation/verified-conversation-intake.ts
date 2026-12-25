import { prisma } from '../lib/prisma'
import { recordInboundLeadMessage, detectCrmQualifyingIntent, applyAutomatedQualifyingIntent } from './lead-stage.service'
import { suggestEnquiry } from './conversation-classification'

// A new inbound message can only advance the explicitly staff-linked lead.
// All other messages remain in the inbox, not the acquisition pipeline.
export async function recordVerifiedConversationInbound(conversationId: string, message: string): Promise<boolean> {
  try {
  const conversation = await prisma.aiConversation.findUnique({ where: { id: conversationId }, select: { enquiryCategory: true, acquisitionLeadId: true, patientId: true } })
  if (!conversation) return false
  const suggested = suggestEnquiry([message], !!conversation.patientId).category
  if (suggested !== 'PENDING' && conversation.enquiryCategory !== 'PENDING' && suggested !== conversation.enquiryCategory) {
    await prisma.aiConversation.updateMany({where:{id:conversationId,enquiryCategory:conversation.enquiryCategory},data:{enquiryCategory:'PENDING'}})
    return false
  }
  if (conversation.enquiryCategory !== 'NEW_PATIENT' || !conversation.acquisitionLeadId || conversation.patientId) return false
  const lead = await prisma.lead.findUnique({ where: { id: conversation.acquisitionLeadId } })
  if (!lead || lead.acquisitionCategory !== 'NEW_PATIENT' || !lead.acquisitionReviewedAt || ['CONVERTED', 'LOST'].includes(lead.status)) return false
  await prisma.lead.update({ where: { id: lead.id }, data: { lastMessage: message } })
  await recordInboundLeadMessage(lead.id)
  if (lead.status === 'CONTACTED') {
    const intent = detectCrmQualifyingIntent(message)
    if (intent) await applyAutomatedQualifyingIntent(lead.id, intent)
  }
  return true
  } catch (error) {
    console.error('[Conversation intake] Classification check failed', error)
    return false
  }
}
