import type { Prisma } from '@prisma/client'

export function isAutomaticTreatmentDelivery(sourceKey: string | null, planId: string) {
  const prefix = `treatment-completed:${planId}`
  return sourceKey === prefix || !!sourceKey?.startsWith(prefix + ':')
}

export function linkedTreatmentDeliveries(tx: Prisma.TransactionClient, planId: string) {
  return tx.clinicalProductionEntry.findMany({
    where: { kind: 'DELIVERY', OR: [{ treatmentPlanId: planId }, { appointment: { treatmentPlanId: planId } }] },
    include: { corrections: true, appointment: { select: { patientId: true, treatmentPlanId: true } } },
  })
}

type Delivery = Awaited<ReturnType<typeof linkedTreatmentDeliveries>>[number]

export function isExactAutomaticDelivery(entry: Delivery, plan: { id: string; patientId: string }) {
  return entry.patientId === plan.patientId && entry.treatmentPlanId === plan.id &&
    isAutomaticTreatmentDelivery(entry.sourceKey, plan.id) &&
    (!entry.appointment || (entry.appointment.patientId === plan.patientId &&
      (entry.appointment.treatmentPlanId === null || entry.appointment.treatmentPlanId === plan.id)))
}

export function deliveryNet(entry: Delivery) {
  return entry.amountUGX + entry.corrections.filter(c => c.approvalStatus === 'APPROVED')
    .reduce((sum, c) => sum + c.amountUGX, 0)
}

// A withdrawn automatic entry is historical, not a new completion. Never
// treat an ambiguous/manual delivery or an unresolved correction as withdrawn.
export function isWithdrawnDelivery(entry: Delivery, plan: { id: string; patientId: string }) {
  return isExactAutomaticDelivery(entry, plan) &&
    !entry.corrections.some(c => c.approvalStatus === 'PENDING') &&
    ((entry.approvalStatus === 'REJECTED' && entry.corrections.length === 0) ||
      (entry.approvalStatus === 'APPROVED' && deliveryNet(entry) === 0 &&
        entry.corrections.some(c => c.kind === 'REVERSAL' && c.approvalStatus === 'APPROVED')))
}
