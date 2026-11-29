# Proposed WhatsApp templates — not submitted or enabled

All proposals require Meta approval, clinic privacy review and authorization of applicable messaging charges before activation. Meta determines the final category. Do not use variables to carry arbitrary staff messages or clinical details.

| Proposed name | Intended use | Proposed body |
|---|---|---|
| cc_care_followup | Existing care follow-up | Hello {{1}}, this is Code Clinic. We would like to follow up on your recent visit. Please reply when convenient. |
| cc_guardian_appointment_reminder | Appointment reminder for a verified guardian | Hello {{1}}, this is Code Clinic. A family appointment is scheduled for {{2}} at {{3}}. Please reply if you need assistance. |
| cc_appointment_rescheduled | Confirm an actual reschedule | Hello {{1}}, your Code Clinic appointment has been rescheduled to {{2}} at {{3}}. Please reply if you need assistance. |
| cc_requested_support_update | Existing patient-requested support | Hello {{1}}, Code Clinic has an update regarding your recent enquiry. Please reply so our team can assist you. |

Only send to verified authorized recipients with applicable consent. Respect opt-outs. A template send does not open the customer service window; a new inbound patient message does. Do not automatically replay historical failed messages. General re-engagement unrelated to a specific request may be marketing and must not be routed through a utility template.

Existing next-day reminder mapping uses generic service wording rather than treatment details. Guardian-specific next-day fallback remains blocked pending a suitable approved template.

## Reviewed production mappings

| Workflow | Catalog match | Release behavior |
|---|---|---|
| Same-day appointment reminder | `cc_same_day_reminder`, `cc_same_day_reminder_guardian` | Existing configured sends. Patient order: recipient, doctor, time. Guardian order: guardian, patient, doctor, time. |
| Booking confirmation | `cc_booking_confirmation` | Existing configured adult template. Recipient, date, time, generic service, doctor. Guardian confirmation remains free-form inside the window. |
| Next-day reminder and confirmation prompt | `cc_appointment_reminder` | Existing reminder path retains its configuration. Newly corrected appointment-confirmation fallback also requires `WA_ENABLE_PAID_NEXT_DAY_CONFIRMATION=true`. |
| Follow-up after a completed appointment | `cc_post_appointment_followup` | Adult post-visit fallback is implemented and disabled by default. Requires `WA_ENABLE_PAID_POST_VISIT_FALLBACK=true`. Recipient, generic service, doctor. No clinical notes. |
| Incomplete treatment sequence / general follow-up without a completed visit | No verified purpose match | Remain on their existing authorization paths. Draft a purpose-specific template before adding a paid fallback. |
| Rescheduling, Sarah or staff reply outside the window | No verified purpose match | Drafts above require Meta approval and messaging authorization. An approved template cannot carry arbitrary staff text. |
| Re-engagement | `cc_patient_reactivation` (marketing) | Existing consent-gated path only. No additional audience or automatic sends enabled. |

The production inventory returned 17 approved templates. Demo entries, unknown parameter semantics or templates belonging to another product are not candidates for patient fallback. Template transport still preserves other existing configurations for separate accounts. This audit did not authorize their use for new clinic workflows.
