import { randomUUID } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma'
import { linkedTreatmentDeliveries, isAutomaticTreatmentDelivery, isWithdrawnDelivery } from './treatment-delivery-history'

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
    const history = await linkedTreatmentDeliveries(tx, existing.id)
    const current = await tx.treatmentPlan.findUnique({ where: { id: existing.id } })
    if (current?.status === 'Completed') return current
    if (!current || current.doctorId !== doctorId || current.patientId !== existing.patientId) return null
    if (current.status === 'Cancelled' && history.some(entry => !isWithdrawnDelivery(entry, existing))) return null
    const conflicting = history.find(entry => entry.approvalStatus !== 'REJECTED' && !isWithdrawnDelivery(entry, existing))
    // A linked historical record is already the financial record for this
    // procedure. Preserve its value and approval state; clinical completion
    // must still be possible.
    if (conflicting) {
      // Completion is idempotent. A retry can arrive after the first request
      // committed (double-click, slow network or client retry). The automatic
      // ledger row and plan update are written in the same transaction, so
      // return the completed plan instead of telling the dentist to record it
      // again or surfacing a misleading conflict.
      if (isAutomaticTreatmentDelivery(conflicting.sourceKey, existing.id) || conflicting.patientId !== existing.patientId) return null
      const updated = await tx.treatmentPlan.update(update)
      await tx.auditLog.create({ data: {
        userId, action: 'UPDATE', resource: 'CLINICAL_PRODUCTION', resourceId: conflicting.id,
        entityType: 'CLINICAL_PRODUCTION', entityId: conflicting.id, actionType: 'UPDATE', severity: 'INFO',
        metadata: JSON.stringify({ treatmentPlanId: updated.id, doctorId, amountUGX: value,
          source: 'TREATMENT_COMPLETION_EXISTING_RECORD_REVIEW' }),
      } })
      return updated
    }
    // Older entries are irrelevant unless explicitly linked above. A same-day
    // unidentified entry could belong to this procedure, so record a pending
    // candidate while allowing the clinical completion to proceed.
    const ambiguous = await tx.clinicalProductionEntry.findFirst({
      where: {
        patientId: existing.patientId, kind: 'DELIVERY', approvalStatus: { in: ['APPROVED', 'PENDING'] },
        treatmentPlanId: null, OR: [{ appointmentId: null }, { appointment: { treatmentPlanId: null } }],
        deliveredAt: { gte: dayStart, lt: dayEnd },
      },
      select: { id: true },
    })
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
      sourceKey: history.length ? `treatment-completed:${updated.id}:${randomUUID()}` : `treatment-completed:${updated.id}`,
      note: ambiguous
        ? 'Completed treatment requires reconciliation with a same-day unidentified manual record.'
        : 'Automatically recorded from completed treatment by authorized clinician or administrator.',
      recordedById: userId, approvalStatus: ambiguous ? 'PENDING' : 'APPROVED',
      approvedById: ambiguous ? null : userId, approvedAt: ambiguous ? null : deliveredAt,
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
