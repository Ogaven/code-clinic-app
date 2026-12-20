import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'
import { logAudit } from '../services/audit.service'

process.env.OPENAI_API_KEY ??= 'test-key-not-real'

const { prismaMock, authenticatedDoctorId } = vi.hoisted(() => ({
  prismaMock: {
    treatmentPlan: { findFirst: vi.fn(), updateMany: vi.fn(), findUniqueOrThrow: vi.fn() },
    user: { findFirst: vi.fn() },
    treatmentFollowUpEvent: { create: vi.fn() },
    $transaction: vi.fn(),
  },
  authenticatedDoctorId: vi.fn(),
}))
// This suite isolates the Stage 1 HTTP/CRM boundary. The real scheduling
// task transaction, lock, and persistence are covered by
// treatment-scheduling-postgres.test.ts (disposable PostgreSQL).
const { reconcileSchedulingTask } = vi.hoisted(() => ({ reconcileSchedulingTask: vi.fn() }))
vi.mock('../services/treatment-scheduling-task.service', async importOriginal => ({
  ...await importOriginal<typeof import('../services/treatment-scheduling-task.service')>(),
  reconcileSchedulingTask,
}))
vi.mock('../lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('../lib/doctor-access', () => ({ authenticatedDoctorId }))
vi.mock('../services/audit.service', () => ({ logAudit: vi.fn() }))
vi.mock('../services/notification.service', () => ({ notifyUsers: vi.fn() }))
vi.mock('../services/push.service', () => ({ sendPushToUser: vi.fn() }))
const { syncTreatmentPlanStatusFromPipeline } = vi.hoisted(() => ({ syncTreatmentPlanStatusFromPipeline: vi.fn() }))
vi.mock('../crm-automation/patient-tags.service', () => ({ syncTreatmentPlanStatusFromPipeline }))
vi.mock('../middleware/auth', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = currentUser; next() },
}))
let currentUser: any
import router from '../routes/pipeline'

