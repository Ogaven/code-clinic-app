import OpenAI from 'openai'
import { prisma } from '../../lib/prisma'
import { calculateAiUsageCostUsd } from '../../lib/ai-model-pricing'
import { trackProviderUsage } from '../../lib/track-provider-usage'
import { inspectAiLedgerReadiness } from './ai-budget-readiness'
import { createDeepSeekClient, completeDeepSeekTurn } from './deepseek-client'
import { readSarahRouting, type AiRoutingSettings } from './live-provider-routing'
import {
  AI_WORKLOADS, containsPersonalData, readinessFromState, resolveWorkloadRoute,
  type AiWorkloadId, type DeepSeekReadiness, type HostedModel, type HostedProvider, type RouteDecision,
} from './ai-workload-routing'

export type HostedTextMessage = { role: 'user' | 'assistant'; content: string }

export type HostedTextRequest = {
  workload: AiWorkloadId
  channel: string
  instructions: string
  messages: HostedTextMessage[]
  maxOutputTokens: number
  conversationId?: string
  /** Force the Sol escalation route (still subject to the admin setting). */
  escalate?: boolean
}

export type HostedTextResult = {
  text: string
  provider: HostedProvider
  model: HostedModel
  fallback: boolean
  route: RouteDecision
}

/** Errors that are safe to retry once on another provider or model. */
export function isTransientProviderError(error: unknown): boolean {
  if (error instanceof EmptyProviderReply) return true
  const ConnectionError = (OpenAI as { APIConnectionError?: new (...args: never[]) => Error }).APIConnectionError
  if (typeof ConnectionError === 'function' && error instanceof ConnectionError) return true // includes timeouts
  const status = (error as { status?: unknown } | null)?.status
  return typeof status === 'number' && (status === 408 || status === 429 || status >= 500)
}

export class EmptyProviderReply extends Error {
  constructor() { super('Provider returned no usable text') }
}

/** Current UTC-month DeepSeek spend estimated from logged token usage. */
export async function estimateDeepSeekMonthUsd(now = new Date()): Promise<number | null> {
  try {
    const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
    const rows = await prisma.aiUsageLog.groupBy({
      by: ['model'],
      where: { provider: 'deepseek', createdAt: { gte: monthStart } },
      _sum: { inputTokens: true, cachedInputTokens: true, outputTokens: true },
    })
    return calculateAiUsageCostUsd(rows.map(row => ({
      model: row.model,
      inputTokens: row._sum.inputTokens ?? 0,
      cachedInputTokens: row._sum.cachedInputTokens ?? 0,
      outputTokens: row._sum.outputTokens ?? 0,
    })))
  } catch {
    return null
  }
}

export async function gatherDeepSeekReadiness(): Promise<DeepSeekReadiness> {
  const [ledger, estimatedDeepSeekMonthUsd] = await Promise.all([
    inspectAiLedgerReadiness(prisma).catch(() => null),
    estimateDeepSeekMonthUsd(),
  ])
  return readinessFromState({ ledger, estimatedDeepSeekMonthUsd })
}

const NOT_READY: DeepSeekReadiness = { connectionReady: false, ledgerReconciled: false, remainingUsd: null }

/**
 * Decide the route for a workload. DeepSeek readiness (ledger and budget
 * queries) is only gathered when the decision could actually use DeepSeek.
 */
export async function routeWorkload(
  workload: AiWorkloadId,
  options: { escalate?: boolean; personalDataTexts?: Array<string | null | undefined>; settings?: AiRoutingSettings } = {},
): Promise<RouteDecision> {
  const settings = options.settings ?? await readSarahRouting()
  const personal = containsPersonalData(...(options.personalDataTexts ?? []))
  const probe = resolveWorkloadRoute(workload, settings,
    { connectionReady: true, ledgerReconciled: true, remainingUsd: Number.POSITIVE_INFINITY },
    { escalate: options.escalate, containsPersonalData: personal })
  if (probe.provider !== 'deepseek') return probe
  return resolveWorkloadRoute(workload, settings, await gatherDeepSeekReadiness().catch(() => NOT_READY),
    { escalate: options.escalate, containsPersonalData: personal })
}

let openAiClient: OpenAI | null = null
function getOpenAi(): OpenAI {
  const apiKey = process.env.OPENAI_API_KEY?.trim()
  if (!apiKey) throw new Error('OpenAI credentials unavailable')
  if (!openAiClient) openAiClient = new OpenAI({ apiKey, maxRetries: 0, timeout: 20_000 })
  return openAiClient
}

async function attempt(
  provider: HostedProvider,
  model: HostedModel,
  request: HostedTextRequest,
  workloadLabel: string,
): Promise<string> {
  const attribution = { workload: workloadLabel, channel: request.channel, conversationId: request.conversationId }
  if (provider === 'deepseek') {
    const { message } = await completeDeepSeekTurn(createDeepSeekClient(), model, {
      messages: [{ role: 'system', content: request.instructions }, ...request.messages],
    }, { ...attribution, maxTokens: request.maxOutputTokens })
    const text = (message.content ?? '').trim()
    if (!text) throw new EmptyProviderReply()
    return text
  }
  const response = await trackProviderUsage({ ...attribution, provider: 'openai', model }, () => getOpenAi().responses.create({
    model,
    instructions: request.instructions,
    input: request.messages,
    max_output_tokens: request.maxOutputTokens,
    // Stable per-workload key so repeated instructions hit the prompt cache.
    prompt_cache_key: `codeclinic-${request.workload.toLowerCase()}`,
  }))
  const text = (response.output_text ?? '').trim()
  if (!text) throw new EmptyProviderReply()
  return text
}

/**
 * Single-turn text generation with no tools and no side effects. At most two
 * provider calls: the routed primary and, only after a transient failure, one
 * fallback attempt. Callers perform any send or write exactly once, after this
 * resolves, so a fallback can never duplicate a message, booking or tool call.
 */
export async function completeHostedText(
  request: HostedTextRequest,
  options: { route?: RouteDecision } = {},
): Promise<HostedTextResult> {
  if (request.messages.length === 0 || request.messages.some(m => !m.content.trim())) {
    throw new Error('Hosted text requires non-empty messages')
  }
  const route = options.route ?? await routeWorkload(request.workload, {
    escalate: request.escalate,
    // Screen the conversation turns. Instructions are server-authored and may
    // carry approved public clinic knowledge (clinic phone, doctor names).
    personalDataTexts: AI_WORKLOADS[request.workload].dataClass === 'internal'
      ? request.messages.map(m => m.content)
      : [],
  })
  if (route.workload !== request.workload) throw new Error('Route does not match the requested workload')
  try {
    const text = await attempt(route.provider, route.model, request, request.workload)
    return { text, provider: route.provider, model: route.model, fallback: false, route }
  } catch (error) {
    if (!route.fallback || !isTransientProviderError(error)) throw error
    console.warn(`[HostedAI] ${request.workload} ${route.model} failed transiently; one fallback attempt on ${route.fallback.model}`)
  }
  const text = await attempt(route.fallback.provider, route.fallback.model, request, `${request.workload}_FALLBACK`)
  return { text, provider: route.fallback.provider, model: route.fallback.model, fallback: true, route }
}
