import { describe, expect, it } from 'vitest'
import { acquisitionMilestones, growthDateRange } from './growth-overview.service'

const at = (value: string) => new Date(value)
const date = at('2026-12-01T00:00:00Z')
const lead = (id: string, patient: string | null, replied = false, verified = true) => ({
  id, createdAt: date, firstHumanReplyAt: replied ? at('2026-12-01T01:00:00Z') : null,
  lastInboundReplyAt: replied ? at('2026-12-01T02:00:00Z') : null,
  convertedToPatientId: patient,
  stageHistory: verified ? [{ toStage: 'CONVERTED', reason: 'staff_verified_patient_booking', changedBy: 'staff', changedAt: date }] : [],
})
const appointment = (patientId: string, startAt: string, status: string, createdAt = date) => ({ patientId, startAt: at(startAt), status, createdAt })

describe('growth acquisition milestones', () => {
  it('counts direct bookings without inventing engagement; rates cannot exceed 100%', () => {
    const result = acquisitionMilestones([lead('a','p1',true),lead('b','p2'),lead('c','p3')], [
      appointment('p1','2026-12-02T09:00:00Z','CONFIRMED'),
      appointment('p2','2026-12-03T09:00:00Z','DEPARTED'),
      appointment('p3','2026-12-04T09:00:00Z','NO_SHOW'),
    ])
    expect(result).toMatchObject({ newEnquiries: 3, engaged: 1, booked: 3, attended: 1 })
    expect(result.records).toEqual([expect.objectContaining({ id: 'a', engaged: true, booked: true, attended: false }), expect.objectContaining({ id: 'b', engaged: false, booked: true, attended: true }), expect.objectContaining({ id: 'c', engaged: false, booked: true, attended: false })])
    expect(result.rates.engagedToBooked).toBe(1)
    expect(result.rates.bookedToAttended).toBe(1/3)
  })
  it('excludes unverified links, cancellations and appointments created before enquiry', () => {
    const result = acquisitionMilestones([lead('a','p1',true), lead('b','p2',false,false)], [
      appointment('p1','2026-11-30T09:00:00Z','DEPARTED'),
      appointment('p1','2026-12-02T09:00:00Z','CANCELLED'),
      appointment('p1','2026-12-03T09:00:00Z','CONFIRMED',at('2026-11-29T00:00:00Z')),
      appointment('p2','2026-12-03T09:00:00Z','DEPARTED'),
    ])
    expect(result).toMatchObject({ newEnquiries: 2, engaged: 1, booked: 0, attended: 0 })
    expect(result.rates.bookedToAttended).toBeNull()
  })
  it('does not treat a staff greeting without a reply as engagement', () => {
    const item = { ...lead('a',null,true), lastInboundReplyAt: null }
    expect(acquisitionMilestones([item],[]).engaged).toBe(0)
  })
  it('counts multiple appointments for the same verified enquiry only once', () => {
    const result = acquisitionMilestones([lead('a','p1',true)],[
      appointment('p1','2026-12-02T09:00:00Z','DEPARTED'),
      appointment('p1','2026-12-03T09:00:00Z','DEPARTED'),
    ])
    expect(result).toMatchObject({booked:1, attended:1})
  })
  it('uses inclusive end of Kampala day, not next midnight', () => {
    expect(growthDateRange().lte!.toISOString()).toMatch(/T20:59:59.999Z$/)
  })
})
