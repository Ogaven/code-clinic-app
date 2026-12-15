import { patientPhoneCandidates } from '../../utils/patient-integrity'
import { trackProviderUsage } from '../../lib/track-provider-usage'
import { Router, Request, Response } from 'express'
import OpenAI from 'openai'
import { executeAgentOpenAiResponse } from '../agent/agent.service'
import * as fs from 'fs'
import { randomUUID } from 'crypto'
import { isR2Configured, uploadFile } from '../../services/storage/r2'
import { processInbound, sendWhatsAppMessage } from './whatsapp.service'
import { isDeliveryStatus, recordWhatsAppStatus, sendTrackedWhatsAppReply } from './delivery-status'
import { enqueueMessage } from './message-buffer'
import { handleStaffReply, STAFF_NUMBER, type AlertMeta } from './staff-relay.service'
import { isAgentEnabled } from '../takeover/takeover.service'
import { prisma } from '../../lib/prisma'
import { sendPushToUser } from '../../services/push.service'
import { checkMetaWebhookSignature } from '../../lib/webhook-signature'
import { captureReviewRatingReply } from '../../crm-automation/review-request.service'

const router = Router()
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

// ── Provider-health safeguard: "your WhatsApp alerts are not being delivered" ──
// Fires when Meta's delivery-status webhook reports a failed send to the staff
// number, for ANY reason (billing, 24h window, bad number, outage). Uses two
// channels that don't share a failure mode with WhatsApp itself: an in-app
// notification (free, no external dependency) and a push notification (free,
// VAPID-based). Also makes a best-effort real SMS attempt.
//
// Audience + type: ADMIN only, type 'PROVIDER_HEALTH' (not 'SYSTEM'/reception).
// This used to go to every RECEPTIONIST too under the generic 'SYSTEM' type,
// which meant Meta infrastructure noise sat in the exact same bell/feed
// reception staff use for real patient escalations — repeated billing
// failures could crowd those out. Only admins can actually act on a Meta
// billing/eligibility problem (see meta-billing.service.ts, the linked
// /ai-suite/analytics page is gated `isAdmin`), so only admins need to be
// paged for it; reception's feed is now unaffected by this entirely.
//
// Dedup: keyed per Meta error CODE, not a single global cooldown. A 131042
// (billing) and a later 131047 (re-engagement window) are different incidents
// an admin needs to know about separately — collapsing them under one
// constant title (an even older behavior) meant the second, genuinely
// different, error silently never got surfaced if it arrived inside the
// first one's cooldown window.
//
// Incident state, not a rolling cooldown: an unresolved #131047 (or any
// other code) used to keep re-alerting every 30 minutes for as long as Meta
// kept redelivering the same failure — a real recurring incident. The real
// "is this incident still open" signal is whether any admin still has an
// UNREAD notification for this exact title (reusing Notification.isRead,
// no migration, no separate incident table): as long as one does, the
// incident is already visible and known, so no new alert fires. The moment
// every admin has read/cleared it, a fresh failure for the same code is
// treated as a genuinely NEW incident (which it is) and alerts again. This
// DB check survives a process restart, unlike a purely in-memory cooldown.
// The in-memory map is kept only as a short same-process debounce, to
// collapse Meta's rapid-fire webhook retries (which can land milliseconds
// apart) into one DB round trip — it is not the dedup authority.
const lastDeliveryFailureAlertAtByCode = new Map<number | 'unknown', number>()
const DELIVERY_FAILURE_DEBOUNCE_MS = 60 * 1000
const DELIVERY_FAILURE_ALERT_TITLE_BASE = '⚠️ Staff WhatsApp alerts are failing to deliver'
const PROVIDER_HEALTH_HREF = '/ai-suite/analytics'

function deliveryFailureAlertTitle(code?: number): string {
  return `${DELIVERY_FAILURE_ALERT_TITLE_BASE} (#${code ?? 'unknown'})`
}

