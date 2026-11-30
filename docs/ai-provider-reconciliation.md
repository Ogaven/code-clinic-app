# Reconcile Code Clinic AI usage

The analytics dashboard estimates charges from observed usage. Provider records establish reconciled charges. A request without returned usage or a verified price may have incurred charges and is excluded from the estimate.

## Collect the records

1. Export OpenAI production-project API charges and DeepSeek production-account or key consumption charges. Use a common UTC cutoff and include the first instant of the UTC month. Keep credits, top-ups and adjustments separately identified.
2. Verify the account/project scope, currency, daily coverage and subtotal for each provider. Keep the source exports in restricted clinic storage. Record their hashes and the exact cutoff for audit. Never import API keys, prompts or patient information.
3. Compare the verified totals with the UTC ledger and outstanding reservations. Classify any pending reservations as settled, released or still unknown before preparing a reconciliation. An unknown outcome still consumes its reservation.
4. Review the two verified opening balances and the per-provider cutoffs with an authorized clinic administrator. Stage the reconciliation against an isolated database before updating the production ledger. Prevent overlapping imports and check for intervening settlements before committing.
5. Compare the committed ledger totals to the verified exports plus subsequent settlements. Only enable a budget gateway after verifying its workload coverage and recovery behavior.

The application allocations are USD 10 for OpenAI and USD 5 for DeepSeek, with a combined USD 15 target. They apply only to metered gateway calls once enabled. Provider account billing controls are independent.

Patient-linked DeepSeek stays disabled pending written controller approval. Eligible future work includes drafting fixed public service guidance from approved clinic information. Public guidance must never include messages, conversation history, appointment details or clinical data.

## Validate a staged import

Run `node scripts/prepare-ai-reconciliation.cjs normalized.json` with a JSON object containing:

- `month`, as `YYYY-MM`, and `throughUtc`, as an ISO UTC timestamp with milliseconds. The cutoff is exclusive. Include a partial final day's charges through that exact cutoff when applicable.
- `sources.openai` and `sources.deepseek`. Each source supplies `currency: "USD"`, the production account/project/key label as `scope`, the original export's `sha256`, and an ascending `days` array.
- Each daily entry has `day: "YYYY-MM-DD"` and a decimal string `chargesUsd`. Include explicit zero-charge days. Exclude top-ups and document any credits or adjustments alongside the source export.

The validator rejects incomplete or duplicate days and prints exact decimal totals with source metadata. It does not assert the CSV was authentic and does not update the ledger.
