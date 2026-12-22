import type { Prisma, Task } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { needsTreatmentScheduling, treatmentSchedulingState } from '../utils/treatment-booking'
import { requiresHistoricalTreatmentReview, treatmentCurrentCaseStart, TREATMENT_REVIEW_ACTIVATION_EVENTS } from '../utils/treatment-followup'

export const SCHEDULING_TASK_TYPE = 'TREATMENT_SCHEDULING'
const SYSTEM_ACTOR = 'SYSTEM:treatment-scheduling'
const ONE_DAY = 86_400_000
export const schedulingTaskId = (planId: string) => 'treatment-scheduling:' + planId

export function isSchedulingCoordinator(user: { role: string; permissions?: string | null }): boolean {
  if (user.role === 'ADMIN') return true
  if (user.role !== 'RECEPTIONIST') return false
  try { return JSON.parse(user.permissions || '{}')?.treatmentPipeline !== false } catch { return false }
}

export async function schedulingCoordinators(tx: Prisma.TransactionClient) {
  const staff = await tx.user.findMany({
    where: { isActive: true, role: { in: ['ADMIN', 'RECEPTIONIST'] } },
    select: { id: true, role: true, permissions: true },
  })
  return staff.filter(isSchedulingCoordinator)
}

type TaskFields = Pick<Task, 'id' | 'status' | 'assignedToId' | 'dueAt' | 'description' | 'completedAt'>
export function schedulingTaskVersion(task: TaskFields | null): string | null {
  return task ? JSON.stringify([task.id, task.status, task.assignedToId, task.dueAt?.toISOString() ?? null, task.description, task.completedAt?.toISOString() ?? null]) : null
}

function auditFields(task: TaskFields | null) {
  return task ? { status: task.status, assignedToId: task.assignedToId, dueAt: task.dueAt?.toISOString() ?? null, action: task.description, completedAt: task.completedAt?.toISOString() ?? null } : {}
}

