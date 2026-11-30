import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'

// ── Mocks ────────────────────────────────────────────────────────────────────
// All DB/Redis/WhatsApp/OpenAI dependencies of agent.service.ts are mocked —
// this test never touches a real database or makes a real network call
// (enforced further by the global no-real-sends fetch guard).

const responsesCreate = vi.fn()
const chatCreate = vi.fn()

vi.mock('openai', () => {
  return {
    default: vi.fn().mockImplementation(() => ({
      responses: { create: responsesCreate },
      chat: { completions: { create: chatCreate } },
    })),
  }
})

const prismaMock = {
  appSetting: { findUnique: vi.fn().mockResolvedValue(null) },
  aiUsageLog: { create: vi.fn().mockResolvedValue({}), upsert: vi.fn().mockResolvedValue({}) },
  aiConversation: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  aiMessage: {
    findFirst: vi.fn().mockResolvedValue(null), // no post-booking short-circuit, no prior failed fallback
    findMany:  vi.fn().mockResolvedValue([]),   // empty conversation history by default
    create:    vi.fn().mockResolvedValue({}),
  },
  patient: {
    findMany: vi.fn().mockResolvedValue([]), // resolveTextingPatient / guardian dependents — no patient on file
  },
  service: {
    findMany: vi.fn().mockResolvedValue([{ name: 'Dental Cleaning', priceUGX: 80000, durationMins: 45 }]),
  },
  doctor: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  workingHours: {
    findMany: vi.fn().mockResolvedValue([]),
  },
  aiKnowledgeBase: {
    findMany: vi.fn().mockResolvedValue([]),
  },
}

vi.mock('../lib/prisma', () => ({ prisma: prismaMock }))
vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }))

vi.mock('../ai-suite/whatsapp/whatsapp.service', () => ({
  sendWhatsAppMessage: vi.fn().mockResolvedValue(undefined),
  sendWhatsAppTemplate: vi.fn().mockResolvedValue(undefined),
  containsPhrase: () => false,
}))

vi.mock('../../services/agent/guards/anti-hallucination', () => ({
  antiHallucinationGuard: vi.fn().mockResolvedValue({ safe: true }),
}))

afterEach(() => { vi.unstubAllEnvs() })

