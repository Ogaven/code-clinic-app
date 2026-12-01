import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { adminOnly } from '../middleware/rbac'
import { prisma } from '../lib/prisma'
import { notificationFeedWhere } from './receptionist'
import { CATEGORY_LABELS, GROUPED, categoriesForRole, categoryOf, isCategory } from '../services/intelligent-notifications/categories'
import { address, buildBriefing, loadStaff, runEventChecks } from '../services/intelligent-notifications/engine'
import { deliver } from '../services/intelligent-notifications/deliver'
import { explainNotification, parseContext } from '../services/intelligent-notifications/explain'
import {
  BRIEFING_KINDS, DEFAULT_SCHEDULE, loadPreferences, loadSchedule, normalisePreferences, normaliseSchedule, savePreferences, saveSchedule,
  type BriefingKind,
} from '../services/intelligent-notifications/settings'

/**
 * Notification centre API. Extends the existing staff notification feed
 * (same table, same per-user scoping; /receptionist/notifications keeps
 * working) with categories, history, preferences and the management
 * briefing schedule. Every query is scoped to the authenticated user.
 */
const router = Router()
router.use(requireAuth)

const notGrouped = { OR: [{ priority: null }, { priority: { not: GROUPED } }] }

const feedQuery = z.object({
  category: z.string().optional(),
  unread: z.enum(['1', 'true']).optional(),
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
})

const LEGACY_TYPES_BY_CATEGORY: Record<string, string[]> = {
  APPOINTMENTS: ['APPOINTMENT', 'CONFIRMATION'],
  PATIENT_EXPERIENCE: ['ESCALATION'],
  TASKS: ['MESSAGE'],
  SYSTEM: ['SYSTEM', 'PROVIDER_HEALTH'],
}

function present(n: { id: string; type: string; title: string; body: string; isRead: boolean; href: string | null; createdAt: Date; category: string | null; priority: string | null; context: string | null }) {
  const ctx = parseContext(n.context)
  const category = categoryOf(n)
  return {
    id: n.id, type: n.type, title: n.title, body: n.body, isRead: n.isRead, href: n.href, createdAt: n.createdAt,
    category, categoryLabel: CATEGORY_LABELS[category], priority: n.priority ?? 'NORMAL',
    kind: ctx?.kind ?? null,
    // Briefings and events carry verified context Sarah can explain.
    canAskSarah: Boolean(ctx && ctx.kind !== 'digest'),
    items: ctx?.kind === 'digest' ? ctx.items ?? [] : undefined,
  }
}

router.get('/', async (req, res) => {
  const parsed = feedQuery.safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Invalid filter' })
  const { category, unread, before, limit = 30 } = parsed.data
  const userId = req.user!.id
  const base = { AND: [notificationFeedWhere(userId), notGrouped] }
  let categoryWhere: object = {}
  if (category && category !== 'ALL') {
    if (!isCategory(category)) return res.status(400).json({ error: 'Unknown category' })
    const legacy = LEGACY_TYPES_BY_CATEGORY[category]
    categoryWhere = legacy ? { OR: [{ category }, { category: null, type: { in: legacy } }] } : { category }
  }
  try {
    const where = { AND: [base, categoryWhere, unread ? { isRead: false } : {}, before ? { createdAt: { lt: new Date(before) } } : {}] }
    const [rows, unreadCount, unreadRows] = await Promise.all([
      prisma.notification.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit + 1 }),
      prisma.notification.count({ where: { AND: [base, { isRead: false }] } }),
      prisma.notification.findMany({ where: { AND: [base, { isRead: false }] }, select: { category: true, type: true }, take: 500 }),
    ])
    const unreadByCategory: Record<string, number> = {}
    for (const r of unreadRows) { const c = categoryOf(r); unreadByCategory[c] = (unreadByCategory[c] ?? 0) + 1 }
    const page = rows.slice(0, limit)
    res.json({
      notifications: page.map(present),
      unread: unreadCount,
      unreadByCategory,
      categories: categoriesForRole(req.user!.role).map(key => ({ key, label: CATEGORY_LABELS[key] })),
      nextBefore: rows.length > limit ? page[page.length - 1].createdAt.toISOString() : null,
    })
  } catch (error) {
    console.error('[Notifications] feed failed:', (error as Error)?.message)
    res.status(500).json({ error: 'Failed to fetch notifications' })
  }
})

router.put('/:id/read', async (req, res) => {
  try {
    await prisma.notification.updateMany({ where: { id: req.params.id, userId: req.user!.id }, data: { isRead: true } })
    res.json({ success: true })
  } catch { res.status(500).json({ error: 'Failed to mark notification read' }) }
})

router.put('/read-all', async (req, res) => {
  const category = typeof req.body?.category === 'string' && isCategory(req.body.category) ? req.body.category : null
  try {
    const legacy = category ? LEGACY_TYPES_BY_CATEGORY[category] : null
    const where = category
      ? { userId: req.user!.id, isRead: false, ...(legacy ? { OR: [{ category }, { category: null, type: { in: legacy } }] } : { category }) }
      : { userId: req.user!.id, isRead: false }
    const r = await prisma.notification.updateMany({ where, data: { isRead: true } })
    res.json({ success: true, updated: r.count })
  } catch { res.status(500).json({ error: 'Failed to mark notifications read' }) }
})