export async function notifyStaffOfDeliveryFailure(code?: number, message?: string, details?: string): Promise<void> {
  const codeKey = code ?? 'unknown'
  const now = Date.now()
  const lastAt = lastDeliveryFailureAlertAtByCode.get(codeKey) ?? 0
  if (now - lastAt < DELIVERY_FAILURE_DEBOUNCE_MS) return
  lastDeliveryFailureAlertAtByCode.set(codeKey, now)

  const title = deliveryFailureAlertTitle(code)
  const stillOpen = await prisma.notification.findFirst({
    where: { type: 'PROVIDER_HEALTH', title, isRead: false },
    select: { id: true },
  }).catch(() => null)
  if (stillOpen) return

  const body = `Meta error #${code ?? '?'}: ${message ?? 'unknown'}${details ? ` — ${details}` : ''}. ` +
    `Clinical concern / escalation alerts may not be reaching this WhatsApp number right now — check WhatsApp Health in AI Suite Analytics.`

  try {
    const admins = await prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } })
    await Promise.all(admins.map(async u => {
      await prisma.notification.create({
        data: { userId: u.id, type: 'PROVIDER_HEALTH', title, body, href: PROVIDER_HEALTH_HREF },
      }).catch(() => {})
      sendPushToUser(u.id, { title, body, url: PROVIDER_HEALTH_HREF }).catch(() => {})
    }))
  } catch (e: any) {
    console.error('[WhatsApp] notifyStaffOfDeliveryFailure notification error:', e.message)
  }

  try {
    const { sendStaffSMS } = await import('../sms/sms.service')
    await sendStaffSMS(STAFF_NUMBER, `Code Clinic: ${title}. ${body}`)
  } catch (e: any) {
    console.error('[WhatsApp] notifyStaffOfDeliveryFailure SMS fallback error:', e.message)
  }
}

// ── Persist a real Meta delivery failure (extracted for direct unit testing) ─────
export interface DeliveryFailureParams {
  wamid: string | null
  wabaId: string | null
  phoneNumberId: string | null
  recipientId: string | null
  code: number
  title: string
  message: string | null
  details: string | null
  timestamp: string | undefined
}

export async function persistDeliveryFailure(params: DeliveryFailureParams, db: Pick<typeof prisma, 'metaDeliveryFailure'> = prisma): Promise<void> {
  const timestamp = Number(params.timestamp)
  const occurredAt = params.timestamp && Number.isFinite(timestamp) ? new Date(timestamp * 1000) : new Date()
  await db.metaDeliveryFailure.create({
    data: {
      wamid:         params.wamid,
      wabaId:        params.wabaId,
      phoneNumberId: params.phoneNumberId,
      recipientId:   params.recipientId,
      code:          params.code,
      title:         params.title,
      message:       params.message,
      details:       params.details,
      occurredAt:    occurredAt,
    },
  })
}

// ── Log conversation + send reply without going through full processInbound ──────
async function sendDirectReply(from: string, inboundText: string, reply: string, wamid: string): Promise<void> {
  // Normalize to E.164 — webhook delivers without '+', must match processInbound's convention
  if (!from.startsWith('+')) from = `+${from}`
  try {
    const candidates = await patientPhoneCandidates(prisma, from)
    if (candidates.length > 1 || (candidates.length === 1 && !candidates[0].isActive)) {
      await processInbound(from, inboundText, wamid)
      return
    }
    const patient = candidates[0] ?? null
    let conv = await prisma.aiConversation.findFirst({
      where: { phoneNumber: from, patientId: patient?.id ?? null, channel: 'WHATSAPP', status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
    })
    if (!conv) {
      conv = await prisma.aiConversation.create({
        data: { patientId: patient?.id ?? null, channel: 'WHATSAPP', phoneNumber: from, status: 'ACTIVE', agentEnabled: true },
      })
    }
    const agentOn = await isAgentEnabled(conv.id)
    if (!agentOn) return
    await prisma.aiMessage.create({ data: { conversationId: conv.id, role: 'USER', content: inboundText } })
    const outgoing = await prisma.aiMessage.create({ data: { conversationId: conv.id, role: 'AGENT', content: reply } })
    // logToConversation=false: already logged explicitly above — sendWhatsAppMessage's
    // default logging would otherwise double-write this same reply to ai_messages.
    await sendTrackedWhatsAppReply(outgoing.id, () => sendWhatsAppMessage(from, reply, wamid, false))
  } catch (err: any) {
    console.error('[WhatsApp] sendDirectReply error:', err.message)
  }
}

// ── Download a WhatsApp media file via Meta Graph API ────────────────────────────
async function downloadWhatsAppMedia(mediaId: string): Promise<{ buffer: ArrayBuffer; mimeType: string } | null> {
  try {
    const metaRes = await fetch(
      `https://graph.facebook.com/v19.0/${mediaId}`,
      { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` } }
    )
    const meta = await metaRes.json() as { url?: string; mime_type?: string }
    if (!meta.url) return null
    const fileRes = await fetch(meta.url, {
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` }
    })
    const buffer = await fileRes.arrayBuffer()
    return { buffer, mimeType: meta.mime_type || 'application/octet-stream' }
  } catch { return null }
}

