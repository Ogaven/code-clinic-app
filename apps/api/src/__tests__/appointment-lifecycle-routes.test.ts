import { beforeEach, describe, expect, it, vi } from 'vitest'

// Drives the real scheduling route handlers with an in-memory Prisma fake.
// Synthetic records only; every outbound side effect is mocked.
vi.setConfig({ testTimeout: 60000 })
process.env.DATABASE_URL       ??= 'postgresql://test:test@localhost:5432/test'
process.env.JWT_SECRET         ??= 'test-jwt-secret-not-real-'.padEnd(32, '0')
process.env.JWT_REFRESH_SECRET ??= 'test-jwt-refresh-not-real-'.padEnd(32, '0')

const db = vi.hoisted(() => ({
  appointments: new Map<string, any>(),
  audit: [] as any[],
  settings: new Map<string, string>(),
  created: [] as any[],
}))

vi.mock('../lib/prisma', () => {
  const withRelations = (a: any) => a && ({
    ...a,
    patient: { id: a.patientId, firstName: 'Synthetic', lastName: 'Patient', phone: '+000' },
    doctor: { id: a.doctorId, user: { id: 'u-doc', firstName: 'Synthetic', lastName: 'Dentist', email: 'x@example.invalid' } },
    service: { id: 'svc', name: 'Synthetic Cleaning', priceUGX: 0, durationMins: 30 },
  })
  const overlaps = (where: any) => [...db.appointments.values()].find(a =>
    a.doctorId === where.doctorId && !(where.status?.notIn ?? []).includes(a.status) &&
    a.startAt < where.startAt.lt && a.endAt > where.endAt.gt && a.id !== where.id?.not) ?? null
  return {
    prisma: {
      appointment: {
        findUnique: vi.fn(async ({ where, include }: any) => {
          const a = db.appointments.get(where.id)
          return include ? withRelations(a) : a ?? null
        }),
        findFirst: vi.fn(async ({ where }: any) => overlaps(where)),
        update: vi.fn(async ({ where, data }: any) => {
          const updated = { ...db.appointments.get(where.id), ...data }
          db.appointments.set(where.id, updated)
          return withRelations(updated)
        }),
        create: vi.fn(async ({ data }: any) => {
          const row = { id: `new-${db.created.length + 1}`, status: 'PENDING', ...data }
          db.created.push(row)
          return withRelations(row)
        }),
      },
      patient: { findUnique: vi.fn(async () => ({ isActive: true })) },
      service: { findUnique: vi.fn(async () => ({ id: 'svc', name: 'Synthetic Cleaning', durationMins: 30, priceUGX: 0 })) },
      blockedTime: { findFirst: vi.fn(async () => null) },
      appSetting: { findUnique: vi.fn(async ({ where }: any) => (db.settings.has(where.key) ? { value: db.settings.get(where.key) } : null)) },
      auditLog: { create: vi.fn(async ({ data }: any) => { db.audit.push(data); return data }), findFirst: vi.fn(async () => null) },
      patientActivity: { create: vi.fn(async () => ({})) },
      notification: { create: vi.fn(async () => ({})), findFirst: vi.fn(async () => null) },
      invoice: { findUnique: vi.fn(async () => ({ id: 'existing' })), count: vi.fn(async () => 0), create: vi.fn() },
      user: { findMany: vi.fn(async () => []) },
    },
  }
})
vi.mock('../lib/doctor-access', () => ({ appointmentVisibleToUser: vi.fn(async () => true), authenticatedDoctorId: vi.fn(async () => null) }))
vi.mock('../services/gcal', () => ({ syncAppointmentToGCal: vi.fn(async () => {}) }))
vi.mock('../ai-suite/notifications/notification.service', () => ({ sendAppointmentNotification: vi.fn(async () => {}) }))
vi.mock('../ai-suite/whatsapp/whatsapp.service', () => ({ sendWhatsAppMessage: vi.fn(), sendWhatsAppTemplate: vi.fn() }))
vi.mock('../services/push.service', () => ({ sendPushToUser: vi.fn(async () => {}) }))
vi.mock('../crm-automation/patient-tags.service', () => ({ recordVisitFlag: vi.fn(async () => {}) }))
vi.mock('../crm-automation/waitlist.service', () => ({ notifyWaitlistForOpenSlot: vi.fn(async () => ({})), notifyReceptionIfWaitlistUnfilled: vi.fn(async () => {}) }))
vi.mock('../crm-automation/review-request.service', () => ({ scheduleReviewRequest: vi.fn(async () => {}) }))
vi.mock('../crm-automation/lead-patient-link.service', () => ({ checkAndConvertLeadOnBooking: vi.fn(async () => {}) }))
vi.mock('../crm-automation/automation-events.service', () => ({ exitActiveEnrollments: vi.fn(async () => {}) }))
vi.mock('../services/audit.service', () => ({ logAudit: vi.fn(async (entry: any) => { db.audit.push({ ...entry, viaLogAudit: true }) }) }))

type Handler = (req: any, res: any, next?: any) => unknown
async function handler(method: string, path: string): Promise<Handler> {
  const { default: router } = await import('../routes/scheduling')
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method])
  const stack = layer.route.stack
  return stack[stack.length - 1].handle
}

