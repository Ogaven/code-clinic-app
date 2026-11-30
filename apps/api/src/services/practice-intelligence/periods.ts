/** Kampala (UTC+3, no daylight saving) reporting periods used by the briefing. */
export const PERIODS = ['yesterday', 'today', 'tomorrow', 'week', 'month'] as const
export type PeriodKey = typeof PERIODS[number]

const DAY = 86_400_000

export function kampalaToday(now: Date): string {
  return new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 10)
}

export function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(day + 'T12:00:00Z') + days * DAY).toISOString().slice(0, 10)
}

export function isPeriod(value: unknown): value is PeriodKey {
  return typeof value === 'string' && (PERIODS as readonly string[]).includes(value)
}

export type PeriodRange = { period: PeriodKey; startDate: string; endDate: string; today: string; label: string }

export function periodRange(period: PeriodKey, now: Date): PeriodRange {
  const today = kampalaToday(now)
  switch (period) {
    case 'yesterday': { const d = shiftDay(today, -1); return { period, startDate: d, endDate: d, today, label: 'Yesterday' } }
    case 'today': return { period, startDate: today, endDate: today, today, label: 'Today' }
    case 'tomorrow': { const d = shiftDay(today, 1); return { period, startDate: d, endDate: d, today, label: 'Tomorrow' } }
    case 'week': {
      const weekday = new Date(today + 'T12:00:00Z').getUTCDay()
      const monday = shiftDay(today, -((weekday + 6) % 7))
      return { period, startDate: monday, endDate: shiftDay(monday, 6), today, label: 'This week' }
    }
    case 'month': {
      const y = Number(today.slice(0, 4))
      const m = Number(today.slice(5, 7))
      const last = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10)
      return { period, startDate: `${today.slice(0, 7)}-01`, endDate: last, today, label: 'This month' }
    }
  }
}

/** Whether the period is wholly past, wholly future, or includes today. */
export function timeframe(range: { startDate: string; endDate: string; today: string }): 'past' | 'future' | 'current' {
  if (range.endDate < range.today) return 'past'
  if (range.startDate > range.today) return 'future'
  return 'current'
}
