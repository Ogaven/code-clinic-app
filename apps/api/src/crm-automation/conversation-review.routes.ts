import { Router } from 'express'
import { prisma } from '../lib/prisma'
import { requireAuth } from '../middleware/auth'
import { adminAndReceptionist } from '../middleware/rbac'
import { ENQUIRY_CATEGORIES, suggestEnquiry } from './conversation-classification'
import { handleNewLeadCreated } from './lead-intake.service'
import { phoneVariants } from '../utils/phone'

const router = Router()
import { enquiryConversationScope, enquiryDateRange, enquiryOverview } from './enquiry-overview.service'
function sourceFor(channel: string) { return channel.replace('_COMMENT', '') }
function validPhone(c: { channel: string; phoneNumber: string }) {
  return ['WHATSAPP','VOICE','SMS'].includes(c.channel) && /^\+?[0-9]{9,15}$/.test(c.phoneNumber)
}
router.get('/enquiries/overview', requireAuth, adminAndReceptionist, async (_req, res) => {
  try { res.json(await enquiryOverview()) }
  catch { res.status(500).json({error:'Could not load enquiry totals'}) }
})
router.get('/enquiries', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const category = String(req.query.category || 'PENDING')
    if (!['PENDING', ...ENQUIRY_CATEGORIES].includes(category)) return res.status(400).json({ error: 'Invalid category' })
    const page = Math.max(1, Math.min(10000, Math.floor(Number(req.query.page) || 1)))
    const conversationId = typeof req.query.conversationId === 'string' ? req.query.conversationId : undefined
    let dates
    try { dates = enquiryDateRange(req.query.dateFrom, req.query.dateTo) }
    catch { return res.status(400).json({ error: 'Invalid date range' }) }
    const where = { ...enquiryConversationScope(conversationId ? undefined : dates), ...(conversationId ? { id: conversationId } : { enquiryCategory: category }) }
    const historicalWhere = { ...(category === 'PENDING' ? { OR: [{ acquisitionCategory: 'PENDING' }, { acquisitionCategory: 'NEW_PATIENT', acquisitionReviewedAt: null }] } : { acquisitionCategory: category, acquisitionReviewedAt: { not: null } }), ...(dates ? { createdAt: dates } : {}) }
    const [total, conversations, historicalTotal, historical] = await Promise.all([
      prisma.aiConversation.count({ where }),
      prisma.aiConversation.findMany({ where, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], skip: (page-1)*25, take: 25,
        select: { id: true, channel: true, phoneNumber: true, patientId: true, displayName: true, waDisplayName: true, archivedAt: true, updatedAt: true, enquiryCategory: true,
          messages: { where: { role: 'USER' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 8, select: { id:true, content:true, createdAt:true } } } }),
      prisma.lead.count({ where: historicalWhere }),
      prisma.lead.findMany({ where: historicalWhere, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page-1)*25, take: 25,
        select: { id:true, name:true, phone:true, source:true, lastMessage:true, status:true, acquisitionCategory:true, updatedAt:true } }),
    ])
    res.json({ total, historicalTotal, page, conversations: conversations.map(c => ({ ...c, suggestion: suggestEnquiry(c.messages.map(m=>m.content), !!c.patientId) })), historical: historical.map(l=>({...l, suggestion:suggestEnquiry([l.lastMessage || ''])})) })
  } catch (e) { console.error('[Enquiry review]', e); res.status(500).json({ error: 'Could not load enquiries' }) }
})

