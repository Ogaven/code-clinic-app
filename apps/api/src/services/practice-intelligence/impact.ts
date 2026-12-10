import { isAttended, isCancelled, isNoShow, isRescheduled } from './lifecycle'
import { median } from './analytics'

/**
 * Intelligence Impact: outcomes linked to approved Practice Intelligence
 * recommendations.
 *
 * Attribution rules (deliberately conservative):
 *  - Only APPROVED recommendations count, and only outcomes recorded after
 *    the approval and within ATTRIBUTION_WINDOW_DAYS of it.
 *  - Each outcome record (appointment, production entry, payment) is credited
 *    to at most one recommendation: the earliest approval that links to it.
 *  - Treatment value is counted only when production has been delivered and
 *    approved. Potential value of open recommendations is reported separately
 *    and is never presented as earned.
 *  - Clinic-wide trends are shown as context and labelled as not attributed.
 */
export const ATTRIBUTION_WINDOW_DAYS = 60
const DAY = 86_400_000

export type ImpactTask = {
  id: string
  entityId: string
  title: string
  status: string
  approvalStatus: string | null
  createdAt: Date
  reviewedAt: Date | null
  completedAt: Date | null
  assignedToId: string | null
  outcome: string | null
}

export type ImpactAppointment = {
  id: string
  patientId: string
  doctorId: string
  treatmentPlanId: string | null
  status: string
  startAt: Date
  endAt: Date
  createdAt: Date
  arrivedAt: Date | null
  staffConfirmedAt: Date | null
}

export type ImpactProduction = { id: string; amountUGX: number; deliveredAt: Date; appointmentId: string | null; treatmentPlanId: string | null }
export type ImpactPayment = { id: string; amountUGX: number; paidAt: Date; appointmentId: string | null }

export type AttributedOutcome = {
  taskId: string
  type: 'TREATMENT_BOOKED' | 'SLOT_FILLED' | 'PATIENT_REACTIVATED' | 'APPOINTMENT_RECOVERED' | 'REMINDED_ATTENDED' | 'TREATMENT_DELIVERED' | 'COLLECTED'
  recordId: string
  at: string
  minutes?: number
  valueUGX?: number
}

const live = (s: string) => !isCancelled(s) && !isRescheduled(s) && !isNoShow(s) && s !== 'IMPORTED'

function parseKey(key: string): { kind: string; parts: string[] } {
  const [kind, ...parts] = key.split(':')
  return { kind, parts }
}

