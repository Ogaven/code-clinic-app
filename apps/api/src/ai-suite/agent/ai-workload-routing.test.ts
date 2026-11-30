import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AI_WORKLOADS, containsPersonalData, patientDeepSeekApproved, readinessFromState, resolveWorkloadRoute,
  type AiWorkloadId, type DeepSeekReadiness,
} from './ai-workload-routing'
import { conservativeRouting, defaultRouting, parseRoutingSettings, type AiRoutingSettings } from './live-provider-routing'

const ready: DeepSeekReadiness = { connectionReady: true, ledgerReconciled: true, remainingUsd: 4.5 }
const deepSeekOn: AiRoutingSettings = { ...defaultRouting, publicDeepSeek: true, internalDeepSeek: true }

afterEach(() => { vi.unstubAllEnvs() })

describe('central workload routing', () => {
  it('never routes a patient-linked workload to DeepSeek, even with every switch on', () => {
    vi.stubEnv('DEEPSEEK_PATIENT_APPROVAL_REFERENCE', 'unsigned-draft')
    const patientWorkloads = (Object.keys(AI_WORKLOADS) as AiWorkloadId[]).filter(w => AI_WORKLOADS[w].dataClass === 'patient')
    expect(patientWorkloads).toEqual(expect.arrayContaining(['SARAH_CONVERSATION', 'FOLLOW_UP', 'STAFF_RELAY', 'STAFF_ASSISTANT', 'COMMENT_REPLY', 'CLINICAL']))
    for (const workload of patientWorkloads) {
      const route = resolveWorkloadRoute(workload, deepSeekOn, ready)
      expect(route.provider).toBe('openai')
      expect(route.fallback?.provider ?? 'openai').toBe('openai')
    }
    // The environment reference alone cannot approve: the reviewed code switch is off.
    expect(patientDeepSeekApproved()).toBe(false)
  })

  it('routes internal and public workloads to DeepSeek Flash first with a Luna fallback', () => {
    for (const workload of ['KNOWLEDGE_STUDIO', 'CAMPAIGN_COPY', 'PUBLIC_GUIDANCE'] as const) {
      expect(resolveWorkloadRoute(workload, deepSeekOn, ready)).toMatchObject({
        provider: 'deepseek', model: 'deepseek-flash', reason: 'deepseek_first',
        fallback: { provider: 'openai', model: 'gpt-5.6-luna' },
      })
    }
  })

  it('keeps DeepSeek off until the administrator enables it', () => {
    expect(resolveWorkloadRoute('KNOWLEDGE_STUDIO', defaultRouting, ready)).toMatchObject({
      provider: 'openai', model: 'gpt-5.6-luna', reason: 'deepseek_disabled_by_administrator',
    })
  })

  it.each([
    [{ ...ready, connectionReady: false }, 'deepseek_not_configured'],
    [{ ...ready, ledgerReconciled: false }, 'provider_spend_not_reconciled'],
    [{ ...ready, remainingUsd: 0 }, 'deepseek_budget_exhausted'],
    [{ ...ready, remainingUsd: null }, 'deepseek_budget_exhausted'],
  ])('respects budget and readiness safeguards (%o)', (readiness, reason) => {
    expect(resolveWorkloadRoute('KNOWLEDGE_STUDIO', deepSeekOn, readiness)).toMatchObject({ provider: 'openai', reason })
  })

  it('keeps internal text with personal data on OpenAI', () => {
    expect(resolveWorkloadRoute('KNOWLEDGE_STUDIO', deepSeekOn, ready, { containsPersonalData: true }))
      .toMatchObject({ provider: 'openai', reason: 'personal_data_detected' })
  })

  it('keeps specialised capabilities on their provider', () => {
    for (const workload of ['TRANSCRIPTION', 'EMBEDDINGS', 'VOICE', 'INBOUND_MEDIA', 'KNOWLEDGE_PROCESSING'] as const) {
      const route = resolveWorkloadRoute(workload, deepSeekOn, ready)
      expect(route.provider).toBe('openai')
      expect(route.fallback).toBeNull()
      expect(route.reason).toMatch(/^specialized_capability:/)
    }
  })

  it('uses the administrator conversation tier and escalates clinical turns to Sol', () => {
    expect(resolveWorkloadRoute('SARAH_CONVERSATION', defaultRouting, ready)).toMatchObject({
      model: 'gpt-5.6-luna', fallback: { model: 'gpt-5.6-sol' },
    })
    expect(resolveWorkloadRoute('SARAH_CONVERSATION', { ...defaultRouting, conversationModel: 'sol' }, ready)).toMatchObject({
      model: 'gpt-5.6-sol', fallback: { model: 'gpt-5.6-luna' },
    })
    expect(resolveWorkloadRoute('SARAH_CONVERSATION', defaultRouting, ready, { escalate: true }).model).toBe('gpt-5.6-sol')
    expect(resolveWorkloadRoute('SARAH_CONVERSATION', { ...defaultRouting, solEscalation: false }, ready, { escalate: true }).model)
      .toBe('gpt-5.6-luna')
    expect(resolveWorkloadRoute('CLINICAL', defaultRouting, ready).model).toBe('gpt-5.6-sol')
  })

  it('omits fallbacks when the administrator disables them', () => {
    const settings = { ...deepSeekOn, hostedFallback: false }
    expect(resolveWorkloadRoute('KNOWLEDGE_STUDIO', settings, ready).fallback).toBeNull()
    expect(resolveWorkloadRoute('SARAH_CONVERSATION', settings, ready).fallback).toBeNull()
  })
})

