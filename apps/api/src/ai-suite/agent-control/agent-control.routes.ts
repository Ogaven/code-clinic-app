import { Router } from 'express'
import { prisma } from '../../lib/prisma'
import { requireAuth } from '../../middleware/auth'
import { adminAndReceptionist, adminOnly } from '../../middleware/rbac'

import { parseRoutingSettings, readSarahRouting, SARAH_ROUTING_KEY } from '../agent/live-provider-routing'
import { AI_WORKLOADS, patientDeepSeekApproved, resolveWorkloadRoute, type AiWorkloadId } from '../agent/ai-workload-routing'
import { gatherDeepSeekReadiness } from '../agent/hosted-text'
import { inspectAiLedgerReadiness } from '../agent/ai-budget-readiness'
import { getAiProviderConfiguration } from '../agent/provider-config'
import { runMeteredPublicFallback } from '../agent/metered-public-fallback'

const router = Router()

// All routes below previously had no auth middleware at all — anyone who
// could reach the API could toggle production messaging/calling agents off
// (see WORKSTREAM A Part B security findings). Every route here is global
// configuration (which agents run clinic-wide, the escalation phone/
// template, whether calling agents run at all) — restricted to the two
// roles that have real, existing UI for this page (Admin's /ai-suite re-
// exports Receptionist's /receptionist/ai-suite page verbatim; Doctor and
// Accounts have no nav path here at all and no established need).
router.use(requireAuth, adminAndReceptionist)

// Only fixed public prompts can use this entry point. Clinic conversation
// routing never passes through it. The provider gate and spend ledger still apply.
router.get('/agents/provider-routing', adminOnly, async (_req, res) => {
  const routing = await readSarahRouting()
  const ledger = await inspectAiLedgerReadiness(prisma).catch(() => null)
  const provider = getAiProviderConfiguration()
  const readiness = await gatherDeepSeekReadiness().catch(() => null)
  const effective = readiness ?? { connectionReady: false, ledgerReconciled: false, remainingUsd: null }
  res.json({
    ...routing, patientDeepSeek: patientDeepSeekApproved(), ledger,
    publicDeepSeekReady: provider.enabled && provider.deepseekConfigured &&
      provider.deepseekModel === 'deepseek-flash' && ledger?.historicallyReconciled === true,
    deepseek: effective,
    // Live per-workload decision so administrators can see the effect of a
    // setting immediately. Never includes keys, prompts or patient data.
    routes: (Object.keys(AI_WORKLOADS) as AiWorkloadId[]).map(workload => {
      const decision = resolveWorkloadRoute(workload, routing, effective)
      return {
        workload, label: AI_WORKLOADS[workload].label, dataClass: AI_WORKLOADS[workload].dataClass,
        provider: decision.provider, model: decision.model, fallbackModel: decision.fallback?.model ?? null, reason: decision.reason,
      }
    }),
  })
})

router.patch('/agents/provider-routing', adminOnly, async (req, res) => {
  const current = await readSarahRouting()
  const next = parseRoutingSettings(req.body ?? {}, current)
  if (!next) {
    return res.status(400).json({ error: 'Routing settings must be booleans, and the conversation model must be luna or sol' })
  }
  const provider = getAiProviderConfiguration()
  const enablingDeepSeek = (next.publicDeepSeek && !current.publicDeepSeek) || (next.internalDeepSeek && !current.internalDeepSeek)
  if (enablingDeepSeek && (!provider.enabled || !provider.deepseekConfigured || provider.deepseekModel !== 'deepseek-flash')) {
    return res.status(409).json({ error: 'DeepSeek Flash must be available in the service configuration' })
  }
  if (enablingDeepSeek && !(await inspectAiLedgerReadiness(prisma).catch(() => null))?.historicallyReconciled) {
    return res.status(409).json({ error: 'Verified provider spending reconciliation is required' })
  }
  const value = JSON.stringify(next)
  await prisma.appSetting.upsert({
    where: { key: SARAH_ROUTING_KEY }, create: { key: SARAH_ROUTING_KEY, value }, update: { value },
  })
  console.log('[ProviderRouting] updated', JSON.stringify(next))
  res.json({ ...next, patientDeepSeek: patientDeepSeekApproved() })
})

router.post('/agents/public-service-guidance', adminOnly, async (req, res) => {
  const body: unknown = req.body ?? {}
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return res.status(400).json({ error: 'Invalid public guidance request' })
  }
  const { task = 'general_services' } = body as { task?: unknown }
  if (Object.keys(body).some(key => key !== 'task') ||
      (task !== 'general_services' && task !== 'reception_welcome' && task !== 'visit_preparation')) {
    return res.status(400).json({ error: 'Only an approved public task identifier is accepted' })
  }
  const provider = getAiProviderConfiguration()
  if (!provider.enabled || !provider.deepseekConfigured || provider.deepseekModel !== 'deepseek-flash' ||
      !(await readSarahRouting()).publicDeepSeek) {
    return res.status(503).json({ error: 'Public hosted routing is disabled' })
  }
  try {
    const result = await runMeteredPublicFallback(prisma, task, {
      deepseek: { reserveUsd: 0.001, actualCostUsd: usage => (usage.inputTokens * 0.30 + usage.outputTokens * 1.20) / 1_000_000 },
      openai: { reserveUsd: 0.001, actualCostUsd: usage => (usage.inputTokens * 0.20 + usage.outputTokens * 1.20) / 1_000_000 },
    })
    console.log('[SarahPublicRouting]', JSON.stringify({
      provider: result.provider, fallback: result.fallback, reason: result.fallback ? 'deepseek_http_unavailable' : 'fixed_public_prompt',
      inputTokens: result.reply.inputTokens, outputTokens: result.reply.outputTokens,
    }))
    res.json(result)
  } catch {
    res.status(503).json({ error: 'Public guidance is unavailable. Ask reception for verified service details.' })
  }
})

