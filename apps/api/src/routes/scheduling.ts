import { confirmationSchema } from '../utils/intelligent-treatment-scheduling'
import { getPilotSettings,savePilotSettings,getIntelligentReadiness,recordIntelligentReadiness,recommendIntelligentSlots,validateIntelligentBooking,lockIntelligentSchedule,readPilotConfig,pilotCapacity,IntelligentSchedulingError,isStage6GuardError } from '../services/intelligent-treatment-scheduling.service'
import { reconcileSchedulingTask } from '../services/treatment-scheduling-task.service'
import { patientPhoneCandidates, samePatientName } from '../utils/patient-integrity'
import { treatmentBookingEligibility, treatmentVisitSummary } from '../utils/treatment-booking'
import { requiresHistoricalTreatmentReview } from '../utils/treatment-followup'
import { Router } from 'express'
import { z } from 'zod'
import type { PrismaClient } from '@prisma/client'
import multer from 'multer'
import * as XLSX from 'xlsx'
import { requireAuth } from '../middleware/auth'
import { clinicalStaff, adminOnly, adminAndReceptionist } from '../middleware/rbac'
import { validate } from '../middleware/validate'
import { auditLog } from '../middleware/audit'
import { formatPatientId } from '../lib/utils'
import { normalizePhone, phoneVariants } from '../utils/phone'
import { syncAppointmentToGCal } from '../services/gcal'
import { sendAppointmentNotification } from '../ai-suite/notifications/notification.service'
import { sendWhatsAppMessage, sendWhatsAppTemplate } from '../ai-suite/whatsapp/whatsapp.service'
import { getGreetingName, toProper } from '../utils/nameHelper'
import { prisma } from '../lib/prisma'
import { isValidKampalaCalendarDate } from '../utils/practice-kampala-date'
import { summarizeBookedIntervals } from '../utils/practice-appointment-metrics'
import { availableMinutes, configuredShift, kampalaClockInstant } from '../utils/practice-capacity-metrics'
import { logAudit } from '../services/audit.service'
import { noShowAllowed, stageTimestampUpdates } from '../services/practice-intelligence/lifecycle'

// Statuses that no longer occupy a dentist's time.
const LIVE_BOOKING_EXCLUDED_STATUSES = ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'] as const
import { appointmentVisibleToUser, authenticatedDoctorId } from '../lib/doctor-access'
import { deleteAppointmentPermanently } from '../services/appointment-delete.service'
import { recordVisitFlag } from '../crm-automation/patient-tags.service'
import { notifyWaitlistForOpenSlot, notifyReceptionIfWaitlistUnfilled } from '../crm-automation/waitlist.service'
import { scheduleReviewRequest } from '../crm-automation/review-request.service'
import { checkAndConvertLeadOnBooking } from '../crm-automation/lead-patient-link.service'
import { exitActiveEnrollments } from '../crm-automation/automation-events.service'
import { sendPushToUser } from '../services/push.service'
import { PATIENT_RECALL_CONFLICT_GROUP } from '../crm-automation/sequence-groups'

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })

const STAFF_NUMBER = process.env.STAFF_WHATSAPP_NUMBER || '+256394836298'

// Reception operational alert — a patient is ready for checkout. Exported
// (like notifyDoctorAssigned in pipeline.ts) for direct unit testing rather
// than only through the full PATCH /appointments/:id/status route request.
// SESSION_COMPLETE/CHECKOUT/READY_CHECKOUT can each independently reach this
// as an appointment moves through the checkout funnel; the unread-
// notification dedup below collapses repeated transitions into one live
// alert per appointment instead of re-pushing for each status hop.
export async function notifyReceptionOfCheckout(appointmentId: string, patientFullName: string): Promise<void> {
  const receptionists = await prisma.user.findMany({ where: { role: 'RECEPTIONIST', isActive: true } })
  const title = 'Patient Ready for Checkout'
  const body = `${patientFullName} is ready for checkout.`
  // Push body stays generic — no patient name on a lock-screen popup.
  const pushBody = 'A patient is ready for checkout — tap to review.'
  const href = `/receptionist/appointments?apptId=${encodeURIComponent(appointmentId)}`

  await Promise.all(receptionists.map(async (r) => {
    const existing = await prisma.notification.findFirst({
      where: { userId: r.id, href, title, isRead: false },
      select: { id: true },
    })
    if (existing) return

    await prisma.notification.create({
      data: { userId: r.id, type: 'APPOINTMENT', title, body, href, isRead: false },
    })
    sendPushToUser(r.id, { title, body: pushBody, url: href }).catch(() => {})
  }))
}

async function notifyStaff(
  prismaClient: PrismaClient,
  type: 'booked' | 'rescheduled' | 'cancelled',
  appt: { id: string; patient: { firstName: string; lastName: string }; service: { name: string }; doctor: { user: { firstName: string; lastName: string } }; startAt: Date },
) {
  const p    = appt.patient
  const doc  = `Dr. ${appt.doctor.user.firstName} ${appt.doctor.user.lastName}`
  const svc  = appt.service.name
  const date = appt.startAt.toLocaleDateString('en-UG', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Africa/Nairobi' })
  const time = appt.startAt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'Africa/Nairobi' }).toLowerCase()
  const name = `${toProper(p.firstName)} ${toProper(p.lastName)}`.trim()

  let waMsg = '', notifTitle = '', notifBody = ''
  if (type === 'booked') {
    waMsg       = `📋 New booking: ${name} — ${svc} on ${date} at ${time} with ${doc}`
    notifTitle  = 'New Appointment Booked'
    notifBody   = `${name} — ${svc} on ${date} at ${time} with ${doc}`
  } else if (type === 'rescheduled') {
    waMsg       = `🔄 Rescheduled: ${name} — new time ${date} at ${time}`
    notifTitle  = 'Appointment Rescheduled'
    notifBody   = `${name} rescheduled to ${date} at ${time} with ${doc}`
  } else {
    waMsg       = `❌ Cancelled: ${name} — ${svc} on ${date}`
    notifTitle  = 'Appointment Cancelled'
    notifBody   = `${name}'s ${svc} on ${date} was cancelled`
  }

  // In-app notifications to all receptionists and admins
  try {
    const staff = await prismaClient.user.findMany({ where: { role: { in: ['RECEPTIONIST', 'ADMIN'] }, isActive: true } })
    await Promise.all(staff.map(u => prismaClient.notification.create({
      data: { userId: u.id, type: 'APPOINTMENT', title: notifTitle, body: notifBody, href: '/receptionist/appointments' },
    })))
  } catch (e: any) { console.warn('[Staff notif] in-app failed:', e.message) }

  // WhatsApp to clinic main number — template preferred, freeform fallback on failure
  const bookingTemplate = process.env.WA_TEMPLATE_STAFF_BOOKING_NAME
  if (bookingTemplate) {
    const typeLabel = type === 'booked' ? 'New booking' : type === 'rescheduled' ? 'Rescheduled' : 'Cancelled'
    const details = type === 'booked'
      ? `${name} — ${svc} on ${date} at ${time} with ${doc}`
      : type === 'rescheduled'
      ? `${name} — new time ${date} at ${time}`
      : `${name} — ${svc} on ${date}`
    sendWhatsAppTemplate(STAFF_NUMBER, bookingTemplate, [typeLabel, details])
      .catch(() => sendWhatsAppMessage(STAFF_NUMBER, waMsg).catch(() => {}))
  } else {
    sendWhatsAppMessage(STAFF_NUMBER, waMsg).catch(() => {})
  }
}

const router = Router()

// ─── Calendar (day) ─────────────────────────────────────────────────────────
// GET /scheduling/calendar?date=YYYY-MM-DD
router.get('/calendar', requireAuth, async (req, res) => {
  const dateStr = (req.query.date as string) || new Date().toISOString().slice(0, 10)
  const date    = new Date(dateStr + 'T00:00:00+03:00')
  const nextDay = new Date(dateStr + 'T23:59:59+03:00')

  const scopedDoctorId = await authenticatedDoctorId(prisma, req.user!)
  if (req.user!.role === 'DOCTOR' && !scopedDoctorId) {
    res.status(404).json({ error: 'Doctor record not found' }); return
  }
  const doctorWhere = scopedDoctorId ? { id: scopedDoctorId, isActive: true } : { isActive: true }
  const appointmentWhere = { startAt: { gte: date, lte: nextDay }, ...(scopedDoctorId ? { doctorId: scopedDoctorId } : {}) }
  const blockedWhere = { startAt: { gte: date, lte: nextDay }, ...(scopedDoctorId ? { doctorId: scopedDoctorId } : {}) }

  const [appointments, blockedTimes, doctors] = await Promise.all([
    prisma.appointment.findMany({
      where: appointmentWhere,
      include: {
        patient: { select: { id: true, firstName: true, lastName: true, phone: true, avatarR2Key: true } },
        doctor:  { include: { user: { select: { id: true, firstName: true, lastName: true, avatarR2Key: true } } } },
        service: { select: { id: true, name: true, colour: true, durationMins: true, priceUGX: true } },
      },
      orderBy: { startAt: 'asc' },
    }),
    prisma.blockedTime.findMany({
      where: blockedWhere,
      include: { doctor: { include: { user: { select: { firstName: true, lastName: true } } } } },
    }),
    prisma.doctor.findMany({
      where: doctorWhere,
      include: { user: { select: { id: true, firstName: true, lastName: true, avatarR2Key: true } } },
      orderBy: { user: { firstName: 'asc' } },
    }),
  ])

  const calendar = doctors.map((doctor) => ({
    doctor: {
      id: doctor.id, userId: doctor.userId,
      firstName: doctor.user.firstName, lastName: doctor.user.lastName,
      colour: doctor.colour, specialisation: doctor.specialisation,
      workingHours: doctor.workingHours,
    },
    appointments: appointments
      .filter((a) => a.doctorId === doctor.id)
      .map((a) => ({ ...a, service: { ...a.service, priceUGX: Number(a.service.priceUGX) } })),
    blockedTimes: blockedTimes.filter((b) => b.doctorId === doctor.id),
  }))

  res.json({ date: dateStr, calendar })
})

// ─── Appointments list (range) ────────────────────────────────────────────────
// GET /scheduling/appointments?startDate=&endDate=&doctorId=&status=&patientId=&search=&page=&limit=
// Shared where-clause builder — reused by the list, status-counts, and export
// paths so filters can never silently drift apart between them.
function buildAppointmentWhere(req: any): any {
  const startDate = (req.query.startDate as string) || new Date().toISOString().slice(0, 10)
  const endDate   = (req.query.endDate as string)   || startDate
  const doctorId  = req.query.doctorId  as string | undefined
  const status    = req.query.status    as string | undefined
  const patientId = req.query.patientId as string | undefined
  const search    = (req.query.search   as string)?.trim() || undefined

  const start = startDate.includes('T') ? new Date(startDate) : new Date(startDate + 'T00:00:00+03:00')
  const end   = endDate.includes('T')   ? new Date(endDate)   : new Date(endDate   + 'T23:59:59+03:00')

  const where: any = { startAt: { gte: start, lte: end } }
  // Doctors see only their own appointments
  if (req.user!.role === 'DOCTOR' && req.user!.doctorId) {
    where.doctorId = req.user!.doctorId
  } else if (doctorId) {
    where.doctorId = doctorId
  }
  // Comma-separated status list (e.g. "CANCELLED,CANCELLED_RESCHEDULED") is
  // additive — a single value behaves exactly as before.
  if (status) {
    const statuses = status.split(',').map(s => s.trim()).filter(Boolean)
    where.status = statuses.length > 1 ? { in: statuses } : statuses[0]
  }
  if (patientId) where.patientId = patientId
  if (search) {
    where.patient = {
      OR: [
        { firstName: { contains: search, mode: 'insensitive' } },
        { lastName:  { contains: search, mode: 'insensitive' } },
        { phone:     { contains: search } },
      ],
    }
  }
  return where
}

