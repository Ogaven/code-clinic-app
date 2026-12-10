import { normalizedName, patientPhoneCandidates } from '../../utils/patient-integrity'
import { prisma } from '../../lib/prisma'
import { normalizePhone, phoneVariants } from '../../utils/phone'
import { createEscalation } from '../../services/agent/guards/escalation'
import { checkAndConvertLeadOnBooking } from '../../crm-automation/lead-patient-link.service'

export interface AvailableSlot {
  doctorId: string
  doctorName: string
  serviceId: string
  serviceName: string
  startAt: Date
  endAt: Date
}

// ── Timezone helpers (Africa/Nairobi = UTC+3) ─────────────────────────────────

function toKampalaDateStr(date: Date): string {
  // Returns YYYY-MM-DD in Kampala local time
  return date.toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' })
}

function kampalaWeekday(date: Date): number {
  // Returns 0=Sun, 1=Mon, …, 6=Sat in Kampala timezone
  const short = date.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'Africa/Nairobi' })
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(short)
}

function getWorkingHours(json: string, weekday: number): { start: string; end: string } | null {
  // Supports both simple {start,end} and per-day {1:{start,end},…} formats
  try {
    const parsed = JSON.parse(json)
    if (parsed[String(weekday)]?.start) return parsed[String(weekday)]
    if (parsed.start && parsed.end) return { start: parsed.start, end: parsed.end }
    return null
  } catch {
    return null
  }
}

// ── getAvailableSlots ─────────────────────────────────────────────────────────

