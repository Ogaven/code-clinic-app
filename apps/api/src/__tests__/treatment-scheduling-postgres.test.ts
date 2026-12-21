import { randomUUID } from 'node:crypto'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import jwt from 'jsonwebtoken'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Priority 2 verification against real PostgreSQL: the treatment-coordination
// booking transaction (row lock, recheck, duplicate prevention), the derived
// worklist after cancel/reschedule/attended visits, evidence-only metrics and
// role permissions. Synthetic fixtures only, in the disposable CI database.
const isolatedUrl = process.env.CRM_INTEGRATION_DATABASE_URL
if (isolatedUrl) {
  const db = new URL(isolatedUrl)
  if (!['localhost', '127.0.0.1'].includes(db.hostname) || db.pathname !== '/codeclinic_ci_integration') {
    throw new Error('Treatment scheduling verification requires the disposable local integration database')
  }
}

vi.mock('../lib/prisma', async () => {
  const { PrismaClient } = await import('@prisma/client')
  const url = process.env.CRM_INTEGRATION_DATABASE_URL
  return { prisma: new PrismaClient(url ? { datasources: { db: { url } } } : undefined) }
})
vi.mock('../lib/tokenBlacklist', () => ({ isTokenBlacklisted: async () => false }))
// No calendar, WhatsApp, push, CRM automation or notification side effects.
vi.mock('../services/gcal', () => ({ syncAppointmentToGCal: vi.fn(async () => {}) }))
vi.mock('../ai-suite/notifications/notification.service', () => ({ sendAppointmentNotification: vi.fn(async () => {}) }))
vi.mock('../ai-suite/whatsapp/whatsapp.service', () => ({ sendWhatsAppMessage: vi.fn(async () => {}), sendWhatsAppTemplate: vi.fn(async () => {}) }))
vi.mock('../services/push.service', () => ({ sendPushToUser: vi.fn(async () => {}) }))
vi.mock('../services/notification.service', () => ({ notifyUsers: vi.fn(async () => {}) }))
vi.mock('../services/audit.service', () => ({ logAudit: vi.fn(async () => {}) }))
vi.mock('../crm-automation/patient-tags.service', () => ({ recordVisitFlag: vi.fn(async () => {}), syncTreatmentPlanStatusFromPipeline: vi.fn(async () => {}) }))
vi.mock('../crm-automation/waitlist.service', () => ({ notifyWaitlistForOpenSlot: vi.fn(async () => ({})), notifyReceptionIfWaitlistUnfilled: vi.fn(async () => {}) }))
vi.mock('../crm-automation/review-request.service', () => ({ scheduleReviewRequest: vi.fn(async () => {}) }))
vi.mock('../crm-automation/lead-patient-link.service', () => ({
  checkAndConvertLeadOnBooking: vi.fn(async () => {}), checkAndConvertLeadOnTreatmentStart: vi.fn(async () => {}), checkAndConvertLeadsForPatients: vi.fn(async () => {}),
}))
vi.mock('../crm-automation/automation-events.service', () => ({ exitActiveEnrollments: vi.fn(async () => {}) }))

import { prisma } from '../lib/prisma'
import { reconcileSchedulingTask, schedulingTaskId } from '../services/treatment-scheduling-task.service'
import pipeline from '../routes/pipeline'
import scheduling from '../routes/scheduling'
import reports from '../routes/reports'

const cuid = () => 'c' + randomUUID().replace(/-/g, '').slice(0, 24)
const DAY = 86_400_000