router.get('/appointments', requireAuth, async (req, res) => {
  const where = buildAppointmentWhere(req)
  const page  = Math.max(1, parseInt((req.query.page  as string) || '1'))
  const limit = Math.max(0, parseInt((req.query.limit as string) || '0'))
  // Optional, additive — existing callers that never pass `sort` keep the
  // exact previous behaviour (desc when paginated, asc when not).
  const sortParam = (req.query.sort as string)?.toLowerCase()
  const sort: 'asc' | 'desc' = sortParam === 'asc' ? 'asc' : sortParam === 'desc' ? 'desc' : (limit > 0 ? 'desc' : 'asc')

  const includeSpec = {
    patient: { select: { id: true, firstName: true, lastName: true, phone: true } },
    doctor:  { include: { user: { select: { id: true, firstName: true, lastName: true } } } },
    service: { select: { id: true, name: true, colour: true, durationMins: true, priceUGX: true } },
  }
  const mapPrice = (a: any) => ({ ...a, service: { ...a.service, priceUGX: Number(a.service.priceUGX) } })

  if (limit > 0) {
    const [rows, total] = await Promise.all([
      prisma.appointment.findMany({
        where,
        include: includeSpec,
        orderBy: { startAt: sort },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.appointment.count({ where }),
    ])
    res.json({ appointments: rows.map(mapPrice), total, page, limit })
  } else {
    const appointments = await prisma.appointment.findMany({ where, include: includeSpec, orderBy: { startAt: sort } })
    res.json(appointments.map(mapPrice))
  }
})

// GET /scheduling/appointments/status-counts — real counts per operational
// status bucket for the current filter set (date range/doctor/search), so
// the Admin Appointments status navigation never shows fabricated numbers.
// Additive endpoint — does not affect any existing caller.
router.get('/appointments/status-counts', requireAuth, async (req, res) => {
  // Re-read filters WITHOUT the status param itself — status-counts always
  // reports counts across all statuses for the other active filters.
  const reqNoStatus = { ...req, query: { ...req.query, status: undefined } }
  const where = buildAppointmentWhere(reqNoStatus)

  const BUCKETS: Record<string, string[]> = {
    CONFIRMED:   ['CONFIRMED'],
    PENDING:     ['PENDING'],
    NO_SHOW:     ['NO_SHOW'],
    CANCELLED:   ['CANCELLED', 'CANCELLED_RESCHEDULED'],
    RESCHEDULED: ['RESCHEDULED'],
    COMPLETED:   ['COMPLETED'],
  }

  const [all, ...bucketCounts] = await Promise.all([
    prisma.appointment.count({ where }),
    ...Object.values(BUCKETS).map(statuses => prisma.appointment.count({ where: { ...where, status: { in: statuses } } })),
  ])

  const counts: Record<string, number> = { ALL: all }
  Object.keys(BUCKETS).forEach((key, i) => { counts[key] = bucketCounts[i] })
  res.json(counts)
})

// ─── Single appointment ───────────────────────────────────────────────────────
router.get('/appointments/:id', requireAuth, async (req, res) => {
  if (!(await appointmentVisibleToUser(prisma, req.user!, req.params.id))) {
    res.status(404).json({ error: 'Appointment not found' }); return
  }
  const appt = await prisma.appointment.findUnique({
    where: { id: req.params.id },
    include: {
      patient: true,
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: true,
    },
  })
  if (!appt) { res.status(404).json({ error: 'Appointment not found' }); return }
  res.json({
    ...appt,
    patient: { ...appt.patient, patientId: formatPatientId(appt.patient.patientNumber) },
    service: { ...appt.service, priceUGX: Number(appt.service.priceUGX) },
  })
})

// ─── Create appointment ───────────────────────────────────────────────────────
const createApptSchema = z.object({
  patientId: z.string().uuid(),
  doctorId:  z.string().uuid(),
  serviceId: z.string().uuid(),
  startAt:   z.string().datetime(),
  endAt:     z.string().datetime().optional(),   // client-selected duration; use when provided
  notes:     z.string().optional(),
  treatmentPlanId: z.string().cuid().optional(),
  treatmentCoordination: z.boolean().optional(),
  additionalVisit: z.boolean().optional(),       // treatment mode only: staff confirm another visit in the sequence
  notify:    z.boolean().optional(),             // staff toggle — defaults to true (send) when omitted
  allowOverlap: z.boolean().optional(),          // explicit staff override, e.g. an emergency walk-in
  intelligent: confirmationSchema.optional(),
})

function intelligentFailure(res:import('express').Response,error:unknown):boolean{
  if(error instanceof IntelligentSchedulingError){res.status(error.status).json({code:'INTELLIGENT_SCHEDULING',error:error.message});return true}
  if(isStage6GuardError(error)){res.status(409).json({code:'STAGE6_RESOURCE_CONFLICT',error:'This appointment conflicts with a verified resource reservation, or is already allocated. Cancel and rebook a verified slot if needed.'});return true}
  return false
}
router.get('/intelligent/config',requireAuth,async(req,res)=>{
 try{res.setHeader('Cache-Control','no-store');res.json(await getPilotSettings(req.user!))}catch(e){if(!intelligentFailure(res,e))res.status(500).json({error:'Unable to load pilot configuration'})}
})
router.put('/intelligent/config',requireAuth,async(req,res)=>{
 try{const saved=await savePilotSettings(req.user!,req.body);await logAudit({userId:req.user!.id,actionType:'UPDATE',entityType:'SCHEDULING_CONFIG',entityId:'treatment_intelligent_scheduling_v1',entityName:'Intelligent scheduling configuration',req});res.json(saved)}catch(e){if(!intelligentFailure(res,e))res.status(500).json({error:'Unable to save pilot configuration'})}
})
router.get('/intelligent/capacity',requireAuth,async(req,res)=>{
 try{res.setHeader('Cache-Control','no-store');res.json(await pilotCapacity(req.user!,req.query))}catch(e){if(!intelligentFailure(res,e))res.status(500).json({error:'Unable to load configured chair capacity'})}
})
router.get('/intelligent/:planId/readiness',requireAuth,async(req,res)=>{
 try{res.setHeader('Cache-Control','no-store');res.json(await getIntelligentReadiness(req.user!,req.params.planId))}catch(e){if(!intelligentFailure(res,e))res.status(500).json({error:'Unable to load clinical readiness'})}
})
router.post('/intelligent/:planId/readiness',requireAuth,async(req,res)=>{
 try{res.json(await recordIntelligentReadiness(req.user!,req.params.planId,req.body))}catch(e){if(!intelligentFailure(res,e))res.status(500).json({error:'Unable to record clinical readiness'})}
})
router.get('/intelligent/:planId/recommendations',requireAuth,async(req,res)=>{
 try{res.setHeader('Cache-Control','no-store');res.json(await recommendIntelligentSlots(req.user!,req.params.planId,req.query))}catch(e){if(!intelligentFailure(res,e))res.status(500).json({error:'Unable to recommend available slots'})}
})

router.post('/appointments', requireAuth, clinicalStaff, validate(createApptSchema), auditLog('appointments'), async (req, res) => {
  try {
  if(req.body.intelligent && req.body.treatmentCoordination !== true){res.status(400).json({error:'Verified slots require treatment coordination'});return}
  const { patientId, serviceId, startAt, endAt: endAtStr, notes, notify, treatmentPlanId } = req.body
  let { doctorId } = req.body
  if (req.user!.role === 'DOCTOR') {
    doctorId = await authenticatedDoctorId(prisma, req.user!)
    if (!doctorId) { res.status(404).json({ error: 'Doctor record not found' }); return }
  }

  const linkedPatient = await prisma.patient.findUnique({ where: { id: patientId }, select: { isActive: true } })
  if (!linkedPatient?.isActive) { res.status(409).json({ error: 'Select an active verified patient before booking' }); return }

  const service = await prisma.service.findUnique({ where: { id: serviceId } })
  if (!service) { res.status(404).json({ error: 'Service not found' }); return }

  if (req.body.treatmentCoordination === true) {
    if (!treatmentPlanId) { res.status(400).json({ error: 'Treatment plan required' }); return }
    if (!['ADMIN', 'DOCTOR', 'RECEPTIONIST'].includes(req.user!.role)) { res.status(403).json({ error: 'Access denied' }); return }
    if (req.user!.role === 'RECEPTIONIST') {
      try { if (JSON.parse(req.user!.permissions || '{}')?.treatmentPipeline === false) { res.status(403).json({ error: 'Access denied' }); return } }
      catch { res.status(403).json({ error: 'Access denied' }); return }
    }
  }

  // A treatment link is optional, but when supplied it must belong to this
  // patient. Never infer a link from "same patient" or service name.
  if (treatmentPlanId) {
    const plan = await prisma.treatmentPlan.findFirst({ where: { id: treatmentPlanId, patientId }, select: { id: true } })
    if (!plan) { res.status(400).json({ error: 'Treatment plan does not belong to this patient' }); return }
  }

  const start = new Date(startAt)
  // Use the client-supplied endAt (user's duration choice) when present;
  // fall back to the service default only when endAt is absent.
  const end = endAtStr
    ? new Date(endAtStr)
    : new Date(start.getTime() + service.durationMins * 60_000)

  if (req.body.treatmentCoordination === true && (end <= start || start <= new Date())) { res.status(400).json({ error: 'Select a valid future appointment interval' }); return }

  const blocked = await prisma.blockedTime.findFirst({
    where: { doctorId, startAt: { lt: end }, endAt: { gt: start } },
  })
  if (blocked) { res.status(409).json({ error: 'Doctor is unavailable during this time', reason: blocked.reason }); return }

  // Booking Settings' conflict checking previously applied only to
  // rescheduling. New bookings now follow the same rule; staff can still
  // double-book deliberately (e.g. an emergency) with an explicit override.
  let overlapOverrideOf: string | null = null
  const overlapSetting = await prisma.appSetting.findUnique({ where: { key: 'allow_overlapping_appointments' } })
  if (overlapSetting?.value !== 'true') {
    const conflict = await prisma.appointment.findFirst({
      where: { doctorId, status: { notIn: [...LIVE_BOOKING_EXCLUDED_STATUSES] }, startAt: { lt: end }, endAt: { gt: start } },
      select: { id: true, startAt: true, endAt: true },
    })
    if (conflict && req.body.allowOverlap !== true) {
      res.status(409).json({ error: 'This dentist already has a booking at this time', code: 'DOCTOR_CONFLICT', conflictId: conflict.id }); return
    }
    overlapOverrideOf = conflict?.id ?? null
  }

  const createArgs = {
    data: { patientId, doctorId, serviceId, startAt: start, endAt: end, notes, createdById: req.user!.id, treatmentPlanId: treatmentPlanId || null },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true, phone: true } },
      doctor:  { include: { user: { select: { firstName: true, lastName: true, email: true } } } },
      service: true,
    },
  }
  let appointment: Awaited<ReturnType<typeof prisma.appointment.create<typeof createArgs>>>
  if (req.body.treatmentCoordination === true) {
    // Treatment-coordination mode only; ordinary calendar bookings below are unchanged.
    const result = await prisma.$transaction(async tx => {
      // Serialize coordination bookings for the same procedure, then recheck
      // everything after the lock so two staff members cannot double-book it.
      await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${treatmentPlanId} FOR UPDATE`
      const plan = await tx.treatmentPlan.findFirst({ where: { id: treatmentPlanId, patientId } })
      if (!plan) return { error: 'TREATMENT_NOT_FOUND' as const }
      if (req.user!.role === 'DOCTOR' && plan.doctorId !== doctorId) return { error: 'TREATMENT_NOT_FOUND' as const }
      const historical = await requiresHistoricalTreatmentReview(tx, plan)
      const eligibility = treatmentBookingEligibility(plan, historical)
      if (eligibility !== 'eligible') return { error: 'TREATMENT_NOT_ELIGIBLE' as const, eligibility }
      if (!plan.doctorId) return { error: 'TREATMENT_DENTIST_REQUIRED' as const }
      if (plan.serviceId && plan.serviceId !== serviceId) return { error: 'TREATMENT_SERVICE_MISMATCH' as const }
      const linked = await tx.appointment.findMany({
        where: { treatmentPlanId: plan.id },
        select: { id: true, status: true, startAt: true, endAt: true },
      })
      const live = linked.filter(a => !(LIVE_BOOKING_EXCLUDED_STATUSES as readonly string[]).includes(a.status))
      if (live.some(a => a.startAt < end && a.endAt > start)) return { error: 'TREATMENT_DUPLICATE_SLOT' as const }
      const visits = treatmentVisitSummary(linked)
      if ((visits.upcoming.length || visits.unrecordedCount) && req.body.additionalVisit !== true) {
        return { error: 'TREATMENT_ALREADY_SCHEDULED' as const, upcoming: visits.upcoming.length, unrecorded: visits.unrecordedCount }
      }
      await lockIntelligentSchedule(tx)
      const allocation=await validateIntelligentBooking(tx,req.user!,{planId:plan.id,patientId,doctorId,serviceId,start,end,confirmation:req.body.intelligent,allowOverlap:req.body.allowOverlap,additionalVisit:req.body.additionalVisit})
      const booked = await tx.appointment.create({...createArgs,data:{...createArgs.data,...(allocation??{})}})
      await tx.treatmentFollowUpEvent.create({ data: {
        treatmentPlanId: plan.id, actorId: req.user!.id, eventType: 'TREATMENT_APPOINTMENT_BOOKED',
        newValues: {
          appointmentId: booked.id, startAt: start.toISOString(), endAt: end.toISOString(), doctorId, serviceId,
          visitNumber: visits.attendedCount + visits.upcoming.length + visits.unrecordedCount + 1,
          additionalVisit: req.body.additionalVisit === true,
          ...(allocation ? {intelligentAllocation: allocation.schedulingResourceIds, ...allocation.schedulingEvidence} : {}),
        },
      } })
      await reconcileSchedulingTask(tx, plan.id, req.user!.id)
      return { booked }
    })
    if (!result.booked) {
      const code = result.error!
      const messages: Record<string, string> = {
        TREATMENT_NOT_FOUND: 'Treatment procedure not found for this patient',
        TREATMENT_NOT_ELIGIBLE: 'Only an accepted, clinically cleared procedure can be booked. Clarify partial acceptance or complete the dentist review first.',
        TREATMENT_DENTIST_REQUIRED: 'Record the presenting dentist before booking this procedure',
        TREATMENT_SERVICE_MISMATCH: 'Book this procedure with its planned service',
        TREATMENT_DUPLICATE_SLOT: 'This procedure is already booked at an overlapping time',
        TREATMENT_ALREADY_SCHEDULED: 'This procedure already has a booked or unrecorded visit. Confirm that this is an additional visit in the treatment sequence.',
      }
      res.status(code === 'TREATMENT_NOT_FOUND' ? 404 : 409).json({ ...result, code, error: messages[code] }); return
    }
    appointment = result.booked
  } else if (treatmentPlanId) {
    // Legacy bookings may already carry an explicit treatment plan link.
    // Coordinate those with the same lock; otherwise a regular booking and
    // a Stage 2 booking/reschedule could reserve the same procedure together.
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${treatmentPlanId} FOR UPDATE`
      const currentPlan = await tx.treatmentPlan.findFirst({ where: { id: treatmentPlanId, patientId }, select: { id: true, serviceId: true } })
      if (!currentPlan) return { error: 'TREATMENT_NOT_FOUND' as const }
      const conflict = await tx.appointment.findFirst({
        where: { treatmentPlanId, status: { notIn: [...LIVE_BOOKING_EXCLUDED_STATUSES] }, startAt: { lt: end }, endAt: { gt: start } },
        select: { id: true },
      })
      if (conflict) return { error: 'TREATMENT_DUPLICATE_SLOT' as const }
      await lockIntelligentSchedule(tx)
      const {config}=await readPilotConfig(tx)
      if(config.profiles.some(p=>p.serviceId===serviceId||p.serviceId===currentPlan.serviceId)) throw new IntelligentSchedulingError(409,'Use the treatment scheduling worklist for a verified pilot booking.')
      const booked = await tx.appointment.create(createArgs)
      await reconcileSchedulingTask(tx, currentPlan.id, req.user!.id)
      return { booked }
    })
    if (!result.booked) {
      res.status(409).json({
        code: result.error,
        error: result.error === 'TREATMENT_DUPLICATE_SLOT' ? 'This procedure already has an appointment at an overlapping time.' : 'Treatment procedure is no longer available for this patient',
      }); return
    }
    appointment = result.booked
  } else {
    appointment = await prisma.appointment.create(createArgs)
  }

  // Auto-sync to Google Calendar (fire-and-forget)
  syncAppointmentToGCal(appointment).catch(() => {})

  // WhatsApp booking confirmation to patient (fire-and-forget)
  sendAppointmentNotification(appointment.id, 'booked', notify !== false).catch(() => {})

  // Staff notifications (fire-and-forget)
  notifyStaff(prisma, 'booked', appointment).catch(() => {})

  // CRM Automation (Part N) — a QUALIFIED lead matching this patient auto-converts.
  checkAndConvertLeadOnBooking(appointment.patient).catch((e: any) => console.error('[CrmAutomation] checkAndConvertLeadOnBooking failed:', e?.message))

  // CRM Automation (Part D) — booking any appointment means the recall
  // reminder sequence has done its job; stop it specifically (not any
  // unrelated active enrollment, e.g. a separate treatment-follow-up one).
  exitActiveEnrollments('PATIENT', patientId, 'EXITED_BOOKED', 'appointment_booked', { conflictGroup: PATIENT_RECALL_CONFLICT_GROUP })
    .catch((e: any) => console.error('[CrmAutomation] exitActiveEnrollments(recall, booked) failed:', e?.message))

  logAudit({ userId: req.user!.id, actionType: 'CREATE', entityType: 'APPOINTMENT', entityId: appointment.id, entityName: `${appointment.patient.firstName} ${appointment.patient.lastName} — ${appointment.service.name}`, req })
  if (overlapOverrideOf) {
    logAudit({ userId: req.user!.id, actionType: 'CREATE', entityType: 'APPOINTMENT', entityId: appointment.id, entityName: 'Overlapping booking approved by staff', notes: `Overlaps appointment ${overlapOverrideOf}`, severity: 'WARNING', req })
  }
  res.status(201).json({ ...appointment, service: { ...appointment.service, priceUGX: Number(appointment.service.priceUGX) } })
  } catch(e) { if(!intelligentFailure(res,e)) { console.error('[Scheduling] appointment creation failed',(e as Error)?.message); res.status(500).json({error:'Unable to create appointment'}) } }
})

