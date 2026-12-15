import type { Prisma } from '@prisma/client'
import { normalizePhone, phoneVariants } from './phone'

export const demographicFields = [
  'firstName', 'lastName', 'phone', 'email', 'gender', 'dob', 'address', 'district',
  'nextOfKinName', 'nextOfKinPhone', 'nextOfKinRelation', 'allergies', 'medicalHistory', 'referralSource',
] as const

export function validPatientDob(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value + 'T00:00:00.000Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value &&
    value >= '1900-01-01' && value <= new Date(Date.now() + 3 * 3600000).toISOString().slice(0, 10)
}

export const normalizedName = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase()

export function samePatientName(a: {firstName: string; lastName: string}, b: {firstName: string; lastName: string}): boolean {
  return normalizedName(a.firstName) === normalizedName(b.firstName) && normalizedName(a.lastName) === normalizedName(b.lastName)
}

export async function lockPatientPhone(tx: Prisma.TransactionClient, phone: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${normalizePhone(phone)}))`
}

export async function patientPhoneCandidates(tx: Pick<Prisma.TransactionClient, 'patient'>, phone: string) {
  const variants = phoneVariants(phone)
  return variants.length ? tx.patient.findMany({ where: { phone: { in: variants } } }) : []
}

// No field values, names, notes, or contact information are copied into the audit payload.
export async function auditPatientChange(tx: Prisma.TransactionClient, userId: string, patientId: string, action: string, fields: string[], relatedPatientId?: string) {
  await tx.auditLog.create({ data: {
    userId, action, resource: 'PATIENT', resourceId: patientId, entityType: 'PATIENT', entityId: patientId,
    actionType: action, metadata: JSON.stringify({ changedFields: fields, ...(relatedPatientId ? { relatedPatientId } : {}) }),
  } })
}

export async function uniqueActivePatientForPhone(tx: Pick<Prisma.TransactionClient, 'patient'>, phone: string) {
  const candidates = await patientPhoneCandidates(tx, phone)
  return candidates.length === 1 && candidates[0].isActive ? candidates[0] : null
}