function call(h: Handler, req: any) {
  return new Promise<{ status: number; body: any }>(resolve => {
    const res: any = { statusCode: 200 }
    res.status = (s: number) => { res.statusCode = s; return res }
    res.json = (body: any) => { resolve({ status: res.statusCode, body }); return res }
    void h({ user: { id: 'u-admin', role: 'ADMIN', firstName: 'Synthetic', lastName: 'Admin' }, headers: {}, query: {}, ...req }, res)
  })
}

const appointment = (overrides: Record<string, unknown>) => ({
  id: 'appt-1', patientId: 'pat-1', doctorId: 'doc-1', serviceId: 'svc', status: 'CONFIRMED',
  startAt: new Date(Date.now() + 60 * 60_000), endAt: new Date(Date.now() + 90 * 60_000),
  arrivedAt: null, withProviderAt: null, departedAt: null, ...overrides,
})

beforeEach(() => {
  db.appointments.clear()
  db.audit.length = 0
  db.created.length = 0
  db.settings.clear()
})

describe('appointment status lifecycle', () => {
  it('refuses a premature no-show before the appointment has started', async () => {
    db.appointments.set('appt-1', appointment({}))
    const r = await call(await handler('patch', '/appointments/:id/status'), { params: { id: 'appt-1' }, body: { status: 'NO_SHOW' } })
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('NO_SHOW_TOO_EARLY')
    expect(db.appointments.get('appt-1').status).toBe('CONFIRMED')
  })

  it('allows a no-show after the grace period and records structured history with the reason', async () => {
    db.appointments.set('appt-1', appointment({ startAt: new Date(Date.now() - 30 * 60_000), endAt: new Date(Date.now() - 10 * 60_000) }))
    const r = await call(await handler('patch', '/appointments/:id/status'), { params: { id: 'appt-1' }, body: { status: 'NO_SHOW', reason: 'No answer on two calls' } })
    expect(r.status).toBe(200)
    const event = db.audit.find(e => e.resource === 'APPOINTMENT_STATUS')
    expect(JSON.parse(event.fieldChanges)).toEqual({ before: { status: 'CONFIRMED' }, after: { status: 'NO_SHOW' } })
    expect(event.notes).toBe('No answer on two calls')
  })

  it('treats a repeated status as a no-op so arrival is never double counted', async () => {
    const firstArrival = new Date(Date.now() - 5 * 60_000)
    db.appointments.set('appt-1', appointment({ status: 'ARRIVED', arrivedAt: firstArrival }))
    const r = await call(await handler('patch', '/appointments/:id/status'), { params: { id: 'appt-1' }, body: { status: 'ARRIVED' } })
    expect(r.status).toBe(200)
    expect(r.body.unchanged).toBe(true)
    expect(db.appointments.get('appt-1').arrivedAt).toBe(firstArrival)
    expect(db.audit.filter(e => e.resource === 'APPOINTMENT_STATUS')).toHaveLength(0)
  })

  it('keeps the first seating time when the flow is repeated', async () => {
    const seated = new Date(Date.now() - 20 * 60_000)
    db.appointments.set('appt-1', appointment({ status: 'IN_OPERATORY', arrivedAt: seated, withProviderAt: seated }))
    await call(await handler('patch', '/appointments/:id/status'), { params: { id: 'appt-1' }, body: { status: 'WITH_PROVIDER' } })
    expect(db.appointments.get('appt-1').withProviderAt).toBe(seated)
  })
})

describe('booking conflict checking', () => {
  const body = (start: Date) => ({
    patientId: '00000000-0000-4000-8000-000000000001', doctorId: 'doc-1', serviceId: '00000000-0000-4000-8000-000000000002',
    startAt: start.toISOString(), endAt: new Date(start.getTime() + 30 * 60_000).toISOString(),
  })

  it('blocks a new overlapping booking when conflict checking is on, unless staff explicitly override', async () => {
    db.appointments.set('appt-1', appointment({}))
    const create = await handler('post', '/appointments')
    const start = new Date(db.appointments.get('appt-1').startAt.getTime() + 10 * 60_000)
    const blocked = await call(create, { body: body(start) })
    expect(blocked.status).toBe(409)
    expect(blocked.body.code).toBe('DOCTOR_CONFLICT')
    expect(db.created).toHaveLength(0)

    const override = await call(create, { body: { ...body(start), allowOverlap: true } })
    expect(override.status).toBe(201)
    expect(db.audit.some(e => e.entityName === 'Overlapping booking approved by staff')).toBe(true)
  })

  it('ignores cancelled and no-show bookings when checking conflicts', async () => {
    db.appointments.set('appt-1', appointment({ status: 'CANCELLED' }))
    const start = new Date(db.appointments.get('appt-1').startAt.getTime())
    const r = await call(await handler('post', '/appointments'), { body: body(start) })
    expect(r.status).toBe(201)
  })

  it('keeps allowing overlaps when the clinic has switched overlapping bookings on', async () => {
    db.settings.set('allow_overlapping_appointments', 'true')
    db.appointments.set('appt-1', appointment({}))
    const r = await call(await handler('post', '/appointments'), { body: body(db.appointments.get('appt-1').startAt) })
    expect(r.status).toBe(201)
  })
})
