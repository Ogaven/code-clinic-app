/**
 * Canonical appointment lifecycle for Practice Intelligence.
 *
 *   Booked → Confirmed → Arrived → Seated → Completed → Checked out
 *
 * The database keeps every existing status so receptionist, doctor, Sarah and
 * calendar workflows are unchanged. This module maps them onto one canonical
 * stage so reporting never double counts a visit that passed through several
 * legacy and current statuses.
 */
export type LifecycleStage =
  | 'BOOKED' | 'CONFIRMED' | 'ARRIVED' | 'SEATED' | 'COMPLETED' | 'CHECKED_OUT'
  | 'CANCELLED' | 'RESCHEDULED' | 'NO_SHOW' | 'IMPORTED'

export const STAGE_BY_STATUS: Record<string, LifecycleStage> = Object.freeze({
  PENDING: 'BOOKED',
  CONFIRMED: 'CONFIRMED',
  ARRIVED: 'ARRIVED',
  CHECKED_IN: 'ARRIVED',
  WAITING: 'ARRIVED',
  IN_OPERATORY: 'SEATED',
  IN_CHAIR: 'SEATED',
  WITH_PROVIDER: 'SEATED',
  IN_PROGRESS: 'SEATED',
  SESSION_COMPLETE: 'COMPLETED',
  READY_CHECKOUT: 'COMPLETED',
  CHECKOUT: 'COMPLETED',
  COMPLETED: 'COMPLETED',
  DEPARTED: 'CHECKED_OUT',
  CANCELLED: 'CANCELLED',
  CANCELLED_RESCHEDULED: 'RESCHEDULED',
  RESCHEDULED: 'RESCHEDULED',
  NO_SHOW: 'NO_SHOW',
  IMPORTED: 'IMPORTED',
})

export const LIFECYCLE_ORDER: LifecycleStage[] = ['BOOKED', 'CONFIRMED', 'ARRIVED', 'SEATED', 'COMPLETED', 'CHECKED_OUT']

export function lifecycleStage(status: string): LifecycleStage {
  return STAGE_BY_STATUS[status] ?? 'BOOKED'
}

/** The patient physically attended (arrived or later). Counted once per appointment. */
export function isAttended(status: string, arrivedAt?: Date | null): boolean {
  const stage = lifecycleStage(status)
  if (stage === 'ARRIVED' || stage === 'SEATED' || stage === 'COMPLETED' || stage === 'CHECKED_OUT') return true
  // A cancellation recorded after arrival does not erase the attendance.
  return Boolean(arrivedAt) && stage !== 'NO_SHOW' && stage !== 'IMPORTED'
}

/** Still a live booking that occupies the dentist's time. */
export function occupiesTime(status: string): boolean {
  const stage = lifecycleStage(status)
  return stage !== 'CANCELLED' && stage !== 'RESCHEDULED' && stage !== 'NO_SHOW' && stage !== 'IMPORTED'
}

export function isCancelled(status: string): boolean {
  return lifecycleStage(status) === 'CANCELLED'
}

export function isRescheduled(status: string): boolean {
  return lifecycleStage(status) === 'RESCHEDULED'
}

export function isNoShow(status: string): boolean {
  return lifecycleStage(status) === 'NO_SHOW'
}

/** Minutes after the scheduled start before staff may record a no-show. */
export const NO_SHOW_GRACE_MINUTES = 15

/**
 * A no-show may only be recorded once the appointment start plus the grace
 * period has passed, and never for a patient who has already arrived.
 */
export function noShowAllowed(appointment: { startAt: Date; arrivedAt?: Date | null; status: string }, now = new Date()):
  { allowed: true } | { allowed: false; reason: string } {
  if (appointment.arrivedAt || isAttended(appointment.status, appointment.arrivedAt)) {
    return { allowed: false, reason: 'The patient has already arrived for this appointment' }
  }
  const earliest = appointment.startAt.getTime() + NO_SHOW_GRACE_MINUTES * 60_000
  if (now.getTime() < earliest) {
    return { allowed: false, reason: `A no-show can be recorded from ${NO_SHOW_GRACE_MINUTES} minutes after the scheduled start` }
  }
  return { allowed: true }
}

/**
 * Same-day walk-in or emergency: created on the spot, between two hours before
 * the start and the end of the visit, and attended. Records entered after the
 * visit ended are backdated entries, not walk-ins. Derived from creation time;
 * no flag is fabricated.
 */
export const WALK_IN_WINDOW_MINUTES = 120

export function isWalkIn(appointment: { createdAt: Date; startAt: Date; endAt?: Date; status: string; arrivedAt?: Date | null }): boolean {
  if (lifecycleStage(appointment.status) === 'IMPORTED') return false
  const created = appointment.createdAt.getTime()
  const start = appointment.startAt.getTime()
  const end = appointment.endAt?.getTime() ?? start + 60 * 60_000
  return created >= start - WALK_IN_WINDOW_MINUTES * 60_000 && created <= end && isAttended(appointment.status, appointment.arrivedAt)
}

/** An appointment in the past whose outcome (attended / no-show / cancelled) was never recorded. */
export function isUnresolvedPast(appointment: { endAt: Date; status: string }, now = new Date()): boolean {
  const stage = lifecycleStage(appointment.status)
  return appointment.endAt.getTime() < now.getTime() - 60 * 60_000 && (stage === 'BOOKED' || stage === 'CONFIRMED')
}

/**
 * Stage timestamps preserve the first recorded instant so a repeated click
 * never moves an arrival or seating time, and attendance is never counted twice.
 * Final departure is the last checkout instant.
 */
export function stageTimestampUpdates(
  nextStatus: string,
  existing: { arrivedAt: Date | null; withProviderAt: Date | null; departedAt: Date | null },
  now: Date,
): Partial<Record<'arrivedAt' | 'withProviderAt' | 'departedAt', Date>> {
  const updates: Partial<Record<'arrivedAt' | 'withProviderAt' | 'departedAt', Date>> = {}
  const stage = lifecycleStage(nextStatus)
  if ((stage === 'ARRIVED' || stage === 'SEATED' || stage === 'COMPLETED' || stage === 'CHECKED_OUT') && !existing.arrivedAt &&
      (nextStatus === 'ARRIVED' || nextStatus === 'CHECKED_IN')) {
    updates.arrivedAt = now
  }
  if ((nextStatus === 'WITH_PROVIDER' || nextStatus === 'IN_CHAIR') && !existing.withProviderAt) updates.withProviderAt = now
  if (nextStatus === 'DEPARTED' || nextStatus === 'COMPLETED') updates.departedAt = now
  else if (nextStatus === 'SESSION_COMPLETE' && !existing.departedAt) updates.departedAt = now
  return updates
}

export const REASON_REQUIRED_STATUSES = new Set(['CANCELLED', 'NO_SHOW', 'CANCELLED_RESCHEDULED', 'RESCHEDULED'])
