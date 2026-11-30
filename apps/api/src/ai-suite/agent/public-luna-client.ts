import { trackProviderUsage } from '../../lib/track-provider-usage'
import OpenAI from 'openai'
import { PUBLIC_ROUTINE_FAQS } from './safe-routing'

/** Isolated adapter: no tools, patient context or arbitrary prompts. */
export async function completePublicWithLuna(approvedPrompt: string) {
  if (!Object.values(PUBLIC_ROUTINE_FAQS).some(prompt => prompt === approvedPrompt)) {
    throw new Error('Unapproved public prompt')
  }
  const key = process.env.OPENAI_API_KEY?.trim()
  if (!key) throw new Error('OpenAI credentials unavailable')
  const client = new OpenAI({ apiKey: key, maxRetries: 0, timeout: 15000 })
  const response = await trackProviderUsage({ model: 'gpt-5.6-luna', workload: 'PUBLIC_GUIDANCE_FALLBACK', channel: 'INTERNAL' }, () => client.chat.completions.create({
    model: 'gpt-5.6-luna',
    messages: [
      { role: 'system', content: 'Do not invent clinic facts or give clinical advice. Refer the user to reception for unverified information.' },
      { role: 'user', content: approvedPrompt },
    ],
    max_completion_tokens: 256,
  }))
  const usage = response.usage
  const text = response.choices[0]?.message.content
  if (!text?.trim() || !usage || !Number.isSafeInteger(usage.prompt_tokens) ||
      usage.prompt_tokens <= 0 || !Number.isSafeInteger(usage.completion_tokens) ||
      usage.completion_tokens < 0) throw new Error('Invalid Luna response')
  return { text, inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens }
}