// ── Agent catalogue ───────────────────────────────────────────────────────────

const AGENTS = [
  { name: 'booking',         label: 'Booking Agent',               description: 'Handles appointment bookings via WhatsApp and SMS',   group: 'messaging' },
  { name: 'whatsapp',        label: 'WhatsApp Chatbot',            description: 'Responds to inbound WhatsApp messages',               group: 'messaging' },
  { name: 'sms',             label: 'SMS Chatbot',                 description: 'Responds to inbound SMS messages',                    group: 'messaging' },
  { name: 'facebook',        label: 'Facebook Chatbot',            description: 'Engages visitors on your Facebook page',              group: 'messaging' },
  { name: 'instagram',       label: 'Instagram Chatbot',           description: 'Responds to Instagram DMs',                          group: 'messaging' },
  { name: 'website',         label: 'Website Chatbot',             description: 'Chat widget for codeclinic.ug',                       group: 'messaging' },
  { name: 'reminder-caller', label: 'Appointment Reminder Caller', description: 'Calls patients the day before their appointment',    group: 'calling'   },
  { name: 'followup-caller', label: 'Follow-up Caller',            description: 'Checks in with patients after their visit',          group: 'calling'   },
  { name: 'debt-caller',     label: 'Debt Outreach Caller',        description: 'Reaches out to patients with outstanding balances',  group: 'calling'   },
]

// Agents are stored in AppSetting as agent_<name>_enabled = "true"/"false".
// This avoids the AiAgentConfig name-uniqueness limitation.

function agentKey(name: string) { return `agent_${name}_enabled` }

// ── GET /ai-suite/agents ──────────────────────────────────────────────────────

router.get('/agents', async (_req, res) => {
  try {
    const keys    = AGENTS.map(a => agentKey(a.name))
    const settings = await prisma.appSetting.findMany({ where: { key: { in: keys } } })
    const map = Object.fromEntries(settings.map(s => [s.key, s.value]))

    const result = AGENTS.map(a => ({
      name:        a.name,
      label:       a.label,
      description: a.description,
      group:       a.group,
      isActive:    (map[agentKey(a.name)] ?? 'true') === 'true',
    }))

    res.json(result)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /ai-suite/agents/escalation ─────────────────────────────────────────
// Must come before /:agentName/toggle to avoid route shadowing.

router.post('/agents/escalation', async (req, res) => {
  try {
    const { phone, template } = req.body as { phone?: string; template?: string }

    await Promise.all([
      prisma.appSetting.upsert({
        where:  { key: 'escalation_phone' },
        update: { value: phone ?? '' },
        create: { key: 'escalation_phone', value: phone ?? '' },
      }),
      prisma.appSetting.upsert({
        where:  { key: 'escalation_template' },
        update: { value: template ?? '' },
        create: { key: 'escalation_template', value: template ?? '' },
      }),
    ])

    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /ai-suite/agents/escalation ──────────────────────────────────────────

router.get('/agents/escalation', async (_req, res) => {
  try {
    const [phone, template] = await Promise.all([
      prisma.appSetting.findUnique({ where: { key: 'escalation_phone' } }),
      prisma.appSetting.findUnique({ where: { key: 'escalation_template' } }),
    ])
    res.json({
      phone:    phone?.value    ?? '',
      template: template?.value ?? 'Hi, patient [name] on [channel] needs your attention: [last message]',
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ── GET /ai-suite/agents/calling-enabled ─────────────────────────────────────
// Must come before /:agentName/toggle to avoid route shadowing.

router.get('/agents/calling-enabled', async (_req, res) => {
  try {
    const setting = await prisma.appSetting.findUnique({ where: { key: 'calling_agents_enabled' } })
    res.json({ enabled: (setting?.value ?? 'false') === 'true' })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /ai-suite/agents/calling-enabled ────────────────────────────────────

router.post('/agents/calling-enabled', async (req, res) => {
  try {
    const { enabled } = req.body as { enabled: boolean }
    await prisma.appSetting.upsert({
      where:  { key: 'calling_agents_enabled' },
      update: { value: String(!!enabled) },
      create: { key: 'calling_agents_enabled', value: String(!!enabled) },
    })
    res.json({ enabled: !!enabled })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ── POST /ai-suite/agents/:agentName/toggle ───────────────────────────────────

router.post('/agents/:agentName/toggle', async (req, res) => {
  try {
    const { agentName } = req.params

    if (!AGENTS.find(a => a.name === agentName)) {
      return res.status(404).json({ error: 'Unknown agent' })
    }

    const key      = agentKey(agentName)
    const existing = await prisma.appSetting.findUnique({ where: { key } })
    const current  = (existing?.value ?? 'true') === 'true'
    const next     = !current

    await prisma.appSetting.upsert({
      where:  { key },
      update: { value: String(next) },
      create: { key, value: String(next) },
    })

    res.json({ name: agentName, isActive: next })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
