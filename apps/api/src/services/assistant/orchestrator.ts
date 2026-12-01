import type { PrismaClient } from '@prisma/client'
import { classifyQuestion, type AdvisorAnswer } from '../practice-intelligence/advisor'
import { askAdvisor } from '../practice-intelligence/ask-advisor'
import { loadBriefing, loadCollections } from '../practice-intelligence/briefing-loader'
import type { Briefing } from '../practice-intelligence/briefing'
import { kampalaEndExclusive, kampalaStart } from '../practice-intelligence/loader'
import { isPeriod, periodRange, type PeriodKey } from '../practice-intelligence/periods'
import { explainNotification } from '../intelligent-notifications/explain'
import { hoursText, ugx } from '../intelligent-notifications/templates'
import { findGuide, type GuideLink, type WalkStep } from './software-guide'
import { patientIdFromPath, resolvePage, type PageContext, type PageContextInput } from './page-context'
import type { Actor } from './pending-actions'

/**
 * Sarah, the staff assistant. Answers are deterministic wherever possible —
 * from the software guide and from the same calculations as Practice
 * Intelligence — and say which kind of statement each line is: a verified
 * fact, a forecast, a recommendation or guidance. Only questions that need
 * genuine reasoning reach the language model (see assistant route).
 */
export type SectionKind = 'fact' | 'forecast' | 'recommendation' | 'guide' | 'note'
export type ReplySection = { kind: SectionKind; title?: string; lines: string[] }
export type Basis = 'CLINIC_RECORDS' | 'SOFTWARE_GUIDE' | 'AI_FROM_AGGREGATES' | 'AI_ASSISTED' | 'NONE'
export type Proposal = { token: string; title: string; summary: string; confirmLabel: string }

export type Reply = {
  content: string
  sections: ReplySection[]
  figures: Array<{ label: string; value: string }>
  links: GuideLink[]
  walkthrough?: WalkStep[]
  proposals?: Proposal[]
  suggestions: string[]
  basis: Basis
  checkedAt: string
  clientActions: Array<Record<string, unknown>>
}

export type AssistantContext = PageContextInput & { notificationId?: string; intent?: 'explain-notification' }
export type Viewer = Actor & { firstName: string }

const piHref = (section: string, period: string) => `/practice-intelligence?period=${period}#${section}`

/** Which kind of statement an advisor line is. */
export function classifyLine(line: string): SectionKind {
  const l = line.replace(/^[•\-\d.\s]+/, '')
  if (/\b(would|projected|on track|if (those|every|these)|forecast|likely|expected to|including treatment already scheduled)\b/i.test(l)) return 'forecast'
  if (/^(fill|offer|book|review|call|consider|reviewing|set|record|follow|try|ask|start|confirm|also confirm|booking|smart scheduling lists)\b/i.test(l) || /\b(is the most direct way|may reduce|you could|we recommend)\b/i.test(l)) return 'recommendation'
  return 'fact'
}

/** Groups consecutive lines by kind; bullets under a "…:" heading share the heading's kind. */
export function sectionsFromLines(lines: string[]): ReplySection[] {
  const out: ReplySection[] = []
  let inherited: SectionKind | null = null
  for (const line of lines) {
    const bullet = /^\s*•/.test(line)
    const kind: SectionKind = bullet && inherited ? inherited : classifyLine(line)
    if (!bullet) inherited = line.trim().endsWith(':') ? kind : null
    const last = out[out.length - 1]
    if (last && last.kind === kind) last.lines.push(line)
    else out.push({ kind, lines: [line] })
  }
  return out
}

function reply(partial: Partial<Reply> & { sections: ReplySection[]; basis: Basis }, page: PageContext, now: Date): Reply {
  const content = partial.content ?? partial.sections.flatMap(s => s.lines).join('\n')
  return {
    content, figures: [], links: [], suggestions: page.suggestions, checkedAt: now.toISOString(), clientActions: [],
    ...partial,
  }
}

