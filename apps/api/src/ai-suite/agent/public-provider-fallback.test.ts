import { afterEach, describe, expect, it, vi } from 'vitest'
import { completePublicWithFallback, PublicProviderUnavailable } from './public-provider-fallback'
import type { PublicRoutineFaq } from './safe-routing'

const reply = { text: 'Please contact reception.', inputTokens: 12, outputTokens: 5 }
function setup() {
  vi.stubEnv('HYBRID_AI_ENABLED', 'true')
  vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic')
  return { deepseek: vi.fn().mockResolvedValue(reply), openai: vi.fn().mockResolvedValue(reply), allowFallback: true }
}
afterEach(() => { vi.unstubAllEnvs() })
describe('public provider fallback', () => {
  it('uses only the approved prompt and skips fallback on success', async () => {
    const d = setup()
    expect(await completePublicWithFallback('general_services', d)).toEqual({ provider: 'deepseek', reply, fallback: false })
    expect(d.deepseek).toHaveBeenCalledWith('What general dental services does Code Clinic offer?')
    expect(d.openai).not.toHaveBeenCalled()
  })
  it.each(['reception_welcome', 'visit_preparation'] as const)(
    'uses DeepSeek first for the fixed %s public task',
    async task => {
      const d = setup()
      expect((await completePublicWithFallback(task, d)).provider).toBe('deepseek')
      expect(d.deepseek).toHaveBeenCalledTimes(1)
      expect(d.deepseek.mock.calls[0][0]).toMatch(/^Draft a /)
      expect(d.openai).not.toHaveBeenCalled()
    },
  )
  it('attempts each provider once on failure', async () => {
    const d = setup()
    d.deepseek.mockRejectedValue(new PublicProviderUnavailable('outage'))
    expect(await completePublicWithFallback('clinic_hours', d)).toEqual({ provider: 'openai', reply, fallback: true })
    expect(d.deepseek).toHaveBeenCalledTimes(1)
    expect(d.openai).toHaveBeenCalledTimes(1)
    expect(d.openai).toHaveBeenCalledWith('What are Code Clinic opening hours?')
  })
  it('does not fall back without permission', async () => {
    const d = setup()
    d.deepseek.mockRejectedValue(new PublicProviderUnavailable('outage'))
    await expect(completePublicWithFallback('clinic_hours', { ...d, allowFallback: false })).rejects.toThrow()
    expect(d.openai).not.toHaveBeenCalled()
  })
  it('rejects unknown prompts and disabled routing before provider calls', async () => {
    const d = setup()
    await expect(completePublicWithFallback('private text' as PublicRoutineFaq, d)).rejects.toThrow()
    vi.stubEnv('HYBRID_AI_ENABLED', 'false')
    await expect(completePublicWithFallback('clinic_hours', d)).rejects.toThrow()
    expect(d.deepseek).not.toHaveBeenCalled()
    expect(d.openai).not.toHaveBeenCalled()
  })
  it('rejects invalid usage without fallback', async () => {
    const d = setup()
    d.deepseek.mockResolvedValue({ ...reply, inputTokens: 0 })
    await expect(completePublicWithFallback('clinic_hours', d)).rejects.toThrow()
    expect(d.deepseek).toHaveBeenCalledTimes(1)
    expect(d.openai).not.toHaveBeenCalled()
  })
  it('does not fall back on budget or accounting errors', async () => {
    const d = setup()
    d.deepseek.mockRejectedValue(new Error('budget rejected'))
    await expect(completePublicWithFallback('clinic_hours', d)).rejects.toThrow('budget rejected')
    expect(d.openai).not.toHaveBeenCalled()
  })
})
