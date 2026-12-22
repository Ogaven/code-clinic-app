/**
 * Sarah's software knowledge base: how Code Clinic works, written for staff.
 *
 * MAINTENANCE (part of every feature release):
 *  1. Add or update the entries a release changes, and bump `since` on them.
 *  2. Add a line to RELEASES.
 *  3. Run the API tests: software-guide.test.ts fails if an entry links to a
 *     page that does not exist in apps/web/app, or a walkthrough points at a
 *     `data-sarah` element that no component renders.
 *
 * Answers are deterministic and free: no language model is used to answer a
 * "how do I" question that the guide covers. Steps and links are filtered by
 * the user's role so Sarah never describes a screen the user cannot open.
 */
export type Role = 'ADMIN' | 'RECEPTIONIST' | 'DOCTOR' | 'ACCOUNTS'
export type GuideLink = { label: string; href: string }
export type WalkStep = { selector: string; title: string; body: string }

export type GuideEntry = {
  id: string
  title: string
  /** Release that introduced or last changed this behaviour. */
  since: string
  roles: Role[]
  patterns: RegExp[]
  summary: string
  steps: Partial<Record<Role, string[]>> & { default?: string[] }
  links: Partial<Record<Role, GuideLink[]>>
  /** Elements (data-sarah="…") to highlight, in order, on the first link's page. */
  walkthrough?: WalkStep[]
  /** Answer with live figures too (see assistant orchestrator). */
  live?: 'production-zero' | 'collections' | 'unscheduled'
}

export const CURRENT_RELEASE = '2026.12'

export const RELEASES: Array<{ version: string; date: string; notes: string[] }> = [
  { version: '2026.12', date: '2026-12-01', notes: [
    'Notification centre with categories, filters, history, preferences and Ask Sarah.',
    'Scheduled business briefings (morning, midday, tomorrow, end of day, weekly, monthly) in Kampala time.',
    'Event alerts: open dentist time, unconfirmed appointments, overlaps, production shortfall, goals achieved, patient feedback, overdue tasks and verified Practice Intelligence outcomes.',
    'Administrators with goal authority save Business Goals directly; delegated users still submit for approval.',
    'Sarah understands the page you are on and guides you step by step.',
    'Treatment Scheduling: book accepted treatment onto the calendar, clarify partial acceptances, and see the 7-day booking rate and median time from acceptance to booking.',
  ] },
  { version: '2026.11', date: '2026-11-28', notes: ['Executive Practice Intelligence: daily briefing, Business Goals, Intelligence Impact and Ask Your Advisor.'] },
]

const ALL: Role[] = ['ADMIN', 'RECEPTIONIST', 'DOCTOR', 'ACCOUNTS']
const pi = (section: string, period = 'today') => `/practice-intelligence?period=${period}#${section}`