// ── GET /ai-suite/webhook — Meta webhook verification ────────────────────────────
router.get('/webhook', (req, res) => {
  const mode      = req.query['hub.mode']
  const token     = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']

  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log('[WhatsApp] Webhook verified')
    res.status(200).send(challenge)
  } else {
    console.warn('[WhatsApp] Webhook verification failed', { mode, token })
    res.sendStatus(403)
  }
})

// ── POST /ai-suite/webhook — inbound messages from Meta ──────────────────────────
router.post('/webhook', async (req: Request, res: Response) => {
  // See lib/webhook-signature.ts — rejects only once a real app secret is
  // configured. No dedicated WHATSAPP_APP_SECRET exists, but Meta signs
  // every webhook delivery (Messenger, WhatsApp, Instagram) for an App with
  // that single App's one App Secret — confirmed via a read-only
  // /debug_token check that WHATSAPP_TOKEN belongs to the exact same App ID
  // as the already-configured FACEBOOK_APP_SECRET (used successfully by the
  // Facebook/Instagram webhooks below), so it's reused here rather than
  // requiring a second, redundant copy of the same value under a new name.
  const signature = checkMetaWebhookSignature(req, ['WHATSAPP_APP_SECRET', 'FACEBOOK_APP_SECRET', 'META_APP_SECRET'], 'WhatsApp')
  if (signature === 'REJECTED') {
    res.sendStatus(403)
    return
  }

  // Temporary Harvest integration-test router. Only payloads addressed to the
  // explicit Harvest test phone-number ID leave Code Clinic. Everything else
  // continues through the existing Sarah workflow unchanged.
  const HARVEST_TEST_PHONE_NUMBER_ID = '1163288503545718'
  const HARVEST_WEBHOOK_URL = 'https://mobtembgohezxasqwjtg.supabase.co/functions/v1/whatsapp-webhook'
  const incomingPhoneNumberIds = (req.body?.entry ?? []).flatMap((entry: any) =>
    (entry?.changes ?? []).map((change: any) => String(change?.value?.metadata?.phone_number_id ?? ''))
  ).filter(Boolean)
  const isHarvestTestTraffic = incomingPhoneNumberIds.length > 0 &&
    incomingPhoneNumberIds.every((id: string) => id === HARVEST_TEST_PHONE_NUMBER_ID)

  if (isHarvestTestTraffic) {
    try {
      // Code Clinic has already authenticated the original Meta request above.
      // Forward the exact original bytes instead of re-serializing JSON, because
      // X-Hub-Signature-256 is computed over those literal bytes.
      const rawBody = (req as Request & { rawBody?: Buffer }).rawBody
      if (!rawBody) {
        console.error('[WhatsApp][HarvestRouter] Missing raw request body; refusing to forward')
        res.sendStatus(500)
        return
      }
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      const signature = req.get('x-hub-signature-256')
      if (signature) headers['x-hub-signature-256'] = signature
      const forwarded = await fetch(HARVEST_WEBHOOK_URL, {
        method: 'POST',
        headers,
        body: rawBody,
      })
      if (!forwarded.ok) console.error('[WhatsApp][HarvestRouter] Harvest webhook rejected payload', forwarded.status)
    } catch (err: any) {
      // Log transport diagnostics only. Never log request bodies, signatures,
      // phone numbers, message text, or other WhatsApp payload data here.
      const cause = err?.cause
      console.error('[WhatsApp][HarvestRouter] Forwarding failed', {
        name: err?.name ?? 'unknown',
        message: err?.message ?? 'unknown error',
        causeCode: cause?.code ?? null,
        causeErrno: cause?.errno ?? null,
        causeSyscall: cause?.syscall ?? null,
      })
    }
    res.sendStatus(200)
    return
  }
  // Never log the full raw payload — it carries patient message content,
  // phone numbers, and names. A structural summary is enough to debug
  // delivery/routing issues without writing patient data to application logs.
  const bodyForLog = req.body as WhatsAppWebhookPayload
  const entryCount = bodyForLog?.entry?.length ?? 0
  const messageCount = (bodyForLog?.entry ?? []).reduce((n, e) => n + (e.changes ?? []).reduce((m, c) => m + (c.value?.messages?.length ?? 0), 0), 0)
  const statusCount = (bodyForLog?.entry ?? []).reduce((n, e) => n + (e.changes ?? []).reduce((m, c) => m + (c.value?.statuses?.length ?? 0), 0), 0)
  console.log(`[WEBHOOK RECEIVED] object=${bodyForLog?.object} entries=${entryCount} messages=${messageCount} statuses=${statusCount}`)

  if (statusCount && signature !== 'OK') {
    res.sendStatus(503)
    return
  }

  // Persist status evidence before acknowledging so Meta can retry a failed DB write.
  try {
    if (bodyForLog?.object === 'whatsapp_business_account') {
      for (const entry of bodyForLog.entry ?? []) {
        for (const change of entry.changes ?? []) {
          for (const receipt of change.value?.statuses ?? []) {
            if (!receipt.id || !isDeliveryStatus(receipt.status)) continue
            const error = receipt.status === 'failed' ? receipt.errors?.[0] : undefined
            const failure = error?.code ? {
              wamid: receipt.id,
              wabaId: entry.id ?? null,
              phoneNumberId: change.value?.metadata?.phone_number_id ?? null,
              recipientId: receipt.recipient_id ?? null,
              code: error.code,
              title: error.title ?? error.message ?? 'Unknown error',
              message: error.message ?? null,
              details: error.error_data?.details ?? null,
              timestamp: receipt.timestamp,
            } : null
            const inserted = await recordWhatsAppStatus(receipt.id, receipt.status, error?.code ?? null,
              failure ? tx => persistDeliveryFailure(failure, tx) : undefined)
            if (inserted && receipt.status === 'failed') {
              const recipientDigits = receipt.recipient_id?.replace(/\D/g, '')
              if (recipientDigits && recipientDigits === STAFF_NUMBER.replace(/\D/g, '')) {
                void notifyStaffOfDeliveryFailure(error?.code, error?.message ?? error?.title, error?.error_data?.details)
              }
            }
          }
        }
      }
    }
  } catch {
    console.error('[WhatsApp] Could not persist delivery receipts')
    res.sendStatus(503)
    return
  }
  res.sendStatus(200)

  try {
    const body = req.body as WhatsAppWebhookPayload

    if (body.object !== 'whatsapp_business_account') return

    for (const entry of body.entry ?? []) {
      for (const change of entry.changes ?? []) {
        const messages      = change.value?.messages
        const waDisplayName = change.value?.contacts?.[0]?.profile?.name ?? null
        const phoneNumberId = change.value?.metadata?.phone_number_id as string | undefined

        if (!messages?.length) continue

        const seenFroms = new Set<string>()
        for (const msg of messages) {
          const from = msg.from
          seenFroms.add(from)

          // ── Text messages → normal Sarah flow ──────────────────────────────
          if (msg.type === 'text') {
            const text = msg.text?.body ?? ''
            if (!text) continue

            // Staff messages — route to relay handler or send staff-mode ack
            // Meta sends numbers without leading '+', so match both formats
            if (from === STAFF_NUMBER || from === STAFF_NUMBER.replace(/^\+/, '')) {
              // 1. Try exact context.id match (Meta threaded reply) — always unambiguous
              if (msg.context?.id) {
                const exactAlert = await prisma.aiMessage.findFirst({
                  where: {
                    role:     'SYSTEM',
                    content:  { contains: 'STAFF_ALERTED' },
                    NOT:      { content: { contains: '(RESOLVED)' } },
                    metadata: { contains: msg.context.id },
                  },
                })
                if (exactAlert?.metadata) {
                  try {
                    const meta = JSON.parse(exactAlert.metadata) as AlertMeta
                    console.log(`[StaffRelay] Exact match → conv ${exactAlert.conversationId}`)
                    const result = await handleStaffReply(exactAlert.conversationId, text, meta, msg.id)
                    if (result === 'BOOKED' || result === 'RELAYED') {
                      await prisma.aiMessage.update({
                        where: { id: exactAlert.id },
                        data:  { content: 'STAFF_ALERTED: clinical concern (RESOLVED)' },
                      })
                    }
                  } catch (err: any) {
                    console.error('[StaffRelay] handleStaffReply error:', err.message)
                  }
                  continue
                }
              }

              // 2. Fallback: find ALL unresolved alerts within 4 hours — never guess when ambiguous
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
                await sendWhatsAppMessage(STAFF_NUMBER, `Hi! No active patient alerts right now. A new alert will come through as soon as a patient flags a concern 😊`, msg.id)
              } else if (openAlerts.length > 1) {
                const list = openAlerts.map(a => {
                  try {
                    const m = JSON.parse(a.metadata!) as AlertMeta
                    return `• ${m.patientName || m.patientPhone} — "${(m.concernSummary ?? '').slice(0, 50)}"`
                  } catch { return null }
                }).filter(Boolean).join('\n')
                await sendWhatsAppMessage(STAFF_NUMBER, `I have ${openAlerts.length} open patient alerts:\n${list}\n\nWhich patient is this about? Reply with their name or concern and I'll handle it 😊`, msg.id)
              } else {
                const alert = openAlerts[0]
                try {
                  const meta = JSON.parse(alert.metadata!) as AlertMeta
                  console.log(`[StaffRelay] Single alert match → conv ${alert.conversationId}`)
                  const result = await handleStaffReply(alert.conversationId, text, meta, msg.id)
                  if (result === 'BOOKED' || result === 'RELAYED') {
                    await prisma.aiMessage.update({
                      where: { id: alert.id },
                      data:  { content: 'STAFF_ALERTED: clinical concern (RESOLVED)' },
                    })
                  }
                } catch (err: any) {
                  console.error('[StaffRelay] handleStaffReply error:', err.message)
                }
              }
              continue
            }

            // A bare 1-5 reply is feedback only when this patient has a recent,
            // actually-sent review request. Otherwise it continues through Sarah normally.
            const reviewReply = await captureReviewRatingReply(from, text)
            if (reviewReply) {
              await sendDirectReply(from, text, reviewReply, msg.id)
              continue
            }

            enqueueMessage(from, text, msg.id, phoneNumberId)
            continue
          }

          console.log('[Sarah Media]', msg.type, 'from', from)

          // ── Reaction → store as USER note, no agent reply ─────────────────────
          if (msg.type === 'reaction') {
            const emoji    = msg.reaction?.emoji ?? '👍'
            const normFrom = from.startsWith('+') ? from : `+${from}`
            const candidates = await patientPhoneCandidates(prisma, normFrom)
            if (candidates.length > 1 || candidates.some(candidate => !candidate.isActive)) {
              await processInbound(normFrom, `Reacted with ${emoji}`, msg.id)
              continue
            }
            const conv = await prisma.aiConversation.findFirst({
              where: { phoneNumber: normFrom, patientId: candidates[0]?.id ?? null, channel: 'WHATSAPP', status: 'ACTIVE' },
              orderBy: { createdAt: 'desc' },
            })
            if (conv) {
              prisma.aiMessage.create({
                data: { conversationId: conv.id, role: 'USER', content: `Reacted with ${emoji}`, wamid: msg.id },
              }).catch(() => {})
            }
            continue
          }

          // ── Sticker → fixed friendly reply ─────────────────────────────────
          if (msg.type === 'sticker') {
            await sendDirectReply(
              from,
              '[Patient sent a sticker]',
              '😄 Love the sticker! What can I help you with today?',
              msg.id,
            )
            continue
          }

          // ── Video → fixed reply ─────────────────────────────────────────────
          if (msg.type === 'video') {
            await sendDirectReply(
              from,
              '[Patient sent a video]',
              'I can see you sent a video! I am not able to play videos just yet, but if you send me a photo or describe what you are seeing I can help right away 😊',
              msg.id,
            )
            continue
          }

          // ── Audio / Voice note → Whisper transcription → Sarah flow ──────────
          if (msg.type === 'audio' && msg.audio?.id) {
            let handled = false
            let savedVoiceMetadata: string | undefined
            try {
              const media = await downloadWhatsAppMedia(msg.audio.id)
              if (media) {
                // Keep the original recording private. Never expose R2 keys to public clients.
                let voiceMetadata: string | undefined
                if (isR2Configured()) {
                  try {
                    const key = `ai-suite/whatsapp-voice/${randomUUID()}.ogg`
                    await uploadFile(Buffer.from(media.buffer), media.mimeType || 'audio/ogg', key)
                    voiceMetadata = JSON.stringify({ voiceNote: { storageKey: key, mimeType: media.mimeType || 'audio/ogg' } })
                    savedVoiceMetadata = voiceMetadata
                  } catch (storageErr) {
                    console.error('[WhatsApp] Voice note secure storage failed:', storageErr instanceof Error ? storageErr.message : 'unknown error')
                  }
                } else {
                  console.warn('[WhatsApp] Private R2 storage not configured; original voice note not retained')
                }
                const oggPath = `/tmp/voice-${randomUUID()}.ogg`
                try {
                  fs.writeFileSync(oggPath, Buffer.from(media.buffer))

                  const audioBlob = new Blob([fs.readFileSync(oggPath)], { type: 'audio/ogg' })
                  const formData  = new FormData()
                  formData.append('file', audioBlob, 'voice.ogg')
                  formData.append('model', 'whisper-1')
                  // Do not set a forced language or translate endpoint: preserve local-language speech.

                  const whisperRes    = await trackProviderUsage({ provider: 'openai', model: 'whisper-1', workload: 'TRANSCRIPTION', channel: 'WHATSAPP' }, () => fetch('https://api.openai.com/v1/audio/transcriptions', {
                    method:  'POST',
                    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
                    body:    formData,
                  }))
                  const result        = await whisperRes.json() as { text?: string; error?: unknown }
                  const transcription = typeof result.text === 'string' ? result.text.trim() : null

                  if (transcription) {
                    console.log('[Whisper] Transcription received; original audio retained when private storage is available')
                    enqueueMessage(from, `[Voice note]: ${transcription}`, msg.id, undefined, voiceMetadata)
                    handled = true
                  }
                } finally {
                  try { fs.unlinkSync(oggPath) } catch {}
                }
              }
            } catch (err) {
              console.warn('[Whisper] Transcription failed:', err)
            }

            if (!handled && savedVoiceMetadata) {
              enqueueMessage(from, '[Patient sent a voice note — transcription unavailable]', msg.id, undefined, savedVoiceMetadata)
              handled = true
            }
            if (!handled) {
              await sendDirectReply(
                from,
                '[Patient sent a voice note]',
                'I had trouble understanding your voice note. Could you type your message? 😊',
                msg.id,
              )
            }
            continue
          }

          // ── Image → OpenAI vision → Sarah's direct response ──────────────────
          if (msg.type === 'image' && msg.image?.id) {
            let handled = false
            try {
              const media = await downloadWhatsAppMedia(msg.image.id)
              if (media) {
                const base64   = Buffer.from(media.buffer).toString('base64')
                const mimeType = media.mimeType || 'image/jpeg'

                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const visionRes: any = await executeAgentOpenAiResponse(openai, {
                  model: 'gpt-5.6-luna',
                  input: [{
                    role: 'user',
                    content: [
                      { type: 'input_text', text: 'You are Sarah, a dental clinic assistant at Code Clinic in Kampala Uganda. A patient sent you an image. Look at it carefully. If it shows a dental concern (tooth pain, swelling, broken tooth, cavity, gum issue, etc), acknowledge what you see, show empathy, and suggest they book an appointment. If it is not dental related, respond warmly and ask how you can help. Keep response under 150 words, plain text, no markdown, no asterisks.' },
                      { type: 'input_image', image_url: `data:${mimeType};base64,${base64}`, detail: 'auto' },
                    ],
                  }],
                  max_output_tokens: 300,
                })

                const reply = (visionRes.output_text ?? '').trim() || null
                if (reply) {
                  console.log('[OpenAI Vision] replied:', reply.slice(0, 80))
                  await sendDirectReply(from, '[Patient sent an image]', reply, msg.id)
                  handled = true
                }
              }
            } catch (err) {
              console.warn('[OpenAI Vision] failed:', err)
            }

            if (!handled) {
              await sendDirectReply(
                from,
                '[Patient sent an image]',
                "Thanks for the photo! I can see you sent an image — could you also describe what you're experiencing so I can help better? 😊",
                msg.id,
              )
            }
            continue
          }

          // ── Document / PDF → pdf-parse → OpenAI → Sarah's response ──────────
          if (msg.type === 'document' && msg.document?.id) {
            let handled = false
            try {
              const media = await downloadWhatsAppMedia(msg.document.id)
              if (media) {
                const mime       = media.mimeType || ''
                const filename   = msg.document.filename || ''
                const isPdf      = mime === 'application/pdf' || filename.toLowerCase().endsWith('.pdf')
                let extractedText = ''

                if (isPdf) {
                  // eslint-disable-next-line @typescript-eslint/no-require-imports
                  const pdfParse = require('pdf-parse')
                  const pdfData  = await pdfParse(Buffer.from(media.buffer))
                  extractedText  = (pdfData.text as string)?.trim().slice(0, 2000) ?? ''
                }

                if (extractedText) {
                  const docRes = await executeAgentOpenAiResponse(openai, {
                    model: 'gpt-5.6-luna',
                    input: [{
                      role:    'user',
                      content: `A patient sent a document with this content: ${extractedText}\n\nYou are Sarah, a friendly dental clinic assistant at Code Clinic in Kampala Uganda. Respond helpfully in context of dental care. Plain text only, no markdown, no asterisks, no bullet points.`,
                    }],
                    max_output_tokens: 200,
                  })
                  const reply = (docRes.output_text ?? '').trim() || null
                  if (reply) {
                    console.log('[Document] OpenAI replied:', reply.slice(0, 80))
                    await sendDirectReply(from, `[Patient sent a document: ${filename || 'file'}]`, reply, msg.id)
                    handled = true
                  }
                }
              }
            } catch (err) {
              console.warn('[Document] Processing failed:', err)
            }

            if (!handled) {
              await sendDirectReply(
                from,
                `[Patient sent a document: ${msg.document.filename || 'file'}]`,
                'Thanks for sending that! I am not able to open all file types — could you copy and paste the key details as a message? 😊',
                msg.id,
              )
            }
            continue
          }

          // ── Any other media type → pass generic description to Sarah ─────────
          const desc = getMediaDescription(msg)
          await processInbound(from, desc, msg.id)
        }

        // Persist WhatsApp display name for unrecognised contacts (fire-and-forget)
        // Normalize before lookup — webhook delivers without '+' but conversations are stored with '+'
        if (waDisplayName) {
          for (const rawFrom of seenFroms) {
            const normFrom = rawFrom.startsWith('+') ? rawFrom : `+${rawFrom}`
            prisma.aiConversation.updateMany({
              where: { phoneNumber: { in: [normFrom, rawFrom] }, channel: 'WHATSAPP', waDisplayName: null },
              data:  { waDisplayName },
            }).catch(() => {})
          }
        }
      }
    }
  } catch (err) {
    console.error('[WhatsApp] Error processing webhook payload:', err)
  }
})