describe('getAgentReplyV2OpenAI — shared runtime used by every patient channel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    responsesCreate.mockReset()
    chatCreate.mockReset()
    process.env.OPENAI_API_KEY = 'test-key-not-real'
    prismaMock.aiMessage.findFirst.mockResolvedValue(null)
    prismaMock.aiMessage.findMany.mockResolvedValue([])
    prismaMock.patient.findMany.mockResolvedValue([])
    prismaMock.service.findMany.mockResolvedValue([{ name: 'Dental Cleaning', priceUGX: 80000, durationMins: 45 }])
    prismaMock.doctor.findMany.mockResolvedValue([])
    prismaMock.workingHours.findMany.mockResolvedValue([])
    prismaMock.aiKnowledgeBase.findMany.mockResolvedValue([])
  })

  it.each(['WHATSAPP', 'WEBSITE', 'FACEBOOK', 'INSTAGRAM'])('serves the approved %s address locally without an AI credential', async channel => {
    vi.stubEnv('OPENAI_API_KEY', '')
    vi.stubEnv('DEEPSEEK_API_KEY', '')
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    expect(await getAgentReplyV2OpenAI('synthetic-conversation', 'synthetic-sender', 'What is your address?!', channel))
      .toContain('Kiira Road')
    expect(responsesCreate).not.toHaveBeenCalled()
    expect(chatCreate).not.toHaveBeenCalled()
    expect(prismaMock.aiUsageLog.upsert).not.toHaveBeenCalled()
    expect(prismaMock.aiUsageLog.create).toHaveBeenCalledWith({
      data: { provider: 'local', workload: 'PUBLIC_FAQ', channel, model: 'local' },
    })
  })

  it('reads current public hours from the schedule and makes no AI call', async () => {
    prismaMock.workingHours.findMany.mockResolvedValueOnce(Array.from({ length: 7 }, (_, dayOfWeek) => ({
      dayOfWeek, isOpen: dayOfWeek > 0, openTime: '08:00', closeTime: '17:00',
    })))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const reply = await getAgentReplyV2OpenAI('synthetic-hours', 'synthetic-sender', 'What are your opening hours?', 'WEBSITE')
    expect(reply).toContain('Sunday: Closed')
    expect(reply).toContain('Monday: 08:00–17:00')
    expect(responsesCreate).not.toHaveBeenCalled()
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('asks reception to confirm incomplete hours without calling a provider', async () => {
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const reply = await getAgentReplyV2OpenAI('missing-hours', 'synthetic-sender', 'What are your opening hours?', 'WEBSITE')
    expect(reply).toContain('confirm our opening hours')
    expect(responsesCreate).not.toHaveBeenCalled()
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('keeps private booking requests on the existing runtime even with a configured DeepSeek key', async () => {
    vi.stubEnv('HYBRID_AI_ENABLED', 'true')
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-key')
    responsesCreate.mockResolvedValueOnce({ output: [], output_text: 'How can I help with your booking?', usage: {} })
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('booking-conversation', 'synthetic-sender', 'Can I change my existing appointment?', 'WHATSAPP')
    expect(responsesCreate).toHaveBeenCalledTimes(1)
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('calls OpenAI (never Anthropic) and returns the model reply, with prior conversation history included in the request', async () => {
    responsesCreate.mockResolvedValueOnce({
      output: [],
      output_text: 'Sure! We have a slot tomorrow at 10am. <reply>Sure! We have a slot tomorrow at 10am 😊</reply>'.includes('<reply>')
        ? 'Sure! We have a slot tomorrow at 10am 😊'
        : 'Sure! We have a slot tomorrow at 10am 😊',
      usage: { input_tokens: 100, output_tokens: 20 },
    })
    prismaMock.aiMessage.findMany.mockResolvedValueOnce([
      { role: 'USER', content: 'Hi, do you have anything tomorrow?' },
    ])

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const reply = await getAgentReplyV2OpenAI('conv-1', '+256700000001', 'Do you have anything tomorrow?', 'WHATSAPP')

    expect(reply).toContain('tomorrow')
    expect(responsesCreate).toHaveBeenCalledTimes(1)

    const call = responsesCreate.mock.calls[0][0]
    expect(call.model).toMatch(/^gpt-/) // OpenAI model, not claude-*
    const inputText = JSON.stringify(call.input)
    expect(inputText).toContain('do you have anything tomorrow')
    expect(inputText.toLowerCase()).not.toContain('claude')
  })

  it('grounds Sarah on the same ranked AiKnowledgeBase retrieval used by the Knowledge Trainer', async () => {
    responsesCreate.mockResolvedValueOnce({ output: [], output_text: 'Our cancellation policy is 24 hours.', usage: {} })
    prismaMock.aiKnowledgeBase.findMany.mockResolvedValueOnce([
      { id: 'less-relevant', title: 'General policy', content: 'Appointments may be changed.', sourceUrl: null },
      { id: 'best-match', title: 'Cancellation policy', content: 'Please give 24 hours notice before cancelling an appointment.', sourceUrl: null },
    ])

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('conv-kb', '+256700000009', 'What is your cancellation policy notice?', 'WEBSITE')

    expect(prismaMock.aiKnowledgeBase.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 15 }))
    const call = responsesCreate.mock.calls[0][0]
    const prompt = JSON.stringify(call.input)
    expect(prompt).toContain('Cancellation policy')
    expect(prompt).toContain('24 hours notice')
  })

  it('never imports or references @anthropic-ai/sdk to produce this reply (structural: mocking only "openai" is sufficient for the call to succeed)', async () => {
    responsesCreate.mockResolvedValueOnce({ output: [], output_text: 'Hello! 😊', usage: {} })
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    // If this module still imported @anthropic-ai/sdk at runtime, Node would
    // need to resolve that package — it's been removed from package.json/
    // node_modules by this same change, so any lingering import would throw
    // a module-resolution error here, not a normal mocked response.
    await expect(getAgentReplyV2OpenAI('conv-2', '+256700000002', 'Please tell me about clinic parking', 'WHATSAPP')).resolves.toBe('Hello! 😊')
  })

  it('answers an initial greeting and a standalone thank-you locally', async () => {
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await expect(getAgentReplyV2OpenAI('greeting', 'synthetic-sender', 'Hello!', 'FACEBOOK'))
      .resolves.toContain('Sarah from Code Clinic')
    prismaMock.aiMessage.findFirst.mockResolvedValueOnce({ content: 'Here are the opening hours.' })
    await expect(getAgentReplyV2OpenAI('acknowledgement', 'synthetic-sender', 'Thank you!', 'INSTAGRAM'))
      .resolves.toBe('You’re welcome! 😊')
    expect(responsesCreate).not.toHaveBeenCalled()
  })

  it.each(['WHATSAPP', 'WEBSITE', 'FACEBOOK', 'INSTAGRAM'])(
    'uses Luna with only the read-only service tool for an exact idle service question on %s',
    async channel => {
      responsesCreate.mockResolvedValueOnce({ output: [], output_text: '<reply>We can help with dental cleaning. 😊</reply>' })
      const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
      await getAgentReplyV2OpenAI('synthetic-service', 'synthetic-sender', 'How much does dental cleaning cost?', channel)
      expect(responsesCreate).toHaveBeenCalledWith(expect.objectContaining({
        model: 'gpt-5.6-luna', max_output_tokens: 512,
        tools: [expect.objectContaining({ name: 'search_services' })],
      }))
    },
  )

  it('omits earlier conversation text from standalone routine enquiries', async () => {
    prismaMock.aiMessage.findMany.mockResolvedValueOnce([
      { role: 'USER', content: 'Synthetic earlier private context' },
      { role: 'AGENT', content: 'Earlier reply' },
    ])
    responsesCreate.mockResolvedValueOnce({ output: [], output_text: 'Reception can help.' })
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-history', 'synthetic-sender', 'How much does dental cleaning cost?', 'INSTAGRAM')
    const call = responsesCreate.mock.calls[0][0]
    expect(call.input).toHaveLength(2)
    expect(JSON.stringify(call.input)).not.toContain('Synthetic earlier private context')
    expect(call.input[1]).toEqual({ role: 'user', content: 'How much does dental cleaning cost?' })
  })

  it('records one provider usage event without including message text', async () => {
    responsesCreate.mockResolvedValueOnce({
      output: [], output_text: 'Provider output stays out of usage records',
      usage: { input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 40 } },
    })
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-usage', 'synthetic-sender', 'How much does dental cleaning cost?', 'INSTAGRAM')
    expect(prismaMock.aiUsageLog.upsert).toHaveBeenCalledTimes(1)
    const item = prismaMock.aiUsageLog.upsert.mock.calls[0][0]
    expect(item.where.id).toBe(item.create.id)
    expect(item.create).toMatchObject({
      channel: 'INSTAGRAM', workload: 'SARAH_CONVERSATION', provider: 'openai', model: 'gpt-5.6-luna',
      inputTokens: 100, cachedInputTokens: 40, outputTokens: 10, totalTokens: 110, succeeded: true,
    })
    expect(item.create.durationMs).toBeGreaterThanOrEqual(0)
    expect(JSON.stringify(item)).not.toMatch(/Provider output|How much does|synthetic-sender/)
  })

  it('rejects a booking tool call during a routine availability enquiry', async () => {
    responsesCreate.mockResolvedValueOnce({
      output: [{ type: 'function_call', name: 'book_appointment', call_id: 'synthetic', arguments: '{}' }],
    })
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-availability', 'synthetic-sender',
      'Do you have availability for dental cleaning?', 'INSTAGRAM')
    expect(responsesCreate).toHaveBeenCalledTimes(1)
    expect(responsesCreate.mock.calls[0][0].model).toBe('gpt-5.6-luna')
    expect(responsesCreate.mock.calls[0][0].tools.map((tool: { name: string }) => tool.name))
      .toEqual(['search_services', 'check_availability'])
    expect(prismaMock.aiConversation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { agentEnabled: false, status: 'HUMAN_TAKEOVER' },
    }))
  })

  it('honors an administrator disabling the routine model without a process restart', async () => {
    prismaMock.appSetting.findUnique.mockResolvedValueOnce({ value: '{"routineLuna":false,"publicDeepSeek":false}' })
    responsesCreate.mockResolvedValueOnce({ output: [], output_text: '<reply>Hello!</reply>' })
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-toggle', 'synthetic-sender', 'Do you offer dental cleaning?', 'INSTAGRAM')
    expect(responsesCreate.mock.calls[0][0].tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'book_appointment' }),
    ]))
  })

  it('does not replay a routine failure on a more expensive model', async () => {
    responsesCreate.mockRejectedValueOnce(Object.assign(new Error('Synthetic timeout'), { status: 503 }))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-handoff', 'synthetic-sender', 'Do you offer dental cleaning?', 'FACEBOOK')
    expect(responsesCreate).toHaveBeenCalledTimes(1)
    expect(prismaMock.aiConversation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { agentEnabled: false, status: 'HUMAN_TAKEOVER' },
    }))
  })

  it('OPENAI_401_TEST — an authentication error from the provider falls back gracefully, does not throw, and logs internally rather than crashing the caller', async () => {
    const authError = Object.assign(new Error('401 Unauthorized: Invalid API key'), { status: 401 })
    responsesCreate.mockRejectedValueOnce(authError)

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const reply = await getAgentReplyV2OpenAI('conv-3', '+256700000003', 'How much is a cleaning?', 'WHATSAPP')

    expect(reply).toBe(`Thank you for your message. Our reception team will assist you shortly.`)
  })

  it('OPENAI_429_TEST — a rate-limit error falls back gracefully without throwing', async () => {
    const rateLimitError = Object.assign(new Error('429 Too Many Requests'), { status: 429 })
    responsesCreate.mockRejectedValueOnce(rateLimitError)

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await expect(getAgentReplyV2OpenAI('conv-4', '+256700000004', 'Hi', 'WHATSAPP')).resolves.toBeTypeOf('string')
  })

  it('OPENAI_500_TEST — a server error falls back gracefully without throwing', async () => {
    const serverError = Object.assign(new Error('500 Internal Server Error'), { status: 500 })
    responsesCreate.mockRejectedValueOnce(serverError)

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await expect(getAgentReplyV2OpenAI('conv-5', '+256700000005', 'Hi', 'WHATSAPP')).resolves.toBeTypeOf('string')
  })

  it('OPENAI_TIMEOUT_TEST — a network timeout falls back gracefully without throwing', async () => {
    responsesCreate.mockRejectedValueOnce(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }))

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await expect(getAgentReplyV2OpenAI('conv-6', '+256700000006', 'Hi', 'WHATSAPP')).resolves.toBeTypeOf('string')
  })

  it('OPENAI_EMPTY_RESPONSE_TEST — an empty output_text does not crash and produces a safe, non-empty reply', async () => {
    responsesCreate.mockResolvedValueOnce({ output: [], output_text: '', usage: {} })

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const reply = await getAgentReplyV2OpenAI('conv-7', '+256700000007', 'Hi', 'WHATSAPP')
    expect(reply.length).toBeGreaterThan(0)
  })

  it('does not send a duplicate outbound message or corrupt the conversation on failure — only the caller persists messages, and the function itself never calls sendWhatsAppMessage on the failure path', async () => {
    const { sendWhatsAppMessage } = await import('../ai-suite/whatsapp/whatsapp.service')
    responsesCreate.mockRejectedValueOnce(new Error('500 Internal Server Error'))

    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('conv-8', '+256700000008', 'Hi', 'WHATSAPP')

    expect(sendWhatsAppMessage).not.toHaveBeenCalled()
  })
})

