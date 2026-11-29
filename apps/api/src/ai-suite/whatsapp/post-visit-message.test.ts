import { afterEach, describe, expect, it, vi } from 'vitest'
import { sendPostVisitMessage } from './post-visit-message'

const { sendWhatsAppMessage, sendWhatsAppTemplate, hasOpenWhatsAppWindow } = vi.hoisted(() => ({
  sendWhatsAppMessage: vi.fn().mockResolvedValue('wamid.text'),
  sendWhatsAppTemplate: vi.fn().mockResolvedValue('wamid.template'),
  hasOpenWhatsAppWindow: vi.fn(),
}))
vi.mock('./whatsapp.service', () => ({ sendWhatsAppMessage, sendWhatsAppTemplate }))
vi.mock('./customer-service-window', () => ({ hasOpenWhatsAppWindow, WhatsAppWindowClosedError: Error }))
const input = { to: '+256758000000', body: 'Synthetic appointment detail', appointmentId: 'visit-1', recipient: 'Test', doctor: 'Dr Test', requiresGuardian: false }

afterEach(() => {
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('post-visit template routing', () => {
  it('uses free-form with a stable appointment intent after a patient reply', async () => {
    hasOpenWhatsAppWindow.mockResolvedValue(true)
    expect(await sendPostVisitMessage(input)).toEqual({ wamid: 'wamid.text', timeline: input.body, usedTemplate: false })
    expect(sendWhatsAppMessage).toHaveBeenCalledWith(input.to, input.body, undefined, false, 'post-visit:visit-1')
    expect(sendWhatsAppTemplate).not.toHaveBeenCalled()
  })
  it('blocks out-of-window utility sends until separately authorized', async () => {
    vi.stubEnv('WA_ENABLE_PAID_POST_VISIT_FALLBACK', undefined)
    hasOpenWhatsAppWindow.mockResolvedValue(false)
    await expect(sendPostVisitMessage(input)).rejects.toThrow()
    expect(sendWhatsAppTemplate).not.toHaveBeenCalled()
    expect(sendWhatsAppMessage).not.toHaveBeenCalled()
  })
  it('uses the matching approved template with generic service wording and the same intent after authorization', async () => {
    vi.stubEnv('WA_ENABLE_PAID_POST_VISIT_FALLBACK', 'true')
    hasOpenWhatsAppWindow.mockResolvedValue(false)
    expect(await sendPostVisitMessage(input)).toMatchObject({ wamid: 'wamid.template', usedTemplate: true })
    expect(sendWhatsAppTemplate).toHaveBeenCalledWith(input.to, 'cc_post_appointment_followup', ['Test', 'scheduled', 'Dr Test'], false, undefined, 'post-visit:visit-1')
    expect(sendWhatsAppMessage).not.toHaveBeenCalled()
  })
  it('does not send the adult template to a guardian', async () => {
    vi.stubEnv('WA_ENABLE_PAID_POST_VISIT_FALLBACK', 'true')
    hasOpenWhatsAppWindow.mockResolvedValue(false)
    await expect(sendPostVisitMessage({ ...input, requiresGuardian: true })).rejects.toThrow()
    expect(sendWhatsAppTemplate).not.toHaveBeenCalled()
  })
})
