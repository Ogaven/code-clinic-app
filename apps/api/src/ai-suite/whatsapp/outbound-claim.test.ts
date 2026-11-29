import { beforeEach, describe, expect, it, vi } from 'vitest'
import { claimWhatsAppSend, DuplicateWhatsAppSendError } from './outbound-claim'

const { createMany, updateMany } = vi.hoisted(() => ({ createMany: vi.fn(), updateMany: vi.fn() }))
vi.mock('../../lib/prisma', () => ({ prisma: { processedWamid: { createMany, updateMany } } }))

beforeEach(() => {
  createMany.mockReset()
  updateMany.mockReset().mockResolvedValue({ count: 0 })
})

describe('outbound WhatsApp claim', () => {
  it('suppresses simultaneous identical attempts across historical phone formats', async () => {
    createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
    const results = await Promise.allSettled([
      claimWhatsAppSend('sender', '0758000000', 'text', 'Synthetic hello'),
      claimWhatsAppSend('sender', '+256758000000', 'text', 'Synthetic hello'),
    ])
    expect(results[0].status).toBe('fulfilled')
    expect(results[1]).toMatchObject({ status: 'rejected', reason: expect.any(DuplicateWhatsAppSendError) })
    const [first, second] = createMany.mock.calls.map(([arg]) => arg.data[0].wamid)
    expect(first).toBe(second)
    expect(first).toMatch(/^outbound:[a-f0-9]{64}$/)
  })

  it('allows an attempt when the database atomically renews an expired claim', async () => {
    createMany.mockResolvedValue({ count: 0 })
    updateMany.mockResolvedValue({ count: 1 })
    await expect(claimWhatsAppSend('sender', '+256758000000', 'template', ['synthetic', []])).resolves.toBeUndefined()
    expect(updateMany).toHaveBeenCalledOnce()
  })
})
