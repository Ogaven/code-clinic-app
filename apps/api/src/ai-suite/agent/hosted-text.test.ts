import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Synthetic data only. No network: both SDK clients are mocked.
const { responsesCreate, chatCreate, constructed, prismaMock } = vi.hoisted(() => ({
  responsesCreate: vi.fn(),
  chatCreate: vi.fn(),
  constructed: [] as Array<{ baseURL?: string }>,
  prismaMock: {
    appSetting: { findUnique: vi.fn() },
    aiUsageLog: { upsert: vi.fn().mockResolvedValue({}), groupBy: vi.fn().mockResolvedValue([]) },
    $queryRaw: vi.fn(),
  },
}))

vi.mock('openai', () => {
  class APIConnectionError extends Error {}
  const OpenAI = vi.fn().mockImplementation((options: { baseURL?: string }) => {
    constructed.push(options)
    return { responses: { create: responsesCreate }, chat: { completions: { create: chatCreate } } }
  }) as unknown as { APIConnectionError: typeof APIConnectionError }
  OpenAI.APIConnectionError = APIConnectionError
  return { default: OpenAI }
})

vi.mock('../../lib/prisma', () => ({ prisma: prismaMock }))

import { completeHostedText, isTransientProviderError } from './hosted-text'

const deepSeekReply = (text: string) => ({
  model: 'deepseek-flash',
  choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 40, completion_tokens: 12 },
})
const openAiReply = (text: string) => ({ output_text: text, output: [], usage: { input_tokens: 40, output_tokens: 12 } })
const providerError = (status: number) => Object.assign(new Error('synthetic provider error'), { status })

function enableDeepSeek(settings: Record<string, unknown> = {}) {
  vi.stubEnv('HYBRID_AI_ENABLED', 'true')
  vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-deepseek-key')
  vi.stubEnv('OPENAI_API_KEY', 'synthetic-openai-key')
  prismaMock.appSetting.findUnique.mockResolvedValue({
    value: JSON.stringify({ routineLuna: true, publicDeepSeek: true, internalDeepSeek: true, ...settings }),
  })
  prismaMock.$queryRaw
    .mockResolvedValueOnce([{ openai_spent_usd: 0, deepseek_spent_usd: 0.4, historically_reconciled: true }])
    .mockResolvedValueOnce([{ count: 0n, amount: 0 }])
}

const knowledgeRequest = {
  workload: 'KNOWLEDGE_STUDIO' as const,
  channel: 'STAFF',
  instructions: 'Answer only from the fictional Orchid Clinic knowledge: Lantern Polish costs 42 credits.',
  messages: [{ role: 'user' as const, content: 'How much is the Lantern Polish?' }],
  maxOutputTokens: 128,
}

beforeEach(() => {
  responsesCreate.mockReset()
  chatCreate.mockReset()
  prismaMock.$queryRaw.mockReset()
  prismaMock.appSetting.findUnique.mockReset()
  prismaMock.aiUsageLog.upsert.mockClear()
  constructed.length = 0
})
afterEach(() => { vi.unstubAllEnvs() })

