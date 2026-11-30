import { describe, expect, it } from 'vitest'
import {
  STAGE_BY_STATUS, isAttended, isUnresolvedPast, isWalkIn, lifecycleStage, noShowAllowed, occupiesTime, stageTimestampUpdates,
} from './lifecycle'

const at = (iso: string) => new Date(iso)

describe('canonical appointment lifecycle', () => {
  it('maps every stored status, including legacy ones, onto one canonical stage', () => {
    const statuses = ['PENDING', 'CONFIRMED', 'IN_PROGRESS', 'ARRIVED', 'WAITING', 'IN_OPERATORY', 'WITH_PROVIDER', 'SESSION_COMPLETE',
      'CHECKOUT', 'DEPARTED', 'COMPLETED', 'CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'CHECKED_IN', 'IN_CHAIR', 'READY_CHECKOUT', 'IMPORTED']
    for (const s of statuses) expect(STAGE_BY_STATUS[s], s).toBeDefined()
    expect(lifecycleStage('PENDING')).toBe('BOOKED')
    expect(lifecycleStage('CHECKED_IN')).toBe('ARRIVED')
    expect(lifecycleStage('IN_CHAIR')).toBe('SEATED')
    expect(lifecycleStage('READY_CHECKOUT')).toBe('COMPLETED')
    expect(lifecycleStage('DEPARTED')).toBe('CHECKED_OUT')
  })

  it('counts attendance once regardless of how many flow statuses a visit passed through', () => {
    for (const s of ['ARRIVED', 'WAITING', 'WITH_PROVIDER', 'SESSION_COMPLETE', 'DEPARTED', 'COMPLETED']) expect(isAttended(s)).toBe(true)
    for (const s of ['PENDING', 'CONFIRMED', 'NO_SHOW', 'IMPORTED']) expect(isAttended(s)).toBe(false)
    // A cancellation recorded after the patient arrived keeps the attendance.
    expect(isAttended('CANCELLED', at('2026-11-02T07:00:00Z'))).toBe(true)
    expect(occupiesTime('RESCHEDULED')).toBe(false)
    expect(occupiesTime('CONFIRMED')).toBe(true)
  })
})

describe('no-show protection', () => {
  const start = at('2026-11-30T09:00:00Z')
  it('refuses a no-show before the start time plus the grace period', () => {
    expect(noShowAllowed({ startAt: start, status: 'CONFIRMED' }, at('2026-11-30T08:30:00Z')).allowed).toBe(false)
    expect(noShowAllowed({ startAt: start, status: 'CONFIRMED' }, at('2026-11-30T09:10:00Z')).allowed).toBe(false)
    expect(noShowAllowed({ startAt: start, status: 'CONFIRMED' }, at('2026-11-30T09:16:00Z')).allowed).toBe(true)
  })
  it('refuses a no-show for a patient who already arrived', () => {
    expect(noShowAllowed({ startAt: start, status: 'CONFIRMED', arrivedAt: at('2026-11-30T08:55:00Z') }, at('2026-11-30T12:00:00Z')).allowed).toBe(false)
    expect(noShowAllowed({ startAt: start, status: 'WAITING' }, at('2026-11-30T12:00:00Z')).allowed).toBe(false)
  })
})

describe('stage timestamps', () => {
  const now = at('2026-11-30T10:00:00Z')
  const earlier = at('2026-11-30T09:00:00Z')
  it('keeps the first arrival and seating times when a status is repeated', () => {
    expect(stageTimestampUpdates('ARRIVED', { arrivedAt: earlier, withProviderAt: null, departedAt: null }, now)).toEqual({})
    expect(stageTimestampUpdates('WITH_PROVIDER', { arrivedAt: earlier, withProviderAt: earlier, departedAt: null }, now)).toEqual({})
    expect(stageTimestampUpdates('ARRIVED', { arrivedAt: null, withProviderAt: null, departedAt: null }, now)).toEqual({ arrivedAt: now })
  })
  it('records final checkout even after a session-complete time', () => {
    expect(stageTimestampUpdates('SESSION_COMPLETE', { arrivedAt: earlier, withProviderAt: earlier, departedAt: null }, now)).toEqual({ departedAt: now })
    expect(stageTimestampUpdates('SESSION_COMPLETE', { arrivedAt: earlier, withProviderAt: earlier, departedAt: earlier }, now)).toEqual({})
    expect(stageTimestampUpdates('DEPARTED', { arrivedAt: earlier, withProviderAt: earlier, departedAt: earlier }, now)).toEqual({ departedAt: now })
  })
})

describe('walk-ins and unresolved outcomes', () => {
  it('treats an attended appointment booked within two hours of its start as a walk-in', () => {
    const startAt = at('2026-11-30T09:00:00Z')
    expect(isWalkIn({ createdAt: at('2026-11-30T08:50:00Z'), startAt, status: 'ARRIVED' })).toBe(true)
    expect(isWalkIn({ createdAt: at('2026-11-30T09:20:00Z'), startAt, status: 'DEPARTED' })).toBe(true)
    expect(isWalkIn({ createdAt: at('2026-11-28T09:00:00Z'), startAt, status: 'ARRIVED' })).toBe(false)
    expect(isWalkIn({ createdAt: at('2026-11-30T08:50:00Z'), startAt, status: 'PENDING' })).toBe(false)
  })
  it('does not treat a record entered after the visit ended as a walk-in', () => {
    const startAt = at('2026-11-30T09:00:00Z')
    expect(isWalkIn({ createdAt: at('2026-12-02T09:00:00Z'), startAt, endAt: at('2026-11-30T09:30:00Z'), status: 'DEPARTED' })).toBe(false)
  })
  it('flags past bookings that never received an outcome', () => {
    const now = at('2026-11-30T12:00:00Z')
    expect(isUnresolvedPast({ endAt: at('2026-11-30T09:30:00Z'), status: 'CONFIRMED' }, now)).toBe(true)
    expect(isUnresolvedPast({ endAt: at('2026-11-30T11:30:00Z'), status: 'CONFIRMED' }, now)).toBe(false)
    expect(isUnresolvedPast({ endAt: at('2026-11-30T09:30:00Z'), status: 'NO_SHOW' }, now)).toBe(false)
  })
})
