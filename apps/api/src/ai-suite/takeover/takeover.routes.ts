import { receptionPerformance } from './reception-performance'
import { enquiryDateRange } from '../../crm-automation/enquiry-overview.service'
import { uniqueActivePatientForPhone } from '../../utils/patient-integrity'
import { claimWhatsAppSend, DuplicateWhatsAppSendError } from '../whatsapp/outbound-claim'
import { hasOpenWhatsAppWindow, WhatsAppWindowClosedError } from '../whatsapp/customer-service-window'
import { Router } from 'express'
import { takeoverConversation, handbackConversation } from './takeover.service'
import { prisma } from '../../lib/prisma'
import { fetchPostThumbnail, fetchFbUserInfo, fetchInstagramUserInfo } from '../facebook/facebook.routes'
import { normalizePhone, phoneVariants } from '../../utils/phone'
import { requireAuth } from '../../middleware/auth'
import { adminAndReceptionist } from '../../middleware/rbac'
import { authenticatedDoctorId } from '../../lib/doctor-access'
import { sendTrackedWhatsAppReply, whatsappStatusRank } from '../whatsapp/delivery-status'
import { getSignedDownloadUrl } from '../../services/storage/r2'

const router = Router()

// Every route below except /snapshot had no auth middleware at all — anyone
// who could reach the API could read every patient conversation (WhatsApp/
// Facebook/Instagram/Website), send messages as the clinic, delete
// conversations, and flip channel toggles, all without logging in (see
// WORKSTREAM A Part B security findings). The inbox and settings pages that
// call these routes already send an Authorization header on every request
// (apps/web/.../ai-suite/inbox/page.tsx, .../ai-suite/settings/page.tsx) and
// are only reachable by Admin/Receptionist (Admin's inbox/escalations pages
// re-export Receptionist's verbatim) — Doctor uses a completely separate
// messaging system (/doctor/messages) that never calls these routes, and
// Accounts has no nav path here at all. Each route below is restricted to
// adminAndReceptionist individually rather than via router.use() because
// /snapshot is the one exception: it's read by the Doctor dashboard's AI
// Activity card too (it has its own DOCTOR-scoping logic below) and keeps
// its original requireAuth-only scope, unchanged from before this pass.
router.use(requireAuth)

// POST /ai-suite/takeover/:conversationId
// Staff member takes over a conversation — Sarah goes silent. staffId comes
// from the authenticated session (requireAuth + adminAndReceptionist already
// guarantee req.user) rather than a client-supplied body field, so the audit
// trail can't be spoofed by whatever the client happens to send.
router.post('/takeover/:conversationId', adminAndReceptionist, async (req, res) => {
  try {
    await takeoverConversation(req.params.conversationId, req.user!.id)
    res.json({ success: true })
  } catch (err: any) {
    console.error('[Takeover] takeover error:', err.message)
    res.status(500).json({ error: 'Failed to take over conversation' })
  }
})

// POST /ai-suite/handback/:conversationId
// Staff hands the conversation back to Sarah. Optional `summary` is a short
// free-text handoff note ("Patient wanted a filling, booked Tuesday 8am,
// continue from here") that Sarah reads back on her next reply via
// getPendingHandoffNote() — never fabricated, never required.
router.post('/handback/:conversationId', adminAndReceptionist, async (req, res) => {
  try {
    const summary = typeof req.body?.summary === 'string' && req.body.summary.trim() ? req.body.summary.trim().slice(0, 1000) : undefined
    if (!summary) return res.status(400).json({ error: 'A resolution note is required before handing back to the AI' })
    await handbackConversation(req.params.conversationId, req.user!.id, summary)
    res.json({ success: true })
  } catch (err: any) {
    console.error('[Takeover] handback error:', err.message)
    res.status(500).json({ error: 'Failed to hand back conversation' })
  }
})

