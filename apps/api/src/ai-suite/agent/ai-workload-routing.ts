import { AI_BUDGET_USD, getAiProviderConfiguration } from './provider-config'
import { openAiModelForTier, type AiRoutingSettings } from './live-provider-routing'

/**
 * Central registry of every hosted-AI workload in Code Clinic and the single
 * place that decides which provider and model serves it.
 *
 * Order of precedence for every request:
 *   1. Local deterministic replies (handled by callers before any provider).
 *   2. DeepSeek Flash, only where the data class permits it, the admin setting
 *      enables it, the connection is ready and the DeepSeek budget has headroom.
 *   3. OpenAI GPT-5.6 Luna (default hosted tier).
 *   4. OpenAI GPT-5.6 Sol (clinical work and verified escalations only).
 *
 * Specialised capabilities (speech-to-text, embeddings, vision, voice) stay on
 * the provider that actually supports them.
 */
export type DataClass = 'public' | 'internal' | 'patient'
export type HostedModel = 'deepseek-flash' | 'gpt-5.6-luna' | 'gpt-5.6-sol'
export type HostedProvider = 'deepseek' | 'openai'

type WorkloadDefinition = {
  label: string
  dataClass: DataClass
  /** Default OpenAI tier when DeepSeek is not used. 'conversation' follows the admin setting. */
  openAiTier: 'luna' | 'sol' | 'conversation'
  /** Fixed provider capability that DeepSeek does not offer. */
  specialized?: string
}

export const AI_WORKLOADS = Object.freeze({
  PUBLIC_GUIDANCE: { label: 'Fixed public guidance drafts', dataClass: 'public', openAiTier: 'luna' },
  KNOWLEDGE_STUDIO: { label: 'Knowledge Trainer (staff)', dataClass: 'internal', openAiTier: 'luna' },
  TREATMENT_DRAFT: { label: 'Treatment follow-up (generic style selection only)', dataClass: 'internal', openAiTier: 'luna' },
  CAMPAIGN_COPY: { label: 'Birthday campaign drafts (de-identified)', dataClass: 'internal', openAiTier: 'luna' },
  PRACTICE_INSIGHTS: { label: 'Practice Intelligence explanations (aggregate figures only)', dataClass: 'internal', openAiTier: 'luna' },
  SARAH_CONVERSATION: { label: 'Sarah patient conversations', dataClass: 'patient', openAiTier: 'conversation' },
  AVAILABILITY: { label: 'Sarah read-only availability', dataClass: 'patient', openAiTier: 'luna' },
  COMMENT_REPLY: { label: 'Facebook and Instagram comment replies', dataClass: 'patient', openAiTier: 'luna' },
  FOLLOW_UP: { label: 'Post-treatment follow-ups', dataClass: 'patient', openAiTier: 'luna' },
  STAFF_RELAY: { label: 'Staff advice relay', dataClass: 'patient', openAiTier: 'luna' },
  STAFF_ASSISTANT: { label: 'Staff assistant', dataClass: 'patient', openAiTier: 'conversation' },
  UNIFIED_AGENT: { label: 'Voice and test-call agent', dataClass: 'patient', openAiTier: 'conversation' },
  CLINICAL: { label: 'Clinical documentation', dataClass: 'patient', openAiTier: 'sol' },
  INBOUND_MEDIA: { label: 'Inbound patient images', dataClass: 'patient', openAiTier: 'luna', specialized: 'vision' },
  KNOWLEDGE_PROCESSING: { label: 'Knowledge image ingestion', dataClass: 'internal', openAiTier: 'luna', specialized: 'vision' },
  KNOWLEDGE_MEDIA: { label: 'Knowledge media extraction', dataClass: 'internal', openAiTier: 'luna', specialized: 'vision and transcription' },
  TRANSCRIPTION: { label: 'Voice note transcription', dataClass: 'patient', openAiTier: 'luna', specialized: 'speech-to-text' },
  EMBEDDINGS: { label: 'Knowledge embeddings', dataClass: 'internal', openAiTier: 'luna', specialized: 'embeddings' },
  VOICE: { label: 'Voice agent', dataClass: 'patient', openAiTier: 'luna', specialized: 'voice (ElevenLabs)' },
} satisfies Record<string, WorkloadDefinition>)

export type AiWorkloadId = keyof typeof AI_WORKLOADS

/**
 * Patient-linked DeepSeek processing requires appropriate provider terms and
 * written clinic-controller approval. Until a reference to that approval is
 * recorded in the server environment AND this code-level switch is changed in
 * a reviewed release, no patient data can be routed to DeepSeek.
 */
export const PATIENT_DEEPSEEK_CODE_APPROVAL = false as boolean

export function patientDeepSeekApproved(env: NodeJS.ProcessEnv = process.env): boolean {
  return PATIENT_DEEPSEEK_CODE_APPROVAL && Boolean(env.DEEPSEEK_PATIENT_APPROVAL_REFERENCE?.trim())
}

export type DeepSeekReadiness = {
  connectionReady: boolean
  ledgerReconciled: boolean
  /** Remaining DeepSeek allocation this UTC month (USD), or null if unknown. */
  remainingUsd: number | null
}

