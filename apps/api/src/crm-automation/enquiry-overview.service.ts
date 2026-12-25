import { prisma } from '../lib/prisma'

export const ENQUIRY_CHANNELS = ['WHATSAPP','FACEBOOK','INSTAGRAM','FACEBOOK_COMMENT','INSTAGRAM_COMMENT','WEBSITE','VOICE','SMS']
export type EnquiryDates = { gte?: Date; lte?: Date }

export function enquiryConversationScope(dates?: EnquiryDates) {
  return {
    channel: { in: ENQUIRY_CHANNELS },
    messages: { some: { role: 'USER', ...(dates ? { createdAt: dates } : {}) } },
  }
}

export function enquiryDateRange(from: unknown, to: unknown): EnquiryDates | undefined {
  if (from === undefined && to === undefined) return undefined
  if ((from !== undefined && typeof from !== 'string') || (to !== undefined && typeof to !== 'string')) throw new Error('Invalid date range')
  const gte = typeof from === 'string' ? new Date(from) : undefined
  const lte = typeof to === 'string' ? new Date(to) : undefined
  if ((gte && !Number.isFinite(gte.getTime())) || (lte && !Number.isFinite(lte.getTime())) || (gte && lte && gte > lte)) throw new Error('Invalid date range')
  return { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) }
}

// Conversations and historical enquiry records may overlap. Never add them together.
export async function enquiryOverview(dates?: EnquiryDates) {
  const [groups, historicalPending] = await Promise.all([
    prisma.aiConversation.groupBy({
      by: ['enquiryCategory'], where: enquiryConversationScope(dates), _count: { _all: true },
    }),
    prisma.lead.count({ where: { OR:[{acquisitionCategory:'PENDING'},{acquisitionCategory:'NEW_PATIENT',acquisitionReviewedAt:null}], ...(dates ? { createdAt: dates } : {}) } }),
  ])
  const count = (category: string) => groups.find(row => row.enquiryCategory === category)?._count._all ?? 0
  const total = groups.reduce((sum, row) => sum + row._count._all, 0)
  const newPatient = count('NEW_PATIENT'), existingPatient = count('EXISTING_PATIENT')
  const service = count('ADMIN_ENQUIRY'), excluded = count('SPAM_JOBS')
  return { total, newPatient, existingPatient, service, excluded, pending: total - newPatient - existingPatient - service - excluded, historicalPending }
}

// Provisional categories from the same local classifier used in staff review.
// Counts are suggestions, not verified acquisitions, and do not change records.
export async function enquirySuggestions(dates?: EnquiryDates) {
  const { suggestEnquiry } = await import('./conversation-classification')
  const counts = { NEW_PATIENT: 0, EXISTING_PATIENT: 0, ADMIN_ENQUIRY: 0, SPAM_JOBS: 0, PENDING: 0 }
  let cursor: string | undefined
  for (;;) {
    const rows = await prisma.aiConversation.findMany({
      where: { ...enquiryConversationScope(dates), enquiryCategory: 'PENDING' },
      orderBy: { id: 'asc' }, take: 100, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, patientId: true, messages: { where: { role: 'USER' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 8, select: { content: true } } },
    })
    for (const row of rows) counts[suggestEnquiry(row.messages.map(m => m.content), !!row.patientId).category]++
    if (rows.length < 100) break
    cursor = rows[rows.length - 1].id
  }
  return counts
}
