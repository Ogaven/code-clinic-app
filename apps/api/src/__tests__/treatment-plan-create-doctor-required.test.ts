// Covers the root-cause fix for incorrect "Unassigned" pipeline cards
// (apps/api/src/routes/clinical.ts, POST /patients/:id/treatment-plans):
// an Admin creating a treatment plan must now explicitly choose the
// treating doctor rather than silently create an ownerless plan; a Doctor
// creating their own plan is unaffected (still auto-assigned). Also covers
// that the optional patient-requested follow-up date is accepted and
// persisted on create.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import type { Server } from 'node:http'

process.env.OPENAI_API_KEY ??= 'test-key-not-real'

const { prismaMock, authenticatedDoctorId } = vi.hoisted(() => ({
  prismaMock: {
    treatmentPlan: {
      create: vi.fn(async ({ data }: any) => ({ id: 'plan-1', ...data })),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    clinicalProductionEntry: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    appointment: { findMany: vi.fn() },
    auditLog: { create: vi.fn() },
    $transaction: vi.fn(),
    $executeRaw: vi.fn(),
    patientActivity: { create: vi.fn().mockResolvedValue(undefined) },
    doctor: { findUnique: vi.fn().mockResolvedValue(null) },
  },
  authenticatedDoctorId: vi.fn(),
}))

vi.mock('../lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('../middleware/rbac', () => ({
  doctorOrAdmin: (_req: any, _res: any, next: any) => next(),
  clinicalStaff: (_req: any, _res: any, next: any) => next(),
}))
vi.mock('../lib/doctor-access', () => ({
  authenticatedDoctorId,
  requireDoctorPatientAccess: () => (_req: any, _res: any, next: any) => next(),
}))
vi.mock('../services/storage/r2', () => ({ uploadAvatar: vi.fn(), getPublicUrl: vi.fn() }))
vi.mock('../services/audit.service', () => ({ logAudit: vi.fn() }))
vi.mock('../utils/kampala-time', () => ({
  kampalaMonthToDateRange: vi.fn(), kampalaPreviousMonthToDateRange: vi.fn(), safePercentChange: vi.fn(),
}))
vi.mock('../services/patient-analytics.service', () => ({
  getTotalPatients: vi.fn(), getPatientsSeen: vi.fn(), splitNewAndReturning: vi.fn(),
}))
vi.mock('../services/notification.service', () => ({ notifyUsers: vi.fn() }))
vi.mock('openai', () => ({ default: class { responses = { create: vi.fn() } } }))

let currentUser: any
vi.mock('../middleware/auth', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = currentUser; next() },
}))

import router from '../routes/clinical'

let server: Server
let origin: string
beforeAll(async () => {
  const app = express()
  app.use(express.json(), router)
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', resolve) })
  origin = `http://127.0.0.1:${(server.address() as any).port}`
})
afterAll(async () => { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())) })
beforeEach(() => { vi.clearAllMocks() })

