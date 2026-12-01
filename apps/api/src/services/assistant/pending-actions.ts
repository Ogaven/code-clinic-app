import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { AppointmentStatus, PrismaClient } from '@prisma/client'
import { checkAndConvertLeadOnBooking } from '../../crm-automation/lead-patient-link.service'
import { occupiesTime } from '../practice-intelligence/lifecycle'
import { createRecommendation, validRecommendation } from '../practice-intelligence/recommendations'

/**
 * Sarah never writes on her own. A write is first *prepared*: Sarah returns
 * a signed, short-lived, single-use proposal that the user reviews and
 * confirms in the chat. Only the confirm endpoint executes it, after
 * re-checking the user's current role and permissions, under an audit log.
 *
 * Nothing here contacts a patient, approves clinical production or touches
 * invoices or payments.
 */
export type ActionKind = 'create_recommendation' | 'update_appointment_status' | 'create_appointment' | 'pause_agent' | 'send_staff_message'

export type Proposal = {
  v: 1
  uid: string
  kind: ActionKind
  args: Record<string, unknown>
  /** Human-readable summary shown on the confirmation card. */
  summary: string
  exp: number
  nonce: string
}

const TTL_MS = 10 * 60_000

function secret(): string {
  const s = process.env.ASSISTANT_ACTION_SECRET || process.env.JWT_SECRET
  if (!s) throw new Error('Signing secret unavailable')
  return s
}

const b64 = (s: string) => Buffer.from(s).toString('base64url')
const sign = (body: string) => createHmac('sha256', secret()).update(body).digest('base64url')

export function issueProposal(uid: string, kind: ActionKind, args: Record<string, unknown>, summary: string, now = Date.now()): { token: string; proposal: Proposal } {
  const proposal: Proposal = { v: 1, uid, kind, args, summary, exp: now + TTL_MS, nonce: randomUUID() }
  const body = b64(JSON.stringify(proposal))
  return { token: `${body}.${sign(body)}`, proposal }
}

export function verifyProposal(token: unknown, uid: string, now = Date.now()): Proposal | { error: string } {
  if (typeof token !== 'string' || token.length > 8000 || !token.includes('.')) return { error: 'Invalid confirmation' }
  const [body, sig] = token.split('.')
  const expected = sign(body)
  if (!sig || sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return { error: 'Invalid confirmation' }
  let p: Proposal
  try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) } catch { return { error: 'Invalid confirmation' } }
  if (p.v !== 1 || p.uid !== uid) return { error: 'This confirmation belongs to another user' }
  if (p.exp < now) return { error: 'This confirmation has expired. Ask Sarah again.' }
  return p
}

export type Actor = { id: string; role: string; permissions: Record<string, boolean>; doctorId: string | null }

/** Whether a role may perform an action at all (checked again on confirm). */
export function mayPerform(kind: ActionKind, actor: Pick<Actor, 'role' | 'permissions'>): boolean {
  const perm = (key: string) => actor.permissions[key] !== false
  switch (kind) {
    case 'create_recommendation': case 'pause_agent': return actor.role === 'ADMIN'
    case 'create_appointment': return actor.role === 'ADMIN' || (actor.role === 'RECEPTIONIST' && perm('appointments'))
    case 'update_appointment_status': return actor.role === 'ADMIN' || (actor.role === 'RECEPTIONIST' && perm('appointments')) || actor.role === 'DOCTOR'
    case 'send_staff_message': return actor.role === 'ADMIN' || actor.role === 'RECEPTIONIST'
  }
}

const MESSAGE_HREF: Record<string, string> = { ADMIN: '/admin/notifications', RECEPTIONIST: '/receptionist/notifications', DOCTOR: '/doctor/notifications', ACCOUNTS: '/accounts/notifications' }

export const STATUS_CHOICES = ['CONFIRMED', 'IN_PROGRESS', 'CANCELLED', 'NO_SHOW'] as const

export type ExecResult = { ok: true; message: string; href?: string } | { ok: false; status: number; error: string }

const inflight = new Set<string>()

export async function execute(db: PrismaClient, p: Proposal, actor: Actor): Promise<ExecResult> {
  if (!mayPerform(p.kind, actor)) return { ok: false, status: 403, error: 'You do not have permission for this action.' }
  if (inflight.has(p.nonce)) return { ok: false, status: 409, error: 'This action is already being carried out.' }
  inflight.add(p.nonce)
  try {
    return await executeOnce(db, p, actor)
  } finally {
    inflight.delete(p.nonce)
  }
}