describe('getAgentReplyV2OpenAI — central model routing (synthetic conversations)', () => {
  const reply = (text: string) => ({ output: [], output_text: `<reply>${text}</reply>`, usage: { input_tokens: 50, output_tokens: 10 } })
  const workloads = () => prismaMock.aiUsageLog.upsert.mock.calls.map(call => call[0].create.workload)

  beforeEach(() => {
    vi.clearAllMocks()
    responsesCreate.mockReset()
    chatCreate.mockReset()
    process.env.OPENAI_API_KEY = 'test-key-not-real'
    prismaMock.appSetting.findUnique.mockResolvedValue(null)
    prismaMock.aiMessage.findFirst.mockResolvedValue(null)
    prismaMock.aiMessage.findMany.mockResolvedValue([])
    prismaMock.patient.findMany.mockResolvedValue([])
  })

  it('uses Luna by default for full conversations with static instructions first for prompt caching', async () => {
    responsesCreate.mockResolvedValueOnce(reply('Happy to help you book!'))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-default', 'synthetic-default-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    const call = responsesCreate.mock.calls[0][0]
    expect(call.model).toBe('gpt-5.6-luna')
    expect(call.prompt_cache_key).toBe('codeclinic-sarah-v2')
    expect(call.input[1].content).toContain('OUTPUT FORMAT')
    expect(call.input[2].content).not.toContain('OUTPUT FORMAT')
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('follows an administrator switching the conversation model to Sol without a restart', async () => {
    prismaMock.appSetting.findUnique.mockResolvedValue({ value: JSON.stringify({ routineLuna: true, publicDeepSeek: false, conversationModel: 'sol' }) })
    responsesCreate.mockResolvedValueOnce(reply('Happy to help!'))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-sol', 'synthetic-sol-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    expect(responsesCreate.mock.calls[0][0].model).toBe('gpt-5.6-sol')
  })

  it('falls back to the flagship model when the stored setting is unreadable', async () => {
    prismaMock.appSetting.findUnique.mockRejectedValue(new Error('synthetic database outage'))
    responsesCreate.mockResolvedValueOnce(reply('Happy to help!'))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-outage', 'synthetic-outage-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    expect(responsesCreate.mock.calls[0][0].model).toBe('gpt-5.6-sol')
  })

  it('escalates a clinical-concern turn to Sol and attributes it as an escalation', async () => {
    responsesCreate.mockResolvedValueOnce(reply('I am sorry you are in pain. Let me get the team to help.'))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-clinical', 'synthetic-clinical-sender', 'My tooth has severe pain and swelling right now', 'WHATSAPP')
    expect(responsesCreate.mock.calls[0][0].model).toBe('gpt-5.6-sol')
    expect(workloads()).toEqual(['SARAH_CONVERSATION_ESCALATION'])
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('retries one model round on Sol after a transient Luna failure without duplicating the reply', async () => {
    const { sendWhatsAppMessage } = await import('../ai-suite/whatsapp/whatsapp.service')
    responsesCreate
      .mockRejectedValueOnce(Object.assign(new Error('synthetic overload'), { status: 503 }))
      .mockResolvedValueOnce(reply('Happy to help you book!'))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const result = await getAgentReplyV2OpenAI('synthetic-fallback', 'synthetic-fallback-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    expect(result).toBe('Happy to help you book!')
    expect(responsesCreate.mock.calls.map(call => call[0].model)).toEqual(['gpt-5.6-luna', 'gpt-5.6-sol'])
    expect(workloads()).toEqual(['SARAH_CONVERSATION', 'SARAH_CONVERSATION_FALLBACK'])
    expect(sendWhatsAppMessage).not.toHaveBeenCalled()
    expect(prismaMock.aiConversation.updateMany).not.toHaveBeenCalled()
  })

  it('hands off after at most two calls when both models fail', async () => {
    responsesCreate.mockRejectedValue(Object.assign(new Error('synthetic overload'), { status: 503 }))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const result = await getAgentReplyV2OpenAI('synthetic-double-failure', 'synthetic-double-failure-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    expect(responsesCreate).toHaveBeenCalledTimes(2)
    expect(result).toBe('Thank you for your message. Our reception team will assist you shortly.')
    expect(prismaMock.aiConversation.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { agentEnabled: false, status: 'HUMAN_TAKEOVER' },
    }))
  })

  it('does not fall back after a non-transient error', async () => {
    responsesCreate.mockRejectedValueOnce(Object.assign(new Error('synthetic bad request'), { status: 400 }))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    await getAgentReplyV2OpenAI('synthetic-400', 'synthetic-400-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    expect(responsesCreate).toHaveBeenCalledTimes(1)
  })

  it('regenerates a reply that failed verification once on Sol before any hand-off', async () => {
    // The real anti-hallucination guard blocks a price no tool verified.
    responsesCreate
      .mockResolvedValueOnce(reply('A cleaning is 10,000 UGX.'))
      .mockResolvedValueOnce(reply('Let me check the exact price for you.'))
    const { getAgentReplyV2OpenAI } = await import('../ai-suite/agent/agent.service')
    const result = await getAgentReplyV2OpenAI('synthetic-guard', 'synthetic-guard-sender', 'I would like to book a cleaning next week', 'WHATSAPP')
    expect(result).toBe('Let me check the exact price for you.')
    expect(responsesCreate.mock.calls.map(call => call[0].model)).toEqual(['gpt-5.6-luna', 'gpt-5.6-sol'])
    expect(workloads()).toEqual(['SARAH_CONVERSATION', 'SARAH_CONVERSATION_ESCALATION'])
  })
})