export function attributeOutcomes(input: {
  tasks: ImpactTask[]
  appointments: ImpactAppointment[]
  production: ImpactProduction[]
  payments: ImpactPayment[]
  now: Date
}): AttributedOutcome[] {
  const claimedAppointments = new Set<string>()
  const claimedProduction = new Set<string>()
  const claimedPayments = new Set<string>()
  const outcomes: AttributedOutcome[] = []
  const approved = input.tasks
    .filter(t => t.approvalStatus === 'APPROVED' && t.reviewedAt)
    .sort((a, b) => a.reviewedAt!.getTime() - b.reviewedAt!.getTime())
  const inWindow = (at: Date, from: Date) => at.getTime() >= from.getTime() && at.getTime() <= from.getTime() + ATTRIBUTION_WINDOW_DAYS * DAY && at.getTime() <= input.now.getTime()

  const claimAppointment = (task: ImpactTask, a: ImpactAppointment, type: AttributedOutcome['type']) => {
    if (claimedAppointments.has(a.id)) return false
    claimedAppointments.add(a.id)
    outcomes.push({ taskId: task.id, type, recordId: a.id, at: a.createdAt.toISOString(), minutes: Math.round((a.endAt.getTime() - a.startAt.getTime()) / 60_000) })
    return true
  }
  // Delivered value counts only for production on visits booked after the approval;
  // visits that were already booked are not credited to the recommendation.
  const claimDownstream = (task: ImpactTask, apptIds: Set<string>) => {
    for (const p of input.production) {
      if (claimedProduction.has(p.id) || !inWindow(p.deliveredAt, task.reviewedAt!)) continue
      if (p.appointmentId && apptIds.has(p.appointmentId)) {
        claimedProduction.add(p.id)
        outcomes.push({ taskId: task.id, type: 'TREATMENT_DELIVERED', recordId: p.id, at: p.deliveredAt.toISOString(), valueUGX: p.amountUGX })
      }
    }
    for (const pay of input.payments) {
      if (claimedPayments.has(pay.id) || !pay.appointmentId || !apptIds.has(pay.appointmentId) || !inWindow(pay.paidAt, task.reviewedAt!)) continue
      claimedPayments.add(pay.id)
      outcomes.push({ taskId: task.id, type: 'COLLECTED', recordId: pay.id, at: pay.paidAt.toISOString(), valueUGX: pay.amountUGX })
    }
  }

  for (const task of approved) {
    const from = task.reviewedAt!
    const { kind, parts } = parseKey(task.entityId)
    const booked: ImpactAppointment[] = []
    if (kind === 'treatment') {
      const planId = parts.join(':')
      const match = input.appointments
        .filter(a => a.treatmentPlanId === planId && live(a.status) && inWindow(a.createdAt, from))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]
      if (match && claimAppointment(task, match, 'TREATMENT_BOOKED')) booked.push(match)
      // Later visits for the same plan, booked after approval, feed delivered value but are not counted as new bookings.
      const planAppts = input.appointments.filter(a => a.treatmentPlanId === planId && inWindow(a.createdAt, from) && !claimedAppointments.has(a.id))
      planAppts.forEach(a => claimedAppointments.add(a.id))
      claimDownstream(task, new Set([...booked, ...planAppts].map(a => a.id)))
      continue
    }
    if (kind === 'slot' && parts.length >= 3) {
      const [doctorId, day, hhmm] = parts
      const slotStart = Date.parse(`${day}T${hhmm.slice(0, 2)}:${hhmm.slice(2, 4)}:00+03:00`)
      if (!Number.isFinite(slotStart)) continue
      const match = input.appointments
        .filter(a => a.doctorId === doctorId && live(a.status) && inWindow(a.createdAt, from) &&
          a.startAt.getTime() <= slotStart + 30 * 60_000 && a.endAt.getTime() > slotStart && a.createdAt.getTime() <= a.startAt.getTime())
        .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())[0]
      if (match && claimAppointment(task, match, 'SLOT_FILLED')) booked.push(match)
    } else if (kind === 'recall' || kind === 'rebook') {
      const patientId = parts.join(':')
      const match = input.appointments
        .filter(a => a.patientId === patientId && live(a.status) && inWindow(a.createdAt, from))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0]
      if (match && claimAppointment(task, match, kind === 'recall' ? 'PATIENT_REACTIVATED' : 'APPOINTMENT_RECOVERED')) booked.push(match)
    } else if (kind === 'reminder' || kind === 'reschedule') {
      const id = parts.join(':')
      const a = input.appointments.find(x => x.id === id)
      // Counted only once the patient actually attended.
      if (a && isAttended(a.status, a.arrivedAt) && a.startAt.getTime() >= from.getTime() && !claimedAppointments.has(a.id)) {
        claimedAppointments.add(a.id)
        outcomes.push({ taskId: task.id, type: kind === 'reminder' ? 'REMINDED_ATTENDED' : 'APPOINTMENT_RECOVERED', recordId: a.id, at: (a.arrivedAt ?? a.startAt).toISOString() })
        booked.push(a)
      }
    }
    if (booked.length) claimDownstream(task, new Set(booked.map(b => b.id)))
  }
  return outcomes
}

