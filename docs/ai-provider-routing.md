# Hosted AI provider routing

All hosted text generation is routed centrally by
`apps/api/src/ai-suite/agent/ai-workload-routing.ts`. Single-turn text without tools goes through
`hosted-text.ts`. The Sarah, staff assistant and voice tool loops take their model tier from the same router.

## Routing order

1. **Local deterministic reply.** Greetings, thank-you messages, opening hours and the address are answered without calling a provider.
2. **DeepSeek Flash.** DeepSeek is used only when all of these conditions are met:
   - The data class permits it.
   - The administrator setting is on.
   - The connection is configured (`HYBRID_AI_ENABLED`, `DEEPSEEK_API_KEY`, `DEEPSEEK_MODEL=deepseek-flash`).
   - Provider spending is reconciled in the ledger.
   - This month's DeepSeek allocation has headroom. Headroom is the USD 5 allocation minus the larger of ledger spend and logged-usage estimate, minus outstanding reservations.
3. **GPT-5.6 Luna.** Luna is the default hosted tier.
4. **GPT-5.6 Sol.** Sol is used for clinical documentation. It is also used for verified escalations: clinical-concern turns, and a Sarah reply that failed booking or price verification, which is regenerated once on Sol.

## Data classes

| Class | Workloads | DeepSeek |
|---|---|---|
| public | Fixed public guidance prompts | When `publicDeepSeek` is on |
| internal | Knowledge Trainer and de-identified birthday drafts | When `internalDeepSeek` is on, and staff text passes the personal-data screen |
| patient | Sarah, follow-ups, staff relay, staff assistant, comment replies, voice agent and clinical documentation | **Never.** This requires written controller approval *and* a reviewed code change (`PATIENT_DEEPSEEK_CODE_APPROVAL`) plus `DEEPSEEK_PATIENT_APPROVAL_REFERENCE`. |

Specialised capabilities always stay on their supporting provider: transcription, embeddings, vision and voice.

## Bounded fallback

After a transient failure (timeout, connection error, 408, 429, 5xx or empty text), one more attempt is made on the fallback route:

- DeepSeek falls back to Luna.
- Luna and Sol fall back to each other.

The rules for fallbacks:

- Fallback attempts are attributed as `<WORKLOAD>_FALLBACK`.
- Escalations are attributed as `<WORKLOAD>_ESCALATION`.
- Read-only routine Sarah enquiries never replay on a more expensive model. They hand off to staff instead.
- A model round has no side effects. Tool outputs already executed stay in the request and are never re-run. Booking, cancellation and reschedule calls are additionally de-duplicated per turn.
- Sends and database writes happen once, after generation.

## Administrator controls (no redeploy)

Analytics & Costs → **AI provider routing** stores `sarah_provider_routing` in `app_settings`. It has these controls:

- `conversationModel` (`luna` | `sol`). This is the default for Sarah, the staff assistant and the voice agent.
- `solEscalation`
- `hostedFallback`
- `routineLuna`
- `publicDeepSeek`
- `internalDeepSeek`

Enabling either DeepSeek switch is refused until the connection is ready and spending is reconciled. The card shows the live route for every workload and the reason for each route.

If the stored setting is unreadable, the router falls back to the pre-optimisation behaviour: Sol, with no new provider paths.

## Reporting

`GET /ai-suite/ai-usage` adds the following fields:

- `hostedModelDistribution`: share against the 90/9/1 targets, with estimated cost per model.
- `byProvider`: requests and estimated spend per provider.
- `totals.providerFallbackAttempts`
- `totals.solEscalations`

Each production deploy prints the 24-hour provider distribution and the administrator routing via `scripts/ai-usage-readiness.cjs`.
