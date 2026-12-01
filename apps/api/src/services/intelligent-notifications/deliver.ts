import type { PrismaClient } from '@prisma/client'
import { sendPushToUser } from '../push.service'
import { CATEGORY_LABELS, GROUPED, legacyTypeFor, type Category, type Priority } from './categories'
import { loadPreferences, wants, type BriefingKind, type Preferences } from './settings'

/**
 * Delivery engine for intelligent notifications. Rules and briefings produce
 * candidates; this module decides, per recipient, whether each one is sent:
 *
 *  - preferences: muted categories and switched-off briefings are skipped;
 *  - deduplication: a condition that has not changed is never repeated;
 *  - cooldown: a changed condition is not re-announced within the cooldown;
 *  - grouping: several low-priority items for one person become one digest;
 *  - push: only briefings and high-priority items reach the phone, with
 *    generic lock-screen text. The in-app row is always the source of truth.
 */

export type NotificationLink = { label: string; href: string }
export type NotificationFact = { label: string; value: string }

export type NotificationContext = {
  kind: 'briefing' | 'event' | 'digest'
  rule: string
  /** Practice Intelligence period the figures describe, when applicable. */
  period?: string
  /** Day or range the notification is about (Kampala dates). */
  scope: string
  facts: NotificationFact[]
  links: NotificationLink[]
  /** Suggested next steps. Recommendations, not facts. */
  nextSteps?: string[]
  /** Why it matters, in one sentence. */
  why?: string
  /** For dentist-scoped notifications: the dentist the figures belong to. */
  doctorId?: string | null
  generatedAt: string
  items?: Array<{ title: string; body: string; href: string; category: Category }>
}

export type Candidate = {
  recipients: string[]
  category: Category
  priority: Priority
  title: string
  body: string
  /** Lock-screen safe: no patient names, no money. Defaults to the category label. */
  pushBody?: string
  href: string
  rule: string
  scope: string
  /** The condition's current value; an unchanged fingerprint is never re-sent. */
  fingerprint: string
  /** A changed condition is not re-sent sooner than this. Defaults to the schedule cooldown. */
  cooldownHours?: number
  briefing?: BriefingKind
  context: Omit<NotificationContext, 'generatedAt' | 'rule' | 'scope'>
}

export const dedupeBase = (rule: string, scope: string) => `${rule}:${scope}#`
export const dedupeKeyOf = (c: Pick<Candidate, 'rule' | 'scope' | 'fingerprint'>) => `${dedupeBase(c.rule, c.scope)}${c.fingerprint}`.slice(0, 300)

export type SentRecord = { dedupeKey: string | null; createdAt: Date }

/**
 * Pure dedupe decision. `history` holds the recipient's earlier notifications
 * that carry a dedupe key.
 */
export function shouldSend(history: SentRecord[], candidate: Pick<Candidate, 'rule' | 'scope' | 'fingerprint'>, cooldownHours: number, now: Date): { send: boolean; reason: 'new' | 'changed' | 'unchanged' | 'cooldown' } {
  const base = dedupeBase(candidate.rule, candidate.scope)
  const key = dedupeKeyOf(candidate)
  const earlier = history.filter(h => h.dedupeKey?.startsWith(base))
  if (!earlier.length) return { send: true, reason: 'new' }
  if (earlier.some(h => h.dedupeKey === key)) return { send: false, reason: 'unchanged' }
  const latest = earlier.reduce((a, b) => (a.createdAt > b.createdAt ? a : b))
  if (now.getTime() - latest.createdAt.getTime() < cooldownHours * 3_600_000) return { send: false, reason: 'cooldown' }
  return { send: true, reason: 'changed' }
}

export type Planned = { userId: string; candidate: Candidate }

/** At most this many individual event notifications per person per run; the rest join the digest. */
export const MAX_SINGLE_EVENTS_PER_RUN = 6
const RANK: Record<string, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 }

/**
 * Folds two or more low-priority items for the same person into one digest,
 * and caps individual event notifications per person per run so a burst of
 * changes never floods anyone. Briefings and high/urgent items are never
 * folded.
 */
export function planGrouping(accepted: Planned[]): { single: Planned[]; digests: Array<{ userId: string; items: Planned[] }> } {
  const byUser = new Map<string, Planned[]>()
  for (const p of accepted) byUser.set(p.userId, [...(byUser.get(p.userId) ?? []), p])
  const single: Planned[] = []
  const digests: Array<{ userId: string; items: Planned[] }> = []
  for (const [userId, items] of byUser) {
    const keep = items.filter(i => i.candidate.briefing || RANK[i.candidate.priority] <= 1)
    const rest = items.filter(i => !keep.includes(i)).sort((a, b) => RANK[a.candidate.priority] - RANK[b.candidate.priority])
    const room = Math.max(0, MAX_SINGLE_EVENTS_PER_RUN - keep.filter(i => !i.candidate.briefing).length)
    const normal = rest.filter(i => i.candidate.priority !== 'LOW')
    const folded = [...normal.slice(room), ...rest.filter(i => i.candidate.priority === 'LOW')]
    single.push(...keep, ...normal.slice(0, room))
    if (folded.length >= 2) digests.push({ userId, items: folded })
    else single.push(...folded)
  }
  return { single, digests }
}

