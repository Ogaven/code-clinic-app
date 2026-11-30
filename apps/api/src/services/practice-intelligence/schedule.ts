import { mergeIntervals, type TimeInterval } from '../../utils/practice-capacity-metrics'

/**
 * Effective dentist availability, resolved with exactly the precedence the
 * booking engine (ai-suite/booking/booking.service.ts) uses to offer slots:
 *   1. Any per-day doctor_schedules rows → those rows are the source of truth
 *      (a missing or closed day is closed; missing times fall back to the
 *      doctor profile hours, then 08:00–18:00).
 *   2. No rows at all → the doctor profile workingDays / workingHours.
 * Capacity therefore matches the time patients can actually be booked into.
 * Profile-derived days are labelled so staff can confirm them explicitly.
 */
export type ScheduleSource = 'CONFIGURED' | 'PROFILE'

export type DoctorScheduleInput = {
  id: string
  name: string
  workingDays: string
  workingHours: string
  schedules: Array<{ dayOfWeek: number; isOpen: boolean; openTime: string | null; closeTime: string | null; breaks: unknown }>
}

export type DoctorDay = {
  doctorId: string
  day: string
  source: ScheduleSource
  open: boolean
  shift: TimeInterval | null
  breaks: TimeInterval[]
  blocked: TimeInterval[]
  availableMinutes: number
  /** A full working day removed by blocked time (absence / leave). */
  absent: boolean
  closedBySpecialDay: boolean
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/

function clockInstant(day: string, clock: string | null | undefined): number | null {
  if (!clock || !CLOCK.test(clock)) return null
  const t = Date.parse(`${day}T${clock}:00+03:00`)
  return Number.isFinite(t) ? t : null
}

export function profileHours(json: string, weekday: number): { start: string; end: string } | null {
  try {
    const parsed = JSON.parse(json) as Record<string, unknown>
    const perDay = parsed[String(weekday)] as { start?: unknown; end?: unknown } | undefined
    if (perDay && typeof perDay.start === 'string' && typeof perDay.end === 'string') return { start: perDay.start, end: perDay.end }
    if (typeof parsed.start === 'string' && typeof parsed.end === 'string') return { start: parsed.start, end: parsed.end }
    return null
  } catch {
    return null
  }
}

export function profileDays(json: string): number[] {
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed) ? parsed.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6) : []
  } catch {
    return []
  }
}

/** Kampala calendar days in [startDate, endDate]. */
export function kampalaDays(startDate: string, endDate: string): string[] {
  const days: string[] = []
  let cursor = Date.parse(startDate + 'T12:00:00Z')
  const last = Date.parse(endDate + 'T12:00:00Z')
  while (cursor <= last) {
    days.push(new Date(cursor).toISOString().slice(0, 10))
    cursor += 86_400_000
  }
  return days
}

export function weekdayOf(day: string): number {
  return new Date(day + 'T12:00:00Z').getUTCDay()
}

function overlapMinutes(a: TimeInterval[], within: TimeInterval): number {
  let total = 0
  for (const i of mergeIntervals(a)) {
    const s = Math.max(i.start, within.start)
    const e = Math.min(i.end, within.end)
    if (e > s) total += e - s
  }
  return total / 60_000
}

export function resolveDoctorDay(
  doctor: DoctorScheduleInput,
  day: string,
  blocks: Array<{ startAt: Date; endAt: Date }>,
  specialDay: { type: string; openTime: string | null; closeTime: string | null } | null,
): DoctorDay {
  const weekday = weekdayOf(day)
  const source: ScheduleSource = doctor.schedules.length > 0 ? 'CONFIGURED' : 'PROFILE'
  const base: DoctorDay = {
    doctorId: doctor.id, day, source, open: false, shift: null, breaks: [], blocked: [],
    availableMinutes: 0, absent: false, closedBySpecialDay: false,
  }
  if (specialDay?.type === 'DAY_OFF') return { ...base, closedBySpecialDay: true }

  let open: string | null = null
  let close: string | null = null
  let breaks: unknown = null
  if (source === 'CONFIGURED') {
    const row = doctor.schedules.find(s => s.dayOfWeek === weekday)
    if (!row || !row.isOpen) return base
    const fallback = profileHours(doctor.workingHours, weekday)
    open = row.openTime ?? fallback?.start ?? '08:00'
    close = row.closeTime ?? fallback?.end ?? '18:00'
    breaks = row.breaks
  } else {
    if (!profileDays(doctor.workingDays).includes(weekday)) return base
    const hours = profileHours(doctor.workingHours, weekday)
    if (!hours) return base
    open = hours.start
    close = hours.end
  }
  let start = clockInstant(day, open)
  let end = clockInstant(day, close)
  if (specialDay?.type === 'SPECIAL_WORKING') {
    const so = clockInstant(day, specialDay.openTime)
    const sc = clockInstant(day, specialDay.closeTime)
    if (start !== null && so !== null) start = Math.max(start, so)
    if (end !== null && sc !== null) end = Math.min(end, sc)
  }
  if (start === null || end === null || end <= start) return base
  const shift = { start, end }

  const breakIntervals: TimeInterval[] = []
  if (Array.isArray(breaks)) {
    for (const item of breaks) {
      const value = item as { start?: unknown; end?: unknown } | null
      const s = typeof value?.start === 'string' ? clockInstant(day, value.start) : null
      const e = typeof value?.end === 'string' ? clockInstant(day, value.end) : null
      if (s !== null && e !== null && e > s) breakIntervals.push({ start: s, end: e })
    }
  }
  const blocked = blocks
    .map(b => ({ start: Math.max(b.startAt.getTime(), shift.start), end: Math.min(b.endAt.getTime(), shift.end) }))
    .filter(b => b.end > b.start)
  const shiftMinutes = (shift.end - shift.start) / 60_000
  const unavailable = overlapMinutes([...breakIntervals, ...blocked], shift)
  const blockedMinutes = overlapMinutes(blocked, shift)
  return {
    ...base, open: true, shift, breaks: breakIntervals, blocked,
    availableMinutes: Math.max(0, Math.round(shiftMinutes - unavailable)),
    absent: blockedMinutes >= shiftMinutes - 1,
  }
}

/** Free intervals within a doctor day after removing breaks, blocks and live bookings. */
export function freeIntervals(day: DoctorDay, bookings: TimeInterval[]): TimeInterval[] {
  if (!day.open || !day.shift) return []
  const busy = mergeIntervals([...day.breaks, ...day.blocked, ...bookings])
  const free: TimeInterval[] = []
  let cursor = day.shift.start
  for (const b of busy) {
    if (b.end <= cursor) continue
    if (b.start >= day.shift.end) break
    if (b.start > cursor) free.push({ start: cursor, end: Math.min(b.start, day.shift.end) })
    cursor = Math.max(cursor, b.end)
  }
  if (cursor < day.shift.end) free.push({ start: cursor, end: day.shift.end })
  return free
}
