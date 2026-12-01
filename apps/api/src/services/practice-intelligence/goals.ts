import { randomUUID } from 'node:crypto'
import { kampalaDays, weekdayOf } from './schedule'

/**
 * Business Goals.
 *
 * Goals are stored as an append-only list of versions in the existing
 * app_settings table (key BUSINESS_GOALS_KEY), so no schema migration is
 * needed. Each version carries an effective date. A version only applies
 * once management has approved it. Reports for a past day always use the
 * version that was in force on that day, so changing a goal never rewrites
 * history.
 *
 * Before the first approved version exists, the two legacy production goals
 * (weekday and Saturday) are used unchanged. Existing configured goals are
 * therefore preserved.
 */
export const BUSINESS_GOALS_KEY = 'practice_business_goals_v1'
export const LEGACY_WEEKDAY_KEY = 'practice_weekday_production_goal_ugx'
export const LEGACY_SATURDAY_KEY = 'practice_saturday_production_goal_ugx'

export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED'

export type GoalTargets = {
  /** Accepted plans / presented plans, percent. */
  treatmentAcceptancePercent: number | null
  /** Attended / (attended + no-show), percent. */
  attendancePercent: number | null
  /** Booked chair time / available chair time, percent. */
  capacityUtilisationPercent: number | null
  /** Average internal patient feedback rating, 1–5. */
  satisfactionRating: number | null
  /** Collected payments / approved production, percent. Only reported where payment records exist. */
  collectionPercent: number | null
}

export type GoalVersion = {
  id: string
  effectiveFrom: string
  /** Production goal per weekday, index 0 = Sunday … 6 = Saturday. 0 means no goal that day. */
  dailyProductionUGX: number[]
  targets: GoalTargets
  note: string | null
  status: ApprovalStatus
  proposedById: string
  proposedByName: string
  proposedAt: string
  decidedById: string | null
  decidedByName: string | null
  decidedAt: string | null
  decisionNote: string | null
}

export type DayOverride = {
  id: string
  date: string
  goalUGX: number
  reason: string
  status: ApprovalStatus
  proposedById: string
  proposedByName: string
  proposedAt: string
  decidedById: string | null
  decidedByName: string | null
  decidedAt: string | null
}

export type GoalStore = { versions: GoalVersion[]; overrides: DayOverride[] }
export type LegacyGoals = { weekdayProductionGoalUGX: number | null; saturdayProductionGoalUGX: number | null }

export const EMPTY_TARGETS: GoalTargets = {
  treatmentAcceptancePercent: null, attendancePercent: null, capacityUtilisationPercent: null,
  satisfactionRating: null, collectionPercent: null,
}

export function parseStore(raw: string | null | undefined): GoalStore {
  if (!raw) return { versions: [], overrides: [] }
  try {
    const parsed = JSON.parse(raw) as Partial<GoalStore>
    return {
      versions: Array.isArray(parsed.versions) ? parsed.versions : [],
      overrides: Array.isArray(parsed.overrides) ? parsed.overrides : [],
    }
  } catch {
    return { versions: [], overrides: [] }
  }
}

export function parseLegacy(rows: Array<{ key: string; value: string }>): LegacyGoals {
  const value = (key: string) => {
    const raw = rows.find(r => r.key === key)?.value
    const n = raw === undefined ? NaN : Number(raw)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  return { weekdayProductionGoalUGX: value(LEGACY_WEEKDAY_KEY), saturdayProductionGoalUGX: value(LEGACY_SATURDAY_KEY) }
}

/** The legacy two-value configuration expressed as a weekday table, or null when it is not configured. */
export function legacyDaily(legacy: LegacyGoals): number[] | null {
  if (legacy.weekdayProductionGoalUGX === null && legacy.saturdayProductionGoalUGX === null) return null
  const wd = legacy.weekdayProductionGoalUGX ?? 0
  return [0, wd, wd, wd, wd, wd, legacy.saturdayProductionGoalUGX ?? 0]
}

/** Approved versions sorted by effective date, then by approval time (a later approval for the same date wins). */
function approvedVersions(store: GoalStore): GoalVersion[] {
  return store.versions
    .filter(v => v.status === 'APPROVED')
    .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || (a.decidedAt ?? '').localeCompare(b.decidedAt ?? ''))
}

export type ResolvedGoalSource = 'VERSION' | 'LEGACY' | 'NONE'

export function versionForDay(store: GoalStore, day: string): GoalVersion | null {
  let found: GoalVersion | null = null
  for (const v of approvedVersions(store)) if (v.effectiveFrom <= day) found = v
  return found
}

export type DayGoal = {
  day: string
  /** The management business target for this day (after approved overrides and closures). */
  businessGoalUGX: number | null
  source: ResolvedGoalSource
  versionId: string | null
  overrideId: string | null
  closed: boolean
  closureNote: string | null
}

