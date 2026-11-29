// Read-only catalog snapshot verified against Meta on 2026-11-29.
// Approval does not authorize a new paid send or disclosure of patient data.
export const verifiedTemplates = {
  at_live_demo_sample_2: { category: 'MARKETING', parameters: ['slot1', 'slot2'] },
  cc_appointment_check: { category: 'MARKETING', parameters: ['slot1', 'slot2', 'slot3', 'slot4', 'slot5'] },
  code_test2807: { category: 'MARKETING', parameters: ['slot1', 'slot2', 'slot3', 'slot4', 'slot5'] },
  havi_staff_escalation: { category: 'UTILITY', parameters: ['slot1', 'slot2'] },
  start_123146: { category: 'MARKETING', parameters: ['slot1', 'slot2'] },
  cc_appointment_reminder: { category: 'UTILITY', parameters: ['recipient', 'date', 'time', 'service', 'doctor'] },
  cc_same_day_reminder: { category: 'UTILITY', parameters: ['recipient', 'doctor', 'time'] },
  cc_same_day_reminder_guardian: { category: 'UTILITY', parameters: ['guardian', 'patient', 'doctor', 'time'] },
  cc_booking_confirmation: { category: 'UTILITY', parameters: ['recipient', 'date', 'time', 'service', 'doctor'] },
  cc_post_appointment_followup: { category: 'UTILITY', parameters: ['recipient', 'service', 'doctor'] },
  cc_after_hours_followup: { category: 'MARKETING', parameters: ['recipient'] },
  cc_patient_reactivation: { category: 'MARKETING', parameters: ['recipient'] },
  cc_missed_call_followup: { category: 'MARKETING', parameters: [] },
  cc_staff_booking_update: { category: 'UTILITY', parameters: ['summary', 'details'] },
  cc_direct_test_reminder: { category: 'UTILITY', parameters: ['recipient', 'date', 'time'] },
  cc_birthday_greeting: { category: 'MARKETING', parameters: ['greeting'] },
  cc_staff_concern: { category: 'UTILITY', parameters: ['name', 'phone', 'message'] },
} as const

// Validate known templates without enabling any new send paths.
// Unknown legacy configurations are left unchanged pending review.
export function validateVerifiedTemplate(name: string, params: string[]): void {
  if (!Object.prototype.hasOwnProperty.call(verifiedTemplates, name)) return
  const entry = verifiedTemplates[name as keyof typeof verifiedTemplates]
  if (params.length !== entry.parameters.length || params.some(p => typeof p !== 'string' || !p.trim())) {
    throw new Error(`Invalid parameters for WhatsApp template ${name}: expected ${entry.parameters.length} non-empty values`)
  }
}

// Demo, marketing and other-account entries above document arity only.
// They do not establish an approved purpose for clinical fallback.
export function appointmentTemplateParams(input: { recipient: string; date: string; time: string; doctor: string }): string[] {
  return [input.recipient, input.date, input.time, 'scheduled', input.doctor]
}

export function sameDayTemplateParams(input: { recipient: string; doctor: string; time: string; patient?: string }): string[] {
  return input.patient === undefined
    ? [input.recipient, input.doctor, input.time]
    : [input.recipient, input.patient, input.doctor, input.time]
}
