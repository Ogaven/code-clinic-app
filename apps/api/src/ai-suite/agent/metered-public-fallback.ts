import { randomUUID } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import { reserveBudgetAtomic, settleBudgetAtomic, markBudgetOutcomeUnknown } from './ai-budget-postgres'
import { completePublicWithFallback, PublicProviderUnavailable } from './public-provider-fallback'
import { completePublicWithLuna } from './public-luna-client'
import { completeRoutineWithDeepSeek } from './deepseek-client'
import type { PublicRoutineFaq } from './safe-routing'
import type { AiProvider } from './provider-config'

type Reply = { text: string; inputTokens: number; outputTokens: number }
type Pricing = { reserveUsd: number; actualCostUsd: (reply: Reply) => number }

/** Isolated public-only path. No production caller until ledger reconciliation
 * and verified pricing. Each attempt has its own reservation. */
export async function runMeteredPublicFallback(
  db: PrismaClient,
  faq: PublicRoutineFaq,
  pricing: Record<AiProvider, Pricing>,
) {
  const metered = (provider: AiProvider, complete: (prompt: string) => Promise<Reply>) =>
    async (prompt: string): Promise<Reply> => {
      const price = pricing[provider]
      const requestId = randomUUID()
      const reservation = await reserveBudgetAtomic(db, {
        requestId, provider, estimatedUsd: price.reserveUsd,
      })
      try {
        const reply = await complete(prompt).catch(async (error: unknown) => {
          const status = (error as { status?: number } | null)?.status
          if (provider === 'deepseek' && (status === 502 || status === 503 || status === 504)) {
            await markBudgetOutcomeUnknown(db, { requestId, month: reservation.month })
            throw new PublicProviderUnavailable('DeepSeek temporarily unavailable')
          }
          throw error
        })
        if (!reply.text.trim() || !Number.isSafeInteger(reply.inputTokens) || reply.inputTokens <= 0 ||
            !Number.isSafeInteger(reply.outputTokens) || reply.outputTokens < 0) {
          throw new Error('Invalid provider usage')
        }
        const actualUsd = price.actualCostUsd(reply)
        if (!Number.isFinite(actualUsd) || actualUsd < 0) throw new Error('Invalid provider cost')
        await settleBudgetAtomic(db, { requestId, month: reservation.month, actualUsd })
        return reply
      } catch (error) {
        await markBudgetOutcomeUnknown(db, { requestId, month: reservation.month }).catch(() => {})
        throw error
      }
    }
  return completePublicWithFallback(faq, {
    deepseek: metered('deepseek', prompt => completeRoutineWithDeepSeek([
      { role: 'system', content: 'Do not invent clinic facts or give clinical advice. Refer unverified questions to reception.' },
      { role: 'user', content: prompt },
    ])),
    openai: metered('openai', completePublicWithLuna),
    allowFallback: process.env.PUBLIC_AI_LUNA_FALLBACK_ENABLED === 'true',
  })
}