export function resolveDayGoal(
  day: string, store: GoalStore, legacy: LegacyGoals,
  closures: Array<{ day: string; type: string; note?: string | null }>,
): DayGoal {
  const closure = closures.find(c => c.day === day && c.type === 'DAY_OFF') ?? null
  const version = versionForDay(store, day)
  const table = version ? version.dailyProductionUGX : legacyDaily(legacy)
  const source: ResolvedGoalSource = version ? 'VERSION' : table ? 'LEGACY' : 'NONE'
  const override = store.overrides
    .filter(o => o.status === 'APPROVED' && o.date === day)
    .sort((a, b) => (a.decidedAt ?? '').localeCompare(b.decidedAt ?? ''))
    .at(-1) ?? null
  if (closure) {
    return { day, businessGoalUGX: table ? 0 : null, source, versionId: version?.id ?? null, overrideId: null, closed: true, closureNote: closure.note ?? 'Clinic closed' }
  }
  if (override) {
    return { day, businessGoalUGX: override.goalUGX, source, versionId: version?.id ?? null, overrideId: override.id, closed: false, closureNote: null }
  }
  return {
    day, businessGoalUGX: table ? (table[weekdayOf(day)] ?? 0) : null, source,
    versionId: version?.id ?? null, overrideId: null, closed: false, closureNote: null,
  }
}

/**
 * Capacity-adjusted operational goal. The business goal stays the target;
 * the operational goal scales it to the dentist time actually available that
 * day (approved absences, closures, blocked time). It never exceeds the
 * business goal, and it is only produced when the normal capacity is known.
 */
export function operationalGoal(businessGoalUGX: number | null, availableMinutes: number, normalMinutes: number): number | null {
  if (businessGoalUGX === null) return null
  if (normalMinutes <= 0) return businessGoalUGX
  const ratio = Math.max(0, Math.min(1, availableMinutes / normalMinutes))
  return Math.round(businessGoalUGX * ratio)
}

export function goalsForRange(
  startDate: string, endDate: string, store: GoalStore, legacy: LegacyGoals,
  closures: Array<{ day: string; type: string; note?: string | null }>,
): { days: DayGoal[]; totalUGX: number | null } {
  const days = kampalaDays(startDate, endDate).map(d => resolveDayGoal(d, store, legacy, closures))
  const configured = days.some(d => d.businessGoalUGX !== null)
  return { days, totalUGX: configured ? days.reduce((s, d) => s + (d.businessGoalUGX ?? 0), 0) : null }
}

/** Targets in force on a given day. Unapproved targets are never returned. */
export function targetsForDay(store: GoalStore, day: string): GoalTargets {
  return versionForDay(store, day)?.targets ?? EMPTY_TARGETS
}

/** Weekly, monthly and annual totals implied by a weekday table, for the settings preview. */
export function impliedTotals(daily: number[], referenceDay: string) {
  const weekly = daily.reduce((s, n) => s + n, 0)
  const year = Number(referenceDay.slice(0, 4))
  const month = Number(referenceDay.slice(5, 7))
  const monthDays = kampalaDays(`${referenceDay.slice(0, 7)}-01`, new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10))
  const monthly = monthDays.reduce((s, d) => s + (daily[weekdayOf(d)] ?? 0), 0)
  const yearDays = kampalaDays(`${year}-01-01`, `${year}-12-31`)
  const annual = yearDays.reduce((s, d) => s + (daily[weekdayOf(d)] ?? 0), 0)
  return { weekly, monthly, annual, monthLabel: referenceDay.slice(0, 7), year }
}

// ── Mutations (pure; the route persists the returned store) ────────────────

export class GoalError extends Error {
  constructor(message: string, readonly status = 400) { super(message) }
}

type Actor = { id: string; name: string }

export function proposeVersion(store: GoalStore, input: {
  effectiveFrom: string; dailyProductionUGX: number[]; targets: GoalTargets; note: string | null
}, actor: Actor, today: string, now = new Date()): { store: GoalStore; version: GoalVersion } {
  if (input.effectiveFrom < today) {
    throw new GoalError('Goals cannot start in the past. Past reports keep the goal that applied at the time.')
  }
  if (store.versions.some(v => v.status === 'PENDING')) {
    throw new GoalError('A goal change is already waiting for approval. Approve or reject it first.', 409)
  }
  const version: GoalVersion = {
    id: randomUUID(), effectiveFrom: input.effectiveFrom, dailyProductionUGX: input.dailyProductionUGX,
    targets: input.targets, note: input.note, status: 'PENDING',
    proposedById: actor.id, proposedByName: actor.name, proposedAt: now.toISOString(),
    decidedById: null, decidedByName: null, decidedAt: null, decisionNote: null,
  }
  return { store: { ...store, versions: [...store.versions, version] }, version }
}