async function executeOnce(db: PrismaClient, p: Proposal, actor: Actor): Promise<ExecResult> {
  // Single use: a nonce that already has an audit record has been executed.
  const used = await db.auditLog.findFirst({ where: { resource: 'ASSISTANT_ACTION', resourceId: p.nonce }, select: { id: true } })
  if (used) return { ok: false, status: 409, error: 'This action has already been carried out.' }
  const audit = (notes: string, entityId?: string) => db.auditLog.create({ data: {
    userId: actor.id, action: 'CREATE', resource: 'ASSISTANT_ACTION', resourceId: p.nonce, entityType: 'ASSISTANT_ACTION', entityId: entityId ?? null,
    actionType: p.kind.toUpperCase(), notes: `Confirmed in Sarah: ${notes}`.slice(0, 1000), metadata: JSON.stringify({ kind: p.kind, args: p.args }),
  } })
  const a = p.args

  switch (p.kind) {
    case 'create_recommendation': {
      if (!validRecommendation(a as never)) return { ok: false, status: 400, error: 'The recommendation is no longer valid.' }
      const r = await createRecommendation(db, a as never, actor.id, 'Recommendation submitted for staff review via Sarah')
      if (!r.created) return { ok: false, status: 409, error: 'This recommendation is already waiting for review in the Action Centre.' }
      await audit(p.summary, r.task.id)
      return { ok: true, message: 'Submitted for review. Approve and assign it in Reviews.', href: '/practice-intelligence/reviews' }
    }
    case 'update_appointment_status': {
      const id = String(a.appointmentId ?? '')
      const status = String(a.status ?? '')
      if (!(STATUS_CHOICES as readonly string[]).includes(status)) return { ok: false, status: 400, error: 'That status cannot be set from Sarah.' }
      const appt = await db.appointment.findUnique({ where: { id }, select: { id: true, status: true, doctorId: true } })
      if (!appt) return { ok: false, status: 404, error: 'Appointment not found.' }
      if (actor.role === 'DOCTOR' && appt.doctorId !== actor.doctorId) return { ok: false, status: 403, error: 'You can only update your own appointments.' }
      if (appt.status === status) return { ok: false, status: 409, error: `The appointment is already ${status.toLowerCase().replace('_', ' ')}.` }
      await db.appointment.update({ where: { id }, data: { status: status as AppointmentStatus } })
      await audit(p.summary, id)
      return { ok: true, message: `Appointment marked ${status.toLowerCase().replace('_', ' ')}.` }
    }
    case 'create_appointment': {
      const service = await db.service.findUnique({ where: { id: String(a.serviceId ?? '') } })
      if (!service) return { ok: false, status: 404, error: 'Service not found.' }
      const startAt = new Date(String(a.startAt ?? ''))
      if (Number.isNaN(startAt.getTime()) || startAt.getTime() < Date.now() - 5 * 60_000) return { ok: false, status: 400, error: 'Choose a time in the future.' }
      const endAt = new Date(startAt.getTime() + service.durationMins * 60_000)
      const doctorId = String(a.doctorId ?? '')
      const patientId = String(a.patientId ?? '')
      const [clash, sameDay] = await Promise.all([
        db.appointment.findMany({ where: { doctorId, startAt: { lt: endAt }, endAt: { gt: startAt } }, select: { status: true } }),
        db.appointment.findMany({ where: { patientId, startAt: { gte: new Date(startAt.getTime() - 12 * 3_600_000), lt: new Date(startAt.getTime() + 12 * 3_600_000) } }, select: { status: true } }),
      ])
      if (clash.some(c => occupiesTime(c.status))) return { ok: false, status: 409, error: 'That time is no longer free for this dentist.' }
      if (sameDay.some(c => occupiesTime(c.status))) return { ok: false, status: 409, error: 'This patient already has an appointment around that time. Nothing was booked.' }
      const appt = await db.appointment.create({
        data: { patientId, doctorId, serviceId: service.id, startAt, endAt, status: 'PENDING', createdById: actor.id },
        include: { patient: { select: { id: true, firstName: true, lastName: true, phone: true } } },
      })
      checkAndConvertLeadOnBooking(appt.patient).catch((e: Error) => console.error('[Sarah] lead conversion failed:', e?.message))
      await audit(p.summary, appt.id)
      return { ok: true, message: 'Appointment booked as pending. Confirm it with the patient as usual.' }
    }
    case 'pause_agent': {
      const prompt = await db.agentPrompt.findFirst({ where: { type: String(a.agentType ?? '') } })
      if (!prompt) return { ok: false, status: 404, error: 'Agent not found.' }
      if (!prompt.isActive) return { ok: false, status: 409, error: `${prompt.name} is already paused.` }
      await db.agentPrompt.update({ where: { id: prompt.id }, data: { isActive: false } })
      await audit(p.summary, prompt.id)
      return { ok: true, message: `${prompt.name} paused.` }
    }
    case 'send_staff_message': {
      const role = String(a.targetRole ?? '')
      if (!['ADMIN', 'DOCTOR', 'RECEPTIONIST', 'ACCOUNTS'].includes(role)) return { ok: false, status: 400, error: 'Unknown staff group.' }
      const sender = await db.user.findUnique({ where: { id: actor.id }, select: { firstName: true, lastName: true } })
      const recipients = await db.user.findMany({ where: { role: role as never, isActive: true, id: { not: actor.id } }, select: { id: true } })
      await db.notification.createMany({ data: recipients.map(u => ({
        userId: u.id, type: 'MESSAGE', category: 'TASKS', priority: 'NORMAL',
        title: `Message from ${sender ? `${sender.firstName} ${sender.lastName}` : 'a colleague'}`, body: String(a.message ?? '').slice(0, 500), href: MESSAGE_HREF[role],
      })) })
      await audit(p.summary)
      return { ok: true, message: `Sent to ${recipients.length} ${role.toLowerCase()} ${recipients.length === 1 ? 'user' : 'users'}.` }
    }
  }
}