/** Sarah: what happened, why it matters, evidence re-checked against current records. */
router.get('/:id/explain', async (req, res) => {
  try {
    const doctor = req.user!.role === 'DOCTOR' ? await prisma.doctor.findUnique({ where: { userId: req.user!.id }, select: { id: true } }) : null
    const explanation = await explainNotification(prisma, req.params.id, { id: req.user!.id, role: req.user!.role, doctorId: doctor?.id ?? null })
    if (!explanation) return res.status(404).json({ error: 'Notification not found' })
    res.json(explanation)
  } catch (error) {
    console.error('[Notifications] explain failed:', (error as Error)?.message)
    res.status(500).json({ error: 'Unable to explain this notification' })
  }
})

// ── Preferences (every staff member, for themselves) ───────────────────────

router.get('/preferences', async (req, res) => {
  const prefs = (await loadPreferences(prisma, [req.user!.id])).get(req.user!.id)!
  const role = req.user!.role
  res.json({
    preferences: prefs,
    categories: categoriesForRole(role).map(key => ({ key, label: CATEGORY_LABELS[key] })),
    // Only the briefings that are produced for this role are offered.
    briefings: role === 'ADMIN' ? [...BRIEFING_KINDS] : role === 'RECEPTIONIST' ? ['morning', 'tomorrow'] : role === 'DOCTOR' ? ['morning'] : [],
  })
})

router.put('/preferences', async (req, res) => {
  const prefs = normalisePreferences(req.body?.preferences ?? req.body)
  const allowed = new Set(categoriesForRole(req.user!.role))
  prefs.muted = prefs.muted.filter(c => allowed.has(c))
  res.json({ preferences: await savePreferences(prisma, req.user!.id, prefs) })
})

// ── Management: briefing schedule, previews and an on-demand check ─────────

router.get('/schedule', adminOnly, async (_req, res) => {
  res.json({ schedule: await loadSchedule(prisma), defaults: DEFAULT_SCHEDULE, timezone: 'Africa/Kampala' })
})

router.put('/schedule', adminOnly, async (req, res) => {
  try {
    const before = await loadSchedule(prisma)
    const schedule = await saveSchedule(prisma, normaliseSchedule(req.body?.schedule ?? req.body))
    await prisma.auditLog.create({ data: {
      userId: req.user!.id, action: 'UPDATE', resource: 'NOTIFICATION_SCHEDULE', resourceId: 'intelligent_notifications_schedule_v1',
      entityType: 'NOTIFICATION_SCHEDULE', actionType: 'UPDATE', fieldChanges: JSON.stringify({ before, after: schedule }), notes: 'Briefing schedule updated',
    } })
    res.json({ schedule })
  } catch (error) {
    console.error('[Notifications] schedule save failed:', (error as Error)?.message)
    res.status(500).json({ error: 'Unable to save the schedule' })
  }
})

const isKind = (v: string): v is BriefingKind => (BRIEFING_KINDS as readonly string[]).includes(v)

/** Shows exactly what each audience would receive now. Sends nothing. */
router.get('/briefings/:kind/preview', adminOnly, async (req, res) => {
  if (!isKind(req.params.kind)) return res.status(400).json({ error: 'Unknown briefing' })
  try {
    const staff = await loadStaff(prisma)
    const { messages, skipped } = await buildBriefing(prisma, req.params.kind, new Date(), staff)
    res.json({ kind: req.params.kind, skipped: skipped ?? null, previews: messages.map(m => ({ audience: m.audience, title: m.title, body: m.body, href: m.href, facts: m.context.facts })) })
  } catch (error) {
    console.error('[Notifications] preview failed:', (error as Error)?.message)
    res.status(500).json({ error: 'Unable to prepare the preview' })
  }
})

/** Sends the management version of a briefing to the requesting administrator only. */
router.post('/briefings/:kind/send-to-me', adminOnly, async (req, res) => {
  if (!isKind(req.params.kind)) return res.status(400).json({ error: 'Unknown briefing' })
  try {
    const now = new Date()
    const staff = await loadStaff(prisma)
    const { messages, skipped } = await buildBriefing(prisma, req.params.kind, now, staff)
    const mine = messages.filter(m => m.audience === 'MANAGEMENT').map(m => ({ ...m, rule: `${m.rule}-preview`, fingerprint: now.toISOString(), briefing: undefined }))
    if (!mine.length) return res.json({ sent: 0, skipped: skipped ?? 'Nothing to send' })
    const candidates = address(mine.map(m => ({ ...m, userId: req.user!.id })), staff)
    const r = await deliver(prisma, candidates, { now, cooldownHours: 0, push: false })
    res.json({ sent: r.created })
  } catch (error) {
    console.error('[Notifications] send-to-me failed:', (error as Error)?.message)
    res.status(500).json({ error: 'Unable to send the briefing' })
  }
})

/** Lists the event notifications current records would produce, without sending. */
router.get('/events/preview', adminOnly, async (_req, res) => {
  try {
    const r = await runEventChecks(prisma, new Date(), { dryRun: true })
    res.json({ wouldSend: r.planned.map(p => ({ userId: p.userId, title: p.candidate.title, category: p.candidate.category, priority: p.candidate.priority })), suppressed: r.suppressed })
  } catch (error) {
    console.error('[Notifications] events preview failed:', (error as Error)?.message)
    res.status(500).json({ error: 'Unable to evaluate events' })
  }
})

export default router
