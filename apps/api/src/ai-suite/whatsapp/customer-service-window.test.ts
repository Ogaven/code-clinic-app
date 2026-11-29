import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasOpenWhatsAppWindow } from './customer-service-window'

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }))
vi.mock('../../lib/prisma', () => ({ prisma: { aiMessage: { findFirst } } }))

afterEach(() => {
  vi.useRealTimers()
  findFirst.mockReset()
})

describe('WhatsApp customer service window', () => {
  it('checks incoming WhatsApp messages for the actual recipient across stored phone formats', async () => {
    const now = new Date('2026-11-29T06:00:00Z')
    vi.useFakeTimers().setSystemTime(now)
    findFirst.mockResolvedValue({ createdAt: new Date('2026-11-29T05:59:59Z') })
    expect(await hasOpenWhatsAppWindow('0758000000')).toBe(true)
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        role: 'USER',
        wamid: { startsWith: 'wamid.' },
        conversation: { channel: 'WHATSAPP', phoneNumber: { in: ['+256758000000', '256758000000', '0758000000'] } },
        createdAt: { gt: new Date('2026-11-28T06:00:00Z'), lte: now },
      },
      select: { createdAt: true },
    })
  })

  it.each([null, new Date('2026-11-28T06:00:00Z'), new Date('2026-11-29T06:00:01Z')])(
    'does not authorize free-form messaging with inbound date %s',
    async date => {
      vi.useFakeTimers().setSystemTime(new Date('2026-11-29T06:00:00Z'))
      findFirst.mockResolvedValue(date && { createdAt: date })
      expect(await hasOpenWhatsAppWindow('+256758000000')).toBe(false)
    },
  )
})