// GET /ai-suite/clinical-alerts/:conversationId/status
// Read-only state for a staff resolution control. Handback does not resolve an alert.
router.get('/clinical-alerts/:conversationId/status', adminAndReceptionist, async (req, res) => {
  try {
    const conversation = await prisma.aiConversation.findUnique({
      where: { id: req.params.conversationId },
      select: { id: true },
    })
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' })
    const [latestAlert, latestResolution] = await Promise.all([
      prisma.aiMessage.findFirst({
        where: { conversationId: conversation.id, role: 'SYSTEM', content: { startsWith: 'STAFF_ALERTED:' } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
      prisma.aiMessage.findFirst({
        where: { conversationId: conversation.id, role: 'SYSTEM', content: { startsWith: 'CLINICAL_ALERT_RESOLVED:' } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
      }),
    ])
    res.json({
      hasAlert: Boolean(latestAlert),
      unresolved: Boolean(latestAlert && (!latestResolution || latestAlert.createdAt > latestResolution.createdAt)),
      lastAlertAt: latestAlert?.createdAt ?? null,
      lastResolvedAt: latestResolution?.createdAt ?? null,
    })
  } catch (err: any) {
    console.error('[Takeover] clinical alert status error:', err.message)
    res.status(500).json({ error: 'Failed to fetch clinical alert status' })
  }
})

// POST /ai-suite/clinical-alerts/:conversationId/resolve
// Clinical resolution is independent of handing control back to Sarah.
// Record the explicit staff decision without modifying unrelated escalations.
router.post('/clinical-alerts/:conversationId/resolve', adminAndReceptionist, async (req, res) => {
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 1000) : ''
    if (!note) return res.status(400).json({ error: 'A clinical resolution note is required' })
    const conversation = await prisma.aiConversation.findUnique({
      where: { id: req.params.conversationId },
      select: { id: true },
    })
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' })
    const latestAlert = await prisma.aiMessage.findFirst({
      where: { conversationId: conversation.id, role: 'SYSTEM', content: { startsWith: 'STAFF_ALERTED:' } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    if (!latestAlert) return res.status(409).json({ error: 'No clinical alert exists for this conversation' })
    const latestResolution = await prisma.aiMessage.findFirst({
      where: { conversationId: conversation.id, role: 'SYSTEM', content: { startsWith: 'CLINICAL_ALERT_RESOLVED:' } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })
    if (latestResolution && latestResolution.createdAt >= latestAlert.createdAt) {
      return res.status(409).json({ error: 'The latest clinical alert has already been resolved' })
    }
    await prisma.aiMessage.create({
      data: {
        conversationId: conversation.id,
        role: 'SYSTEM',
        content: 'CLINICAL_ALERT_RESOLVED: staff confirmed resolution',
        metadata: JSON.stringify({ staffId: req.user!.id, note, resolvedAt: new Date().toISOString() }),
      },
    })
    res.json({ success: true })
  } catch (err: any) {
    console.error('[Takeover] clinical alert resolution error:', err.message)
    res.status(500).json({ error: 'Failed to resolve clinical alert' })
  }
})

// GET /ai-suite/conversations
// Returns conversations filtered by ?channel=whatsapp|instagram|facebook|website
// By default excludes archived conversations; ?archived=true returns only archived ones.
// Ordered by most recently updated conversation first.
router.get('/conversations', adminAndReceptionist, async (req, res) => {
  try {
    const channelParam  = (req.query.channel as string | undefined)?.toUpperCase()
    const wantsArchived = req.query.archived === 'true'
    const where: any = {
      ...(channelParam ? { channel: channelParam } : {}),
      // Only website sessions with a real visitor message belong in the inbox.
      // Query the full message relation rather than just the last two replies.
      NOT: { channel: 'WEBSITE', messages: { none: { role: 'USER' } } },
      archivedAt: wantsArchived ? { not: null } : null,
    }
    const conversations = await prisma.aiConversation.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      include: {
        patient: {
          select: { firstName: true, lastName: true },
        },
        messages: {
          // USER/AGENT only: SYSTEM rows (takeover/handback notes) are never
          // shown to the customer and are not a reply from anyone, so they
          // must never surface as lastMessage / drive "who replied last"
          // classification on the frontend — same rule already applied in
          // Read-only communication performance, scoped to the authenticated clinic/doctor.
router.get('/reception-performance', requireAuth, async (req, res) => {
  if (!['ADMIN', 'RECEPTIONIST', 'DOCTOR'].includes(req.user!.role)) return res.status(403).json({ error: 'Access denied' })
  let dates
  try { dates = enquiryDateRange(req.query.dateFrom, req.query.dateTo) }
  catch { return res.status(400).json({ error: 'Invalid date range' }) }
  try {
    const doctorId = await authenticatedDoctorId(prisma, req.user!)
    if (req.user!.role === 'DOCTOR' && !doctorId) return res.status(404).json({ error: 'Doctor record not found' })
    res.json(await receptionPerformance(dates, doctorId || undefined))
  } catch {
    res.status(500).json({ error: 'Could not load reception performance' })
  }
})

// GET /ai-suite/snapshot below.
          where: { role: { in: ['USER', 'AGENT'] } },
          orderBy: { createdAt: 'desc' },
          take: 2,
        },
      },
    })

    // Secondary patient lookup for unlinked conversations (phone-format mismatch
    // means patientId was never set even though a patient record exists).
    const unlinkedPhones = conversations
      .filter(c => !c.patientId && c.phoneNumber)
      .map(c => c.phoneNumber as string)

    const phoneVariants: string[] = []
    for (const p of unlinkedPhones) {
      phoneVariants.push(p)
      phoneVariants.push(p.startsWith('+') ? p.slice(1) : `+${p}`)
    }

    const secondaryPatients = phoneVariants.length
      ? await prisma.patient.findMany({
          where: {
            phone: { in: phoneVariants },
            NOT: [
              { lastName: '.' },
              { lastName: { contains: 'Patient' } },
              { firstName: { contains: '@' } },
            ],
          },
          select: { firstName: true, lastName: true, phone: true },
        })
      : []

    const phoneToPatientName = new Map<string, string>()
    for (const p of secondaryPatients) {
      const name = `${p.firstName} ${p.lastName}`.trim().replace(/\s+\.\s*$/, '').trim()
      if (!name) continue
      phoneToPatientName.set(p.phone, name)
      phoneToPatientName.set(p.phone.startsWith('+') ? p.phone.slice(1) : `+${p.phone}`, name)
    }

    function formatPatientName(firstName: string, lastName: string): string {
      return `${firstName} ${lastName}`.trim().replace(/\s+\.\s*$/, '').trim()
    }

    res.json(
      conversations.map(c => {
        let postCaption: string | null = null
        if (c.channel === 'FACEBOOK_COMMENT' || c.channel === 'INSTAGRAM_COMMENT') {
          for (const msg of c.messages) {
            try {
              const meta = msg.metadata ? JSON.parse(msg.metadata) : null
              if (meta?.postCaption) { postCaption = meta.postCaption; break }
            } catch {}
          }
        }
        const patientName = c.patient
          ? formatPatientName(c.patient.firstName, c.patient.lastName)
          : (c.phoneNumber ? (phoneToPatientName.get(c.phoneNumber) ?? null) : null)
        return {
          id:               c.id,
          enquiryCategory: c.enquiryCategory,
          channel:          c.channel,
          phoneNumber:      c.phoneNumber,
          waDisplayName:    c.waDisplayName ?? null,
          displayName:      (c as any).displayName ?? null,
          profilePictureUrl:(c as any).profilePictureUrl ?? null,
          postCaption,
          status:           c.status,
          agentEnabled:     c.agentEnabled,
          archivedAt:       (c as any).archivedAt ?? null,
          patientName:      patientName || null,
          lastMessage: c.messages[0] ?? null,
          createdAt:   c.createdAt,
          updatedAt:   c.updatedAt,
        }
      })
    )
  } catch (err: any) {
    console.error('[Takeover] conversations list error:', err.message)
    res.status(500).json({ error: 'Failed to fetch conversations' })
  }
})

// POST /ai-suite/conversations/meta-identity-refresh
// Explicit, authorized, bounded refresh of existing DM identities. Never
// modifies patient records, message history, or conversation ownership.
router.post('/conversations/meta-identity-refresh', adminAndReceptionist, async (req, res) => {
  try {
    const channel = req.body?.channel
    if (channel !== 'FACEBOOK' && channel !== 'INSTAGRAM') {
      return res.status(400).json({ error: 'channel must be FACEBOOK or INSTAGRAM' })
    }
    const cursor = req.body?.cursor
    if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 100)) {
      return res.status(400).json({ error: 'Invalid cursor' })
    }
    const config = await prisma.aiAgentConfig.findFirst()
    const token = channel === 'FACEBOOK'
      ? (config?.facebookPageAccessToken || process.env.FACEBOOK_PAGE_ACCESS_TOKEN)
      : (config?.instagramAccessToken || process.env.INSTAGRAM_ACCESS_TOKEN)
    if (!token) return res.status(409).json({ error: 'Meta channel is not connected' })

    // Stable ID pagination ensures that later batches can reach older contacts.
    // The cursor is a conversation ID, not a Meta token or patient identifier.
    const conversations = await prisma.aiConversation.findMany({
      where: { channel, OR: [{ displayName: null }, { profilePictureUrl: null }] },
      orderBy: { id: 'asc' },
      take: 11,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, phoneNumber: true, displayName: true, profilePictureUrl: true },
    })
    const batch = conversations.slice(0, 10)
    let refreshed = 0
    let unchanged = 0
    for (const conversation of batch) {
      if (!conversation.phoneNumber) { unchanged++; continue }
      const info = channel === 'FACEBOOK'
        ? await fetchFbUserInfo(conversation.phoneNumber, token)
        : await fetchInstagramUserInfo(conversation.phoneNumber, token)
      // Never replace an existing name/photo or save numeric placeholders.
      const name = info.name && !/^@?(?:ig_)?\\d+$/.test(info.name) ? info.name : null
      const patch: { displayName?: string; profilePictureUrl?: string } = {}
      if (!conversation.displayName && name) patch.displayName = name
      if (!conversation.profilePictureUrl && info.pictureUrl) patch.profilePictureUrl = info.pictureUrl
      if (Object.keys(patch).length) {
        await prisma.aiConversation.update({ where: { id: conversation.id }, data: patch })
        refreshed++
      } else unchanged++
    }
    res.json({ channel, checked: batch.length, refreshed, unchanged, batchLimit: 10,
      nextCursor: conversations.length > 10 ? batch[batch.length - 1].id : null })
  } catch (err) {
    console.error('[Meta identity refresh] failed:', err instanceof Error ? err.message : 'unknown')
    res.status(500).json({ error: 'Meta identity refresh failed' })
  }
})

// POST /ai-suite/conversations/website-name-backfill
// Authorized, idempotent backfill of *explicit* visitor introductions only.
// Never guesses from AI replies, changes patient identities, or overwrites names.
router.post('/conversations/website-name-backfill', adminAndReceptionist, async (_req, res) => {
  try {
    const candidates = await prisma.aiConversation.findMany({
      where: { channel: 'WEBSITE', displayName: null },
      select: {
        id: true,
        messages: {
          where: { role: { in: ['USER', 'AGENT'] } },
          orderBy: { createdAt: 'asc' },
          take: 160,
          select: { content: true, role: true },
        },
      },
      take: 1000,
    })
    let renamed = 0
    for (const conversation of candidates) {
      let name: string | null = null
      for (const message of conversation.messages) {
        if (message.role !== 'USER') continue
        const match = message.content.trim().match(
          /^(?:hi[,! ]+|hello[,! ]+|hey[,! ]+)?(?:my name is|i am|i'm|call me)\s+([a-z][a-z' -]{1,59})[.! ]*$/i
        )
        let candidate = match?.[1]?.trim().replace(/\s+/g, ' ')
        // A standalone answer can be a name only if Sarah just asked.
        if (!candidate && message.role === 'USER' &&
            /^[a-z][a-z' -]{1,59}[.! ]*$/i.test(message.content.trim())) {
          const index = conversation.messages.indexOf(message)
          const preceding = conversation.messages[index - 1]
          if (preceding?.role === 'AGENT' &&
              /(?:what(?:'s| is) your name|may i (?:have|know) your name|could you (?:tell me|share) your name)/i.test(preceding.content)) {
            candidate = message.content.trim().replace(/[.! ]+$/, '').replace(/\s+/g, ' ')
          }
        }
        if (candidate && candidate.length <= 60 && candidate.split(' ').length <= 4 &&
            !/\b(?:looking|interested|asking|wondering|here|trying|calling|booking|having|feeling|not|fine|okay|good|sick|in pain|yes|no|sure|thanks|thank you|please|hello|hi|hey|hullo|hallo|morning|afternoon|evening|alright|right|correct|exactly|maybe|later|today|tomorrow)\b/i.test(candidate)) {
          name = candidate
          break
        }
      }
      if (!name) continue
      const result = await prisma.aiConversation.updateMany({
        where: { id: conversation.id, channel: 'WEBSITE', displayName: null },
        data: { displayName: name },
      })
      renamed += result.count
    }
    res.json({ success: true, scanned: candidates.length, renamed })
  } catch (err: any) {
    console.error('[Takeover] website name backfill failed:', err.message)
    res.status(500).json({ error: 'Could not update website visitor names' })
  }
})

// POST /ai-suite/conversations
// Staff starts a new outbound WhatsApp conversation to a number not yet in the system.
// Reuses an existing ACTIVE conversation for the number if one already exists (same
// dedup convention as the inbound webhook path) instead of creating a duplicate contact.
router.post('/conversations', adminAndReceptionist, async (req, res) => {
  try {
    const { phoneNumber, displayName } = req.body as { phoneNumber?: string; displayName?: string }
    if (!phoneNumber?.trim()) return res.status(400).json({ error: 'phoneNumber required' })

    const normalized = normalizePhone(phoneNumber.trim())
    if (!/^\+\d{9,15}$/.test(normalized)) {
      return res.status(400).json({ error: 'Could not parse a valid phone number' })
    }

    const patient = await uniqueActivePatientForPhone(prisma, normalized)
    let conversation = await prisma.aiConversation.findFirst({
      where:   { phoneNumber: { in: phoneVariants(normalized) }, channel: 'WHATSAPP', patientId: patient?.id ?? null },
      orderBy: { createdAt: 'desc' },
    })
    let isNew = false

    if (!conversation) {
      conversation = await prisma.aiConversation.create({
        data: {
          patientId:    patient?.id ?? null,
          channel:      'WHATSAPP',
          phoneNumber:  normalized,
          status:       'ACTIVE',
          agentEnabled: false, // staff-initiated — stays in human takeover until they hand back
          displayName:  displayName?.trim() || undefined,
        } as any,
      })
      isNew = true
    } else if ((conversation as any).archivedAt) {
      // Reusing an archived thread — surface it again
      conversation = await prisma.aiConversation.update({
        where: { id: conversation.id },
        data:  { archivedAt: null, status: 'ACTIVE' } as any,
      })
    }

    res.json({ id: conversation.id, phoneNumber: conversation.phoneNumber, isNew })
  } catch (err: any) {
    console.error('[Takeover] create conversation error:', err.message)
    res.status(500).json({ error: 'Failed to start conversation' })
  }
})

// DELETE /ai-suite/conversations/:conversationId
// Permanently removes a conversation and its messages (cascade).
router.delete('/conversations/:conversationId', adminAndReceptionist, async (req, res) => {
  try {
    await prisma.aiConversation.delete({ where: { id: req.params.conversationId } })
    res.json({ success: true })
  } catch (err: any) {
    console.error('[Takeover] delete conversation error:', err.message)
    res.status(500).json({ error: 'Failed to delete conversation' })
  }
})

// PATCH /ai-suite/conversations/:conversationId/display-name
// Staff can correct an unidentified website visitor's name without creating
// a patient record or guessing an identity from unstructured chat messages.
router.patch('/conversations/:conversationId/display-name', adminAndReceptionist, async (req, res) => {
  const displayName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim().replace(/\s+/g, ' ') : ''
  if (!displayName || displayName.length > 100 || /[\r\n<>]/.test(displayName)) {
    res.status(400).json({ error: 'A valid visitor name (1–100 characters) is required' })
    return
  }
  try {
    const existing = await prisma.aiConversation.findUnique({
      where: { id: req.params.conversationId },
      select: { id: true, channel: true },
    })
    if (!existing) {
      res.status(404).json({ error: 'Conversation not found' })
      return
    }
    if (existing.channel !== 'WEBSITE') {
      res.status(400).json({ error: 'Visitor name editing is available for website conversations only' })
      return
    }
    await prisma.aiConversation.update({
      where: { id: existing.id },
      data: { displayName } as any,
    })
    res.json({ success: true, displayName })
  } catch (err: any) {
    console.error('[Takeover] visitor name update error:', err.message)
    res.status(500).json({ error: 'Failed to update visitor name' })
  }
})

// PATCH /ai-suite/conversations/:conversationId/archive
router.patch('/conversations/:conversationId/archive', adminAndReceptionist, async (req, res) => {
  try {
    const conv = await prisma.aiConversation.update({
      where: { id: req.params.conversationId },
      data:  { archivedAt: new Date() } as any,
    })
    res.json({ success: true, archivedAt: (conv as any).archivedAt })
  } catch (err: any) {
    console.error('[Takeover] archive conversation error:', err.message)
    res.status(500).json({ error: 'Failed to archive conversation' })
  }
})

// PATCH /ai-suite/conversations/:conversationId/unarchive
router.patch('/conversations/:conversationId/unarchive', adminAndReceptionist, async (req, res) => {
  try {
    await prisma.aiConversation.update({
      where: { id: req.params.conversationId },
      data:  { archivedAt: null } as any,
    })
    res.json({ success: true })
  } catch (err: any) {
    console.error('[Takeover] unarchive conversation error:', err.message)
    res.status(500).json({ error: 'Failed to unarchive conversation' })
  }
})

// GET /ai-suite/channel-toggles
router.get('/channel-toggles', adminAndReceptionist, async (_req, res) => {
  try {
    const cfg = await prisma.aiAgentConfig.findFirst()
    res.json({
      fbDmsEnabled:      (cfg as any)?.fbDmsEnabled      ?? true,
      igDmsEnabled:      (cfg as any)?.igDmsEnabled      ?? true,
      fbCommentsEnabled: (cfg as any)?.fbCommentsEnabled ?? true,
      igCommentsEnabled: (cfg as any)?.igCommentsEnabled ?? true,
    })
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch channel toggles' })
  }
})

// PATCH /ai-suite/channel-toggles
router.patch('/channel-toggles', adminAndReceptionist, async (req, res) => {
  try {
    const { fbDmsEnabled, igDmsEnabled, fbCommentsEnabled, igCommentsEnabled } = req.body as Record<string, boolean>
    const cfg = await prisma.aiAgentConfig.findFirst()
    if (!cfg) return res.status(404).json({ error: 'No agent config found' })
    await prisma.aiAgentConfig.update({
      where: { id: cfg.id },
      data: {
        ...(fbDmsEnabled      !== undefined && { fbDmsEnabled      : Boolean(fbDmsEnabled)      }),
        ...(igDmsEnabled      !== undefined && { igDmsEnabled      : Boolean(igDmsEnabled)      }),
        ...(fbCommentsEnabled !== undefined && { fbCommentsEnabled : Boolean(fbCommentsEnabled) }),
        ...(igCommentsEnabled !== undefined && { igCommentsEnabled : Boolean(igCommentsEnabled) }),
      } as any,
    })
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update channel toggles' })
  }
})

// GET /ai-suite/conversations/:conversationId/messages
// Default inbox timeline contains customer-visible USER/AGENT messages only.
// Staff may explicitly request internal SYSTEM audit events via ?includeInternal=true.
// Never expose internal notes through the default message timeline.
router.get('/conversations/:conversationId/messages', adminAndReceptionist, async (req, res) => {
  try {
    const includeInternal = req.query.includeInternal === 'true'
    const messages = await prisma.aiMessage.findMany({
      where: {
        conversationId: req.params.conversationId,
        ...(includeInternal ? {} : { role: { in: ['USER', 'AGENT'] } }),
      },
      orderBy: { createdAt: 'asc' },
    })
    const wamids = messages.flatMap(m => m.role === 'AGENT' && m.wamid?.startsWith('wamid.') ? [m.wamid] : [])
    const receipts = wamids.length ? await prisma.whatsAppDeliveryReceipt.findMany({
      where: { wamid: { in: wamids } },
      select: { wamid: true, status: true, errorCode: true },
    }) : []
    const strongestReceipt = new Map<string, typeof receipts[number]>()
    for (const receipt of receipts) {
      const previous = strongestReceipt.get(receipt.wamid)
      if (!previous || whatsappStatusRank(receipt.status) > whatsappStatusRank(previous.status)) {
        strongestReceipt.set(receipt.wamid, receipt)
      }
    }
    // Do not send private object-storage keys or raw Meta error details to the browser.
    res.json(messages.map(m => {
      let voiceNoteAvailable = false
      if (m.metadata) {
        try { voiceNoteAvailable = !!(JSON.parse(m.metadata) as { voiceNote?: { storageKey?: string } }).voiceNote?.storageKey } catch {}
      }
      const receipt = m.role === 'AGENT' && m.wamid ? strongestReceipt.get(m.wamid) : undefined
      const status = receipt && whatsappStatusRank(receipt.status) >= whatsappStatusRank(m.status) ? receipt.status : m.status
      return { ...m, status, metadata: voiceNoteAvailable ? JSON.stringify({ voiceNoteAvailable: true }) : m.metadata, deliveryErrorCode: status?.toLowerCase() === 'failed' ? receipt?.errorCode ?? m.deliveryErrorCode : null }
    }))
  } catch (err: any) {
    console.error('[Takeover] messages fetch error:', err.message)
    res.status(500).json({ error: 'Failed to fetch messages' })
  }
})

// GET /ai-suite/conversations/:conversationId/messages/:messageId/voice-note
// Authorized staff only; verify the message belongs to the requested conversation.
router.get('/conversations/:conversationId/messages/:messageId/voice-note', adminAndReceptionist, async (req, res) => {
  try {
    const message = await prisma.aiMessage.findFirst({
      where: { id: req.params.messageId, conversationId: req.params.conversationId, role: 'USER' },
      select: { metadata: true },
    })
    if (!message?.metadata) { res.sendStatus(404); return }
    const metadata = JSON.parse(message.metadata) as { voiceNote?: { storageKey?: string } }
    const key = metadata.voiceNote?.storageKey
    if (!key || !/^ai-suite\/whatsapp-voice\/[a-f0-9-]+\.ogg$/.test(key)) { res.sendStatus(404); return }
    const url = await getSignedDownloadUrl(key, 120)
    res.json({ url, expiresIn: 120 })
  } catch (err) {
    console.error('[Takeover] Voice note access failed:', err instanceof Error ? err.message : 'unknown')
    res.status(500).json({ error: 'Unable to access voice note' })
  }
})

// GET /ai-suite/posts?channel=facebook_comment|instagram_comment
// Returns conversations grouped by postId for the threaded comment view.
router.get('/posts', adminAndReceptionist, async (req, res) => {
  try {
    const channel = ((req.query.channel as string | undefined) ?? 'facebook_comment').toUpperCase()
    const convs = await prisma.aiConversation.findMany({
      where: { channel },
      orderBy: { updatedAt: 'desc' },
      include: {
        messages: { where: { role: { in: ['USER', 'AGENT'] } }, orderBy: { createdAt: 'asc' } },
      },
    })

    // A single commenter conversation can contain messages from several posts.
    // Group at MESSAGE level so a reused conversation never gets pinned to the
    // postId of its first historical comment.
    type ConvWithMessages = typeof convs[number]
    type PostConvSlice = {
      conv: ConvWithMessages
      messages: ConvWithMessages['messages']
      displayName: string | null
    }
    const postMap = new Map<string, {
      postId: string; caption: string | null; latestAt: Date
      commentCount: number; convs: Map<string, PostConvSlice>
    }>()

    for (const conv of convs) {
      for (const msg of conv.messages) {
        if (!msg.metadata) continue
        let meta: any = null
        try { meta = JSON.parse(msg.metadata) } catch { continue }
        if (!meta?.postId) continue

        const postId = String(meta.postId)
        let entry = postMap.get(postId)
        if (!entry) {
          entry = {
            postId,
            caption: meta.postCaption ?? null,
            latestAt: msg.createdAt,
            commentCount: 0,
            convs: new Map(),
          }
          postMap.set(postId, entry)
        }

        if (msg.createdAt > entry.latestAt) entry.latestAt = msg.createdAt
        if (!entry.caption && meta.postCaption) entry.caption = meta.postCaption
        if (msg.role === 'USER') entry.commentCount++

        let slice = entry.convs.get(conv.id)
        if (!slice) {
          slice = { conv, messages: [], displayName: null }
          entry.convs.set(conv.id, slice)
        }
        slice.messages.push(msg)
        // Webhook metadata is the freshest source of the commenter's name.
        // This also repairs old conversations whose displayName was captured
        // before Facebook identity enrichment was corrected.
        if (msg.role === 'USER' && typeof meta.fromName === 'string' && meta.fromName.trim()) {
          slice.displayName = meta.fromName.trim()
        }
      }
    }

    // Fetch thumbnails for each unique postId (cached)
    const cfg   = await prisma.aiAgentConfig.findFirst()
    const token = channel === 'INSTAGRAM_COMMENT'
      ? (cfg?.instagramAccessToken || process.env.INSTAGRAM_ACCESS_TOKEN || null)
      : (cfg?.facebookPageAccessToken || process.env.FACEBOOK_PAGE_ACCESS_TOKEN || null)

    const sorted = Array.from(postMap.values())
      .sort((a, b) => b.latestAt.getTime() - a.latestAt.getTime())

    const posts = await Promise.all(sorted.map(async p => ({
      postId:       p.postId,
      caption:      p.caption,
      thumbnailUrl: token ? await fetchPostThumbnail(p.postId, token, channel === 'INSTAGRAM_COMMENT' ? 'INSTAGRAM_COMMENT' : 'FACEBOOK_COMMENT') : null,
      latestAt:     p.latestAt,
      commentCount: p.commentCount,
      conversations: Array.from(p.convs.values()).map(({ conv: c, messages, displayName }) => ({
        id:               c.id,
        displayName:      displayName ?? (c as any).displayName ?? null,
        profilePictureUrl:(c as any).profilePictureUrl ?? null,
        agentEnabled:     c.agentEnabled,
        updatedAt:        messages.length ? messages[messages.length - 1].createdAt : c.updatedAt,
        messages: messages.map(m => ({
          id: m.id, role: m.role, content: m.content,
          createdAt: m.createdAt, metadata: m.metadata ?? null,
        })),
      })),
    })))

    res.json(posts)
  } catch (err: any) {
    console.error('[Posts] error:', err.message)
    res.status(500).json({ error: 'Failed to fetch posts' })
  }
})

// POST /ai-suite/conversations/:conversationId/send
// Staff sends a message directly while in human-takeover mode.
router.post('/conversations/:conversationId/send', adminAndReceptionist, async (req, res) => {
  try {
    const { text } = req.body as { text?: string }
    if (!text?.trim()) return res.status(400).json({ error: 'text required' })

    const conversation = await prisma.aiConversation.findUnique({
      where: { id: req.params.conversationId },
    })
    if (!conversation) return res.status(404).json({ error: 'Conversation not found' })
    // Never acknowledge a staff reply for an unrecognized channel.
    const supportedChannels = ['WHATSAPP', 'SMS', 'FACEBOOK', 'INSTAGRAM', 'FACEBOOK_COMMENT', 'INSTAGRAM_COMMENT', 'WEBSITE']
    if (!supportedChannels.includes(conversation.channel)) {
      return res.status(422).json({ error: 'This conversation channel does not support staff replies' })
    }

    if (conversation.channel === 'WHATSAPP' && !await hasOpenWhatsAppWindow(conversation.phoneNumber)) {
      return res.status(422).json({
        code: 'WHATSAPP_TEMPLATE_REQUIRED',
        error: 'The WhatsApp window has closed. Use an approved template or wait for a new patient reply.',
      })
    }

    if (conversation.channel === 'WHATSAPP') {
      try {
        await claimWhatsAppSend(conversation.id, conversation.phoneNumber, 'staff-reply', text.trim())
      } catch (error) {
        if (!(error instanceof DuplicateWhatsAppSendError)) throw error
        return res.status(409).json({ error: error.message, code: 'WHATSAPP_DUPLICATE_SEND' })
      }
    }

    const msgRecord = await prisma.aiMessage.create({
      data: {
        conversationId: req.params.conversationId,
        role:    'AGENT',
        content: text.trim(),
        // Website replies are delivered through this persisted conversation,
        // not through an external messaging provider.
        ...(conversation.channel === 'WEBSITE' ? { status: 'sent' } : {}),
      },
    })

    let providerAccepted = false
    try {
    if (conversation.channel === 'WHATSAPP') {
      const { sendWhatsAppMessage } = await import('../whatsapp/whatsapp.service')
      // logToConversation:false — message already created above; we just need the wamid back
      await sendTrackedWhatsAppReply(msgRecord.id, async () => {
        const wamid = await sendWhatsAppMessage(conversation.phoneNumber, text.trim(), undefined, false)
        if (!wamid || wamid === 'unknown') throw new Error('WhatsApp did not confirm acceptance')
        providerAccepted = true
        return wamid
      })
    } else if (conversation.channel === 'SMS') {
      // Never silently redirect an SMS reply to WhatsApp.
      const { sendSMS } = await import('../sms/sms.service')
      const result = await sendSMS(conversation.phoneNumber, text.trim())
      if (result !== 'SENT') {
        await prisma.aiMessage.delete({ where: { id: msgRecord.id } })
        return res.status(503).json({ error: 'SMS channel is not active or configured; no message was sent' })
      }
      providerAccepted = true
      await prisma.aiMessage.update({ where: { id: msgRecord.id }, data: { status: 'sent' } })
    } else if (conversation.channel === 'FACEBOOK' || conversation.channel === 'INSTAGRAM') {
      const { sendSocialReply } = await import('../facebook/facebook.routes')
      await sendSocialReply(conversation.phoneNumber, text.trim(), conversation.channel as 'FACEBOOK' | 'INSTAGRAM')
      // Meta accepted the request; delivery/read confirmation is separate.
      providerAccepted = true
      await prisma.aiMessage.update({ where: { id: msgRecord.id }, data: { status: 'sent' } })
    } else if (conversation.channel === 'FACEBOOK_COMMENT' || conversation.channel === 'INSTAGRAM_COMMENT') {
      const { sendCommentReply } = await import('../facebook/facebook.routes')
      const lastUserMsg = await prisma.aiMessage.findFirst({
        where:   { conversationId: conversation.id, role: 'USER' },
        orderBy: { createdAt: 'desc' },
      })
      const meta = lastUserMsg?.metadata ? JSON.parse(lastUserMsg.metadata) : {}
      if (meta.commentId) {
        await sendCommentReply(meta.commentId, text.trim(), conversation.channel as 'FACEBOOK_COMMENT' | 'INSTAGRAM_COMMENT')
        providerAccepted = true
        await prisma.aiMessage.update({ where: { id: msgRecord.id }, data: { status: 'sent' } })
      } else {
        // A comment without a platform comment ID cannot be delivered.
        // Do not show a staff reply as sent when no external send occurred.
        await prisma.aiMessage.delete({ where: { id: msgRecord.id } })
        return res.status(422).json({ error: 'Cannot reply: source comment ID is missing; no message was sent' })
      }
    }
    // WEBSITE: no external delivery — message is visible in the widget on next poll
    } catch (deliveryError) {
      // Preserve the attempted message for reconciliation rather than showing
      // an undelivered reply as sent or blindly retrying a potentially accepted send.
      if (conversation.channel !== 'WHATSAPP') {
        await prisma.aiMessage.update({
          where: { id: msgRecord.id },
          data: { status: providerAccepted ? 'sent' : 'failed' },
        }).catch((updateError) => console.error('[Takeover] Failed to mark delivery attempt:', updateError))
      }
      console.error('[Takeover] Provider delivery error:', deliveryError)
      const deliveryDetail = deliveryError instanceof Error ? deliveryError.message : ''
      const whatsappWindowExpired = conversation.channel === 'WHATSAPP' && (deliveryError instanceof WhatsAppWindowClosedError || /(?:#|code\s*[:=]?\s*)131047\b/i.test(deliveryDetail))
      return res.status(502).json({ error: providerAccepted
        ? 'Provider accepted the message, but recording its status failed. Check the conversation; do not resend.'
        : whatsappWindowExpired
          ? 'WhatsApp rejected this message because the 24-hour customer service window has closed (Meta 131047). Use an approved WhatsApp template to restart the conversation; free-form messages cannot be sent until the patient replies.'
          : 'Provider delivery was not confirmed. Check the conversation before retrying to avoid duplicates.',
        ...(whatsappWindowExpired ? { code: 'WHATSAPP_TEMPLATE_REQUIRED' } : {}),
      })
    }

    // A successfully-created staff reply is exactly the "first human reply"
    // event the lead pipeline's NEW -> CONTACTED automation is meant to fire
    // on — see lead-stage.service.ts's advanceLeadOnHumanReply for why this
    // was previously never wired to the real send path. Own try/catch here
    // (in addition to that function's internal one) so that by this point
    // the real message has already gone out — a failure in this step must
    // never turn an actually-successful send into a false failure response.
    try {
      const { advanceVerifiedLeadOnHumanReply } = await import('../../crm-automation/lead-stage.service')
      if (conversation.enquiryCategory === 'NEW_PATIENT' && conversation.acquisitionLeadId && !conversation.patientId) {
        await advanceVerifiedLeadOnHumanReply(conversation.acquisitionLeadId, req.user!.id)
      }
    } catch (err: any) {
      console.error('[Takeover] advanceLeadOnHumanReply failed (non-fatal, message already sent):', err?.message)
    }

    res.json({ success: true })
  } catch (err: any) {
    console.error('[Takeover] send error:', err.message)
    res.status(500).json({ error: 'Failed to send message' })
  }
})

// GET /ai-suite/snapshot — small, read-only aggregate for the Admin dashboard's
// "Today's AI Activity" card. Deliberately NOT built on GET /conversations
// above: that endpoint returns every non-archived conversation ever (plus
// per-row patient-name enrichment), which is the wrong shape and far too much
// payload for a dashboard sneak-peek. This scans only today's AiMessage rows
// to find which conversations were active today, then reads just the fields
// the card needs for those conversations. Read-only — no writes, no Prisma
// schema changes, no message sends.
router.get('/snapshot', requireAuth, async (req, res) => {
  try {
    const doctorId = await authenticatedDoctorId(prisma, req.user!)
    if (req.user!.role === 'DOCTOR' && !doctorId) { res.status(404).json({ error: 'Doctor record not found' }); return }
    // Africa/Kampala "today" — fixed UTC+3, no DST, computed explicitly
    // rather than relying on the API process's TZ env var.
    const KAMPALA_OFFSET_MS = 3 * 60 * 60 * 1000
    const shifted = new Date(Date.now() + KAMPALA_OFFSET_MS)
    const y = shifted.getUTCFullYear(), m = shifted.getUTCMonth(), day = shifted.getUTCDate()
    const start = new Date(Date.UTC(y, m, day, 0, 0, 0, 0) - KAMPALA_OFFSET_MS)
    const end   = new Date(Date.UTC(y, m, day + 1, 0, 0, 0, 0) - KAMPALA_OFFSET_MS)

    // Distinct conversations that had at least one message today.
    const activeToday = await prisma.aiMessage.findMany({
      where:    { createdAt: { gte: start, lt: end } },
      select:   { conversationId: true },
      distinct: ['conversationId'],
    })
    const convIds = activeToday.map(a => a.conversationId)

    if (convIds.length === 0) {
      res.json({
        period: { key: 'today', start: start.toISOString(), end: end.toISOString() },
        totalConversations: 0, customerLast: 0, clinicLast: 0, aiHandling: 0, humanHandling: 0, channels: {},
      })
      return
    }

    const conversations = await prisma.aiConversation.findMany({
      where:  { id: { in: convIds }, ...(doctorId ? { patient: { appointments: { some: { doctorId } } } } : {}) },
      select: {
        channel:      true,
        agentEnabled: true,
        // Most recent CONVERSATIONAL message only (USER or AGENT) — SYSTEM
        // rows (e.g. takeover.service.ts's "Conversation taken over by staff
        // member…"/"Agent resumed by staff." audit notices, or agent.service.ts's
        // internal STAFF_ALERTED flags) are never shown to the customer and
        // are not a reply from anyone, so they must never count as "clinic
        // replied last" just for not being USER. Filtering role in the nested
        // relation query itself (not in JS) keeps this a single query, no N+1.
        messages: { where: { role: { in: ['USER', 'AGENT'] } }, orderBy: { createdAt: 'desc' }, take: 1, select: { role: true } },
      },
    })

    let customerLast = 0, clinicLast = 0, aiHandling = 0, humanHandling = 0
    const channels: Record<string, number> = {}
    for (const c of conversations) {
      // Same semantics already established in the inbox (see
      // apps/web/app/(receptionist)/receptionist/ai-suite/inbox/page.tsx):
      // USER last = customer is currently last in the thread; AGENT last =
      // clinic/agent replied last — AGENT covers both Sarah and a human on
      // takeover, since AiMessage.role never distinguishes them, so this
      // never claims Sarah specifically replied. A conversation whose only
      // message(s) today were SYSTEM notices (e.g. a takeover with no new
      // USER/AGENT message yet) has no real last-reply direction to report,
      // so it is deliberately left out of both buckets rather than guessed.
      const lastRole = c.messages[0]?.role
      if (lastRole === 'USER') customerLast++
      else if (lastRole === 'AGENT') clinicLast++

      // AI-vs-human handling is a SEPARATE signal from message direction —
      // agentEnabled describes who currently OWNS the conversation right now,
      // not who sent the last message or how many messages either side sent.
      // Same authoritative field the inbox's "🤖 AI handling / 👤 Human
      // handling" pill already reads.
      if (c.agentEnabled) aiHandling++
      else humanHandling++

      // Kept distinct, never folded into FACEBOOK/INSTAGRAM — the real
      // Conversations workspace (apps/web/app/(receptionist)/receptionist/
      // ai-suite/inbox/page.tsx CHANNELS array) already treats FB/IG comment
      // threads as their own labelled channels ("FB Comments"/"IG Comments"),
      // so merging them here would make this card disagree with the very
      // workspace it's supposed to be a truthful sneak peek of.
      channels[c.channel] = (channels[c.channel] ?? 0) + 1
    }

    res.json({
      period: { key: 'today', start: start.toISOString(), end: end.toISOString() },
      totalConversations: conversations.length,
      customerLast, clinicLast, aiHandling, humanHandling,
      channels,
    })
  } catch (e: any) {
    console.error('[AI Snapshot] error:', e.message)
    res.status(500).json({ error: 'Failed to fetch AI snapshot' })
  }
})

export default router
