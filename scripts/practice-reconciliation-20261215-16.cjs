// Read-only, de-identified verification of automatic completed-treatment
// recording. No patient names, IDs, contacts, notes or free text are printed.
'use strict'
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')

const root = '/var/www/codeclinic'
const start = new Date('2026-12-15T00:00:00+03:00')
const end = new Date('2026-12-17T00:00:00+03:00')
const finished = new Set(['COMPLETED', 'DEPARTED', 'SESSION_COMPLETE', 'READY_CHECKOUT'])
const day = value => new Date(value.getTime() + 3 * 3600000).toISOString().slice(0, 10)
const ref = (kind, id) => `${kind}-${createHash('sha256').update(`code-clinic-automatic-production:${id}`).digest('hex').slice(0, 10)}`

async function main() {
  const load = createRequire(root + '/apps/api/package.json')
  const env = load('dotenv').parse(readFileSync(root + '/.env'))
  const { PrismaClient } = load('@prisma/client')
  const db = new PrismaClient({ datasourceUrl: env.DATABASE_URL })
  try {
    const evidence = await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`
      const [appointments, entries] = await Promise.all([
        tx.appointment.findMany({
          where: { startAt: { gte: start, lt: end }, status: { in: [...finished] } },
          select: { id: true, patientId: true, treatmentPlanId: true, doctorId: true, status: true,
            startAt: true, departedAt: true,
            treatmentPlan: { select: { id: true, status: true, quantity: true, costPerUnit: true, discount: true, doctorId: true } },
            clinicalProductionEntries: { where: { kind: 'DELIVERY', approvalStatus: { not: 'REJECTED' } }, select: { id: true, treatmentPlanId: true, amountUGX: true, deliveredAt: true, sourceKey: true, approvalStatus: true } },
          }, orderBy: { startAt: 'asc' },
        }),
        tx.clinicalProductionEntry.findMany({
          where: { deliveredAt: { gte: start, lt: end }, kind: 'DELIVERY', approvalStatus: { not: 'REJECTED' } },
          select: { id: true, patientId: true, appointmentId: true, treatmentPlanId: true, amountUGX: true,
            deliveredAt: true, sourceKey: true, approvalStatus: true,
            treatmentPlan: { select: { id: true, status: true, quantity: true, costPerUnit: true, discount: true, doctorId: true,
              appointments: { where: { startAt: { gte: start, lt: end } }, select: { id: true, patientId: true, doctorId: true, startAt: true, departedAt: true, status: true } } } },
          },
        }),
      ])
      return { appointments, entries }
    })

    const automatic = evidence.entries.filter(e => e.treatmentPlanId && e.sourceKey === `treatment-completed:${e.treatmentPlanId}`)
    const rows = evidence.appointments.map(appointment => {
      const direct = appointment.clinicalProductionEntries
      const candidates = appointment.treatmentPlanId ? automatic.filter(entry => {
        if (entry.treatmentPlanId !== appointment.treatmentPlanId || entry.patientId !== appointment.patientId ||
            entry.treatmentPlan?.doctorId !== appointment.doctorId || day(entry.deliveredAt) !== day(appointment.startAt)) return false
        const matchingVisits = entry.treatmentPlan.appointments.filter(visit => finished.has(visit.status) &&
          visit.patientId === entry.patientId && visit.doctorId === entry.treatmentPlan.doctorId && day(visit.startAt) === day(entry.deliveredAt))
        return matchingVisits.length === 1 && matchingVisits[0].id === appointment.id
      }) : []
      const linked = direct.length === 1 ? direct[0] : candidates.length === 1 ? candidates[0] : null
      const agreed = appointment.treatmentPlan
        ? appointment.treatmentPlan.quantity * appointment.treatmentPlan.costPerUnit - appointment.treatmentPlan.discount : null
      return {
        visit: ref('visit', appointment.id), day: day(appointment.startAt), status: appointment.status,
        hasTreatmentPlan: !!appointment.treatmentPlanId,
        treatmentStatus: appointment.treatmentPlan?.status ?? null,
        agreedValueAvailable: Number.isSafeInteger(agreed) && agreed > 0,
        record: linked ? ref('record', linked.id) : null,
        recordStatus: linked?.approvalStatus ?? null,
        recordedValueUGX: linked?.amountUGX ?? null,
        valueMatchesAgreed: linked && agreed !== null ? linked.amountUGX === agreed : null,
        recordingTiming: linked && appointment.departedAt
          ? (linked.deliveredAt <= appointment.departedAt ? 'BEFORE_OR_AT_CHECKOUT' : 'AFTER_CHECKOUT') : linked ? 'CHECKOUT_TIME_NOT_RECORDED' : null,
        classification: linked ? 'RECORDED' : !appointment.treatmentPlanId ? 'VISIT_WITHOUT_LINKED_TREATMENT_PLAN'
          : appointment.treatmentPlan?.status !== 'Completed' ? 'VISIT_WITH_OPEN_OR_PARTIAL_TREATMENT'
          : candidates.length > 1 ? 'AMBIGUOUS_MULTIPLE_RECORDS' : 'COMPLETED_TREATMENT_WITHOUT_MATCHED_RECORD',
      }
    })
    const grouped = rows.reduce((out, row) => { out[row.classification] = (out[row.classification] || 0) + 1; return out }, {})
    const byDay = rows.reduce((out, row) => {
      const item = out[row.day] ||= { completedVisits: 0, recordedVisits: 0, recordedValueUGX: 0, needsReview: 0 }
      item.completedVisits++
      if (row.classification === 'RECORDED') { item.recordedVisits++; item.recordedValueUGX += row.recordedValueUGX || 0 } else item.needsReview++
      return out
    }, {})
    console.log('AUTOMATIC_TREATMENT_RECONCILIATION_2026_12_15_16=' + JSON.stringify({
      safety: 'READ_ONLY_DEIDENTIFIED', byDay, classifications: grouped,
      automaticTreatmentRecords: automatic.length,
      automaticApproved: automatic.filter(entry => entry.approvalStatus === 'APPROVED').length,
      rows,
      warning: 'A completed appointment alone is not evidence that treatment was performed. Unmatched visits remain for clinical review and are not assigned a value.',
    }))
  } finally { await db.$disconnect() }
}

main().catch(error => {
  const safe = (error instanceof Error ? error.message : String(error))
    .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[database connection redacted]').replace(/[\r\n\t]+/g, ' ').slice(0, 800)
  console.error(`Automatic treatment reconciliation unavailable: ${safe}`)
  process.exitCode = 1
})
