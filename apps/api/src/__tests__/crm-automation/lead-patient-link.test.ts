import { describe, expect, it, vi, beforeEach } from 'vitest'
const { prismaMock, convert } = vi.hoisted(() => ({
  prismaMock: { lead: { findMany: vi.fn() }, leadStageHistory: { findFirst: vi.fn() } },
  convert: vi.fn(),
}))
vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('../../crm-automation/lead-stage.service', () => ({ convertLeadOnBooking: convert }))
import { resolveQualifiedLeadForPatient, checkAndConvertLeadOnBooking, checkAndConvertLeadOnTreatmentStart, checkAndConvertLeadsForPatients } from '../../crm-automation/lead-patient-link.service'
const patient = { id: 'p1', phone: '+256700000000' }
const linked = { id: 'lead-1', status: 'QUALIFIED', acquisitionCategory: 'NEW_PATIENT', acquisitionReviewedAt: new Date(), convertedToPatientId: patient.id }
beforeEach(() => { vi.resetAllMocks() })
describe('verified patient attribution', () => {
  it('never searches or links by phone', async () => {
    prismaMock.lead.findMany.mockResolvedValue([])
    expect(await resolveQualifiedLeadForPatient(patient)).toBeNull()
    expect(prismaMock.lead.findMany).toHaveBeenCalledWith({ where: { convertedToPatientId: 'p1' }, take: 2 })
    expect(prismaMock.leadStageHistory.findFirst).not.toHaveBeenCalled()
  })
  it('rejects ambiguous and unreviewed links', async () => {
    prismaMock.lead.findMany.mockResolvedValueOnce([linked, {...linked,id:'second'}]).mockResolvedValueOnce([{...linked,acquisitionReviewedAt:null}])
    expect(await resolveQualifiedLeadForPatient(patient)).toBeNull()
    expect(await resolveQualifiedLeadForPatient(patient)).toBeNull()
  })
  it('rejects a legacy ID without explicit staff verification', async () => {
    prismaMock.lead.findMany.mockResolvedValue([linked])
    prismaMock.leadStageHistory.findFirst.mockResolvedValue(null)
    await checkAndConvertLeadOnBooking(patient)
    expect(convert).not.toHaveBeenCalled()
  })
  it('only converts a uniquely staff-verified link', async () => {
    prismaMock.lead.findMany.mockResolvedValue([linked])
    prismaMock.leadStageHistory.findFirst.mockResolvedValue({id:'evidence'})
    await checkAndConvertLeadOnBooking(patient)
    await checkAndConvertLeadOnTreatmentStart(patient)
    await checkAndConvertLeadsForPatients([patient])
    expect(convert).toHaveBeenCalledTimes(3)
    expect(convert).toHaveBeenCalledWith(linked.id)
  })
  it('never revives lost or already-converted leads', async () => {
    prismaMock.lead.findMany.mockResolvedValueOnce([{...linked,status:'LOST'}]).mockResolvedValueOnce([{...linked,status:'CONVERTED'}])
    await checkAndConvertLeadOnBooking(patient)
    await checkAndConvertLeadOnTreatmentStart(patient)
    expect(convert).not.toHaveBeenCalled()
  })
})