export async function getAvailableSlots(
  serviceId: string,
  doctorId?: string,
  daysAhead = 7,
  startDayOffset = 0,
  aiWindowOnly = false,  // when true: restrict to Mon-Fri 09:00-16:00 and Sat 09:00-12:00 EAT
): Promise<AvailableSlot[]> {
  const service = await prisma.service.findUnique({ where: { id: serviceId } })
  if (!service) return []

  const durationMs = service.durationMins * 60_000
  const now        = new Date()
  const minStart   = new Date(now.getTime() + 2 * 60 * 60 * 1000)  // minimum 2h lead time
  const rangeEnd   = new Date(now.getTime() + (startDayOffset + daysAhead) * 24 * 60 * 60 * 1000)

  // Resolve eligible doctors
  let doctors: Array<{
    id: string
    workingDays: string
    workingHours: string
    serviceIds: string
    user: { firstName: string; lastName: string }
  }>

  if (doctorId) {
    const d = await prisma.doctor.findFirst({
      where: { id: doctorId, isActive: true },
      include: { user: { select: { firstName: true, lastName: true } } },
    })
    doctors = d ? [d] : []
  } else {
    const all = await prisma.doctor.findMany({
      where: { isActive: true, bookingMode: { not: 'BY_REFERRAL' } },
      include: { user: { select: { firstName: true, lastName: true } } },
    })
    // Include doctors with no serviceIds restriction OR explicitly assigned this service
    doctors = all.filter(d => {
      const ids = JSON.parse(d.serviceIds) as string[]
      return ids.length === 0 || ids.includes(serviceId)
    })
  }

  if (doctors.length === 0) return []

  // Batch-fetch all conflicts + doctor_schedules for the entire range in one round-trip
  const doctorIds = doctors.map(d => d.id)
  const [existingAppts, blockedTimes, allDoctorSchedules] = await Promise.all([
    prisma.appointment.findMany({
      where: {
        doctorId: { in: doctorIds },
        status: { notIn: ['CANCELLED'] },
        startAt: { lt: rangeEnd },
        endAt:   { gt: minStart },
      },
      select: { doctorId: true, startAt: true, endAt: true },
    }),
    prisma.blockedTime.findMany({
      where: {
        doctorId: { in: doctorIds },
        startAt: { lt: rangeEnd },
        endAt:   { gt: minStart },
      },
      select: { doctorId: true, startAt: true, endAt: true },
    }),
    prisma.doctorSchedule.findMany({
      where:  { doctorId: { in: doctorIds } },
      select: { doctorId: true, dayOfWeek: true, isOpen: true, openTime: true, closeTime: true },
    }),
  ])

  // Group schedules by doctorId — if a doctor has ≥1 row they have a configured schedule
  const schedulesByDoctor = new Map<string, typeof allDoctorSchedules>()
  for (const s of allDoctorSchedules) {
    if (!schedulesByDoctor.has(s.doctorId)) schedulesByDoctor.set(s.doctorId, [])
    schedulesByDoctor.get(s.doctorId)!.push(s)
  }

  const slots: AvailableSlot[] = []

  for (let dayOffset = startDayOffset; dayOffset < startDayOffset + daysAhead && slots.length < 20; dayOffset++) {
    const dayBase   = new Date(now.getTime() + dayOffset * 24 * 60 * 60 * 1000)
    const dateStr   = toKampalaDateStr(dayBase)
    const weekday   = kampalaWeekday(dayBase)

    for (const doctor of doctors) {
      if (slots.length >= 20) break

      // Resolve open hours: doctor_schedules is source of truth; fall back to workingDays
      // only if the doctor has no schedule rows at all (never been configured via UI).
      const doctorSched = schedulesByDoctor.get(doctor.id)
      let openTime: string
      let closeTime: string
      if (doctorSched && doctorSched.length > 0) {
        const dayRow = doctorSched.find(s => s.dayOfWeek === weekday)
        if (!dayRow || !dayRow.isOpen) continue
        const fallback = getWorkingHours(doctor.workingHours, weekday)
        openTime  = dayRow.openTime  ?? fallback?.start ?? '08:00'
        closeTime = dayRow.closeTime ?? fallback?.end   ?? '18:00'
      } else {
        const workingDays = JSON.parse(doctor.workingDays) as number[]
        if (!workingDays.includes(weekday)) continue
        const hours = getWorkingHours(doctor.workingHours, weekday)
        if (!hours) continue
        openTime  = hours.start
        closeTime = hours.end
      }

      const doctorAppts  = existingAppts.filter(a => a.doctorId === doctor.id)
      const doctorBlocks = blockedTimes.filter(b => b.doctorId === doctor.id)
      const doctorName   = `Dr ${doctor.user.firstName} ${doctor.user.lastName}`

      // Walk through slots from working-hours start to end
      let slotStart = new Date(`${dateStr}T${openTime}:00+03:00`)
      const dayEnd  = new Date(`${dateStr}T${closeTime}:00+03:00`)

      while (slotStart < dayEnd && slots.length < 20) {
        const slotEnd = new Date(slotStart.getTime() + durationMs)
        if (slotEnd > dayEnd) break

        if (slotStart >= minStart) {
          // AI booking window: Mon-Fri 09:00-16:00, Sat 09:00-12:00 EAT
          let inAiWindow = true
          if (aiWindowOnly) {
            const eat  = new Date(slotStart.getTime() + 3 * 60 * 60 * 1000)
            const wday = eat.getUTCDay()   // 0=Sun, 6=Sat
            const mins = eat.getUTCHours() * 60 + eat.getUTCMinutes()
            inAiWindow =
              (wday >= 1 && wday <= 5 && mins >= 9 * 60 && mins < 16 * 60) ||
              (wday === 6 && mins >= 9 * 60 && mins < 12 * 60)
          }

          const conflict =
            doctorAppts.some(a  => a.startAt < slotEnd && a.endAt > slotStart) ||
            doctorBlocks.some(b => b.startAt < slotEnd && b.endAt > slotStart)

          if (!conflict && inAiWindow) {
            slots.push({
              doctorId:    doctor.id,
              doctorName,
              serviceId,
              serviceName: service.name,
              startAt:     new Date(slotStart),
              endAt:       new Date(slotEnd),
            })
          }
        }

        slotStart = new Date(slotStart.getTime() + durationMs)
      }
    }
  }

  return slots
}

// ── findSoonestAvailableSlot ──────────────────────────────────────────────────
// Returns the single earliest slot across all non-referral doctors.
// daysAhead=1 → today only; use 7 to find next available within a week.