export default router

// ── Helpers ──────────────────────────────────────────────────────────────────────

function getMediaDescription(message: WhatsAppMessage): string {
  switch (message.type) {
    case 'image':
      return message.image?.caption
        ? `[Patient sent an image with caption: "${message.image.caption}"]`
        : '[Patient sent an image]'
    case 'audio':
      return message.audio?.voice
        ? '[Patient sent a voice note]'
        : '[Patient sent an audio file]'
    case 'video':
      return message.video?.caption
        ? `[Patient sent a video with caption: "${message.video.caption}"]`
        : '[Patient sent a video]'
    case 'document':
      return `[Patient sent a document: ${message.document?.filename || 'file'}]`
    case 'sticker':
      return '[Patient sent a sticker]'
    case 'location':
      return '[Patient shared their location]'
    default:
      return `[Patient sent a ${message.type} message]`
  }
}

// ── Types ────────────────────────────────────────────────────────────────────────

interface WhatsAppMessage {
  from:      string
  id:        string
  type:      string
  timestamp: string
  context?:  { id: string; from?: string }
  text?:     { body: string }
  audio?:    { id: string; mime_type: string; voice?: boolean }
  image?:    { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  video?:    { id: string; mime_type: string; caption?: string }
  sticker?:  { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
}

interface WhatsAppStatusUpdate {
  id:           string   // wamid of the message
  status:       string   // sent | delivered | read | failed
  timestamp:    string
  recipient_id: string
  errors?:      Array<{ code: number; title: string; message?: string; error_data?: { details?: string } }>
}

interface WhatsAppWebhookPayload {
  object: string
  entry: Array<{
    id: string
    changes: Array<{
      value: {
        messages?: WhatsAppMessage[]
        statuses?: WhatsAppStatusUpdate[]
        contacts?: Array<{ profile?: { name?: string }; wa_id?: string }>
        metadata?: { phone_number_id?: string; display_phone_number?: string }
      }
      field: string
    }>
  }>
}
