import type { PrismaClient } from '@prisma/client'
import { completeHostedText } from '../../ai-suite/agent/hosted-text'
import { computePracticeOverview, kampalaDayOf } from './analytics'
import { aggregateContext, answerDeterministic, classifyQuestion, periodFor, type AdvisorAnswer, type AdvisorIntent } from './advisor'
import { loadBriefing } from './briefing-loader'
import { loadOverviewInput } from './loader'
import type { PeriodKey } from './periods'
import { loadDentistPerformance, loadImpact } from './sections'

/**
 * Ask Your Advisor, shared by the Practice Intelligence workspace and the
 * staff assistant (Sarah). Recognised questions are answered from the same
 * deterministic calculations as the dashboard; only unrecognised questions
 * reach the language model, and then with aggregate figures only.
 * Callers must already have verified the user is management (ADMIN).
 */
export async function askAdvisor(
  db: PrismaClient,
  question: string,
  now: Date,
  options: { allowModel?: boolean } = {},
): Promise<AdvisorAnswer & { recognised: boolean }> {
  const intent: AdvisorIntent = classifyQuestion(question)
  const period: PeriodKey = periodFor(intent, question)
  const briefing = await loadBriefing(db, period, now)
  const ctx: Parameters<typeof answerDeterministic>[1] = { briefing }
  if (intent === 'below-target') {
    const o = computePracticeOverview(await loadOverviewInput(db, { startDate: briefing.startDate, endDate: briefing.endDate, doctorId: null, now }))
    ctx.findings = o.findings.map(f => ({ title: f.title, metric: f.metric, detail: f.detail, severity: f.severity }))
  }
  if (intent === 'dentist-time' || intent === 'top-treatment-dentist') ctx.dentists = (await loadDentistPerformance(db, briefing.startDate, briefing.endDate, now)).dentists
  if (intent === 'impact') ctx.impact = await loadImpact(db, kampalaDayOf(now).slice(0, 7), now)
  const answer = answerDeterministic(intent, ctx)
  if (answer) return { ...answer, recognised: true }
  const fallback: AdvisorAnswer = {
    intent, period, basis: 'CLINIC_RECORDS',
    answer: ["I can answer questions about performance, goals, dentist time, today's priorities and the value of Practice Intelligence. Try one of the suggested questions."],
    figures: [], links: [{ label: 'Open the briefing', section: 'briefing', period }],
  }
  if (options.allowModel === false) return { ...fallback, recognised: false }
  // Genuine reasoning needed: aggregate figures only, through the central provider router.
  try {
    const result = await completeHostedText({
      workload: 'PRACTICE_INSIGHTS',
      channel: 'STAFF',
      instructions: 'You are a business advisor to a dental clinic owner. Answer the question in at most five short sentences of plain English, using ONLY the aggregate figures provided. Never invent numbers, patients or causes; say "associated with" rather than claiming causation. If the figures cannot answer the question, say so and suggest which Practice Intelligence section to open. Never recommend actions that compromise clinical care.',
      messages: [{ role: 'user', content: `Question: ${question}\n\nAggregate figures for ${briefing.label.toLowerCase()} (${briefing.startDate} to ${briefing.endDate}): ${JSON.stringify(aggregateContext(briefing))}` }],
      maxOutputTokens: 350,
    })
    return {
      intent, period, basis: 'AI_FROM_AGGREGATES', recognised: false,
      answer: result.text.split(/\n+/).map(l => l.trim()).filter(Boolean),
      figures: [{ label: briefing.hero.label, value: `UGX ${briefing.hero.valueUGX.toLocaleString('en-US')}` }],
      links: [{ label: 'Open the briefing', section: 'briefing', period }],
    }
  } catch {
    return { ...fallback, recognised: false }
  }
}

