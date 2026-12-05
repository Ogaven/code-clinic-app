import type { PrismaClient, Task } from '@prisma/client'

/**
 * Creating an Action Centre recommendation, shared by the Action Centre
 * route and the staff assistant (Sarah) so both enforce the same rules.
 * Approval assigns work to staff; it never sends, books, moves or cancels
 * anything by itself. One open review per evidence key (also enforced by a
 * partial unique index) prevents duplicates across every entry point.
 */
export const ALLOWED_ACTIONS = new Set([
  'REVIEW_SCHEDULE', 'REVIEW_ATTENDANCE', 'REVIEW_CAPACITY', 'REVIEW_CRM',
  'FILL_SLOT', 'SCHEDULE_TREATMENT', 'SEND_REMINDER', 'RESCHEDULE_APPOINTMENT', 'RECALL_PATIENT', 'REBOOK_PATIENT', 'CORRECT_DATA',
])

export type RecommendationInput = { evidenceKey: unknown; title: unknown; description?: unknown; proposedAction: unknown }

export function validRecommendation(input: RecommendationInput): input is { evidenceKey: string; title: string; description?: string; proposedAction: string } {
  const { evidenceKey, title, description, proposedAction } = input
  return typeof evidenceKey === 'string' && /^[a-zA-Z0-9:_-]{1,120}$/.test(evidenceKey)
    && typeof title === 'string' && Boolean(title.trim()) && title.length <= 200
    && (description === undefined || (typeof description === 'string' && description.length <= 2000))
    && typeof proposedAction === 'string' && ALLOWED_ACTIONS.has(proposedAction)
}

export type CreateResult = { created: true; task: Task } | { created: false; duplicateOf: string | null }

export async function createRecommendation(
  db: PrismaClient,
  input: { evidenceKey: string; title: string; description?: string; proposedAction: string },
  actorId: string,
  note = 'Recommendation submitted for staff review',
  approval?: { assignedToId: string | null },
): Promise<CreateResult> {
  const existing = await db.task.findFirst({ where: { entityType: 'PRACTICE_INTELLIGENCE', entityId: input.evidenceKey, approvalStatus: { in: ['PENDING_REVIEW', 'APPROVED'] }, status: { not: 'DONE' } } })
  if (existing) return { created: false, duplicateOf: existing.id }
  try {
    const task = await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'pi:' + input.evidenceKey}))`
      const duplicate = await tx.task.findFirst({ where: { entityType: 'PRACTICE_INTELLIGENCE', entityId: input.evidenceKey, approvalStatus: { in: ['PENDING_REVIEW', 'APPROVED'] }, status: { not: 'DONE' } } })
      if (duplicate) return { duplicateOf: duplicate.id } as const
      if (approval?.assignedToId) {
        const staff = await tx.user.findFirst({ where: { id: approval.assignedToId, isActive: true, role: { in: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'] } } })
        if (!staff) throw new Error('INVALID_ASSIGNEE')
      }
      const created = await tx.task.create({ data: {
        entityType: 'PRACTICE_INTELLIGENCE', entityId: input.evidenceKey,
        title: input.title.trim(), description: input.description?.trim() ?? null,
        proposedAction: input.proposedAction, approvalStatus: approval ? 'APPROVED' : 'PENDING_REVIEW',
        ...(approval ? { assignedToId: approval.assignedToId, reviewedById: actorId, reviewedAt: new Date(), reviewNotes: 'Direct administrator approval; no automatic execution' } : {}),
      } })
      await tx.auditLog.create({ data: {
        userId: actorId, action: 'CREATE', resource: 'PRACTICE_INTELLIGENCE_TASK',
        resourceId: created.id, entityType: 'PRACTICE_INTELLIGENCE_TASK', entityId: created.id,
        entityName: created.title, actionType: 'CREATE', notes: note,
        ...(approval ? { fieldChanges: JSON.stringify({ approvalStatus: 'APPROVED', assignedToId: approval.assignedToId }) } : {}),
      } })
      return created
    })
    if ('duplicateOf' in task) return { created: false, duplicateOf: task.duplicateOf ?? null }
    return { created: true, task }
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: string }).code === 'P2002') return { created: false, duplicateOf: null }
    throw error
  }
}
