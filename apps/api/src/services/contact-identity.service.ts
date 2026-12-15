import { prisma } from '../lib/prisma'
import { notifyStaffInApp } from './agent/guards/escalation'
import { normalizePhone, phoneVariants } from '../utils/phone'
import { patientPhoneCandidates } from '../utils/patient-integrity'

export async function resolveContactIdentity(rawPhone: string) {
  const phone = normalizePhone(rawPhone)
  const candidates = await patientPhoneCandidates(prisma, phone)
  const patient = candidates.length === 1 && candidates[0].isActive ? candidates[0] : null
  return { phone, candidates, patient, requiresReview: candidates.length > 0 && !patient }
}

export async function contactConversation(identity: Awaited<ReturnType<typeof resolveContactIdentity>>, channel: 'SMS' | 'VOICE') {
  const { phone, patient, requiresReview } = identity
  const existing = await prisma.aiConversation.findFirst({
    where: {
      phoneNumber: { in: phoneVariants(phone) },
      channel,
      patientId: patient?.id ?? null,
      archivedAt: null,
      status: requiresReview ? 'HUMAN_TAKEOVER' : { in: ['ACTIVE', 'HUMAN_TAKEOVER'] },
      ...(requiresReview ? { agentEnabled: false } : {}),
    },
    orderBy: { createdAt: 'desc' },
  })
  if (existing) return existing
  return prisma.aiConversation.create({
    data: {
      phoneNumber: phone, channel, patientId: patient?.id ?? null,
      status: requiresReview ? 'HUMAN_TAKEOVER' : 'ACTIVE', agentEnabled: !requiresReview,
    },
  })
}

export async function notifyContactIdentityReview(conversationId?: string) {
  await notifyStaffInApp({
    title: 'Patient identity review required',
    body: 'An incoming contact requires staff to verify the patient identity.',
    pushBody: 'Patient identity review required.',
    href: role => `${role === 'RECEPTIONIST' ? '/receptionist' : ''}/ai-suite/inbox${conversationId ? '?conv=' + encodeURIComponent(conversationId) : ''}`,
  })
}