export function decideVersion(store: GoalStore, id: string, decision: 'APPROVED' | 'REJECTED', note: string | null, actor: Actor, today: string, now = new Date()): { store: GoalStore; version: GoalVersion } {
  const version = store.versions.find(v => v.id === id)
  if (!version) throw new GoalError('Goal change not found', 404)
  if (version.status !== 'PENDING') throw new GoalError('This goal change has already been decided', 409)
  if (decision === 'APPROVED' && version.effectiveFrom < today) {
    throw new GoalError('The effective date has passed. Reject this change and propose it again with a current date.', 409)
  }
  const decided: GoalVersion = { ...version, status: decision, decidedById: actor.id, decidedByName: actor.name, decidedAt: now.toISOString(), decisionNote: note }
  return { store: { ...store, versions: store.versions.map(v => (v.id === id ? decided : v)) }, version: decided }
}

export function proposeOverride(store: GoalStore, input: { date: string; goalUGX: number; reason: string }, actor: Actor, today: string, now = new Date()): { store: GoalStore; override: DayOverride } {
  if (input.date < today) throw new GoalError('Day goals cannot be changed for past days.')
  if (store.overrides.some(o => o.status === 'PENDING' && o.date === input.date)) {
    throw new GoalError('A change for this day is already waiting for approval.', 409)
  }
  const override: DayOverride = {
    id: randomUUID(), date: input.date, goalUGX: input.goalUGX, reason: input.reason, status: 'PENDING',
    proposedById: actor.id, proposedByName: actor.name, proposedAt: now.toISOString(),
    decidedById: null, decidedByName: null, decidedAt: null,
  }
  return { store: { ...store, overrides: [...store.overrides, override] }, override }
}

export function decideOverride(store: GoalStore, id: string, decision: 'APPROVED' | 'REJECTED', actor: Actor, today: string, now = new Date()): { store: GoalStore; override: DayOverride } {
  const override = store.overrides.find(o => o.id === id)
  if (!override) throw new GoalError('Day goal change not found', 404)
  if (override.status !== 'PENDING') throw new GoalError('This day goal change has already been decided', 409)
  if (decision === 'APPROVED' && override.date < today) throw new GoalError('That day has passed.', 409)
  const decided: DayOverride = { ...override, status: decision, decidedById: actor.id, decidedByName: actor.name, decidedAt: now.toISOString() }
  return { store: { ...store, overrides: store.overrides.map(o => (o.id === id ? decided : o)) }, override: decided }
}

// ── Direct saves by administrators with goal-management authority ───────────

/**
 * Per-user permission flag (User.permissions JSON). Administrators hold
 * direct goal authority by default; setting the flag to false makes an
 * administrator a delegated user whose changes go through proposal and
 * approval instead. Non-administrators never hold it.
 */
export const GOAL_AUTHORITY_PERMISSION = 'businessGoalsDirect'

export function hasDirectGoalAuthority(user: { role: string; permissions?: string | null }): boolean {
  if (user.role !== 'ADMIN') return false
  try {
    const perms = JSON.parse(user.permissions || '{}') as Record<string, unknown>
    return perms[GOAL_AUTHORITY_PERMISSION] !== false
  } catch {
    return true
  }
}

const DIRECT_NOTE = 'Saved directly by an administrator with goal-management authority'

/**
 * A goal version that takes effect immediately on its effective date. It is
 * recorded exactly like an approved proposal (same history, same audit
 * trail), with the saving administrator as both proposer and decider, so
 * historical reporting is unchanged. Delegated proposals already waiting are
 * left untouched for their own decision.
 */
export function saveVersionDirect(store: GoalStore, input: {
  effectiveFrom: string; dailyProductionUGX: number[]; targets: GoalTargets; note: string | null
}, actor: Actor, today: string, now = new Date()): { store: GoalStore; version: GoalVersion } {
  if (input.effectiveFrom < today) {
    throw new GoalError('Goals cannot start in the past. Past reports keep the goal that applied at the time.')
  }
  const at = now.toISOString()
  const version: GoalVersion = {
    id: randomUUID(), effectiveFrom: input.effectiveFrom, dailyProductionUGX: input.dailyProductionUGX,
    targets: input.targets, note: input.note, status: 'APPROVED',
    proposedById: actor.id, proposedByName: actor.name, proposedAt: at,
    decidedById: actor.id, decidedByName: actor.name, decidedAt: at, decisionNote: DIRECT_NOTE,
  }
  return { store: { ...store, versions: [...store.versions, version] }, version }
}

export function saveOverrideDirect(store: GoalStore, input: { date: string; goalUGX: number; reason: string }, actor: Actor, today: string, now = new Date()): { store: GoalStore; override: DayOverride } {
  if (input.date < today) throw new GoalError('Day goals cannot be changed for past days.')
  const at = now.toISOString()
  const override: DayOverride = {
    id: randomUUID(), date: input.date, goalUGX: input.goalUGX, reason: input.reason, status: 'APPROVED',
    proposedById: actor.id, proposedByName: actor.name, proposedAt: at,
    decidedById: actor.id, decidedByName: actor.name, decidedAt: at,
  }
  return { store: { ...store, overrides: [...store.overrides, override] }, override }
}
