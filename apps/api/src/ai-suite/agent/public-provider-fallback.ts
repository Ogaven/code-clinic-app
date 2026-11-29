import { selectSafeAiRoute, type PublicRoutineFaq } from './safe-routing'

type Reply = { text: string; inputTokens: number; outputTokens: number }
type Provider = 'deepseek' | 'openai'
export class PublicProviderUnavailable extends Error {}

type Complete = (approvedPrompt: string) => Promise<Reply>

/** Public prompts only. No patient history, tools or arbitrary text.
 * Callbacks must enforce their own timeout, usage accounting and zero retries.
 * Never retry a tool mutation through this helper.
 */
export async function completePublicWithFallback(
  faq: PublicRoutineFaq,
  dependencies: { deepseek: Complete; openai: Complete; allowFallback: boolean },
): Promise<{ provider: Provider; reply: Reply; fallback: boolean }> {
  const route = selectSafeAiRoute({ workload: 'routine', publicFaq: faq, patientContextPresent: false })
  if (route.provider !== 'deepseek') throw new Error('Public DeepSeek route unavailable')
  const validate = (reply: Reply) => {
    if (!reply.text.trim() || !Number.isSafeInteger(reply.inputTokens) || reply.inputTokens <= 0 ||
      !Number.isSafeInteger(reply.outputTokens) || reply.outputTokens < 0) {
      throw new Error('Invalid public provider response')
    }
    return reply
  }
  try {
    return { provider: 'deepseek', reply: validate(await dependencies.deepseek(route.approvedPrompt)), fallback: false }
  } catch (error) {
    if (!dependencies.allowFallback || !(error instanceof PublicProviderUnavailable)) throw error
  }
  return { provider: 'openai', reply: validate(await dependencies.openai(route.approvedPrompt)), fallback: true }
}
