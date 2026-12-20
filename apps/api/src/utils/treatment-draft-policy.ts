// Stage 4: closed-set administrative drafts. No clinical facts, quote, date,
// medical notes, or communication body ever enters the hosted prompt.
export type DraftChannel = 'WHATSAPP' | 'CALL'
export type DraftIntent = 'booking' | 'scheduled' | 'clarify' | 'decision' | 'deferred'
export type DraftCase = {
  status: string; patientDecision: string | null; clinicalReviewRequired: boolean;
  followUpAt: Date | null; deferredContactAt: Date | null;
  patient: { isActive: boolean; isMinor: boolean; dob: Date | null };
}
export function draftBlock(plan: DraftCase, channel: DraftChannel, now = new Date()): string | null {
  if (!plan.patient.isActive) return 'Inactive patient — verify with staff.'
  if (!['Planned','In Progress'].includes(plan.status) || plan.clinicalReviewRequired) return 'Dentist review required; no routine outreach.'
  if (!plan.followUpAt) return 'No current follow-up is assigned.'
  if (!['Accepted','Partially Accepted','Undecided','Deferred'].includes(plan.patientDecision??'')) return 'No recorded eligible patient decision.'
  if (plan.patientDecision === 'Deferred' && (!plan.deferredContactAt || plan.deferredContactAt > now)) return 'Respect the patient-agreed deferred contact time.'
  if (plan.patient.isMinor || !plan.patient.dob || plan.patient.dob > new Date(Date.UTC(now.getUTCFullYear()-18,now.getUTCMonth(),now.getUTCDate()))) return 'Verify adult/guardian identity and contact permission with staff.'
  if (!['WHATSAPP','CALL'].includes(channel)) return 'Invalid channel.'
  return null
}
export function draftIntent(decision: string | null): DraftIntent {
  return decision === 'Accepted' ? 'booking' : decision === 'Partially Accepted' ? 'clarify' : decision === 'Deferred' ? 'deferred' : 'decision'
}
const options: Record<DraftIntent, [string,string]> = {
  booking: ['Would you like us to help arrange your next appointment?', 'Please let us know whether you would like help arranging your next appointment.'],
  scheduled: ['Please let us know if you have questions about your upcoming appointment.', 'Please contact our team if you need help with your existing appointment.'],
  clarify: ['Would you like to discuss the next steps with our team?', 'Please tell us if you would like to speak with our team about the next steps.'],
  decision: ['Would you like our team to contact you to discuss your next steps?', 'Please let us know if you have questions or would like to talk with our team.'],
  deferred: ['As agreed, we are checking whether you would like to discuss the next steps.', 'We are following up at the agreed time. Please let us know if you would like to speak with our team.'],
}
export const nextStep: Record<DraftIntent,string> = {
  booking:'Check the existing linked appointment and offer a suitable slot if needed.',
  scheduled:'Review the existing linked appointment; do not create a duplicate booking.',
  clarify:'Clarify the accepted scope; route any clinical question to the dentist.',
  decision:'Ask whether the patient wants further information; refer clinical questions to the dentist.',
  deferred:'Respect the agreed time and preferences; ask whether the patient wants to continue the discussion.',
}
export function choice(raw: string): 0 | 1 | null {
  if (raw.trim() === 'A') return 0
  if (raw.trim() === 'B') return 1
  return null
}
// Approved fixed text is the only model-selectable content. The AI receives
// generic examples, never the current patient decision, name or prior history.
export const GENERIC_DRAFT_PROMPT = 'For a generic clinic administrative follow-up, choose A for a direct polite question or B for a softer invitation. Both approaches respect patient choice. Return exactly A or B; no other content.'
export function renderDraft(intent: DraftIntent, style: 0|1, channel: DraftChannel, name: string) {
  const safeName = /^[\p{L}\p{M} .'-]{1,60}$/u.test(name.trim()) ? name.trim() : ''
  const greeting = safeName ? 'Hello '+safeName : 'Hello'
  return channel === 'CALL'
    ? 'Hello, this is the Code Clinic team. May I confirm I am speaking with the intended patient and that now is a good time to talk? [Verify identity before continuing.] '+options[intent][style]+' [Refer clinical questions to the dentist; record the agreed next action.]'
    : greeting+', this is the Code Clinic team. '+options[intent][style]
}
export function validDraftText(text: unknown): text is string {
  return typeof text === 'string' && text.trim().length >= 10 && text.trim().length <= 900 && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)
}
export const draftResponseOptions = ['REACHED','NO_ANSWER','CALL_BACK','DECLINED','CLINICAL_QUESTION','COMPLAINT','OTHER'] as const
