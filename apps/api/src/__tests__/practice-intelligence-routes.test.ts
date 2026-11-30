import { beforeEach, describe, expect, it, vi } from 'vitest'
import { adminOnly } from '../middleware/rbac'

// Synthetic data only. The AI provider is mocked; no network calls.
vi.setConfig({ testTimeout: 60000 })
process.env.DATABASE_URL       ??= 'postgresql://test:test@localhost:5432/test'
process.env.JWT_SECRET         ??= 'test-jwt-secret-not-real-'.padEnd(32, '0')
process.env.JWT_REFRESH_SECRET ??= 'test-jwt-refresh-not-real-'.padEnd(32, '0')

const state = vi.hoisted(() => ({ upserts: [] as any[], audit: [] as any[], hosted: [] as any[] }))

vi.mock('../lib/prisma', () => {
  const doctor = {
    id: '11111111-1111-4111-8111-111111111111', workingDays: '[1,2,3,4,5]', workingHours: '{"start":"08:00","end":"17:00"}',
    user: { firstName: 'Synthetic', lastName: 'Dentist' }, schedules: [],
  }
  const appointments = [{
    id: 'appt-1', patientId: 'pat-1', doctorId: doctor.id, serviceId: 'svc', status: 'NO_SHOW',
    startAt: new Date('2026-11-30T07:00:00Z'), endAt: new Date('2026-11-30T07:30:00Z'), createdAt: new Date('2026-11-20T07:00:00Z'),
    arrivedAt: null, withProviderAt: null, departedAt: null, staffConfirmedAt: null, treatmentPlanId: null,
    patient: { firstName: 'Zephyrine', lastName: 'Secretname', phone: '+256700000000' }, service: { name: 'Synthetic Cleaning' },
    doctor: { user: { firstName: 'Synthetic', lastName: 'Dentist' } },
  }]
  const tx = {
    doctorSchedule: { upsert: vi.fn(async (args: any) => { state.upserts.push(args); return {} }) },
    auditLog: { create: vi.fn(async ({ data }: any) => { state.audit.push(data); return data }) },
  }
  return {
    prisma: {
      doctor: { findMany: vi.fn(async () => [doctor]), findUnique: vi.fn(async ({ where }: any) => (where.id === doctor.id ? { id: doctor.id, schedules: [] } : null)) },
      appointment: { findMany: vi.fn(async () => appointments) },
      blockedTime: { findMany: vi.fn(async () => []) },
      specialDay: { findMany: vi.fn(async () => []) },
      auditLog: { findMany: vi.fn(async () => []) },
      patientActivity: { findMany: vi.fn(async () => []) },
      clinicalProductionEntry: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
      appSetting: { findMany: vi.fn(async () => []) },
      treatmentPlan: { findMany: vi.fn(async () => []) },
      waitlistEntry: { findMany: vi.fn(async () => []) },
      patient: { findMany: vi.fn(async () => []) },
      service: { findMany: vi.fn(async () => []) },
      task: {
        findMany: vi.fn(async () => []),
        groupBy: vi.fn(async () => [
          { approvalStatus: 'PENDING_REVIEW', status: 'OPEN', _count: { _all: 2 } },
          { approvalStatus: 'APPROVED', status: 'OPEN', _count: { _all: 1 } },
          { approvalStatus: 'APPROVED', status: 'DONE', _count: { _all: 4 } },
        ]),
      },
      $transaction: vi.fn(async (fn: any) => fn(tx)),
    },
  }
})
vi.mock('../ai-suite/agent/hosted-text', () => ({
  completeHostedText: vi.fn(async (request: any) => { state.hosted.push(request); return { text: '- Synthetic summary', provider: 'openai', model: 'gpt-5.6-luna' } }),
}))

