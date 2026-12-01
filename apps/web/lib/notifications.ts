'use client'

import {
  AlertTriangle, BarChart3, BrainCircuit, CalendarClock, ClipboardList, HeartHandshake, Settings2, Stethoscope, Trophy,
  type LucideIcon,
} from 'lucide-react'

/** Mirrors apps/api/src/services/intelligent-notifications/categories.ts. */
export type Category =
  | 'PRACTICE_INTELLIGENCE' | 'BUSINESS' | 'APPOINTMENTS' | 'TREATMENT' | 'TASKS' | 'PATIENT_EXPERIENCE' | 'ACHIEVEMENTS' | 'SYSTEM'

export type NotificationItem = {
  id: string
  type: string
  title: string
  body: string
  isRead: boolean
  href: string | null
  createdAt: string
  category: Category
  categoryLabel: string
  priority: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT'
  kind: 'briefing' | 'event' | 'digest' | null
  canAskSarah: boolean
  items?: Array<{ title: string; body: string; href: string; category: Category }>
}

export type Feed = {
  notifications: NotificationItem[]
  unread: number
  unreadByCategory: Partial<Record<Category, number>>
  categories: Array<{ key: Category; label: string }>
  nextBefore: string | null
}

export const CATEGORY_META: Record<Category, { icon: LucideIcon; tint: string; ring: string; short: string }> = {
  PRACTICE_INTELLIGENCE: { icon: BrainCircuit, tint: 'from-indigo-500 to-cyan-400', ring: 'text-indigo-600 bg-indigo-50 dark:bg-indigo-400/15 dark:text-indigo-200', short: 'Intelligence' },
  BUSINESS: { icon: BarChart3, tint: 'from-sky-500 to-blue-600', ring: 'text-sky-700 bg-sky-50 dark:bg-sky-400/15 dark:text-sky-200', short: 'Business' },
  APPOINTMENTS: { icon: CalendarClock, tint: 'from-cyan-400 to-teal-500', ring: 'text-teal-700 bg-teal-50 dark:bg-teal-400/15 dark:text-teal-200', short: 'Appointments' },
  TREATMENT: { icon: Stethoscope, tint: 'from-violet-500 to-fuchsia-500', ring: 'text-violet-700 bg-violet-50 dark:bg-violet-400/15 dark:text-violet-200', short: 'Treatment' },
  TASKS: { icon: ClipboardList, tint: 'from-amber-400 to-orange-500', ring: 'text-amber-700 bg-amber-50 dark:bg-amber-400/15 dark:text-amber-200', short: 'Tasks' },
  PATIENT_EXPERIENCE: { icon: HeartHandshake, tint: 'from-rose-400 to-pink-500', ring: 'text-rose-700 bg-rose-50 dark:bg-rose-400/15 dark:text-rose-200', short: 'Experience' },
  ACHIEVEMENTS: { icon: Trophy, tint: 'from-emerald-400 to-lime-400', ring: 'text-emerald-700 bg-emerald-50 dark:bg-emerald-400/15 dark:text-emerald-200', short: 'Achievements' },
  SYSTEM: { icon: Settings2, tint: 'from-slate-400 to-slate-600', ring: 'text-slate-700 bg-slate-100 dark:bg-white/10 dark:text-slate-200', short: 'System' },
}
export const URGENT_ICON = AlertTriangle

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api-proxy${path}`, {
    ...init, cache: 'no-store',
    headers: { Authorization: `Bearer ${localStorage.getItem('cc_token') ?? ''}`, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((body as { error?: string }).error || `Request failed (${res.status})`)
  return body as T
}

export const notificationsApi = {
  feed: (opts: { category?: string; unread?: boolean; before?: string | null; limit?: number } = {}) => {
    const q = new URLSearchParams()
    if (opts.category && opts.category !== 'ALL') q.set('category', opts.category)
    if (opts.unread) q.set('unread', '1')
    if (opts.before) q.set('before', opts.before)
    q.set('limit', String(opts.limit ?? 30))
    return call<Feed>(`/notifications?${q}`)
  },
  read: (id: string) => call(`/notifications/${id}/read`, { method: 'PUT' }),
  readAll: (category?: string) => call<{ updated: number }>('/notifications/read-all', { method: 'PUT', body: JSON.stringify(category && category !== 'ALL' ? { category } : {}) }),
  preferences: () => call<{ preferences: Preferences; categories: Array<{ key: Category; label: string }>; briefings: BriefingKind[] }>('/notifications/preferences'),
  savePreferences: (preferences: Preferences) => call<{ preferences: Preferences }>('/notifications/preferences', { method: 'PUT', body: JSON.stringify({ preferences }) }),
  schedule: () => call<{ schedule: Schedule; defaults: Schedule }>('/notifications/schedule'),
  saveSchedule: (schedule: Schedule) => call<{ schedule: Schedule }>('/notifications/schedule', { method: 'PUT', body: JSON.stringify({ schedule }) }),
  preview: (kind: BriefingKind) => call<{ skipped: string | null; previews: Array<{ audience: string; title: string; body: string; href: string }> }>(`/notifications/briefings/${kind}/preview`),
  sendToMe: (kind: BriefingKind) => call<{ sent: number; skipped?: string }>(`/notifications/briefings/${kind}/send-to-me`, { method: 'POST' }),
}

export type BriefingKind = 'morning' | 'midday' | 'tomorrow' | 'endOfDay' | 'weekly' | 'monthly'
export const BRIEFING_LABELS: Record<BriefingKind, string> = {
  morning: 'Morning briefing', midday: 'Midday briefing', tomorrow: "Tomorrow's preparation", endOfDay: 'End-of-day briefing', weekly: 'Weekly summary', monthly: 'Monthly summary',
}
export type Preferences = { muted: Category[]; briefings: Record<BriefingKind, boolean>; push: boolean }
export type Schedule = {
  enabled: boolean
  eventsEnabled: boolean
  times: { morning: string; midday: string; tomorrow: string; endOfDay: string }
  weekly: { weekday: number; time: string }
  monthly: { day: number; time: string }
  briefings: Record<BriefingKind, boolean>
  thresholds: { openTimeMinutes: number; shortfallPercent: number; absenceMinutes: number; taskEscalationHours: number; lowRatingMax: number }
  cooldownHours: number
}

export function timeAgo(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`
  if (s < 7 * 86_400) return `${Math.floor(s / 86_400)} d ago`
  return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Africa/Kampala' })
}

export function kampalaStamp(iso: string): string {
  return new Date(iso).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kampala' })
}

/** Opens the floating Sarah assistant, optionally about a notification or with a question. */
export type SarahOpenDetail = { notificationId?: string; prompt?: string; title?: string }
export function openSarah(detail: SarahOpenDetail = {}) {
  window.dispatchEvent(new CustomEvent<SarahOpenDetail>('sarah:open', { detail }))
}

/** Lets every bell refresh together after a change elsewhere. */
export const NOTIFICATIONS_CHANGED = 'cc-notifications-changed'
export const announceNotificationsChanged = () => window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED))
