import { beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic patient only. Proves the birthday draft never sends the patient's
// name to any provider, and that age is only shared on an OpenAI route.
const { completeHostedText, routeWorkload } = vi.hoisted(() => ({
  completeHostedText: vi.fn(),
  routeWorkload: vi.fn(),
}))
vi.mock('../ai-suite/agent/hosted-text', () => ({ completeHostedText, routeWorkload }))
vi.mock('../lib/prisma', () => ({ prisma: {} }))
vi.mock('../ai-suite/whatsapp/whatsapp.service', () => ({
  sendWhatsAppMessage: vi.fn(), sendWhatsAppTemplate: vi.fn(), sendWhatsAppMessageDirect: vi.fn(),
}))
vi.mock('../services/patient-analytics.service', () => ({ getPatientsSeen: vi.fn(), splitNewAndReturning: vi.fn() }))
vi.mock('../crm-automation/consent-log.service', () => ({ getChannelConsentStatus: vi.fn() }))

import { draftBirthdayBody } from '../routes/campaigns'

const patient = { firstName: 'Zephyrine', dob: new Date('1990-01-01T00:00:00Z') }
const deepseekRoute = { workload: 'CAMPAIGN_COPY', provider: 'deepseek', model: 'deepseek-flash', fallback: null, reason: 'deepseek_first' }
const openaiRoute = { ...deepseekRoute, provider: 'openai', model: 'gpt-5.6-luna', reason: 'deepseek_disabled_by_administrator' }

beforeEach(() => { vi.clearAllMocks() })

describe('de-identified birthday drafts', () => {
  it('sends only a placeholder and substitutes the name locally', async () => {
    routeWorkload.mockResolvedValueOnce(deepseekRoute)
    completeHostedText.mockResolvedValueOnce({ text: 'Wishing you a bright year, {first_name}! Enjoy a free check-up this month.' })
    const draft = await draftBirthdayBody(patient, 'cheerful')
    expect(draft).toBe('Wishing you a bright year, Zephyrine! Enjoy a free check-up this month.')
    const [request, options] = completeHostedText.mock.calls[0]
    const sent = JSON.stringify(request)
    expect(sent).not.toContain('Zephyrine')
    expect(sent).not.toMatch(/turning \d+/)
    expect(sent).toContain('{first_name}')
    expect(options.route).toBe(deepseekRoute)
    expect(routeWorkload).toHaveBeenCalledWith('CAMPAIGN_COPY', { personalDataTexts: ['cheerful'] })
  })

  it('shares age only on an OpenAI route and still never the name', async () => {
    routeWorkload.mockResolvedValueOnce(openaiRoute)
    completeHostedText.mockResolvedValueOnce({ text: 'Happy days ahead, {first_name}!' })
    await draftBirthdayBody(patient)
    const sent = JSON.stringify(completeHostedText.mock.calls[0][0])
    expect(sent).not.toContain('Zephyrine')
  })

  it('rejects drafts with unresolved template tokens', async () => {
    routeWorkload.mockResolvedValueOnce(deepseekRoute)
    completeHostedText.mockResolvedValueOnce({ text: 'Hello {last_name}, happy birthday!' })
    expect(await draftBirthdayBody(patient)).toBeNull()
  })

  it('treats special replacement characters in names literally', async () => {
    routeWorkload.mockResolvedValueOnce(deepseekRoute)
    completeHostedText.mockResolvedValueOnce({ text: 'Cheers, {first_name}!' })
    expect(await draftBirthdayBody({ firstName: 'A$&B', dob: null })).toBe('Cheers, A$&B!')
  })
})
