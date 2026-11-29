import { describe, expect, it } from 'vitest'
import { appointmentTemplateParams, sameDayTemplateParams, verifiedTemplates, validateVerifiedTemplate } from './verified-templates'

describe('verified Meta template contracts', () => {
  for (const [name, entry] of Object.entries(verifiedTemplates)) {
    it(`validates ${name} parameter count`, () => {
      const params = entry.parameters.map(p => `synthetic-${p}`)
      expect(() => validateVerifiedTemplate(name, params)).not.toThrow()
      expect(() => validateVerifiedTemplate(name, [...params, 'extra'])).toThrow()
      if (params.length) {
        expect(() => validateVerifiedTemplate(name, params.slice(1))).toThrow()
        expect(() => validateVerifiedTemplate(name, [' ', ...params.slice(1)])).toThrow()
      }
    })
  }
  it('rejects the previous three-parameter booking confirmation', () => {
    expect(() => validateVerifiedTemplate('cc_booking_confirmation', ['Test', '10 AM', 'Doctor'])).toThrow()
  })
  it('preserves existing unknown legacy configurations', () => {
    expect(() => validateVerifiedTemplate('legacy_template', ['synthetic'])).not.toThrow()
  })
})

it('maps booking confirmations and next-day reminders in catalog order without treatment details', () => {
  expect(appointmentTemplateParams({
    recipient: 'Synthetic Adult', date: '29 November', time: '10:00 am', doctor: 'Dr Test',
  })).toEqual(['Synthetic Adult', '29 November', '10:00 am', 'scheduled', 'Dr Test'])
})

it('maps the guardian and adult same-day variants separately', () => {
  const details = { recipient: 'Synthetic Recipient', doctor: 'Dr Test', time: '10:00 am' }
  expect(sameDayTemplateParams(details)).toEqual(['Synthetic Recipient', 'Dr Test', '10:00 am'])
  expect(sameDayTemplateParams({ ...details, patient: 'Synthetic Patient' }))
    .toEqual(['Synthetic Recipient', 'Synthetic Patient', 'Dr Test', '10:00 am'])
})