export async function findSoonestAvailableSlot(daysAhead = 1): Promise<AvailableSlot | null> {
  const services = await prisma.service.findMany({
    where: { isActive: true },
    select: { id: true, name: true },
  })
  const service = services.find(s => /consult|emergency/i.test(s.name)) ?? services[0]
  if (!service) return null
  const slots = await getAvailableSlots(service.id, undefined, daysAhead)
  if (slots.length === 0) return null
  return slots.sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime())[0]
}

// ── getServices ───────────────────────────────────────────────────────────────

export async function getServices() {
  return prisma.service.findMany({
    where: { isActive: true },
    select: { id: true, name: true, priceUGX: true, durationMins: true },
    orderBy: [{ category: 'asc' }, { name: 'asc' }],
  })
}

// ── getDoctors ────────────────────────────────────────────────────────────────

export async function getDoctors() {
  const doctors = await prisma.doctor.findMany({
    where: { isActive: true },
    include: { user: { select: { firstName: true, lastName: true } } },
    orderBy: { user: { firstName: 'asc' } },
  })
  return doctors.map(d => ({
    id:             d.id,
    firstName:      d.user.firstName,
    lastName:       d.user.lastName,
    specialisation: d.specialisation,
    bookingMode:    d.bookingMode,
  }))
}

// ── createAppointment ─────────────────────────────────────────────────────────

