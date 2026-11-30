import { createHash } from 'node:crypto'
import { prisma } from '../../lib/prisma'
import { normalizePhone } from '../../utils/phone'

export class DuplicateWhatsAppSendError extends Error {
  constructor() {
    super('An identical WhatsApp send was already attempted recently.')
  }
}

/** Reserve before contacting Meta. Retain ambiguous attempts to avoid resending. */
export async function claimWhatsAppSend(sender: string, recipient: string, kind: string, payload: unknown, retentionMs = 10 * 60 * 1000): Promise<void> {
  const digest = createHash('sha256').update(JSON.stringify([sender, normalizePhone(recipient), kind, payload])).digest('hex')
  const wamid = 'outbound:' + digest
  const now = new Date()
  const inserted = await prisma.processedWamid.createMany({ data: [{ wamid, processedAt: now }], skipDuplicates: true })
  if (inserted.count) return

  const renewed = await prisma.processedWamid.updateMany({
    where: { wamid, processedAt: { lte: new Date(now.getTime() - retentionMs) } },
    data: { processedAt: now },
  })
  if (!renewed.count) throw new DuplicateWhatsAppSendError()
}