router.post('/enquiries/conversations/:id', requireAuth, adminAndReceptionist, async (req, res) => {
  const { category, messageId, sameExistingLead } = req.body ?? {}
  if (!ENQUIRY_CATEGORIES.includes(category) || typeof messageId !== 'string' || req.body.confirmed !== true)
    return res.status(400).json({ error: 'Read the conversation and confirm its category' })
  try {
    const result = await prisma.$transaction(async tx => {
      // Serialize review for this conversation; repeated clicks cannot create a second lead.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'enquiry:'+req.params.id}))`
      const c = await tx.aiConversation.findUnique({ where: { id: req.params.id }, include: { messages: { where:{role:'USER'}, orderBy:[{createdAt:'desc'},{id:'desc'}], take:1 } } })
      if (!c || c.messages[0]?.id !== messageId) return { error: 'A newer message arrived. Refresh and review again.' }
      if (c.enquiryCategory === category) return { lead: null, id: c.acquisitionLeadId }
      // Re-routing a later service enquiry does not undo an earlier legitimate acquisition.
      // Staff can correct a mistaken acquisition independently in the historical review.
      let lead = null
      let leadId = c.acquisitionLeadId
      if (category === 'NEW_PATIENT' && !leadId) {
        if (c.patientId) return { error: 'This conversation is linked to an existing patient. If a different family member is a new patient, use a separate verified new-patient record.' }
        const source = sourceFor(c.channel)
        const contactKey = validPhone(c) ? phoneVariants(c.phoneNumber) : [c.phoneNumber]
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'enquiry-contact:'+ (validPhone(c) ? contactKey[0] : source+':'+c.phoneNumber)}))`
        const candidates = await tx.lead.findMany({ where: { OR: [
          ...(validPhone(c) ? [{ phone: { in: contactKey } }] : [{ source, phone: c.phoneNumber }]),
          { source, externalSubmissionId: c.phoneNumber },
          { source, externalSubmissionId: 'contact:'+c.phoneNumber }
        ], acquisitionCategory: { in: ['NEW_PATIENT','PENDING'] } }, take: 10 })
        if (candidates.length) {
          if (candidates.length !== 1 || sameExistingLead !== true) return { error: 'A possible earlier acquisition record exists. Review it first and confirm the same person only if there is exactly one match.', possibleExisting: candidates.length }
          const candidate = candidates[0]
          if (candidate.acquisitionCategory !== 'NEW_PATIENT' || !candidate.acquisitionReviewedAt) return { error: 'Classify the earlier acquisition record before linking this conversation.' }
          leadId = candidate.id
        } else {
          lead = await tx.lead.create({ data: { source, provider:'VERIFIED_CONVERSATION', externalSubmissionId:'contact:'+c.phoneNumber,
            name: c.displayName || c.waDisplayName, phone: validPhone(c) ? c.phoneNumber : null,
            lastMessage:c.messages[0].content, acquisitionCategory:'NEW_PATIENT', acquisitionReviewedBy:req.user!.id, acquisitionReviewedAt:new Date(), createdAt:c.messages[0].createdAt } })
          leadId = lead.id
        }
      }
      await tx.aiConversation.update({ where:{id:c.id}, data:{enquiryCategory:category, enquiryReviewedBy:req.user!.id, enquiryReviewedAt:new Date(), acquisitionLeadId:leadId} })
      await tx.auditLog.create({data:{userId:req.user!.id,action:'UPDATE',resource:'CONVERSATION',resourceId:c.id,entityType:'CONVERSATION',entityId:c.id,actionType:'STATUS_CHANGE',fieldChanges:JSON.stringify({before:{category:c.enquiryCategory},after:{category,leadId}}),metadata:JSON.stringify({messageId})}})
      return { lead, id:leadId }
    })
    if ('error' in result) return res.status(409).json(result)
    // Verified conversation already has a reply path; no new automatic message.
    if (result.lead) await handleNewLeadCreated(result.lead, {skipAcknowledgement:true}).catch(e=>console.error('[Verified enquiry intake]',e))
    res.json({ category, leadId: result.id })
  } catch (e) { console.error('[Enquiry review]',e); res.status(500).json({ error:'Could not save classification' }) }
})

router.post('/enquiries/history/:id', requireAuth, adminAndReceptionist, async (req,res) => {
  const { category, confirmed, updatedAt } = req.body ?? {}
  if (!ENQUIRY_CATEGORIES.includes(category) || confirmed !== true || typeof updatedAt !== 'string' || Number.isNaN(Date.parse(updatedAt))) return res.status(400).json({error:'Confirm the original enquiry category'})
  try {
    const changed = await prisma.$transaction(async tx => {
      const prior = await tx.lead.findUnique({where:{id:req.params.id},select:{acquisitionCategory:true,acquisitionReviewedAt:true}})
      const result = await tx.lead.updateMany({ where:{id:req.params.id, updatedAt:new Date(updatedAt)}, data:{acquisitionCategory:category, acquisitionReviewedBy:req.user!.id,acquisitionReviewedAt:new Date(), ...(category === 'NEW_PATIENT' ? { slaState: 'CANCELLED' } : {})} })
      if (result.count !== 1) return false
      await tx.auditLog.create({data:{userId:req.user!.id,action:'UPDATE',resource:'LEAD',resourceId:req.params.id,entityType:'LEAD',entityId:req.params.id,actionType:'STATUS_CHANGE',fieldChanges:JSON.stringify({before:{category:prior?.acquisitionCategory},after:{category}})}})
      if (category !== 'NEW_PATIENT') {
        await tx.task.updateMany({where:{entityType:'LEAD',entityId:req.params.id,status:'OPEN'},data:{status:'DISMISSED',completedAt:new Date()}})
        await tx.aiConversation.updateMany({where:{acquisitionLeadId:req.params.id},data:{enquiryCategory:category,enquiryReviewedAt:new Date(),enquiryReviewedBy:req.user!.id,acquisitionLeadId:null}})
      }
      if (category === 'NEW_PATIENT' && (!prior?.acquisitionReviewedAt || prior.acquisitionCategory !== 'NEW_PATIENT')) {
        const existingTask = await tx.task.findFirst({where:{entityType:'LEAD',entityId:req.params.id,status:'OPEN'}})
        if (!existingTask) {
          const lead=await tx.lead.findUniqueOrThrow({where:{id:req.params.id}})
          if (!lead.assignedTo) await tx.lead.update({where:{id:lead.id},data:{assignedTo:req.user!.id}})
          if (!['CONVERTED','LOST'].includes(lead.status)) await tx.task.create({data:{entityType:'LEAD',entityId:lead.id,assignedToId:lead.assignedTo || req.user!.id,title:'Review verified new patient enquiry',dueAt:new Date(Date.now()+15*60*1000),description:'Review original enquiry and record the next action.'}})
        }
      }
      return true
    })
    if (!changed) return res.status(409).json({error:'Record changed. Refresh and review again.'})
    res.json({category})
  } catch(e) { console.error('[Enquiry history]',e); res.status(500).json({error:'Could not save classification'}) }
})
export default router
