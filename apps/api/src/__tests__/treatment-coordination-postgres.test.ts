import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import jwt from 'jsonwebtoken'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const isolatedUrl = process.env.CRM_INTEGRATION_DATABASE_URL
if (isolatedUrl) {
  const db = new URL(isolatedUrl)
  if (!['localhost', '127.0.0.1'].includes(db.hostname) || db.pathname !== '/codeclinic_ci_integration') {
    throw new Error('Treatment verification requires the disposable local integration database')
  }
}

vi.mock('../lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client')
  const url = process.env.CRM_INTEGRATION_DATABASE_URL
  return { prisma: new PrismaClient(url ? { datasources: { db: { url } } } : undefined) }
})
vi.mock('../services/notification.service', () => ({ notifyUsers: vi.fn() }))
vi.mock('../lib/tokenBlacklist', () => ({ isTokenBlacklisted: async () => false }))

import { prisma } from '../lib/prisma'
import pipeline from '../routes/pipeline'

describe.skipIf(!isolatedUrl)('treatment coordination with signed staff tokens and PostgreSQL', () => {
  type Queue = {
    followUps: { id: string }[]
    coordinationNeedsAttention: { id: string; historicalReviewRequired: boolean; nextAction: string | null }[]
  }
  const roles = { manager: 'ADMIN', coordinator: 'RECEPTIONIST', receptionist: 'RECEPTIONIST', dentist: 'DOCTOR', otherDentist: 'DOCTOR', accounts: 'ACCOUNTS' } as const
  type Staff = keyof typeof roles
  const users = new Map<Staff, string>()
  const patientId = randomUUID()
  const planId = randomUUID()
  const historicalId = randomUUID()
  let server: Server
  let base: string

  beforeAll(async () => {
    for (const [key, role] of Object.entries(roles) as [Staff, typeof roles[Staff]][]) {
      const user = await prisma.user.create({
        data: { email: `${randomUUID()}@example.invalid`, firstName: 'Synthetic', lastName: key, role, passwordHash: 'disabled-fixture' },
      })
      users.set(key, user.id)
    }
    const doctor = await prisma.doctor.create({ data: { userId: users.get('dentist')! } })
    await prisma.doctor.create({ data: { userId: users.get('otherDentist')! } })
    await prisma.patient.create({ data: { id: patientId, firstName: 'Synthetic', lastName: 'Treatment fixture', phone: '0000000000' } })
    await prisma.treatmentPlan.createMany({ data: [
      { id: planId, patientId, doctorId: doctor.id, status: 'Planned' },
      { id: historicalId, patientId, doctorId: doctor.id, status: 'Planned', createdAt: new Date('2000-01-01T00:00:00Z') },
    ] })
    const app = express()
    app.use(express.json(), pipeline)
    await new Promise<void>(done => { server = app.listen(0, '127.0.0.1', done) })
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    if (server) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    await prisma.treatmentFollowUpEvent.deleteMany({ where: { treatmentPlanId: { in: [planId, historicalId] } } })
    await prisma.patientActivity.deleteMany({ where: { patientId } })
    await prisma.patient.deleteMany({ where: { id: patientId } })
    const ids = [...users.values()]
    await prisma.auditLog.deleteMany({ where: { userId: { in: ids } } })
    await prisma.user.deleteMany({ where: { id: { in: ids } } })
    await prisma.$disconnect()
  })

  function request(staff: Staff | null, path: string, method = 'GET', body?: object) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (staff) {
      headers.Authorization = 'Bearer ' + jwt.sign({ id: users.get(staff), role: roles[staff], firstName: 'Synthetic', lastName: staff }, process.env.JWT_SECRET!, { expiresIn: '5m' })
    }
    return fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  }

  it('enforces access, records all decisions, and maintains the queue through resolution', async () => {
    const path = `/treatment/${planId}`
    expect((await request(null, '/treatment')).status).toBe(401)
    expect((await request('accounts', '/treatment')).status).toBe(403)
    expect((await request('otherDentist', path + '/coordination-history')).status).toBe(404)
    const initialQueue = await (await request('manager', '/treatment?period=all')).json() as Queue
    expect(initialQueue.coordinationNeedsAttention.find((row: { id: string }) => row.id === historicalId)).toMatchObject({ historicalReviewRequired: true })

    expect((await request('coordinator', path + '/coordination', 'PATCH', {
      nextAction: 'Stale edit', expectedUpdatedAt: '2000-01-01T00:00:00.000Z',
    })).status).toBe(409)
    const historicPath = `/treatment/${historicalId}/coordination`
    expect((await request('coordinator', historicPath, 'PATCH', { nextAction: 'Review chart' })).status).toBe(200)
    expect((await request('coordinator', historicPath, 'PATCH', { followUpAt: '2099-01-01T10:25:00+03:00' })).status).toBe(409)
    expect((await request('dentist', historicPath, 'PATCH', { clinicalReviewRequired: false })).status).toBe(200)
    expect((await request('coordinator', historicPath, 'PATCH', { followUpAt: '2099-01-01T10:25:00+03:00' })).status).toBe(200)

    for (const patientDecision of ['Accepted', 'Partially Accepted', 'Undecided', 'Deferred', 'Declined']) {
      const response = await request('coordinator', path + '/coordination', 'PATCH', {
        patientDecision, decisionReason: 'Synthetic discussion', coordinatorId: users.get('coordinator'), nextAction: 'Review with dentist',
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ patientDecision })
    }
    const deferredDate = '2099-01-01T15:55:00+03:00'
    const defer = { patientDecision: 'Deferred', decisionReason: 'Patient agreed to a manual check-in after travel', deferredContactAt: deferredDate }
    expect((await request('coordinator', path + '/coordination', 'PATCH', defer)).status).toBe(400)
    const deferred = await request('coordinator', path + '/coordination', 'PATCH', { ...defer, patientAgreedDeferredContact: true })
    expect(deferred.status).toBe(200)
    expect(await deferred.json()).toMatchObject({ deferredContactAt: '2099-01-01T12:55:00.000Z', followUpAt: null })
    const deferredQueue = await (await request('manager', '/treatment?period=all')).json() as Queue
    expect(deferredQueue.followUps.some((row: { id: string }) => row.id === planId)).toBe(false)
    const deadline = '2099-01-01T10:25:00+03:00'
    expect((await request('receptionist', path + '/coordination', 'PATCH', { clinicalReviewRequired: true })).status).toBe(200)
    expect((await request('manager', path + '/coordination', 'PATCH', { clinicalReviewRequired: false })).status).toBe(403)
    expect((await request('otherDentist', path + '/coordination', 'PATCH', { clinicalReviewRequired: false })).status).toBe(404)
    expect((await request('dentist', path + '/coordination', 'PATCH', { clinicalReviewRequired: false })).status).toBe(200)
    const scheduled = await request('coordinator', path + '/coordination', 'PATCH', { patientDecision: 'Undecided', followUpAt: deadline })
    expect(scheduled.status).toBe(200)
    expect(await scheduled.json()).toMatchObject({ followUpAt: '2099-01-01T07:25:00.000Z', deferredContactAt: null })
    expect((await request('coordinator', path + '/follow-up/resolve', 'POST', {
      resolution: 'RESCHEDULED', note: 'Synthetic availability change', rescheduleTo: '2099-01-02T11:17:00+03:00',
    })).status).toBe(200)
    const complete = () => request('coordinator', path + '/follow-up/resolve', 'POST', {
      resolution: 'COMPLETED', note: 'Synthetic outcome', nextAction: 'Await dentist review',
    })
    expect((await Promise.all([complete(), complete()])).map(result => result.status).sort()).toEqual([200, 409])
    const queue = await (await request('receptionist', '/treatment?period=all')).json() as Queue
    expect(queue.followUps.some((row: { id: string }) => row.id === planId)).toBe(false)
    expect(queue.coordinationNeedsAttention.find((row: { id: string }) => row.id === planId)).toMatchObject({ nextAction: 'Await dentist review', historicalReviewRequired: false })
    const history = await (await request('manager', path + '/coordination-history')).json() as { events: { eventType: string }[] }
    expect(history.events.filter((row: { eventType: string }) => row.eventType === 'FOLLOW_UP_COMPLETED')).toHaveLength(1)
    expect(history.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ eventType: 'FOLLOW_UP_COMPLETED', actorId: users.get('coordinator'), outcome: 'Synthetic outcome' }),
    ]))
  })
})
