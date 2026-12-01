/**
 * Intelligent notification vocabulary. Categories and priorities are stored
 * as plain strings on the existing `notifications` table; this module is the
 * single definition used by the generator, the feed API and the web panel.
 */
export const CATEGORIES = [
  'PRACTICE_INTELLIGENCE',
  'BUSINESS',
  'APPOINTMENTS',
  'TREATMENT',
  'TASKS',
  'PATIENT_EXPERIENCE',
  'ACHIEVEMENTS',
  'SYSTEM',
] as const
export type Category = typeof CATEGORIES[number]

export const CATEGORY_LABELS: Record<Category, string> = {
  PRACTICE_INTELLIGENCE: 'Practice Intelligence',
  BUSINESS: 'Business performance',
  APPOINTMENTS: 'Appointments',
  TREATMENT: 'Treatment opportunities',
  TASKS: 'Staff tasks',
  PATIENT_EXPERIENCE: 'Patient experience',
  ACHIEVEMENTS: 'Achievements',
  SYSTEM: 'System updates',
}

export const PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const
export type Priority = typeof PRIORITIES[number]
/** Stored on low-priority rows folded into a digest; never shown on their own. */
export const GROUPED = 'GROUPED'

export const isCategory = (v: unknown): v is Category => typeof v === 'string' && (CATEGORIES as readonly string[]).includes(v)

/** Category for rows written before categories existed (by the legacy `type`). */
export function categoryOf(row: { category?: string | null; type: string }): Category {
  if (isCategory(row.category)) return row.category
  switch (row.type) {
    case 'APPOINTMENT': case 'CONFIRMATION': return 'APPOINTMENTS'
    case 'ESCALATION': return 'PATIENT_EXPERIENCE'
    case 'MESSAGE': return 'TASKS'
    default: return 'SYSTEM'
  }
}

/** Legacy `type` written alongside the category, so older readers keep working. */
export function legacyTypeFor(category: Category): string {
  return category === 'APPOINTMENTS' ? 'APPOINTMENT' : 'SYSTEM'
}

/**
 * Audiences. Management sees business performance and money; reception sees
 * scheduling and engagement without financial figures; dentists see only
 * their own schedule and clinical responsibilities.
 */
export type Audience = 'MANAGEMENT' | 'RECEPTION' | 'DENTIST'

export const AUDIENCE_CATEGORIES: Record<Audience, Category[]> = {
  MANAGEMENT: [...CATEGORIES],
  RECEPTION: ['APPOINTMENTS', 'TREATMENT', 'TASKS', 'PATIENT_EXPERIENCE', 'ACHIEVEMENTS', 'SYSTEM'],
  DENTIST: ['APPOINTMENTS', 'TASKS', 'TREATMENT', 'ACHIEVEMENTS', 'SYSTEM'],
}

export function audienceOf(role: string): Audience | null {
  if (role === 'ADMIN') return 'MANAGEMENT'
  if (role === 'RECEPTIONIST') return 'RECEPTION'
  if (role === 'DOCTOR') return 'DENTIST'
  return null
}

/** Categories a role may receive (and filter by) at all. */
export function categoriesForRole(role: string): Category[] {
  const audience = audienceOf(role)
  return audience ? AUDIENCE_CATEGORIES[audience] : ['SYSTEM', 'TASKS']
}
