import type { PrismaClient } from '@prisma/client'
import { CATEGORIES, isCategory, type Category } from './categories'

/**
 * Notification settings live in the existing app_settings key/value table
 * (as Business Goals do), so no further schema is needed:
 *  - one clinic-wide schedule (management configures it), and
 *  - one preferences document per user.
 */
export const SCHEDULE_KEY = 'intelligent_notifications_schedule_v1'
export const prefsKey = (userId: string) => `notification_preferences_v1:${userId}`

export const BRIEFING_KINDS = ['morning', 'midday', 'tomorrow', 'endOfDay', 'weekly', 'monthly'] as const
export type BriefingKind = typeof BRIEFING_KINDS[number]

export type Schedule = {
  enabled: boolean
  eventsEnabled: boolean
  /** Kampala wall-clock times, HH:MM. endOfDay "auto" = once every dentist session has ended. */
  times: { morning: string; midday: string; tomorrow: string; endOfDay: string }
  /** Weekly summary: weekday (0=Sunday…6) and time. Monthly: day of month and time. */
  weekly: { weekday: number; time: string }
  monthly: { day: number; time: string }
  briefings: Record<BriefingKind, boolean>
  thresholds: {
    /** Open dentist time today that is worth an alert. */
    openTimeMinutes: number
    /** Shortfall alert when projected production is this far below the daily goal. */
    shortfallPercent: number
    /** Lost dentist time (absences, blocks) worth an alert. */
    absenceMinutes: number
    /** Hours an assigned task may stay overdue before management is told. */
    taskEscalationHours: number
    /** Feedback at or below this rating is important. */
    lowRatingMax: number
  }
  /** Minimum hours between repeat alerts of the same kind when the condition changes. */
  cooldownHours: number
}

export const DEFAULT_SCHEDULE: Schedule = {
  enabled: true,
  eventsEnabled: true,
  times: { morning: '07:00', midday: '12:00', tomorrow: '16:00', endOfDay: 'auto' },
  weekly: { weekday: 1, time: '07:30' },
  monthly: { day: 1, time: '08:00' },
  briefings: { morning: true, midday: true, tomorrow: true, endOfDay: true, weekly: true, monthly: true },
  thresholds: { openTimeMinutes: 120, shortfallPercent: 30, absenceMinutes: 120, taskEscalationHours: 48, lowRatingMax: 2 },
  cooldownHours: 3,
}

export type Preferences = {
  /** Categories the user has switched off. Achievements and briefings are opt-out, never forced. */
  muted: Category[]
  briefings: Record<BriefingKind, boolean>
  /** Phone/desktop push for high-priority items. In-app history is always kept. */
  push: boolean
}

export const DEFAULT_PREFERENCES: Preferences = {
  muted: [],
  briefings: { morning: true, midday: true, tomorrow: true, endOfDay: true, weekly: true, monthly: true },
  push: true,
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const clampInt = (v: unknown, min: number, max: number, fallback: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback
const time = (v: unknown, fallback: string) => (typeof v === 'string' && TIME.test(v) ? v : fallback)
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback)

function briefingFlags(raw: unknown, fallback: Record<BriefingKind, boolean>): Record<BriefingKind, boolean> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return Object.fromEntries(BRIEFING_KINDS.map(k => [k, bool(r[k], fallback[k])])) as Record<BriefingKind, boolean>
}

/** Accepts stored or submitted JSON and returns a complete, valid schedule. */
export function normaliseSchedule(raw: unknown): Schedule {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>
  const d = DEFAULT_SCHEDULE
  const t = r.times ?? {}
  return {
    enabled: bool(r.enabled, d.enabled),
    eventsEnabled: bool(r.eventsEnabled, d.eventsEnabled),
    times: {
      morning: time(t.morning, d.times.morning),
      midday: time(t.midday, d.times.midday),
      tomorrow: time(t.tomorrow, d.times.tomorrow),
      endOfDay: t.endOfDay === 'auto' ? 'auto' : time(t.endOfDay, d.times.endOfDay),
    },
    weekly: { weekday: clampInt(r.weekly?.weekday, 0, 6, d.weekly.weekday), time: time(r.weekly?.time, d.weekly.time) },
    monthly: { day: clampInt(r.monthly?.day, 1, 28, d.monthly.day), time: time(r.monthly?.time, d.monthly.time) },
    briefings: briefingFlags(r.briefings, d.briefings),
    thresholds: {
      openTimeMinutes: clampInt(r.thresholds?.openTimeMinutes, 30, 24 * 60, d.thresholds.openTimeMinutes),
      shortfallPercent: clampInt(r.thresholds?.shortfallPercent, 5, 90, d.thresholds.shortfallPercent),
      absenceMinutes: clampInt(r.thresholds?.absenceMinutes, 30, 24 * 60, d.thresholds.absenceMinutes),
      taskEscalationHours: clampInt(r.thresholds?.taskEscalationHours, 4, 24 * 14, d.thresholds.taskEscalationHours),
      lowRatingMax: clampInt(r.thresholds?.lowRatingMax, 1, 3, d.thresholds.lowRatingMax),
    },
    cooldownHours: clampInt(r.cooldownHours, 1, 48, d.cooldownHours),
  }
}

export function normalisePreferences(raw: unknown): Preferences {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>
  return {
    muted: Array.isArray(r.muted) ? [...new Set(r.muted.filter(isCategory))] as Category[] : [],
    briefings: briefingFlags(r.briefings, DEFAULT_PREFERENCES.briefings),
    push: bool(r.push, DEFAULT_PREFERENCES.push),
  }
}

const parse = (value: string | undefined | null): unknown => {
  if (!value) return null
  try { return JSON.parse(value) } catch { return null }
}

type Db = Pick<PrismaClient, 'appSetting'>

export async function loadSchedule(db: Db): Promise<Schedule> {
  const row = await db.appSetting.findUnique({ where: { key: SCHEDULE_KEY } })
  return normaliseSchedule(parse(row?.value))
}

export async function saveSchedule(db: Db, schedule: Schedule): Promise<Schedule> {
  const value = JSON.stringify(normaliseSchedule(schedule))
  await db.appSetting.upsert({ where: { key: SCHEDULE_KEY }, create: { key: SCHEDULE_KEY, value }, update: { value } })
  return normaliseSchedule(JSON.parse(value))
}

export async function loadPreferences(db: Db, userIds: string[]): Promise<Map<string, Preferences>> {
  const ids = [...new Set(userIds)]
  const rows = ids.length ? await db.appSetting.findMany({ where: { key: { in: ids.map(prefsKey) } } }) : []
  const byKey = new Map(rows.map(r => [r.key, r.value]))
  return new Map(ids.map(id => [id, normalisePreferences(parse(byKey.get(prefsKey(id))))]))
}

export async function savePreferences(db: Db, userId: string, prefs: Preferences): Promise<Preferences> {
  const value = JSON.stringify(normalisePreferences(prefs))
  await db.appSetting.upsert({ where: { key: prefsKey(userId) }, create: { key: prefsKey(userId), value }, update: { value } })
  return normalisePreferences(JSON.parse(value))
}

/** Whether a user wants this notification at all (in-app). */
export function wants(prefs: Preferences, category: Category, briefing?: BriefingKind): boolean {
  if (prefs.muted.includes(category)) return false
  if (briefing && !prefs.briefings[briefing]) return false
  return true
}

export const ALL_CATEGORIES = CATEGORIES
