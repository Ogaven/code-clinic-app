import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Request, Response } from 'express'
import { requireLegacyContactWebhook } from './legacy-contact-webhook'

afterEach(() => { vi.unstubAllEnvs() })

describe('legacy contact webhook', () => {
  it('disables unconfigured callbacks and requires the configured bearer credential', () => {
    const next = vi.fn()
    const sendStatus = vi.fn()
    const call = (header?: string) => requireLegacyContactWebhook(
      { get: () => header } as unknown as Request,
      { sendStatus } as unknown as Response, next,
    )
    vi.stubEnv('AT_CONTACT_WEBHOOK_SECRET', '')
    call()
    expect(sendStatus).toHaveBeenLastCalledWith(404)
    const secret = 'synthetic-test-only-legacy-contact-secret'
    vi.stubEnv('AT_CONTACT_WEBHOOK_SECRET', secret)
    call()
    call('Bearer invalid')
    expect(sendStatus).toHaveBeenLastCalledWith(403)
    expect(next).not.toHaveBeenCalled()
    call('Bearer ' + secret)
    expect(next).toHaveBeenCalledTimes(1)
  })
})
