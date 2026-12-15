import { requireLegacyContactWebhook } from '../middleware/legacy-contact-webhook'
import { trackProviderUsage } from '../lib/track-provider-usage'
import { Router } from 'express'
import OpenAI from 'openai'
import { execFileSync } from 'child_process'
import * as fs from 'fs'
import { requireAuth } from '../middleware/auth'
import { sendWhatsAppMessage } from '../ai-suite/whatsapp/whatsapp.service'
import { enqueueMessage } from '../ai-suite/whatsapp/message-buffer'
import { handleStaffReply, STAFF_NUMBER, type AlertMeta } from '../ai-suite/whatsapp/staff-relay.service'
import { handleInboundCall, triggerOutboundCall, handleRecordingComplete } from '../services/agent/channels/voice-channel'
import { runAgent } from '../services/agent/unified-agent'
// import { runReminderJob, runFollowupJob, runDebtJob, processQueue } from '../services/agent/scheduler' // disabled
import { prisma } from '../lib/prisma'
import { normalizePhone, phoneVariants } from '../utils/phone'

const router = Router()
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

// ════════════════════════════════════════════
// WHATSAPP
// ════════════════════════════════════════════

// POST /agent/whatsapp/webhook — Africa's Talking webhook (legacy/dormant;
// the active WhatsApp architecture is Meta/WhatsApp Business Cloud, see
// ai-suite/whatsapp/whatsapp.routes.ts. Legacy callbacks require a dedicated secret.
router.post('/whatsapp/webhook', requireLegacyContactWebhook, async (req, res) => {
  try {
    res.status(200).json({ received: true })
    const body      = req.body

    // ── Template approval/rejection webhooks from AT ─────────────────────────
    if (body.templateId && body.templateStatus && !body.from) {
      console.log(`[AT Template] Status update: ${body.templateId} → ${body.templateStatus} (${body.templateName || 'unknown name'})`)
      return
    }

    // ── Delivery receipts (READ/DELIVERED) — save to DB ─────────────────────
    if (body.status && !body.from && !body.data?.from) {
      const recipientPhone = body.phoneNumber || body.to || body.data?.phoneNumber
      const status = (body.status as string).toLowerCase()
      if (recipientPhone && ['sent', 'delivered', 'read', 'failed'].includes(status)) {
        try {
          const normPhone = normalizePhone(String(recipientPhone))
          const [recent, recentBotLog] = await Promise.all([
            prisma.aiScheduledMessage.findFirst({
              where: { patient: { phone: { in: phoneVariants(normPhone) } }, sent: true },
              orderBy: { createdAt: 'desc' },
            }),
            prisma.botMessageLog.findFirst({
              where: { recipientPhone: { in: phoneVariants(normPhone) } },
              orderBy: { sentAt: 'desc' },
            }),
          ])
          if (recent) {
            await prisma.aiScheduledMessage.update({ where: { id: recent.id }, data: { deliveryStatus: status } })
          }
          if (recentBotLog) {
            await prisma.botMessageLog.update({ where: { id: recentBotLog.id }, data: { deliveryStatus: status } })
          }
          if (recent || recentBotLog) {
            console.log(`[AT] Delivery status saved: ${status} for ${normPhone}`)
          }
        } catch (e: any) {
          console.error('[AT] Delivery status save error:', e.message)
        }
      } else {
        console.log('[AT] Delivery receipt (no phone):', body.status, body.messageId || '')
      }
      return
    }

    const rawFrom   = body.from    || body.data?.from    || body.phoneNumber
    const rawText   = body.text    || body.data?.text    || body.body?.message || body.message
    const mediaType = body.messageType || body.data?.messageType || ''

    // Never log the full raw payload — it carries patient message content,
    // phone numbers, and names. A structural summary is enough to debug
    // delivery/routing issues without writing patient data to application logs.
    console.log(`[AT Webhook] Received: hasFrom=${!!rawFrom} hasText=${!!rawText} messageType=${mediaType || 'none'}`)
    // gatewayId is the actual Meta wamid — use it for dedup so AT and Cloud API
    // webhooks for the same message collapse to one processing call in the buffer.
    const msgId     = body.gatewayId || body.id || body.messageId || body.data?.id || ''

    // Neutral fallbacks — used only when AI media processing fails
    const MEDIA_DESCRIPTIONS: Record<string, string> = {
      Image:    '[Patient sent an image]',
      Audio:    '[Patient sent a voice note]',
      Video:    '[Patient sent a video]',
      Document: '[Patient sent a document]',
      Sticker:  '[Patient sent a sticker]',
    }
    let text = rawText || MEDIA_DESCRIPTIONS[mediaType] || ''

    // ── Audio / Voice note → OGG→MP3 via FFmpeg → OpenAI Whisper transcription ─
    if (mediaType === 'Audio' || mediaType === 'Voice') {
      console.log('[Sarah Media]', mediaType, 'from', rawFrom)
      const audioUrl = body.body?.url || body.url || body.mediaUrl || body.audioUrl
      console.log('[AT Audio] URL resolved:', audioUrl)
      if (audioUrl) {
        try {
          const dlRes = await fetch(audioUrl)
          console.log('[AT Audio] Download status:', dlRes.status, dlRes.statusText)
          console.log('[AT Audio] Content-Type:', dlRes.headers.get('content-type'))
          console.log('[AT Audio] Content-Length:', dlRes.headers.get('content-length'))

          const audioBuffer = await dlRes.arrayBuffer()
          console.log('[AT Audio] Buffer size bytes:', audioBuffer.byteLength)

          const ts      = Date.now()
          const oggPath = `/tmp/voice-${ts}.ogg`
          const mp3Path = `/tmp/voice-${ts}.mp3`
          try {
            fs.writeFileSync(oggPath, Buffer.from(audioBuffer))
            console.log('[AT Audio] Wrote OGG file:', oggPath)

            execFileSync('ffmpeg', ['-y', '-i', oggPath, mp3Path], { stdio: 'ignore' })
            console.log('[AT Audio] FFmpeg conversion complete, reading MP3')

            const mp3Buffer = fs.readFileSync(mp3Path)
            console.log('[AT Audio] MP3 size bytes:', mp3Buffer.length)

            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const FormData   = require('form-data')
            const formData   = new FormData()
            formData.append('file', mp3Buffer, { filename: 'voice.mp3', contentType: 'audio/mpeg' })
            formData.append('model', 'whisper-1')
            formData.append('language', 'en')

            const whisperRes  = await trackProviderUsage({ provider: 'openai', model: 'whisper-1', workload: 'TRANSCRIPTION', channel: 'WHATSAPP' }, () => fetch('https://api.openai.com/v1/audio/transcriptions', {
              method:  'POST',
              headers: {
                'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
                ...formData.getHeaders(),
              },
              body: formData,
            }))
            console.log('[Whisper] Response status:', whisperRes.status)
            const whisperData = await whisperRes.json() as { text?: string; error?: { message: string } }
            if (whisperData.error) console.error('[Whisper] API error:', whisperData.error.message)

            const transcript = whisperData.text?.trim()
            if (transcript) {
              console.log('[Whisper] AT transcribed:', transcript.slice(0, 80))
              text = `[Voice note transcribed]: ${transcript}`
            }
          } finally {
            try { fs.unlinkSync(oggPath) } catch {}
            try { fs.unlinkSync(mp3Path) } catch {}
          }
        } catch (err: any) {
          console.error('[AT Audio] FULL ERROR:', err)
          console.error('[AT Audio] Error stack:', err?.stack)
          console.error('[Whisper] AT transcription failed:', err?.message || err)
        }
      }
    }

    // ── Image → OpenAI vision → inline display + description for Sarah ─────────
    if (mediaType === 'Image') {
      const imageUrl = body.body?.url || body.url || body.mediaUrl || body.imageUrl
      console.log('[Sarah Media]', 'Image', 'from', rawFrom)
      if (imageUrl) {
        try {
          const dlRes    = await fetch(imageUrl)
          const imgBuf   = await dlRes.arrayBuffer()
          const base64   = Buffer.from(imgBuf).toString('base64')
          const ct       = dlRes.headers.get('content-type') || 'image/jpeg'
          const mimeType = ct.startsWith('image/') ? ct.split(';')[0].trim() : 'image/jpeg'

          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const visionRes: any = await trackProviderUsage({ workload: 'INBOUND_MEDIA', channel: 'WHATSAPP', model: 'gpt-5.6-luna' }, () => openai.responses.create({
            model: 'gpt-5.6-luna',
            input: [{
              role: 'user',
              content: [
                { type: 'input_text', text: 'Describe what you see in this image in one or two plain sentences, focusing on any visible medical or dental concerns.' },
                { type: 'input_image', image_url: `data:${mimeType};base64,${base64}`, detail: 'auto' },
              ],
            }],
            max_output_tokens: 200,
          }))
          const description = (visionRes.output_text ?? '').trim() || null
          if (description) {
            console.log('[OpenAI Vision] AT image described:', description.slice(0, 80))
            // Store base64 for inbox display + vision text for Sarah
            text = `__MEDIA_IMAGE__:data:${mimeType};base64,${base64}__VISION__${description}`
          }
        } catch (err: any) {
          console.error('[OpenAI Vision] AT image processing failed:', err?.message || err)
        }
      }
    }

    if (!rawFrom || !text) {
      console.warn(`[WHATSAPP WEBHOOK] Missing from or text — hasFrom=${!!rawFrom} hasText=${!!text} messageType=${mediaType || 'none'}`)
      return
    }
    // Normalise AT phone (e.g. "256741087667") to E.164 (+256741087667)
    const from = normalizePhone(String(rawFrom))

    // ── Staff routing: AT has no reply-context IDs — find ALL unresolved alerts
    // within 4 hours. Multiple open alerts → ask staff to specify; exactly one → route.
    if (from === STAFF_NUMBER) {
      const openAlerts = await prisma.aiMessage.findMany({
        where: {
          role:      'SYSTEM',
          content:   { contains: 'STAFF_ALERTED' },
          NOT:       { content: { contains: '(RESOLVED)' } },
          metadata:  { not: null },
          createdAt: { gte: new Date(Date.now() - 4 * 60 * 60 * 1000) },
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      })

      if (openAlerts.length === 0) {
        await sendWhatsAppMessage(STAFF_NUMBER, `Hi! No active patient alerts right now. A new alert will come through as soon as a patient flags a concern 😊`)
      } else if (openAlerts.length > 1) {
        // Multiple open alerts — too ambiguous to guess which patient; ask staff to clarify
        const list = openAlerts.map(a => {
          try {
            const m = JSON.parse(a.metadata!) as AlertMeta
            return `• ${m.patientName || m.patientPhone} — "${(m.concernSummary ?? '').slice(0, 50)}"`
          } catch { return null }
        }).filter(Boolean).join('\n')
        await sendWhatsAppMessage(STAFF_NUMBER, `I have ${openAlerts.length} open patient alerts:\n${list}\n\nWhich patient is this about? Reply with their name or concern and I'll handle it 😊`)
      } else {
        // Exactly one unresolved alert — safe to route
        const alert = openAlerts[0]
        try {
          const meta = JSON.parse(alert.metadata!) as AlertMeta
          console.log(`[AT StaffRelay] Routing staff message → conv ${alert.conversationId}`)
          const result = await handleStaffReply(alert.conversationId, text, meta)
          if (result === 'BOOKED' || result === 'RELAYED') {
            await prisma.aiMessage.update({
              where: { id: alert.id },
              data:  { content: 'STAFF_ALERTED: clinical concern (RESOLVED)' },
            })
          }
        } catch (err: any) {
          console.error('[AT StaffRelay] handleStaffReply error:', err.message)
        }
      }
      return
    }

    // Route through the same buffer as the Cloud API webhook so wamid-level
    // dedup fires when both AT and Cloud API deliver the same message.
    enqueueMessage(from, text, msgId)
  } catch (err: any) {
    console.error('[WEBHOOK] WhatsApp error:', err.message)
  }
})

// ════════════════════════════════════════════
// VOICE
// ════════════════════════════════════════════

// POST /agent/voice/inbound — Africa's Talking voice webhook
router.post('/voice/inbound', requireLegacyContactWebhook, async (req, res) => {
  try {
    const { callerNumber, sessionId, isActive } = req.body
    const phone = callerNumber || req.body.from || '+256000000000'

    if (isActive === '0') {
      // Call ended
      res.status(200).send('<Response></Response>')
      return
    }

    const text = await handleInboundCall(phone)
    // Return Africa's Talking call response XML
    res.set('Content-Type', 'text/xml')
    res.send(`<Response><Say voice="en-US" playBeep="false">${escapeXml(text)}</Say></Response>`)
  } catch (err: any) {
    console.error('[VOICE] Inbound error:', err.message)
    res.set('Content-Type', 'text/xml')
    res.send('<Response><Say>Thank you for calling Code Clinic. Please hold while we connect you with our team.</Say></Response>')
  }
})

// POST /agent/voice/outbound/trigger — manually trigger an outbound call
router.post('/voice/outbound/trigger', requireAuth, async (req, res) => {
  try {
    const { queue_id } = req.body
    if (!queue_id) return res.status(400).json({ error: 'queue_id required' })
    await triggerOutboundCall(queue_id)
    res.json({ success: true, message: 'Outbound call triggered' })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /agent/voice/recording-complete — Africa's Talking recording webhook
router.post('/voice/recording-complete', requireLegacyContactWebhook, async (req, res) => {
  try {
    res.status(200).json({ received: true })
    const { recordingUrl, sessionId, durationInSeconds } = req.body
    if (recordingUrl && sessionId) {
      await handleRecordingComplete(recordingUrl, sessionId, durationInSeconds ? parseInt(durationInSeconds) : undefined)
    }
  } catch (err: any) {
    console.error('[VOICE] Recording webhook error:', err.message)
  }
})

// ════════════════════════════════════════════
// OUTBOUND QUEUE
// ════════════════════════════════════════════

// GET /agent/queue
router.get('/queue', requireAuth, async (req, res) => {
  try {
    const { status, mode, limit = '50', offset = '0' } = req.query
    const where: any = {}
    if (status) where.status = status
    if (mode) where.agentMode = mode

    const [items, total] = await Promise.all([
      prisma.outboundQueue.findMany({
        where,
        include: { patient: { select: { firstName: true, lastName: true, phone: true } } },
        orderBy: { scheduledFor: 'asc' },
        take: parseInt(limit as string),
        skip: parseInt(offset as string),
      }),
      prisma.outboundQueue.count({ where }),
    ])
    res.json({ items, total })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /agent/queue — add to queue manually
router.post('/queue', requireAuth, async (req, res) => {
  try {
    const { patient_id, phone_number, agent_mode, reason, appointment_id, scheduled_for } = req.body
    if (!patient_id || !phone_number || !agent_mode || !reason) {
      return res.status(400).json({ error: 'patient_id, phone_number, agent_mode, reason required' })
    }
    const item = await prisma.outboundQueue.create({
      data: {
        patientId:     patient_id,
        phoneNumber:   phone_number,
        agentMode:     agent_mode,
        reason,
        appointmentId: appointment_id,
        scheduledFor:  scheduled_for ? new Date(scheduled_for) : new Date(),
        status:        'PENDING',
      },
    })
    res.json({ success: true, item })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// PUT /agent/queue/:id/status
router.put('/queue/:id/status', requireAuth, async (req, res) => {
  try {
    const { status, outcome } = req.body
    const item = await prisma.outboundQueue.update({
      where: { id: req.params.id },
      data: { status, outcome },
    })
    res.json({ success: true, item })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ════════════════════════════════════════════
// AGENT MEMORY
// ════════════════════════════════════════════

// GET /agent/memory/:patient_id
router.get('/memory/:patient_id', requireAuth, async (req, res) => {
  try {
    const memory = await prisma.agentMemory.findMany({
      where: { patientId: req.params.patient_id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({ memory })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ════════════════════════════════════════════
// ESCALATIONS
// ════════════════════════════════════════════

// GET /agent/escalations — list with patient name, status filter
router.get('/escalations', requireAuth, async (req, res) => {
  try {
    const { status } = req.query
    const where: any = {}
    if (status && status !== 'all') where.status = String(status).toUpperCase()

    const rows = await prisma.escalation.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 200,
    })

    const patientIds = [...new Set(rows.map(r => r.patientId).filter(Boolean))] as string[]
    const patients   = patientIds.length
      ? await prisma.patient.findMany({
          where: { id: { in: patientIds } },
          select: { id: true, firstName: true, lastName: true },
        })
      : []
    const patMap = Object.fromEntries(patients.map(p => [p.id, p]))

    res.json(rows.map(r => ({
      ...r,
      patientName: r.patientId && patMap[r.patientId]
        ? `${patMap[r.patientId].firstName} ${patMap[r.patientId].lastName}`
        : null,
    })))
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /agent/escalations/:id/resolve
router.post('/escalations/:id/resolve', requireAuth, async (req, res) => {
  try {
    const user    = (req as any).user
    const updated = await prisma.escalation.update({
      where: { id: req.params.id },
      data:  { status: 'RESOLVED', handledBy: user?.email || user?.id || 'admin', handledAt: new Date() },
    })
    res.json(updated)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /agent/escalations/:id/message — send WhatsApp to patient or staff
router.post('/escalations/:id/message', requireAuth, async (req, res) => {
  try {
    const { to, message } = req.body as { to: string; message: string }
    if (!to || !message?.trim()) return res.status(400).json({ error: 'to and message required' })

    const esc = await prisma.escalation.findUnique({ where: { id: req.params.id } })
    if (!esc) return res.status(404).json({ error: 'Escalation not found' })

    const toPhone = to === 'patient' ? esc.phoneNumber
                  : to === 'julian'  ? (process.env.STAFF_WHATSAPP_NUMBER || '+256394836298')
                  : to

    await sendWhatsAppMessage(toPhone, message.trim())
    res.json({ success: true, sentTo: toPhone })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ════════════════════════════════════════════
// AGENT CONFIG
// ════════════════════════════════════════════

// GET /agent/config
router.get('/config', requireAuth, async (req, res) => {
  try {
    const configs = await prisma.agentConfig.findMany({
      orderBy: { responsibility: 'asc' },
    })
    res.json({ configs })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// PUT /agent/config/:responsibility
router.put('/config/:responsibility', requireAuth, async (req, res) => {
  try {
    const role = req.user!.role
    // Receptionists can only toggle isActive — full edit requires ADMIN
    if (!['ADMIN', 'RECEPTIONIST'].includes(role)) {
      return res.status(403).json({ error: 'Access denied' })
    }
    if (role === 'RECEPTIONIST' && (req.body.system_prompt || req.body.schedule_cron || req.body.max_attempts)) {
      return res.status(403).json({ error: 'Receptionists can only toggle agent active status' })
    }
    const { is_active, system_prompt, schedule_cron, max_attempts } = req.body
    const user = req.user!

    // Load current config (or create new)
    let config = await prisma.agentConfig.findUnique({
      where: { responsibility: req.params.responsibility },
    })

    const history = config ? JSON.parse(config.promptHistory) : []
    if (system_prompt && config?.systemPrompt !== system_prompt) {
      history.push({
        version:     (config?.promptVersion || 0) + 1,
        prompt:      config?.systemPrompt || '',
        activatedAt: new Date().toISOString(),
        activatedBy: `${user.firstName} ${user.lastName}`,
      })
    }

    config = await prisma.agentConfig.upsert({
      where: { responsibility: req.params.responsibility },
      create: {
        responsibility: req.params.responsibility,
        isActive:       is_active ?? false,
        systemPrompt:   system_prompt || '',
        promptHistory:  JSON.stringify(history),
        scheduleCron:   schedule_cron,
        maxAttempts:    max_attempts || 3,
        updatedBy:      user.id,
      },
      update: {
        isActive:      is_active !== undefined ? is_active : undefined,
        systemPrompt:  system_prompt || undefined,
        promptVersion: { increment: system_prompt ? 1 : 0 },
        promptHistory: JSON.stringify(history),
        scheduleCron:  schedule_cron || undefined,
        maxAttempts:   max_attempts || undefined,
        updatedBy:     user.id,
      },
    })

    res.json({ success: true, config })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /agent/config/:responsibility/test — test with a message
router.post('/config/:responsibility/test', requireAuth, async (req, res) => {
  try {
    if (!['ADMIN', 'RECEPTIONIST'].includes(req.user!.role)) {
      return res.status(403).json({ error: 'Admin or receptionist access required' })
    }
    const { test_message, phone_number } = req.body
    const testPhone = phone_number || '+256700000000'

    const result = await runAgent({
      phoneNumber: testPhone,
      channel:     'WHATSAPP',
      direction:   'INBOUND',
      incomingMessage: test_message || 'Hello, I would like to book an appointment.',
    })

    res.json({ success: true, response: result.text, escalated: result.escalated })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ════════════════════════════════════════════
// ADMIN: Manual scheduler triggers
// ════════════════════════════════════════════

// POST /agent/scheduler/run — disabled (outboundQueue/agentMemory tables not in schema)
router.post('/scheduler/run', requireAuth, async (_req, res) => {
  res.status(503).json({ error: 'Voice/outbound scheduler is disabled. Use AI Suite scheduler instead.' })
})

// ── XML escape helper for AT voice responses ─────────────────

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export default router