export async function createAppointment(
  patientId: string | null,
  doctorId: string,
  serviceId: string,
  startAt: Date,
  phone: string,
  patientFirstName?: string,
) {
  // Appointment.patientId is non-nullable — find or create patient from phone
  const normalizedPhone = normalizePhone(phone)
  let resolvedPatientId = patientId
  if (!resolvedPatientId) {
    const matches = await patientPhoneCandidates(prisma, normalizedPhone)
    if (matches.length > 1 || (matches.length === 1 && (!matches[0].isActive || !patientFirstName ||
      normalizedName(matches[0].firstName) !== normalizedName(patientFirstName)))) {
      throw new Error('Patient identity needs verification by clinic staff before booking.')
    }
    let patient = matches[0]
    if (!patient) {
      // New contact creation is serialized with manual registration and intake.
      patient = await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${normalizedPhone}))`
        if ((await patientPhoneCandidates(tx, normalizedPhone)).length) throw new Error('Patient identity changed. Please verify with clinic staff.')
        return tx.patient.create({ data: { firstName: patientFirstName ?? 'WhatsApp', lastName: 'Patient', phone: normalizedPhone } })
      })
    }
    resolvedPatientId = patient.id
  } else {
    const patient = await prisma.patient.findUnique({ where: { id: resolvedPatientId } })
    if (!patient?.isActive || (normalizedPhone && !phoneVariants(normalizedPhone).includes(patient.phone)) || (patientFirstName && normalizedName(patient.firstName) !== normalizedName(patientFirstName))) throw new Error('Patient identity needs verification before booking.')
  }

  const service = await prisma.service.findUnique({ where: { id: serviceId } })
  if (!service) throw new Error('Service not found')

  // Near-term duplicate guard: block if this patient already has an active appointment
  // starting within the next 48 hours (prevents rapid-fire duplicate bookings).
  const now48h = new Date(Date.now() + 48 * 60 * 60 * 1000)
  const nearTermAppt = await prisma.appointment.findFirst({
    where: {
      patientId: resolvedPatientId,
      status: { notIn: ['CANCELLED', 'CANCELLED_RESCHEDULED', 'COMPLETED', 'NO_SHOW'] },
      startAt: { gte: new Date(), lt: now48h },
    },
    include: { doctor: { include: { user: { select: { firstName: true, lastName: true } } } } },
    orderBy: { startAt: 'asc' },
  })
  if (nearTermAppt) {
    const docName = `Dr ${nearTermAppt.doctor.user.firstName} ${nearTermAppt.doctor.user.lastName}`
    const dateStr = nearTermAppt.startAt.toLocaleDateString('en-UG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Nairobi' })
    const timeStr = nearTermAppt.startAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Nairobi' })
    throw new Error(`NEAR_TERM_DUPLICATE: Patient already has a pending appointment on ${dateStr} at ${timeStr} with ${docName} (ID: ${nearTermAppt.id})`)
  }

  const endAt = new Date(startAt.getTime() + service.durationMins * 60_000)

  const conflict = await prisma.appointment.findFirst({
    where: {
      doctorId,
      status: { notIn: ['CANCELLED'] },
      startAt: { lt: endAt },
      endAt:   { gt: startAt },
    },
  })
  if (conflict) throw new Error('Time slot no longer available — please pick another')

  const appointment = await prisma.appointment.create({
    data: { patientId: resolvedPatientId, doctorId, serviceId, startAt, endAt },
    include: {
      patient: { select: { id: true, phone: true } },
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: { select: { name: true } },
    },
  })

  // Keep AI/Sarah bookings on the same acquisition path as staff bookings.
  // The shared linker only converts a safely matched QUALIFIED lead and
  // refuses name-only/shared-patient guesses, so booking remains successful
  // even if CRM attribution cannot be established.
  checkAndConvertLeadOnBooking(appointment.patient).catch((e: any) =>
    console.error('[CrmAutomation] AI booking lead attribution failed:', e?.message),
  )

  return appointment
}

// ── rescheduleAppointment ─────────────────────────────────────────────────────

export async function rescheduleAppointment(appointmentId: string, newStartAt: Date) {
  const existing = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: { service: true },
  })
  if (!existing) throw new Error('Appointment not found')

  const newEndAt = new Date(newStartAt.getTime() + existing.service.durationMins * 60_000)

  const conflict = await prisma.appointment.findFirst({
    where: {
      id:       { not: appointmentId },
      doctorId: existing.doctorId,
      status:   { notIn: ['CANCELLED'] },
      startAt:  { lt: newEndAt },
      endAt:    { gt: newStartAt },
    },
  })
  if (conflict) throw new Error('That slot is no longer available')

  return prisma.appointment.update({
    where: { id: appointmentId },
    data:  { startAt: newStartAt, endAt: newEndAt },
    include: {
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: { select: { name: true } },
    },
  })
}

// ── cancelAppointment ─────────────────────────────────────────────────────────

export async function cancelAppointment(appointmentId: string) {
  const result = await prisma.appointment.update({
    where: { id: appointmentId },
    data:  { status: 'CANCELLED' },
    include: {
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: { select: { name: true } },
      patient: { select: { id: true, firstName: true, lastName: true, phone: true } },
    },
  })

  // Mandatory safeguard (2026-08-27): this is the only cancel path the live
  // Sarah agent (WhatsApp/website) actually calls — an automated cancellation
  // with zero staff visibility caused a real incident elsewhere in the app.
  // Every call here now raises a real Escalation so staff can verify it was
  // actually what the patient wanted, not just log it silently.
  const when = result.startAt.toLocaleString('en-GB', { timeZone: 'Africa/Nairobi', dateStyle: 'medium', timeStyle: 'short' })
  createEscalation({
    patientId:   result.patient.id,
    phoneNumber: result.patient.phone,
    channel:     'WHATSAPP',
    reason:      `🚨 AUTOMATED CANCELLATION — please verify this was correct. ${result.patient.firstName} ${result.patient.lastName}'s ${result.service.name} appointment with Dr ${result.doctor.user.firstName} on ${when} was cancelled by Sarah during a conversation.`,
  }).catch((e: any) => console.error('[cancelAppointment] Escalation failed:', e?.message))

  return result
}

// ── getNextAppointment ────────────────────────────────────────────────────────

export async function getNextAppointment(phone: string) {
  const matches = await patientPhoneCandidates(prisma, phone)
  const patient = matches.length === 1 && matches[0].isActive ? matches[0] : null
  if (!patient) return null
  return prisma.appointment.findFirst({
    where: {
      patientId: patient.id,
      startAt:   { gt: new Date() },
      status:    { notIn: ['CANCELLED'] },
    },
    orderBy: { startAt: 'asc' },
    include: {
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: { select: { name: true } },
    },
  })
}

// ── confirmAppointment ────────────────────────────────────────────────────────

export async function confirmAppointment(appointmentId: string) {
  return prisma.appointment.update({
    where: { id: appointmentId },
    data:  { status: 'CONFIRMED' },
    include: {
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: { select: { name: true } },
    },
  })
}
