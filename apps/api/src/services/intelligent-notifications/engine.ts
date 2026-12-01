import type { PrismaClient } from '@prisma/client'
import { loadBriefing } from '../practice-intelligence/briefing-loader'
import { occupiesTime } from '../practice-intelligence/lifecycle'
import { kampalaEndExclusive, kampalaStart } from '../practice-intelligence/loader'
import { kampalaToday, lastMonthRange, lastWeekRange, precedingRange, shiftDay } from '../practice-intelligence/periods'
import { loadImpact } from '../practice-intelligence/sections'
import { AUDIENCE_CATEGORIES, audienceOf, type Audience } from './categories'
import { deliver, type Candidate } from './deliver'
import { evaluateRules, findOverlaps, type Addressed, type DentistDay, type Snapshot } from './rules'
import { loadSchedule, type BriefingKind, type Schedule } from './settings'
import {
  dentistMorning, endOfDayBriefing, middayBriefing, morningBriefing, periodSummary, receptionMorning, receptionTomorrow, tomorrowBriefing,
  type Message,
} from './templates'

type Db = PrismaClient

export const minuteOfDay = (now: Date) => {
  const k = new Date(now.getTime() + 3 * 3_600_000)
  return k.getUTCHours() * 60 + k.getUTCMinutes()
}

export type Staff = { id: string; role: string; firstName: string; doctorId: string | null }

