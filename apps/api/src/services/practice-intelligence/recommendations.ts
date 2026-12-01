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
): Promise<CreateResult> {
  const existing = await db.task.findFirst({ where: { entityType: 'PRACTICE_INTELLIGENCE', entityId: input.evidenceKey, approvalStatus: 'PENDING_REVIEW' } })
  if (existing) return { created: false, duplicateOf: existing.id }
  try {
    const task = await db.$transaction(async tx => {
      const created = await tx.task.create({ data: {
        entityType: 'PRACTICE_INTELLIGENCE', entityId: input.evidenceKey,
        title: input.title.trim(), description: input.description?.trim() ?? null,
        proposedAction: input.proposedAction, approvalStatus: 'PENDING_REVIEW',
      } })
      await tx.auditLog.create({ data: {
        userId: actorId, action: 'CREATE', resource: 'PRACTICE_INTELLIGENCE_TASK',
        resourceId: created.id, entityType: 'PRACTICE_INTELLIGENCE_TASK', entityId: created.id,
        entityName: created.title, actionType: 'CREATE', notes: note,
      } })
      return created
    })
    return { created: true, task }
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: string }).code === 'P2002') return { created: false, duplicateOf: null }
    throw error
  }
}