describe.skipIf(!isolatedUrl)('treatment scheduling with signed staff tokens and PostgreSQL', () => {
  const roles = { admin: 'ADMIN', receptionist: 'RECEPTIONIST', blockedReceptionist: 'RECEPTIONIST', dentist: 'DOCTOR', otherDentist: 'DOCTOR', accounts: 'ACCOUNTS' } as const
  type Staff = keyof typeof roles
  const users = new Map<Staff, string>()
  const patientId = randomUUID()
  const plans = { accepted: cuid(), race: cuid(), partial: cuid(), held: cuid(), deferred: cuid(), onHold: cuid(), noDentist: cuid(), sequence: cuid(), otherDentist: cuid() }
  let doctorId = ''
  let otherDoctorId = ''
  let serviceId = ''
  let server: Server
  // Distinct future slots for a dedicated synthetic dentist (no calendar conflicts).
  let slot = 0
  const nextSlot = (minutes = 60) => {
    const day = new Date(Date.now() + (40 + slot++) * DAY)
    const startAt = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 6, 0))
    return { startAt: startAt.toISOString(), endAt: new Date(startAt.getTime() + minutes * 60_000).toISOString() }
  }

  beforeAll(async () => {
    for (const [key, role] of Object.entries(roles) as [Staff, typeof roles[Staff]][]) {
      const user = await prisma.user.create({
        data: { email: `${randomUUID()}@example.invalid`, firstName: 'Synthetic', lastName: key, role, passwordHash: 'disabled-fixture' },
      })
      users.set(key, user.id)
    }
    doctorId = (await prisma.doctor.create({ data: { userId: users.get('dentist')! } })).id
    otherDoctorId = (await prisma.doctor.create({ data: { userId: users.get('otherDentist')! } })).id
    serviceId = (await prisma.service.create({ data: { name: `Synthetic procedure ${randomUUID()}`, priceUGX: 0, durationMins: 60 } })).id
    await prisma.patient.create({ data: { id: patientId, firstName: 'Synthetic', lastName: 'Scheduling fixture', phone: '0000000000' } })
    const base = { patientId, doctorId, serviceId, status: 'Planned' }
    await prisma.treatmentPlan.createMany({ data: [
      { ...base, id: plans.accepted },
      { ...base, id: plans.race },
      { ...base, id: plans.partial, patientDecision: 'Partially Accepted', decisionReason: 'Patient accepted the first stage only' },
      { ...base, id: plans.held, patientDecision: 'Accepted', clinicalReviewRequired: true },
      { ...base, id: plans.deferred, patientDecision: 'Deferred', decisionReason: 'Travelling' },
      { ...base, id: plans.onHold, patientDecision: 'Accepted', status: 'On Hold' },
      { ...base, id: plans.noDentist, patientDecision: 'Accepted', doctorId: null },
      { ...base, id: plans.sequence, patientDecision: 'Accepted', status: 'In Progress' },
      { ...base, id: plans.otherDentist, patientDecision: 'Accepted', doctorId: otherDoctorId },
    ] })
    const app = express()
    app.use(express.json())
    app.use('/pipeline', pipeline)
    app.use('/scheduling', scheduling)
    app.use('/reports', reports)
    await new Promise<void>(done => { server = app.listen(0, '127.0.0.1', done) })
    base_ = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  let base_ = ''

  afterAll(async () => {
    if (server) await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
    const planIds = Object.values(plans)
    await prisma.task.deleteMany({ where: { id: { in: planIds.map(schedulingTaskId) } } })
    await prisma.treatmentFollowUpEvent.deleteMany({ where: { treatmentPlanId: { in: planIds } } })
    await prisma.appointment.deleteMany({ where: { patientId } })
    await prisma.patientActivity.deleteMany({ where: { patientId } })
    await prisma.patient.deleteMany({ where: { id: patientId } })
    await prisma.service.deleteMany({ where: { id: serviceId } })
    const ids = [...users.values()]
    await prisma.auditLog.deleteMany({ where: { userId: { in: ids } } })
    await prisma.doctor.deleteMany({ where: { userId: { in: ids } } })
    await prisma.user.deleteMany({ where: { id: { in: ids } } })
    await prisma.$disconnect()
  })

  function request(staff: Staff | null, path: string, method = 'GET', body?: object) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (staff) {
      headers.Authorization = 'Bearer ' + jwt.sign({
        id: users.get(staff), role: roles[staff], firstName: 'Synthetic', lastName: staff,
        ...(staff === 'blockedReceptionist' ? { permissions: JSON.stringify({ treatmentPipeline: false }) } : {}),
      }, process.env.JWT_SECRET!, { expiresIn: '5m' })
    }
    return fetch(base_ + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
  }
  const book = (staff: Staff, treatmentPlanId: string, extra: object = {}) =>
    request(staff, '/scheduling/appointments', 'POST', {
      patientId, doctorId, serviceId, treatmentPlanId, treatmentCoordination: true, notify: false, ...nextSlot(), ...extra,
    })
  type Row = { id: string; state: string; nextVisit: { id: string; startAt: string } | null; attendedVisits: number; patient: { firstName: string }; taskAssigned: boolean; coordinatorName: string | null; taskVersion: string | null; firstBookingValueUGX: number | null }
  type Worklist = { plans: Row[]; counts: Record<string, number>; metrics: Record<string, number | null>; queue: { firstBookingCount: number; nextVisitCount: number; missingTaskCount: number; firstBookingKnownValueUGX: number | null; firstBookingMissingValueCount: number | null } }
  const worklist = async (staff: Staff = 'admin') => {
    const response = await request(staff, '/pipeline/treatment/scheduling?days=all')
    expect(response.status).toBe(200)
    return await response.json() as Worklist
  }
  const stateOf = async (planId: string, staff: Staff = 'admin') => (await worklist(staff)).plans.find(p => p.id === planId)?.state

  it('enforces role permissions on the worklist and on treatment booking', async () => {
    expect((await request(null, '/pipeline/treatment/scheduling')).status).toBe(401)
    expect((await request('accounts', '/pipeline/treatment/scheduling')).status).toBe(403)
    expect((await request('blockedReceptionist', '/pipeline/treatment/scheduling')).status).toBe(403)
    expect((await request('receptionist', '/pipeline/treatment/scheduling')).status).toBe(200)
    expect((await book('blockedReceptionist', plans.otherDentist, { doctorId: otherDoctorId })).status).toBe(403)
    expect((await book('accounts', plans.otherDentist, { doctorId: otherDoctorId })).status).toBe(403)
    // A dentist sees and books only their own patients' procedures.
    const dentistView = await worklist('dentist')
    expect(dentistView.plans.some(p => p.id === plans.otherDentist)).toBe(false)
    expect(dentistView.plans.some(p => p.id === plans.sequence)).toBe(true)
    expect((await book('dentist', plans.otherDentist)).status).toBe(404)
    expect(await prisma.appointment.count({ where: { treatmentPlanId: plans.otherDentist } })).toBe(0)
  })

  it('lists only recorded acceptances and preserves holds, deferrals and inactive cases', async () => {
    const view = await worklist()
    const ids = new Set(view.plans.map(p => p.id))
    expect(ids.has(plans.accepted)).toBe(false) // no recorded decision yet
    expect(ids.has(plans.deferred)).toBe(false)
    expect(ids.has(plans.onHold)).toBe(false)
    expect(view.plans.find(p => p.id === plans.partial)?.state).toBe('scope-required')
    expect(view.plans.find(p => p.id === plans.held)?.state).toBe('review-required')
    expect(view.plans.find(p => p.id === plans.noDentist)?.state).toBe('dentist-required')
    for (const planId of [plans.accepted, plans.partial, plans.held, plans.deferred, plans.onHold]) {
      const response = await book('admin', planId)
      expect(response.status).toBe(409)
      expect((await response.json() as { code: string }).code).toBe('TREATMENT_NOT_ELIGIBLE')
    }
    const missingDentist = await book('admin', plans.noDentist)
    expect((await missingDentist.json() as { code: string }).code).toBe('TREATMENT_DENTIST_REQUIRED')
    expect(await prisma.appointment.count({ where: { patientId } })).toBe(0)
    expect(await prisma.treatmentPlan.findUnique({ where: { id: plans.noDentist }, select: { doctorId: true } })).toEqual({ doctorId: null })
  })

  it('shows real current quote value only to administrators and saves an accountable scheduling task', async () => {
    const plan = await prisma.treatmentPlan.update({ where: { id: plans.otherDentist }, data: { quantity: 2, costPerUnit: 100000, discount: 25000 } })
    const before = await worklist()
    expect(before.plans.find(p => p.id === plan.id)).toMatchObject({ state: 'ready-to-book', taskAssigned: false, firstBookingValueUGX: 175000 })
    expect(before.queue.firstBookingKnownValueUGX).toBeGreaterThanOrEqual(175000)
    expect(before.queue.missingTaskCount).toBeGreaterThan(0)
    const reception = await worklist('receptionist')
    expect(reception.plans.find(p => p.id === plan.id)?.firstBookingValueUGX).toBeNull()
    expect(reception.queue.firstBookingKnownValueUGX).toBeNull()
    expect(reception.queue.firstBookingMissingValueCount).toBeNull()
    const due = new Date(Date.now() + DAY)
    const response = await request('receptionist', `/pipeline/treatment/${plan.id}/scheduling-task`, 'PATCH', {
      ownerId: users.get('receptionist'), action: 'Arrange the first visit', dueAt: due.toISOString(), expectedTaskVersion: before.plans.find(p => p.id === plan.id)!.taskVersion, expectedUpdatedAt: plan.updatedAt.toISOString(),
    })
    expect(response.status).toBe(200)
    expect((await worklist()).plans.find(p => p.id === plan.id)).toMatchObject({ taskAssigned: true, coordinatorName: 'Synthetic receptionist' })
    expect(await prisma.treatmentFollowUpEvent.count({ where: { treatmentPlanId: plan.id, eventType: 'SCHEDULING_TASK_CREATED' } })).toBe(1)
    expect(await prisma.treatmentPlan.findUniqueOrThrow({ where: { id: plan.id } })).toMatchObject({ coordinatorId: plan.coordinatorId, nextAction: plan.nextAction, followUpAt: plan.followUpAt })
    expect((await request('receptionist', `/pipeline/treatment/${plan.id}/scheduling-task`, 'PATCH', {
      ownerId: users.get('receptionist'), action: 'Stale edit', dueAt: due.toISOString(), expectedTaskVersion: null, expectedUpdatedAt: plan.updatedAt.toISOString(),
    })).status).toBe(409)
    expect((await request('dentist', `/pipeline/treatment/${plan.id}/scheduling-task`, 'PATCH', {
      ownerId: users.get('receptionist'), action: 'Wrong dentist', dueAt: due.toISOString(), expectedTaskVersion: null, expectedUpdatedAt: plan.updatedAt.toISOString(),
    })).status).toBe(404)
    expect(await prisma.appointment.count({ where: { treatmentPlanId: plan.id } })).toBe(0)
  })

  it('does not put an inactive patient in the current treatment scheduling queue', async () => {
    await prisma.patient.update({ where: { id: patientId }, data: { isActive: false } })
    try {
      const view = await worklist()
      expect(view.plans.some(p => Object.values(plans).includes(p.id))).toBe(false)
    } finally {
      await prisma.patient.update({ where: { id: patientId }, data: { isActive: true } })
    }
  })

  it('books a clarified partial acceptance only after its scope is recorded', async () => {
    const plan = await prisma.treatmentPlan.findUniqueOrThrow({ where: { id: plans.partial } })
    const clarified = await request('receptionist', `/pipeline/treatment/${plans.partial}/coordination`, 'PATCH', {
      patientDecision: 'Accepted', decisionReason: 'Scope clarified: patient accepted this procedure', expectedUpdatedAt: plan.updatedAt.toISOString(),
    })
    expect(clarified.status).toBe(200)
    expect(await stateOf(plans.partial)).toBe('ready-to-book')
    const booked = await book('receptionist', plans.partial)
    expect(booked.status).toBe(201)
    expect(await stateOf(plans.partial)).toBe('scheduled')
  })

  it('serializes concurrent bookings of the same procedure so exactly one succeeds', async () => {
    const plan = await prisma.treatmentPlan.findUniqueOrThrow({ where: { id: plans.race } })
    expect((await request('admin', `/pipeline/treatment/${plans.race}/coordination`, 'PATCH', {
      patientDecision: 'Accepted', expectedUpdatedAt: plan.updatedAt.toISOString(),
    })).status).toBe(200)
    // Different staff, different free slots, all at once.
    const responses = await Promise.all(Array.from({ length: 6 }, (_, i) => book(i % 2 ? 'receptionist' : 'admin', plans.race)))
    const statuses = responses.map(r => r.status).sort()
    expect(statuses).toEqual([201, 409, 409, 409, 409, 409])
    const codes = await Promise.all(responses.filter(r => r.status === 409).map(async r => (await r.json() as { code: string }).code))
    expect(new Set(codes)).toEqual(new Set(['TREATMENT_ALREADY_SCHEDULED']))
    expect(await prisma.appointment.count({ where: { treatmentPlanId: plans.race } })).toBe(1)
    expect(await prisma.treatmentFollowUpEvent.count({ where: { treatmentPlanId: plans.race, eventType: 'TREATMENT_APPOINTMENT_BOOKED' } })).toBe(1)

    // Even with "additional visit" confirmed, simultaneous requests for the
    // same slot cannot both be linked to the procedure.
    const sameSlot = nextSlot()
    const otherDoctorSlot = await Promise.all([
      book('admin', plans.race, { ...sameSlot, additionalVisit: true }),
      book('receptionist', plans.race, { ...sameSlot, additionalVisit: true, doctorId: otherDoctorId }),
    ])
    expect(otherDoctorSlot.map(r => r.status).sort()).toEqual([201, 409])
    expect(await prisma.appointment.count({ where: { treatmentPlanId: plans.race } })).toBe(2)
  })

  it('refuses overlapping calendar moves for the same linked treatment across different dentists', async () => {
    const visits = await prisma.appointment.findMany({ where: { treatmentPlanId: plans.race }, orderBy: { startAt: 'asc' } })
    expect(visits).toHaveLength(2)
    const [moving, occupied] = visits
    const alternativeDentist = occupied.doctorId === doctorId ? otherDoctorId : doctorId
    const response = await request('admin', `/scheduling/appointments/${moving.id}`, 'PATCH', {
      doctorId: alternativeDentist, startAt: occupied.startAt.toISOString(), endAt: occupied.endAt.toISOString(), notify: false,
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: 'TREATMENT_DUPLICATE_SLOT' })
    const unchanged = await prisma.appointment.findUniqueOrThrow({ where: { id: moving.id } })
    expect(unchanged.startAt.toISOString()).toBe(moving.startAt.toISOString())
    expect(unchanged.endAt.toISOString()).toBe(moving.endAt.toISOString())
    expect(unchanged.doctorId).toBe(moving.doctorId)
    // A regular booking with an explicit plan link cannot bypass the lock.
    const legacy = await request('admin', '/scheduling/appointments', 'POST', {
      patientId, doctorId: alternativeDentist, serviceId, treatmentPlanId: plans.race,
      startAt: occupied.startAt.toISOString(), endAt: occupied.endAt.toISOString(), notify: false,
    })
    expect(legacy.status).toBe(409)
    expect(await legacy.json()).toMatchObject({ code: 'TREATMENT_DUPLICATE_SLOT' })
    expect(await prisma.appointment.count({ where: { treatmentPlanId: plans.race } })).toBe(2)
  })

  it('returns cancelled visits to the worklist and keeps rescheduled visits booked', async () => {
    const plan = await prisma.treatmentPlan.findUniqueOrThrow({ where: { id: plans.accepted } })
    expect((await request('admin', `/pipeline/treatment/${plans.accepted}/coordination`, 'PATCH', {
      patientDecision: 'Accepted', expectedUpdatedAt: plan.updatedAt.toISOString(),
    })).status).toBe(200)
    const taskId = schedulingTaskId(plans.accepted)
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'OPEN', assignedToId: users.get('admin') })
    await prisma.$transaction(tx => reconcileSchedulingTask(tx, plans.accepted))
    expect(await prisma.task.count({ where: { id: taskId } })).toBe(1)
    expect(await prisma.treatmentFollowUpEvent.count({ where: { treatmentPlanId: plans.accepted, eventType: 'SCHEDULING_TASK_CREATED' } })).toBe(1)
    const first = await book('admin', plans.accepted)
    expect(first.status).toBe(201)
    const appointment = await first.json() as { id: string }
    expect(await stateOf(plans.accepted)).toBe('scheduled')

    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'DONE' })
    const moved = nextSlot()
    expect((await request('receptionist', `/scheduling/appointments/${appointment.id}`, 'PATCH', { ...moved, notify: false })).status).toBe(200)
    const afterReschedule = (await worklist()).plans.find(p => p.id === plans.accepted)!
    expect(afterReschedule.state).toBe('scheduled')
    expect(new Date(afterReschedule.nextVisit!.startAt).toISOString()).toBe(moved.startAt)

    expect((await request('receptionist', `/scheduling/appointments/${appointment.id}/status`, 'PATCH', { status: 'CANCELLED', notify: false })).status).toBe(200)
    expect(await stateOf(plans.accepted)).toBe('ready-to-book')
    expect(await prisma.task.findUniqueOrThrow({ where: { id: taskId } })).toMatchObject({ status: 'OPEN', completedAt: null })
    expect(await prisma.treatmentFollowUpEvent.count({ where: { treatmentPlanId: plans.accepted, eventType: 'SCHEDULING_TASK_REOPENED' } })).toBe(1)
    expect((await book('admin', plans.accepted)).status).toBe(201)
    expect(await stateOf(plans.accepted)).toBe('scheduled')
  })

  it('supports multi-visit sequences without duplicate bookings', async () => {
    // An attended first visit (recorded in the past by the clinic).
    const past = new Date(Date.now() - 3 * DAY)
    await prisma.appointment.create({ data: {
      patientId, doctorId, serviceId, treatmentPlanId: plans.sequence, status: 'COMPLETED', createdById: users.get('admin')!,
      startAt: past, endAt: new Date(past.getTime() + 60 * 60_000),
    } })
    const before = (await worklist()).plans.find(p => p.id === plans.sequence)!
    expect(before).toMatchObject({ state: 'next-visit', attendedVisits: 1 })
    await prisma.$transaction(tx => reconcileSchedulingTask(tx, plans.sequence))
    expect(await prisma.task.findUniqueOrThrow({ where: { id: schedulingTaskId(plans.sequence) } })).toMatchObject({ status: 'OPEN', description: 'Arrange the next linked treatment visit' })
    const second = await book('dentist', plans.sequence)
    expect(second.status).toBe(201)
    expect(await stateOf(plans.sequence)).toBe('scheduled')
    const event = await prisma.treatmentFollowUpEvent.findFirstOrThrow({ where: { treatmentPlanId: plans.sequence, eventType: 'TREATMENT_APPOINTMENT_BOOKED' } })
    expect(event.newValues).toMatchObject({ visitNumber: 2, additionalVisit: false })
    // A third visit needs explicit confirmation; then it is allowed.
    const unconfirmed = await book('dentist', plans.sequence)
    expect(unconfirmed.status).toBe(409)
    expect((await unconfirmed.json() as { code: string }).code).toBe('TREATMENT_ALREADY_SCHEDULED')
    expect((await book('dentist', plans.sequence, { additionalVisit: true })).status).toBe(201)
    expect(await prisma.appointment.count({ where: { treatmentPlanId: plans.sequence, status: { not: 'CANCELLED' } } })).toBe(3)
  })

  it('closes scheduling tasks after clinical completion or patient deactivation', async () => {
    const id = schedulingTaskId(plans.otherDentist)
    await prisma.patient.update({ where: { id: patientId }, data: { isActive: false } })
    try {
      await prisma.$transaction(tx => reconcileSchedulingTask(tx, plans.otherDentist))
      expect(await prisma.task.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'DISMISSED' })
    } finally { await prisma.patient.update({ where: { id: patientId }, data: { isActive: true } }) }
    await prisma.$transaction(tx => reconcileSchedulingTask(tx, plans.otherDentist))
    expect(await prisma.task.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'OPEN' })
    await prisma.treatmentPlan.update({ where: { id: plans.otherDentist }, data: { status: 'Completed' } })
    await prisma.$transaction(tx => reconcileSchedulingTask(tx, plans.otherDentist))
    expect(await prisma.task.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'DONE' })
  })

  it('leaves ordinary appointment booking unchanged', async () => {
    const response = await request('receptionist', '/scheduling/appointments', 'POST', { patientId, doctorId, serviceId, notify: false, ...nextSlot() })
    expect(response.status).toBe(201)
    const appointment = await response.json() as { id: string; treatmentPlanId: string | null }
    expect(appointment.treatmentPlanId).toBeNull()
    const events = await prisma.treatmentFollowUpEvent.count({ where: { newValues: { path: ['appointmentId'], equals: appointment.id } } })
    expect(events).toBe(0)
  })

  it('keeps the conversion report and pipeline on the same evidence, with admin-only report detail', async () => {
    // Explicitly record presentation on one eligible synthetic plan, twice.
    const path = `/pipeline/treatment/${plans.sequence}/presentation`
    expect((await request('otherDentist', path, 'POST', {})).status).toBe(404)
    expect((await request('blockedReceptionist', path, 'POST', {})).status).toBe(403)
    expect((await request('dentist', path, 'POST', {})).status).toBe(200)
    expect((await request('dentist', path, 'POST', {})).status).toBe(200)
    expect(await prisma.treatmentFollowUpEvent.count({where:{treatmentPlanId:plans.sequence,eventType:'TREATMENT_PRESENTED'}})).toBe(1)
    const reportPath=`/reports/treatment-conversion?period=all&doctorId=${doctorId}`
    expect((await request('receptionist',reportPath)).status).toBe(403)
    expect((await request('dentist',reportPath)).status).toBe(403)
    const response=await request('admin',reportPath)
    expect(response.status).toBe(200)
    const report=await response.json() as {summary:Record<string,unknown>;rows:{id:string;decision:string|null;presentationSource:string}[]}
    expect(report.rows.find(r=>r.id===plans.sequence)).toMatchObject({decision:null,presentationSource:'explicit'})
    expect(report.rows.find(r=>r.id===plans.partial)).toMatchObject({decision:'Accepted'})
    expect(report.rows.some(r=>r.id===plans.otherDentist)).toBe(false)
    const summaryResponse=await request('admin',reportPath+'&summary=1')
    expect(summaryResponse.status).toBe(200)
    const summaryOnly=await summaryResponse.json() as {summary:Record<string,unknown>;rows:unknown[]}
    expect(summaryOnly.summary).toEqual(report.summary)
    expect(summaryOnly.rows).toEqual([])
    const legacyResponse=await request('admin',`/reports/case-acceptance?from=2000-01-01&to=2099-12-31&doctorId=${doctorId}`)
    expect(legacyResponse.status).toBe(200)
    const legacy=await legacyResponse.json() as {summary:{presented:number;accepted:number;rawAcceptanceRate:number|null;followUp:number};byDoctor:{followUp:number}[]}
    expect(legacy.summary.presented).toEqual(report.summary.presentedCount)
    expect(legacy.summary.accepted).toEqual(report.summary.acceptedCount)
    expect(legacy.summary.rawAcceptanceRate).toEqual(report.summary.caseAcceptanceRate)
    expect(legacy.summary.followUp).toEqual(legacy.byDoctor.reduce((total,d)=>total+d.followUp,0))
    const pipelineResponse=await request('dentist','/pipeline/treatment?period=all')
    expect(pipelineResponse.status).toBe(200)
    const board=await pipelineResponse.json() as {metrics:Record<string,unknown>}
    for(const key of ['presentedCount','acceptedCount','acceptedValue','caseAcceptanceRate','moneyAtRisk','avgDaysToSchedule'])expect(board.metrics[key]).toEqual(report.summary[key])
  })

  it('reports booking metrics from recorded events only', async () => {
    const view = await worklist()
    // Acceptances recorded in this test run: partial (clarified), race, accepted.
    expect(view.metrics.acceptedRecorded).toBeGreaterThanOrEqual(3)
    // None of them is seven days old, so the seven-day rate is not invented.
    const own = await worklist('dentist')
    expect(own.metrics.maturedForSevenDayRate).toBe(0)
    expect(own.metrics.sevenDayBookingRatePct).toBeNull()
    expect(own.metrics.bookedAfterAcceptance).toBe(3)
    expect(own.metrics.medianDaysAcceptanceToBooking).toBe(0)
    // Patient details stay in the response body for staff, not in logs.
    expect(own.plans.every(p => typeof p.patient.firstName === 'string')).toBe(true)
  })
  it('prepares, edits, approves, sends only on explicit staff action, and records a linked draft outcome with current consent and identity', async () => {
    const pid=randomUUID(), planId=cuid()
    const phone='+2567'+Array.from(randomUUID().replace(/-/g,'').slice(0,8)).map(c=>parseInt(c,16)%10).join('')
    const consent=(status:string)=>prisma.consentLog.create({data:{patientId:pid,channel:'WHATSAPP',status,source:'PATIENT_REQUEST'}})
    let conversationId:string|null=null
    let sharedId:string|null=null
    try {
      await prisma.patient.create({data:{id:pid,firstName:'Draft',lastName:'Synthetic',phone,dob:new Date('1985-01-01')}})
      await prisma.treatmentPlan.create({data:{id:planId,patientId:pid,doctorId,serviceId,status:'Planned',patientDecision:'Undecided',followUpAt:new Date(Date.now()-3600000),coordinatorId:users.get('receptionist')!,nextAction:'Discuss next step'}})
      const path='/pipeline/treatment/'+planId+'/follow-up/draft'
      const version=()=>prisma.treatmentPlan.findUniqueOrThrow({where:{id:planId},select:{updatedAt:true}}).then(p=>p.updatedAt.toISOString())
      const body=async()=>({channel:'WHATSAPP',expectedUpdatedAt:await version(),useAi:false})
      expect((await request('accounts',path)).status).toBe(403)
      expect((await request('blockedReceptionist',path)).status).toBe(403)
      expect((await request('dentist',path)).status).toBe(403)
      expect((await request('receptionist',path,'POST',await body())).status).toBe(409)
      await consent('OPT_IN')
      sharedId=randomUUID()
      await prisma.patient.create({data:{id:sharedId,firstName:'Shared',lastName:'Synthetic',phone,dob:new Date('1980-01-01')}})
      expect((await request('receptionist',path,'POST',await body())).status).toBe(409)
      await prisma.patient.delete({where:{id:sharedId}});sharedId=null
      const conv=await prisma.aiConversation.create({data:{patientId:pid,channel:'WHATSAPP',phoneNumber:phone,agentEnabled:false,status:'HUMAN_TAKEOVER'}})
      conversationId=conv.id
      await prisma.aiMessage.create({data:{conversationId:conv.id,role:'USER',content:'Please contact me',wamid:'wamid.synthetic.'+randomUUID()}})
      const created=await request('receptionist',path,'POST',await body())
      expect(created.status).toBe(201)
      const draft=await created.json() as {id:string}
      const view=await (await request('receptionist',path)).json() as {draft:{text:string;state:string};sendBlock:string|null}
      expect(view.draft.text).toContain('Hello Draft')
      expect(view.draft.state).toBe('DRAFT')
      expect(view.sendBlock).toBeNull()
      expect((await request('receptionist',path+'/send','POST',{draftId:draft.id,expectedUpdatedAt:await version(),confirmed:true})).status).toBe(409)
      const approve=async()=>request('receptionist',path+'/review','POST',{draftId:draft.id,expectedUpdatedAt:await version(),decision:'APPROVE',text:'Hello Draft, this is the clinic team. May we discuss your next steps?',confirmed:true})
      await consent('OPT_OUT')
      expect((await approve()).status).toBe(409)
      await consent('OPT_IN')
      expect((await approve()).status).toBe(200)
      const send=async()=>request('receptionist',path+'/send','POST',{draftId:draft.id,expectedUpdatedAt:await version(),confirmed:true})
      await consent('OPT_OUT')
      expect((await send()).status).toBe(409)
      await consent('OPT_IN')
      const {sendWhatsAppMessage}=await import('../ai-suite/whatsapp/whatsapp.service')
      const mocked=vi.mocked(sendWhatsAppMessage)
      mocked.mockClear()
      mocked.mockResolvedValueOnce('wamid.synthetic.accepted')
      expect((await send()).status).toBe(200)
      expect((await send()).status).toBe(409)
      expect(mocked).toHaveBeenCalledTimes(1)
      const sent=await (await request('receptionist',path)).json() as {draft:{state:string}}
      expect(sent.draft.state).toBe('ACCEPTED_BY_PROVIDER')
      const outcome=await request('receptionist','/pipeline/treatment/'+planId+'/follow-up/resolve','POST',{draftId:draft.id,draftResponse:'CLINICAL_QUESTION',resolution:'COMPLETED',note:'Patient asked for dentist review',nextAction:'Dentist to review question',expectedUpdatedAt:await version()})
      expect(outcome.status).toBe(200)
      expect(await prisma.treatmentPlan.findUnique({where:{id:planId},select:{clinicalReviewRequired:true,patientDecision:true,status:true}})).toMatchObject({clinicalReviewRequired:true,patientDecision:'Undecided',status:'Planned'})
      const ev=await prisma.treatmentFollowUpEvent.findMany({where:{treatmentPlanId:planId},orderBy:{createdAt:'asc'}})
      expect(ev.map(e=>e.eventType)).toEqual(expect.arrayContaining(['FOLLOW_UP_DRAFT_CREATED','FOLLOW_UP_DRAFT_APPROVED','FOLLOW_UP_DRAFT_SEND_STARTED','FOLLOW_UP_DRAFT_SEND_ACCEPTED','FOLLOW_UP_COMPLETED']))
      expect(ev.find(e=>e.eventType==='FOLLOW_UP_COMPLETED')?.newValues).toMatchObject({draftId:draft.id,draftResponse:'CLINICAL_QUESTION'})
      expect((await request('receptionist',path,'POST',await body())).status).toBe(409)
      const measured=await request('receptionist','/pipeline/treatment/follow-up/draft-metrics')
      expect(measured.status).toBe(200)
      const metrics=await measured.json() as {approved:number;providerAccepted:number;outcomes:number;responses:number}
      expect(metrics.approved).toBeGreaterThanOrEqual(1)
      expect(metrics.providerAccepted).toBeGreaterThanOrEqual(1)
      expect(metrics.outcomes).toBeGreaterThanOrEqual(1)
      expect(metrics.responses).toBeGreaterThanOrEqual(1)
    } finally {
      await prisma.treatmentFollowUpEvent.deleteMany({where:{treatmentPlanId:planId}})
      await prisma.treatmentPlan.deleteMany({where:{id:planId}})
      if(conversationId){await prisma.aiMessage.deleteMany({where:{conversationId}});await prisma.aiConversation.deleteMany({where:{id:conversationId}})}
      await prisma.consentLog.deleteMany({where:{patientId:pid}})
      await prisma.patientActivity.deleteMany({where:{patientId:pid}})
      await prisma.patient.deleteMany({where:{id:{in:[pid,...(sharedId?[sharedId]:[])]}}})
    }
  })

  it('reviews recommendations with current role, exact evidence, and no treatment or appointment mutation',async()=>{
    const planId=cuid()
    try{
      await prisma.treatmentPlan.create({data:{id:planId,patientId,doctorId,serviceId,status:'Planned',patientDecision:'Accepted',followUpAt:new Date(Date.now()-DAY)}})
      await prisma.treatmentFollowUpEvent.create({data:{treatmentPlanId:planId,actorId:users.get('receptionist')!,eventType:'COORDINATION_UPDATED',previousValues:{patientDecision:null},newValues:{patientDecision:'Accepted'}}})
      const path='/pipeline/treatment/priority'
      for(const staff of [null,'accounts','dentist','blockedReceptionist'] as const) expect((await request(staff,path)).status).toBe(staff===null?401:403)
      const get=async(view='current')=>{
        const response=await request('receptionist',path+'?view='+view+'&search=Scheduling%20fixture')
        expect(response.status).toBe(200)
        return await response.json() as {rows:{id:string;rules:{code:string;fingerprint:string;dismissed:boolean}[]}[]}
      }
      const before=await prisma.treatmentPlan.findUniqueOrThrow({where:{id:planId}})
      const data=await get()
      const rule=data.rows.find(r=>r.id===planId)!.rules.find(r=>r.code==='ACCEPTED_UNBOOKED')!
      expect(rule).toBeTruthy()
      expect(JSON.stringify(data)).not.toContain('0000000000')
      const reviewPath='/pipeline/treatment/'+planId+'/priority/review'
      const body={ruleCode:rule.code,fingerprint:rule.fingerprint,action:'DISMISS',reason:'Review with owner'}
      expect((await request('accounts',reviewPath,'POST',body)).status).toBe(403)
      expect((await request('admin',reviewPath,'POST',{...body,reason:''})).status).toBe(400)
      expect((await request('admin',reviewPath,'POST',body)).status).toBe(200)
      expect((await get('dismissed')).rows.find(r=>r.id===planId)?.rules[0].dismissed).toBe(true)
      expect((await request('admin',reviewPath,'POST',{...body,action:'RESTORE'})).status).toBe(200)
      expect((await get()).rows.find(r=>r.id===planId)?.rules.some(r=>r.code===rule.code)).toBe(true)
      expect(await prisma.treatmentPlan.findUniqueOrThrow({where:{id:planId}})).toEqual(before)
      expect(await prisma.appointment.count({where:{treatmentPlanId:planId}})).toBe(0)
      expect((await request('admin',reviewPath,'POST',{...body,action:'USEFUL'})).status).toBe(200)
      await prisma.treatmentPlan.update({where:{id:planId},data:{clinicalReviewRequired:true}})
      expect((await request('admin',reviewPath,'POST',body)).status).toBe(409)
      const held=(await get()).rows.find(r=>r.id===planId)!.rules[0]
      expect(held.code).toBe('CLINICAL_REVIEW')
      expect((await request('admin',reviewPath,'POST',{...body,ruleCode:held.code,fingerprint:held.fingerprint})).status).toBe(409)
      expect(await prisma.treatmentFollowUpEvent.count({where:{treatmentPlanId:planId,eventType:'TREATMENT_PRIORITY_REVIEW'}})).toBe(3)
    }finally{
      await prisma.treatmentFollowUpEvent.deleteMany({where:{treatmentPlanId:planId}})
      await prisma.treatmentPlan.deleteMany({where:{id:planId}})
    }
  })
  it('validates clinician readiness, exact resources and full duration, preserves reservations across concurrent and legacy bookings',async()=>{
    const planId=cuid(),day=new Date(Date.now()+80*DAY).toISOString().slice(0,10),dow=new Date(day).getUTCDay()
    const path='/scheduling/intelligent',readiness=path+'/'+planId+'/readiness',recommendations=path+'/'+planId+'/recommendations?'+new URLSearchParams({startDate:day,endDate:day,earliestTime:'09:00',latestTime:'12:00'})
    const pref={startDate:day,endDate:day,earliestTime:'09:00',latestTime:'12:00'},startAt=new Date(day+'T08:00:00+03:00').toISOString(),endAt=new Date(day+'T17:00:00+03:00').toISOString()
    const prior=await prisma.workingHours.findUnique({where:{dayOfWeek:dow}})
    try {
      await prisma.workingHours.upsert({where:{dayOfWeek:dow},create:{dayOfWeek:dow,isOpen:true,openTime:'08:00',closeTime:'17:00',breaks:[]},update:{isOpen:true,openTime:'08:00',closeTime:'17:00',breaks:[]}})
      await prisma.doctorSchedule.create({data:{doctorId,dayOfWeek:dow,isOpen:true,openTime:'08:00',closeTime:'17:00',breaks:[],slots:[]}})
      await prisma.treatmentPlan.create({data:{id:planId,patientId,doctorId,serviceId,status:'Planned',patientDecision:'Accepted',followUpAt:new Date(Date.now()+DAY)}})
      await prisma.treatmentFollowUpEvent.create({data:{treatmentPlanId:planId,actorId:users.get('receptionist')!,eventType:'COORDINATION_UPDATED',previousValues:{patientDecision:null},newValues:{patientDecision:'Accepted'}}})
      const config={resources:['CHAIR','EQUIPMENT','ASSISTANT'].map((kind,i)=>({id:'pilot-'+i,name:'Synthetic '+kind,kind,windows:[{startAt,endAt}]})),profiles:[{serviceId,qualifiedDoctorIds:[doctorId],chairIds:['pilot-0'],equipmentIds:['pilot-1'],assistantIds:['pilot-2'],minimumDurationMins:90}]}
      expect((await request('receptionist',path+'/config','PUT',{expectedVersion:null,config})).status).toBe(403)
      expect((await request('admin',path+'/config','PUT',{expectedVersion:null,config})).status).toBe(200)
      expect((await request('blockedReceptionist',readiness)).status).toBe(403)
      expect((await request('otherDentist',readiness)).status).toBe(404)
      expect((await request('receptionist',recommendations)).status).toBe(409)
      const check=await (await request('dentist',readiness)).json() as {planVersion:string;visitEvidence:string}
      const clinical={expectedPlanVersion:check.planVersion,visitEvidence:check.visitEvidence,durationMins:90,labStatus:'PENDING',sequenceStatus:'CLEARED',earliestDate:day,reason:'Synthetic clinical review'}
      expect((await request('receptionist',readiness,'POST',clinical)).status).toBe(403)
      expect((await request('dentist',readiness,'POST',{...clinical,durationMins:60})).status).toBe(400)
      expect((await request('dentist',readiness,'POST',clinical)).status).toBe(200)
      expect((await request('receptionist',recommendations)).status).toBe(409)
      expect((await request('dentist',readiness,'POST',{...clinical,labStatus:'READY'})).status).toBe(200)
      const suggested=await request('receptionist',recommendations)
      expect(suggested.status).toBe(200)
      const data=await suggested.json() as {slots:{startAt:string;endAt:string;resourceIds:string[]}[];planVersion:string;configVersion:string;readinessId:string}
      const slot=data.slots[0]
      expect(slot.resourceIds).toEqual(['pilot-0','pilot-1','pilot-2'])
      const payload={patientId,doctorId,serviceId,treatmentPlanId:planId,treatmentCoordination:true,notify:false,startAt:slot.startAt,endAt:slot.endAt}
      expect((await request('receptionist','/scheduling/appointments','POST',payload)).status).toBe(409)
      const intelligent={resourceIds:slot.resourceIds,planVersion:data.planVersion,configVersion:data.configVersion,readinessId:data.readinessId,preference:pref,confirmed:true}
      expect((await request('receptionist','/scheduling/appointments','POST',{...payload,endAt:new Date(Date.parse(slot.startAt)+60*60000).toISOString(),intelligent})).status).toBe(409)
      const responses=await Promise.all([request('receptionist','/scheduling/appointments','POST',{...payload,intelligent}),request('admin','/scheduling/appointments','POST',{...payload,intelligent})])
      expect(responses.map(r=>r.status).sort()).toEqual([201,409])
      const booked=await prisma.appointment.findFirstOrThrow({where:{treatmentPlanId:planId}})
      expect(booked.schedulingResourceIds).toEqual(slot.resourceIds)
      await expect(prisma.appointment.create({data:{patientId,doctorId:otherDoctorId,serviceId,startAt:booked.startAt,endAt:booked.endAt}})).rejects.toThrow(/STAGE6_RESOURCE_CONFLICT/)
      expect((await request('admin','/scheduling/appointments/'+booked.id,'PATCH',{startAt:new Date(+booked.startAt+15*60000).toISOString(),endAt:new Date(+booked.endAt+15*60000).toISOString(),notify:false})).status).toBe(409)
      const metrics=await (await request('admin',path+'/capacity?'+new URLSearchParams(pref))).json() as {bookedChairMinutes:number;actualProductiveMinutes:number|null}
      expect(metrics.bookedChairMinutes).toBe(90)
      expect(metrics.actualProductiveMinutes).toBeNull()
      expect(await prisma.treatmentPlan.findUnique({where:{id:planId},select:{status:true,patientDecision:true}})).toMatchObject({status:'Planned',patientDecision:'Accepted'})
    }finally{
      await prisma.task.deleteMany({where:{id:schedulingTaskId(planId)}})
      await prisma.appointment.deleteMany({where:{treatmentPlanId:planId}})
      await prisma.treatmentFollowUpEvent.deleteMany({where:{treatmentPlanId:planId}})
      await prisma.treatmentPlan.deleteMany({where:{id:planId}})
      await prisma.appSetting.deleteMany({where:{key:'treatment_intelligent_scheduling_v1'}})
      await prisma.doctorSchedule.deleteMany({where:{doctorId,dayOfWeek:dow}})
      if(prior)await prisma.workingHours.update({where:{dayOfWeek:dow},data:{isOpen:prior.isOpen,openTime:prior.openTime,closeTime:prior.closeTime,breaks:prior.breaks as import('@prisma/client').Prisma.InputJsonValue}})
      else await prisma.workingHours.deleteMany({where:{dayOfWeek:dow}})
    }
  })
})
