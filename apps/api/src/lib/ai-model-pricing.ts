/**
 * Shared, server-side AI model pricing estimates (USD per million tokens).
 * Estimates only: provider invoices remain the source of truth.
 */
// Best-effort per-million-token USD pricing for the models this app
// actually calls (see OPENAI_WEBSITE_MODEL / OPENAI_COMMENT_MODEL in
// agent.service.ts). This is a server-side estimate only — never persisted
// or exposed as "actual" billing. Update these figures if OpenAI's pricing
// changes or the configured model changes.
export const MODEL_PRICING: Record<string, { inputPerMillion: number; cachedInputPerMillion: number; outputPerMillion: number }> = {
  'gpt-5.6-sol':  { inputPerMillion: 4.00, cachedInputPerMillion: 0.40, outputPerMillion: 20.00 }, // flagship tier (website/WhatsApp)
  'deepseek-flash': { inputPerMillion: 0.30, cachedInputPerMillion: 0.006, outputPerMillion: 1.20 }, // peak-rate estimate
  'gpt-5.6-luna': { inputPerMillion: 0.20, cachedInputPerMillion: 0.02, outputPerMillion: 1.20  }, // cost-optimized tier (comment replies)
}

// Pure and exported (server-side only — never sent to the client) so it can
// be unit-tested directly: proves the cost figure is actually DERIVED from
// token counts rather than a hardcoded number. Cached input tokens are a
// discounted SUBSET of inputTokens, and reasoning tokens are already
// included inside outputTokens by the Responses API, so neither is added on
// top of its parent bucket.
export function calculateAiUsageCostUsd(
  byModel: { model: string; inputTokens: number; cachedInputTokens: number; outputTokens: number }[],
): number {
  const raw = byModel.reduce((acc, row) => {
    if (!Object.prototype.hasOwnProperty.call(MODEL_PRICING, row.model)) return acc
    const pricing = MODEL_PRICING[row.model]
    const cachedInput = Math.max(0, Math.min(row.cachedInputTokens, row.inputTokens))
    const billableInput = Math.max(row.inputTokens - cachedInput, 0)
    const modelCost =
      (billableInput          / 1_000_000) * pricing.inputPerMillion +
      (cachedInput            / 1_000_000) * pricing.cachedInputPerMillion +
      (row.outputTokens       / 1_000_000) * pricing.outputPerMillion
    return acc + modelCost
  }, 0)
  return Math.round(raw * 10000) / 10000
}

