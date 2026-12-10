import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma'

// One transaction and shared lock for clinical completion and manual entries.
export async function recordCompletedTreatment(
  existing: { id: string; patientId: string; doctorId: string | null },
  update: Prisma.TreatmentPlanUpdateArgs,
  value: number,
  userId: string,
) {
  if (!existing.doctorId || !Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
    throw new Error('Missing dentist or agreed treatment value')
  }
  const doctorId = existing.doctorId
  const deliveredAt = new Date()
  const day = new Date(deliveredAt.getTime() + 3 * 3600000).toISOString().slice(0, 10)
  const dayStart = new Date(day + 'T00:00:00+03:00')
  const dayEnd = new Date(dayStart.getTime() + 86400000)
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(726198, 42)`
    const conflicting = await tx.clinicalProductionEntry.findFirst({
      where: {
        patientId: existing.patientId, kind: 'DELIVERY', approvalStatus: { in: ['APPROVED', 'PENDING'] },
        OR: [
          { treatmentPlanId: existing.id },
          { appointment: { treatmentPlanId: existing.id } },
          // Only genuinely unidentified records require reconciliation. An appointment
          // linked to a different procedure is not evidence of a duplicate.
          { treatmentPlanId: null, OR: [{ appointmentId: null }, { appointment: { treatmentPlanId: null } }], deliveredAt: { gte: dayStart, lt: dayEnd } },
        ],
      },
      select: { id: true },
    })
    if (conflicting) return null
    const visits = await tx.appointment.findMany({
      where: { treatmentPlanId: existing.id, patientId: existing.patientId, doctorId,
        status: { in: ['COMPLETED', 'DEPARTED', 'SESSION_COMPLETE', 'READY_CHECKOUT'] },
        startAt: { gte: dayStart, lt: dayEnd } },
      select: { id: true }, take: 2,
    })
    const updated = await tx.treatmentPlan.update(update)
    const entry = await tx.clinicalProductionEntry.create({ data: {
      patientId: updated.patientId,
      treatmentPlanId: updated.id,
      appointmentId: visits.length === 1 ? visits[0].id : null,
      deliveredAt, amountUGX: value, kind: 'DELIVERY',
      sourceKey: `treatment-completed:${updated.id}`,
      note: 'Automatically recorded from completed treatment by authorized clinician or administrator.',
      recordedById: userId, approvalStatus: 'APPROVED',
      approvedById: userId, approvedAt: deliveredAt,
    } })
    await tx.auditLog.create({ data: {
      userId, action: 'CREATE', resource: 'CLINICAL_PRODUCTION', resourceId: entry.id,
      entityType: 'CLINICAL_PRODUCTION', entityId: entry.id, actionType: 'CREATE', severity: 'INFO',
      metadata: JSON.stringify({ treatmentPlanId: updated.id, doctorId: updated.doctorId,
        amountUGX: value, source: 'TREATMENT_COMPLETION' }),
    } })
    return updated
  })
}
