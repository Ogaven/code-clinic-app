/**
 * Where the user is in Code Clinic, derived from the route the web app sends.
 * Used to tailor Sarah's greeting, suggested questions and how she reads an
 * ambiguous question ("why is this zero?" on Clinical Production).
 */
export type PageContextInput = {
  path?: string
  section?: string
  period?: string
  filters?: Record<string, string>
  title?: string
}

export type PageContext = {
  key: string
  label: string
  /** Practice Intelligence section, when on the workspace. */
  section: string | null
  period: string | null
  suggestions: string[]
}

const PI_SECTIONS: Record<string, { label: string; suggestions: string[] }> = {
  briefing: { label: 'Daily Briefing', suggestions: ['How is my business performing today?', 'What should my team focus on today?'] },
  actions: { label: 'Action Centre', suggestions: ['Which business opportunities need immediate attention?', 'How do I assign a recommended action?'] },
  scheduling: { label: 'Smart Scheduling', suggestions: ["How can we fill tomorrow's available appointments?", 'Where can I find patients waiting to schedule treatment?'] },
  performance: { label: 'Performance Board', suggestions: ["Why did we miss yesterday's production goal?", 'How is my business performing today?'] },
  dentists: { label: 'Dentist Performance', suggestions: ["How can we make better use of our dentists' time?", 'How do I review dentist performance?'] },
  production: { label: 'Clinical Production', suggestions: ['Why is my approved production showing zero?', 'How do I record completed treatment?'] },
  financial: { label: 'Financial Intelligence', suggestions: ['Why are collections showing "Not recorded"?', "Are we on track to achieve this month's goal?"] },
  growth: { label: 'Growth & Retention', suggestions: ['Which business opportunities need immediate attention?'] },
  experience: { label: 'Patient Experience', suggestions: ['How can we improve patient satisfaction?'] },
  forecasts: { label: 'Forecasts & Insights', suggestions: ["Are we on track to achieve this month's goal?"] },
  impact: { label: 'Intelligence Impact', suggestions: ['What value has Practice Intelligence delivered this month?'] },
  advisor: { label: 'Ask Your Advisor', suggestions: ['How is my business performing today?'] },
  goals: { label: 'Business Goals', suggestions: ['How do I change my production goals?', 'How are goals and progress calculated?'] },
  'data-quality': { label: 'Data Quality', suggestions: ['Why is my approved production showing zero?', 'How do I record completed treatment?'] },
}

const PAGES: Array<{ test: RegExp; key: string; label: string; suggestions: string[] }> = [
  { test: /^\/(dashboard|admin\/dashboard)$/, key: 'overview', label: 'Overview', suggestions: ['How is my business performing today?', 'What should my team focus on today?', "Are we on track to achieve this month's goal?"] },
  { test: /^\/(receptionist\/)?(appointments|appts|scheduling)/, key: 'appointments', label: 'Appointments', suggestions: ['Which appointments are not confirmed?', 'How much dentist time is still available today?', 'How do I book an appointment?'] },
  { test: /^\/doctor\/(my-schedule|schedule)/, key: 'my-schedule', label: 'My schedule', suggestions: ['How many patients do I have today?', 'How much open time is in my schedule today?'] },
  { test: /^\/clinical-production/, key: 'production', label: 'Clinical Production', suggestions: ['Why is my approved production showing zero?', 'How do I record completed treatment?'] },
  { test: /^\/(receptionist\/)?crm/, key: 'crm', label: 'CRM', suggestions: ['Where can I find patients waiting to schedule treatment?', 'Where are my assigned tasks?'] },
  { test: /^\/(receptionist\/|doctor\/)?patients\/[^/]+/, key: 'patient', label: 'Patient profile', suggestions: ["What is this patient's next appointment?", 'Does this patient have treatment waiting to be scheduled?'] },
  { test: /notifications$/, key: 'notifications', label: 'Notifications', suggestions: ['How do I configure notifications?'] },
  { test: /^\/(receptionist\/|doctor\/)?practice-assignments|^\/practice-intelligence\/my-assignments/, key: 'assignments', label: 'My assignments', suggestions: ['Where are my assigned tasks?'] },
  { test: /^\/accounts/, key: 'accounts', label: 'Accounts', suggestions: ['Why are collections showing "Not recorded"?'] },
]

export function resolvePage(input: PageContextInput | undefined, role: string): PageContext {
  const path = (input?.path ?? '').split('?')[0].split('#')[0]
  const period = typeof input?.period === 'string' && /^[a-z0-9-]{1,20}$/.test(input.period) ? input.period : null
  if (path.startsWith('/practice-intelligence') && !path.includes('assignments') && !path.includes('reviews')) {
    const key = input?.section && PI_SECTIONS[input.section] ? input.section : 'briefing'
    return { key: `pi:${key}`, label: `Practice Intelligence · ${PI_SECTIONS[key].label}`, section: key, period, suggestions: role === 'ADMIN' ? PI_SECTIONS[key].suggestions : [] }
  }
  const page = PAGES.find(p => p.test.test(path))
  const generic = role === 'ADMIN'
    ? ['How is my business performing today?', 'How do I change my production goals?', 'How do I configure notifications?']
    : role === 'DOCTOR' ? ['How many patients do I have today?', 'Where are my assigned tasks?', 'How do I configure notifications?']
      : ['Which appointments are not confirmed?', 'Where can I find patients waiting to schedule treatment?', 'How do I configure notifications?']
  if (!page) return { key: 'other', label: input?.title?.slice(0, 60) || 'Code Clinic', section: null, period, suggestions: generic }
  const suggestions = page.key === 'overview' && role !== 'ADMIN' ? generic : page.suggestions
  return { key: page.key, label: page.label, section: null, period, suggestions }
}

/** The patient id in a patient-profile URL, if any. */
export function patientIdFromPath(path: string | undefined): string | null {
  const m = /^\/(?:receptionist\/|doctor\/)?patients\/([0-9a-f-]{36})(?:\/|$)/i.exec(path ?? '')
  return m ? m[1] : null
}
