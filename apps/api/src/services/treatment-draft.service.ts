import type { Prisma } from '@prisma/client'
import { createHash } from 'node:crypto'
import { prisma } from '../lib/prisma'
import { normalizePhone, phoneVariants } from '../utils/phone'
import { patientPhoneCandidates } from '../utils/patient-integrity'
import { sendTrackedWhatsAppReply } from '../ai-suite/whatsapp/delivery-status'
import { draftBlock, draftIntent, nextStep, renderDraft, choice, GENERIC_DRAFT_PROMPT, validDraftText, type DraftChannel } from '../utils/treatment-draft-policy'

const CREATED = 'FOLLOW_UP_DRAFT_CREATED'
const APPROVED = 'FOLLOW_UP_DRAFT_APPROVED'
const REJECTED = 'FOLLOW_UP_DRAFT_REJECTED'
const STARTED = 'FOLLOW_UP_DRAFT_SEND_STARTED'
const SENT = 'FOLLOW_UP_DRAFT_SEND_ACCEPTED'
const REVIEW = 'FOLLOW_UP_DRAFT_SEND_REVIEW'
type Tx = Prisma.TransactionClient
export class DraftError extends Error {
  constructor(public status: number, message: string) { super(message) }
}
export const draftFields = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : {}
function reject(status: number, message: string): never { throw new DraftError(status,message) }

