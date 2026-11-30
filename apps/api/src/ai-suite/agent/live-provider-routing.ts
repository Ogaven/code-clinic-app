import { prisma } from '../../lib/prisma'

export const SARAH_ROUTING_KEY = 'sarah_provider_routing'

/**
 * Administrator-controlled routing, stored in AppSetting so ordinary routing
 * changes never need a redeploy. Patient-linked DeepSeek is deliberately NOT a
 * setting here: it is gated by written controller approval (see
 * ai-workload-routing.ts), never by a dashboard checkbox.
 */
export type OpenAiTier = 'luna' | 'sol'
export type AiRoutingSettings = {
  /** Read-only service/availability Sarah enquiries use the lightweight route. */
  routineLuna: boolean
  /** Fixed public prompts may use DeepSeek Flash first. */
  publicDeepSeek: boolean
  /** Staff-only, de-identified internal drafting may use DeepSeek Flash first. */
  internalDeepSeek: boolean
  /** Default OpenAI tier for Sarah conversations and the staff assistant. */
  conversationModel: OpenAiTier
  /** Escalate clinical-concern turns and failed verifications to Sol. */
  solEscalation: boolean
  /** One bounded fallback attempt to another provider/model on transient failure. */
  hostedFallback: boolean
}

export const defaultRouting: AiRoutingSettings = Object.freeze({
  routineLuna: true,
  publicDeepSeek: false,
  internalDeepSeek: false,
  conversationModel: 'luna',
  solEscalation: true,
  hostedFallback: true,
}) as AiRoutingSettings

// Used whenever the stored setting is unreadable or malformed: the
// pre-optimisation behaviour (flagship model, no new provider paths).
export const conservativeRouting: AiRoutingSettings = Object.freeze({
  routineLuna: false,
  publicDeepSeek: false,
  internalDeepSeek: false,
  conversationModel: 'sol',
  solEscalation: true,
  hostedFallback: false,
}) as AiRoutingSettings

const BOOLEAN_KEYS = ['routineLuna', 'publicDeepSeek', 'internalDeepSeek', 'solEscalation', 'hostedFallback'] as const

/** Validates a partial settings object. Returns null when any field is invalid. */
export function parseRoutingSettings(value: unknown, base: AiRoutingSettings = defaultRouting): AiRoutingSettings | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  const allowed = new Set<string>([...BOOLEAN_KEYS, 'conversationModel'])
  if (Object.keys(input).some(key => !allowed.has(key))) return null
  const result: AiRoutingSettings = { ...base }
  for (const key of BOOLEAN_KEYS) {
    if (key in input) {
      if (typeof input[key] !== 'boolean') return null
      result[key] = input[key] as boolean
    }
  }
  if ('conversationModel' in input) {
    if (input.conversationModel !== 'luna' && input.conversationModel !== 'sol') return null
    result.conversationModel = input.conversationModel
  }
  return result
}

export async function readSarahRouting(): Promise<AiRoutingSettings> {
  try {
    const setting = await prisma.appSetting.findUnique({ where: { key: SARAH_ROUTING_KEY } })
    if (!setting) return { ...defaultRouting }
    const value = JSON.parse(setting.value)
    // Settings saved before these controls existed always carried both flags.
    if (typeof value?.routineLuna !== 'boolean' || typeof value?.publicDeepSeek !== 'boolean') {
      return { ...conservativeRouting }
    }
    return parseRoutingSettings(value) ?? { ...conservativeRouting }
  } catch {
    return { ...conservativeRouting }
  }
}

export function openAiModelForTier(tier: OpenAiTier): 'gpt-5.6-luna' | 'gpt-5.6-sol' {
  return tier === 'sol' ? 'gpt-5.6-sol' : 'gpt-5.6-luna'
}

const routineQuestions = new Set([
  'what services do you offer',
  'what services are available',
  'what dental services are available',
  'can you tell me about your services',
  'what are your prices',
  'do you have a price list',
  'what does dental cleaning cost',
  'what does teeth whitening cost',
  'how much does dental cleaning cost',
  'how much does teeth whitening cost',
  'what dental services do you offer',
  'what services does code clinic offer',
  'do you offer dental cleaning',
  'do you offer teeth whitening',
  'how much is a cleaning',
  'how much is dental cleaning',
  'how much is teeth whitening',
])

function normalizeStandaloneMessage(text: string): string {
  return text.trim().toLowerCase().replace(/[?.!]+$/, '').trim()
}

export function matchLocalCourtesyReply(text: string, hasPreviousReply: boolean): string | null {
  const message = normalizeStandaloneMessage(text)
  if (!hasPreviousReply && ['hi', 'hello', 'hey', 'hullo'].includes(message)) {
    return 'Hi! I’m Sarah from Code Clinic. How can I help you today? 😊'
  }
  if (hasPreviousReply && ['thanks', 'thank you', 'thanks sarah', 'thank you sarah'].includes(message)) {
    return 'You’re welcome! 😊'
  }
  return null
}

export function isRoutineServiceQuestion(text: string, bookingState: string): boolean {
  if (bookingState !== 'IDLE') return false
  return routineQuestions.has(normalizeStandaloneMessage(text))
}

const availabilityQuestions = new Set([
  'what appointments are available for dental cleaning',
  'are there any appointments available for dental cleaning',
  'do you have availability for dental cleaning',
  'what appointments are available for teeth whitening',
  'are there any appointments available for teeth whitening',
  'do you have availability for teeth whitening',
])

export function isRoutineAvailabilityQuestion(text: string, bookingState: string): boolean {
  return bookingState === 'IDLE' && availabilityQuestions.has(normalizeStandaloneMessage(text))
}
