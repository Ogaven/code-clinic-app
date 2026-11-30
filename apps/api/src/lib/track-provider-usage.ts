import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { prisma } from './prisma'

type Attribution = {
  provider?: 'openai' | 'deepseek' | 'elevenlabs'
  workload: string
  channel: string
  model: string
  conversationId?: string
}

type ResponseUsage = {
  input_tokens?: number
  prompt_tokens?: number
  output_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  input_tokens_details?: { cached_tokens?: number }
  prompt_cache_hit_tokens?: number
  prompt_tokens_details?: { cached_tokens?: number }
  output_tokens_details?: { reasoning_tokens?: number }
  completion_tokens_details?: { reasoning_tokens?: number }
}

export async function trackProviderUsage<T>(attribution: Attribution, request: () => PromiseLike<T>): Promise<T> {
  const id = randomUUID()
  const started = performance.now()
  let succeeded = false
  let toolCallCount = 0
  let usage: ResponseUsage | undefined
  try {
    const response = await request()
    usage = (response as { usage?: ResponseUsage } | null)?.usage
    const output = (response as { output?: Array<{ type: string }> } | null)?.output
    toolCallCount = Array.isArray(output) ? output.filter(item => item.type === 'function_call').length : 0
    succeeded = (response as { ok?: boolean } | null)?.ok !== false
    return response
  } finally {
    const inputTokens = usage?.input_tokens ?? usage?.prompt_tokens ?? 0
    const outputTokens = usage?.output_tokens ?? usage?.completion_tokens ?? 0
    try {
      await prisma.aiUsageLog.upsert({
        where: { id },
        update: {},
        create: {
          id,
          ...attribution,
          provider: attribution.provider ?? 'openai',
          durationMs: Math.round(performance.now() - started),
          inputTokens,
          cachedInputTokens: Math.min(inputTokens, Math.max(0, usage?.input_tokens_details?.cached_tokens ?? usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? 0)),
          outputTokens,
          reasoningTokens: usage?.output_tokens_details?.reasoning_tokens ?? usage?.completion_tokens_details?.reasoning_tokens ?? 0,
          totalTokens: usage?.total_tokens ?? inputTokens + outputTokens,
          toolCallCount,
          succeeded,
        },
      })
    } catch {
      console.warn('[AiUsage] Unable to record provider usage')
    }
  }
}

export function recordLocalReply(workload: string, channel: string): void {
  void (async () => {
    try {
      await prisma.aiUsageLog.create({
        data: { provider: 'local', model: 'local', workload, channel },
      })
    } catch {
      console.warn('[AiUsage] Unable to record local reply')
    }
  })()
}
