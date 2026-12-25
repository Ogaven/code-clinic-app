// ─────────────────────────────────────────────────────────────────────────
// CRM Automation — lead follow-up summary (Today / Overdue / Upcoming /
// Completed), read from the existing generic Task model.
//
// Task.entityId links to Lead.id only by convention (entityType === 'LEAD')
// — there is no Prisma relation between the two models (see schema.prisma).
// This module is the single read path for that convention: it fetches lead
// Tasks, then joins the corresponding Lead rows itself, so every caller sees
// the same lead context (name/phone/assignedTo) rather than re-deriving it.
//
// Tasks are already created for leads elsewhere (lead-intake.service.ts on
// intake); this module only reads and completes them — it does not create
// any new follow-up task type.
// ─────────────────────────────────────────────────────────────────────────
import { prisma } from '../lib/prisma'
import { startOfKampalaDay, endOfKampalaDay } from '../utils/kampala-time'

const LEAD_TASK = { entityType: 'LEAD' } as const

export interface LeadFollowUpItem {
  id: string
  title: string
  description: string | null
  dueAt: string | null
  status: string
  assignedToId: string | null
  leadId: string
  leadName: string | null
  leadPhone: string | null
}

export interface LeadFollowUpSummary {
  generatedAt: string
  counts: { dueToday: number; overdue: number; upcoming: number; completed: number }
  dueToday: LeadFollowUpItem[]
  overdue: LeadFollowUpItem[]
  upcoming: LeadFollowUpItem[]
  completed: LeadFollowUpItem[]
}

async function withLeadContext(tasks: Array<{ id: string; title: string; description: string | null; dueAt: Date | null; status: string; assignedToId: string | null; entityId: string }>): Promise<LeadFollowUpItem[]> {
  const leadIds = [...new Set(tasks.map(t => t.entityId))]
  const leads = leadIds.length
    ? await prisma.lead.findMany({ where: { id: { in: leadIds }, acquisitionCategory:'NEW_PATIENT', acquisitionReviewedAt:{not:null} }, select: { id: true, name: true, phone: true } })
    : []
  const leadById = new Map(leads.map(l => [l.id, l]))

  return tasks.filter(t => leadById.has(t.entityId)).map(t => ({
    id: t.id,
    title: t.title,
    description: t.description,
    dueAt: t.dueAt ? t.dueAt.toISOString() : null,
    status: t.status,
    assignedToId: t.assignedToId,
    leadId: t.entityId,
    leadName: leadById.get(t.entityId)?.name ?? null,
    leadPhone: leadById.get(t.entityId)?.phone ?? null,
  }))
}

export interface LeadFollowUpOptions {
  ownerId?: string
}

export async function buildLeadFollowUpSummary(options: LeadFollowUpOptions = {}): Promise<LeadFollowUpSummary> {
  const ownerFilter = options.ownerId ? { assignedToId: options.ownerId } : {}
  // Africa/Kampala day boundaries, not the host process's local time — see
  // utils/kampala-time.ts. endOfKampalaDay(today) === start of tomorrow.
  const today = startOfKampalaDay()
  const tomorrow = endOfKampalaDay()

  const [dueTodayRaw, overdueRaw, upcomingRaw, completedRaw] = await Promise.all([
    prisma.task.findMany({
      where:  { ...LEAD_TASK, ...ownerFilter, status: 'OPEN', dueAt: { gte: today, lt: tomorrow } },
      orderBy: { dueAt: 'asc' },
    }),
    prisma.task.findMany({
      where:  { ...LEAD_TASK, ...ownerFilter, status: 'OPEN', dueAt: { lt: today } },
      orderBy: { dueAt: 'asc' },
    }),
    prisma.task.findMany({
      where:  { ...LEAD_TASK, ...ownerFilter, status: 'OPEN', dueAt: { gte: tomorrow } },
      orderBy: { dueAt: 'asc' },
      take: 100,
    }),
    prisma.task.findMany({
      where:  { ...LEAD_TASK, ...ownerFilter, status: 'DONE' },
      orderBy: { completedAt: 'desc' },
      take: 50,
    }),
  ])

  const [dueToday, overdue, upcoming, completed] = await Promise.all([
    withLeadContext(dueTodayRaw), withLeadContext(overdueRaw), withLeadContext(upcomingRaw), withLeadContext(completedRaw),
  ])

  return {
    generatedAt: new Date().toISOString(),
    counts: { dueToday: dueToday.length, overdue: overdue.length, upcoming: upcoming.length, completed: completed.length },
    dueToday, overdue, upcoming, completed,
  }
}

export type FollowUpOutcome = 'CONTACTED' | 'NO_RESPONSE' | 'DECLINED' | 'REFERRED_TO_STAFF'
export const FOLLOW_UP_OUTCOMES = ['CONTACTED', 'NO_RESPONSE', 'DECLINED', 'REFERRED_TO_STAFF'] as const

export async function completeLeadFollowUp(taskId: string, input: {
  actorId: string; role: string; outcome: FollowUpOutcome; evidence: string; nextDueAt?: Date
}): Promise<{ id: string; status: string }> {
  if (!FOLLOW_UP_OUTCOMES.includes(input.outcome) || typeof input.evidence !== 'string' || input.evidence.trim().length < 5 || input.evidence.length > 1000) {
    throw new Error('Select an outcome and record what actually happened')
  }
  if (input.outcome === 'NO_RESPONSE' && (!input.nextDueAt || !Number.isFinite(input.nextDueAt.getTime()) || input.nextDueAt <= new Date())) {
    throw new Error('Set the next follow-up date and time')
  }
  return prisma.$transaction(async tx => {
    const task = await tx.task.findUnique({ where: { id: taskId } })
    if (!task || task.entityType !== 'LEAD' || task.status !== 'OPEN') throw new Error('Open follow-up task not found')
    if (input.role !== 'ADMIN' && task.assignedToId !== input.actorId) throw new Error('Only the assigned team member or an administrator can record this outcome')
    const lead = await tx.lead.findFirst({ where: { id: task.entityId, acquisitionCategory: 'NEW_PATIENT', acquisitionReviewedAt:{not:null} } })
    if (!lead) throw new Error('Lead requires classification before recording this outcome')
    const keepOpen = input.outcome === 'NO_RESPONSE'
    const status = keepOpen ? 'OPEN' : 'DONE'
    const saved = await tx.task.updateMany({
      where: { id: taskId, status: 'OPEN', assignedToId: task.assignedToId, dueAt: task.dueAt },
      data: keepOpen ? { dueAt: input.nextDueAt } : { status, completedAt: new Date() },
    })
    if (saved.count !== 1) throw new Error('Task changed; refresh and try again')
    await tx.auditLog.create({ data: {
      userId: input.actorId, action: 'CRM_FOLLOW_UP_OUTCOME', resource: 'Task', resourceId: taskId,
      entityType: 'LEAD', entityId: task.entityId,
      metadata: JSON.stringify({ outcome: input.outcome, evidence: input.evidence.trim(), nextDueAt: keepOpen ? input.nextDueAt : null, previousDueAt: task.dueAt }),
    } })
    return { id: taskId, status }
  })
}