function post(body: any) {
  return fetch(`${origin}/patients/patient-1/treatment-plans`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
}

describe('POST /clinical/patients/:id/treatment-plans — doctor ownership', () => {
  it('rejects an Admin-created plan with no doctorId, instead of silently creating an ownerless treatment', async () => {
    currentUser = { id: 'admin-1', role: 'ADMIN', firstName: 'Ava', lastName: 'Admin' }
    authenticatedDoctorId.mockResolvedValue(null)

    const res = await post({ toothNumber: '16', notes: 'crown' })

    expect(res.status).toBe(400)
    const body = await res.json() as { error: string }
    expect(body.error).toMatch(/treating doctor/i)
    expect(prismaMock.treatmentPlan.create).not.toHaveBeenCalled()
  })

  it('creates the plan when an Admin explicitly supplies doctorId', async () => {
    currentUser = { id: 'admin-1', role: 'ADMIN', firstName: 'Ava', lastName: 'Admin' }
    authenticatedDoctorId.mockResolvedValue(null)

    const res = await post({ toothNumber: '16', doctorId: 'doctor-7' })

    expect(res.status).toBe(201)
    expect(prismaMock.treatmentPlan.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ doctorId: 'doctor-7' }),
    }))
  })

  it('a Doctor creating their own plan is auto-assigned and never prompted to pick a doctor', async () => {
    currentUser = { id: 'doc-user-1', role: 'DOCTOR', firstName: 'Steven', lastName: 'K' }
    authenticatedDoctorId.mockResolvedValue('doctor-self')

    const res = await post({ toothNumber: '24' })

    expect(res.status).toBe(201)
    expect(prismaMock.treatmentPlan.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ doctorId: 'doctor-self' }),
    }))
  })

  it('accepts and persists an optional patient-requested follow-up date on create', async () => {
    currentUser = { id: 'doc-user-1', role: 'DOCTOR', firstName: 'Steven', lastName: 'K' }
    authenticatedDoctorId.mockResolvedValue('doctor-self')

    const res = await post({ toothNumber: '24', followUpAt: '2026-12-01', followUpReason: 'Patient asked to be contacted in 2 weeks' })

    expect(res.status).toBe(201)
    const [[arg]] = prismaMock.treatmentPlan.create.mock.calls
    expect(new Date(arg.data.followUpAt).toISOString().slice(0, 10)).toBe('2026-12-01')
    expect(arg.data.followUpReason).toBe('Patient asked to be contacted in 2 weeks')
  })

  it('rejects non-string follow-up dates at the clinical API boundary', async () => {
    currentUser = { id: 'doc-user-1', role: 'DOCTOR', firstName: 'Steven', lastName: 'K' }
    authenticatedDoctorId.mockResolvedValue('doctor-self')

    for (const followUpAt of [0, true, {}, ['2026-12-01'], '   ']) {
      const res = await post({ toothNumber: '24', followUpAt })
      expect(res.status).toBe(400)
    }
    expect(prismaMock.treatmentPlan.create).not.toHaveBeenCalled()
  })

  it('rejects an invalid followUpAt rather than silently writing garbage', async () => {
    currentUser = { id: 'doc-user-1', role: 'DOCTOR', firstName: 'Steven', lastName: 'K' }
    authenticatedDoctorId.mockResolvedValue('doctor-self')

    const res = await post({ toothNumber: '24', followUpAt: 'not-a-date' })

    expect(res.status).toBe(400)
    expect(prismaMock.treatmentPlan.create).not.toHaveBeenCalled()
  })
})


describe('mark an individual treatment completed', () => {
  const existing = { id: 'plan-1', patientId: 'patient-1', doctorId: 'doctor-self', status: 'In Progress',
    quantity: 2, costPerUnit: 500000, discount: 100000, serviceId: 'service-1', toothNumber: '24', updatedAt: new Date() }
  beforeEach(() => {
    currentUser = { id: 'doc-user-1', role: 'DOCTOR', firstName: 'Steven', lastName: 'K' }
    authenticatedDoctorId.mockResolvedValue('doctor-self')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(existing)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(existing)
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([])
    prismaMock.treatmentPlan.update.mockResolvedValue({ ...existing, status: 'Completed' })
    prismaMock.$transaction.mockImplementation(async fn => fn(prismaMock))
    prismaMock.clinicalProductionEntry.findFirst.mockResolvedValue(null)
    prismaMock.appointment.findMany.mockResolvedValue([])
    prismaMock.clinicalProductionEntry.create.mockResolvedValue({ id: 'entry-1' })
    prismaMock.auditLog.create.mockResolvedValue({})
  })
  function complete() {
    return fetch(`${origin}/patients/patient-1/treatment-plans/plan-1`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...existing, status: 'Completed' }),
    })
  }
  it('records the net agreed amount once, without an appointment or second approval', async () => {
    expect((await complete()).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      treatmentPlanId: 'plan-1', appointmentId: null, amountUGX: 900000,
      approvalStatus: 'APPROVED', recordedById: 'doc-user-1', sourceKey: 'treatment-completed:plan-1',
    }) })
    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(1)
  })
  it('completes clinical work covered by a linked manual entry without adding a second value', async () => {
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValueOnce([{ id: 'legacy-entry', sourceKey: 'manual-entry', approvalStatus: 'APPROVED', patientId: existing.patientId }])
    expect((await complete()).status).toBe(200)
    expect(prismaMock.treatmentPlan.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.clinicalProductionEntry.create).not.toHaveBeenCalled()
  })
  it('records a pending candidate for same-day unidentified manual entries without blocking clinical completion', async () => {
    prismaMock.clinicalProductionEntry.findFirst.mockResolvedValueOnce({ id: 'unlinked-entry' })
    expect((await complete()).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      approvalStatus: 'PENDING', approvedById: null, approvedAt: null,
    }) })
  })
  it('does not add another entry on repeat completion', async () => {
    prismaMock.treatmentPlan.findFirst.mockResolvedValue({ ...existing, status: 'Completed' })
    expect((await complete()).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).not.toHaveBeenCalled()
  })
})

