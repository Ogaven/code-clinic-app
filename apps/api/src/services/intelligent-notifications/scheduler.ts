import cron from 'node-cron'
import { prisma } from '../../lib/prisma'
import { loadBriefing } from '../practice-intelligence/briefing-loader'
import { dueBriefings, minuteOfDay, runEventChecks, sendBriefing } from './engine'
import { loadSchedule } from './settings'

/**
 * Intelligent notification scheduler (Kampala time). Every 10 minutes it
 * sends any briefing whose configured time has arrived and, during the
 * working day, re-evaluates the event rules. Both paths are idempotent:
 * deduplication keys stop a briefing or an unchanged condition from being
 * sent twice, so overlapping ticks or a restart are harmless.
 *
 * Only in-app notifications and existing staff push are produced. No
 * patient is ever contacted, and no SMS, WhatsApp or call is placed.
 */
let running = false

export async function tick(now = new Date()): Promise<void> {
  if (running) return
  running = true
  try {
    const schedule = await loadSchedule(prisma)
    if (!schedule.enabled) return
    const today = await loadBriefing(prisma, 'today', now)
    for (const kind of dueBriefings(schedule, now, { sessionsOver: today.sessionsOver })) {
      const r = await sendBriefing(prisma, kind, now)
      console.info(`[Notifications] ${kind} briefing: created=${r.created} suppressed=${r.suppressed}${'skipped' in r && r.skipped ? ` skipped="${r.skipped}"` : ''}`)
    }
    const minute = minuteOfDay(now)
    if (schedule.eventsEnabled && minute >= 7 * 60 && minute < 20 * 60) {
      const r = await runEventChecks(prisma, now, { schedule })
      if (r.created || r.grouped) console.info(`[Notifications] events: created=${r.created} grouped=${r.grouped} suppressed=${r.suppressed}`)
    }
  } catch (error) {
    console.error('[Notifications] scheduler tick failed:', (error as Error)?.message)
  } finally {
    running = false
  }
}

export function startIntelligentNotificationScheduler(): void {
  if (process.env.INTELLIGENT_NOTIFICATIONS_DISABLED === 'true') {
    console.info('[Notifications] scheduler disabled by INTELLIGENT_NOTIFICATIONS_DISABLED')
    return
  }
  cron.schedule('*/10 * * * *', () => { void tick() }, { timezone: 'Africa/Kampala' })
  console.info('[Notifications] intelligent notification scheduler started (Africa/Kampala, every 10 minutes)')
}
