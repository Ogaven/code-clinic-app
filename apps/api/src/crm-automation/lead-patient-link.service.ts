// A telephone number identifies a contact, not a patient. Never automatically
// link or convert a prospective patient from shared-phone or legacy identity
// evidence. Staff can use the verified-booking workflow for ambiguous links.
import { prisma } from '../lib/prisma'
import { convertLeadOnBooking } from './lead-stage.service'
import type { Lead, Patient } from '@prisma/client'

export async function resolveQualifiedLeadForPatient(patient: Pick<Patient, 'id' | 'phone'>): Promise<Lead | null> {
  const matches = await prisma.lead.findMany({
    where: { convertedToPatientId: patient.id },
    take: 2,
  })
  if (matches.length !== 1) return null
  const lead = matches[0]
  if (lead.acquisitionCategory !== 'NEW_PATIENT' || !lead.acquisitionReviewedAt || !['NEW', 'CONTACTED', 'QUALIFIED'].includes(lead.status)) return null
  // Explicit legacy IDs were also set by phone matching. Require a staff
  // evidence record rather than assuming every stored ID was verified.
  const evidence = await prisma.leadStageHistory.findFirst({
    where: { leadId: lead.id, reason: 'staff_verified_patient_booking', changedBy: { not: null } },
  })
  return evidence ? lead : null
}

async function convertMatchingLead(patient: Pick<Patient, 'id' | 'phone'>): Promise<void> {
  const lead = await resolveQualifiedLeadForPatient(patient)
  if (lead) await convertLeadOnBooking(lead.id)
}

export async function checkAndConvertLeadOnBooking(patient: Pick<Patient, 'id' | 'phone'>): Promise<void> {
  await convertMatchingLead(patient)
}

export async function checkAndConvertLeadOnTreatmentStart(patient: Pick<Patient, 'id' | 'phone'>): Promise<void> {
  await convertMatchingLead(patient)
}

// Bulk variant — used by pipeline.ts's /treatment/bulk-status endpoint when
// multiple treatment plans move to "In Progress" at once. Runs the exact
// same per-patient matching + conversion as the single-plan path (so
// duplicate-conversion protection is identical), just fanned out over
// however many distinct patients were affected. Extracted here (rather than
// inlined in the route) so it's directly unit-testable without an HTTP harness.
export async function checkAndConvertLeadsForPatients(patients: Pick<Patient, 'id' | 'phone'>[]): Promise<void> {
  await Promise.all(patients.map(p => convertMatchingLead(p)))
}
