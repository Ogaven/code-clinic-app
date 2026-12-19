// Read-only historical reconciliation. Output is de-identified: no patient IDs,
// names, contact details, notes or clinical free text are printed in CI.
'use strict'
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')

const startOf = day => new Date(`${day}T00:00:00+03:00`)
const endOf = day => new Date(startOf(day).getTime() + 86_400_000)
const ref = (kind, id) => `${kind}-${createHash('sha256').update(`code-clinic-reconciliation:${id}`).digest('hex').slice(0, 10)}`
const valueOf = p => p ? p.quantity * p.costPerUnit - p.discount : null
const finished = status => ['COMPLETED', 'DEPARTED', 'SESSION_COMPLETE', 'READY_CHECKOUT'].includes(status)

async function main() {
  const root = '/var/www/codeclinic'
  const load = createRequire(root + '/apps/api/package.json')
  const env = load('dotenv').parse(readFileSync(root + '/.env'))
  const { PrismaClient } = load('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL })
  try {
    const result = await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const dec9Start = startOf('2026-12-09'), dec9End = endOf('2026-12-09')
      const dec10Start = startOf('2026-12-10'), dec10End = endOf('2026-12-10')
      const pending = await tx.clinicalProductionEntry.findMany({
        where: { deliveredAt: { gte: dec9Start, lt: dec9End }, approvalStatus: 'PENDING', kind: 'DELIVERY' },
        select: {
          id: true, patientId: true, amountUGX: true, deliveredAt: true, createdAt: true,
          treatmentPlan: { select: { id: true, status: true, quantity: true, costPerUnit: true, discount: true, updatedAt: true, serviceId: true,
            doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
            appointments: { select: { id: true, status: true, startAt: true, doctorId: true }, orderBy: { startAt: 'asc' } } } },
          appointment: { select: { id: true, status: true, startAt: true, treatmentPlanId: true,
            service: { select: { name: true } }, doctor: { select: { user: { select: { firstName: true, lastName: true } } } } } },
        }, orderBy: { amountUGX: 'asc' },
      })
      const serviceIds = [...new Set(pending.map(entry => entry.treatmentPlan?.serviceId).filter(Boolean))]
      const services = serviceIds.length ? await tx.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, name: true } }) : []
      const updatedPlans = await tx.treatmentPlan.findMany({
        where: { status: 'Completed', updatedAt: { gte: dec9Start, lt: dec9End } },
        select: { id: true, status: true, quantity: true, costPerUnit: true, discount: true, updatedAt: true,
          appointments: { select: { id: true, status: true, startAt: true } },
          clinicalProductionEntries: { where: { kind: 'DELIVERY', approvalStatus: { not: 'REJECTED' } }, select: { id: true, approvalStatus: true, amountUGX: true } } },
      })
      const missingVisits = async (start, end) => tx.appointment.findMany({
        where: { startAt: { gte: start, lt: end }, status: { in: ['COMPLETED', 'DEPARTED', 'SESSION_COMPLETE', 'READY_CHECKOUT'] },
          clinicalProductionEntries: { none: { kind: 'DELIVERY', approvalStatus: { not: 'REJECTED' } } } },
        select: { id: true, patientId: true, status: true, startAt: true, treatmentPlanId: true,
          service: { select: { name: true, priceUGX: true } },
          doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
          treatmentPlan: { select: { id: true, status: true, quantity: true, costPerUnit: true, discount: true,
            clinicalProductionEntries: { where: { kind: 'DELIVERY', approvalStatus: { not: 'REJECTED' } }, select: { id: true } },
            appointments: { select: { id: true, status: true, startAt: true } } } },
        }, orderBy: { startAt: 'asc' },
      })
      const [missingDec9, missingDec10, historicalPlans] = await Promise.all([
        missingVisits(dec9Start, dec9End), missingVisits(dec10Start, dec10End),
        tx.treatmentPlan.findMany({
          where: { status: 'Completed', clinicalProductionEntries: { none: { kind: 'DELIVERY', approvalStatus: { not: 'REJECTED' } } } },
          select: { id: true, quantity: true, costPerUnit: true, discount: true,
            appointments: { select: { id: true, status: true, startAt: true } } },
        }),
      ])
      return { pending, services, updatedPlans, missingDec9, missingDec10, historicalPlans }
    })
    const serviceNames = new Map(result.services.map(service => [service.id, service.name]))
    const evidenceRows = result.pending.map((entry, index) => {
      const plan = entry.treatmentPlan
      const planValue = valueOf(plan)
      const completedAppointments = plan?.appointments.filter(a => finished(a.status)) ?? []
      const sameDayCompleted = completedAppointments.filter(a => a.startAt >= startOf('2026-12-09') && a.startAt < endOf('2026-12-09'))
      const linkedAppointmentCompleted = !!entry.appointment && finished(entry.appointment.status)
      const amountMatchesPlan = planValue !== null && entry.amountUGX === planValue
      const strongEvidence = plan?.status === 'Completed' && amountMatchesPlan && (linkedAppointmentCompleted || sameDayCompleted.length === 1)
      return {
        record: `December-9-${String(index + 1).padStart(2, '0')}`,
        reference: ref('entry', entry.id),
        procedure: (plan?.serviceId ? serviceNames.get(plan.serviceId) : null) ?? entry.appointment?.service?.name ?? 'Procedure not linked',
        existingValueUGX: entry.amountUGX,
        verifiedPlanValueUGX: planValue,
        discrepancyUGX: planValue === null ? null : entry.amountUGX - planValue,
        planStatus: plan?.status ?? null,
        linkedAppointmentStatus: entry.appointment?.status ?? null,
        completedAppointmentsForPlan: completedAppointments.length,
        completedAppointmentsOnDecember9: sameDayCompleted.length,
        dentist: plan?.doctor?.user ? `Dr ${plan.doctor.user.firstName} ${plan.doctor.user.lastName}` : entry.appointment?.doctor?.user ? `Dr ${entry.appointment.doctor.user.firstName} ${entry.appointment.doctor.user.lastName}` : 'Not recorded',
        evidenceAssessment: strongEvidence ? 'RELIABLE_COMPLETION_EVIDENCE' : amountMatchesPlan ? 'DOCTOR_CONFIRMATION_REQUIRED' : 'VALUE_DISCREPANCY_REQUIRES_REVIEW',
        proposedAction: strongEvidence ? 'Approve only after the dentist confirms the performed procedure and date' : 'Do not approve or change automatically; obtain dentist confirmation',
      }
    })
    const classifyVisit = a => {
      const plan = a.treatmentPlan
      const value = valueOf(plan)
      if (!plan) return 'COMPLETED_APPOINTMENT_WITHOUT_PERFORMED_TREATMENT_RECORD'
      if (plan.clinicalProductionEntries.length) return 'PLAN_VALUE_RECORDED_ELSEWHERE_REVIEW_LINKAGE'
      if (!value || value <= 0) return 'COMPLETED_TREATMENT_WITHOUT_RELIABLE_PRICE'
      if (plan.status !== 'Completed') return 'PARTIALLY_COMPLETED_OR_OPEN_TREATMENT_PLAN'
      return plan.appointments.filter(x => finished(x.status)).length > 1
        ? 'MULTIPLE_VISIT_TREATMENT_REQUIRES_DENTIST_CONFIRMATION'
        : 'COMPLETED_PLAN_WITH_RELIABLE_PRICE_REQUIRES_LINK_CONFIRMATION'
    }
    const visitSummary = visits => Object.entries(visits.reduce((acc, visit) => {
      const key = classifyVisit(visit); acc[key] = (acc[key] || 0) + 1; return acc
    }, {})).map(([category, count]) => ({ category, count }))
    const historicalSummary = Object.entries(result.historicalPlans.reduce((acc, plan) => {
      const value = valueOf(plan)
      const completedVisits = plan.appointments.filter(a => finished(a.status)).length
      const key = !value || value <= 0 ? 'NO_RELIABLE_PRICE' : completedVisits === 0 ? 'NO_COMPLETED_VISIT_EVIDENCE' : completedVisits > 1 ? 'MULTIPLE_VISITS' : 'ONE_COMPLETED_VISIT'
      acc[key] = (acc[key] || 0) + 1; return acc
    }, {})).map(([category, count]) => ({ category, count }))
    const updatedPlanEvidence = result.updatedPlans.reduce((acc, plan) => {
      const linked = plan.clinicalProductionEntries.length > 0
      const completedVisit = plan.appointments.some(a => finished(a.status))
      const value = valueOf(plan)
      const key = linked ? 'HAS_TREATMENT_RECORD' : !value || value <= 0 ? 'NO_RELIABLE_PRICE' : completedVisit ? 'COMPLETED_VISIT_BUT_NO_TREATMENT_RECORD' : 'UPDATE_TIMESTAMP_ONLY_NO_COMPLETION_EVIDENCE'
      acc[key] = (acc[key] || 0) + 1; return acc
    }, {})
    console.log('PRACTICE_RECONCILIATION_2026_12_09='+JSON.stringify({
      safety: 'READ_ONLY_DEIDENTIFIED',
      pendingTotalUGX: result.pending.reduce((sum, e) => sum + e.amountUGX, 0),
      pendingRecords: evidenceRows,
      completedPlansUpdatedDecember9: { total: result.updatedPlans.length, categories: updatedPlanEvidence },
      missingCompletedVisitsDecember9: { total: result.missingDec9.length, categories: visitSummary(result.missingDec9) },
      missingCompletedVisitsDecember10: { total: result.missingDec10.length, categories: visitSummary(result.missingDec10) },
      historicalCompletedPlansWithoutTreatmentRecord: { total: result.historicalPlans.length, categories: historicalSummary },
      warning: 'Update timestamps, appointment completion and list prices are not by themselves proof that a procedure was performed. Historical changes require dentist confirmation.',
    }))
  } finally { await db.$disconnect() }
}
main().catch(error => {
  // Schema/client diagnostics only: remove connection strings and control
  // characters before the message reaches CI. No record values are included.
  const raw = error instanceof Error ? error.message : String(error)
  const safe = raw
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[database connection redacted]')
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 800)
  console.error(`Historical reconciliation query unavailable: ${safe}`)
  process.exitCode = 1
})
