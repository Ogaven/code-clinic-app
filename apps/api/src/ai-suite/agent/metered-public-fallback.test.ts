import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PrismaClient } from '@prisma/client'
const m = vi.hoisted(() => ({
  reserve: vi.fn(), settle: vi.fn(), unknown: vi.fn(), deepseek: vi.fn(), luna: vi.fn(),
}))
vi.mock('./ai-budget-postgres', () => ({
  reserveBudgetAtomic: m.reserve, settleBudgetAtomic: m.settle, markBudgetOutcomeUnknown: m.unknown,
}))
vi.mock('./deepseek-client', () => ({ completeRoutineWithDeepSeek: m.deepseek }))
vi.mock('./public-luna-client', () => ({ completePublicWithLuna: m.luna }))
import { runMeteredPublicFallback } from './metered-public-fallback'
const db = {} as PrismaClient
const reply = { text: 'Contact reception.', inputTokens: 20, outputTokens: 5 }
const price = { reserveUsd: 0.01, actualCostUsd: () => 0.001 }
const run = () => runMeteredPublicFallback(db, 'general_services', { deepseek: price, openai: price })
describe('metered public fallback', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubEnv('HYBRID_AI_ENABLED', 'true')
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic')
    vi.stubEnv('PUBLIC_AI_LUNA_FALLBACK_ENABLED', 'true')
    m.reserve.mockResolvedValue({ month: '2026-11' })
    m.settle.mockResolvedValue({ overrun: false })
    m.unknown.mockResolvedValue(undefined)
    m.deepseek.mockResolvedValue(reply)
    m.luna.mockResolvedValue(reply)
  })
  afterEach(() => { vi.unstubAllEnvs() })
  it('settles primary success without Luna', async () => {
    expect((await run()).provider).toBe('deepseek')
    expect(m.reserve).toHaveBeenCalledTimes(1)
    expect(m.settle).toHaveBeenCalledTimes(1)
    expect(m.luna).not.toHaveBeenCalled()
  })
  it('retains failed primary reservation and independently reserves Luna', async () => {
    m.deepseek.mockRejectedValue(Object.assign(new Error('outage'), { status: 503 }))
    expect((await run()).provider).toBe('openai')
    expect(m.reserve).toHaveBeenCalledTimes(2)
    expect(m.reserve.mock.calls[0][1].provider).toBe('deepseek')
    expect(m.reserve.mock.calls[1][1].provider).toBe('openai')
    expect(m.reserve.mock.calls[0][1].requestId).not.toBe(m.reserve.mock.calls[1][1].requestId)
    expect(m.unknown).toHaveBeenCalled()
    expect(m.settle).toHaveBeenCalledTimes(1)
  })
  it('does not call Luna if its reservation is denied', async () => {
    m.deepseek.mockRejectedValue({ status: 503 })
    m.reserve.mockResolvedValueOnce({ month: '2026-11' }).mockRejectedValueOnce(new Error('budget denied'))
    await expect(run()).rejects.toThrow('budget denied')
    expect(m.luna).not.toHaveBeenCalled()
  })
  it('does not fall back after settlement failure', async () => {
    m.settle.mockRejectedValue(new Error('ledger unavailable'))
    await expect(run()).rejects.toThrow('ledger unavailable')
    expect(m.luna).not.toHaveBeenCalled()
  })
  it('does not fall back if recording unknown outcome fails', async () => {
    m.deepseek.mockRejectedValue({ status: 503 })
    m.unknown.mockRejectedValue(new Error('ledger unavailable'))
    await expect(run()).rejects.toThrow('ledger unavailable')
    expect(m.luna).not.toHaveBeenCalled()
  })
})