// ─── Reschedule / update appointment ─────────────────────────────────────────
const rescheduleSchema = z.object({
  startAt:     z.string().datetime().optional(),
  scheduledAt: z.string().datetime().optional(),
  endAt:       z.string().datetime().optional(),
  doctorId:    z.string().uuid().optional(),
  serviceId:   z.string().uuid().optional(),
  notes:       z.string().optional(),
  status:      z.string().optional(),
  notify:      z.boolean().optional(),             // staff toggle — defaults to true (send) when omitted
  reason:      z.string().max(500).optional(),
})

const PATCH_VALID_STATUSES = [
  'PENDING', 'CONFIRMED',
  'ARRIVED', 'WAITING', 'IN_OPERATORY', 'WITH_PROVIDER', 'SESSION_COMPLETE', 'CHECKOUT', 'DEPARTED',
  'CHECKED_IN', 'IN_CHAIR', 'READY_CHECKOUT', 'COMPLETED',
  'CANCELLED', 'NO_SHOW', 'RESCHEDULED',
]

router.patch('/appointments/:id', requireAuth, clinicalStaff, validate(rescheduleSchema), auditLog('appointments'), async (req, res) => {
  try {
  const existing = await prisma.appointment.findUnique({ where: { id: req.params.id }, include: { service: true } })
  if (!existing) { res.status(404).json({ error: 'Appointment not found' }); return }
  if (!(await appointmentVisibleToUser(prisma, req.user!, existing.id))) {
    res.status(404).json({ error: 'Appointment not found' }); return
  }
  if (req.user!.role === 'DOCTOR' && req.body.doctorId && req.body.doctorId !== existing.doctorId) {
    res.status(403).json({ error: 'Doctors cannot reassign appointments' }); return
  }

  if (req.body.status && !PATCH_VALID_STATUSES.includes(req.body.status)) {
    res.status(400).json({ error: 'Invalid status' }); return
  }
  if (req.body.status === 'NO_SHOW' && existing.status !== 'NO_SHOW') {
    const check = noShowAllowed(existing)
    if (!check.allowed) { res.status(409).json({ error: check.reason, code: 'NO_SHOW_TOO_EARLY' }); return }
  }

  const serviceId = req.body.serviceId || existing.serviceId
  const doctorId  = req.body.doctorId  || existing.doctorId

  const service = await prisma.service.findUnique({ where: { id: serviceId } })
  if (!service) { res.status(404).json({ error: 'Service not found' }); return }

  const rawStart = req.body.startAt || req.body.scheduledAt
  let start = existing.startAt
  let end   = existing.endAt
  if (rawStart) {
    start = new Date(rawStart)
    // Honour an explicit endAt (custom duration) when provided; otherwise fall back to service default
    end   = req.body.endAt
      ? new Date(req.body.endAt)
      : new Date(start.getTime() + service.durationMins * 60_000)

    const overlapSetting = await prisma.appSetting.findUnique({ where: { key: 'allow_overlapping_appointments' } })
    if (overlapSetting?.value !== 'true') {
      const conflict = await prisma.appointment.findFirst({
        where: {
          id: { not: req.params.id },
          doctorId, status: { notIn: [...LIVE_BOOKING_EXCLUDED_STATUSES] },
          startAt: { lt: end }, endAt: { gt: start },
        },
      })
      if (conflict) { res.status(409).json({ error: 'Time slot conflict — doctor already booked' }); return }
    }
  } else if (req.body.endAt) {
    // Drag-to-resize: only endAt changed, enforce 10-minute minimum
    const newEnd = new Date(req.body.endAt)
    const minEnd = new Date(start.getTime() + 10 * 60_000)
    end = newEnd < minEnd ? minEnd : newEnd
  }

  const updateArgs = {
    where: { id: req.params.id },
    data: {
      startAt: start, endAt: end,
      doctorId, serviceId,
      notes: req.body.notes !== undefined ? req.body.notes : existing.notes,
      ...(req.body.status ? { status: req.body.status } : {}),
    },
    include: {
      patient: { select: { id: true, firstName: true, lastName: true, phone: true } },
      doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      service: true,
    },
  }

  // A calendar drag or resize of a linked treatment visit must use the
  // same procedure lock as Stage 2 booking. The general calendar's
  // clinician overlap setting cannot permit one procedure to occupy
  // two appointments at once, including across different dentists.
  const linkedPlanId = existing.treatmentPlanId
  const effectiveStatus = req.body.status ?? existing.status
  const changesBooking = !!rawStart || req.body.endAt !== undefined ||
    doctorId !== existing.doctorId || serviceId !== existing.serviceId ||
    ((LIVE_BOOKING_EXCLUDED_STATUSES as readonly string[]).includes(existing.status) &&
      !(LIVE_BOOKING_EXCLUDED_STATUSES as readonly string[]).includes(effectiveStatus))
  let updated: Awaited<ReturnType<typeof prisma.appointment.update<typeof updateArgs>>>
  if (linkedPlanId && changesBooking && !(LIVE_BOOKING_EXCLUDED_STATUSES as readonly string[]).includes(effectiveStatus)) {
    if (end <= start) { res.status(400).json({ error: 'Select a valid treatment appointment interval' }); return }
    const result = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM treatment_plans WHERE id = ${linkedPlanId} FOR UPDATE`
      const current = await tx.appointment.findUnique({
        where: { id: req.params.id },
        select: { treatmentPlanId: true, updatedAt: true },
      })
      if (!current || current.treatmentPlanId !== linkedPlanId || current.updatedAt.getTime() !== existing.updatedAt.getTime()) {
        return { error: 'TREATMENT_APPOINTMENT_CHANGED' as const }
      }
      const sameProcedure = await tx.appointment.findFirst({
        where: {
          treatmentPlanId: linkedPlanId, id: { not: existing.id },
          status: { notIn: [...LIVE_BOOKING_EXCLUDED_STATUSES] },
          startAt: { lt: end }, endAt: { gt: start },
        }, select: { id: true },
      })
      if (sameProcedure) return { error: 'TREATMENT_DUPLICATE_SLOT' as const }
      const blocked = await tx.blockedTime.findFirst({ where: { doctorId, startAt: { lt: end }, endAt: { gt: start } }, select: { id: true } })
      if (blocked) return { error: 'TREATMENT_DENTIST_UNAVAILABLE' as const }
      const overlapSetting = await tx.appSetting.findUnique({ where: { key: 'allow_overlapping_appointments' } })
      if (overlapSetting?.value !== 'true') {
        const conflict = await tx.appointment.findFirst({
          where: { id: { not: existing.id }, doctorId, status: { notIn: [...LIVE_BOOKING_EXCLUDED_STATUSES] }, startAt: { lt: end }, endAt: { gt: start } },
          select: { id: true },
        })
        if (conflict) return { error: 'DOCTOR_CONFLICT' as const }
      }
      return { updated: await tx.appointment.update(updateArgs) }
    })
    if (!result.updated) {
      const code = result.error!
      const messages: Record<string, string> = {
        TREATMENT_APPOINTMENT_CHANGED: 'Appointment changed by another staff member. Refresh and try again.',
        TREATMENT_DUPLICATE_SLOT: 'This procedure already has an appointment at an overlapping time.',
        TREATMENT_DENTIST_UNAVAILABLE: 'Doctor is unavailable during this time',
        DOCTOR_CONFLICT: 'Time slot conflict — doctor already booked',
      }
      res.status(409).json({ code, error: messages[code] }); return
    }
    updated = result.updated
  } else {
    updated = await prisma.appointment.update(updateArgs)
  }

  if (linkedPlanId) {
    try { await prisma.$transaction(tx => reconcileSchedulingTask(tx, linkedPlanId, req.user!.id)) }
    catch (error) { console.error('[TreatmentScheduling] Reschedule reconciliation failed:', error) }
  }

  // Auto-sync to Google Calendar (fire-and-forget)
  syncAppointmentToGCal(updated).catch(() => {})

  const apptName = `${updated.patient.firstName} ${updated.patient.lastName} — ${updated.service.name}`
  if (req.body.status && req.body.status !== existing.status) {
    await recordStatusEvent({
      appointmentId: updated.id, userId: req.user!.id, from: existing.status, to: req.body.status,
      reason: typeof req.body.reason === 'string' ? req.body.reason : null,
      patientName: `${updated.patient.firstName} ${updated.patient.lastName}`,
    })
  }

  // WhatsApp patient notification + staff notification (fire-and-forget)
  if (req.body.status === 'CANCELLED') {
    sendAppointmentNotification(updated.id, 'cancelled', req.body.notify !== false).catch(() => {})
    notifyStaff(prisma, 'cancelled', updated).catch(() => {})
    logAudit({ userId: req.user!.id, actionType: 'CANCEL', entityType: 'APPOINTMENT', entityId: updated.id, entityName: apptName, severity: 'WARNING', req })
  } else if (rawStart || req.body.doctorId) {
    sendAppointmentNotification(updated.id, 'rescheduled', req.body.notify !== false).catch(() => {})
    notifyStaff(prisma, 'rescheduled', updated).catch(() => {})
    logAudit({
      userId: req.user!.id, actionType: 'RESCHEDULE', entityType: 'APPOINTMENT', entityId: updated.id, entityName: apptName,
      fieldChanges: { before: { startAt: existing.startAt, endAt: existing.endAt, doctorId: existing.doctorId }, after: { startAt: updated.startAt, endAt: updated.endAt, doctorId: updated.doctorId } },
      req,
    })
  } else if (req.body.status) {
    logAudit({ userId: req.user!.id, actionType: 'STATUS_CHANGE', entityType: 'APPOINTMENT', entityId: updated.id, entityName: apptName, notes: req.body.status, req })
  }

  res.json({ ...updated, service: { ...updated.service, priceUGX: Number(updated.service.priceUGX) } })
  } catch(e) { if(!intelligentFailure(res,e)) { console.error('[Scheduling] appointment update failed',(e as Error)?.message); res.status(500).json({error:'Unable to update appointment'}) } }
})

// Structured status history for Practice Intelligence: one row per real
// transition with the previous status, the new status, actor, time and reason.
async function recordStatusEvent(params: { appointmentId: string; userId: string; from: string; to: string; reason?: string | null; patientName?: string }) {
  try {
    await prisma.auditLog.create({ data: {
      userId: params.userId, action: 'STATUS_CHANGE', resource: 'APPOINTMENT_STATUS', resourceId: params.appointmentId,
      entityType: 'APPOINTMENT', entityId: params.appointmentId, entityName: params.patientName ?? null,
      actionType: 'STATUS_CHANGE',
      fieldChanges: JSON.stringify({ before: { status: params.from }, after: { status: params.to } }),
      notes: params.reason?.trim().slice(0, 500) || null,
      severity: params.to === 'CANCELLED' || params.to === 'NO_SHOW' ? 'WARNING' : 'INFO',
    } })
  } catch (error) {
    console.error('[StatusEvent] Unable to record status history:', (error as Error)?.message)
  }
}

// ─── Status change ────────────────────────────────────────────────────────────
router.patch('/appointments/:id/status', requireAuth, auditLog('appointments'), async (req, res) => {
  // New clinical flow stages + legacy statuses for backward compat
  const validStatuses = [
    'PENDING', 'CONFIRMED',
    'ARRIVED', 'WAITING', 'IN_OPERATORY', 'WITH_PROVIDER', 'SESSION_COMPLETE', 'CHECKOUT', 'DEPARTED',
    // Legacy (kept for backward compat)
    'CHECKED_IN', 'IN_CHAIR', 'READY_CHECKOUT', 'COMPLETED',
    'CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW',
  ]
  console.log('[CHECKIN]', { id: req.params.id, status: req.body.status, role: (req as any).user?.role })
  const { status } = req.body
  if (!validStatuses.includes(status)) { res.status(400).json({ error: 'Invalid status' }); return }

  const existing = await prisma.appointment.findUnique({
    where: { id: req.params.id },
    select: { id: true, status: true, doctorId: true, startAt: true, arrivedAt: true, withProviderAt: true, departedAt: true },
  })
  if (!existing || !(await appointmentVisibleToUser(prisma, req.user!, req.params.id))) {
    res.status(404).json({ error: 'Appointment not found' }); return
  }
  if (!['ADMIN', 'RECEPTIONIST', 'DOCTOR'].includes(req.user!.role)) {
    res.status(403).json({ error: 'Clinical staff only' }); return
  }
  const doctorTransitions: Record<string, string[]> = {
    ARRIVED: ['WAITING'], CHECKED_IN: ['WAITING'], WAITING: ['IN_CHAIR', 'IN_OPERATORY'],
    IN_OPERATORY: ['WITH_PROVIDER', 'READY_CHECKOUT'], IN_CHAIR: ['WITH_PROVIDER', 'READY_CHECKOUT'],
    WITH_PROVIDER: ['READY_CHECKOUT', 'SESSION_COMPLETE'],
  }
  if (req.user!.role === 'DOCTOR' && !(doctorTransitions[existing.status] || []).includes(status)) {
    res.status(409).json({ error: `Transition from ${existing.status} to ${status} is not allowed` }); return
  }

  // A no-show can only be recorded after the start time plus a grace period,
  // and never for a patient who has already arrived.
  if (status === 'NO_SHOW') {
    const check = noShowAllowed(existing)
    if (!check.allowed) { res.status(409).json({ error: check.reason, code: 'NO_SHOW_TOO_EARLY' }); return }
  }

  // Re-submitting the current status (double click, retry) changes nothing and
  // repeats no notification, invoice or attendance side effect.
  if (existing.status === status) {
    const current = await prisma.appointment.findUnique({
      where: { id: req.params.id },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true, phone: true } },
        doctor:  { include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } } },
        service: true,
      },
    })
    res.json({ ...current, service: current ? { ...current.service, priceUGX: Number(current.service.priceUGX) } : null, unchanged: true })
    return
  }

  // Record stage timestamps as the patient progresses. The first arrival and
  // seating instants are preserved; checkout records the final departure.
  const now = new Date()
  const timestampData = stageTimestampUpdates(status, existing, now)

  let appointment: any
  try {
    appointment = await prisma.appointment.update({
      where: { id: req.params.id },
      data: { status, ...timestampData },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true, phone: true } },
        doctor:  { include: { user: { select: { id: true, firstName: true, lastName: true, email: true } } } },
        service: true,
      },
    })
  } catch (e: any) {
    if (intelligentFailure(res,e)) return
    console.error('[CHECKIN ERROR]', JSON.stringify({ message: e?.message, code: e?.code, meta: e?.meta, stack: e?.stack?.split('\n').slice(0, 5) }))
    if (e?.code === 'P2025') { res.status(404).json({ error: 'Appointment not found' }); return }
    res.status(500).json({ error: 'Failed to update appointment status' }); return
  }

  if (appointment.treatmentPlanId) {
    // Recheck committed state; the periodic sweep retries if this best-effort
    // reconciliation fails, without blocking essential clinical status changes.
    try { await prisma.$transaction(tx => reconcileSchedulingTask(tx, appointment.treatmentPlanId, req.user!.id)) }
    catch (error) { console.error('[TreatmentScheduling] Status reconciliation failed:', error) }
  }

  await recordStatusEvent({
    appointmentId: appointment.id, userId: req.user!.id, from: existing.status, to: status,
    reason: typeof req.body.reason === 'string' ? req.body.reason : null,
    patientName: `${appointment.patient.firstName} ${appointment.patient.lastName}`,
  })

  // ─── Log to PatientActivity ─────────────────────────────────────────────
  const statusLabels: Record<string, string> = {
    ARRIVED: 'Patient Arrived', WAITING: 'Moved to Waiting Room',
    IN_OPERATORY: 'Moved to Operatory', WITH_PROVIDER: 'With Provider',
    SESSION_COMPLETE: 'Session Complete', CHECKOUT: 'At Checkout',
    DEPARTED: 'Patient Departed',
    CONFIRMED: 'Appointment Confirmed', CHECKED_IN: 'Checked In',
    IN_CHAIR: 'In Chair', READY_CHECKOUT: 'Ready for Checkout',
    COMPLETED: 'Completed', CANCELLED: 'Cancelled', CANCELLED_RESCHEDULED: 'Cancelled & Rescheduled',
    RESCHEDULED: 'Rescheduled', NO_SHOW: 'No Show',
  }
  const actorName = `${req.user!.role} ${req.user!.firstName || ''} ${req.user!.lastName || ''}`.trim()
  try {
    await prisma.patientActivity.create({
      data: {
        patientId: appointment.patient.id,
        userId: req.user!.id,
        userName: actorName,
        action: statusLabels[status] || status,
        metadata: JSON.stringify({ appointmentId: appointment.id, status }),
      },
    })
  } catch { /* non-critical */ }

  // ─── Status transition side-effects ───────────────────────────────────────
  const notify = req.body.notify !== false // staff toggle — defaults to true (send) when omitted
  try {
    // Marking an appointment CONFIRMED here is an internal status change, not
    // a new booking — it must NOT resend the original booking-confirmation
    // message to the patient (Phase 2: this was causing a duplicate "your
    // appointment has been confirmed... reply YES" message any time staff
    // confirmed more than a few minutes after the original booking, since the
    // notification service's own dedup only covers a 5-minute window). Sarah's
    // WhatsApp/Voice confirm handlers already don't do this either — the
    // patient's own reply already tells them nothing else is needed.

    // Notify patient when staff mark appointment CANCELLED — this is the route the
    // primary UI's Cancel button actually hits; previously sent nothing at all.
    if (status === 'CANCELLED') {
      sendAppointmentNotification(appointment.id, 'cancelled', notify).catch((e: any) =>
        console.error('[CANCELLED] Patient WhatsApp notification failed:', e?.message)
      )

      // CRM Automation (Part A/G) — a cancellation within 24h of the
      // appointment counts as a late-cancel visit flag, and always opens a
      // same-day waitlist opportunity regardless of how close to the
      // appointment it was.
      const LATE_CANCEL_WINDOW_MS = 24 * 60 * 60 * 1000
      const isLateCancel = appointment.startAt.getTime() - now.getTime() < LATE_CANCEL_WINDOW_MS
      if (isLateCancel) {
        recordVisitFlag(appointment.patient.id, 'LATE_CANCEL').catch((e: any) =>
          console.error('[CrmAutomation] recordVisitFlag(LATE_CANCEL) failed:', e?.message)
        )
      }
      notifyWaitlistForOpenSlot(appointment.id)
        .then(result => notifyReceptionIfWaitlistUnfilled(result, appointment.id))
        .catch((e: any) =>
          console.error('[CrmAutomation] notifyWaitlistForOpenSlot failed:', e?.message)
        )
    }

    // CRM Automation (Part A) — no-show visit flag + count.
    if (status === 'NO_SHOW') {
      recordVisitFlag(appointment.patient.id, 'NO_SHOW').catch((e: any) =>
        console.error('[CrmAutomation] recordVisitFlag(NO_SHOW) failed:', e?.message)
      )
    }

    // CRM Automation (Part H) — schedule (not send) a post-visit review
    // request once the appointment is genuinely completed.
    if (status === 'COMPLETED') {
      scheduleReviewRequest(appointment.id, appointment.patient.id).catch((e: any) =>
        console.error('[CrmAutomation] scheduleReviewRequest failed:', e?.message)
      )
    }

    // Notify doctor when patient arrives
    if (status === 'ARRIVED' || status === 'CHECKED_IN') {
      await prisma.notification.create({
        data: {
          userId: appointment.doctor.user.id,
          type: 'APPOINTMENT',
          title: 'Patient Arrived',
          body: `${appointment.patient.firstName} ${appointment.patient.lastName} has arrived and is ready for you.`,
          href: '/scheduling',
        },
      })
    }

    // Notify receptionists when session is complete / ready for checkout.
    // SESSION_COMPLETE/CHECKOUT/READY_CHECKOUT can each independently reach
    // this branch for the SAME appointment as it moves through the checkout
    // funnel — notifyReceptionOfCheckout's unread-notification dedup
    // collapses those into one live alert instead of up to three pushes for
    // one real event.
    if (status === 'SESSION_COMPLETE' || status === 'CHECKOUT' || status === 'READY_CHECKOUT') {
      await notifyReceptionOfCheckout(appointment.id, `${appointment.patient.firstName} ${appointment.patient.lastName}`)
    }

    // Create invoice when patient departs / session completes
    if (status === 'DEPARTED' || status === 'COMPLETED') {
      const existing = await prisma.invoice.findUnique({ where: { appointmentId: appointment.id } })
      if (!existing) {
        const count = await prisma.invoice.count()
        const invoiceNumber = `INV-${String(count + 1).padStart(5, '0')}`
        const priceUGX = Number(appointment.service.priceUGX) || 0
        await prisma.invoice.create({
          data: {
            invoiceNumber,
            patientId: appointment.patient.id,
            appointmentId: appointment.id,
            lineItems: JSON.stringify([{
              description: appointment.service.name,
              quantity: 1,
              unitPrice: priceUGX,
              total: priceUGX,
            }]),
            subtotalUGX: priceUGX,
            vatUGX: 0,
            totalUGX: priceUGX,
            status: 'UNPAID',
          },
        })
      }
    }
  } catch (e) {
    console.error('[STATUS SIDE-EFFECTS]', e)
  }

  // Auto-sync status / color change to Google Calendar (fire-and-forget)
  syncAppointmentToGCal(appointment).catch(() => {})

  res.json({ ...appointment, service: { ...appointment.service, priceUGX: Number(appointment.service.priceUGX) } })
})

// ─── Staff phone-confirmed toggle ────────────────────────────────────────────
// Staff personally called and verbally confirmed the appointment with the
// patient — Sarah's own same-day reminder must not also send for it (real
// complaint: staff and the bot messaging the same patient independently,
// with neither aware of what the other did).
router.patch('/appointments/:id/staff-confirm', requireAuth, clinicalStaff, auditLog('appointments'), async (req, res) => {
  const { confirmed } = req.body as { confirmed?: boolean }
  try {
    if (!(await appointmentVisibleToUser(prisma, req.user!, req.params.id))) {
      res.status(404).json({ error: 'Appointment not found' }); return
    }
    const appointment = await prisma.appointment.update({
      where: { id: req.params.id },
      data: confirmed
        ? { staffConfirmedAt: new Date(), staffConfirmedById: req.user!.id }
        : { staffConfirmedAt: null, staffConfirmedById: null },
      include: {
        patient: { select: { id: true, firstName: true, lastName: true } },
      },
    })
    try {
      await prisma.patientActivity.create({
        data: {
          patientId: appointment.patient.id,
          userId: req.user!.id,
          userName: `${req.user!.role} ${req.user!.firstName || ''} ${req.user!.lastName || ''}`.trim(),
          action: confirmed ? 'Confirmed by phone (staff)' : 'Removed phone confirmation',
          metadata: JSON.stringify({ appointmentId: appointment.id }),
        },
      })
    } catch { /* non-critical */ }
    res.json({ id: appointment.id, staffConfirmedAt: appointment.staffConfirmedAt })
  } catch (e: any) {
    if (e?.code === 'P2025') { res.status(404).json({ error: 'Appointment not found' }); return }
    res.status(500).json({ error: 'Failed to update staff-confirmed flag' })
  }
})

// ─── Delete appointment (admin only) ─────────────────────────────────────────
// Permanent removal, distinct from cancellation. No patient communication is
// ever sent by this route. See appointment-delete.service.ts for exactly
// which dependent records are preserved vs. detached.
router.delete('/appointments/:id', requireAuth, adminOnly, auditLog('appointments'), async (req, res) => {
  try {
    await prisma.$transaction(tx => deleteAppointmentPermanently(tx, req.params.id))
    res.json({ message: 'Appointment deleted' })
  } catch (e: any) {
    if (e?.code === 'P2025') { res.status(404).json({ error: 'Appointment not found' }); return }
    if (e?.code === 'P2003') { res.status(409).json({ error: 'Cannot delete: other records still reference this appointment' }); return }
    res.status(500).json({ error: 'Failed to delete appointment' })
  }
})

// ─── Check-in WhatsApp notification ──────────────────────────────────────────
router.post('/appointments/:id/checkin-notify', requireAuth, async (req, res) => {
  try {
    if (!['ADMIN', 'RECEPTIONIST', 'DOCTOR'].includes(req.user!.role)) { res.status(403).json({ error: 'Access denied' }); return }
    if (!(await appointmentVisibleToUser(prisma, req.user!, req.params.id))) { res.status(404).json({ error: 'Not found' }); return }
    const appt = await prisma.appointment.findUnique({
      where: { id: req.params.id },
      include: {
        patient: { select: { firstName: true, lastName: true, phone: true } },
        doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
      },
    })
    if (!appt) { res.status(404).json({ error: 'Not found' }); return }
    const msg = `Hi ${getGreetingName(appt.patient)}! You've been checked in at Code Clinic. Dr. ${appt.doctor.user.firstName} ${appt.doctor.user.lastName} will be with you shortly 😊`
    sendWhatsAppMessage(appt.patient.phone, msg).catch(() => {})
    res.json({ sent: true })
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

// ─── Availability slots ───────────────────────────────────────────────────────
router.get('/doctors/:id/availability', requireAuth, async (req, res) => {
  const { id } = req.params
  const dateStr = (req.query.date as string) || new Date().toISOString().slice(0, 10)

  const doctor = await prisma.doctor.findUnique({ where: { id } })
  if (!doctor) { res.status(404).json({ error: 'Doctor not found' }); return }

  const hours = JSON.parse(doctor.workingHours) as { start: string; end: string }
  const [startH, startM] = hours.start.split(':').map(Number)
  const [endH,   endM]   = hours.end.split(':').map(Number)

  const slots: string[] = []
  let h = startH, m = startM
  while (h < endH || (h === endH && m < endM)) {
    slots.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`)
    m += 30; if (m >= 60) { m -= 60; h++ }
  }

  const date    = new Date(dateStr + 'T00:00:00+03:00')
  const nextDay = new Date(dateStr + 'T23:59:59+03:00')

  const [appointments, blocked] = await Promise.all([
    prisma.appointment.findMany({ where: { doctorId: id, startAt: { gte: date, lte: nextDay }, status: { not: 'CANCELLED' } } }),
    prisma.blockedTime.findMany({ where: { doctorId: id, startAt: { gte: date, lte: nextDay } } }),
  ])

  const available = slots.filter((slot) => {
    const slotStart = new Date(`${dateStr}T${slot}:00+03:00`)
    const slotEnd   = new Date(slotStart.getTime() + 30 * 60_000)
    return !appointments.some((a) => a.startAt < slotEnd && a.endAt > slotStart)
        && !blocked.some((b) => b.startAt < slotEnd && b.endAt > slotStart)
  })

  res.json({ doctorId: id, date: dateStr, availableSlots: available })
})

// ─── Block time ───────────────────────────────────────────────────────────────
router.post('/doctors/:id/block-time', requireAuth, async (req, res) => {
  const { startAt, endAt, reason } = req.body

  const doctor = await prisma.doctor.findUnique({ where: { id: req.params.id } })
  if (!doctor) { res.status(404).json({ error: 'Doctor not found' }); return }

  if (req.user!.role !== 'ADMIN' && req.user!.role !== 'RECEPTIONIST' && doctor.userId !== req.user!.id) {
    res.status(403).json({ error: 'Not authorized to block this time' }); return
  }

  const block = await prisma.blockedTime.create({
    data: { doctorId: req.params.id, startAt: new Date(startAt), endAt: new Date(endAt), reason },
  })

  res.status(201).json(block)
})

router.delete('/doctors/:id/block-time/:blockId', requireAuth, async (req, res) => {
  const doctor = await prisma.doctor.findUnique({ where: { id: req.params.id }, select: { userId: true } })
  if (!doctor) { res.status(404).json({ error: 'Doctor not found' }); return }
  if (!['ADMIN', 'RECEPTIONIST'].includes(req.user!.role) && doctor.userId !== req.user!.id) {
    res.status(403).json({ error: 'Not authorized' }); return
  }
  const result = await prisma.blockedTime.deleteMany({ where: { id: req.params.blockId, doctorId: req.params.id } })
  if (result.count !== 1) { res.status(404).json({ error: 'Blocked time not found' }); return }
  res.json({ message: 'Block removed' })
})

// Batch-create blocked times (used for recurring day-of-week blocks)
router.post('/doctors/:id/block-time-batch', requireAuth, async (req, res) => {
  const { slots } = req.body as { slots: Array<{ startAt: string; endAt: string; reason?: string }> }

  const doctor = await prisma.doctor.findUnique({ where: { id: req.params.id } })
  if (!doctor) { res.status(404).json({ error: 'Doctor not found' }); return }

  if (req.user!.role !== 'ADMIN' && req.user!.role !== 'RECEPTIONIST' && doctor.userId !== req.user!.id) {
    res.status(403).json({ error: 'Not authorized' }); return
  }

  if (!Array.isArray(slots) || slots.length === 0) {
    res.status(400).json({ error: 'slots array required' }); return
  }

  try {
    const result = await prisma.blockedTime.createMany({
      data: slots.map(s => ({
        doctorId: req.params.id,
        startAt:  new Date(s.startAt),
        endAt:    new Date(s.endAt),
        reason:   s.reason ?? null,
      })),
    })
    res.status(201).json({ created: result.count })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ─── Working Hours ─────────────────────────────────────────────────────────────
const DEFAULT_WORKING_HOURS = [
  { dayOfWeek: 0, isOpen: false, openTime: '07:00', closeTime: '18:00', breaks: [] },
  { dayOfWeek: 1, isOpen: true,  openTime: '07:00', closeTime: '18:00', breaks: [] },
  { dayOfWeek: 2, isOpen: true,  openTime: '07:00', closeTime: '18:00', breaks: [] },
  { dayOfWeek: 3, isOpen: true,  openTime: '07:00', closeTime: '18:00', breaks: [] },
  { dayOfWeek: 4, isOpen: true,  openTime: '07:00', closeTime: '18:00', breaks: [] },
  { dayOfWeek: 5, isOpen: true,  openTime: '07:00', closeTime: '18:00', breaks: [] },
  { dayOfWeek: 6, isOpen: true,  openTime: '07:00', closeTime: '14:00', breaks: [] },
]

router.get('/working-hours', requireAuth, async (req, res) => {
  try {
    const rows = await prisma.workingHours.findMany({ orderBy: { dayOfWeek: 'asc' } })
    if (rows.length === 0) { res.json(DEFAULT_WORKING_HOURS); return }
    res.json(rows)
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

router.put('/working-hours', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const days: Array<{ dayOfWeek: number; isOpen: boolean; openTime: string; closeTime: string; breaks: any[] }> = req.body
    const results = await Promise.all(days.map(d =>
      prisma.workingHours.upsert({
        where:  { dayOfWeek: d.dayOfWeek },
        create: { dayOfWeek: d.dayOfWeek, isOpen: d.isOpen, openTime: d.openTime, closeTime: d.closeTime, breaks: d.breaks },
        update: { isOpen: d.isOpen, openTime: d.openTime, closeTime: d.closeTime, breaks: d.breaks },
      })
    ))
    res.json(results)
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

// ─── Doctor Schedule ───────────────────────────────────────────────────────────
router.get('/doctor-schedule/:doctorId', requireAuth, async (req, res) => {
  try {
    const rows = await prisma.doctorSchedule.findMany({
      where:   { doctorId: req.params.doctorId },
      orderBy: { dayOfWeek: 'asc' },
    })
    res.json(rows)
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

router.put('/doctor-schedule/:doctorId', requireAuth, async (req, res) => {
  try {
    const { doctorId } = req.params
    if (req.user!.role === 'DOCTOR') {
      const ownDoctorId = await authenticatedDoctorId(prisma, req.user!)
      if (!ownDoctorId || ownDoctorId !== doctorId) { res.status(403).json({ error: 'Not authorized' }); return }
    } else if (!['ADMIN', 'RECEPTIONIST'].includes(req.user!.role)) {
      res.status(403).json({ error: 'Not authorized' }); return
    }
    const days: Array<{ dayOfWeek: number; isOpen: boolean; openTime?: string; closeTime?: string; breaks?: any[]; slots?: string[] }> = req.body
    if (!days || days.length === 0) {
      await prisma.doctorSchedule.deleteMany({ where: { doctorId } })
      res.json([]); return
    }
    const results = await Promise.all(days.map(d =>
      prisma.doctorSchedule.upsert({
        where:  { doctorId_dayOfWeek: { doctorId, dayOfWeek: d.dayOfWeek } },
        create: { doctorId, dayOfWeek: d.dayOfWeek, isOpen: d.isOpen, openTime: d.openTime, closeTime: d.closeTime, breaks: d.breaks ?? undefined, slots: d.slots ?? undefined },
        update: { isOpen: d.isOpen, openTime: d.openTime, closeTime: d.closeTime, breaks: d.breaks ?? undefined, slots: d.slots ?? undefined },
      })
    ))
    res.json(results)
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

router.delete('/doctor-schedule/:doctorId', requireAuth, async (req, res) => {
  if (req.user!.role === 'DOCTOR') {
    const ownDoctorId = await authenticatedDoctorId(prisma, req.user!)
    if (!ownDoctorId || ownDoctorId !== req.params.doctorId) { res.status(403).json({ error: 'Not authorized' }); return }
  } else if (!['ADMIN', 'RECEPTIONIST'].includes(req.user!.role)) {
    res.status(403).json({ error: 'Not authorized' }); return
  }
  try {
    await prisma.doctorSchedule.deleteMany({ where: { doctorId: req.params.doctorId } })
    res.json({ cleared: true })
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

// ─── Special Days ──────────────────────────────────────────────────────────────
router.get('/special-days', requireAuth, async (req, res) => {
  try {
    const year  = parseInt((req.query.year as string) || String(new Date().getFullYear()))
    const start = new Date(`${year}-01-01T00:00:00.000Z`)
    const end   = new Date(`${year}-12-31T23:59:59.999Z`)
    const days  = await prisma.specialDay.findMany({
      where:   { date: { gte: start, lte: end } },
      orderBy: { date: 'asc' },
    })
    res.json(days)
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

router.post('/special-days', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const { date, type, openTime, closeTime, note } = req.body
    const d = await prisma.specialDay.upsert({
      where:  { date: new Date(date) },
      create: { date: new Date(date), type, openTime: openTime || null, closeTime: closeTime || null, note: note || null },
      update: { type, openTime: openTime || null, closeTime: closeTime || null, note: note || null },
    })
    res.status(201).json(d)
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

router.delete('/special-days/:id', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    await prisma.specialDay.delete({ where: { id: req.params.id } })
    res.json({ deleted: true })
  } catch (e: any) { res.status(500).json({ error: e.message }) }
})

// ─── Import Appointments ───────────────────────────────────────────────────────

interface ImportRowResult {
  rowNumber:       number
  status:          'success' | 'partial' | 'error'
  patientCreated?: boolean
  appointmentId?:  string
  error?:          string
  warning?:        string
  rawData:         Record<string, string>
}

// Parse date string in any supported format → YYYY-MM-DD, or null if unparseable.
// Formats: YYYY-MM-DD, DD-MM-YYYY, D-M-YYYY, DD/MM/YYYY, D/M/YYYY, MM/DD/YYYY
function parseDateStr(raw: string): string | null {
  if (!raw) return null
  const s = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s
  const m = s.match(/^(\d{1,2})([\/-])(\d{1,2})\2(\d{4})$/)
  if (!m) return null
  const [, a, sep, b, y] = m
  const na = parseInt(a), nb = parseInt(b)
  if (na > 12) return `${y}-${b.padStart(2,'0')}-${a.padStart(2,'0')}`   // must be DD-?-MM
  if (nb > 12) return `${y}-${a.padStart(2,'0')}-${b.padStart(2,'0')}`   // must be MM-?-DD
  // Ambiguous: use separator as hint — `-` → DD-MM (SimplyBook), `/` → MM/DD (US)
  if (sep === '/') return `${y}-${a.padStart(2,'0')}-${b.padStart(2,'0')}`
  return `${y}-${b.padStart(2,'0')}-${a.padStart(2,'0')}`
}

router.post('/import-appointments', requireAuth, adminAndReceptionist, upload.single('file'), async (req, res) => {
  if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return }

  try {
    // Strip UTF-8 BOM (EF BB BF) that Excel CSV exports prepend.
    let fileBuffer = req.file.buffer
    if (fileBuffer[0] === 0xEF && fileBuffer[1] === 0xBB && fileBuffer[2] === 0xBF) {
      fileBuffer = fileBuffer.slice(3)
    }
    // cellDates: false — keep all cell values as raw strings so DD-MM-YYYY dates
    // are not silently mangled by XLSX's date-serial auto-conversion.
    const wb = XLSX.read(fileBuffer, { type: 'buffer', cellDates: false })
    const ws = wb.Sheets[wb.SheetNames[0]]

    // Convert to array-of-arrays so we can handle a title row above the headers.
    const raw2d = XLSX.utils.sheet_to_json<any[]>(ws, { header: 1, defval: null })

    // Scan first 6 rows for SimplyBook-specific column names.
    const SB_MARKERS = ['Client name', 'Service provider', 'Is cancelled']
    let headerRowIdx = -1
    for (let i = 0; i < Math.min(raw2d.length, 6); i++) {
      const cells = raw2d[i].map((c: any) => String(c ?? '').trim())
      if (SB_MARKERS.some(m => cells.includes(m))) { headerRowIdx = i; break }
    }
    const isSimplyBook = headerRowIdx >= 0

    type NormRow = {
      patient_name: string; phone: string; email: string
      service: string; doctor: string; date: string
      time: string; notes: string; __cancelled: boolean
      __rawData: Record<string, string>
    }

    let rows: NormRow[]

    if (isSimplyBook) {
      const sbHeaders = raw2d[headerRowIdx].map((c: any) => String(c ?? '').trim())
      const get = (r: any[], h: string): string => {
        const idx = sbHeaders.indexOf(h)
        if (idx < 0) return ''
        const v = r[idx]
        return v === null || v === undefined ? '' : String(v).trim()
      }
      rows = raw2d
        .slice(headerRowIdx + 1)
        .filter(r => r && r.some((c: any) => c !== null && c !== undefined && String(c).trim() !== ''))
        .map(r => {
          const rawObj: Record<string, string> = {}
          sbHeaders.forEach((h, i) => { rawObj[h] = r[i] === null || r[i] === undefined ? '' : String(r[i]).trim() })

          // Strip leading apostrophes from phone: '+256776945215 → +256776945215
          const rawPhone = get(r, 'Client phone')
          const phone    = rawPhone.replace(/^'+/, '+').replace(/[^\d+]/g, '')

          // Notes: human comment + SimplyBook booking code
          const comment = get(r, 'Comment')
          const sbCode  = get(r, 'Code')
          const notes   = [comment, sbCode ? `SimplyBook ref: ${sbCode}` : ''].filter(Boolean).join(' | ')

          return {
            patient_name: get(r, 'Client name'),
            phone,
            email:        get(r, 'Client email'),
            service:      get(r, 'Service'),            // actual column name — was wrongly 'Event'
            doctor:       get(r, 'Service provider'),
            date:         parseDateStr(get(r, 'Date')) ?? get(r, 'Date'),
            time:         get(r, 'Time'),               // "HH:MM - HH:MM" — parsed below
            notes,
            __cancelled:  get(r, 'Is cancelled').toLowerCase() === 'yes',
            __rawData:    rawObj,
          }
        })
    } else {
      rows = XLSX.utils.sheet_to_json<any>(ws, { raw: false, defval: '' }).map((r: any) => {
        const rawDate = String(r.date ?? r['Date'] ?? r['date (YYYY-MM-DD)'] ?? '').trim()
        return {
          patient_name: String(r.patient_name ?? r['Patient Name'] ?? '').trim(),
          phone:        String(r.phone        ?? r['Phone']        ?? '').trim(),
          email:        String(r.email        ?? r['Email']        ?? '').trim(),
          service:      String(r.service      ?? r['Service']      ?? '').trim(),
          doctor:       String(r.doctor       ?? r['Doctor']       ?? '').trim(),
          date:         parseDateStr(rawDate) ?? rawDate,
          time:         String(r.time         ?? r['Time']         ?? r['time (HH:MM)'] ?? '').trim(),
          notes:        String(r.notes        ?? r['Notes']        ?? '').trim(),
          __cancelled:  false,
          __rawData:    r as Record<string, string>,
        }
      })
    }

    let succeeded = 0, partial = 0, failed = 0, servicesCreated = 0
    const results: ImportRowResult[] = []

    // Load all active doctors once for the whole batch.
    const allDoctors = await prisma.doctor.findMany({
      where:   { isActive: true },
      include: { user: { select: { firstName: true, lastName: true } } },
    })

    for (let idx = 0; idx < rows.length; idx++) {
      const rowNumber = idx + 1
      const row       = rows[idx]
      const result: ImportRowResult = { rowNumber, status: 'error', rawData: row.__rawData }

      try {
        const { patient_name: patientName, phone, email, service: serviceName,
                doctor: doctorName, date: dateStr, time: timeStr, notes: notesTxt } = row

        // Skip rows with no usable identifier (the ~11 null-name rows in SimplyBook export)
        if (!patientName && !phone) {
          result.error = 'No client name or phone — skipped'
          results.push(result); failed++; continue
        }

        if (!dateStr) {
          result.error = 'Missing date'
          results.push(result); failed++; continue
        }

        // ── Patient ──────────────────────────────────────────────────────────
        // Try the canonical format variants first; CSV data from third-party import
        // sources can be malformed, so fall back to a last-9-digits suffix match.
        let patientCreated = false
        const candidates = phone ? await patientPhoneCandidates(prisma, phone) : []
        const parts = patientName.split(' ')
        const identity = { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') || '' }
        const matching = candidates.filter(candidate => candidate.isActive && samePatientName(candidate, identity))
        if (candidates.length && matching.length !== 1) {
          result.error = 'Patient identity requires manual review before importing this appointment'
          results.push(result); failed++; continue
        }
        if (!phone || !identity.firstName || !identity.lastName) {
          result.error = 'A full name and contact are required to identify the patient'
          results.push(result); failed++; continue
        }
        let patient = matching[0] ?? null
        if (!patient) {
          const parts = patientName ? patientName.split(' ') : []
          patient = await prisma.patient.create({
            data: {
              firstName:    parts[0] || 'Unknown',
              lastName:     parts.slice(1).join(' ') || '.',
              phone:        phone ? normalizePhone(phone) : '',
              email:        email || undefined,
              importSource: 'CSV',
            },
          })
          patientCreated = true
        }
        result.patientCreated = patientCreated

        // ── Service ──────────────────────────────────────────────────────────
        let service = serviceName
          ? await prisma.service.findFirst({ where: { name: { equals: serviceName, mode: 'insensitive' } } })
          : await prisma.service.findFirst({ where: { isActive: true } })
        if (!service && serviceName) {
          // Partial-match fallback before creating
          service = await prisma.service.findFirst({ where: { name: { contains: serviceName, mode: 'insensitive' } } })
        }
        if (!service && serviceName) {
          try {
            service = await prisma.service.create({
              data: { name: serviceName, durationMins: 60, priceUGX: 0, isActive: true },
            })
            servicesCreated++
          } catch {
            service = await prisma.service.findFirst({ where: { name: { contains: serviceName, mode: 'insensitive' } } })
          }
        }
        if (!service) {
          result.error = 'No services exist in the system — create at least one service first'
          results.push(result); failed++; continue
        }

        // ── Doctor ───────────────────────────────────────────────────────────
        // Exact match → partial/contains match → first-name match → fallback.
        // doctorId is NOT nullable, so we must always assign someone.
        const doctorWarnings: string[] = []
        let doctor = doctorName
          ? allDoctors.find(d => `${d.user.firstName} ${d.user.lastName}`.toLowerCase() === doctorName.toLowerCase())
            ?? allDoctors.find(d => `${d.user.firstName} ${d.user.lastName}`.toLowerCase().includes(doctorName.toLowerCase()))
            ?? allDoctors.find(d => doctorName.toLowerCase().includes(d.user.firstName.toLowerCase()))
          : allDoctors[0]
        if (!doctor && allDoctors.length > 0) {
          doctor = allDoctors[0]
          doctorWarnings.push(`Doctor "${doctorName}" not in system — assigned to ${doctor.user.firstName} ${doctor.user.lastName}`)
        }
        if (!doctor) {
          result.error = 'No doctors exist in the system'
          results.push(result); failed++; continue
        }

        // ── Parse datetime — EAT (UTC+3) ─────────────────────────────────────
        // SimplyBook time format: "HH:MM - HH:MM"
        const timeParts = timeStr.split(/\s*-\s*/)
        const startTime = timeParts[0]?.trim() ?? timeStr
        const endTime   = timeParts[1]?.trim() ?? ''
        const timeNorm  = startTime.length >= 5 ? startTime.slice(0, 5) : startTime
        const startAt   = new Date(`${dateStr}T${timeNorm}:00+03:00`)
        if (isNaN(startAt.getTime())) {
          result.error = `Invalid date/time: "${dateStr} ${timeStr}"`
          results.push(result); failed++; continue
        }
        let endAt: Date
        if (endTime.length >= 5) {
          const parsed = new Date(`${dateStr}T${endTime.slice(0, 5)}:00+03:00`)
          endAt = (!isNaN(parsed.getTime()) && parsed > startAt)
            ? parsed
            : new Date(startAt.getTime() + service.durationMins * 60_000)
        } else {
          endAt = new Date(startAt.getTime() + service.durationMins * 60_000)
        }

        // ── Status ────────────────────────────────────────────────────────────
        // Cancelled source rows → CANCELLED (imported for history, not skipped)
        // Unknown doctor → IMPORTED (flagged for manual review)
        // Past non-cancelled → COMPLETED, Future → CONFIRMED
        let apptStatus: string
        if (row.__cancelled) {
          apptStatus = 'CANCELLED'
        } else if (doctorWarnings.length > 0) {
          apptStatus = 'IMPORTED'
        } else {
          apptStatus = startAt < new Date() ? 'COMPLETED' : 'CONFIRMED'
        }

        // ── Duplicate check (skip for CANCELLED — historical dupes are fine) ──
        if (apptStatus !== 'CANCELLED') {
          const dup = await prisma.appointment.findFirst({
            where: { doctorId: doctor.id, startAt, status: { notIn: ['CANCELLED', 'IMPORTED'] } },
          })
          if (dup) {
            result.status        = 'error'
            result.error         = `Duplicate: ${dup.status} appointment already exists at this slot`
            result.appointmentId = dup.id
            results.push(result); failed++; continue
          }
        }

        // ── Create ────────────────────────────────────────────────────────────
        const appt = await prisma.appointment.create({
          data: {
            patientId:   patient.id,
            doctorId:    doctor.id,
            serviceId:   service.id,
            startAt,
            endAt,
            status:      apptStatus as any,
            notes:       notesTxt || undefined,
            createdById: req.user?.id,
          },
        })
        result.appointmentId = appt.id

        if (doctorWarnings.length > 0) {
          result.status  = 'partial'
          result.warning = doctorWarnings.join('; ')
          results.push(result); partial++
        } else {
          result.status = 'success'
          results.push(result); succeeded++
        }

      } catch (rowErr: any) {
        result.status = 'error'
        result.error  = rowErr.message ?? String(rowErr)
        results.push(result); failed++
      }
    }

    res.json({
      total:           rows.length,
      succeeded,
      partial,
      failed,
      servicesCreated,
      format:          isSimplyBook ? 'simplybook' : 'standard',
      results,
    })
  } catch (e: any) {
    res.status(500).json({ error: `Failed to parse file: ${e.message}` })
  }
})

// ─── Booking settings ────────────────────────────────────────────────────────
// GET  /scheduling/booking-settings → { allowOverlapping: boolean }
// POST /scheduling/booking-settings → { allowOverlapping: boolean }

// Read-only practice intelligence: booked appointment time, not dentist capacity.
// Admin-only, bounded, no patient details returned and no existing calendar behavior changed.
router.get('/practice-appointment-insights', requireAuth, adminOnly, async (req, res) => {
  const dates = z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).safeParse(req.query)
  if (!dates.success) return res.status(400).json({ error: 'Valid startDate and endDate required' })
  const { startDate, endDate } = dates.data
  if (!isValidKampalaCalendarDate(startDate) || !isValidKampalaCalendarDate(endDate) || startDate > endDate) {
    return res.status(400).json({ error: 'Invalid Kampala calendar date range' })
  }
  const start = new Date(startDate + 'T00:00:00+03:00')
  const end = new Date(endDate + 'T00:00:00+03:00')
  end.setUTCDate(end.getUTCDate() + 1)
  if (end.getTime() - start.getTime() > 7 * 86400000) {
    return res.status(400).json({ error: 'Maximum reporting range is 7 days' })
  }
  try {
    const appointments = await prisma.appointment.findMany({
      where: { startAt: { lt: end }, endAt: { gt: start } },
      select: { doctorId: true, startAt: true, endAt: true, status: true },
    })
    const excluded = new Set(['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'])
    const bookedIntervals: Array<{ doctorId: string; startAt: Date; endAt: Date }> = []
    let bookedMinutes = 0
    let bookedCount = 0
    let cancelledCount = 0
    let noShowCount = 0
    let importedCount = 0
    let invalidDurationCount = 0
    for (const appointment of appointments) {
      if (appointment.status === 'IMPORTED') { importedCount++; continue }
      if (appointment.status === 'NO_SHOW') { noShowCount++; continue }
      if (appointment.status === 'CANCELLED' || appointment.status === 'CANCELLED_RESCHEDULED' || appointment.status === 'RESCHEDULED') {
        cancelledCount++; continue
      }
      if (excluded.has(appointment.status)) continue
      const minutes = (Math.min(appointment.endAt.getTime(), end.getTime()) -
        Math.max(appointment.startAt.getTime(), start.getTime())) / 60000
      if (!Number.isFinite(minutes) || minutes <= 0) { invalidDurationCount++; continue }
      bookedCount++
      bookedMinutes += minutes
      bookedIntervals.push({ doctorId: appointment.doctorId, startAt: appointment.startAt, endAt: appointment.endAt })
    }
    const occupancy = summarizeBookedIntervals(bookedIntervals, start, end)
    res.json({
      startDate, endDate, bookedCount, bookedMinutes: Math.round(bookedMinutes),
      uniqueBookedMinutes: occupancy.uniqueBookedMinutes, overlappingMinutes: occupancy.overlappingMinutes,
      cancelledCount, noShowCount, importedCount, invalidDurationCount,
      capacityMinutes: null, utilizationPercent: null,
      basis: 'SCHEDULED_APPOINTMENT_MINUTES',
      disclaimer: 'Booked minutes are summed per appointment, excluding cancelled, no-show and imported records. Unique booked minutes deduplicate overlapping bookings for the same dentist. Dentist availability and capacity have not yet been validated; this is not a utilization percentage.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to calculate appointment insights' })
  }
})

// Capacity readiness audit: a complete doctor schedule is a prerequisite for
// trustworthy utilization. This endpoint intentionally does not guess hours
// from generic clinic opening times or appointment counts.
router.get('/practice-capacity-readiness', requireAuth, adminOnly, async (_req, res) => {
  try {
    const [doctors, schedules, blockedTimeCount, specialDayCount] = await Promise.all([
      prisma.doctor.findMany({ where: { isActive: true }, select: { id: true } }),
      prisma.doctorSchedule.findMany({ select: {
        doctorId: true, dayOfWeek: true, isOpen: true, openTime: true, closeTime: true, breaks: true, slots: true,
      } }),
      prisma.blockedTime.count(),
      prisma.specialDay.count(),
    ])
    const activeIds = new Set(doctors.map(doctor => doctor.id))
    const byDoctor = new Map<string, typeof schedules>()
    for (const schedule of schedules) {
      if (!activeIds.has(schedule.doctorId)) continue
      const existing = byDoctor.get(schedule.doctorId) ?? []
      existing.push(schedule)
      byDoctor.set(schedule.doctorId, existing)
    }
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/
    const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5))
    let incompleteDoctorCount = 0
    let incompleteDayCount = 0
    for (const doctor of doctors) {
      const days = byDoctor.get(doctor.id) ?? []
      let incomplete = false
      const seen = new Set<number>()
      for (const day of days) {
        seen.add(day.dayOfWeek)
        if (!day.isOpen) continue
        if (!day.openTime || !day.closeTime || !clock.test(day.openTime) ||
            !clock.test(day.closeTime) || minutes(day.closeTime) <= minutes(day.openTime) ||
            !Array.isArray(day.breaks) ||
            (Array.isArray(day.slots) && day.slots.length > 0) ||
            (day.slots !== null && !Array.isArray(day.slots))) {
          incompleteDayCount++
          incomplete = true
        }
      }
      // Seven explicit day definitions are required to distinguish closed
      // days from missing configuration. Missing days are never assumed open.
      const missing = 7 - seen.size
      if (missing > 0) {
        incompleteDayCount += missing
        incomplete = true
      }
      if (incomplete) incompleteDoctorCount++
    }
    res.json({
      activeDoctorCount: doctors.length,
      doctorsWithCompleteSchedules: doctors.length - incompleteDoctorCount,
      doctorsWithIncompleteSchedules: incompleteDoctorCount,
      incompleteDayCount, recordedBlockedTimeCount: blockedTimeCount,
      recordedSpecialDayCount: specialDayCount,
      capacityMinutes: null, utilizationPercent: null,
      basis: 'SCHEDULE_CONFIGURATION_READINESS',
      disclaimer: 'Readiness requires explicit per-doctor day configurations, valid break arrays and no unsupported advanced slot restrictions. This is a configuration audit, not a calculation of available minutes, attendance or utilization.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to audit schedule readiness' })
  }
})

// Conservative, read-only capacity by doctor and day. A missing schedule,
// malformed break, or unrecognized special-day rule yields null capacity rather
// than a fabricated utilization percentage. Only fully configured schedules
// participate; appointment counts are not substituted for clinical minutes.
router.get('/practice-capacity-summary', requireAuth, adminOnly, async (req, res) => {
  const dates = z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).safeParse(req.query)
  if (!dates.success) return res.status(400).json({ error: 'Valid dates required' })
  const { startDate, endDate } = dates.data
  if (!isValidKampalaCalendarDate(startDate) || !isValidKampalaCalendarDate(endDate) || startDate > endDate) {
    return res.status(400).json({ error: 'Invalid Kampala calendar date range' })
  }
  const start = new Date(startDate + 'T00:00:00+03:00')
  const end = new Date(endDate + 'T00:00:00+03:00')
  end.setUTCDate(end.getUTCDate() + 1)
  if (end.getTime() - start.getTime() > 7 * 86400000) return res.status(400).json({ error: 'Maximum reporting range is 7 days' })
  try {
    const [doctors, schedules, blocks, specialDays] = await Promise.all([
      prisma.doctor.findMany({ where: { isActive: true }, select: { id: true } }),
      prisma.doctorSchedule.findMany({ select: {
        doctorId: true, dayOfWeek: true, isOpen: true, openTime: true, closeTime: true, breaks: true, slots: true,
      } }),
      prisma.blockedTime.findMany({ where: { startAt: { lt: end }, endAt: { gt: start } },
        select: { doctorId: true, startAt: true, endAt: true } }),
      // SpecialDay is stored as UTC-midnight YYYY-MM-DD, unlike Kampala-local appointment instants.
      // Query UTC calendar labels so the first day's closure is never silently missed.
      prisma.specialDay.findMany({ where: { date: {
        gte: new Date(startDate + 'T00:00:00.000Z'),
        lt: new Date(new Date(endDate + 'T00:00:00.000Z').getTime() + 86400000),
      } }, select: { date: true, type: true, openTime: true, closeTime: true } }),
    ])
    const scheduleByDoctor = new Map<string, typeof schedules>()
    for (const schedule of schedules) {
      const rows = scheduleByDoctor.get(schedule.doctorId) ?? []
      rows.push(schedule)
      scheduleByDoctor.set(schedule.doctorId, rows)
    }
    let available = 0
    let excludedDoctorDays = 0
    let includedDoctorDays = 0
    let dayCursor = start.getTime()
    while (dayCursor < end.getTime()) {
      // Kampala midnight is 21:00 UTC on the preceding date.
      const day = new Date(dayCursor + 3 * 3600000).toISOString().slice(0, 10)
      const dayOfWeek = new Date(day + 'T12:00:00Z').getUTCDay()
      const dayStart = dayCursor
      const dayEnd = dayCursor + 86400000
      const special = specialDays.find(d => d.date.toISOString().slice(0, 10) === day)
      for (const doctor of doctors) {
        const rows = scheduleByDoctor.get(doctor.id) ?? []
        const schedule = rows.find(row => row.dayOfWeek === dayOfWeek)
        // Clinic-wide closures override missing or incomplete doctor schedules.
        if (special?.type === 'DAY_OFF') {
          includedDoctorDays++
          continue
        }
        if (!schedule || (special && special.type !== 'DAY_OFF')) {
          excludedDoctorDays++
          continue
        }
        if (!schedule.isOpen) {
          includedDoctorDays++
          continue
        }
        const shift = configuredShift(day, schedule.openTime, schedule.closeTime)
        // Advanced per-doctor slot restrictions cannot be treated as a full shift.
        // Do not overstate availability until their semantics are modeled.
        if (!shift || !Array.isArray(schedule.breaks) ||
            (Array.isArray(schedule.slots) && schedule.slots.length > 0) ||
            (schedule.slots !== null && !Array.isArray(schedule.slots))) {
          excludedDoctorDays++
          continue
        }
        const unavailable = blocks.filter(b => b.doctorId === doctor.id).map(b => ({
          start: b.startAt.getTime(), end: b.endAt.getTime(),
        }))
        let valid = true
        for (const item of schedule.breaks) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) { valid = false; break }
          const value = item as Record<string, unknown>
          const breakStart = typeof value.start === 'string' ? kampalaClockInstant(day, value.start) : null
          const breakEnd = typeof value.end === 'string' ? kampalaClockInstant(day, value.end) : null
          if (breakStart === null || breakEnd === null || breakEnd <= breakStart) { valid = false; break }
          unavailable.push({ start: breakStart, end: breakEnd })
        }
        if (!valid) { excludedDoctorDays++; continue }
        available += availableMinutes([{ start: Math.max(shift.start, dayStart), end: Math.min(shift.end, dayEnd) }], unavailable)
        includedDoctorDays++
      }
      dayCursor += 86400000
    }
    res.json({
      startDate, endDate, activeDoctorCount: doctors.length,
      includedDoctorDays, excludedDoctorDays,
      availableMinutes: doctors.length > 0 && excludedDoctorDays === 0 ? available : null,
      partialKnownAvailableMinutes: available,
      utilizationPercent: null,
      basis: 'CONFIGURED_DOCTOR_TIME_MINUS_RECORDED_BLOCKS',
      disclaimer: 'Capacity excludes configured breaks, recorded blocked times and clinic-wide DAY_OFF exceptions. Unknown schedules, advanced slot restrictions or special-working-day rules make total capacity unavailable. This is configured availability, not confirmed attendance. Utilization is not calculated.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to calculate configured clinical capacity' })
  }
})

// Manager-controlled production targets are separate from appointment-volume capacity.
// Values are stored in existing app_settings; no migration or patient write required.
const practiceGoalSchema = z.object({
  weekdayProductionGoalUGX: z.number().int().min(0).max(1_000_000_000),
  saturdayProductionGoalUGX: z.number().int().min(0).max(1_000_000_000),
})

router.get('/practice-production-goals', requireAuth, async (_req, res) => {
  try {
    const rows = await prisma.appSetting.findMany({ where: { key: { in: ['practice_weekday_production_goal_ugx', 'practice_saturday_production_goal_ugx'] } } })
    const value = (key: string) => {
      const raw = rows.find(row => row.key === key)?.value
      if (raw === undefined) return null
      const parsed = Number(raw)
      return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
    }
    res.json({ weekdayProductionGoalUGX: value('practice_weekday_production_goal_ugx'), saturdayProductionGoalUGX: value('practice_saturday_production_goal_ugx') })
  } catch {
    res.status(500).json({ error: 'Unable to load practice production goals' })
  }
})

router.put('/practice-production-goals', requireAuth, adminOnly, auditLog('practice_production_goals'), async (req, res) => {
  const parsed = practiceGoalSchema.safeParse(req.body)
  if (!parsed.success) return res.status(400).json({ error: 'Both production goals must be whole UGX amounts between 0 and 1 billion' })
  const { weekdayProductionGoalUGX, saturdayProductionGoalUGX } = parsed.data
  try {
    // Once Business Goals versions exist they are the source of truth (with
    // effective dates and approval); the two legacy values are then read-only.
    const managed = await prisma.appSetting.findUnique({ where: { key: 'practice_business_goals_v1' } })
    if (managed && /"versions":\s*\[\s*\{/.test(managed.value)) {
      return res.status(409).json({ error: 'Production goals are managed in Practice Intelligence → Business Goals, where changes take effect on a set date after approval.' })
    }
    await prisma.$transaction([
      prisma.appSetting.upsert({ where: { key: 'practice_weekday_production_goal_ugx' }, create: { key: 'practice_weekday_production_goal_ugx', value: String(weekdayProductionGoalUGX) }, update: { value: String(weekdayProductionGoalUGX) } }),
      prisma.appSetting.upsert({ where: { key: 'practice_saturday_production_goal_ugx' }, create: { key: 'practice_saturday_production_goal_ugx', value: String(saturdayProductionGoalUGX) }, update: { value: String(saturdayProductionGoalUGX) } }),
    ])
    res.json(parsed.data)
  } catch {
    res.status(500).json({ error: 'Unable to save practice production goals' })
  }
})

// Financial activity is deliberately labelled separately from clinical production.
// Invoice creation date is not the date treatment was delivered, and payments
// received are cash collection, not production. Do not merge these into one KPI.
router.get('/practice-financial-activity', requireAuth, adminOnly, async (req, res) => {
  const dateSchema = z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })
  const parsed = dateSchema.safeParse(req.query)
  if (!parsed.success || parsed.data.startDate > parsed.data.endDate) {
    return res.status(400).json({ error: 'Provide a valid startDate and endDate (YYYY-MM-DD)' })
  }
  const start = new Date(parsed.data.startDate + 'T00:00:00+03:00')
  const end = new Date(parsed.data.endDate + 'T00:00:00+03:00')
  end.setUTCDate(end.getUTCDate() + 1)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end.getTime() <= start.getTime() || end.getTime() - start.getTime() > 31 * 86_400_000 || !isValidKampalaCalendarDate(parsed.data.startDate) || !isValidKampalaCalendarDate(parsed.data.endDate)) {
    return res.status(400).json({ error: 'Date range must be valid and no longer than 31 days' })
  }
  try {
    const [invoices, payments] = await Promise.all([
      prisma.invoice.aggregate({ where: { createdAt: { gte: start, lt: end }, status: { notIn: ['DRAFT', 'CANCELLED'] } }, _sum: { totalUGX: true }, _count: { _all: true } }),
      prisma.payment.aggregate({ where: { paidAt: { gte: start, lt: end } }, _sum: { amountUGX: true }, _count: { _all: true } }),
    ])
    res.json({
      startDate: parsed.data.startDate, endDate: parsed.data.endDate,
      invoicedUGX: invoices._sum.totalUGX ?? 0, invoicesCount: invoices._count._all,
      collectedUGX: payments._sum.amountUGX ?? 0, paymentsCount: payments._count._all,
      clinicalProductionUGX: null,
      productionAvailability: 'NOT_TRACKED',
      disclaimer: 'Invoiced is based on invoice creation date; collected is based on payment date. Neither is verified clinical production.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load practice financial activity' })
  }
})

// Evidence coverage only: appointment completion does not establish billable
// treatment value. Do not multiply scheduled service prices by completed visits.
router.get('/practice-production-evidence', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  }).safeParse(req.query)
  if (!parsed.success || parsed.data.startDate > parsed.data.endDate) {
    return res.status(400).json({ error: 'Provide valid startDate and endDate (YYYY-MM-DD)' })
  }
  const start = new Date(parsed.data.startDate + 'T00:00:00+03:00')
  const end = new Date(parsed.data.endDate + 'T00:00:00+03:00')
  end.setUTCDate(end.getUTCDate() + 1)
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) ||
      end.getTime() <= start.getTime() || end.getTime() - start.getTime() > 31 * 86_400_000 ||
      !isValidKampalaCalendarDate(parsed.data.startDate) ||
      !isValidKampalaCalendarDate(parsed.data.endDate)) {
    return res.status(400).json({ error: 'Invalid calendar date or range longer than 31 days' })
  }
  try {
    const completedStatuses = ['COMPLETED', 'DEPARTED'] as const
    const where = { startAt: { gte: start, lt: end }, status: { in: [...completedStatuses] } }
    const [completedVisits, linkedVisits, unlinkedVisits] = await Promise.all([
      prisma.appointment.count({ where }),
      prisma.appointment.count({ where: { ...where, treatmentPlanId: { not: null } } }),
      prisma.appointment.count({ where: { ...where, treatmentPlanId: null } }),
    ])
    res.json({
      startDate: parsed.data.startDate, endDate: parsed.data.endDate,
      completedVisits, linkedToTreatmentPlan: linkedVisits, withoutTreatmentPlan: unlinkedVisits,
      clinicalProductionUGX: null,
      disclaimer: 'Counts reflect current appointment status and scheduled date, not a verified historical treatment-completion ledger. Treatment-plan linkage does not prove delivery or price.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load production evidence coverage' })
  }
})

// Scheduled demand, not staffed capacity: uses each booking's actual time span.
// Overlaps are reported rather than assumed to represent additional chair capacity.
router.get('/practice-scheduled-demand', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Provide date (YYYY-MM-DD)' })
  const start = new Date(parsed.data.date + 'T00:00:00+03:00')
  const end = new Date(start.getTime() + 86_400_000)
  if (Number.isNaN(start.getTime()) || !isValidKampalaCalendarDate(parsed.data.date)) {
    return res.status(400).json({ error: 'Invalid calendar date' })
  }
  try {
    const bookings = await prisma.appointment.findMany({
      where: {
        startAt: { lt: end }, endAt: { gt: start },
        status: { notIn: ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW', 'IMPORTED'] },
      },
      select: { startAt: true, endAt: true, doctorId: true },
    })
    const intervals = bookings.map(b => ({
      start: Math.max(start.getTime(), b.startAt.getTime()),
      end: Math.min(end.getTime(), b.endAt.getTime()),
      doctorId: b.doctorId,
    })).filter(b => b.end > b.start)
    const bookedMinutes = Math.round(intervals.reduce((sum, b) => sum + (b.end - b.start) / 60000, 0))
    const doctorGroups = new Map<string, typeof intervals>()
    for (const interval of intervals) doctorGroups.set(interval.doctorId, [...(doctorGroups.get(interval.doctorId) ?? []), interval])
    let overlappingDoctorBookings = 0
    for (const group of doctorGroups.values()) {
      const sorted = [...group].sort((a, b) => a.start - b.start)
      for (let i = 0; i < sorted.length; i++) {
        if (sorted.slice(0, i).some(previous => previous.end > sorted[i].start)) overlappingDoctorBookings++
      }
    }
    res.json({
      date: parsed.data.date, scheduledAppointments: intervals.length,
      bookedMinutes, bookedHours: Math.round(bookedMinutes / 60 * 100) / 100,
      distinctAssignedDoctors: doctorGroups.size, overlappingDoctorBookings,
      staffedCapacityMinutes: null, utilizationPct: null,
      disclaimer: 'Scheduled minutes are booking demand, not actual treatment time or staffed chair capacity. Staff absences, working hours and chair availability are not incorporated.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load scheduled demand' })
  }
})

// Read-only roster coverage, not an assertion of staffed chair capacity.
router.get('/practice-roster-coverage', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Provide date (YYYY-MM-DD)' })
  const start = new Date(parsed.data.date + 'T00:00:00+03:00')
  if (Number.isNaN(start.getTime()) || !isValidKampalaCalendarDate(parsed.data.date)) {
    return res.status(400).json({ error: 'Invalid calendar date' })
  }
  const end = new Date(start.getTime() + 86_400_000)
  const dayOfWeek = new Date(parsed.data.date + 'T12:00:00+03:00').getUTCDay() // Kampala calendar day, not UTC midnight rollover
  try {
    const [doctors, blocked, attendance] = await Promise.all([
      prisma.doctor.findMany({
        where: { isActive: true, user: { isActive: true } },
        select: { id: true, workingDays: true, workingHours: true, schedules: { where: { dayOfWeek }, select: { isOpen: true, openTime: true, closeTime: true, breaks: true } } },
      }),
      prisma.blockedTime.findMany({ where: { startAt: { lt: end }, endAt: { gt: start } }, select: { doctorId: true, startAt: true, endAt: true } }),
      prisma.staffAttendance.count({ where: { attendanceDate: start, status: 'PRESENT' } }),
    ])
    const scheduledDoctorIds: string[] = []
    const unavailableDoctorIds: string[] = []
    const parseDays = (raw: string): number[] => {
      try { const days: unknown = JSON.parse(raw); return Array.isArray(days) ? days.filter((v): v is number => Number.isInteger(v) && v >= 0 && v <= 6) : [] }
      catch { return [] }
    }
    for (const doctor of doctors) {
      const override = doctor.schedules[0]
      const works = override ? override.isOpen : parseDays(doctor.workingDays).includes(dayOfWeek)
      if (!works) continue
      scheduledDoctorIds.push(doctor.id)
      if (blocked.some(b => b.doctorId === doctor.id)) unavailableDoctorIds.push(doctor.id)
    }
    res.json({
      date: parsed.data.date, activeDoctors: doctors.length,
      scheduledDoctors: scheduledDoctorIds.length,
      doctorsWithAnyBlockedTime: unavailableDoctorIds.length,
      presentStaffAttendanceRecords: attendance,
      staffedCapacityMinutes: null, chairCapacity: null, utilizationPct: null,
      disclaimer: 'Scheduled doctors, blocked periods and staff check-ins are partial evidence only. A blocked interval is not necessarily a full-day absence; staff attendance includes non-doctors. No verified chair capacity or utilization is inferred.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load roster coverage' })
  }
})

// Gross doctor schedule minutes only: no chair, break, absence or utilization assumptions.
router.get('/practice-doctor-schedule-minutes', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Provide date (YYYY-MM-DD)' })
  const start = new Date(parsed.data.date + 'T00:00:00+03:00')
  if (Number.isNaN(start.getTime()) || !isValidKampalaCalendarDate(parsed.data.date)) {
    return res.status(400).json({ error: 'Invalid calendar date' })
  }
  const weekday = new Date(parsed.data.date + 'T12:00:00+03:00').getUTCDay()
  const minutes = (value: unknown): number | null => {
    if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null
    const [hour, minute] = value.split(':').map(Number)
    return hour * 60 + minute
  }
  try {
    const doctors = await prisma.doctor.findMany({
      where: { isActive: true, user: { isActive: true } },
      select: { workingDays: true, workingHours: true, schedules: { where: { dayOfWeek: weekday }, select: { isOpen: true, openTime: true, closeTime: true, breaks: true } } },
    })
    let grossScheduledMinutes = 0
    let doctorsWithValidHours = 0
    let doctorsWithUnverifiedHours = 0
    for (const doctor of doctors) {
      const override = doctor.schedules[0]
      let days: unknown = null
      let hours: unknown = null
      try { days = JSON.parse(doctor.workingDays); hours = JSON.parse(doctor.workingHours) } catch { /* missing schedule evidence */ }
      const working = override ? override.isOpen : Array.isArray(days) && days.includes(weekday)
      if (!working) continue
      const fallback = hours && typeof hours === 'object' ? hours as { start?: unknown; end?: unknown } : {}
      const open = minutes(override ? override.openTime : fallback.start)
      const close = minutes(override ? override.closeTime : fallback.end)
      if (open === null || close === null || close <= open) { doctorsWithUnverifiedHours++; continue }
      grossScheduledMinutes += close - open
      doctorsWithValidHours++
    }
    res.json({
      date: parsed.data.date, doctorsWithValidHours, doctorsWithUnverifiedHours,
      grossScheduledDoctorMinutes: grossScheduledMinutes,
      grossScheduledDoctorHours: Math.round(grossScheduledMinutes / 60 * 100) / 100,
      staffedCapacityMinutes: null, chairCapacity: null, utilizationPct: null,
      disclaimer: 'Gross scheduled doctor hours exclude breaks, blocked times, absences, special days and chair constraints. They are NOT available clinical capacity; invalid or missing schedules are omitted and counted separately.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load doctor schedule minutes' })
  }
})

// Union of blocked intervals per doctor, clipped to the Kampala reporting date.
// This is a blocked-time observation, not a deduction from verified staffed capacity.
router.get('/practice-blocked-doctor-minutes', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Provide date (YYYY-MM-DD)' })
  const start = new Date(parsed.data.date + 'T00:00:00+03:00')
  if (Number.isNaN(start.getTime()) || !isValidKampalaCalendarDate(parsed.data.date)) {
    return res.status(400).json({ error: 'Invalid calendar date' })
  }
  const end = new Date(start.getTime() + 86_400_000)
  try {
    const blocked = await prisma.blockedTime.findMany({
      where: { startAt: { lt: end }, endAt: { gt: start }, doctor: { isActive: true } },
      select: { doctorId: true, startAt: true, endAt: true },
    })
    const grouped = new Map<string, { start: number; end: number }[]>()
    for (const block of blocked) {
      const a = Math.max(start.getTime(), block.startAt.getTime())
      const b = Math.min(end.getTime(), block.endAt.getTime())
      if (b <= a) continue
      grouped.set(block.doctorId, [...(grouped.get(block.doctorId) ?? []), { start: a, end: b }])
    }
    let blockedMinutes = 0
    for (const intervals of grouped.values()) {
      const sorted = intervals.sort((a, b) => a.start - b.start)
      let from = sorted[0].start
      let to = sorted[0].end
      for (const interval of sorted.slice(1)) {
        if (interval.start <= to) to = Math.max(to, interval.end)
        else { blockedMinutes += (to - from) / 60000; from = interval.start; to = interval.end }
      }
      blockedMinutes += (to - from) / 60000
    }
    res.json({
      date: parsed.data.date, doctorsWithBlockedTime: grouped.size,
      blockedIntervals: blocked.length, uniqueBlockedDoctorMinutes: Math.round(blockedMinutes),
      staffedCapacityMinutes: null, utilizationPct: null,
      disclaimer: 'Blocked minutes are clipped to the calendar day and deduplicated per doctor. They are not limited to working hours, so do not subtract this total directly from scheduled doctor hours.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load blocked doctor minutes' })
  }
})

// Intersection of verified daily doctor schedule windows with blocked intervals.
// Does not account for breaks, attendance, special days or chair constraints.
router.get('/practice-scheduled-block-overlap', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Provide date (YYYY-MM-DD)' })
  const start = new Date(parsed.data.date + 'T00:00:00+03:00')
  if (Number.isNaN(start.getTime()) || !isValidKampalaCalendarDate(parsed.data.date)) {
    return res.status(400).json({ error: 'Invalid calendar date' })
  }
  const end = new Date(start.getTime() + 86_400_000)
  const weekday = new Date(parsed.data.date + 'T12:00:00+03:00').getUTCDay()
  const clock = (value: unknown): number | null => {
    if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null
    const [h, m] = value.split(':').map(Number)
    return h * 60 + m
  }
  try {
    const [doctors, blocks] = await Promise.all([
      prisma.doctor.findMany({
        where: { isActive: true, user: { isActive: true } },
        select: { id: true, workingDays: true, workingHours: true, schedules: { where: { dayOfWeek: weekday }, select: { isOpen: true, openTime: true, closeTime: true } } },
      }),
      prisma.blockedTime.findMany({
        where: { startAt: { lt: end }, endAt: { gt: start }, doctor: { isActive: true } },
        select: { doctorId: true, startAt: true, endAt: true },
      }),
    ])
    let grossScheduledMinutes = 0
    let blockedWithinScheduleMinutes = 0
    let doctorsWithUnknownHours = 0
    for (const doctor of doctors) {
      let days: unknown = null
      let hours: unknown = null
      try { days = JSON.parse(doctor.workingDays); hours = JSON.parse(doctor.workingHours) } catch { /* incomplete evidence */ }
      const schedule = doctor.schedules[0]
      const working = schedule ? schedule.isOpen : Array.isArray(days) && days.includes(weekday)
      if (!working) continue
      const fallback = hours && typeof hours === 'object' ? hours as { start?: unknown; end?: unknown } : {}
      const open = clock(schedule ? schedule.openTime : fallback.start)
      const close = clock(schedule ? schedule.closeTime : fallback.end)
      if (open === null || close === null || close <= open) { doctorsWithUnknownHours++; continue }
      grossScheduledMinutes += close - open
      const from = start.getTime() + open * 60000
      const to = start.getTime() + close * 60000
      const intervals = blocks.filter(b => b.doctorId === doctor.id).map(b => ({
        a: Math.max(from, b.startAt.getTime()), b: Math.min(to, b.endAt.getTime()),
      })).filter(b => b.b > b.a).sort((a, b) => a.a - b.a)
      if (!intervals.length) continue
      let a = intervals[0].a
      let b = intervals[0].b
      for (const interval of intervals.slice(1)) {
        if (interval.a <= b) b = Math.max(b, interval.b)
        else { blockedWithinScheduleMinutes += (b - a) / 60000; a = interval.a; b = interval.b }
      }
      blockedWithinScheduleMinutes += (b - a) / 60000
    }
    res.json({
      date: parsed.data.date, grossScheduledMinutes,
      blockedWithinScheduleMinutes: Math.round(blockedWithinScheduleMinutes),
      scheduleMinusBlockedMinutes: Math.round(grossScheduledMinutes - blockedWithinScheduleMinutes),
      doctorsWithUnknownHours, staffedCapacityMinutes: null, utilizationPct: null,
      disclaimer: 'Schedule-minus-blocked minutes are provisional: breaks, attendance, special days, absences and chair availability are not included. Do not interpret as verified staffed capacity.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load schedule and block overlap' })
  }
})

// Clinic special-day evidence is reported separately from doctor-level availability.
router.get('/practice-special-day-evidence', requireAuth, adminOnly, async (req, res) => {
  const parsed = z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }).safeParse(req.query)
  if (!parsed.success) return res.status(400).json({ error: 'Provide date (YYYY-MM-DD)' })
  const start = new Date(parsed.data.date + 'T00:00:00+03:00')
  if (Number.isNaN(start.getTime()) || !isValidKampalaCalendarDate(parsed.data.date)) {
    return res.status(400).json({ error: 'Invalid calendar date' })
  }
  try {
    const specialDay = await prisma.specialDay.findUnique({
      where: { date: start },
      select: { type: true, openTime: true, closeTime: true },
    })
    res.json({
      date: parsed.data.date,
      specialDay: specialDay ? { type: specialDay.type, openTime: specialDay.openTime, closeTime: specialDay.closeTime } : null,
      affectsClinicSchedule: specialDay?.type === 'DAY_OFF' || specialDay?.type === 'SPECIAL_WORKING',
      doctorAvailabilityMinutes: null, staffedCapacityMinutes: null,
      disclaimer: 'Clinic-wide special days are schedule evidence only. They do not verify doctor attendance, chair availability, or individual doctor exceptions. No capacity is inferred.',
    })
  } catch {
    res.status(500).json({ error: 'Unable to load special day evidence' })
  }
})

router.get('/booking-settings', requireAuth, async (_req, res) => {
  try {
    const setting = await prisma.appSetting.findUnique({ where: { key: 'allow_overlapping_appointments' } })
    res.json({ allowOverlapping: setting?.value === 'true' })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/booking-settings', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const { allowOverlapping } = req.body as { allowOverlapping: boolean }
    await prisma.appSetting.upsert({
      where:  { key: 'allow_overlapping_appointments' },
      update: { value: String(!!allowOverlapping) },
      create: { key: 'allow_overlapping_appointments', value: String(!!allowOverlapping) },
    })
    res.json({ allowOverlapping: !!allowOverlapping })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ── Feedback summary ──────────────────────────────────────────────────────────
router.get('/feedback/summary', requireAuth, async (req, res) => {
  try {
    const startDate = (req.query.startDate as string) || ''
    const endDate   = (req.query.endDate   as string) || ''

    const where: any = {}
    if (startDate || endDate) {
      where.submittedAt = {}
      if (startDate) where.submittedAt.gte = new Date(startDate)
      if (endDate) {
        const end = new Date(endDate); end.setHours(23, 59, 59, 999)
        where.submittedAt.lte = end
      }
    }

    const feedback = await prisma.patientFeedback.findMany({
      where,
      include: {
        patient: { select: { firstName: true, lastName: true } },
        appointment: {
          include: {
            doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
          },
        },
      },
      orderBy: { submittedAt: 'desc' },
    })

    const total     = feedback.length
    const avgRating = total > 0 ? +(feedback.reduce((s, f) => s + f.rating, 0) / total).toFixed(1) : 0

    const breakdown: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    feedback.forEach(f => { breakdown[f.rating] = (breakdown[f.rating] || 0) + 1 })

    const doctorMap = new Map<string, { name: string; total: number; count: number }>()
    feedback.forEach(f => {
      const doc = (f.appointment as any)?.doctor
      if (!doc) return
      const key  = doc.id as string
      const name = `Dr. ${doc.user.firstName} ${doc.user.lastName}`
      if (!doctorMap.has(key)) doctorMap.set(key, { name, total: 0, count: 0 })
      const entry = doctorMap.get(key)!
      entry.total += f.rating; entry.count += 1
    })
    const byDoctor = Array.from(doctorMap.values())
      .map(d => ({ name: d.name, avgRating: +(d.total / d.count).toFixed(1), count: d.count }))
      .sort((a, b) => b.avgRating - a.avgRating)

    const recent = feedback.slice(0, 20).map(f => ({
      id:          f.id,
      patientName: `${f.patient.firstName} ${f.patient.lastName}`,
      rating:      f.rating,
      comment:     f.comment ?? null,
      channel:     f.channel,
      submittedAt: f.submittedAt,
    }))

    res.json({ totalReviews: total, avgRating, breakdown, byDoctor, recent })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