async function lockPlan(tx: Tx, id: string) {
  await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${id} FOR UPDATE`
}
async function planContext(tx: Tx, id: string) {
  const plan = await tx.treatmentPlan.findUnique({ where: { id }, select:{
    id:true, patientId:true, updatedAt:true, status:true, patientDecision:true, clinicalReviewRequired:true, followUpAt:true, deferredContactAt:true,
    doctorId:true, coordinatorId:true, nextAction:true, followUpNote:true,
    appointments:{select:{patientId:true,status:true,endAt:true}},
    patient:{select:{id:true,firstName:true,lastName:true,phone:true,dob:true,isMinor:true,isActive:true,commsChannelPref:true,languagePref:true}},
  }})
  if (!plan) reject(404,'Treatment case not found')
  return plan
}
type Context = Awaited<ReturnType<typeof planContext>>
const fingerprint = (p: Context) => createHash('sha256').update(JSON.stringify([p.patientId,normalizePhone(p.patient.phone),p.patient.firstName,p.patient.lastName,p.patient.dob?.toISOString(),p.patient.isMinor])).digest('hex')
async function contact(tx: Tx, p: Context, channel: DraftChannel) {
  const hardBlock=draftBlock(p,channel)
  if(hardBlock)return {block:hardBlock,phone:'',conversationId:null as string|null,sendBlock:hardBlock}
  if (p.patient.languagePref && !/^en(?:glish)?$/i.test(p.patient.languagePref.trim())) return {block:'Use a staff-reviewed draft in the patient’s preferred language.',phone:'',conversationId:null,sendBlock:'Language review required'}
  const phone=normalizePhone(p.patient.phone)
  // Only an individually identified contact. Shared/guardian numbers and
  // unknown adult status go back to staff, even if staff has an old chat.
  const candidates=await patientPhoneCandidates(tx,phone)
  const guardian=await tx.guardian.findFirst({where:{phone:{in:phoneVariants(phone)},isActive:true},select:{id:true}})
  if(!/^\+[1-9]\d{7,14}$/.test(phone)||candidates.length!==1||candidates[0].id!==p.patientId||!candidates[0].isActive||guardian)
    return {block:'Verify this shared, inactive or ambiguous patient contact with staff.',phone:'',conversationId:null,sendBlock:'Identity review required'}
  const latest=await tx.consentLog.findFirst({where:{patientId:p.patientId,channel:'WHATSAPP'},orderBy:[{createdAt:'desc'},{id:'desc'}],select:{status:true,source:true}})
  const legacy=await tx.patientConsent.findFirst({where:{patientId:p.patientId,consentType:'BOT_COMMUNICATION'},orderBy:[{grantedAt:'desc'},{id:'desc'}],select:{granted:true,revokedAt:true}})
  // Never treat absent or imported/default permission as explicit permission.
  // Channel log is authoritative, in line with existing consent policy.
  const optedOut=latest ? latest.status==='OPT_OUT' : !!legacy && (!legacy.granted || !!legacy.revokedAt)
  const explicit=latest ? latest.status==='OPT_IN' && ['PATIENT_REQUEST','STAFF_ENTRY','INBOUND_KEYWORD'].includes(latest.source) : legacy?.granted===true && !legacy.revokedAt
  if(optedOut)return {block:'Patient has opted out. Do not contact.',phone:'',conversationId:null,sendBlock:'Opt-out'}
  if(channel==='CALL')return {block:null,phone,conversationId:null,sendBlock:'Call scripts are staff-only. Confirm specific phone permission before calling.'}
  if(!explicit)return {block:'Recorded WhatsApp permission is required before preparing outreach.',phone:'',conversationId:null,sendBlock:'Permission required'}
  if(p.patient.commsChannelPref && p.patient.commsChannelPref!=='WHATSAPP')return {block:'WhatsApp conflicts with the recorded contact preference.',phone:'',conversationId:null,sendBlock:'Contact preference'}
  const conversations=await tx.aiConversation.findMany({where:{patientId:p.patientId,channel:'WHATSAPP',phoneNumber:{in:phoneVariants(phone)},archivedAt:null},select:{id:true,agentEnabled:true,status:true},take:2})
  if(conversations.length!==1)return {block:null,phone,conversationId:null,sendBlock:'Open and verify the patient’s WhatsApp conversation in the staff inbox.'}
  const conv=conversations[0]
  if(conv.agentEnabled || conv.status!=='HUMAN_TAKEOVER')return {block:null,phone,conversationId:conv.id,sendBlock:'Take over the verified conversation in the staff inbox before sending.'}
  const now=new Date()
  const inbound=await tx.aiMessage.findFirst({where:{conversationId:conv.id,role:'USER',wamid:{startsWith:'wamid.'},createdAt:{gt:new Date(now.getTime()-86400000),lte:now}},orderBy:{createdAt:'desc'},select:{id:true}})
  if(!inbound)return {block:null,phone,conversationId:conv.id,sendBlock:'Free-form WhatsApp window closed. Use an appropriate approved template separately or wait for the patient to reply.'}
  if(p.followUpAt && p.followUpAt>now)return {block:null,phone,conversationId:conv.id,sendBlock:'The follow-up deadline is still in the future. Do not send early.'}
  return {block:null,phone,conversationId:conv.id,sendBlock:null}
}
async function lastOutcome(tx: Tx, p: Context) {
  return tx.treatmentFollowUpEvent.findFirst({where:{treatmentPlanId:p.id,eventType:{in:['FOLLOW_UP_COMPLETED','FOLLOW_UP_RESCHEDULED','FOLLOW_UP_DISMISSED']}},orderBy:{createdAt:'desc'},select:{id:true,eventType:true,createdAt:true}})
}
async function currentDraft(tx: Tx,p: Context) {
  const draft=await tx.treatmentFollowUpEvent.findFirst({where:{treatmentPlanId:p.id,eventType:CREATED},orderBy:[{createdAt:'desc'},{id:'desc'}]})
  if(!draft || draftFields(draft.newValues).patientId!==p.patientId)return null
  const data=draftFields(draft.newValues)
  const events=await tx.treatmentFollowUpEvent.findMany({where:{treatmentPlanId:p.id,eventType:{in:[APPROVED,REJECTED,STARTED,SENT,REVIEW]},newValues:{path:['draftId'],equals:draft.id}},orderBy:[{createdAt:'asc'},{id:'asc'}]})
  const last=events[events.length-1]
  const approval=events.find(e=>e.eventType===APPROVED)
  const started=events.find(e=>e.eventType===STARTED)
  const sent=events.find(e=>e.eventType===SENT)
  const reviewed=events.find(e=>e.eventType===REVIEW)
  const rejected=events.find(e=>e.eventType===REJECTED)
  // Use event presence, not timestamps, to distinguish pending send from
  // a confirmed provider acceptance; an ambiguous attempt is never replayed.
  const outcome=await tx.treatmentFollowUpEvent.findFirst({where:{treatmentPlanId:p.id,eventType:{in:['FOLLOW_UP_COMPLETED','FOLLOW_UP_RESCHEDULED','FOLLOW_UP_DISMISSED']},newValues:{path:['draftId'],equals:draft.id}},select:{id:true}})
  const state=outcome?'OUTCOME_RECORDED':sent?'ACCEPTED_BY_PROVIDER':reviewed?'SEND_REVIEW':started?'SEND_PENDING':rejected?'REJECTED':approval?'APPROVED':'DRAFT'
  return {id:draft.id,createdAt:draft.createdAt,actorId:draft.actorId,channel:data.channel as DraftChannel,source:data.source,
    text:data.text as string,suggestedNextStep:data.suggestedNextStep as string,version:data.version as string,contactFingerprint:data.contactFingerprint,
    state,approvedText:approval?draftFields(approval.newValues).text as string:null,approvedAt:approval?.createdAt??null,
    lastEventAt:last?.createdAt??draft.createdAt, stale:data.version!==p.updatedAt.toISOString()||data.contactFingerprint!==fingerprint(p)}
}
type CurrentDraft = NonNullable<Awaited<ReturnType<typeof currentDraft>>>
function verifyVersion(p:Context,expected:unknown) {
  if(typeof expected!=='string'||expected!==p.updatedAt.toISOString())reject(409,'Treatment changed. Refresh the case before preparing or approving a draft.')
}
function requireDraft(d: Awaited<ReturnType<typeof currentDraft>>, draftId: unknown, state: string): CurrentDraft {
  if(!d || d.id!==draftId || d.state!==state)reject(409,'Draft state changed. Refresh and review the current draft.')
  if(d.stale)reject(409,'Patient or case changed. Reject this draft and prepare a new one.')
  return d
}
export async function getTreatmentDraft(id:string) {
  return prisma.$transaction(async tx=>{
    const p=await planContext(tx,id)
    const [draft,wa,call,previous]=await Promise.all([currentDraft(tx,p),contact(tx,p,'WHATSAPP'),contact(tx,p,'CALL'),lastOutcome(tx,p)])
    const {contactFingerprint: _hidden,...visibleDraft}=draft??{} as CurrentDraft
    return {version:p.updatedAt.toISOString(),draft:draft?visibleDraft:null,whatsappBlock:wa.block,callBlock:call.block,sendBlock:wa.sendBlock,
      previousOutcome:previous?{eventType:previous.eventType,createdAt:previous.createdAt}:null, recordedNextAction:p.nextAction, recordedFollowUpNote:p.followUpNote}
  })
}
export async function createTreatmentDraft(id:string,actorId:string,body:Record<string,unknown>) {
  const channel=body.channel
  if(channel!=='WHATSAPP'&&channel!=='CALL')reject(400,'Choose WhatsApp or staff call script.')
  const before=await prisma.$transaction(async tx=>{
    const p=await planContext(tx,id);verifyVersion(p,body.expectedUpdatedAt)
    const d=await currentDraft(tx,p)
    if(d && !['REJECTED','OUTCOME_RECORDED'].includes(d.state) && !d.stale)reject(409,'Review or reject the existing draft first.')
    if(d && ['SEND_PENDING','SEND_REVIEW','ACCEPTED_BY_PROVIDER'].includes(d.state))reject(409,'Reconcile the prior send attempt and record the outcome before drafting again.')
    const c=await contact(tx,p,channel);if(c.block)reject(409,c.block)
    return p
  })
  // Paid AI is optional. Only a fixed generic prompt is sent, no case data,
  // identifiers, appointment, plan state, names, prices or prior messages.
  let style:0|1=0, source='LOCAL', model:string|null=null, provider:string|null=null, aiChoice:string|null=null
  if(body.useAi===true) {
    try {
      const { completeHostedText }=await import('../ai-suite/agent/hosted-text')
      const result=await completeHostedText({workload:'TREATMENT_DRAFT',channel:'STAFF',instructions:GENERIC_DRAFT_PROMPT,
        messages:[{role:'user',content:'Choose A or B for a polite generic administrative follow-up.'}],maxOutputTokens:64})
      const selected=choice(result.text)
      model=result.model;provider=result.provider
      if(selected!==null){style=selected;source='AI_ASSISTED';aiChoice=selected===0?'A':'B'}
      else source='LOCAL_FALLBACK'
    } catch { source='LOCAL_FALLBACK' }
  }
  return prisma.$transaction(async tx=>{
    await lockPlan(tx,id)
    const p=await planContext(tx,id);verifyVersion(p,body.expectedUpdatedAt)
    if(fingerprint(before)!==fingerprint(p))reject(409,'Patient contact changed. Refresh before continuing.')
    const d=await currentDraft(tx,p)
    if(d && ((!['REJECTED','OUTCOME_RECORDED'].includes(d.state)&&!d.stale)||['SEND_PENDING','SEND_REVIEW','ACCEPTED_BY_PROVIDER'].includes(d.state)))reject(409,'Review the existing draft first.')
    const c=await contact(tx,p,channel);if(c.block)reject(409,c.block)
    const previous=await lastOutcome(tx,p)
    const intent=p.patientDecision==='Accepted'&&p.appointments.some(a=>a.patientId===p.patientId && a.endAt>new Date() && !['CANCELLED','CANCELLED_RESCHEDULED','RESCHEDULED','NO_SHOW','IMPORTED','COMPLETED','DEPARTED','SESSION_COMPLETE','CHECKOUT','READY_CHECKOUT'].includes(a.status))?'scheduled':draftIntent(p.patientDecision)
    const text=renderDraft(intent,style,channel,p.patient.firstName)
    const event=await tx.treatmentFollowUpEvent.create({data:{treatmentPlanId:id,actorId,eventType:CREATED,newValues:{
      patientId:p.patientId,version:p.updatedAt.toISOString(),contactFingerprint:fingerprint(p),channel,source,provider,model,aiChoice,
      text,suggestedNextStep:nextStep[intent],previousOutcomeEventId:previous?.id??null,
    }}})
    return {id:event.id,source}
  })
}
export async function reviewTreatmentDraft(id:string,actorId:string,body:Record<string,unknown>) {
  return prisma.$transaction(async tx=>{
    await lockPlan(tx,id)
    const p=await planContext(tx,id)
    const d=await currentDraft(tx,p)
    if(!d||d.id!==body.draftId)reject(409,'Draft changed. Reload.')
    const decision=body.decision
    if(decision==='REJECT'){
      if(!['DRAFT','APPROVED'].includes(d.state))reject(409,'Only unsent drafts may be rejected.')
      if(typeof body.reason!=='string'||!body.reason.trim()||body.reason.length>900)reject(400,'Enter the rejection reason.')
      await tx.treatmentFollowUpEvent.create({data:{treatmentPlanId:id,actorId,eventType:REJECTED,newValues:{patientId:p.patientId,draftId:d.id},outcome:body.reason.trim()}})
      return {state:'REJECTED'}
    }
    if(decision!=='APPROVE')reject(400,'Choose approve or reject.')
    verifyVersion(p,body.expectedUpdatedAt)
    requireDraft(d,body.draftId,'DRAFT')
    if(!validDraftText(body.text)||body.confirmed!==true)reject(400,'Review the message and confirm the approved information and contact permission.')
    const c=await contact(tx,p,d.channel);if(c.block)reject(409,c.block)
    await tx.treatmentFollowUpEvent.create({data:{treatmentPlanId:id,actorId,eventType:APPROVED,newValues:{
      patientId:p.patientId,draftId:d.id,text:body.text.trim(),edited:body.text.trim()!==d.text,staffConfirmedPermission:true,
    }}})
    return {state:'APPROVED'}
  })
}
export async function sendTreatmentDraft(id:string,actorId:string,body:Record<string,unknown>) {
  if(body.confirmed!==true)reject(400,'Explicitly confirm this approved WhatsApp send.')
  const attempt=await prisma.$transaction(async tx=>{
    await lockPlan(tx,id)
    const p=await planContext(tx,id);verifyVersion(p,body.expectedUpdatedAt)
    const d=requireDraft(await currentDraft(tx,p),body.draftId,'APPROVED')
    if(d.channel!=='WHATSAPP'||!d.approvedText)reject(409,'Only an approved WhatsApp draft can be sent.')
    const c=await contact(tx,p,'WHATSAPP')
    if(c.block||c.sendBlock||!c.conversationId)reject(409,c.block??c.sendBlock??'Verify the conversation.')
    // Persist exact message and reservation before contacting provider.
    const msg=await tx.aiMessage.create({data:{conversationId:c.conversationId,role:'AGENT',content:d.approvedText,metadata:JSON.stringify({treatmentDraftId:d.id,treatmentPlanId:id,staffId:actorId})}})
    await tx.treatmentFollowUpEvent.create({data:{treatmentPlanId:id,actorId,eventType:STARTED,newValues:{patientId:p.patientId,draftId:d.id,messageId:msg.id}}})
    return {draftId:d.id,patientId:p.patientId,messageId:msg.id,phone:c.phone,conversationId:c.conversationId,text:d.approvedText}
  })
  try {
    // Final identity/permission/window recheck immediately before provider call.
    await prisma.$transaction(async tx=>{
      const p=await planContext(tx,id);verifyVersion(p,body.expectedUpdatedAt)
      const d=await currentDraft(tx,p)
      if(!d||d.id!==attempt.draftId||d.stale||d.state!=='SEND_PENDING')reject(409,'Draft changed before send.')
      const c=await contact(tx,p,'WHATSAPP')
      if(c.block||c.sendBlock||c.phone!==attempt.phone||c.conversationId!==attempt.conversationId)reject(409,'Contact changed before send.')
    })
    const {sendWhatsAppMessage}=await import('../ai-suite/whatsapp/whatsapp.service')
    await sendTrackedWhatsAppReply(attempt.messageId,async()=>{
      const wamid=await sendWhatsAppMessage(attempt.phone,attempt.text,undefined,false,'treatment-draft:'+attempt.draftId)
      if(!wamid||wamid==='unknown')throw new Error('Unconfirmed provider acceptance')
      return wamid
    })
    await prisma.treatmentFollowUpEvent.create({data:{treatmentPlanId:id,actorId,eventType:SENT,newValues:{patientId:attempt.patientId,draftId:attempt.draftId,messageId:attempt.messageId}}})
    return {state:'ACCEPTED_BY_PROVIDER'}
  } catch {
    // No automatic retry, even when status persistence fails after acceptance.
    // Staff reconcile the linked message and the carrier status.
    await prisma.treatmentFollowUpEvent.create({data:{treatmentPlanId:id,actorId,eventType:REVIEW,newValues:{patientId:attempt.patientId,draftId:attempt.draftId,messageId:attempt.messageId}}}).catch(()=>{})
    reject(409,'Send not confirmed. Review the linked inbox message before taking any further action; do not resend.')
  }
}
export async function validateDraftOutcome(tx:Tx,planId:string,draftId:unknown) {
  const p=await planContext(tx,planId)
  const d=await currentDraft(tx,p)
  if(!d||d.id!==draftId||!['APPROVED','ACCEPTED_BY_PROVIDER','SEND_PENDING','SEND_REVIEW'].includes(d.state))reject(409,'Only a reviewed draft can be linked to an outcome.')
  if(d.state==='SEND_PENDING'&&Date.now()-d.lastEventAt.getTime()<300000)reject(409,'Send attempt may still be running. Reconcile in the inbox and wait before recording an outcome.')
  // A pending/review send can be closed only by a human recording a real
  // outcome. Never infer reach/delivery from an approval or send reservation.
  return d
}

/** Aggregate only, no names, messages or patient IDs leave the query. The
 * measured cohort is drafts prepared in the last 30 elapsed days. */
export async function getTreatmentDraftMetrics() {
  const result=await prisma.$queryRaw<Array<{prepared:number;approved:number;rejected:number;providerAccepted:number;outcomes:number;responses:number;assessedResponses:number;complaints:number;fallbacks:number;avgReviewMins:number|null}>>`
    WITH cohort AS (
      SELECT id,"treatmentPlanId","createdAt","newValues"->>'source' AS source
      FROM treatment_follow_up_events
      WHERE "eventType"='FOLLOW_UP_DRAFT_CREATED' AND "createdAt">=NOW()-INTERVAL '30 days'
    ), evaluated AS (
      SELECT c.id,c."createdAt",c.source,
        MIN(e."createdAt") FILTER(WHERE e."eventType"='FOLLOW_UP_DRAFT_APPROVED') AS approved_at,
        BOOL_OR(e."eventType"='FOLLOW_UP_DRAFT_REJECTED') AS rejected,
        BOOL_OR(e."eventType"='FOLLOW_UP_DRAFT_SEND_ACCEPTED') AS sent,
        BOOL_OR(e."eventType" IN ('FOLLOW_UP_COMPLETED','FOLLOW_UP_RESCHEDULED','FOLLOW_UP_DISMISSED')) AS outcome,
        BOOL_OR(e."newValues"->>'draftResponse' IN ('REACHED','CALL_BACK','DECLINED','CLINICAL_QUESTION','COMPLAINT')) AS response,
        BOOL_OR(e."newValues"->>'draftResponse' IN ('REACHED','CALL_BACK','DECLINED','CLINICAL_QUESTION','COMPLAINT','NO_ANSWER')) AS assessed,
        BOOL_OR(e."newValues"->>'draftResponse'='COMPLAINT') AS complaint
      FROM cohort c LEFT JOIN treatment_follow_up_events e
        ON e."treatmentPlanId"=c."treatmentPlanId" AND e."newValues"->>'draftId'=c.id
      GROUP BY c.id,c."createdAt",c.source
    )
    SELECT COUNT(*)::int AS prepared, COUNT(approved_at)::int AS approved,
      COUNT(*) FILTER(WHERE rejected)::int AS rejected,
      COUNT(*) FILTER(WHERE sent)::int AS "providerAccepted",
      COUNT(*) FILTER(WHERE outcome)::int AS outcomes,
      COUNT(*) FILTER(WHERE response)::int AS responses,
      COUNT(*) FILTER(WHERE assessed)::int AS "assessedResponses",
      COUNT(*) FILTER(WHERE complaint)::int AS complaints,
      COUNT(*) FILTER(WHERE source='LOCAL_FALLBACK')::int AS fallbacks,
      AVG(EXTRACT(EPOCH FROM (approved_at-"createdAt"))/60)::float8 AS "avgReviewMins"
    FROM evaluated
  `
  return result[0]
}