describe('personal data screen', () => {
  it.each([
    'Call her on +256 772 123456', 'email jane.doe@example.com', 'born 04/07/1991',
    'Mrs Nakato asked about whitening', 'her diagnosis was periodontitis', 'patient id 1234', 'NIN CM9100112345AB',
  ])('flags %s', text => {
    expect(containsPersonalData('Fictional clinic knowledge', text)).toBe(true)
  })

  it.each([
    'What does the knowledge base say about whitening prices?',
    'Do we have opening hours for Saturday?',
    'Draft a warm birthday note for {first_name}.',
  ])('allows synthetic or generic clinic text: %s', text => {
    expect(containsPersonalData(text)).toBe(false)
  })
})

describe('administrator routing settings', () => {
  it('upgrades settings saved before the new controls with safe defaults', () => {
    expect(parseRoutingSettings({ routineLuna: true, publicDeepSeek: false })).toEqual({
      routineLuna: true, publicDeepSeek: false, internalDeepSeek: false,
      conversationModel: 'luna', solEscalation: true, hostedFallback: true,
    })
  })

  it('rejects unknown keys and invalid values', () => {
    expect(parseRoutingSettings({ conversationModel: 'gpt-4' })).toBeNull()
    expect(parseRoutingSettings({ internalDeepSeek: 'yes' })).toBeNull()
    expect(parseRoutingSettings({ patientDeepSeek: true })).toBeNull()
    expect(parseRoutingSettings([])).toBeNull()
  })

  it('merges partial updates onto the current settings', () => {
    expect(parseRoutingSettings({ conversationModel: 'sol' }, conservativeRouting)).toEqual({ ...conservativeRouting, conversationModel: 'sol' })
  })
})

describe('DeepSeek budget headroom', () => {
  it('uses the larger of ledger and logged estimates plus outstanding reservations', () => {
    vi.stubEnv('HYBRID_AI_ENABLED', 'true')
    vi.stubEnv('DEEPSEEK_API_KEY', 'synthetic-test-key')
    const readiness = readinessFromState({
      ledger: { historicallyReconciled: true, deepseekRecordedUsd: 1, outstandingReservedUsd: 0.5 },
      estimatedDeepSeekMonthUsd: 2,
    })
    expect(readiness).toEqual({ connectionReady: true, ledgerReconciled: true, remainingUsd: 2.5 })
  })

  it('reports unknown headroom when spend cannot be measured', () => {
    expect(readinessFromState({ ledger: null, estimatedDeepSeekMonthUsd: 0 }).remainingUsd).toBeNull()
    expect(readinessFromState({
      ledger: { historicallyReconciled: true, deepseekRecordedUsd: 0, outstandingReservedUsd: 0 }, estimatedDeepSeekMonthUsd: null,
    }).remainingUsd).toBeNull()
  })
})