export function summariseImpact(input: {
  tasks: ImpactTask[]
  outcomes: AttributedOutcome[]
  appointments: ImpactAppointment[]
  monthStart: Date
  monthEnd: Date
  potentialOpenUGX: number
  collectionsRecorded: boolean
  clinicProduction: { thisMonthUGX: number; lastMonthUGX: number }
}) {
  const inMonth = (iso: string) => { const t = Date.parse(iso); return t >= input.monthStart.getTime() && t < input.monthEnd.getTime() }
  const o = input.outcomes.filter(x => inMonth(x.at))
  const count = (type: AttributedOutcome['type']) => o.filter(x => x.type === type).length
  const appointmentsById = new Map(input.appointments.map(a => [a.id, a]))
  const filledMinutes = o.filter(x => x.type === 'SLOT_FILLED').reduce((s, x) => s + (x.minutes ?? 0), 0)
  const tasksInMonth = input.tasks.filter(t => t.createdAt >= input.monthStart && t.createdAt < input.monthEnd)
  const decided = input.tasks.filter(t => t.reviewedAt && t.reviewedAt >= input.monthStart && t.reviewedAt < input.monthEnd)
  const completed = input.tasks.filter(t => t.status === 'DONE' && t.completedAt && t.completedAt >= input.monthStart && t.completedAt < input.monthEnd)
  const responseHours = decided.map(t => (t.reviewedAt!.getTime() - t.createdAt.getTime()) / 3_600_000)
  const completionHours = completed.filter(t => t.reviewedAt).map(t => (t.completedAt!.getTime() - t.reviewedAt!.getTime()) / 3_600_000)
  const round1 = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10)
  const attendedOf = (type: AttributedOutcome['type']) => o.filter(x => x.type === type && (() => {
    const a = appointmentsById.get(x.recordId); return a ? isAttended(a.status, a.arrivedAt) : false
  })()).length
  return {
    attribution: {
      appointmentsRecovered: count('APPOINTMENT_RECOVERED'),
      recoveredAttended: attendedOf('APPOINTMENT_RECOVERED'),
      reactivatedAttended: attendedOf('PATIENT_REACTIVATED'),
      bookedTreatmentAttended: attendedOf('TREATMENT_BOOKED'),
      remindedAttended: count('REMINDED_ATTENDED'),
      slotsFilled: count('SLOT_FILLED'),
      hoursFilled: Math.round((filledMinutes / 60) * 10) / 10,
      treatmentsBooked: count('TREATMENT_BOOKED'),
      patientsReactivated: count('PATIENT_REACTIVATED'),
      deliveredValueUGX: o.filter(x => x.type === 'TREATMENT_DELIVERED').reduce((s, x) => s + (x.valueUGX ?? 0), 0),
      deliveredEntries: count('TREATMENT_DELIVERED'),
      collectedUGX: input.collectionsRecorded ? o.filter(x => x.type === 'COLLECTED').reduce((s, x) => s + (x.valueUGX ?? 0), 0) : null,
    },
    activity: {
      recommendationsCreated: tasksInMonth.length,
      approved: decided.filter(t => t.approvalStatus === 'APPROVED').length,
      rejected: decided.filter(t => t.approvalStatus === 'REJECTED').length,
      completed: completed.length,
      medianHoursToDecision: round1(median(responseHours)),
      medianHoursToComplete: round1(median(completionHours)),
      openApproved: input.tasks.filter(t => t.approvalStatus === 'APPROVED' && t.status === 'OPEN').length,
      awaitingApproval: input.tasks.filter(t => t.approvalStatus === 'PENDING_REVIEW').length,
    },
    potential: {
      openRecommendationValueUGX: input.potentialOpenUGX,
      note: 'Value of treatment in open recommendations. This is potential, not earned revenue.',
    },
    context: {
      clinicProductionThisMonthUGX: input.clinicProduction.thisMonthUGX,
      clinicProductionLastMonthUGX: input.clinicProduction.lastMonthUGX,
      note: 'Clinic-wide Completed Treatment Value for comparison. This general trend is not attributed to Practice Intelligence.',
    },
    collectionsRecorded: input.collectionsRecorded,
    outcomes: o,
  }
}
