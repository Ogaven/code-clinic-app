import { isAutomaticTreatmentDelivery } from '../treatment-delivery-history'
import type { PrismaClient } from '@prisma/client'
import type { PiAppointment, PiInput, PiStatusEvent } from './analytics'
import type { DoctorScheduleInput } from './schedule'
import { BUSINESS_GOALS_KEY, goalsForRange, parseStore } from './goals'

/** Bounded, read-only queries feeding the deterministic analytics. */
type Db = Pick<PrismaClient, 'doctor' | 'appointment' | 'blockedTime' | 'specialDay' | 'auditLog' | 'patientActivity' |
  'clinicalProductionEntry' | 'appSetting' | 'treatmentPlan'>

export const kampalaStart = (day: string) => new Date(day + 'T00:00:00+03:00')
export const kampalaEndExclusive = (day: string) => new Date(Date.parse(day + 'T00:00:00+03:00') + 86_400_000)

const ACTIVITY_STATUS: Record<string, string> = {
  'Appointment Confirmed': 'CONFIRMED', 'Patient Arrived': 'ARRIVED', 'Checked In': 'CHECKED_IN',
  'With Provider': 'WITH_PROVIDER', 'In Chair': 'IN_CHAIR', 'Session Complete': 'SESSION_COMPLETE',
  'Ready for Checkout': 'READY_CHECKOUT', 'At Checkout': 'CHECKOUT', 'Patient Departed': 'DEPARTED',
  Completed: 'COMPLETED', Cancelled: 'CANCELLED', 'No Show': 'NO_SHOW',
}

export async function loadDoctors(db: Db): Promise<DoctorScheduleInput[]> {
  const doctors = await db.doctor.findMany({
    where: { isActive: true, user: { isActive: true } },
    select: {
      id: true, workingDays: true, workingHours: true,
      user: { select: { firstName: true, lastName: true } },
      schedules: { select: { dayOfWeek: true, isOpen: true, openTime: true, closeTime: true, breaks: true } },
    },
    orderBy: { createdAt: 'asc' },
  })
  return doctors.map(d => ({
    id: d.id, name: `Dr ${d.user.firstName} ${d.user.lastName}`.trim(),
    workingDays: d.workingDays, workingHours: d.workingHours, schedules: d.schedules,
  }))
}

export async function loadAppointments(db: Db, start: Date, end: Date): Promise<Array<PiAppointment & { patientFirstName: string; patientPhone: string | null; doctorName: string }>> {
  const rows = await db.appointment.findMany({
    where: { startAt: { gte: start, lt: end } },
    select: {
      id: true, patientId: true, doctorId: true, serviceId: true, startAt: true, endAt: true, createdAt: true, status: true,
      arrivedAt: true, withProviderAt: true, departedAt: true, staffConfirmedAt: true, treatmentPlanId: true,
      patient: { select: { firstName: true, lastName: true, phone: true } },
      service: { select: { name: true } },
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
    },
    orderBy: { startAt: 'asc' },
    take: 20_000,
  })
  return rows.map(r => ({
    id: r.id, patientId: r.patientId, doctorId: r.doctorId, serviceId: r.serviceId,
    patientName: `${r.patient.firstName} ${r.patient.lastName}`.trim(),
    patientFirstName: r.patient.firstName, patientPhone: r.patient.phone,
    doctorName: `Dr ${r.doctor.user.firstName} ${r.doctor.user.lastName}`.trim(),
    serviceName: r.service.name, startAt: r.startAt, endAt: r.endAt, createdAt: r.createdAt, status: r.status,
    arrivedAt: r.arrivedAt, withProviderAt: r.withProviderAt, departedAt: r.departedAt,
    staffConfirmedAt: r.staffConfirmedAt, treatmentPlanId: r.treatmentPlanId,
  }))
}

/** Structured status events written since this release, plus earlier patient-activity entries. */
export async function loadStatusEvents(db: Db, appointmentIds: string[], since: Date): Promise<PiStatusEvent[]> {
  if (!appointmentIds.length) return []
  const ids = new Set(appointmentIds)
  const [structured, activity] = await Promise.all([
    db.auditLog.findMany({
      where: { resource: 'APPOINTMENT_STATUS', createdAt: { gte: since } },
      select: { entityId: true, fieldChanges: true, notes: true, createdAt: true },
      take: 50_000,
    }),
    db.patientActivity.findMany({
      where: { createdAt: { gte: since }, action: { in: Object.keys(ACTIVITY_STATUS) } },
      select: { action: true, metadata: true, createdAt: true },
      take: 50_000,
    }),
  ])
  const events: PiStatusEvent[] = []
  const seen = new Set<string>()
  for (const row of structured) {
    if (!row.entityId || !ids.has(row.entityId)) continue
    try {
      const changes = JSON.parse(row.fieldChanges ?? '{}') as { before?: { status?: string }; after?: { status?: string } }
      if (!changes.after?.status) continue
      events.push({ appointmentId: row.entityId, from: changes.before?.status ?? null, to: changes.after.status, at: row.createdAt, reason: row.notes })
      seen.add(`${row.entityId}|${changes.after.status}|${Math.floor(row.createdAt.getTime() / 60_000)}`)
    } catch { /* ignore malformed history */ }
  }
  for (const row of activity) {
    try {
      const meta = JSON.parse(row.metadata ?? '{}') as { appointmentId?: string; status?: string }
      const to = meta.status ?? ACTIVITY_STATUS[row.action]
      if (!meta.appointmentId || !ids.has(meta.appointmentId) || !to) continue
      const key = `${meta.appointmentId}|${to}|${Math.floor(row.createdAt.getTime() / 60_000)}`
      if (seen.has(key)) continue
      events.push({ appointmentId: meta.appointmentId, from: null, to, at: row.createdAt, reason: null })
    } catch { /* ignore malformed history */ }
  }
  return events
}

