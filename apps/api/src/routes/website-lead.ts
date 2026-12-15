import { uniqueActivePatientForPhone } from '../utils/patient-integrity'
import { Router } from 'express'
import { prisma } from '../lib/prisma'
import { sendWhatsAppMessage, sendWhatsAppTemplate } from '../ai-suite/whatsapp/whatsapp.service'
import { normalizePhone, phoneVariants } from '../utils/phone'

const router = Router()

// POST /api/website-lead
// Called by the pop-up on codeclinic.ug when visitor submits name + phone.
// No auth required — public endpoint.
// Rate limit: check if same phone submitted in last 24 hours.

router.post('/', async (req, res) => {
  try {
    res.status(200).json({ success: true }) // respond immediately, process async

    const { name, phone, source } = req.body
    if (!name || !phone) return

    const normalized = normalizePhone(String(phone))

    // Check if already contacted in last 24 hours (avoid spam)
    const recentConv = await prisma.aiConversation.findFirst({
      where: {
        phoneNumber: { in: phoneVariants(normalized) },
        channel:     'WHATSAPP',
        createdAt:   { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    })
    if (recentConv) {
      console.log('[WebsiteLead] Already contacted', normalized, 'in last 24h — skipping')
      return
    }

    // Get first name only
    const firstName = name.trim().split(' ')[0]

    // Check if existing patient
    const patient = await uniqueActivePatientForPhone(prisma, normalized)

    // Create conversation record
    const conv = await prisma.aiConversation.create({
      data: {
        patientId:    patient?.id ?? null,
        channel:      'WHATSAPP',
        phoneNumber:  normalized,
        status:       'ACTIVE',
        agentEnabled: true,
        updatedAt:    new Date(),
      },
    })

    // Save context as system message (never shown to patient)
    await prisma.aiMessage.create({
      data: {
        conversationId: conv.id,
        role:           'SYSTEM',
        content:        `[WEBSITE LEAD] Visitor ${firstName} (${normalized}) submitted their details on codeclinic.ug. Source: ${source || 'website_popup'}. This is their first contact. Introduce yourself warmly.`,
      },
    })

    // Sarah's opening message (FIX 3 — warm acknowledgment)
    const greeting = `Hi ${firstName}! 😊 Thanks for reaching out to Code Clinic. We received your message and one of our team will be in touch shortly. Is there anything else I can help you with in the meantime?`

    // Save agent message
    await prisma.aiMessage.create({
      data: { conversationId: conv.id, role: 'AGENT', content: greeting },
    })

    // Send warm message to lead
    await sendWhatsAppMessage(normalized, greeting, '')

    console.log('[WebsiteLead] Sarah texted', normalized, 'from website popup')

    // FIX 2 — Alert staff immediately. Template-first (bypasses the 24h
    // session window), freeform only if the template itself fails to send —
    // same pattern as escalation.ts's notifyJulian().
    const staffNumber = process.env.STAFF_WHATSAPP_NUMBER || '+256394836298'
    const staffAlert = `🔔 New Lead from Website\nName: ${name}\nPhone: ${normalized}\nReply to them directly on WhatsApp if they left a number, or call them back.`
    const templateName = process.env.WA_TEMPLATE_STAFF_ALERT_NAME
    ;(async () => {
      let sent = false
      if (templateName) {
        try {
          await sendWhatsAppTemplate(staffNumber, templateName, [name, normalized, 'New lead enquiry submitted on the website'])
          sent = true
        } catch (e: any) {
          console.warn('[WebsiteLead] Template failed, falling back to freeform:', e?.message)
        }
      }
      if (!sent) {
        await sendWhatsAppMessage(staffNumber, staffAlert, '').catch((e: any) =>
          console.error('[WebsiteLead] Staff alert failed:', e?.message)
        )
      }
    })()

  } catch (err: any) {
    console.error('[WebsiteLead] Error:', err?.message || JSON.stringify(err) || 'unknown error')
  }
})

export default router
