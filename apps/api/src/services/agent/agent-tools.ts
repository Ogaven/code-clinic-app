import { patientPhoneCandidates, samePatientName, lockPatientPhone, uniqueActivePatientForPhone, validPatientDob } from '../../utils/patient-integrity'
import { normalizePhone } from '../../utils/phone'
import { searchKnowledge } from '../knowledge/rag'
import nodemailer from 'nodemailer'
import { prisma } from '../../lib/prisma'
import { phoneVariants } from '../../utils/phone'
import { checkAndConvertLeadOnBooking } from '../../crm-automation/lead-patient-link.service'
import { createEscalation } from './guards/escalation'

async function sendEmail(opts: { to: string; subject: string; text: string }) {
  try {
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    })
    await transporter.sendMail({
      from: process.env.SMTP_FROM || '"Code Clinic" <noreply@codeclinic.ug>',
      to: opts.to, subject: opts.subject, text: opts.text,
    })
  } catch { /* non-blocking — email failure should not break agent */ }
}

// Despite the historical name at its one call site below, this always sends
// via WhatsApp — it never touches the real SMS provider (sms.service.ts).
// Named honestly so nobody reading a call to this mistakes it for an actual
// SMS send; WhatsApp must only be used when a workflow explicitly selected
// WhatsApp, and this function only ever does that.
async function sendWhatsAppConfirmation(to: string, message: string): Promise<void> {
  const { sendWhatsAppMessage } = await import('../../ai-suite/whatsapp/whatsapp.service')
  await sendWhatsAppMessage(to, message)
}

// ── Kampala time helpers ───────────────────────────────────────

function kampalaDay(date: Date, offsetDays = 0): Date {
  const d = new Date(date.toLocaleString('en-US', { timeZone: 'Africa/Nairobi' }))
  d.setDate(d.getDate() + offsetDays)
  d.setHours(0, 0, 0, 0)
  return d
}

function parseTimeToMinutes(timeStr: string): number {
  const [h, m] = timeStr.split(':').map(Number)
  return h * 60 + m
}

function minutesToTime(mins: number): string {
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

// ── Available time slots calculator ────────────────────────────

function generateSlots(
  start: string,
  end: string,
  durationMins: number,
  existingAppts: { startAt: Date; endAt: Date }[],
  blockedTimes: { startAt: Date; endAt: Date }[],
  dayStart: Date
): string[] {
  const startMins = parseTimeToMinutes(start)
  const endMins   = parseTimeToMinutes(end)
  const slots: string[] = []

  for (let s = startMins; s + durationMins <= endMins; s += 30) {
    const slotStart = new Date(dayStart)
    slotStart.setMinutes(slotStart.getMinutes() + (s - parseTimeToMinutes('00:00')))
    slotStart.setHours(Math.floor(s / 60), s % 60, 0, 0)
    const slotEnd = new Date(slotStart.getTime() + durationMins * 60000)

    // Check conflicts with existing appointments
    const hasConflict = [
      ...existingAppts.map(a => ({ start: a.startAt, end: a.endAt })),
      ...blockedTimes.map(b => ({ start: b.startAt, end: b.endAt })),
    ].some(({ start, end }) =>
      slotStart < end && slotEnd > start
    )

    if (!hasConflict) slots.push(minutesToTime(s))
  }

  return slots
}

// ── TOOL HANDLER CONTEXT ────────────────────────────────────────

export interface ToolContext {
  phoneNumber: string
  channel: 'VOICE' | 'WHATSAPP'
  sendWhatsApp?: (phone: string, message: string) => Promise<void>
}

// ── TOOL HANDLERS ──────────────────────────────────────────────

async function handle_get_patient_by_phone(input: { phone_number: string }) {
  const matches = await patientPhoneCandidates(prisma, input.phone_number)
  if (matches.length !== 1 || !matches[0].isActive) return { found: false, requires_staff_verification: matches.length > 0 }
  const patient = await prisma.patient.findFirst({
    where: { id: matches[0].id },
    include: {
      invoices: { where: { status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] } } },
      appointments: {
        orderBy: { startAt: 'desc' },
        take: 5,
        include: {
          doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
          service: { select: { name: true } },
        },
      },
    },
  })

  if (!patient) return { found: false }

  const outstanding = patient.invoices.reduce(
    (sum, inv) => sum + (inv.totalUGX - inv.paidUGX), 0
  )

  const lastAppt = patient.appointments[0]

  return {
    found: true,
    id: patient.id,
    full_name: `${patient.firstName} ${patient.lastName}`,
    first_name: patient.firstName,
    phone: patient.phone,
    email: patient.email,
    date_of_birth: patient.dob?.toISOString().split('T')[0],
    gender: patient.gender,
    // GDPR data minimisation: this tool is for reception/booking duties only.
    // Never add medical_notes, medicalHistory, allergies, dentalChart,
    // treatmentNotes, diagnoses, or prescriptions to this return value —
    // the receptionist agent has no legitimate need for clinical data.
    total_outstanding_ugx: outstanding,
    last_visit_date: lastAppt?.startAt.toISOString().split('T')[0],
    last_doctor: lastAppt
      ? `Dr. ${lastAppt.doctor.user.firstName} ${lastAppt.doctor.user.lastName}`
      : null,
    upcoming_appointments: patient.appointments
      .filter(a => a.startAt > new Date() && !['CANCELLED', 'NO_SHOW'].includes(a.status))
      .map(a => ({
        id: a.id,
        date: a.startAt.toISOString().split('T')[0],
        time: a.startAt.toLocaleTimeString('en-UG', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }),
        doctor: `Dr. ${a.doctor.user.firstName} ${a.doctor.user.lastName}`,
        service: a.service.name,
        status: a.status,
      })),
  }
}

