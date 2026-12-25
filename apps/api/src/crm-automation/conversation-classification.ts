import { classifyNonPatientEnquiry } from './non-patient-enquiry'

export const ENQUIRY_CATEGORIES = ['NEW_PATIENT', 'EXISTING_PATIENT', 'ADMIN_ENQUIRY', 'SPAM_JOBS'] as const
export type EnquiryCategory = typeof ENQUIRY_CATEGORIES[number]
export const VERIFIED_ACQUISITION = { acquisitionCategory: 'NEW_PATIENT', acquisitionReviewedAt: { not: null } } as const

// Local, conservative intent suggestions. No patient data sent to an AI provider.
// Suggestions never create acquisition records or verify patient identity.
export function suggestEnquiry(messages: string[], linkedPatient = false): { category: EnquiryCategory | 'PENDING'; reason: string } {
  const text = messages.join(' ').toLowerCase()
  if (classifyNonPatientEnquiry(text) || /\b(?:crypto investment|guaranteed returns|buy followers|unsolicited advertising|casino bonus)\b/.test(text))
    return { category: 'SPAM_JOBS', reason: 'Job application, supplier or promotional enquiry' }
  if (/\b(?:my|our|existing|previous|last)\s+(?:invoice|receipt|bill|payment|appointment|booking|treatment|visit|prescription)\b|\b(?:reschedule|cancel|confirm)\s+(?:my|our|the)\s+(?:appointment|booking)\b|\bnext appointment\b/.test(text) || linkedPatient)
    return { category: 'EXISTING_PATIENT', reason: 'Existing patient or enquiry about an existing visit or account' }
  if (/\b(?:invoice|receipt|supplier|insurance claim|medical report|medical records|opening hours|location|address|directions|contact number)\b/.test(text))
    return { category: 'ADMIN_ENQUIRY', reason: 'General service or administrative question' }
  if (/\b(?:first time|new patient|never been|toothache|tooth pain|broken tooth|dental pain|book (?:a |an )?(?:dental |dentist )?appointment|need (?:a |an )?(?:dentist|cleaning|filling|extraction|checkup|check-up)|how much (?:is|for).{0,45}(?:cleaning|filling|braces|extraction|crown|whitening))\b/.test(text))
    return { category: 'NEW_PATIENT', reason: 'Possible interest in a new dental appointment or treatment' }
  return { category: 'PENDING', reason: 'Not enough information to identify the purpose of this conversation' }
}