export async function loadStaff(db: Db): Promise<Staff[]> {
  const users = await db.user.findMany({
    where: { isActive: true, role: { in: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'] } },
    select: { id: true, role: true, firstName: true, doctor: { select: { id: true, isActive: true } } },
  })
  return users.map(u => ({ id: u.id, role: u.role, firstName: u.firstName, doctorId: u.doctor?.isActive ? u.doctor.id : null }))
}

/**
 * Turns audience-addressed messages into candidates with concrete
 * recipients. A category outside a role's audience is never delivered, which
 * keeps financial and management information away from reception and
 * dentists regardless of how a rule was written.
 */
export function address(messages: Addressed[], staff: Staff[]): Candidate[] {
  const out: Candidate[] = []
  for (const { audience, userId, ...message } of messages) {
    const allowed = (s: Staff) => {
      const a = audienceOf(s.role)
      return a !== null && AUDIENCE_CATEGORIES[a].includes(message.category)
    }
    let recipients: Staff[]
    if (userId) recipients = staff.filter(s => s.id === userId && allowed(s) && (audience !== 'DENTIST' || s.role === 'DOCTOR'))
    else recipients = staff.filter(s => audienceOf(s.role) === audience && allowed(s) && (audience !== 'DENTIST' || s.doctorId))
    if (audience === 'DENTIST' && !userId && message.context.doctorId) recipients = recipients.filter(s => s.doctorId === message.context.doctorId)
    if (recipients.length) out.push({ ...message, recipients: recipients.map(r => r.id) })
  }
  return out
}

async function loadSnapshot(db: Db, now: Date, staff: Staff[]): Promise<Snapshot> {
  const today = kampalaToday(now)
  const [t, tm, week, month] = await Promise.all([
    loadBriefing(db, 'today', now), loadBriefing(db, 'tomorrow', now), loadBriefing(db, 'week', now), loadBriefing(db, 'month', now),
  ])
  const start = kampalaStart(today)
  const end = kampalaEndExclusive(shiftDay(today, 1))
  const [appts, doctors, tasks, feedback, impact] = await Promise.all([
    db.appointment.findMany({ where: { startAt: { gte: start, lt: end } }, select: { id: true, doctorId: true, startAt: true, endAt: true, status: true }, take: 5000 }),
    db.doctor.findMany({ where: { isActive: true }, select: { id: true, userId: true, user: { select: { firstName: true, lastName: true } } } }),
    db.task.findMany({
      where: { status: 'OPEN', assignedToId: { not: null }, dueAt: { lt: now, gte: new Date(now.getTime() - 30 * 86_400_000) }, OR: [{ approvalStatus: null }, { approvalStatus: 'APPROVED' }] },
      select: { id: true, title: true, assignedToId: true, dueAt: true, entityType: true, assignedTo: { select: { role: true, isActive: true } } }, take: 200,
    }),
    db.patientFeedback.findMany({ where: { submittedAt: { gte: new Date(now.getTime() - 2 * 86_400_000) } }, select: { id: true, rating: true, submittedAt: true }, take: 500 }),
    loadImpact(db, today.slice(0, 7), now).catch(() => null),
  ])
  const names = new Map(doctors.map(d => [d.id, { name: `${d.user.firstName} ${d.user.lastName}`.trim(), userId: d.userId }]))
  const overlaps = findOverlaps(appts, occupiesTime).map(o => ({
    ...o, day: new Date(o.first.start.getTime() + 3 * 3_600_000).toISOString().slice(0, 10),
    doctorName: names.get(o.doctorId)?.name ?? 'dentist', doctorUserId: names.get(o.doctorId)?.userId ?? null,
  }))
  const dentistStaff = staff.filter(s => s.role === 'DOCTOR' && s.doctorId)
  const dentists: DentistDay[] = await Promise.all(dentistStaff.map(async s => ({
    doctorId: s.doctorId!, userId: s.id, name: s.firstName, today: await loadBriefing(db, 'today', now, s.doctorId),
  })))
  return {
    now, minuteOfDay: minuteOfDay(now), today: t, tomorrow: tm, week, month, overlaps, dentists,
    overdueTasks: tasks.filter(x => x.assignedToId && x.dueAt && x.assignedTo?.isActive).map(x => ({ id: x.id, title: x.title, assignedToId: x.assignedToId!, assigneeRole: x.assignedTo!.role, entityType: x.entityType, dueAt: x.dueAt! })),
    recentFeedback: feedback,
    impact: impact ? { month: today.slice(0, 7), ...impact.attribution } : null,
  }
}

/** Evaluates every event rule against current records and delivers what is new. */
export const BASELINE_KEY = 'intelligent_notifications_baseline_v1'

export async function runEventChecks(db: Db, now = new Date(), options: { dryRun?: boolean; schedule?: Schedule } = {}) {
  const schedule = options.schedule ?? await loadSchedule(db)
  const staff = await loadStaff(db)
  const snapshot = await loadSnapshot(db, now, staff)
  const candidates = address(evaluateRules(snapshot, schedule), staff)
  // The very first run records today's existing conditions silently, so the
  // release does not announce the clinic's whole backlog at once.
  const baselined = options.dryRun ? true : Boolean(await db.appSetting.findUnique({ where: { key: BASELINE_KEY } }))
  const r = await deliver(db, candidates, { now, cooldownHours: schedule.cooldownHours, dryRun: options.dryRun, baseline: !baselined })
  if (!baselined) {
    await db.appSetting.upsert({ where: { key: BASELINE_KEY }, create: { key: BASELINE_KEY, value: now.toISOString() }, update: {} })
    console.info(`[Notifications] baseline recorded: ${r.suppressed} existing conditions noted silently`)
  }
  return { ...r, baseline: !baselined }
}

/** Builds (but does not send) one briefing for every audience it applies to. */
export async function buildBriefing(db: Db, kind: BriefingKind, now: Date, staff: Staff[]): Promise<{ messages: Addressed[]; skipped?: string }> {
  const messages: Addressed[] = []
  const add = (audience: Audience, m: Message, userId?: string) => messages.push({ ...m, audience, ...(userId ? { userId } : {}) })
  switch (kind) {
    case 'morning': {
      const b = await loadBriefing(db, 'today', now)
      if (b.closed) return { messages, skipped: 'Clinic closed today' }
      add('MANAGEMENT', morningBriefing(b))
      add('RECEPTION', receptionMorning(b))
      for (const s of staff.filter(x => x.role === 'DOCTOR' && x.doctorId)) {
        const d = await loadBriefing(db, 'today', now, s.doctorId)
        // Only dentists with patients booked today get a briefing.
        if (!d.closed && d.patients.booked > 0) add('DENTIST', dentistMorning(d, s.firstName), s.id)
      }
      break
    }
    case 'midday': {
      const b = await loadBriefing(db, 'today', now)
      if (b.closed) return { messages, skipped: 'Clinic closed today' }
      add('MANAGEMENT', middayBriefing(b))
      break
    }
    case 'tomorrow': {
      const b = await loadBriefing(db, 'tomorrow', now)
      if (b.closed && b.patients.booked === 0) return { messages, skipped: 'Clinic closed tomorrow' }
      add('MANAGEMENT', tomorrowBriefing(b))
      add('RECEPTION', receptionTomorrow(b))
      break
    }
    case 'endOfDay': {
      const b = await loadBriefing(db, 'today', now)
      if (b.closed) return { messages, skipped: 'Clinic closed today' }
      const overdue = await db.task.count({ where: { status: 'OPEN', dueAt: { lt: now }, assignedToId: { not: null } } })
      add('MANAGEMENT', endOfDayBriefing(b, { overdueTasks: overdue }))
      break
    }
    case 'weekly': case 'monthly': {
      const range = kind === 'weekly' ? lastWeekRange(now) : lastMonthRange(now)
      const period = kind === 'weekly' ? 'week' : 'month'
      const [last, prior, current] = await Promise.all([
        loadBriefing(db, period, now, null, range),
        loadBriefing(db, period, now, null, precedingRange(range, 'Previous')),
        loadBriefing(db, 'today', now),
      ])
      add('MANAGEMENT', periodSummary(kind, last, prior, current))
      break
    }
  }
  return { messages }
}

export async function sendBriefing(db: Db, kind: BriefingKind, now = new Date(), options: { dryRun?: boolean } = {}) {
  const schedule = await loadSchedule(db)
  const staff = await loadStaff(db)
  const { messages, skipped } = await buildBriefing(db, kind, now, staff)
  if (skipped) return { skipped, created: 0, suppressed: 0, grouped: 0, pushed: 0, planned: [] }
  return deliver(db, address(messages, staff), { now, cooldownHours: schedule.cooldownHours, dryRun: options.dryRun })
}

/**
 * Which briefings are due at this moment. A briefing is due from its
 * configured time until three hours later; deduplication guarantees each is
 * sent at most once per day (or week, or month) per person, so a restart or
 * a repeated tick never doubles up.
 */
export function dueBriefings(schedule: Schedule, now: Date, todayInfo: { sessionsOver: boolean }): BriefingKind[] {
  if (!schedule.enabled) return []
  const minute = minuteOfDay(now)
  const at = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5))
  const within = (start: number) => minute >= start && minute < start + 180
  const due: BriefingKind[] = []
  const b = schedule.briefings
  if (b.morning && within(at(schedule.times.morning))) due.push('morning')
  if (b.midday && within(at(schedule.times.midday))) due.push('midday')
  if (b.tomorrow && within(at(schedule.times.tomorrow))) due.push('tomorrow')
  if (b.endOfDay) {
    const eod = schedule.times.endOfDay
    // "auto": once every dentist session today has ended (not before 16:00), with a 20:00 fallback.
    if (eod === 'auto' ? (todayInfo.sessionsOver && minute >= 16 * 60 && minute < 22 * 60) || within(20 * 60) : within(at(eod))) due.push('endOfDay')
  }
  const k = new Date(now.getTime() + 3 * 3_600_000)
  if (b.weekly && k.getUTCDay() === schedule.weekly.weekday && within(at(schedule.weekly.time))) due.push('weekly')
  if (b.monthly && k.getUTCDate() === schedule.monthly.day && within(at(schedule.monthly.time))) due.push('monthly')
  return due
}