describe('correct a completed treatment from the patient chart', () => {
  const existing = { id: 'plan-1', patientId: 'patient-1', doctorId: 'doctor-self', status: 'Completed',
    quantity: 1, costPerUnit: 150000, discount: 0, serviceId: 'service-1', toothNumber: '16', updatedAt: new Date() }
  const original = { id: 'delivery-1', patientId: 'patient-1', treatmentPlanId: 'plan-1', appointmentId: null,
    kind: 'DELIVERY', approvalStatus: 'APPROVED', amountUGX: 150000, sourceKey: 'treatment-completed:plan-1',
    deliveredAt: new Date('2026-12-19T07:00:00Z'), corrections: [], appointment: null }
  beforeEach(() => {
    currentUser = { id: 'doc-user-1', role: 'DOCTOR', firstName: 'Synthetic', lastName: 'Dentist' }
    authenticatedDoctorId.mockResolvedValue('doctor-self')
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(existing)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(existing)
    prismaMock.treatmentPlan.update.mockImplementation(async ({ data }) => ({ ...existing, ...data }))
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([original])
    prismaMock.clinicalProductionEntry.create.mockResolvedValue({ id: 'adjustment-1' })
    prismaMock.$transaction.mockImplementation(async fn => fn(prismaMock))
    prismaMock.auditLog.create.mockResolvedValue({})
  })
  function request(method: string, body?: object) {
    return fetch(`${origin}/patients/patient-1/treatment-plans/plan-1`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    })
  }
  it('corrects the agreed price in one request without another approval, using the original treatment day', async () => {
    const response = await request('PUT', { costPerUnit: 130000 })
    expect(response.status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      originalEntryId: original.id, treatmentPlanId: existing.id, kind: 'ADJUSTMENT',
      amountUGX: -20000, approvalStatus: 'APPROVED', deliveredAt: original.deliveredAt,
    }) })
    expect(prismaMock.treatmentPlan.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ quantity: 1, costPerUnit: 130000 }) }))
    expect(prismaMock.auditLog.create).toHaveBeenCalledTimes(2)
  })
  it('cancels an erroneous completed treatment and offsets the entire recorded value without deleting history', async () => {
    const response = await request('DELETE')
    expect(response.status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      originalEntryId: original.id, kind: 'REVERSAL', amountUGX: -150000, approvalStatus: 'APPROVED',
    }) })
    expect((await response.json() as any).plan.status).toBe('Cancelled')
  })
  it('does not make another reversal when removal is retried', async () => {
    const cancelled = { ...existing, status: 'Cancelled' }
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(cancelled)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(cancelled)
    expect((await request('DELETE')).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).not.toHaveBeenCalled()
  })
  it('reopens an ordinary cancelled plan and allows editing without a new treatment record', async () => {
    const cancelled = { ...existing, status: 'Cancelled' }
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(cancelled)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(cancelled)
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([])
    expect((await request('PUT', { status: 'Planned', costPerUnit: 130000 })).status).toBe(200)
    expect(prismaMock.treatmentPlan.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'Planned', costPerUnit: 130000 }) }))
    expect(prismaMock.clinicalProductionEntry.create).not.toHaveBeenCalled()
  })
  it('undoes a mistaken completion back to Planned with a reversal', async () => {
    expect((await request('PUT', { status: 'Planned' })).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({ kind: 'REVERSAL', amountUGX: -150000 }) })
    expect(prismaMock.treatmentPlan.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'Planned' }) }))
  })
  it('reopens a fully reversed automatic treatment but not an unresolved one', async () => {
    const cancelled = { ...existing, status: 'Cancelled' }
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(cancelled)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(cancelled)
    expect((await request('PUT', { status: 'Planned' })).status).toBe(409)
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([{ ...original, corrections: [{ kind: 'REVERSAL', approvalStatus: 'APPROVED', amountUGX: -150000 }] }])
    expect((await request('PUT', { status: 'Planned' })).status).toBe(200)
  })
  it('records a fresh completion after reversal and ignores the withdrawn original when correcting it', async () => {
    const reopened = { ...existing, status: 'Planned' }
    const withdrawn = { ...original, corrections: [{ kind: 'REVERSAL', approvalStatus: 'APPROVED', amountUGX: -150000 }] }
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(reopened)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(reopened)
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([withdrawn])
    prismaMock.clinicalProductionEntry.findFirst.mockResolvedValue(null)
    prismaMock.appointment.findMany.mockResolvedValue([])
    expect((await request('PUT', { status: 'Completed' })).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      amountUGX: 150000, approvalStatus: 'APPROVED', sourceKey: expect.stringMatching(/^treatment-completed:plan-1:/),
    }) })
    prismaMock.treatmentPlan.findFirst.mockResolvedValue(existing)
    prismaMock.treatmentPlan.findUnique.mockResolvedValue(existing)
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([withdrawn, { ...original, id: 'second-delivery', sourceKey: 'treatment-completed:plan-1:second' }])
    expect((await request('PUT', { costPerUnit: 130000 })).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.create).toHaveBeenLastCalledWith({ data: expect.objectContaining({ originalEntryId: 'second-delivery', amountUGX: -20000 }) })
  })
  it('blocks unsafe ambiguous historical corrections', async () => {
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([original, { ...original, id: 'manual', sourceKey: 'manual' }])
    expect((await request('PUT', { costPerUnit: 130000 })).status).toBe(409)
    expect(prismaMock.treatmentPlan.update).not.toHaveBeenCalled()
    expect(prismaMock.clinicalProductionEntry.create).not.toHaveBeenCalled()
  })
  it('keeps a pending candidate pending when its amount is corrected', async () => {
    prismaMock.clinicalProductionEntry.findMany.mockResolvedValue([{ ...original, approvalStatus: 'PENDING' }])
    expect((await request('PUT', { costPerUnit: 130000 })).status).toBe(200)
    expect(prismaMock.clinicalProductionEntry.update).toHaveBeenCalledWith({ where: { id: original.id }, data: { amountUGX: 130000 } })
    expect(prismaMock.clinicalProductionEntry.create).not.toHaveBeenCalled()
  })
  it('rejects invalid values and stale form edits', async () => {
    expect((await request('PUT', { costPerUnit: -1 })).status).toBe(400)
    expect((await request('PUT', { costPerUnit: 130000, expectedUpdatedAt: '2000-01-01T00:00:00Z' })).status).toBe(409)
    expect(prismaMock.treatmentPlan.update).not.toHaveBeenCalled()
  })
})