export async function loadGoals(db: Db) {
  const rows = await db.appSetting.findMany({ where: { key: { in: ['practice_weekday_production_goal_ugx', 'practice_saturday_production_goal_ugx'] } } })
  const value = (key: string) => {
    const raw = rows.find(r => r.key === key)?.value
    const n = raw === undefined ? NaN : Number(raw)
    return Number.isSafeInteger(n) && n >= 0 ? n : null
  }
  return { weekdayProductionGoalUGX: value('practice_weekday_production_goal_ugx'), saturdayProductionGoalUGX: value('practice_saturday_production_goal_ugx') }
}

export async function loadOverviewInput(db: Db, args: { startDate: string; endDate: string; doctorId: string | null; now: Date }): Promise<PiInput> {
  const start = kampalaStart(args.startDate)
  const end = kampalaEndExclusive(args.endDate)
  const [doctors, appointments, blocks, specialDays, reschedules, production, pendingProductionCount, entryLinks, goals, plans] = await Promise.all([
    loadDoctors(db),
    loadAppointments(db, start, end),
    db.blockedTime.findMany({ where: { startAt: { lt: end }, endAt: { gt: start } }, select: { doctorId: true, startAt: true, endAt: true, reason: true } }),
    db.specialDay.findMany({
      where: { date: { gte: new Date(args.startDate + 'T00:00:00.000Z'), lt: new Date(Date.parse(args.endDate + 'T00:00:00.000Z') + 86_400_000) } },
      select: { date: true, type: true, openTime: true, closeTime: true },
    }),
    db.auditLog.findMany({
      where: { entityType: 'APPOINTMENT', actionType: 'RESCHEDULE', createdAt: { gte: start, lt: end } },
      select: { entityId: true, createdAt: true }, take: 10_000,
    }),
    db.clinicalProductionEntry.findMany({
      where: { approvalStatus: 'APPROVED', deliveredAt: { gte: start, lt: end } },
      select: { deliveredAt: true, amountUGX: true, appointmentId: true, treatmentPlanId: true, patientId: true, sourceKey: true, kind: true, appointment: { select: { doctorId: true } }, treatmentPlan: { select: { doctorId: true } } },
    }),
    db.clinicalProductionEntry.count({ where: { approvalStatus: 'PENDING' } }),
    db.clinicalProductionEntry.findMany({
      where: { appointmentId: { not: null }, approvalStatus: 'APPROVED', appointment: { startAt: { gte: start, lt: end } } },
      select: { appointmentId: true },
    }),
    loadGoals(db),
    db.treatmentPlan.findMany({
      where: { createdAt: { gte: start, lt: end } },
      select: { id: true, patientId: true, doctorId: true, status: true, quantity: true, costPerUnit: true, discount: true, createdAt: true },
      take: 10_000,
    }),
  ])
  const store = parseStore((await db.appSetting.findUnique({ where: { key: BUSINESS_GOALS_KEY } }))?.value)
  const closures = specialDays.map(s => ({ day: s.date.toISOString().slice(0, 10), type: s.type }))
  const resolved = goalsForRange(args.startDate, args.endDate, store, goals, closures)
  const dayGoals = new Map(resolved.days.map(d => [d.day, d.businessGoalUGX]))
  const statusEvents = await loadStatusEvents(db, appointments.map(a => a.id), new Date(start.getTime() - 30 * 86_400_000))
  // An automatic completion may precede appointment checkout. Recognize its
  // existing approved value only when the same plan, patient, dentist and
  // Kampala day identify exactly one visit. Never infer value.
  const recordedVisitIds = new Set(entryLinks.map(e => e.appointmentId!).filter(Boolean))
  for (const entry of production) {
    if (entry.appointmentId || !entry.treatmentPlanId || entry.kind !== 'DELIVERY' || entry.amountUGX <= 0 || !isAutomaticTreatmentDelivery(entry.sourceKey, entry.treatmentPlanId)) continue
    const day = new Date(entry.deliveredAt.getTime() + 3 * 3600000).toISOString().slice(0, 10)
    const matches = appointments.filter(a => a.treatmentPlanId === entry.treatmentPlanId && a.patientId === entry.patientId && a.doctorId === entry.treatmentPlan?.doctorId && new Date(a.startAt.getTime() + 3 * 3600000).toISOString().slice(0, 10) === day)
    if (matches.length === 1) recordedVisitIds.add(matches[0].id)
  }
  return {
    startDate: args.startDate, endDate: args.endDate, now: args.now, doctorId: args.doctorId,
    doctors, appointments, statusEvents,
    blocks,
    specialDays: specialDays.map(s => ({ day: s.date.toISOString().slice(0, 10), type: s.type, openTime: s.openTime, closeTime: s.closeTime })),
    rescheduleEvents: reschedules.filter(r => r.entityId).map(r => ({ appointmentId: r.entityId!, at: r.createdAt })),
    production: production.map(p => ({
      deliveredAt: p.deliveredAt, amountUGX: p.amountUGX, appointmentId: p.appointmentId, kind: p.kind,
      doctorId: p.appointment?.doctorId ?? p.treatmentPlan?.doctorId ?? null,
    })),
    pendingProductionCount,
    productionEntryAppointmentIds: recordedVisitIds,
    goals,
    dayGoals,
    treatmentPlans: plans.map(p => ({
      id: p.id, patientId: p.patientId, doctorId: p.doctorId, status: p.status, createdAt: p.createdAt,
      value: Math.max(0, p.quantity * p.costPerUnit - p.discount),
    })),
  }
}

