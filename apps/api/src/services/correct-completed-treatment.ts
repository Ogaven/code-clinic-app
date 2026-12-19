import { randomUUID } from 'node:crypto'
import type { Prisma, TreatmentPlan } from '@prisma/client'
import { prisma } from '../lib/prisma'

export class TreatmentCorrectionError extends Error {}

// A treatment plan is the clinical source; approved financial history is
// append-only. Correct both together under the same lock as manual recording
// and automatic completion. Never change invoices or payments here.
export async function correctCompletedTreatment(
  existing: TreatmentPlan,
  update: Prisma.TreatmentPlanUpdateArgs,
  targetValue: number | null,
  userId: string,
  removing = false,
) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(726198, 42)`
    const current = await tx.treatmentPlan.findUnique({ where: { id: existing.id } })
    if (removing && current?.status === 'Cancelled') return current
    if (!current || current.updatedAt.getTime() !== existing.updatedAt.getTime()) {
      throw new TreatmentCorrectionError('Treatment changed. Reload before saving.')
    }

    if (targetValue !== null) {
      if (!Number.isSafeInteger(targetValue) || targetValue < 0 || targetValue > 2147483647) {
        throw new TreatmentCorrectionError('Enter a valid treatment value and discount.')
      }
      const originals = await tx.clinicalProductionEntry.findMany({
        where: { kind: 'DELIVERY', approvalStatus: { in: ['APPROVED', 'PENDING'] },
          OR: [{ treatmentPlanId: current.id }, { appointment: { treatmentPlanId: current.id } }] },
        include: { corrections: true, appointment: { select: { patientId: true, treatmentPlanId: true } } },
      })
      // Only an exact, automatic, single-procedure record can be recalculated
      // without guessing whether a historical/manual entry covered other work.
      if (originals.length > 0) {
        const original = originals[0]
        if (originals.length !== 1 || original.patientId !== current.patientId ||
            original.treatmentPlanId !== current.id ||
            original.sourceKey !== `treatment-completed:${current.id}` ||
            (original.appointment && (original.appointment.patientId !== current.patientId ||
              (original.appointment.treatmentPlanId !== null && original.appointment.treatmentPlanId !== current.id))) ||
            original.corrections.some(c => c.approvalStatus === 'PENDING')) {
          throw new TreatmentCorrectionError('This treatment has older or conflicting records. Ask an administrator to review them before changing its value or removing it.')
        }
        const previousValue = current.quantity * current.costPerUnit - current.discount
        const net = original.amountUGX + original.corrections
          .filter(c => c.approvalStatus === 'APPROVED').reduce((sum, c) => sum + c.amountUGX, 0)
        if (!Number.isSafeInteger(net) || net !== previousValue || net < 0 ||
            (original.approvalStatus === 'PENDING' && original.corrections.length > 0)) {
          throw new TreatmentCorrectionError('The recorded value differs from this treatment. Ask an administrator to review it before correcting the amount.')
        }
        if (original.approvalStatus === 'PENDING') {
          // A pending candidate is not counted; keep the existing reconciliation
          // requirement, rather than accidentally approving a duplicate.
          await tx.clinicalProductionEntry.update({
            where: { id: original.id },
            data: removing || targetValue === 0
              ? { approvalStatus: 'REJECTED', approvedById: userId, approvedAt: new Date(), approvalNote: 'Withdrawn by treating staff from patient treatment plan.' }
              : { amountUGX: targetValue },
          })
          await tx.auditLog.create({ data: {
            userId, action: 'UPDATE', resource: 'CLINICAL_PRODUCTION', resourceId: original.id,
            entityType: 'CLINICAL_PRODUCTION', entityId: original.id, actionType: 'UPDATE', severity: 'WARNING',
            fieldChanges: JSON.stringify({ before: { amountUGX: original.amountUGX, approvalStatus: original.approvalStatus },
              after: removing || targetValue === 0 ? { amountUGX: original.amountUGX, approvalStatus: 'REJECTED' } : { amountUGX: targetValue, approvalStatus: 'PENDING' } }),
          } })
        } else if (net !== targetValue) {
          // The correction belongs to the original treatment day, not today's
          // reporting period. Use an adjustment for zero-priced edits so a
          // later legitimate price correction can still be recorded.
          const entry = await tx.clinicalProductionEntry.create({ data: {
            patientId: original.patientId, treatmentPlanId: current.id, appointmentId: original.appointmentId,
            originalEntryId: original.id, deliveredAt: original.deliveredAt,
            amountUGX: targetValue - net, kind: removing ? 'REVERSAL' : 'ADJUSTMENT',
            sourceKey: `treatment-correction:${randomUUID()}`, recordedById: userId,
            note: removing ? 'Treatment removed as entered in error from patient chart.' : 'Agreed treatment value corrected in patient chart.',
            approvalStatus: 'APPROVED', approvedById: userId, approvedAt: new Date(),
            approvalNote: 'Direct correction by authorized treating staff.',
          } })
          await tx.auditLog.create({ data: {
            userId, action: 'CREATE', resource: 'CLINICAL_PRODUCTION', resourceId: entry.id,
            entityType: 'CLINICAL_PRODUCTION', entityId: entry.id, actionType: 'CREATE', severity: 'WARNING',
            metadata: JSON.stringify({ treatmentPlanId: current.id, originalEntryId: original.id, previousValue: net, correctedValue: targetValue }),
          } })
        }
      } else if (current.status === 'Completed') {
        // Absence of a link is not proof that historical work had no value.
        throw new TreatmentCorrectionError('This completed treatment has no linked treatment value. Ask an administrator to check its older records before changing the amount or removing it.')
      }
    }

    const updated = await tx.treatmentPlan.update(update)
    const snapshot = (plan: TreatmentPlan) => ({
      status: plan.status, quantity: plan.quantity, costPerUnit: plan.costPerUnit, discount: plan.discount,
      serviceId: plan.serviceId, toothNumber: plan.toothNumber, doctorId: plan.doctorId,
    })
    await tx.auditLog.create({ data: {
      userId, action: 'UPDATE', resource: 'TREATMENT_PLAN', resourceId: current.id,
      entityType: 'TREATMENT_PLAN', entityId: current.id, actionType: removing ? 'STATUS_CHANGE' : 'UPDATE',
      fieldChanges: JSON.stringify({ before: snapshot(current), after: snapshot(updated) }),
      metadata: JSON.stringify({ source: 'PATIENT_TREATMENT_PLAN_CORRECTION', targetValue }),
      severity: 'WARNING', notes: removing ? 'Removed from active treatment plan; history retained.' : 'Corrected directly in patient chart.',
    } })
    return updated
  })
}
