import { describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@prisma/client'
import { createRecommendation } from '../services/practice-intelligence/recommendations'

const input = { evidenceKey: 'test:slot', title: 'Review schedule', proposedAction: 'REVIEW_SCHEDULE' }
function fixture() {
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    task: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({ id: 'task-1', title: input.title }) },
    user: { findFirst: vi.fn().mockResolvedValue({ id: 'staff-1' }) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  }
  const db = { task: { findFirst: vi.fn().mockResolvedValue(null) }, $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) }
  return { tx, db, prisma: db as unknown as PrismaClient }
}
describe('Direct administrator recommendation approval', () => {
  it('creates an approved assigned task and audit record', async () => {
    const { tx, prisma } = fixture()
    expect(await createRecommendation(prisma, input, 'admin-1', 'Approved', { assignedToId: 'staff-1' })).toMatchObject({ created: true })
    expect(tx.task.create).toHaveBeenCalledWith({ data: expect.objectContaining({ approvalStatus: 'APPROVED', assignedToId: 'staff-1', reviewedById: 'admin-1', reviewedAt: expect.any(Date) }) })
    expect(tx.auditLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ userId: 'admin-1', resourceId: 'task-1' }) })
  })
  it('rejects an ineligible assignee before writing', async () => {
    const { tx, prisma } = fixture()
    tx.user.findFirst.mockResolvedValue(null)
    await expect(createRecommendation(prisma, input, 'admin-1', 'Approved', { assignedToId: 'staff-1' })).rejects.toThrow('INVALID_ASSIGNEE')
    expect(tx.task.create).not.toHaveBeenCalled()
    expect(tx.auditLog.create).not.toHaveBeenCalled()
  })
  it('preserves pending review for legacy callers', async () => {
    const { tx, prisma } = fixture()
    await createRecommendation(prisma, input, 'staff-1')
    expect(tx.task.create).toHaveBeenCalledWith({ data: expect.objectContaining({ approvalStatus: 'PENDING_REVIEW' }) })
  })
  it('rejects duplicates found after acquiring the transaction lock', async () => {
    const { tx, prisma } = fixture()
    tx.task.findFirst.mockResolvedValue({ id: 'existing' })
    expect(await createRecommendation(prisma, input, 'admin-1', 'Approved', { assignedToId: 'staff-1' })).toEqual({ created: false, duplicateOf: 'existing' })
    expect(tx.$executeRaw).toHaveBeenCalledOnce()
    expect(tx.task.create).not.toHaveBeenCalled()
  })
})