type Handler = (req: any, res: any, next?: any) => unknown
async function route(method: string, path: string): Promise<Handler> {
  const { default: router } = await import('../routes/practice-intelligence')
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method])
  return layer.route.stack[layer.route.stack.length - 1].handle
}
function call(h: Handler, req: any) {
  return new Promise<{ status: number; body: any }>(resolve => {
    const res: any = { statusCode: 200 }
    res.status = (s: number) => { res.statusCode = s; return res }
    res.json = (body: any) => { resolve({ status: res.statusCode, body }); return res }
    void h({ user: { id: 'u-admin', role: 'ADMIN' }, query: {}, body: {}, params: {}, ...req }, res)
  })
}
const DOCTOR = '11111111-1111-4111-8111-111111111111'
const week = (overrides: Record<string, unknown> = {}) => [0, 1, 2, 3, 4, 5, 6].map(d => ({
  dayOfWeek: d, isOpen: d >= 1 && d <= 5, openTime: d >= 1 && d <= 5 ? '09:00' : null, closeTime: d >= 1 && d <= 5 ? '17:00' : null,
  breaks: d >= 1 && d <= 5 ? [{ start: '13:00', end: '14:00' }] : [], ...overrides,
}))

beforeEach(() => { state.upserts.length = 0; state.audit.length = 0; state.hosted.length = 0 })

describe('Practice Intelligence API', () => {
  it('is mounted behind authentication and administrator-only access', async () => {
    const { default: router } = await import('../routes/practice-intelligence')
    const middleware = (router as any).stack.filter((l: any) => !l.route).map((l: any) => l.handle)
    expect(middleware).toContain(adminOnly)
    const res: any = { statusCode: 200, status(s: number) { this.statusCode = s; return this }, json() { return this } }
    const next = vi.fn()
    adminOnly({ user: { role: 'RECEPTIONIST' } } as any, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(403)
  })

  it('validates and bounds the reporting range', async () => {
    const overview = await route('get', '/overview')
    expect((await call(overview, { query: { startDate: '2026-02-30', endDate: '2026-03-01' } })).status).toBe(400)
    expect((await call(overview, { query: { startDate: '2026-01-01', endDate: '2026-06-01' } })).status).toBe(400)
    const ok = await call(overview, { query: { startDate: '2026-11-30', endDate: '2026-11-30' } })
    expect(ok.status).toBe(200)
    expect(ok.body.appointments.noShows).toBe(1)
  })

  it('saves a confirmed schedule only when all seven days are valid, and audits it', async () => {
    const confirm = await route('post', '/schedules/:doctorId/confirm')
    expect((await call(confirm, { params: { doctorId: DOCTOR }, body: { days: week().slice(0, 6) } })).status).toBe(400)
    expect((await call(confirm, { params: { doctorId: DOCTOR }, body: { days: week({ breaks: [{ start: '07:00', end: '08:00' }] }) } })).status).toBe(400)
    expect(state.upserts).toHaveLength(0)
    const ok = await call(confirm, { params: { doctorId: DOCTOR }, body: { days: week() } })
    expect(ok.status).toBe(200)
    expect(state.upserts).toHaveLength(7)
    expect(state.audit[0]).toMatchObject({ resource: 'DOCTOR_SCHEDULE', entityId: DOCTOR })
    expect((await call(confirm, { params: { doctorId: 'unknown' }, body: { days: week() } })).status).toBe(404)
  })

  it('sends only aggregate figures to the AI summary, never patient details', async () => {
    const explain = await route('post', '/explain')
    const r = await call(explain, { body: { startDate: '2026-11-30', endDate: '2026-11-30' } })
    expect(r.status).toBe(200)
    expect(r.body.basis).toBe('AGGREGATE_FIGURES_ONLY')
    const sent = JSON.stringify(state.hosted[0])
    expect(state.hosted[0].workload).toBe('PRACTICE_INSIGHTS')
    expect(sent).not.toMatch(/Zephyrine|Secretname|\+256700000000|appt-1|pat-1/)
  })

  it('serves a compact dashboard summary from deterministic figures without any AI call', async () => {
    const summary = await route('get', '/summary')
    const r = await call(summary, {})
    expect(r.status).toBe(200)
    expect(state.hosted).toHaveLength(0)
    expect(r.body.week.startDate <= r.body.week.endDate).toBe(true)
    expect(r.body.actions).toMatchObject({ awaitingApproval: 2, approvedOpen: 1 })
    expect(r.body.insights.length).toBeLessThanOrEqual(3)
    expect(r.body.capacity).toHaveProperty('treatedMinutes')
    expect(r.body.forecast.attendance).toBeNull()
    expect(r.body.forecast.attendanceRequirements.length).toBeGreaterThan(0)
    expect(JSON.stringify(r.body)).not.toMatch(/Zephyrine|Secretname|\+256700000000/)
  })
})