export type DeliveryResult = { created: number; suppressed: number; grouped: number; pushed: number }

type Db = Pick<PrismaClient, 'notification' | 'appSetting'>

export async function deliver(db: Db, candidates: Candidate[], options: { now: Date; cooldownHours: number; push?: boolean; dryRun?: boolean; baseline?: boolean }): Promise<DeliveryResult & { planned: Planned[] }> {
  const { now } = options
  const result: DeliveryResult = { created: 0, suppressed: 0, grouped: 0, pushed: 0 }
  const userIds = [...new Set(candidates.flatMap(c => c.recipients))]
  if (!userIds.length) return { ...result, planned: [] }
  const prefs = await loadPreferences(db, userIds)
  const since = new Date(now.getTime() - 45 * 86_400_000)
  const history = await db.notification.findMany({
    where: { userId: { in: userIds }, dedupeKey: { not: null }, createdAt: { gte: since } },
    select: { userId: true, dedupeKey: true, createdAt: true },
  })
  const historyBy = new Map<string, SentRecord[]>()
  for (const h of history) historyBy.set(h.userId, [...(historyBy.get(h.userId) ?? []), h])

  const accepted: Planned[] = []
  for (const candidate of candidates) {
    for (const userId of new Set(candidate.recipients)) {
      const p = prefs.get(userId)!
      if (!wants(p, candidate.category, candidate.briefing)) { result.suppressed++; continue }
      const decision = shouldSend(historyBy.get(userId) ?? [], candidate, candidate.cooldownHours ?? options.cooldownHours, now)
      if (!decision.send) { result.suppressed++; continue }
      accepted.push({ userId, candidate })
      // Within one run, a second identical candidate is also a repeat.
      historyBy.set(userId, [...(historyBy.get(userId) ?? []), { dedupeKey: dedupeKeyOf(candidate), createdAt: now }])
    }
  }
  if (options.dryRun) return { ...result, planned: accepted }
  if (options.baseline) {
    // First run after deployment: record every existing condition as already
    // known (hidden, read, no push) so only changes from now on notify.
    for (const { userId, candidate } of accepted) { await write(db, userId, candidate, now, GROUPED, true); result.suppressed++ }
    return { ...result, planned: accepted }
  }

  const { single, digests } = planGrouping(accepted)
  for (const { userId, candidate } of single) {
    await write(db, userId, candidate, now, candidate.priority)
    result.created++
    if (options.push !== false && shouldPush(candidate, prefs.get(userId)!)) {
      result.pushed++
      sendPushToUser(userId, { title: candidate.title, body: candidate.pushBody ?? CATEGORY_LABELS[candidate.category], url: candidate.href }).catch(() => {})
    }
  }
  for (const { userId, items } of digests) {
    for (const { candidate } of items) { await write(db, userId, candidate, now, GROUPED, true); result.grouped++ }
    const categories = [...new Set(items.map(i => i.candidate.category))]
    const day = now.toISOString().slice(0, 10)
    await db.notification.create({ data: {
      userId,
      type: 'SYSTEM',
      // Always one of the items' own categories: every item already passed
      // the recipient's role filter, so the digest cannot widen what a role sees.
      category: categories[0],
      priority: 'LOW',
      title: `${items.length} updates for you`,
      body: items.map(i => i.candidate.title).join(' · ').slice(0, 480),
      href: items[0].candidate.href,
      dedupeKey: `digest:${day}#${items.map(i => dedupeKeyOf(i.candidate)).join('|')}`.slice(0, 300),
      context: JSON.stringify({
        kind: 'digest', rule: 'digest', scope: day, facts: [], links: items.map(i => ({ label: i.candidate.title, href: i.candidate.href })),
        items: items.map(i => ({ title: i.candidate.title, body: i.candidate.body, href: i.candidate.href, category: i.candidate.category })),
        generatedAt: now.toISOString(),
      } satisfies NotificationContext),
    } })
    result.created++
  }
  return { ...result, planned: accepted }
}

function shouldPush(candidate: Candidate, prefs: Preferences): boolean {
  if (!prefs.push) return false
  return Boolean(candidate.briefing) || candidate.priority === 'HIGH' || candidate.priority === 'URGENT'
}

async function write(db: Db, userId: string, candidate: Candidate, now: Date, priority: string, read = false) {
  const context: NotificationContext = { ...candidate.context, rule: candidate.rule, scope: candidate.scope, generatedAt: now.toISOString() }
  await db.notification.create({ data: {
    userId,
    type: legacyTypeFor(candidate.category),
    category: candidate.category,
    priority,
    title: candidate.title.slice(0, 200),
    body: candidate.body.slice(0, 2000),
    href: candidate.href,
    isRead: read,
    dedupeKey: dedupeKeyOf(candidate),
    context: JSON.stringify(context),
  } })
}
