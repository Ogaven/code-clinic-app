import { hasOpenWhatsAppWindow, WhatsAppWindowClosedError } from './customer-service-window'
import { sendWhatsAppMessage, sendWhatsAppTemplate } from './whatsapp.service'

export async function sendPostVisitMessage(input: {
  to: string
  body: string
  appointmentId: string
  recipient: string
  doctor: string
  requiresGuardian: boolean
}): Promise<{ wamid: string; timeline: string; usedTemplate: boolean }> {
  const intent = `post-visit:${input.appointmentId}`
  if (await hasOpenWhatsAppWindow(input.to)) {
    const wamid = await sendWhatsAppMessage(input.to, input.body, undefined, false, intent)
    return { wamid, timeline: input.body, usedTemplate: false }
  }

  // Enable only after approval for chargeable out-of-window sends. Callers
  // already check outbound consent and validate the recipient.
  if (input.requiresGuardian || process.env.WA_ENABLE_PAID_POST_VISIT_FALLBACK !== 'true') {
    throw new WhatsAppWindowClosedError()
  }
  const wamid = await sendWhatsAppTemplate(input.to, 'cc_post_appointment_followup',
    [input.recipient, 'scheduled', input.doctor], false, undefined, intent)
  return { wamid, timeline: 'WhatsApp post-appointment follow-up template sent. Waiting for a reply.', usedTemplate: true }
}
