import { describe, expect, it, vi } from 'vitest'

vi.mock('../../lib/prisma', () => ({ prisma: {} }))

import { summarizeHostedDistribution, summarizeByProvider, HOSTED_MODEL_TARGETS } from './meta-usage.routes'

const row = (model: string, requests: number, provider: string | null = 'openai') => ({
  provider, model, requests, inputTokens: requests * 1_000, cachedInputTokens: 0, outputTokens: requests * 100,
})

describe('hosted model distribution', () => {
  it('reports shares among hosted text models only, against the stated targets', () => {
    const result = summarizeHostedDistribution([
      row('deepseek-flash', 90), row('gpt-5.6-luna', 9), row('gpt-5.6-sol', 1),
      row('local', 500), row('whisper-1', 20), row('text-embedding-ada-002', 40),
    ])
    expect(result.map(r => [r.model, r.sharePercent, r.targetPercent])).toEqual([
      ['deepseek-flash', 90, 90], ['gpt-5.6-luna', 9, 9], ['gpt-5.6-sol', 1, 1],
    ])
    expect(Object.values(HOSTED_MODEL_TARGETS).reduce((a, b) => a + b, 0)).toBe(100)
  })

  it('prices each model at its own rate', () => {
    const [deepseek, luna, sol] = summarizeHostedDistribution([row('deepseek-flash', 10), row('gpt-5.6-luna', 10), row('gpt-5.6-sol', 10)])
    // 10k input + 1k output per model.
    expect(deepseek.estimatedCostUsd).toBeCloseTo(0.0042, 4)
    expect(luna.estimatedCostUsd).toBeCloseTo(0.0032, 4)
    expect(sol.estimatedCostUsd).toBeCloseTo(0.06, 4)
  })

  it('returns zero shares when there is no hosted traffic', () => {
    expect(summarizeHostedDistribution([row('local', 3)]).every(r => r.sharePercent === 0 && r.requests === 0)).toBe(true)
  })
})

describe('spend by provider', () => {
  it('groups requests and estimated spend by provider and flags unpriced models', () => {
    const result = summarizeByProvider([
      row('gpt-5.6-luna', 10), row('whisper-1', 2), row('deepseek-flash', 5, 'deepseek'), row('local', 7, 'local'),
    ])
    expect(result).toEqual([
      { provider: 'openai', requests: 12, estimatedCostUsd: 0.0032, unpricedRequests: 2 },
      { provider: 'local', requests: 7, estimatedCostUsd: 0, unpricedRequests: 0 },
      { provider: 'deepseek', requests: 5, estimatedCostUsd: 0.0021, unpricedRequests: 0 },
    ])
  })
})
