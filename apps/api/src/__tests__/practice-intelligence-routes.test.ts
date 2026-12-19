import { beforeEach, describe, expect, it, vi } from 'vitest'
import { adminOnly } from '../middleware/rbac'

// Synthetic data only. The AI provider is mocked; no network calls.
vi.setConfig({ testTimeout: 60000 })
process.env.DATABASE_URL       ??= 'postgresql://test:test@localhost:5432/test'
process.env.JWT_SECRET         ??= 'test-jwt-secret-not-real-'.padEnd(32, '0')
process.env.JWT_REFRESH_SECRET ??= 'test-jwt-refresh-not-real-'.padEnd(32, '0')

const state = vi.hoisted(() => ({ upserts: [] as any[], audit: [] as any[], hosted: [] as any[], goals: null as string | null }))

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
    appSetting: {
      upsert: vi.fn(async ({ create }: any) => { if (state.goals === null) state.goals = create.value; return {} }),
      update: vi.fn(async ({ data }: any) => { state.goals = data.value; return {} }),
    },
    $queryRaw: vi.fn(async () => [{ value: state.goals }]),
  }
  return {
    prisma: {
      doctor: { findMany: vi.fn(async () => [doctor]), findUnique: vi.fn(async ({ where }: any) => (where.id === doctor.id ? { id: doctor.id, schedules: [] } : null)) },
      appointment: { findMany: vi.fn(async () => appointments) },
      blockedTime: { findMany: vi.fn(async () => []) },
      specialDay: { findMany: vi.fn(async () => []) },
      auditLog: { findMany: vi.fn(async () => []) },
      patientActivity: { findMany: vi.fn(async () => []) },
      clinicalProductionEntry: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0), aggregate: vi.fn(async () => ({ _sum: { amountUGX: null }, _count: { _all: 0 } })), groupBy: vi.fn(async () => []) },
      appSetting: {
        findMany: vi.fn(async () => (state.goals ? [{ key: 'practice_business_goals_v1', value: state.goals }] : [])),
        findUnique: vi.fn(async () => (state.goals ? { key: 'practice_business_goals_v1', value: state.goals } : null)),
      },
      treatmentPlan: { findMany: vi.fn(async () => []) },
      consentLog: { findMany: vi.fn(async () => []) },
      payment: { count: vi.fn(async () => 0), aggregate: vi.fn(async () => ({ _sum: { amountUGX: null }, _count: { _all: 0 } })), findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
      invoice: { aggregate: vi.fn(async () => ({ _sum: { totalUGX: 250000 }, _count: { _all: 1 } })), findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
      patientFeedback: { findMany: vi.fn(async () => []) },
      reviewRequestLog: { groupBy: vi.fn(async () => []) },
      reviewRequestConfig: { findFirst: vi.fn(async () => null) },
      lead: { groupBy: vi.fn(async () => []) },
      user: { findUnique: vi.fn(async () => ({ firstName: 'Synthetic', lastName: 'Manager' })) },
      $queryRaw: vi.fn(async () => [{ count: 0n }]),
      waitlistEntry: { findMany: vi.fn(async () => []) },
      patient: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0), groupBy: vi.fn(async () => []) },
      service: { findMany: vi.fn(async () => []) },
      task: {
        findMany: vi.fn(async () => []),
        count: vi.fn(async () => 2),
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

beforeEach(() => { state.upserts.length = 0; state.audit.length = 0; state.hosted.length = 0; state.goals = null })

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

  it('prepares all five Kampala briefing periods with their own headline and no AI call', async () => {
    const briefing = await route('get', '/briefing')
    const headlines: Record<string, string> = {
      yesterday: "Here's how you performed yesterday!", today: "Here's what's going on today!", tomorrow: "Let's make tomorrow a great day!",
      week: "Here's how your week is shaping up!", month: "Here's how your business is growing!",
    }
    for (const period of Object.keys(headlines)) {
      const r = await call(briefing, { query: { period } })
      expect(r.status).toBe(200)
      expect(r.body.headline).toBe(headlines[period])
      expect(r.body.startDate <= r.body.endDate).toBe(true)
      expect(Array.isArray(r.body.narrative)).toBe(true)
      expect(r.body.narrative.length).toBeGreaterThan(0)
      // Payments are not recorded: collections are withheld, not shown as zero.
      expect(r.body.collections.recorded).toBe(false)
      expect(r.body.collections.collectionPercent).toBeNull()
      expect(r.body.notes.join(' ')).toMatch(/not recorded/)
    }
    expect(state.hosted).toHaveLength(0)
  })

  it('keeps proposed goals inactive until management approves them, with an audited history', async () => {
    const propose = await route('post', '/goals/versions')
    const decide = await route('post', '/goals/versions/:id/decision')
    const goals = await route('get', '/goals')
    const body = {
      effectiveFrom: '2099-01-01', dailyProductionUGX: [0, 3_000_000, 3_000_000, 3_000_000, 3_000_000, 3_000_000, 1_500_000],
      targets: { treatmentAcceptancePercent: 65, attendancePercent: 90, capacityUtilisationPercent: 80, satisfactionRating: 4.5, collectionPercent: null },
      note: 'Synthetic test',
    }
    expect((await call(propose, { body: { ...body, effectiveFrom: '2020-01-01' } })).status).toBe(400)
    const created = await call(propose, { body })
    expect(created.status).toBe(201)
    expect(created.body.active).toBe(false)
    expect((await call(propose, { body })).status).toBe(409)
    let g = await call(goals, {})
    expect(g.body.current).toBeNull()
    expect(g.body.pending).toHaveLength(1)
    const approved = await call(decide, { params: { id: created.body.version.id }, body: { decision: 'APPROVED' } })
    expect(approved.status).toBe(200)
    expect((await call(decide, { params: { id: created.body.version.id }, body: { decision: 'REJECTED' } })).status).toBe(409)
    g = await call(goals, {})
    // Effective in the future: today's goal is unchanged; history is kept.
    expect(g.body.current).toBeNull()
    expect(g.body.history[0].status).toBe('APPROVED')
    expect(state.audit.map(a => a.actionType)).toEqual(['PROPOSE', 'APPROVE'])
    expect(state.audit.every(a => a.resource === 'BUSINESS_GOALS')).toBe(true)
  })

  it('answers recognised advisor questions from clinic records and only sends aggregates to the AI', async () => {
    const advisor = await route('post', '/advisor')
    const r = await call(advisor, { body: { question: 'How did we perform yesterday?' } })
    expect(r.status).toBe(200)
    expect(r.body.basis).toBe('CLINIC_RECORDS')
    expect(r.body.links[0]).toMatchObject({ section: 'briefing', period: 'yesterday' })
    expect(state.hosted).toHaveLength(0)
    const open = await call(advisor, { body: { question: 'Should we open on Sundays?' } })
    expect(open.body.basis).toBe('AI_FROM_AGGREGATES')
    expect(state.hosted).toHaveLength(1)
    expect(JSON.stringify(state.hosted[0])).not.toMatch(/Zephyrine|Secretname|\+256700000000|appt-1|pat-1/)
  })

  it('reports impact without treating potential value as earned', async () => {
    const impact = await route('get', '/impact')
    const r = await call(impact, { query: { month: '2026-11' } })
    expect(r.status).toBe(200)
    expect(r.body.attribution.deliveredValueUGX).toBe(0)
    expect(r.body.attribution.collectedUGX).toBeNull()
    expect(r.body.potential.note).toMatch(/not earned/)
    expect(r.body.trend).toHaveLength(6)
  })

  it('withholds collections in financial intelligence when no payments are recorded', async () => {
    const financial = await route('get', '/financial')
    const r = await call(financial, { query: { startDate: '2026-11-01', endDate: '2026-11-30' } })
    expect(r.status).toBe(200)
    expect(r.body.collectedUGX).toBeNull()
    expect(r.body.invoicedUGX).toBe(250000)
    expect(r.body.collectionsExplanation).toMatch(/shown as unavailable instead of zero/)
  })
})
