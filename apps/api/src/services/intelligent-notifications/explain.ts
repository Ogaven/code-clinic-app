import type { PrismaClient } from '@prisma/client'
import { loadBriefing } from '../practice-intelligence/briefing-loader'
import type { Briefing } from '../practice-intelligence/briefing'
import { occupiesTime } from '../practice-intelligence/lifecycle'
import { isPeriod, kampalaToday } from '../practice-intelligence/periods'
import { loadImpact } from '../practice-intelligence/sections'
import { CATEGORY_LABELS, categoryOf, type Category } from './categories'
import type { NotificationContext, NotificationFact } from './deliver'
import { hoursText, ugx } from './templates'

/**
 * Explains a notification to the person who received it, after re-checking
 * it against current records, so Sarah never presents outdated figures as
 * current. Deterministic; no language model.
 */
export type Revalidation = {
  status: 'current' | 'changed' | 'resolved' | 'historical' | 'unverifiable'
  checkedAt: string
  now: NotificationFact[]
  note: string
}

export type Explanation = {
  id: string
  title: string
  body: string
  category: Category
  categoryLabel: string
  createdAt: string
  what: string
  why: string
  evidence: NotificationFact[]
  revalidation: Revalidation
  nextSteps: string[]
  links: Array<{ label: string; href: string }>
}

const MONEY = /UGX|production|value|goal|collect|revenue|invoice/i

export function parseContext(raw: string | null | undefined): NotificationContext | null {
  if (!raw) return null
  try {
    const c = JSON.parse(raw) as NotificationContext
    return c && typeof c === 'object' && Array.isArray(c.facts) ? c : null
  } catch { return null }
}

type Viewer = { id: string; role: string; doctorId: string | null }

async function briefingFor(db: PrismaClient, viewer: Viewer, period: string, now: Date): Promise<Briefing | null> {
  if (!isPeriod(period)) return null
  if (viewer.role === 'DOCTOR') return viewer.doctorId ? loadBriefing(db, period, now, viewer.doctorId) : null
  return loadBriefing(db, period, now)
}

/** Current values for the facts a rule reported. Reception and dentists never receive money. */
async function currentFacts(db: PrismaClient, ctx: NotificationContext, viewer: Viewer, now: Date): Promise<{ facts: NotificationFact[]; resolved?: boolean } | null> {
  const rule = ctx.rule
  if (rule === 'overlap') {
    const [a, b] = ctx.scope.split(':')
    const rows = await db.appointment.findMany({ where: { id: { in: [a, b] } }, select: { id: true, startAt: true, endAt: true, status: true, doctorId: true } })
    const live = rows.filter(r => occupiesTime(r.status))
    const still = live.length === 2 && live[0].doctorId === live[1].doctorId && live[0].startAt < live[1].endAt && live[1].startAt < live[0].endAt
    return { facts: [{ label: 'Still overlapping', value: still ? 'Yes' : 'No' }], resolved: !still }
  }
  if (rule === 'task-overdue' || rule === 'task-escalated') {
    const task = await db.task.findUnique({ where: { id: ctx.scope }, select: { status: true, dueAt: true, assignedToId: true } })
    if (!task) return { facts: [], resolved: true }
    if (viewer.role !== 'ADMIN' && task.assignedToId !== viewer.id) return null
    return { facts: [{ label: 'Task status', value: task.status === 'OPEN' ? 'Still open' : task.status.toLowerCase() }], resolved: task.status !== 'OPEN' }
  }
  if (rule === 'feedback-low') {
    if (viewer.role !== 'ADMIN') return null
    const f = await db.patientFeedback.findUnique({ where: { id: ctx.scope }, select: { rating: true } })
    return f ? { facts: [{ label: 'Rating', value: `${f.rating} / 5` }] } : { facts: [], resolved: true }
  }
  if (rule === 'impact') {
    if (viewer.role !== 'ADMIN') return null
    const i = await loadImpact(db, ctx.scope, now)
    const a = i.attribution
    return { facts: [
      { label: 'Open slots filled', value: `${a.slotsFilled} (${a.hoursFilled} h)` }, { label: 'Treatments booked', value: String(a.treatmentsBooked) },
      { label: 'Appointments recovered', value: String(a.appointmentsRecovered) }, { label: 'Approved treatment delivered', value: ugx(a.deliveredValueUGX) },
    ] }
  }
  if (!ctx.period) return null
  const b = await briefingFor(db, viewer, ctx.period, now)
  if (!b) return null
  const facts: NotificationFact[] = [
    { label: 'Patients booked', value: String(b.patients.booked) },
    { label: 'Appointments', value: String(b.patients.appointments) },
    { label: 'Patients attended', value: String(b.attendance.attended) },
    { label: 'Unconfirmed appointments', value: String(b.patients.unconfirmed) },
    { label: 'Open dentist time', value: hoursText(b.capacity.freeMinutesRemaining) },
    { label: 'Accepted treatment not booked', value: String(b.unscheduled.acceptedCount) },
    { label: 'Completed visits without production', value: String(b.production.completedVisitsWithoutEntry) },
    { label: 'Approved production', value: ugx(b.production.approvedUGX) },
    { label: 'Scheduled treatment value', value: ugx(b.scheduled.totalUGX) },
    { label: 'Production goal', value: b.goal.businessUGX === null ? 'Not set' : ugx(b.goal.businessUGX) },
  ]
  let resolved: boolean | undefined
  if (rule === 'unconfirmed-tomorrow') resolved = b.patients.unconfirmed === 0
  if (rule === 'open-time') resolved = b.capacity.freeMinutesRemaining < 30
  if (rule === 'production-missing') resolved = b.production.completedVisitsWithoutEntry === 0
  if (rule === 'accepted-unscheduled') resolved = b.unscheduled.acceptedCount === 0
  return { facts, resolved }
}