describe('completeHostedText', () => {
  it('uses DeepSeek Flash first for an approved internal workload', async () => {
    enableDeepSeek()
    chatCreate.mockResolvedValueOnce(deepSeekReply('It costs 42 credits.'))
    const result = await completeHostedText(knowledgeRequest)
    expect(result).toMatchObject({ text: 'It costs 42 credits.', provider: 'deepseek', model: 'deepseek-flash', fallback: false })
    expect(responsesCreate).not.toHaveBeenCalled()
    expect(chatCreate.mock.calls[0][0]).toMatchObject({ model: 'deepseek-flash', max_tokens: 128 })
    expect(prismaMock.aiUsageLog.upsert.mock.calls[0][0].create).toMatchObject({
      provider: 'deepseek', workload: 'KNOWLEDGE_STUDIO', channel: 'STAFF', model: 'deepseek-flash',
    })
  })

  it('makes exactly one Luna fallback attempt after a transient DeepSeek failure', async () => {
    enableDeepSeek()
    chatCreate.mockRejectedValueOnce(providerError(503))
    responsesCreate.mockResolvedValueOnce(openAiReply('It costs 42 credits.'))
    const result = await completeHostedText(knowledgeRequest)
    expect(result).toMatchObject({ provider: 'openai', model: 'gpt-5.6-luna', fallback: true })
    expect(chatCreate).toHaveBeenCalledTimes(1)
    expect(responsesCreate).toHaveBeenCalledTimes(1)
    const workloads = prismaMock.aiUsageLog.upsert.mock.calls.map(call => call[0].create.workload)
    expect(workloads).toEqual(['KNOWLEDGE_STUDIO', 'KNOWLEDGE_STUDIO_FALLBACK'])
  })

  it('never makes more than two provider calls', async () => {
    enableDeepSeek()
    chatCreate.mockRejectedValue(providerError(503))
    responsesCreate.mockRejectedValue(providerError(503))
    await expect(completeHostedText(knowledgeRequest)).rejects.toThrow('synthetic provider error')
    expect(chatCreate.mock.calls.length + responsesCreate.mock.calls.length).toBe(2)
  })

  it('does not fall back after a non-transient failure', async () => {
    enableDeepSeek()
    chatCreate.mockRejectedValueOnce(providerError(400))
    await expect(completeHostedText(knowledgeRequest)).rejects.toThrow()
    expect(responsesCreate).not.toHaveBeenCalled()
  })

  it('does not fall back when the administrator disables fallback', async () => {
    enableDeepSeek({ hostedFallback: false })
    chatCreate.mockRejectedValueOnce(providerError(503))
    await expect(completeHostedText(knowledgeRequest)).rejects.toThrow()
    expect(responsesCreate).not.toHaveBeenCalled()
  })

  it('keeps staff text containing personal data on OpenAI', async () => {
    enableDeepSeek()
    responsesCreate.mockResolvedValueOnce(openAiReply('That is not in the knowledge base.'))
    const result = await completeHostedText({
      ...knowledgeRequest,
      messages: [{ role: 'user', content: 'Can Mrs Nakato on +256 700 000000 get the polish?' }],
    })
    expect(result.provider).toBe('openai')
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('never sends a patient-linked workload to DeepSeek', async () => {
    enableDeepSeek()
    vi.stubEnv('DEEPSEEK_PATIENT_APPROVAL_REFERENCE', 'not-approved-in-code')
    responsesCreate.mockResolvedValueOnce(openAiReply('Hello Synthetic Patient, how are you feeling?'))
    const result = await completeHostedText({
      workload: 'FOLLOW_UP', channel: 'WHATSAPP',
      instructions: 'Write a short follow-up.', messages: [{ role: 'user', content: 'Synthetic follow-up' }], maxOutputTokens: 64,
    })
    expect(result).toMatchObject({ provider: 'openai', model: 'gpt-5.6-luna' })
    expect(chatCreate).not.toHaveBeenCalled()
    expect(constructed.some(options => options.baseURL?.includes('deepseek'))).toBe(false)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  it('stays on Luna without querying the ledger while DeepSeek is disabled', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-openai-key')
    prismaMock.appSetting.findUnique.mockResolvedValue(null)
    responsesCreate.mockResolvedValueOnce(openAiReply('Not in the knowledge base yet.'))
    const result = await completeHostedText(knowledgeRequest)
    expect(result).toMatchObject({ provider: 'openai', model: 'gpt-5.6-luna', fallback: false })
    expect(responsesCreate.mock.calls[0][0]).toMatchObject({ prompt_cache_key: 'codeclinic-knowledge_studio', max_output_tokens: 128 })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  it('stays on OpenAI when provider spending is not reconciled', async () => {
    vi.stubEnv('HYBRID_AI_ENABLED', 'true')
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-deepseek-key')
    vi.stubEnv('OPENAI_API_KEY', 'synthetic-openai-key')
    prismaMock.appSetting.findUnique.mockResolvedValue({ value: JSON.stringify({ routineLuna: true, publicDeepSeek: true, internalDeepSeek: true }) })
    prismaMock.$queryRaw
      .mockResolvedValueOnce([{ openai_spent_usd: 0, deepseek_spent_usd: 0, historically_reconciled: false }])
      .mockResolvedValueOnce([{ count: 0n, amount: 0 }])
    responsesCreate.mockResolvedValueOnce(openAiReply('It costs 42 credits.'))
    expect((await completeHostedText(knowledgeRequest)).route.reason).toBe('provider_spend_not_reconciled')
    expect(chatCreate).not.toHaveBeenCalled()
  })

  it('treats an empty reply as a transient failure eligible for one fallback', async () => {
    enableDeepSeek()
    chatCreate.mockResolvedValueOnce(deepSeekReply('   '))
    responsesCreate.mockResolvedValueOnce(openAiReply('It costs 42 credits.'))
    expect((await completeHostedText(knowledgeRequest)).fallback).toBe(true)
  })
})

describe('isTransientProviderError', () => {
  it.each([[408, true], [429, true], [500, true], [503, true], [400, false], [401, false], [404, false]])(
    'status %i -> %s', (status, expected) => {
      expect(isTransientProviderError(providerError(status))).toBe(expected)
    },
  )
})