export const GUIDE: GuideEntry[] = [
  {
    id: 'change-goals', title: 'Change production goals', since: '2026.12', roles: ['ADMIN'],
    patterns: [/(change|set|update|edit|adjust|lower|raise|increase|decrease).*(goal|target)/i, /(goal|target).*(change|set|update|edit)/i, /business goals?/i],
    summary: 'Production goals are set per weekday in Business Goals and take effect from the date you choose. Past days always keep the goal that applied at the time.',
    steps: { ADMIN: [
      'Open AI Practice Intelligence, choose the Setup group, then Business Goals.',
      'Enter the production goal for each weekday. Amounts are shown with thousands separators; use 0 for days the clinic is closed.',
      'Choose the effective date (today or later) and, if you wish, the other targets such as attendance and treatment acceptance.',
      'Select "Save changes" and confirm. If your account is set up as a delegated user, the button reads "Submit for approval" and another administrator approves it.',
      'For one unusual day (for example a half day), use "One-day goal override" further down the page instead.',
    ] },
    links: { ADMIN: [{ label: 'Open Business Goals', href: pi('goals', 'month') }] },
    walkthrough: [
      { selector: 'pi-section-goals', title: 'Business Goals', body: 'This is where your production goals live.' },
      { selector: 'goals-daily-form', title: 'Daily goals', body: 'Set the goal for each weekday and the date it starts.' },
      { selector: 'goals-save', title: 'Save', body: 'Save your changes. You will be asked to confirm first.' },
    ],
  },
  {
    id: 'production-zero', title: 'Approved production shows zero', since: '2026.12', roles: ['ADMIN'], live: 'production-zero',
    patterns: [/(approved )?production.*(zero|0|nothing|empty|blank|not showing|missing)/i, /\bwhy\b.*(no|zero) production/i],
    summary: 'Approved production only counts completed treatment that has been recorded and approved. A zero usually means entries are missing or waiting for approval, not that no work was done.',
    steps: { ADMIN: [
      'Open Clinical Production for the day in question.',
      'Record production for every completed visit listed under "Completed visits without production".',
      'Ask a second administrator to approve the entries. Pending entries are not counted until approved.',
    ] },
    links: { ADMIN: [{ label: 'Clinical production', href: pi('production', 'today') }, { label: 'Clinical production entries', href: '/clinical-production' }] },
  },
  {
    id: 'record-treatment', title: 'Record completed treatment', since: '2026.11', roles: ['ADMIN', 'DOCTOR'],
    patterns: [/record.*(treatment|production|completed|procedure)/i, /(enter|add).*(production|completed treatment)/i, /production entr/i],
    summary: 'Completed treatment becomes approved production in two steps: an administrator records the entry against the visit, and a second administrator approves it.',
    steps: {
      ADMIN: [
        'Open Clinical Production (or AI Practice Intelligence → Performance → Clinical Production).',
        'Find the completed visit, enter what was delivered and its value, and save.',
        'A second administrator reviews and approves the entry. Only approved entries count towards goals.',
      ],
      DOCTOR: [
        'Write your treatment notes in the patient record as usual and mark the visit complete in Live Flow.',
        'Management records the production value from your completed visits and approves it. You do not need to enter amounts yourself.',
      ],
    },
    links: { ADMIN: [{ label: 'Clinical production', href: '/clinical-production' }], DOCTOR: [{ label: 'Live flow', href: '/doctor/flow' }, { label: 'My patients', href: '/doctor/patients' }] },
  },
  {
    id: 'book-treatment', title: 'Book accepted treatment', since: '2026.12', roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
    patterns: [/book.*(treatment|next|additional|second|follow.?on) visit/i, /(partial(ly)? accept|clarify.*scope)/i, /treatment scheduling/i, /(treatment )?booking rate/i, /acceptance.*(to|and) book/i, /(time|days) (from|between) accept/i],
    summary: 'Accepted procedures are booked from Treatment Scheduling onto the normal calendar. Only procedures the patient accepted, with any dentist review cleared, can be booked. A cancelled or missed visit returns the procedure to the list automatically.',
    steps: {
      default: [
        'Open Treatment Scheduling and choose the "To book" tab.',
        'Select "Book visit" (or "Book next visit" for a treatment that needs several visits). The patient and planned service are already filled in; choose the dentist, date and time, and confirm.',
        'Partially accepted plans are under "Clarify scope": record whether the patient accepted this procedure, with a short note, before booking.',
        'Booking another visit while one is already booked asks you to confirm it is an additional visit, so nobody double-books by accident.',
        'The 7-day booking rate and median time from acceptance to booking use only recorded decisions and bookings. They show "—" until there is enough evidence.',
      ],
      DOCTOR: [
        'Open Reports → Treatment pipeline → Treatment scheduling. You see your own patients only.',
        'Select "Book visit" on an accepted procedure to book it in your diary.',
        'Cases awaiting your clinical review must be cleared in Treatment follow-up before they can be booked.',
      ],
    },
    links: {
      ADMIN: [{ label: 'Treatment Scheduling', href: '/crm/treatment-scheduling' }],
      RECEPTIONIST: [{ label: 'Treatment Scheduling', href: '/receptionist/crm/treatment-scheduling' }],
      DOCTOR: [{ label: 'Treatment scheduling', href: '/doctor/reports/treatment-scheduling' }],
    },
    walkthrough: [
      { selector: 'treatment-scheduling-metrics', title: 'Acceptance to booking', body: 'Booking rate and time to booking, from recorded events only.' },
      { selector: 'treatment-scheduling-tabs', title: 'Worklist', body: '"To book" lists accepted procedures that still need a visit; "Clarify scope" holds partial acceptances.' },
      { selector: 'treatment-scheduling-list', title: 'Book a visit', body: 'Select "Book visit" on a procedure to book it on the normal calendar.' },
    ],
  },
  {
    id: 'unscheduled', title: 'Patients waiting to schedule treatment', since: '2026.12', roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'], live: 'unscheduled',
    patterns: [/(waiting|ready|need).*(schedul|book)/i, /(unscheduled|unbooked).*(treatment|patients?)/i, /accepted treatment/i, /\bwhere\b.*(find|see).*patients.*(treatment|schedule)/i],
    summary: 'Treatment Scheduling lists every procedure the patient has accepted that still needs a visit. Plans still awaiting the patient\'s decision stay in Treatment Follow-up.',
    steps: {
      ADMIN: ['Open CRM → Patient Engagement → Treatment Scheduling. The "To book" tab lists accepted procedures without a visit.', 'Select "Book visit" to book it on the normal calendar. AI Practice Intelligence → Smart Scheduling also matches accepted treatment to open dentist time.'],
      RECEPTIONIST: ['Open Patient Engagement → Treatment Scheduling. The "To book" tab lists accepted procedures without a visit.', 'Select "Book visit" to book it on the normal calendar.'],
      DOCTOR: ['Open Reports → Treatment pipeline → Treatment scheduling to see your patients\' accepted procedures and their visits.'],
    },
    links: {
      ADMIN: [{ label: 'Treatment Scheduling', href: '/crm/treatment-scheduling' }, { label: 'Smart Scheduling', href: pi('scheduling') }],
      RECEPTIONIST: [{ label: 'Treatment Scheduling', href: '/receptionist/crm/treatment-scheduling' }],
      DOCTOR: [{ label: 'Treatment scheduling', href: '/doctor/reports/treatment-scheduling' }],
    },
  },
  {
    id: 'dentist-performance', title: 'Review dentist performance', since: '2026.11', roles: ['ADMIN'],
    patterns: [/(dentist|doctor).*(performance|utili[sz]ation|productivity|hours)/i, /review.*(dentist|doctor)/i],
    summary: 'Dentist Performance compares booked time with each dentist\'s available hours, and separately shows measured treatment time from Live Flow, plus approved production.',
    steps: { ADMIN: [
      'Open AI Practice Intelligence → Performance → Dentist Performance and pick the period.',
      '"Booked time" is appointment time in the diary. "Measured treatment time" is recorded in Live Flow, from the patient going in with the dentist to the visit being completed. They answer different questions.',
      'Available hours already exclude approved absences, blocked time and clinic closures.',
    ] },
    links: { ADMIN: [{ label: 'Dentist performance', href: pi('dentists', 'week') }] },
  },
  {
    id: 'assign-action', title: 'Assign a recommended action', since: '2026.11', roles: ['ADMIN'],
    patterns: [/assign.*(action|recommend|task)/i, /\bhow\b.*(action cent(re|er))/i, /\b(how|where)\b.*recommend.*(assign|approve)/i],
    summary: 'Recommendations are proposals. Nothing is sent or booked until a person does it. Approval assigns the work to a member of staff.',
    steps: { ADMIN: [
      'Open AI Practice Intelligence → Today → Action Centre.',
      'Choose a recommendation and select "Submit for review".',
      'Open Reviews, approve the recommendation and choose who it is assigned to.',
      'The assignee sees it under My assignments and records the outcome when done. Outcomes feed Intelligence Impact.',
    ] },
    links: { ADMIN: [{ label: 'Action Centre', href: pi('actions') }, { label: 'Reviews', href: '/practice-intelligence/reviews' }] },
  },
  {
    id: 'collections-not-recorded', title: 'Collections show "Not recorded"', since: '2026.11', roles: ['ADMIN', 'ACCOUNTS'], live: 'collections',
    patterns: [/collection.*(not recorded|missing|zero|blank)/i, /\bwhy\b.*collection/i, /not recorded/i],
    summary: 'Collections are only reported once payments are recorded in Code Clinic. Until then they are labelled "Not recorded" rather than shown as zero, so the figure is never misleading.',
    steps: { ADMIN: ['Record payments against invoices in Accounts (or at Live Checkout).', 'Once at least one payment exists, Financial Intelligence shows verified collections.'], ACCOUNTS: ['Record payments against invoices in Receivables or at Live Checkout.'] },
    links: { ADMIN: [{ label: 'Financial Intelligence', href: pi('financial', 'month') }], ACCOUNTS: [{ label: 'Receivables', href: '/accounts/receivables' }, { label: 'Live checkout', href: '/accounts/live-checkout' }] },
  },
  {
    id: 'configure-notifications', title: 'Configure notifications', since: '2026.12', roles: ALL,
    patterns: [/(configure|set ?up|change|turn (off|on)|mute|stop|manage).*(notification|alert|briefing)/i, /notification (settings|preferences)/i],
    summary: 'Open the bell, then the settings (gear) icon. Choose which categories and briefings you receive and whether important items reach your phone.',
    steps: {
      default: ['Select the bell at the top of the screen.', 'Select the gear icon in the notification panel.', 'Switch categories and briefings on or off, then save. Your history is always kept.'],
      ADMIN: ['Select the bell at the top of the screen, then the gear icon.', 'Under "My notifications", choose categories, briefings and phone alerts.', 'Under "Clinic briefing schedule", set the times (Kampala time), thresholds and which briefings run for the whole clinic.'],
    },
    links: {},
    walkthrough: [
      { selector: 'notification-bell', title: 'Notifications', body: 'Your notifications live here.' },
      { selector: 'notification-settings', title: 'Settings', body: 'Choose what you receive.' },
    ],
  },
  {
    id: 'confirm-appointments', title: 'Confirm appointments', since: '2026.11', roles: ['ADMIN', 'RECEPTIONIST'],
    patterns: [/confirm.*appointment/i, /unconfirmed/i],
    summary: 'Unconfirmed appointments are listed on the confirmation dashboard. Staff review and send each reminder; nothing is sent automatically from here.',
    steps: { default: ['Open AI Suite → Confirmation dashboard.', 'Review each unconfirmed appointment and confirm it, or contact the patient.'] },
    links: { ADMIN: [{ label: 'Confirmation dashboard', href: '/ai-suite/confirmation-dashboard' }], RECEPTIONIST: [{ label: 'Confirmation dashboard', href: '/receptionist/ai-suite/confirmation-dashboard' }] },
  },
  {
    id: 'book-appointment', title: 'Book an appointment', since: '2026.10', roles: ['ADMIN', 'RECEPTIONIST'],
    patterns: [/(book|create|make|schedule) (an |a )?(new )?appointment/i, /\bhow\b.*book/i],
    summary: 'Appointments are booked from the Appointments page, where open time for each dentist is shown.',
    steps: { default: ['Open Appointments.', 'Pick the dentist and an open time, choose the patient and service, and save.'] },
    links: { ADMIN: [{ label: 'Appointments', href: '/appointments' }], RECEPTIONIST: [{ label: 'Appointments', href: '/receptionist/appointments' }] },
  },
  {
    id: 'approve-production', title: 'Approve production entries', since: '2026.11', roles: ['ADMIN'],
    patterns: [/approve.*production/i, /pending.*(production|entries)/i],
    summary: 'Each production entry needs a second administrator to approve it. The person who recorded an entry cannot approve it.',
    steps: { ADMIN: ['Open Clinical Production and select the pending entries.', 'Check each entry against the visit and approve or reject it.'] },
    links: { ADMIN: [{ label: 'Clinical production', href: '/clinical-production' }] },
  },
  {
    id: 'my-tasks', title: 'Find my assigned tasks', since: '2026.11', roles: ['ADMIN', 'RECEPTIONIST', 'DOCTOR'],
    patterns: [/(my|assigned).*(tasks?|assignments?)/i, /\bwhere\b.*tasks?/i, /outstanding tasks?/i],
    summary: 'Tasks assigned to you from Practice Intelligence are under My assignments. CRM follow-ups are in CRM.',
    steps: { default: ['Open My assignments to see tasks approved for you and record the outcome when done.'] },
    links: {
      ADMIN: [{ label: 'My assignments', href: '/practice-intelligence/my-assignments' }, { label: 'CRM follow-ups', href: '/crm/follow-ups' }],
      RECEPTIONIST: [{ label: 'My assignments', href: '/receptionist/practice-assignments' }, { label: 'CRM follow-ups', href: '/receptionist/crm/follow-ups' }],
      DOCTOR: [{ label: 'My assignments', href: '/doctor/practice-assignments' }],
    },
  },
  {
    id: 'ask-sarah-notification', title: 'Ask Sarah about a notification', since: '2026.12', roles: ALL,
    patterns: [/ask sarah/i, /(explain|understand).*notification/i],
    summary: 'Important notifications have an "Ask Sarah" button. Sarah re-checks the figures against current records, explains what happened and why it matters, and suggests next steps.',
    steps: { default: ['Open the bell.', 'On a notification, select "Ask Sarah".'] },
    links: {},
  },
  {
    id: 'goal-calculation', title: 'How goals and progress are calculated', since: '2026.12', roles: ['ADMIN'],
    patterns: [/\bhow\b.*(goal|target).*(calculat|work|count)/i, /capacity.adjusted/i, /scheduled (treatment )?value.*(mean|differ|vs|versus)/i, /(difference|differ).*(scheduled|approved)/i],
    summary: 'The weekly or monthly goal is the sum of each day\'s goal in force on that day (after closures and one-day goals), so every period adds up the same way. Scheduled treatment value is booked work; approved production is completed and approved work. Only approved production counts towards the goal.',
    steps: { ADMIN: ['The capacity-adjusted goal scales the day\'s goal to dentist time actually available after absences and blocked time.', 'Attendance is attended ÷ (attended + missed). Visits still awaiting an outcome are excluded and shown separately.'] },
    links: { ADMIN: [{ label: 'Daily briefing', href: pi('briefing') }, { label: 'Business Goals', href: pi('goals', 'month') }] },
  },
  {
    id: 'whats-new', title: "What's new in Code Clinic", since: '2026.12', roles: ALL,
    patterns: [/what('?s| is) new/i, /(latest|recent) (features?|updates?|changes?|release)/i, /release notes/i],
    summary: 'Here is what changed recently.',
    steps: {},
    links: {},
  },
]

export type GuideAnswer = {
  entry: GuideEntry
  steps: string[]
  links: GuideLink[]
  walkthrough?: WalkStep[]
}

export function roleOf(role: string): Role {
  return (['ADMIN', 'RECEPTIONIST', 'DOCTOR', 'ACCOUNTS'] as const).includes(role as Role) ? role as Role : 'RECEPTIONIST'
}

/** Best guide entry for a question, limited to what the role can use. */
export function findGuide(question: string, role: string): GuideAnswer | null {
  const r = roleOf(role)
  const q = question.trim()
  if (q.length < 3) return null
  const entry = GUIDE.find(e => e.roles.includes(r) && e.patterns.some(p => p.test(q)))
  if (!entry) return null
  if (entry.id === 'whats-new') {
    return { entry, steps: RELEASES.slice(0, 2).flatMap(rel => rel.notes.map(n => `${rel.version}: ${n}`)), links: [] }
  }
  const steps = entry.steps[r] ?? entry.steps.default ?? []
  const links = entry.links[r] ?? []
  return { entry, steps, links, walkthrough: entry.walkthrough && (links.length || entry.id === 'configure-notifications') ? entry.walkthrough : undefined }
}

export function guideTopicsFor(role: string): Array<{ id: string; title: string }> {
  const r = roleOf(role)
  return GUIDE.filter(e => e.roles.includes(r)).map(e => ({ id: e.id, title: e.title }))
}