/**
 * Day-based notifications are re-checked against the same calendar day: a
 * "tomorrow" notification opened the next day is checked against today, and
 * anything about a day that has passed (or a completed week/month summary)
 * is historical.
 */
export function effectiveView(ctx: Pick<NotificationContext, 'rule' | 'scope' | 'period'>, today: string): { historical: boolean; period?: string; label: string } {
  if (ctx.rule === 'briefing-weekly' || ctx.rule === 'briefing-monthly') return { historical: true, label: `the period starting ${ctx.scope}` }
  const day = /^\d{4}-\d{2}-\d{2}$/.test(ctx.scope) ? ctx.scope : null
  if (day && (ctx.period === 'today' || ctx.period === 'tomorrow')) {
    if (day < today) return { historical: true, label: day }
    return { historical: false, period: day === today ? 'today' : 'tomorrow', label: day }
  }
  return { historical: false, period: ctx.period, label: ctx.scope }
}

export async function explainNotification(db: PrismaClient, id: string, viewer: Viewer, now = new Date()): Promise<Explanation | null> {
  // Only the recipient may open their notification.
  const n = await db.notification.findFirst({ where: { id, userId: viewer.id } })
  if (!n) return null
  const ctx = parseContext(n.context)
  const category = categoryOf(n)
  const allowMoney = viewer.role === 'ADMIN'
  const strip = (facts: NotificationFact[]) => (allowMoney ? facts : facts.filter(f => !MONEY.test(f.label) && !/UGX/.test(f.value)))

  let revalidation: Revalidation = { status: 'unverifiable', checkedAt: now.toISOString(), now: [], note: 'This notification has no live figures to re-check. Open the linked page for the current position.' }
  if (ctx) {
    const view = effectiveView(ctx, kampalaToday(now))
    if (view.historical) {
      revalidation = { status: 'historical', checkedAt: now.toISOString(), now: [], note: `This describes ${view.label}, so its figures are a record of that time rather than today's position.` }
    } else {
      try {
        const current = await currentFacts(db, { ...ctx, period: view.period }, viewer, now)
        if (current) {
          const earlier = new Map(ctx.facts.map(f => [f.label, f.value]))
          const shown = strip(current.facts).filter(f => earlier.has(f.label) || ctx.kind === 'briefing')
          const changed = shown.filter(f => earlier.has(f.label) && earlier.get(f.label) !== f.value)
          revalidation = current.resolved
            ? { status: 'resolved', checkedAt: now.toISOString(), now: shown, note: 'The condition this notification reported has since been resolved.' }
            : changed.length
              ? { status: 'changed', checkedAt: now.toISOString(), now: shown, note: `Some figures have changed since this was sent: ${changed.map(c => `${c.label} is now ${c.value}`).join('; ')}.` }
              : { status: 'current', checkedAt: now.toISOString(), now: shown, note: 'I re-checked the records just now and these figures are still current.' }
        }
      } catch {
        revalidation = { status: 'unverifiable', checkedAt: now.toISOString(), now: [], note: 'I could not re-check the records right now, so treat the figures as of the time the notification was sent.' }
      }
    }
  }

  return {
    id: n.id, title: n.title, body: n.body, category, categoryLabel: CATEGORY_LABELS[category], createdAt: n.createdAt.toISOString(),
    what: n.body,
    why: ctx?.why ?? 'It reflects a change in your clinic records that may need attention.',
    evidence: strip(ctx?.facts ?? []),
    revalidation,
    nextSteps: ctx?.nextSteps ?? [],
    links: [...(n.href ? [{ label: 'View details', href: n.href }] : []), ...(ctx?.links ?? []).filter(l => l.href !== n.href)],
  }
}
