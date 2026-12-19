import { afterEach, describe, expect, it, vi } from 'vitest'
import { authorizeVoiceCallMetadata, verifyVoiceCallMetadata } from './voice-identity-token'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

describe('voice identity proof', () => {
  it('binds caller, call, direction and queue item to a trusted clinic session', () => {
    vi.stubEnv('JWT_SECRET', 'fixture-secret-used-only-in-automated-tests')
    const meta = { caller_phone: '+256700009999', call_id: 'fixture-call', agent_mode: 'REMINDER', queue_item_id: 'fixture-queue' }
    const signed = authorizeVoiceCallMetadata(meta)
    expect(verifyVoiceCallMetadata(signed)).toBe(true)
    expect(verifyVoiceCallMetadata(meta)).toBe(false)
    for (const key of Object.keys(meta)) {
      expect(verifyVoiceCallMetadata({ ...signed, [key]: 'different' })).toBe(false)
    }
  })

  it('rejects proofs after the call window expires', () => {
    vi.stubEnv('JWT_SECRET', 'fixture-secret-used-only-in-automated-tests')
    vi.useFakeTimers()
    const signed = authorizeVoiceCallMetadata({ caller_phone: '+256700009999', call_id: 'fixture-call' })
    vi.advanceTimersByTime(45 * 60_000)
    expect(verifyVoiceCallMetadata(signed)).toBe(false)
  })
})