function advisorReply(a: AdvisorAnswer, page: PageContext, now: Date): Reply {
  return reply({
    sections: sectionsFromLines(a.answer),
    figures: a.figures,
    links: a.links.map(l => ({ label: l.label, href: piHref(l.section, l.period) })),
    basis: a.basis === 'AI_FROM_AGGREGATES' ? 'AI_FROM_AGGREGATES' : 'CLINIC_RECORDS',
  }, page, now)
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
/** "Tue 1 Dec, 08:30" in Kampala time for ISO timestamps; other text unchanged. */
export const whenText = (when: string) => (/^\d{4}-\d{2}-\d{2}T/.test(when)
  ? new Date(when).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kampala' })
  : when)
const kampalaTime = (d: Date) => new Date(d.getTime() + 3 * 3_600_000).toISOString().slice(11, 16)

async function scopedBriefing(db: PrismaClient, viewer: Viewer, period: PeriodKey, now: Date): Promise<Briefing | null> {
  if (viewer.role === 'DOCTOR') return viewer.doctorId ? loadBriefing(db, period, now, viewer.doctorId) : null
  return loadBriefing(db, period, now)
}

// ── Live additions to software-guide answers ───────────────────────────────

async function liveGuide(db: PrismaClient, kind: string, viewer: Viewer, period: PeriodKey, now: Date): Promise<ReplySection | null> {
  if (kind === 'production-zero' && viewer.role === 'ADMIN') {
    const b = await loadBriefing(db, period, now)
    const p = b.production
    const lines: string[] = []
    if (p.status === 'INCOMPLETE') {
      lines.push(`For ${b.label.toLowerCase()}, approved production is ${ugx(p.approvedUGX)} because records are incomplete, not because no work was done:`)
      if (p.completedVisitsWithoutEntry) lines.push(`• ${count(p.completedVisitsWithoutEntry, 'completed visit')} ${p.completedVisitsWithoutEntry === 1 ? 'has' : 'have'} no production entry.`)
      if (p.pendingCount) lines.push(`• ${count(p.pendingCount, 'entry', 'entries')} worth ${ugx(p.pendingUGX)} ${p.pendingCount === 1 ? 'is' : 'are'} waiting for approval.`)
    } else if (p.status === 'ZERO') lines.push(`For ${b.label.toLowerCase()}, every completed visit is recorded and nothing was approved, so zero is a genuine figure.`)
    else if (p.status === 'NOT_YET') lines.push(`No visits have been completed ${b.label.toLowerCase() === 'today' ? 'yet today' : `for ${b.label.toLowerCase()}`}, so there is nothing to approve yet.`)
    else lines.push(`For ${b.label.toLowerCase()}, approved production is ${ugx(p.approvedUGX)} and all completed visits are recorded.`)
    return { kind: 'fact', title: `Your records (${b.label.toLowerCase()})`, lines }
  }
  if (kind === 'collections' && (viewer.role === 'ADMIN' || viewer.role === 'ACCOUNTS')) {
    const r = periodRange('month', now)
    const c = await loadCollections(db, kampalaStart(r.startDate), kampalaEndExclusive(r.endDate))
    return { kind: 'fact', title: 'Your records', lines: [c.recorded
      ? `Payments are being recorded (${c.paymentRecordsAllTime} so far). This month ${ugx(c.collectedUGX)} has been collected.`
      : 'No payment has ever been recorded in Code Clinic, which is why collections show "Not recorded".'] }
  }
  if (kind === 'unscheduled') {
    const b = await scopedBriefing(db, viewer, 'today', now)
    if (!b) return null
    const money = viewer.role === 'ADMIN'
    return { kind: 'fact', title: 'Right now', lines: [
      `${count(b.unscheduled.acceptedCount, 'patient')} accepted treatment that is not booked${money ? ` (${ugx(b.unscheduled.acceptedUGX)})` : ''}.`,
      `${count(b.unscheduled.plannedCount, 'plan')} ${b.unscheduled.plannedCount === 1 ? 'is' : 'are'} awaiting the patient's decision${money ? ` (${ugx(b.unscheduled.plannedUGX)})` : ''}.`,
      ...(b.unscheduled.onHoldCount ? [`${count(b.unscheduled.onHoldCount, 'plan')} ${b.unscheduled.onHoldCount === 1 ? 'has' : 'have'} an agreed future follow-up date and ${b.unscheduled.onHoldCount === 1 ? 'is' : 'are'} not included.`] : []),
    ] }
  }
  return null
}

// ── Role-scoped live answers (schedule, confirmations, open time) ──────────

const SCHEDULE_Q = /(how many|which|who).*(patients?|appointments?).*(today|tomorrow)|my (day|schedule)|schedule (today|tomorrow)|today'?s (schedule|appointments)/i
const UNCONFIRMED_Q = /(unconfirmed|not (been )?confirmed|awaiting confirmation|need(s)? confirm)/i
const OPEN_TIME_Q = /(open|free|available|spare) (dentist |chair )?(time|slots?|hours?)|dentist time (is )?(still )?available|how much (dentist )?time/i

async function scheduleAnswer(db: PrismaClient, viewer: Viewer, question: string, page: PageContext, now: Date): Promise<Reply | null> {
  const wantsUnconfirmed = UNCONFIRMED_Q.test(question)
  const wantsOpen = OPEN_TIME_Q.test(question)
  if (!wantsUnconfirmed && !wantsOpen && !SCHEDULE_Q.test(question)) return null
  const period: PeriodKey = /tomorrow/i.test(question) ? 'tomorrow' : 'today'
  const b = await scopedBriefing(db, viewer, period, now)
  if (!b) return reply({ sections: [{ kind: 'note', lines: ['I could not find a dentist profile linked to your account, so I cannot show your schedule.'] }], basis: 'NONE' }, page, now)
  const when = period
  const mine = viewer.role === 'DOCTOR'
  const lines: string[] = []
  if (b.closed) lines.push(`The clinic is closed ${when}.`)
  else {
    lines.push(`${mine ? 'You have' : 'There are'} ${count(b.patients.booked, 'patient')}${b.patients.appointments !== b.patients.booked ? ` (${count(b.patients.appointments, 'appointment')})` : ''} booked ${when}${period === 'today' ? `; ${b.attendance.attended} attended so far` : ''}.`)
    lines.push(`${b.patients.unconfirmed ? `${count(b.patients.unconfirmed, 'upcoming appointment')} ${b.patients.unconfirmed === 1 ? 'is' : 'are'} not confirmed.` : 'Every upcoming appointment is confirmed.'}`)
    lines.push(`${hoursText(b.capacity.freeMinutesRemaining)} of ${mine ? 'your' : 'dentist'} time is still open${b.capacity.utilisationPercent !== null ? ` (${b.capacity.utilisationPercent}% of available time booked)` : ''}.`)
  }
  const sections: ReplySection[] = [{ kind: 'fact', lines }]
  if (wantsUnconfirmed && b.patients.unconfirmed > 0 && !b.closed) {
    const r = periodRange(period, now)
    const rows = await db.appointment.findMany({
      // From the start of the requested day (or now, for today), never earlier days.
      where: { startAt: { gte: new Date(Math.max(now.getTime(), kampalaStart(r.startDate).getTime())), lt: kampalaEndExclusive(r.endDate) }, status: 'PENDING', staffConfirmedAt: null, ...(mine ? { doctorId: viewer.doctorId! } : {}) },
      select: { startAt: true, patient: { select: { firstName: true } }, doctor: { select: { user: { select: { lastName: true } } } } },
      orderBy: { startAt: 'asc' }, take: 10,
    })
    if (rows.length) sections.push({ kind: 'fact', title: rows.length < b.patients.unconfirmed ? `Not yet confirmed (first ${rows.length})` : 'Not yet confirmed', lines: rows.map(a => `• ${kampalaTime(a.startAt)} ${a.patient.firstName}${mine ? '' : ` with Dr. ${a.doctor.user.lastName}`}`) })
  }
  if (wantsOpen && !b.closed && b.capacity.freeMinutesRemaining >= 30 && b.unscheduled.acceptedCount > 0 && !mine) {
    sections.push({ kind: 'recommendation', lines: [`Offer the open time to the ${count(b.unscheduled.acceptedCount, 'patient')} with accepted treatment that is not booked.`] })
  }
  const links: GuideLink[] = viewer.role === 'ADMIN'
    ? [{ label: 'Smart Scheduling', href: piHref('scheduling', period) }, { label: 'Appointments', href: '/appointments' }]
    : viewer.role === 'RECEPTIONIST'
      ? [{ label: 'Appointments', href: '/receptionist/appointments' }, { label: 'Confirmations', href: '/receptionist/ai-suite/confirmation-dashboard' }]
      : [{ label: 'My schedule', href: '/doctor/my-schedule' }]
  return reply({ sections, links, basis: 'CLINIC_RECORDS' }, page, now)
}

// ── Action Centre ──────────────────────────────────────────────────────────

const ACTION_Q = /(action cent(re|er)|recommend(ation|ed)s?|eligible|which patients|who (can|could|should) (we )?(book|fill|call)|suggest(ed)? patients|patients? for (the )?(open|available|free) (slots?|time|appointments?))/i

export async function actionCentreAnswer(
  db: PrismaClient, viewer: Viewer, question: string, page: PageContext, now: Date,
  deps: { buildActions: (doctorId: string | null, now: Date) => Promise<{ actions: Array<{ evidenceKey: string; type: string; title: string; detail: string; priority: string; when: string | null; candidates?: Array<{ patientName: string; reason: string }>; task: { approvalStatus: string | null; status: string } | null }> }>; propose: (title: string, summary: string, kind: 'create_recommendation', args: Record<string, unknown>) => Proposal },
): Promise<Reply | null> {
  if (viewer.role !== 'ADMIN' || !ACTION_Q.test(question)) return null
  const payload = await deps.buildActions(null, now)
  const open = payload.actions.filter(a => !a.task)
  const pending = payload.actions.filter(a => a.task?.approvalStatus === 'PENDING_REVIEW').length
  const assigned = payload.actions.filter(a => a.task?.approvalStatus === 'APPROVED' && a.task.status === 'OPEN').length
  const wantsPatients = /(eligible|which patients|who|suggest|patients? for)/i.test(question)
  const sections: ReplySection[] = [{ kind: 'fact', lines: [
    `The Action Centre has ${count(open.length, 'new suggestion')}, ${count(pending, 'recommendation')} awaiting your review and ${count(assigned, 'assigned task')} in progress.`,
  ] }]
  const fill = open.filter(a => a.type === 'FILL_SLOT' && a.candidates?.length).slice(0, 3)
  if (wantsPatients && fill.length) {
    sections.push({ kind: 'recommendation', title: 'Suggested patients for open time', lines: fill.flatMap(a => [`${a.title}${a.when ? ` (${whenText(a.when)})` : ''}:`, ...(a.candidates ?? []).slice(0, 3).map(c => `• ${c.patientName}: ${c.reason}`)]) })
  } else if (open.length) {
    sections.push({ kind: 'recommendation', title: 'Top suggestions', lines: open.slice(0, 4).map(a => `• ${a.title}`) })
  }
  const proposals = open.slice(0, 2).map(a => deps.propose(`Submit for review: ${a.title}`, `Add "${a.title}" to the review queue. Nothing is sent or booked; after approval it is assigned to a member of staff.`, 'create_recommendation', {
    evidenceKey: a.evidenceKey, title: a.title.slice(0, 200), description: a.detail.slice(0, 2000), proposedAction: a.type,
  }))
  sections.push({ kind: 'note', lines: ['Patients are never contacted automatically. Staff approve and carry out every contact and booking.'] })
  return reply({ sections, proposals, links: [{ label: 'Action Centre', href: piHref('actions', 'today') }, { label: 'Reviews', href: '/practice-intelligence/reviews' }], basis: 'CLINIC_RECORDS' }, page, now)
}

// ── Patient profile (within the user's existing access) ────────────────────

async function patientAnswer(db: PrismaClient, viewer: Viewer, ctx: AssistantContext, question: string, page: PageContext, now: Date): Promise<Reply | null> {
  const patientId = patientIdFromPath(ctx.path)
  if (!patientId || !/(this patient|next appointment|treatment (waiting|to schedule|plan)|their)/i.test(question)) return null
  const allowed = viewer.role === 'ADMIN'
    || (viewer.role === 'RECEPTIONIST' && viewer.permissions.patients !== false)
    || (viewer.role === 'DOCTOR' && Boolean(viewer.doctorId) && await db.appointment.count({ where: { patientId, doctorId: viewer.doctorId! } }) > 0)
  if (!allowed) return reply({ sections: [{ kind: 'note', lines: ["I can't share details about this patient with your account."] }], basis: 'NONE' }, page, now)
  const [next, plans] = await Promise.all([
    db.appointment.findFirst({ where: { patientId, startAt: { gte: now }, status: { notIn: ['CANCELLED', 'CANCELLED_RESCHEDULED', 'RESCHEDULED', 'NO_SHOW'] } }, orderBy: { startAt: 'asc' }, select: { startAt: true, service: { select: { name: true } }, doctor: { select: { user: { select: { lastName: true } } } } } }),
    db.treatmentPlan.findMany({ where: { patientId, status: { in: ['Planned', 'In Progress'] } }, select: { status: true, appointments: { where: { startAt: { gte: now } }, select: { id: true } } } }),
  ])
  const unbooked = plans.filter(p => p.appointments.length === 0)
  const lines = [
    next ? `Next appointment: ${new Date(next.startAt.getTime() + 3 * 3_600_000).toISOString().slice(0, 16).replace('T', ' at ')} for ${next.service.name} with Dr. ${next.doctor.user.lastName}.` : 'No upcoming appointment is booked.',
    `${count(unbooked.filter(p => p.status === 'In Progress').length, 'accepted treatment')} and ${count(unbooked.filter(p => p.status === 'Planned').length, 'plan')} awaiting a decision have no upcoming appointment.`,
  ]
  return reply({ sections: [{ kind: 'fact', lines }], basis: 'CLINIC_RECORDS' }, page, now)
}

// ── Entry point ────────────────────────────────────────────────────────────

const BUSINESS_TERMS = /(business|production|revenue|goal|target|profit|perform|on track|financ|collect|value|money|ugx)/i

export async function respondDeterministic(
  db: PrismaClient, viewer: Viewer, question: string, ctx: AssistantContext, now: Date,
  deps: Parameters<typeof actionCentreAnswer>[5],
): Promise<Reply | null> {
  const page = resolvePage(ctx, viewer.role)
  const period: PeriodKey = isPeriod(ctx.period) ? ctx.period : 'today'

  // 1. A notification the user opened with "Ask Sarah".
  if (ctx.notificationId && (ctx.intent === 'explain-notification' || /\b(this|the) (notification|alert|briefing)\b|explain|what happened|why does (this|it) matter/i.test(question))) {
    const e = await explainNotification(db, ctx.notificationId, { id: viewer.id, role: viewer.role, doctorId: viewer.doctorId }, now)
    if (!e) return reply({ sections: [{ kind: 'note', lines: ['I could not find that notification on your account.'] }], basis: 'NONE' }, page, now)
    const sections: ReplySection[] = [
      { kind: 'fact', title: 'What happened', lines: [e.what] },
      { kind: 'note', title: 'Why it matters', lines: [e.why] },
    ]
    if (e.evidence.length) sections.push({ kind: 'fact', title: `Supporting information (when it was sent, ${kampalaTime(new Date(e.createdAt))})`, lines: e.evidence.map(f => `• ${f.label}: ${f.value}`) })
    sections.push({ kind: e.revalidation.status === 'changed' || e.revalidation.status === 'resolved' ? 'note' : 'fact', title: 'Checked against current records', lines: [e.revalidation.note, ...e.revalidation.now.slice(0, 8).map(f => `• ${f.label}: ${f.value}`)] })
    if (e.nextSteps.length) sections.push({ kind: 'recommendation', title: 'What you can do next', lines: e.nextSteps.map(s => `• ${s}`) })
    return reply({ sections, links: e.links, basis: 'CLINIC_RECORDS', suggestions: ['What should my team focus on today?', 'How do I configure notifications?'] }, page, now)
  }

  // 2. Software guidance, with live figures where the guide asks for them.
  const guide = findGuide(question, viewer.role)
  if (guide) {
    const sections: ReplySection[] = [{ kind: 'guide', title: guide.entry.title, lines: [guide.entry.summary] }]
    if (guide.steps.length) sections.push({ kind: 'guide', title: guide.entry.id === 'whats-new' ? 'Recent releases' : 'Steps', lines: guide.steps.map((s, i) => (guide.entry.id === 'whats-new' ? `• ${s}` : `${i + 1}. ${s}`)) })
    if (guide.entry.live) {
      const live = await liveGuide(db, guide.entry.live, viewer, period, now).catch(() => null)
      if (live) sections.push(live)
    }
    return reply({ sections, links: guide.links, walkthrough: guide.walkthrough, basis: 'SOFTWARE_GUIDE' }, page, now)
  }

  // 3. Patient profile questions, within existing access.
  const patient = await patientAnswer(db, viewer, ctx, question, page, now)
  if (patient) return patient

  // 4. Action Centre (management).
  const actions = await actionCentreAnswer(db, viewer, question, page, now, deps)
  if (actions) return actions

  // 5. Schedule, confirmations and open time (every role, scoped).
  const schedule = await scheduleAnswer(db, viewer, question, page, now)
  if (schedule) return schedule

  // 6. Business questions: management only, same calculations as Practice Intelligence.
  const intent = classifyQuestion(question)
  if (viewer.role === 'ADMIN' && intent !== 'unknown') {
    const answer = await askAdvisor(db, question, now, { allowModel: false })
    if (answer.recognised) return advisorReply(answer, page, now)
  }
  if (viewer.role !== 'ADMIN' && BUSINESS_TERMS.test(question)) {
    return reply({ sections: [{ kind: 'note', lines: ['Business and financial performance is available to management. I can help with today\'s schedule, confirmations, open time and your tasks.'] }], basis: 'NONE' }, page, now)
  }
  return null
}

export { advisorReply }