// All writes serialize on the procedure row, including explicit and legacy
// bookings. No clinical fields, patient communication or invoices are changed.
// Missing/disabled owners are never silently attributed to another clinician.
export async function reconcileSchedulingTask(
  tx: Prisma.TransactionClient,
  planId: string,
  actorId: string = SYSTEM_ACTOR,
  edit?: { ownerId: string; dueAt: Date; action: string; expectedVersion: string | null; expectedUpdatedAt: Date; doctorId?: string },
) {
  await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${planId} FOR UPDATE`
  const plan = await tx.treatmentPlan.findUnique({
    where: { id: planId },
    include: { patient: { select: { isActive: true } }, appointments: { select: { id: true, status: true, startAt: true, endAt: true } } },
  })
  const id = schedulingTaskId(planId)
  const existing = await tx.task.findUnique({ where: { id } })
  const state = plan && plan.patient.isActive && ['Planned', 'In Progress'].includes(plan.status)
    ? treatmentSchedulingState(plan, await requiresHistoricalTreatmentReview(tx, plan), plan.appointments)
    : 'inactive'
  const pending = needsTreatmentScheduling(state)
  if (edit && (!plan || (edit.doctorId && plan.doctorId !== edit.doctorId))) return { error: 'NOT_FOUND' as const }
  if (edit && (!pending || !plan || plan.updatedAt.getTime() !== edit.expectedUpdatedAt.getTime() || schedulingTaskVersion(existing) !== edit.expectedVersion)) return { error: 'STALE' as const }
  if (!pending) {
    if (!existing || existing.status !== 'OPEN') return { task: existing }
    const task = await tx.task.update({ where: { id }, data: { status: state === 'scheduled' || plan?.status === 'Completed' ? 'DONE' : 'DISMISSED', completedAt: new Date() } })
    if (plan) await tx.treatmentFollowUpEvent.create({ data: { treatmentPlanId: planId, actorId, eventType: 'SCHEDULING_TASK_CLOSED', previousValues: auditFields(existing), newValues: auditFields(task), outcome: state } })
    return { task }
  }
  const staff = await schedulingCoordinators(tx)
  const eligible = new Set(staff.map(s => s.id))
  if (edit && !eligible.has(edit.ownerId)) return { error: 'INVALID_OWNER' as const }
  // Preserve valid assignment on reopening, then the existing coordinator,
  // then the authorised staff member accepting the procedure. Only choose a
  // default when there is exactly one eligible receptionist; otherwise the
  // worklist explicitly flags an unassigned task for management.
  const receptionists = staff.filter(s => s.role === 'RECEPTIONIST')
  const ownerId = edit?.ownerId ?? [existing?.assignedToId, plan!.coordinatorId, actorId, receptionists.length === 1 ? receptionists[0].id : null].find((value): value is string => !!value && eligible.has(value)) ?? null
  const reopening = existing && existing.status !== 'OPEN'
  const now = new Date()
  const dueAt = edit?.dueAt ?? (!reopening ? existing?.dueAt : null) ?? (!existing ? plan!.followUpAt : null) ?? new Date(now.getTime() + ONE_DAY)
  const description = edit?.action ?? (!reopening ? existing?.description : null) ?? (state === 'next-visit' ? 'Arrange the next linked treatment visit' : 'Arrange booking for accepted treatment')
  const data = { assignedToId: ownerId, dueAt, description, status: 'OPEN', completedAt: null }
  if (existing && existing.status === 'OPEN' && existing.assignedToId === ownerId && existing.dueAt?.getTime() === dueAt.getTime() && existing.description === description) return { task: existing }
  const task = await tx.task.upsert({
    where: { id },
    create: { id, entityType: SCHEDULING_TASK_TYPE, entityId: planId, title: 'Treatment scheduling', ...data },
    update: data,
  })
  await tx.treatmentFollowUpEvent.create({ data: {
    treatmentPlanId: planId, actorId, eventType: !existing ? 'SCHEDULING_TASK_CREATED' : reopening ? 'SCHEDULING_TASK_REOPENED' : 'SCHEDULING_TASK_UPDATED',
    previousValues: auditFields(existing), newValues: auditFields(task), outcome: state,
  } })
  return { task }
}

// Bounded sweep covers clinical edits, patient deactivation, cancellation,
// external calendar changes and time-based transitions that bypass the
// explicit Stage 2 routes. Never creates a task for an unreviewed old record.
// A deterministic task ID and procedure lock make multiple workers harmless.
let cursor: string | undefined
let taskCursor: string | undefined
let running = false
const BATCH = 100
export async function reconcileTreatmentSchedulingBatch() {
  if (running) return
  running = true
  try {
    const plans = await prisma.treatmentPlan.findMany({
      where: {
        ...(cursor ? { id: { gt: cursor } } : {}),
        patient: { isActive: true }, status: { in: ['Planned', 'In Progress'] }, patientDecision: 'Accepted',
        OR: [{ createdAt: { gte: treatmentCurrentCaseStart() } }, { followUpAt: { not: null } }, { coordinationEvents: { some: { eventType: { in: TREATMENT_REVIEW_ACTIVATION_EVENTS } } } }],
      },
      select: { id: true }, orderBy: { id: 'asc' }, take: BATCH,
    })
    const open = await prisma.task.findMany({
      where: { entityType: SCHEDULING_TASK_TYPE, status: 'OPEN', ...(taskCursor ? { id: { gt: taskCursor } } : {}) },
      select: { id: true, entityId: true }, orderBy: { id: 'asc' }, take: BATCH,
    })
    for (const id of new Set([...plans.map(p => p.id), ...open.map(t => t.entityId)])) {
      try { await prisma.$transaction(tx => reconcileSchedulingTask(tx, id)) }
      catch (error) { console.error('[TreatmentScheduling] Reconciliation failed', id, error instanceof Error ? error.message : 'Unknown error') }
    }
    cursor = plans.length === BATCH ? plans[plans.length - 1].id : undefined
    taskCursor = open.length === BATCH ? open[open.length - 1].id : undefined
  } finally { running = false }
}