let server: Server
let origin: string
beforeAll(async () => {
  const app = express()
  app.use(express.json(), router)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
  origin = `http://127.0.0.1:${(server.address() as any).port}`
})
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) })
beforeEach(() => {
  vi.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
  syncTreatmentPlanStatusFromPipeline.mockResolvedValue(undefined)
  reconcileSchedulingTask.mockResolvedValue({ task: null })
  currentUser = { id: 'staff-1', role: 'RECEPTIONIST', firstName: 'Front', lastName: 'Desk' }
})
function resolve(body: any) {
  return fetch(`${origin}/treatment/plan-1/follow-up/resolve`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}
describe('treatment coordination HTTP access and clinical holds', () => {
  function coordinate(body: any) {
    return fetch(`${origin}/treatment/plan-1/coordination`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
  }
  it('rejects patient role without touching treatment records', async () => {
    currentUser.role = 'PATIENT'
    expect((await coordinate({ nextAction: 'Call patient' })).status).toBe(403)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
  })
  it('rejects receptionist tokens with the treatment pipeline permission disabled', async () => {
    currentUser.permissions = JSON.stringify({ treatmentPipeline: false })
    expect((await coordinate({ nextAction: 'Call patient' })).status).toBe(403)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
  })
  it('blocks a signed-in dentist whose staff account is no longer active', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue('doctor-a')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({ id: 'plan-1', doctorId: 'doctor-a', clinicalReviewRequired: true })
    prismaMock.user.findFirst.mockResolvedValue(null)
    expect((await coordinate({ clinicalReviewRequired: false })).status).toBe(403)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('does not let reception clear a doctor clinical hold', async () => {
    expect((await coordinate({ clinicalReviewRequired: false })).status).toBe(403)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
  })
  it('rejects an inactive or unauthorized follow-up coordinator', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null)
    expect((await coordinate({ coordinatorId: 'inactive-user' })).status).toBe(400)
    expect(prismaMock.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: 'inactive-user', isActive: true }),
    }))
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('does not create a coordination event if another staff member changed the plan', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 0 })
    const response = await coordinate({ nextAction: 'Call tomorrow' })
    expect(response.status).toBe(409)
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('saves coordination changes and a durable event together', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({
      id: 'plan-1', patientDecision: 'Accepted', decisionReason: null,
      coordinatorId: null, nextAction: 'Call tomorrow',
      clinicalReviewRequired: false, followUpAt: null,
    })
    const response = await coordinate({ nextAction: 'Call tomorrow' })
    expect(response.status).toBe(200)
    expect(prismaMock.treatmentPlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ doctorId: 'doctor-a', patientDecision: 'Accepted' }),
      data: { nextAction: 'Call tomorrow' },
    }))
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'COORDINATION_UPDATED', actorId: 'staff-1',
        newValues: expect.objectContaining({ nextAction: 'Call tomorrow' }),
      }),
    }))
  })
  it('blocks routine scheduling while a clinical hold remains active', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: true, followUpAt: null,
    })
    const response = await coordinate({ followUpAt: '2030-12-01' })
    expect(response.status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('requires doctor identity for doctor coordination edits', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue(null)
    const response = await coordinate({ nextAction: 'Review treatment' })
    expect(response.status).toBe(404)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
  })
  it('allows a doctor to clear a clinical hold and records the change', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue('doctor-a')
    prismaMock.user.findFirst.mockResolvedValue({ id: 'staff-1' })
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: true, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({
      id: 'plan-1', patientDecision: 'Accepted', decisionReason: null,
      coordinatorId: null, nextAction: null, clinicalReviewRequired: false,
      followUpAt: null,
    })
    const response = await coordinate({ clinicalReviewRequired: false })
    expect(response.status).toBe(200)
    expect(reconcileSchedulingTask).toHaveBeenCalledWith(prismaMock, 'plan-1', 'staff-1')
    expect(prismaMock.treatmentPlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ doctorId: 'doctor-a', clinicalReviewRequired: true }),
      data: { clinicalReviewRequired: false },
    }))
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'CLINICAL_REVIEW_CLEARED', actorId: 'staff-1',
        newValues: expect.objectContaining({ clinicalReviewRequired: false }),
      }),
    }))
  })
  it('does not let a doctor edit another doctor\'s treatment coordination', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue('doctor-a')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(null)
    const response = await coordinate({ nextAction: 'Call patient' })
    expect(response.status).toBe(404)
    expect(prismaMock.treatmentPlan.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'plan-1', doctorId: 'doctor-a' },
    }))
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects malformed coordination requests before writing patient records', async () => {
    const malformed = await coordinate({ nextAction: { unsafe: true } })
    expect(malformed.status).toBe(400)
    const empty = await coordinate({})
    expect(empty.status).toBe(400)
    expect(prismaMock.treatmentPlan.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('rejects a non-doctor clearing a clinical hold even with another change', async () => {
    const response = await coordinate({
      clinicalReviewRequired: false, nextAction: 'Resume outreach',
    })
    expect(response.status).toBe(403)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects a deferred decision while a routine follow-up remains scheduled', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false,
      followUpAt: new Date('2030-12-01T00:00:00.000Z'),
    })
    const response = await coordinate({ patientDecision: 'Deferred', decisionReason: 'Patient requested more time' })
    expect(response.status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('allows a declined decision when the routine follow-up is cleared in the same change', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false,
      followUpAt: new Date('2030-12-01T00:00:00.000Z'),
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({
      id: 'plan-1', patientDecision: 'Declined', decisionReason: null,
      coordinatorId: null, nextAction: null, clinicalReviewRequired: false,
      followUpAt: null,
    })
    const response = await coordinate({ patientDecision: 'Declined', decisionReason: 'Patient declined', followUpAt: null })
    expect(response.status).toBe(200)
    expect(reconcileSchedulingTask).toHaveBeenCalledWith(prismaMock, 'plan-1', 'staff-1')
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'COORDINATION_UPDATED',
        newValues: expect.objectContaining({ patientDecision: 'Declined', decisionReason: 'Patient declined', followUpAt: null }),
      }),
    }))
  })
  it('rejects clearing a clinical hold and scheduling routine outreach in the same request for reception', async () => {
    const response = await coordinate({
      clinicalReviewRequired: false, followUpAt: '2030-12-01',
    })
    expect(response.status).toBe(403)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('allows an assigned doctor to clear a hold and schedule follow-up together', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue('doctor-a')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: true, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({
      id: 'plan-1', patientDecision: 'Accepted', decisionReason: null,
      coordinatorId: null, nextAction: null, clinicalReviewRequired: false,
      followUpAt: new Date('2030-12-01T00:00:00.000Z'),
    })
    const response = await coordinate({
      clinicalReviewRequired: false, followUpAt: '2030-12-01',
    })
    expect(response.status).toBe(200)
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'CLINICAL_REVIEW_CLEARED',
        newValues: expect.objectContaining({ clinicalReviewRequired: false }),
      }),
    }))
  })
  it('does not create an event if a coordination update fails during the transaction', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockRejectedValueOnce(new Error('Database write failed'))
    const response = await coordinate({ nextAction: 'Call tomorrow' })
    expect(response.status).toBe(500)
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('rejects a coordinator account that is not an active receptionist or administrator', async () => {
    prismaMock.user.findFirst.mockResolvedValue(null)
    const response = await coordinate({ coordinatorId: 'doctor-user' })
    expect(response.status).toBe(400)
    expect(prismaMock.user.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        id: 'doctor-user', isActive: true,
        role: { in: ['ADMIN', 'RECEPTIONIST'] },
      },
    }))
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('accepts an active coordinator and records the assigned staff member', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ id: 'reception-user', role: 'RECEPTIONIST', permissions: '{}' })
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({
      id: 'plan-1', patientDecision: 'Accepted', decisionReason: null,
      coordinatorId: 'reception-user', nextAction: null,
      clinicalReviewRequired: false, followUpAt: null,
    })
    const response = await coordinate({ coordinatorId: 'reception-user' })
    expect(response.status).toBe(200)
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'COORDINATION_UPDATED',
        newValues: expect.objectContaining({ coordinatorId: 'reception-user' }),
      }),
    }))
  })
  it('does not assign a coordinator when the treatment plan is missing', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ id: 'reception-user', role: 'RECEPTIONIST', permissions: '{}' })
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(null)
    const response = await coordinate({ coordinatorId: 'reception-user' })
    expect(response.status).toBe(404)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('does not append a coordinator event if saving the event fails', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false, followUpAt: null,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentFollowUpEvent.create.mockRejectedValueOnce(new Error('History unavailable'))
    const response = await coordinate({ nextAction: 'Call tomorrow' })
    expect(response.status).toBe(500)
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledOnce()
  })
  it('rejects routine follow-up scheduling for terminal treatment status', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Completed',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false, followUpAt: null,
    })
    const response = await coordinate({ followUpAt: '2030-12-01' })
    expect(response.status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects an unknown patient decision before writing treatment history', async () => {
    const response = await coordinate({ patientDecision: 'UnknownDecision' })
    expect(response.status).toBe(400)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('rejects a non-boolean clinical review flag before any database write', async () => {
    const response = await coordinate({ clinicalReviewRequired: 'false' })
    expect(response.status).toBe(400)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects an oversized decision reason before updating a treatment', async () => {
    const response = await coordinate({ decisionReason: 'x'.repeat(2001) })
    expect(response.status).toBe(400)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects an oversized next action before updating a treatment', async () => {
    const response = await coordinate({ nextAction: 'x'.repeat(2001) })
    expect(response.status).toBe(400)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects whitespace-only coordinator IDs before querying staff', async () => {
    const response = await coordinate({ coordinatorId: '   ' })
    expect(response.status).toBe(400)
    expect(prismaMock.user.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects coordinator IDs longer than the allowed limit', async () => {
    const response = await coordinate({ coordinatorId: 'x'.repeat(201) })
    expect(response.status).toBe(400)
    expect(prismaMock.user.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects a malformed follow-up date without creating coordination history', async () => {
    const response = await coordinate({ followUpAt: 'not-a-date' })
    expect(response.status).toBe(400)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('rejects a non-string follow-up date without updating treatment', async () => {
    const response = await coordinate({ followUpAt: { date: '2030-12-01' } })
    expect(response.status).toBe(400)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('blocks a declined decision while a routine follow-up remains scheduled', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned',
      patientDecision: 'Accepted', decisionReason: null, coordinatorId: null,
      nextAction: null, clinicalReviewRequired: false,
      followUpAt: new Date('2030-12-01T00:00:00.000Z'),
    })
    expect((await coordinate({ patientDecision: 'Declined', decisionReason: 'Patient declined' })).status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
})
describe('follow-up resolution HTTP authorization and validation', () => {
  it('rejects unauthorized roles before reading a treatment plan', async () => {
    currentUser.role = 'PATIENT'
    const response = await resolve({ resolution: 'COMPLETED', note: 'Called' })
    expect(response.status).toBe(403)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
  })
  it('rejects malformed resolution and missing notes without database writes', async () => {
    for (const body of [
      { resolution: 'UNKNOWN', note: 'Called' },
      { resolution: 'COMPLETED', note: '   ' },
      { resolution: 'COMPLETED', note: 42 },
      { resolution: 'COMPLETED', note: 'x'.repeat(2001) },
    ]) {
      expect((await resolve(body)).status).toBe(400)
    }
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('scopes doctor access to their own treatment plans', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue('doctor-a')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(null)
    const response = await resolve({ resolution: 'COMPLETED', note: 'Patient contacted' })
    expect(response.status).toBe(404)
    expect(prismaMock.treatmentPlan.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'plan-1', doctorId: 'doctor-a' },
    }))
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('commits a completed outcome and its history in the same transaction', async () => {
    const scheduled = new Date('2026-10-29T08:00:00.000Z')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      toothNumber: '24', followUpAt: scheduled, followUpNote: 'Earlier note',
      status: 'Planned', patientDecision: 'Accepted', clinicalReviewRequired: false,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentFollowUpEvent.create.mockResolvedValue({ id: 'event-1' })
    const response = await resolve({ resolution: 'COMPLETED', note: '  Patient reached  ' })
    expect(response.status).toBe(200)
    expect(prismaMock.treatmentPlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ doctorId: 'doctor-a', followUpAt: scheduled }),
      data: expect.objectContaining({ followUpAt: null }),
    }))
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'FOLLOW_UP_COMPLETED', outcome: 'Patient reached',
        previousValues: expect.objectContaining({ followUpNote: 'Earlier note' }),
      }),
    }))
  })
  it('returns conflict and does not append history when another staff member changes the plan', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      followUpAt: new Date('2026-10-29T08:00:00.000Z'), followUpNote: null,
      status: 'Planned', patientDecision: 'Accepted', clinicalReviewRequired: false,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 0 })
    const response = await resolve({ resolution: 'DISMISSED', note: 'No further outreach' })
    expect(response.status).toBe(409)
    expect(prismaMock.treatmentFollowUpEvent.create).not.toHaveBeenCalled()
  })
  it('blocks routine rescheduling while a doctor clinical hold is active', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      followUpAt: new Date('2026-10-29T08:00:00.000Z'), followUpNote: null,
      status: 'Planned', patientDecision: 'Accepted', clinicalReviewRequired: true,
    })
    const response = await resolve({
      resolution: 'RESCHEDULED', note: 'Patient asked for later contact', rescheduleTo: '2030-12-01',
    })
    expect(response.status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('blocks routine rescheduling after a patient declines treatment', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      followUpAt: new Date('2026-10-29T08:00:00.000Z'), followUpNote: null,
      status: 'Planned', patientDecision: 'Declined', clinicalReviewRequired: false,
    })
    const response = await resolve({
      resolution: 'RESCHEDULED', note: 'Retry outreach', rescheduleTo: '2030-12-01',
    })
    expect(response.status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('rejects past rescheduling without changing the plan or history', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      followUpAt: new Date('2026-10-29T08:00:00.000Z'), followUpNote: null,
      status: 'Planned', patientDecision: 'Accepted', clinicalReviewRequired: false,
    })
    const response = await resolve({
      resolution: 'RESCHEDULED', note: 'Backdated follow-up', rescheduleTo: '2020-01-01',
    })
    expect(response.status).toBe(400)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('allows a valid future reschedule and records the new date in history', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      toothNumber: '24', followUpAt: new Date('2026-10-29T08:00:00.000Z'),
      followUpNote: null, status: 'Planned',
      patientDecision: 'Accepted', clinicalReviewRequired: false,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentFollowUpEvent.create.mockResolvedValue({ id: 'event-2' })
    const response = await resolve({
      resolution: 'RESCHEDULED', note: 'Patient requested December', rescheduleTo: '2030-12-01',
    })
    expect(response.status).toBe(200)
    const expectedDate = new Date('2030-12-01T00:00:00.000Z')
    expect(prismaMock.treatmentPlan.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ followUpAt: expectedDate }),
    }))
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        eventType: 'FOLLOW_UP_RESCHEDULED',
        outcome: 'Patient requested December',
        newValues: expect.objectContaining({ followUpAt: expectedDate.toISOString() }),
      }),
    }))
  })
  it('rejects doctor accounts without an associated doctor record', async () => {
    currentUser.role = 'DOCTOR'
    authenticatedDoctorId.mockResolvedValue(null)
    const response = await resolve({ resolution: 'COMPLETED', note: 'Patient reached' })
    expect(response.status).toBe(404)
    expect(prismaMock.treatmentPlan.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('does not report success if durable follow-up history cannot be written', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      toothNumber: '24', followUpAt: new Date('2026-10-29T08:00:00.000Z'),
      followUpNote: null, status: 'Planned',
      patientDecision: 'Accepted', clinicalReviewRequired: false,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentFollowUpEvent.create.mockRejectedValue(new Error('Event insert failed'))
    const response = await resolve({ resolution: 'COMPLETED', note: 'Patient reached' })
    expect(response.status).toBe(500)
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledOnce()
  })
  it('keeps a committed follow-up successful when secondary audit logging fails', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1',
      toothNumber: '24', followUpAt: new Date('2026-10-29T08:00:00.000Z'),
      followUpNote: null, status: 'Planned',
      patientDecision: 'Accepted', clinicalReviewRequired: false,
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentFollowUpEvent.create.mockResolvedValue({ id: 'event-3' })
    vi.mocked(logAudit).mockRejectedValueOnce(new Error('Secondary audit unavailable'))
    const response = await resolve({ resolution: 'COMPLETED', note: 'Patient reached' })
    expect(response.status).toBe(200)
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledOnce()
    expect(logAudit).toHaveBeenCalledOnce()
  })
  it('does not resolve a treatment with no scheduled follow-up', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({ id: 'plan-1', followUpAt: null })
    const response = await resolve({ resolution: 'COMPLETED', note: 'Patient contacted' })
    expect(response.status).toBe(409)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  function undecidedPlan(extra: Record<string, any> = {}) {
    return {
      id: 'plan-1', doctorId: 'doctor-a', patientId: 'patient-1', toothNumber: '24',
      followUpAt: new Date('2026-10-29T08:00:00.000Z'), followUpNote: null, status: 'Planned',
      patientDecision: 'Undecided', clinicalReviewRequired: false, nextAction: null, coordinatorId: 'staff-1',
      updatedAt: new Date('2026-10-28T08:00:00.000Z'), ...extra,
    }
  }
  it('does not let an undecided case be dismissed without a next action or clinical hold', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(undecidedPlan())
    for (const resolution of ['DISMISSED', 'COMPLETED']) {
      const response = await resolve({ resolution, note: 'No answer' })
      expect(response.status).toBe(400)
    }
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('allows an undecided outcome that documents the next action', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(undecidedPlan())
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    const response = await resolve({ resolution: 'DISMISSED', note: 'Patient still deciding', nextAction: 'Dentist to call after insurance reply' })
    expect(response.status).toBe(200)
    expect(prismaMock.treatmentFollowUpEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventType: 'FOLLOW_UP_DISMISSED', newValues: expect.objectContaining({ nextAction: 'Dentist to call after insurance reply' }) }),
    }))
  })
  it('allows an undecided outcome while a dentist clinical hold documents the case', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(undecidedPlan({ clinicalReviewRequired: true }))
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    expect((await resolve({ resolution: 'COMPLETED', note: 'Awaiting dentist review' })).status).toBe(200)
  })
})

