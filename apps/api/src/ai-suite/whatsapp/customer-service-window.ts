import { prisma } from '../../lib/prisma'
import { phoneVariants } from '../../utils/phone'

export class WhatsAppWindowClosedError extends Error {
  constructor() {
    super('The WhatsApp customer service window is closed. An approved template or a new patient reply is required.')
  }
}

export async function hasOpenWhatsAppWindow(phone: string): Promise<boolean> {
  const now = new Date()
  const lastInbound = await prisma.aiMessage.findFirst({
    where: {
      role: 'USER',
      wamid: { startsWith: 'wamid.' },
      conversation: { channel: 'WHATSAPP', phoneNumber: { in: phoneVariants(phone) } },
      createdAt: { gt: new Date(now.getTime() - 24 * 60 * 60 * 1000), lte: now },
    },
    select: { createdAt: true },
  })
  return !!lastInbound && lastInbound.createdAt <= now && now.getTime() - lastInbound.createdAt.getTime() < 24 * 60 * 60 * 1000
}
