import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { taskFindMany, taskFindUnique, taskUpdate, leadFindMany, leadFindFirst, auditCreate } = vi.hoisted(() => ({
  taskFindMany: vi.fn(), taskFindUnique: vi.fn(), taskUpdate: vi.fn(), leadFindMany: vi.fn(), leadFindFirst: vi.fn(), auditCreate: vi.fn(),
}))
vi.mock('../../lib/prisma', () => ({
  prisma: {
    task: { findMany: taskFindMany, findUnique: taskFindUnique, updateMany: taskUpdate },
    lead: { findMany: leadFindMany },
    $transaction: (fn: any) => fn({ task: { findUnique:taskFindUnique, updateMany:taskUpdate }, lead:{findFirst:leadFindFirst}, auditLog:{create:auditCreate} }),
  },
}))
import { buildLeadFollowUpSummary, completeLeadFollowUp } from '../../crm-automation/lead-followups.service'

beforeEach(() => {
  vi.clearAllMocks()
  leadFindMany.mockResolvedValue([{ id: 'lead-1', name: 'Jane Doe', phone: '+256700000000' }])
})

describe('buildLeadFollowUpSummary — buckets Task rows by due date, joins Lead context', () => {
  it('buckets into dueToday/overdue/upcoming/completed and attaches lead name/phone', async () => {
    taskFindMany
      .mockResolvedValueOnce([{ id: 't-today', title: 'Call back', description: null, dueAt: new Date(), status: 'OPEN', assignedToId: 'u1', entityId: 'lead-1' }])
      .mockResolvedValueOnce([{ id: 't-overdue', title: 'Follow up', description: null, dueAt: new Date(Date.now() - 86400000), status: 'OPEN', assignedToId: 'u1', entityId: 'lead-1' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])

    const summary = await buildLeadFollowUpSummary()

    expect(summary.counts).toEqual({ dueToday: 1, overdue: 1, upcoming: 0, completed: 0 })
    expect(summary.dueToday[0]).toMatchObject({ id: 't-today', leadId: 'lead-1', leadName: 'Jane Doe', leadPhone: '+256700000000' })
    expect(summary.overdue[0]).toMatchObject({ id: 't-overdue', leadId: 'lead-1' })
  })

  it('scopes to a single owner when ownerId is provided', async () => {
    taskFindMany.mockResolvedValue([])
    await buildLeadFollowUpSummary({ ownerId: 'user-2' })
    for (const call of taskFindMany.mock.calls) {
      expect(call[0].where).toMatchObject({ entityType: 'LEAD', assignedToId: 'user-2' })
    }
  })

  it('excludes tasks with no verified acquisition record', async () => {
    leadFindMany.mockResolvedValue([])
    taskFindMany
      .mockResolvedValueOnce([{ id: 't-orphan', title: 'Call back', description: null, dueAt: new Date(), status: 'OPEN', assignedToId: null, entityId: 'lead-missing' }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])

    const summary = await buildLeadFollowUpSummary()
    expect(summary.dueToday).toEqual([])
    expect(leadFindMany).toHaveBeenCalledWith(expect.objectContaining({where:expect.objectContaining({acquisitionCategory:'NEW_PATIENT'})}))
  })
})

describe('buildLeadFollowUpSummary — day boundaries are Africa/Kampala, not host-process local time', () => {
  afterEach(() => { vi.useRealTimers() })

  // Regression: this service used to compute "today"/"tomorrow" via
  // new Date().setHours(0,0,0,0), which follows the test/host process's TZ
  // (often UTC in CI) rather than Africa/Kampala (UTC+3, no DST). Kampala is
  // ahead of UTC, so in the ~3-hour window after UTC midnight but before
  // Kampala midnight has actually rolled — no, more precisely: any UTC
  // instant from 21:00 to 23:59 already belongs to the *next* Kampala
  // calendar day. A UTC-local "today" calculation would misclassify a
  // follow-up due right at that boundary as Overdue/Upcoming a full day
  // off. Fixed by routing through utils/kampala-time.ts's
  // startOfKampalaDay/endOfKampalaDay, which do explicit UTC+3 arithmetic
  // independent of process.env.TZ.
  it('treats a task due at Kampala midnight as "due today", using the Kampala day boundary rather than the UTC day boundary', async () => {
    // 2026-06-15T22:15:00Z UTC == 2026-06-16T01:15:00 Kampala (UTC+3) — i.e.
    // the Kampala calendar day is already the 16th, while the UTC calendar
    // day is still the 15th.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-06-15T22:15:00.000Z'))
    taskFindMany.mockResolvedValue([])

    await buildLeadFollowUpSummary()

    // Kampala midnight for the 16th is 2026-06-15T21:00:00Z (00:00 + a
    // UTC-3 shift back); the next Kampala midnight (the "tomorrow" bound) is
    // 2026-06-16T21:00:00Z. A UTC-local implementation would instead have
    // used 2026-06-15T00:00:00Z / 2026-06-16T00:00:00Z — 21 hours off.
    const expectedTodayStart = new Date('2026-06-15T21:00:00.000Z')
    const expectedTomorrowStart = new Date('2026-06-16T21:00:00.000Z')

    const [dueTodayCall, overdueCall, upcomingCall] = taskFindMany.mock.calls
    expect(dueTodayCall[0].where.dueAt).toEqual({ gte: expectedTodayStart, lt: expectedTomorrowStart })
    expect(overdueCall[0].where.dueAt).toEqual({ lt: expectedTodayStart })
    expect(upcomingCall[0].where.dueAt).toEqual({ gte: expectedTomorrowStart })
  })
})

describe('completeLeadFollowUp — outcomes and evidence', () => {
  const input = { actorId:'u1', role:'RECEPTIONIST', outcome:'CONTACTED' as const, evidence:'Discussed appointment by phone' }
  const task = {id:'t1', entityType:'LEAD', entityId:'lead-1', status:'OPEN', assignedToId:'u1', dueAt:null}
  beforeEach(() => { taskFindUnique.mockResolvedValue(task); leadFindFirst.mockResolvedValue({id:'lead-1'}); taskUpdate.mockResolvedValue({count:1}) })
  it('records an outcome atomically with completion', async () => {
    expect(await completeLeadFollowUp('t1', input)).toEqual({id:'t1',status:'DONE'})
    expect(taskUpdate).toHaveBeenCalledWith(expect.objectContaining({data:{status:'DONE',completedAt:expect.any(Date)}}))
    expect(auditCreate).toHaveBeenCalledWith(expect.objectContaining({data:expect.objectContaining({action:'CRM_FOLLOW_UP_OUTCOME',userId:'u1'})}))
  })
  it('rejects another owner, missing evidence, or non-lead tasks', async () => {
    await expect(completeLeadFollowUp('t1',{...input,actorId:'u2'})).rejects.toThrow('assigned')
    await expect(completeLeadFollowUp('t1',{...input,evidence:''})).rejects.toThrow('outcome')
    taskFindUnique.mockResolvedValue({...task,entityType:'PATIENT'})
    await expect(completeLeadFollowUp('t1',input)).rejects.toThrow('not found')
    expect(taskUpdate).not.toHaveBeenCalled()
  })
  it('retains an open next action when the patient did not respond', async () => {
    const nextDueAt=new Date(Date.now()+86400000)
    expect(await completeLeadFollowUp('t1',{...input,outcome:'NO_RESPONSE',nextDueAt})).toEqual({id:'t1',status:'OPEN'})
    expect(taskUpdate).toHaveBeenCalledWith(expect.objectContaining({data:{dueAt:nextDueAt}}))
    await expect(completeLeadFollowUp('t1',{...input,outcome:'NO_RESPONSE'})).rejects.toThrow('next follow-up')
  })
  it('does not duplicate an outcome when a concurrent update wins', async () => {
    taskUpdate.mockResolvedValue({count:0})
    await expect(completeLeadFollowUp('t1',input)).rejects.toThrow('Task changed')
    expect(auditCreate).not.toHaveBeenCalled()
  })
})