describe('automated outreach eligibility after coordination changes', () => {
  function coordinate(body: any) {
    return fetch(`${origin}/treatment/plan-1/coordination`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
  }
  it('re-derives the patient CRM tag after a declined decision so automated sequences exit', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned', patientDecision: 'Undecided', decisionReason: 'Thinking',
      coordinatorId: null, nextAction: 'Call', clinicalReviewRequired: false, followUpAt: null, deferredContactAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({ id: 'plan-1', patientId: 'patient-1', patientDecision: 'Declined' })
    expect((await coordinate({ patientDecision: 'Declined', decisionReason: 'Cost' })).status).toBe(200)
    expect(syncTreatmentPlanStatusFromPipeline).toHaveBeenCalledWith('patient-1')
  })
  it('does not re-derive tags for owner-only changes', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ id: 'staff-2', role: 'RECEPTIONIST', permissions: '{}' })
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({
      id: 'plan-1', doctorId: 'doctor-a', status: 'Planned', patientDecision: null, decisionReason: null,
      coordinatorId: null, nextAction: null, clinicalReviewRequired: false, followUpAt: null, deferredContactAt: null,
      createdAt: new Date(), updatedAt: new Date(),
    })
    prismaMock.treatmentPlan.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.treatmentPlan.findUniqueOrThrow.mockResolvedValue({ id: 'plan-1', patientId: 'patient-1' })
    expect((await coordinate({ coordinatorId: 'staff-2' })).status).toBe(200)
    expect(reconcileSchedulingTask).toHaveBeenCalledWith(prismaMock, 'plan-1', 'staff-1')
    expect(syncTreatmentPlanStatusFromPipeline).not.toHaveBeenCalled()
  })

  it('rejects an owner whose Treatment Pipeline access is switched off', async () => {
    prismaMock.user.findFirst.mockResolvedValue({ id: 'staff-3', role: 'RECEPTIONIST', permissions: JSON.stringify({ treatmentPipeline: false }) })
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({ id: 'plan-1' })
    expect((await coordinate({ coordinatorId: 'staff-3' })).status).toBe(400)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
})
