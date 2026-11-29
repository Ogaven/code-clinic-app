# DeepSeek hosted API decision record for Code Clinic

**Status: patient-linked use pending controller approval.** The current release only tests the hosted API with fixed fictional fixtures from the existing production server. Exact public address and opening-hours questions can be answered locally. No channel sends patient text, identifiers, interaction history, appointments, tool results, audio or images to DeepSeek in this release.

## Decision by workload

| Workload | Release behavior | Approval scope for a future pilot |
|---|---|---|
| WhatsApp, website, Messenger and Instagram Sarah chat | Public location and operating-hours answers can be resolved locally. OpenAI remains on the existing path for other conversation turns. | Review user input, history, patient lookup, clinic prompts and tool results as separate data flows. Start with read-only intents. |
| Booking, availability, rescheduling and cancellation | Existing tools, identity checks, confirmation and mutation paths remain in place. The synthetic DeepSeek smoke script has one fake read-only availability tool and a preview with no write permission. | Keep mutations disabled until a controller-approved workflow passes duplicate, bad-argument, stale-slot and staff takeover tests. |
| Follow-ups and staff assistant | Existing OpenAI and local paths continue. | Case-specific prompts may disclose patient data. Review generic drafting separately before routing any cases. |
| SMS, voice, unified agents, public comments, campaigns, staff relay, clinical routes, knowledge generation, embeddings, OCR and transcription | Existing paths continue. | Separate audit per path and modality. |

Source entry points for paid-provider audit: `ai-suite/agent/agent.service.ts`, `ai-suite/scheduler/followup.service.ts`, `ai-suite/whatsapp/{staff-relay.service,whatsapp.routes,whisper-metered}.ts`, `ai-suite/knowledge/{knowledge-studio.routes,media-extract.service}.ts`, `routes/{agent,assistant,campaigns,clinical}.ts`, `services/agent/unified-agent.ts`, and `services/knowledge/rag.ts`. Some paths use the same runtime or metering wrapper. Their traffic must not be counted twice.

## Evidence and gaps

- DeepSeek's [Open Platform Terms §5.5](https://cdn.deepseek.com/policies/en-US/deepseek-open-platform-terms-of-service.html) distinguish the developer's relationship with DeepSeek from personal data processed through downstream applications and say the developer should disclose the relevant policy. Obtain account-specific API processor terms, documented instructions, support access controls, breach notice, deletion assistance and incident responsibilities in writing.
- DeepSeek's [public privacy policy](https://cdn.deepseek.com/policies/en-US/deepseek-privacy-policy.html) describes processing and storage in China, broad purpose-dependent retention and potential use for model improvement. The policy also says its services are not designed for sensitive data, including health data. Obtain written API terms that explicitly permit the intended workload before approving it. It does not establish a contracted retention period or a no-training promise for this API account's downstream patient inputs, outputs or cached content. Obtain exact retention by data type, explicit training and secondary-use restrictions, processing and backup regions, subprocessors and onward-transfer rules. A successful API request cannot verify any of those terms.
- For Uganda, ask the controller and its data protection lead to document lawful basis, special health data protections, children's data rules, minimization, notices, retention and security under the [Data Protection and Privacy Act](https://nita.go.ug/sites/default/files/2025-06/Data%20Protection%20and%20Privacy%20Act%20No.%209%20of%202019.pdf), including sections 8, 9, 14, 18–21. Assess any DPIA requirement and document section 19 and [Regulation 30](https://pdpo.go.ug/media/2022/03/Data_Protection_and_Privacy_Regulations-2021.pdf) compliance, including what must be demonstrated to the PDPO, adequacy or consent, and onward transfers. Assess linkage of the entire payload, even if names are removed.

## Controller sign-off

Record the controller representative, date, agreed vendor contract and retention annex, lawful basis and transfer determination, approved intents and permitted fields, recipient and region, disallowed information, test evidence, monitoring owner and rollback owner. Explicitly distinguish synthetic usage, public clinic content, and real conversation or appointment data. Keep patient-linked routing disabled until the signed decision and vendor evidence are in place and the reviewed adapter supports the approved scope. Reassess on material changes to vendor terms, model, use case or region.

## Cost and rollout measurement

The production rollout logs the actual token counts from up to three fixed synthetic DeepSeek calls and a 28-day aggregate of successful logged provider usage. Neither is an invoice. The aggregate does not identify how much historic traffic is eligible to migrate, and not every paid path has complete telemetry. Report savings as eligible-volume scenarios until matched production usage and invoices are available. Use the published [DeepSeek price sheet](https://api-docs.deepseek.com/quick_start/pricing/) and [OpenAI price sheet](https://developers.openai.com/api/docs/pricing/) with cache treatment and applicable time rates.