async function handle_get_patient_appointments(input: { patient_id: string }) {
  const appointments = await prisma.appointment.findMany({
    where: { patientId: input.patient_id },
    orderBy: { startAt: 'desc' },
    take: 10,
    include: {
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
      service: { select: { name: true, priceUGX: true } },
    },
  })

  return appointments.map(a => ({
    id: a.id,
    date: a.startAt.toISOString().split('T')[0],
    time: a.startAt.toLocaleTimeString('en-UG', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' }),
    doctor_name: `Dr. ${a.doctor.user.firstName} ${a.doctor.user.lastName}`,
    doctor_id: a.doctorId,
    service_name: a.service.name,
    service_id: a.serviceId,
    status: a.status,
    price_ugx: a.service.priceUGX,
    notes: a.notes,
    is_upcoming: a.startAt > new Date(),
  }))
}

async function handle_get_doctor_availability(input: {
  doctor_id: string
  date: string
  duration_minutes: number
}) {
  const doctor = await prisma.doctor.findUnique({
    where: { id: input.doctor_id },
    include: { user: { select: { firstName: true, lastName: true } } },
  })
  if (!doctor) return { error: 'Doctor not found', available_slots: [] }

  const dayStart = new Date(`${input.date}T00:00:00`)
  const dayEnd   = new Date(`${input.date}T23:59:59`)

  // Check if doctor works on this day — doctor_schedules is source of truth;
  // fall back to workingDays only if no schedule rows exist for this doctor.
  const dayOfWeek = dayStart.getDay()
  const doctorScheduleRows = await prisma.doctorSchedule.findMany({
    where:  { doctorId: input.doctor_id },
    select: { dayOfWeek: true, isOpen: true, openTime: true, closeTime: true },
  })

  let workingHours: { start: string; end: string }
  if (doctorScheduleRows.length > 0) {
    const dayRow = doctorScheduleRows.find(s => s.dayOfWeek === dayOfWeek)
    if (!dayRow || !dayRow.isOpen) {
      return {
        doctor_name: `Dr. ${doctor.user.firstName} ${doctor.user.lastName}`,
        available_slots: [],
        message: 'Doctor does not work on this day',
      }
    }
    const fallback: { start: string; end: string } = JSON.parse(doctor.workingHours || '{"start":"08:00","end":"18:00"}')
    workingHours = { start: dayRow.openTime ?? fallback.start, end: dayRow.closeTime ?? fallback.end }
  } else {
    const workingDays: number[] = JSON.parse(doctor.workingDays || '[1,2,3,4,5]')
    if (!workingDays.includes(dayOfWeek)) {
      return {
        doctor_name: `Dr. ${doctor.user.firstName} ${doctor.user.lastName}`,
        available_slots: [],
        message: 'Doctor does not work on this day',
      }
    }
    workingHours = JSON.parse(doctor.workingHours || '{"start":"08:00","end":"18:00"}')
  }

  const [existingAppts, blockedTimes] = await Promise.all([
    prisma.appointment.findMany({
      where: {
        doctorId: input.doctor_id,
        startAt: { gte: dayStart, lt: dayEnd },
        status: { notIn: ['CANCELLED', 'NO_SHOW'] },
      },
      select: { startAt: true, endAt: true },
    }),
    prisma.blockedTime.findMany({
      where: {
        doctorId: input.doctor_id,
        startAt: { gte: dayStart, lt: dayEnd },
      },
      select: { startAt: true, endAt: true },
    }),
  ])

  const slots = generateSlots(
    workingHours.start,
    workingHours.end,
    input.duration_minutes,
    existingAppts,
    blockedTimes,
    dayStart
  )

  return {
    doctor_name: `Dr. ${doctor.user.firstName} ${doctor.user.lastName}`,
    date: input.date,
    available_slots: slots,
  }
}

async function handle_get_all_doctors() {
  const doctors = await prisma.doctor.findMany({
    where: { isActive: true },
    include: { user: { select: { firstName: true, lastName: true, email: true } } },
  })
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

  // Fetch all configured schedules for active doctors in one query
  const doctorIds = doctors.map(d => d.id)
  const allSchedules = await prisma.doctorSchedule.findMany({
    where:  { doctorId: { in: doctorIds } },
    select: { doctorId: true, dayOfWeek: true, isOpen: true },
  })
  const schedByDoctor = new Map<string, typeof allSchedules>()
  for (const s of allSchedules) {
    if (!schedByDoctor.has(s.doctorId)) schedByDoctor.set(s.doctorId, [])
    schedByDoctor.get(s.doctorId)!.push(s)
  }

  return doctors.map(d => {
    const rows = schedByDoctor.get(d.id)
    const workingDays: number[] = rows && rows.length > 0
      ? rows.filter(s => s.isOpen).map(s => s.dayOfWeek)
      : JSON.parse(d.workingDays || '[1,2,3,4,5]')
    const workingHours = JSON.parse(d.workingHours || '{"start":"08:00","end":"18:00"}')
    return {
      id: d.id,
      name: `Dr. ${d.user.firstName} ${d.user.lastName}`,
      specialisation: d.specialisation,
      working_days: workingDays.sort().map((n: number) => dayNames[n]).join(', '),
      working_hours: `${workingHours.start} – ${workingHours.end}`,
      colour: d.colour,
    }
  })
}

async function handle_get_doctors_available_today(input: { date?: string }) {
  const targetDate = input.date ?? new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Nairobi' })
  const dayStart   = new Date(`${targetDate}T00:00:00`)
  const dayEnd     = new Date(`${targetDate}T23:59:59`)
  const dayOfWeek  = dayStart.getDay()
  const dayNames   = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

  const doctors = await prisma.doctor.findMany({
    where: { isActive: true },
    include: { user: { select: { firstName: true, lastName: true } } },
  })

  // Batch-fetch all schedule rows for these doctors — source of truth
  const doctorIds = doctors.map(d => d.id)
  const allSchedules = await prisma.doctorSchedule.findMany({
    where:  { doctorId: { in: doctorIds } },
    select: { doctorId: true, dayOfWeek: true, isOpen: true, openTime: true, closeTime: true },
  })
  const schedByDoctor = new Map<string, typeof allSchedules>()
  for (const s of allSchedules) {
    if (!schedByDoctor.has(s.doctorId)) schedByDoctor.set(s.doctorId, [])
    schedByDoctor.get(s.doctorId)!.push(s)
  }

  const available = []

  for (const doctor of doctors) {
    const rows = schedByDoctor.get(doctor.id)
    let workingHours: { start: string; end: string }

    if (rows && rows.length > 0) {
      const dayRow = rows.find(s => s.dayOfWeek === dayOfWeek)
      if (!dayRow || !dayRow.isOpen) continue
      const fallback: { start: string; end: string } = JSON.parse(doctor.workingHours || '{"start":"08:00","end":"18:00"}')
      workingHours = { start: dayRow.openTime ?? fallback.start, end: dayRow.closeTime ?? fallback.end }
    } else {
      const workingDays: number[] = JSON.parse(doctor.workingDays || '[1,2,3,4,5]')
      if (!workingDays.includes(dayOfWeek)) continue
      workingHours = JSON.parse(doctor.workingHours || '{"start":"08:00","end":"18:00"}')
    }

    const [existingAppts, blockedTimes] = await Promise.all([
      prisma.appointment.findMany({
        where: {
          doctorId: doctor.id,
          startAt: { gte: dayStart, lt: dayEnd },
          status: { notIn: ['CANCELLED', 'NO_SHOW'] },
        },
        select: { startAt: true, endAt: true },
      }),
      prisma.blockedTime.findMany({
        where: { doctorId: doctor.id, startAt: { gte: dayStart, lt: dayEnd } },
        select: { startAt: true, endAt: true },
      }),
    ])

    const freeSlots = generateSlots(workingHours.start, workingHours.end, 30, existingAppts, blockedTimes, dayStart)

    if (freeSlots.length > 0) {
      available.push({
        id: doctor.id,
        name: `Dr. ${doctor.user.firstName} ${doctor.user.lastName}`,
        specialisation: doctor.specialisation,
        working_hours: `${workingHours.start} – ${workingHours.end}`,
        next_available: freeSlots[0],
        free_slot_count: freeSlots.length,
      })
    }
  }

  return {
    date: targetDate,
    day: dayNames[dayOfWeek],
    doctors_available: available,
    total_available: available.length,
  }
}

async function handle_get_services(ctx: ToolContext) {
  const services = await prisma.service.findMany({
    where: { isActive: true },
    orderBy: [{ category: 'asc' }, { name: 'asc' }],
  })

  // Look up whether this patient has an active sponsor with negotiated rates
  let sponsorRates: Record<string, number> = {}
  if (ctx.phoneNumber) {
    const patient = await uniqueActivePatientForPhone(prisma, ctx.phoneNumber)
    if (patient) {
      const now = new Date()
      const sponsorLink = await prisma.patientSponsor.findFirst({
        where: {
          patientId:   patient.id,
          eligibility: 'ACTIVE',
          startDate:   { lte: now },
          OR: [{ endDate: null }, { endDate: { gte: now } }],
        },
        orderBy: { createdAt: 'desc' },
      })
      if (sponsorLink) {
        const schedules = await prisma.feeSchedule.findMany({
          where: {
            organizationId: sponsorLink.organizationId,
            serviceId:      { not: null },
            effectiveFrom:  { lte: now },
            OR: [{ effectiveTo: null }, { effectiveTo: { gte: now } }],
          },
        })
        for (const s of schedules) {
          if (s.serviceId && s.negotiatedRate != null) {
            sponsorRates[s.serviceId] = s.negotiatedRate
          }
        }
      }
    }
  }

  return services.map(s => {
    const negotiatedRate = sponsorRates[s.id]
    return {
      id:               s.id,
      name:             s.name,
      category:         s.category,
      duration_minutes: s.durationMins,
      price_ugx:        negotiatedRate ?? s.priceUGX,
      price_usd:        s.priceUSD,
      vat_applicable:   s.vatApplicable,
      ...(negotiatedRate != null ? { sponsor_rate: true, standard_price_ugx: s.priceUGX } : {}),
    }
  })
}

async function handle_get_patient_balance(input: { patient_id: string }) {
  const invoices = await prisma.invoice.findMany({
    where: {
      patientId: input.patient_id,
      status: { in: ['UNPAID', 'PARTIAL', 'OVERDUE'] },
    },
    select: {
      id: true,
      invoiceNumber: true,
      totalUGX: true,
      paidUGX: true,
      status: true,
      dueDate: true,
    },
  })

  const outstanding = invoices.reduce((sum, inv) => sum + (inv.totalUGX - inv.paidUGX), 0)

  return {
    outstanding_ugx: outstanding,
    invoice_count: invoices.length,
    invoices: invoices.map(inv => ({
      id: inv.id,
      number: inv.invoiceNumber,
      total_ugx: inv.totalUGX,
      paid_ugx: inv.paidUGX,
      balance_ugx: inv.totalUGX - inv.paidUGX,
      status: inv.status,
      due_date: inv.dueDate?.toISOString().split('T')[0],
    })),
  }
}

async function handle_book_appointment(
  input: {
    patient_id: string
    doctor_id: string
    service_id: string
    date: string
    time: string
    notes?: string
  },
  ctx: ToolContext
) {
  const service = await prisma.service.findUnique({ where: { id: input.service_id } })
  if (!service) return { success: false, error: 'Service not found' }

  const [h, m] = input.time.split(':').map(Number)
  const startAt = new Date(`${input.date}T00:00:00`)
  startAt.setHours(h, m, 0, 0)
  const endAt = new Date(startAt.getTime() + service.durationMins * 60000)

  // Double-check availability
  const conflict = await prisma.appointment.findFirst({
    where: {
      doctorId: input.doctor_id,
      status: { notIn: ['CANCELLED', 'NO_SHOW'] },
      OR: [{ AND: [{ startAt: { lte: startAt } }, { endAt: { gt: startAt } }] },
           { AND: [{ startAt: { lt: endAt } }, { endAt: { gte: endAt } }] }],
    },
  })
  if (conflict) return { success: false, error: 'Time slot no longer available. Please choose a different time.' }

  const [patient, doctor] = await Promise.all([
    prisma.patient.findUnique({ where: { id: input.patient_id } }),
    prisma.doctor.findUnique({ where: { id: input.doctor_id }, include: { user: { select: { firstName: true, lastName: true } } } }),
  ])
  if (!patient || !doctor) return { success: false, error: 'Patient or doctor not found' }

  const appointment = await prisma.appointment.create({
    data: {
      patientId: input.patient_id,
      doctorId: input.doctor_id,
      serviceId: input.service_id,
      startAt,
      endAt,
      status: 'CONFIRMED',
      notes: input.notes,
    },
  })

  // CRM Automation (Part N) — a QUALIFIED lead matching this patient auto-converts.
  checkAndConvertLeadOnBooking(patient).catch((e: any) => console.error('[CrmAutomation] checkAndConvertLeadOnBooking failed:', e?.message))

  // Save memory
  await prisma.agentMemory.create({
    data: {
      patientId: input.patient_id,
      channel: ctx.channel,
      phoneNumber: ctx.phoneNumber,
      interactionType: 'INBOUND',
      summary: `Booked appointment for ${service.name} with Dr. ${doctor.user.firstName} ${doctor.user.lastName} on ${input.date} at ${input.time}`,
      outcome: 'BOOKED',
      agentMode: 'INBOUND',
    },
  })

  // Send confirmation notifications
  const confirmText = `✅ Appointment confirmed!\n\n📅 ${new Date(startAt).toLocaleDateString('en-UG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}\n⏰ ${input.time}\n👨‍⚕️ Dr. ${doctor.user.firstName} ${doctor.user.lastName}\n🦷 ${service.name}\n\nPlease arrive 10 minutes early. Code Clinic, Kiira Road, Kamwokya. Call us: 0205477000`

  if (patient.email) {
    sendEmail({
      to: patient.email,
      subject: `Appointment Confirmed — Code Clinic`,
      text: confirmText,
    }).catch(() => { /* non-blocking */ })
  }

  if (ctx.sendWhatsApp && ctx.channel === 'VOICE') {
    ctx.sendWhatsApp(patient.phone, confirmText).catch(() => { /* non-blocking */ })
  }

  // Always send a WhatsApp confirmation (see sendWhatsAppConfirmation above —
  // this is not an SMS send; SMS is a separate, currently-dormant channel)
  sendWhatsAppConfirmation(patient.phone, confirmText).catch(() => { /* non-blocking */ })

  return {
    success: true,
    appointment_id: appointment.id,
    confirmation_details: {
      date: input.date,
      time: input.time,
      doctor: `Dr. ${doctor.user.firstName} ${doctor.user.lastName}`,
      service: service.name,
      duration_minutes: service.durationMins,
    },
  }
}

async function handle_reschedule_appointment(
  input: { appointment_id: string; new_date: string; new_time: string },
  ctx: ToolContext
) {
  const appt = await prisma.appointment.findUnique({
    where: { id: input.appointment_id },
    include: {
      service: true,
      patient: true,
      doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
    },
  })
  if (!appt) return { success: false, error: 'Appointment not found' }

  const [h, m] = input.new_time.split(':').map(Number)
  const newStart = new Date(`${input.new_date}T00:00:00`)
  newStart.setHours(h, m, 0, 0)
  const newEnd = new Date(newStart.getTime() + appt.service.durationMins * 60000)

  // Check new slot is free
  const conflict = await prisma.appointment.findFirst({
    where: {
      doctorId: appt.doctorId,
      id: { not: input.appointment_id },
      status: { notIn: ['CANCELLED', 'NO_SHOW'] },
      OR: [{ AND: [{ startAt: { lte: newStart } }, { endAt: { gt: newStart } }] },
           { AND: [{ startAt: { lt: newEnd } }, { endAt: { gte: newEnd } }] }],
    },
  })
  if (conflict) return { success: false, error: 'New time slot is not available' }

  await prisma.appointment.update({
    where: { id: input.appointment_id },
    data: { startAt: newStart, endAt: newEnd, status: 'CONFIRMED' },
  })

  await prisma.agentMemory.create({
    data: {
      patientId: appt.patientId,
      channel: ctx.channel,
      phoneNumber: ctx.phoneNumber,
      interactionType: 'INBOUND',
      summary: `Rescheduled appointment to ${input.new_date} at ${input.new_time}`,
      outcome: 'RESCHEDULED',
      agentMode: 'INBOUND',
    },
  })

  return {
    success: true,
    new_date: input.new_date,
    new_time: input.new_time,
    service: appt.service.name,
    doctor: `Dr. ${appt.doctor.user.firstName} ${appt.doctor.user.lastName}`,
  }
}

async function handle_cancel_appointment(
  input: { appointment_id: string; reason?: string },
  ctx: ToolContext
) {
  const appt = await prisma.appointment.findUnique({
    where: { id: input.appointment_id },
    include: { patient: true, service: true, doctor: { include: { user: true } } },
  })
  if (!appt) return { success: false, error: 'Appointment not found' }

  await prisma.appointment.update({
    where: { id: input.appointment_id },
    data: { status: 'CANCELLED', notes: input.reason ? `Cancelled: ${input.reason}` : 'Cancelled via agent' },
  })

  await prisma.agentMemory.create({
    data: {
      patientId: appt.patientId,
      channel: ctx.channel,
      phoneNumber: ctx.phoneNumber,
      interactionType: 'INBOUND',
      summary: `Cancelled appointment for ${appt.service.name}. Reason: ${input.reason || 'Not provided'}`,
      outcome: 'CANCELLED',
      agentMode: 'INBOUND',
    },
  })

  return { success: true, message: 'Appointment cancelled successfully' }
}

async function handle_confirm_appointment(
  input: { appointment_id: string },
  ctx: ToolContext
) {
  const appt = await prisma.appointment.findUnique({
    where: { id: input.appointment_id },
    include: { patient: true, service: true, doctor: { include: { user: true } } },
  })
  if (!appt) return { success: false, error: 'Appointment not found' }

  await prisma.appointment.update({
    where: { id: input.appointment_id },
    data: { status: 'CONFIRMED' },
  })

  await prisma.agentMemory.create({
    data: {
      patientId: appt.patientId,
      channel: ctx.channel,
      phoneNumber: ctx.phoneNumber,
      interactionType: 'REMINDER',
      summary: `Patient confirmed attendance for ${appt.service.name} appointment`,
      outcome: 'CONFIRMED',
      agentMode: 'REMINDER',
    },
  })

  return { success: true, message: 'Appointment confirmed' }
}

async function handle_get_agent_memory(input: { patient_id: string }) {
  const memories = await prisma.agentMemory.findMany({
    where: { patientId: input.patient_id },
    orderBy: { createdAt: 'desc' },
    take: 10,
  })

  return memories.map(m => ({
    date: m.createdAt.toISOString().split('T')[0],
    channel: m.channel,
    type: m.interactionType,
    summary: m.summary,
    outcome: m.outcome,
    agent_mode: m.agentMode,
    days_ago: Math.floor((Date.now() - m.createdAt.getTime()) / 86400000),
  }))
}

async function handle_search_knowledge_base(input: { query: string }) {
  const results = await searchKnowledge(input.query, 3, 0.75)
  if (results.length === 0) return { found: false }
  return {
    found: true,
    results: results.map(r => ({
      title: r.title,
      content: r.content.slice(0, 800), // cap at 800 chars per chunk
      confidence: Math.round(r.similarity * 100),
    })),
  }
}

async function handle_create_patient(input: {
  full_name: string
  phone: string
  email?: string
  date_of_birth?: string
}) {
  const parts = input.full_name.trim().split(/\s+/)
  const firstName = parts[0]
  const lastName = parts.slice(1).join(' ') || 'Unknown'

  if (input.date_of_birth && !validPatientDob(input.date_of_birth)) return { success: false, message: 'A valid date of birth is required.' }
  const phone = normalizePhone(input.phone)
  const result = await prisma.$transaction(async tx => {
    await lockPatientPhone(tx, phone)
    const candidates = await patientPhoneCandidates(tx, phone)
    if (candidates.length) {
      if (candidates.length === 1 && candidates[0].isActive && samePatientName(candidates[0], { firstName, lastName })) {
        return { patient: candidates[0], created: false }
      }
      return null
    }
    const patient = await tx.patient.create({
      data: { firstName, lastName, phone, email: input.email, dob: input.date_of_birth ? new Date(input.date_of_birth) : undefined, isActive: true },
    })
    return { patient, created: true }
  })
  if (!result) return { success: false, message: 'Staff must verify patient identity before registration.' }
  const patient = result.patient

  return { success: true, patient_id: patient.id, message: result.created ? 'New patient profile created' : 'Patient already exists', is_new: result.created }
}

async function handle_escalate_to_human(
  input: { reason: string; urgency: 'LOW' | 'MEDIUM' | 'HIGH'; channel: 'VOICE' | 'WHATSAPP' },
  ctx: ToolContext,
  transcript?: string,
  whatsappThread?: any[]
) {
  const patient = await uniqueActivePatientForPhone(prisma, ctx.phoneNumber)

  // Dedup: an agentic tool-call loop can retry a transient failure and call
  // this tool twice for the same underlying concern. If this phone number
  // already has a PENDING escalation from the last 5 minutes, don't create a
  // second one (and don't re-notify staff who already have a live alert) —
  // scoped to this call site only, not a change to createEscalation's shared
  // behavior for its other existing callers.
  const recentPending = await prisma.escalation.findFirst({
    where: { phoneNumber: ctx.phoneNumber, status: 'PENDING', createdAt: { gte: new Date(Date.now() - 5 * 60 * 1000) } },
    select: { id: true },
  })
  if (recentPending) {
    return { escalated: true, message: 'Connecting you with our team now' }
  }

  // Routes through the same createEscalation() used by every other
  // escalation trigger (unified-agent.ts, whatsapp.service.ts,
  // booking.service.ts) instead of duplicating the Escalation-record +
  // staff-notification logic inline — this was the one call site missing
  // the OneSignal push half of the pairing (persistent Notification existed,
  // no sendPushToUser), so it's folded into the shared helper rather than
  // patched separately.
  await createEscalation({
    patientId:   patient?.id,
    phoneNumber: ctx.phoneNumber,
    channel:     input.channel,
    reason:      `[${input.urgency}] ${input.reason}`,
    transcript,
    whatsappThread,
  })

  return { escalated: true, message: 'Connecting you with our team now' }
}

async function handle_save_interaction_memory(input: {
  patient_id?: string
  channel: 'VOICE' | 'WHATSAPP'
  interaction_type: string
  summary: string
  outcome: string
  phone_number: string
  agent_mode: string
}) {
  await prisma.agentMemory.create({
    data: {
      patientId: input.patient_id,
      channel: input.channel,
      phoneNumber: input.phone_number,
      interactionType: input.interaction_type,
      summary: input.summary,
      outcome: input.outcome,
      agentMode: input.agent_mode,
    },
  })
  return { saved: true }
}

async function handle_get_knowledge_base_info() {
  // Return the seeded INBOUND agent prompt as general clinic info fallback
  const prompt = await prisma.agentPrompt.findFirst({ where: { type: 'INBOUND_BOOKING' } })
  return {
    clinic_name: 'Code Clinic',
    location: 'Kiira Road, Kamwokya, Kampala, Uganda',
    phone: '0205477000',
    founded: '2012',
    founder: 'Dr. Steven Mugabe',
    mission: 'Deliver a WOW dental experience while saving lives through oral-systemic health',
    payment_methods: 'MTN MoMo, Airtel Money, Cash, Bank Transfer, Visa/Mastercard',
    working_hours: 'Monday–Friday 8:00am–6:00pm, Saturday 9:00am–2:00pm',
    additional_info: prompt?.systemPrompt?.slice(0, 500),
  }
}

// ── TOOL DEFINITIONS (OpenAI function-calling format) ───────────
// Converted 1:1 from the former Anthropic tool schema (same name,
// description, and JSON-schema parameters) as part of the OpenAI provider
// cutover — no tool behaviour changed, only the schema wrapper shape.

export const AGENT_TOOLS = [
  {
    type: 'function' as const,
    name: 'get_patient_by_phone',
    description: 'ALWAYS call this first when a patient contacts us. Returns full patient profile including balance and upcoming appointments.',
    parameters: {
      type: 'object' as const,
      properties: {
        phone_number: { type: 'string', description: 'Phone number in Uganda format e.g. +256700123456 or 0700123456' },
      },
      required: ['phone_number'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_patient_appointments',
    description: 'Get all appointments for a patient. Call before discussing any appointment.',
    parameters: {
      type: 'object' as const,
      properties: { patient_id: { type: 'string' } },
      required: ['patient_id'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_doctor_availability',
    description: 'Check available time slots for a specific doctor on a specific date. Always call before suggesting or confirming any appointment time.',
    parameters: {
      type: 'object' as const,
      properties: {
        doctor_id: { type: 'string' },
        date: { type: 'string', description: 'Date in YYYY-MM-DD format' },
        duration_minutes: { type: 'number', description: 'Duration of the service in minutes' },
      },
      required: ['doctor_id', 'date', 'duration_minutes'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_all_doctors',
    description: 'Get list of all active doctors with working days and specialisations. Call before mentioning any doctor.',
    parameters: { type: 'object' as const, properties: {}, required: [], additionalProperties: false },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_doctors_available_today',
    description: "Call when a patient asks who is available today, who they can see, or which doctors have slots. Returns only doctors who are scheduled to work AND have free time that day — live from the database. Call this BEFORE asking which service the patient needs. You do NOT need a service name or duration to use this tool.",
    parameters: {
      type: 'object' as const,
      properties: {
        date: { type: 'string', description: 'Date in YYYY-MM-DD format. Omit to use today in Kampala time.' },
      },
      required: [],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_services',
    description: 'Get all available services with prices and durations. ALWAYS call before mentioning any price.',
    parameters: { type: 'object' as const, properties: {}, required: [], additionalProperties: false },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_patient_balance',
    description: 'Get outstanding balance for a patient. Call before discussing any payment.',
    parameters: {
      type: 'object' as const,
      properties: { patient_id: { type: 'string' } },
      required: ['patient_id'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'book_appointment',
    description: 'Book an appointment. ONLY call after patient has verbally confirmed ALL details (date, time, doctor, service).',
    parameters: {
      type: 'object' as const,
      properties: {
        patient_id: { type: 'string' },
        doctor_id: { type: 'string' },
        service_id: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD' },
        time: { type: 'string', description: 'HH:MM (24-hour)' },
        notes: { type: 'string', description: 'Optional notes' },
      },
      required: ['patient_id', 'doctor_id', 'service_id', 'date', 'time'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'reschedule_appointment',
    description: 'Reschedule an existing appointment. Only call after patient confirms new date and time.',
    parameters: {
      type: 'object' as const,
      properties: {
        appointment_id: { type: 'string' },
        new_date: { type: 'string', description: 'YYYY-MM-DD' },
        new_time: { type: 'string', description: 'HH:MM (24-hour)' },
      },
      required: ['appointment_id', 'new_date', 'new_time'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'cancel_appointment',
    description: 'Cancel an appointment. Only call after patient explicitly confirms cancellation.',
    parameters: {
      type: 'object' as const,
      properties: {
        appointment_id: { type: 'string' },
        reason: { type: 'string', description: 'Optional cancellation reason' },
      },
      required: ['appointment_id'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'confirm_appointment',
    description: 'Mark an appointment as confirmed when patient confirms they will attend.',
    parameters: {
      type: 'object' as const,
      properties: { appointment_id: { type: 'string' } },
      required: ['appointment_id'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_agent_memory',
    description: 'ALWAYS call this after get_patient_by_phone. Loads interaction history so you remember the patient across sessions.',
    parameters: {
      type: 'object' as const,
      properties: { patient_id: { type: 'string' } },
      required: ['patient_id'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'search_knowledge_base',
    description: 'Search the clinic knowledge base for answers to questions. Use before answering any FAQ. If confidence is low, escalate.',
    parameters: {
      type: 'object' as const,
      properties: { query: { type: 'string', description: 'The question to search for' } },
      required: ['query'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'create_patient',
    description: 'Create a new patient profile when they are not found in the system.',
    parameters: {
      type: 'object' as const,
      properties: {
        full_name: { type: 'string' },
        phone: { type: 'string' },
        email: { type: 'string' },
        date_of_birth: { type: 'string', description: 'YYYY-MM-DD' },
      },
      required: ['full_name', 'phone'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'escalate_to_human',
    description: 'IMMEDIATELY escalate when: cannot answer, patient is upset, request is outside scope, tool returns error, dental emergency, or anything uncertain.',
    parameters: {
      type: 'object' as const,
      properties: {
        reason: { type: 'string', description: 'Why are you escalating?' },
        urgency: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'] },
        channel: { type: 'string', enum: ['VOICE', 'WHATSAPP'] },
      },
      required: ['reason', 'urgency', 'channel'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'save_interaction_memory',
    description: 'Call at the END of every interaction to save what happened. This is mandatory — every interaction must be remembered.',
    parameters: {
      type: 'object' as const,
      properties: {
        patient_id: { type: 'string', description: 'Patient ID (optional if unknown caller)' },
        phone_number: { type: 'string' },
        channel: { type: 'string', enum: ['VOICE', 'WHATSAPP'] },
        interaction_type: { type: 'string', enum: ['INBOUND', 'REMINDER', 'FOLLOWUP', 'DEBT'] },
        summary: { type: 'string', description: '1-2 sentence summary of what happened' },
        outcome: { type: 'string', enum: ['BOOKED', 'RESCHEDULED', 'CANCELLED', 'CONFIRMED', 'ESCALATED', 'NO_ANSWER', 'CALLBACK_REQUESTED', 'COMPLETED', 'NO_ACTION'] },
        agent_mode: { type: 'string' },
      },
      required: ['phone_number', 'channel', 'interaction_type', 'summary', 'outcome', 'agent_mode'],
      additionalProperties: false,
    },
    strict: false,
  },
  {
    type: 'function' as const,
    name: 'get_knowledge_base_info',
    description: 'Get basic clinic information (location, hours, payment methods, contact). Call when patient asks general questions about the clinic.',
    parameters: { type: 'object' as const, properties: {}, required: [], additionalProperties: false },
    strict: false,
  },
]

// ── TOOL EXECUTOR ──────────────────────────────────────────────

export async function executeAgentTool(
  name: string,
  input: any,
  ctx: ToolContext,
  agentState?: { transcript?: string; whatsappThread?: any[] }
): Promise<any> {
  try {
    switch (name) {
      case 'get_patient_by_phone':       return await handle_get_patient_by_phone(input)
      case 'get_patient_appointments':   return await handle_get_patient_appointments(input)
      case 'get_doctor_availability':    return await handle_get_doctor_availability(input)
      case 'get_all_doctors':              return await handle_get_all_doctors()
      case 'get_doctors_available_today': return await handle_get_doctors_available_today(input)
      case 'get_services':               return await handle_get_services(ctx)
      case 'get_patient_balance':        return await handle_get_patient_balance(input)
      case 'book_appointment':           return await handle_book_appointment(input, ctx)
      case 'reschedule_appointment':     return await handle_reschedule_appointment(input, ctx)
      case 'cancel_appointment':         return await handle_cancel_appointment(input, ctx)
      case 'confirm_appointment':        return await handle_confirm_appointment(input, ctx)
      case 'get_agent_memory':           return await handle_get_agent_memory(input)
      case 'search_knowledge_base':      return await handle_search_knowledge_base(input)
      case 'create_patient':             return await handle_create_patient(input)
      case 'escalate_to_human':          return await handle_escalate_to_human(input, ctx, agentState?.transcript, agentState?.whatsappThread)
      case 'save_interaction_memory':    return await handle_save_interaction_memory({ ...input, phone_number: input.phone_number || ctx.phoneNumber })
      case 'get_knowledge_base_info':    return await handle_get_knowledge_base_info()
      default:                           return { error: `Unknown tool: ${name}` }
    }
  } catch (err: any) {
    console.error(`[AGENT TOOL ERROR] ${name}:`, err.message)
    return { error: `Tool execution failed: ${err.message}` }
  }
}