export type RouteDecision = {
  workload: AiWorkloadId
  provider: HostedProvider
  model: HostedModel
  fallback: { provider: HostedProvider; model: HostedModel } | null
  reason: string
}

const DEEPSEEK_MIN_HEADROOM_USD = 0.01

function deepSeekBlocker(readiness: DeepSeekReadiness): string | null {
  if (!readiness.connectionReady) return 'deepseek_not_configured'
  if (!readiness.ledgerReconciled) return 'provider_spend_not_reconciled'
  if (readiness.remainingUsd === null || readiness.remainingUsd < DEEPSEEK_MIN_HEADROOM_USD) return 'deepseek_budget_exhausted'
  return null
}

/** Pure routing decision. Async readiness is gathered by the caller. */
export function resolveWorkloadRoute(
  workload: AiWorkloadId,
  settings: AiRoutingSettings,
  readiness: DeepSeekReadiness,
  options: { escalate?: boolean; containsPersonalData?: boolean; env?: NodeJS.ProcessEnv } = {},
): RouteDecision {
  const definition: WorkloadDefinition = AI_WORKLOADS[workload]
  const tier = definition.openAiTier === 'conversation' ? settings.conversationModel : definition.openAiTier
  const openAiModel = options.escalate && settings.solEscalation ? 'gpt-5.6-sol' : openAiModelForTier(tier)
  const alternateOpenAi: HostedModel = openAiModel === 'gpt-5.6-sol' ? 'gpt-5.6-luna' : 'gpt-5.6-sol'
  const openAiRoute = (reason: string): RouteDecision => ({
    workload, provider: 'openai', model: openAiModel, reason,
    fallback: settings.hostedFallback && !definition.specialized ? { provider: 'openai', model: alternateOpenAi } : null,
  })

  if (definition.specialized) return openAiRoute(`specialized_capability:${definition.specialized}`)

  let enabled: boolean
  if (definition.dataClass === 'patient') {
    if (!patientDeepSeekApproved(options.env)) return openAiRoute('patient_deepseek_awaiting_controller_approval')
    enabled = settings.internalDeepSeek
  } else if (definition.dataClass === 'internal') {
    enabled = settings.internalDeepSeek
  } else {
    enabled = settings.publicDeepSeek
  }
  if (!enabled) return openAiRoute('deepseek_disabled_by_administrator')
  if (options.containsPersonalData) return openAiRoute('personal_data_detected')
  if (options.escalate) return openAiRoute('escalated')
  const blocker = deepSeekBlocker(readiness)
  if (blocker) return openAiRoute(blocker)
  return {
    workload, provider: 'deepseek', model: 'deepseek-flash', reason: 'deepseek_first',
    fallback: settings.hostedFallback ? { provider: 'openai', model: 'gpt-5.6-luna' } : null,
  }
}

const PERSONAL_DATA_PATTERNS: RegExp[] = [
  /\+?\d[\d\s().-]{7,}\d/, // phone numbers and long identifiers
  /[\w.+-]+@[\w-]+\.[\w.-]+/, // email addresses
  /\b\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/, // dates such as a date of birth
  /\b(?:CM|CF)[A-Z0-9]{8,}\b/i, // Ugandan national identification numbers
  /\b(?:patient|pt|client)\s*(?:id|no|number|#)\b/i,
  /\b(?:diagnos\w*|prescri\w*|medical history|allerg\w*|x-?ray|biopsy|hiv|pregnan\w*)\b/i,
  /\b(?:[Mm]rs?|[Mm]s|[Mm]iss|[Mm]aster)\.?\s+[A-Z][a-z]+/, // a titled personal name
]

/**
 * Deterministic personal-data screen for internal text bound for DeepSeek.
 * A positive result keeps the request on OpenAI. False positives are fine;
 * this is a gate, not a classifier.
 */
export function containsPersonalData(...texts: Array<string | null | undefined>): boolean {
  return texts.some(text => Boolean(text) && PERSONAL_DATA_PATTERNS.some(pattern => pattern.test(text!)))
}

export function readinessFromState(state: {
  ledger: { historicallyReconciled: boolean; deepseekRecordedUsd: number; outstandingReservedUsd: number } | null
  estimatedDeepSeekMonthUsd: number | null
}): DeepSeekReadiness {
  const provider = getAiProviderConfiguration()
  const connectionReady = provider.enabled && provider.deepseekConfigured && provider.deepseekModel === 'deepseek-flash'
  const ledgerReconciled = state.ledger?.historicallyReconciled === true
  if (!state.ledger || state.estimatedDeepSeekMonthUsd === null) {
    return { connectionReady, ledgerReconciled, remainingUsd: null }
  }
  const spent = Math.max(state.ledger.deepseekRecordedUsd, state.estimatedDeepSeekMonthUsd) + state.ledger.outstandingReservedUsd
  return { connectionReady, ledgerReconciled, remainingUsd: Math.max(0, AI_BUDGET_USD.deepseek - spent) }
}
