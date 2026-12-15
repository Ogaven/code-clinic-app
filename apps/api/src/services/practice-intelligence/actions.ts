import { occupiesTime } from './lifecycle'
import { kampalaDayOf, type PiAppointment } from './analytics'
import type { DoctorDay } from './schedule'

/**
 * Prescriptive Action Centre. Every item is a proposal: nothing here sends a
 * message, books, moves or cancels an appointment. Staff open the linked
 * record or workflow, or assign the item to a staff member.
 */
export type ActionType = 'FILL_SLOT' | 'SCHEDULE_TREATMENT' | 'SEND_REMINDER' | 'RESCHEDULE_APPOINTMENT' | 'RECALL_PATIENT' | 'REBOOK_PATIENT'

export type Candidate = { patientId: string; patientName: string; reason: string; source: 'WAITLIST' | 'TREATMENT_PLAN' | 'MISSED' | 'RECALL'; href: string; contactNote?: string | null }

export type ActionItem = {
  evidenceKey: string
  type: ActionType
  title: string
  detail: string
  priority: 'high' | 'medium' | 'low'
  valueUGX: number | null
  when: string | null
  links: Array<{ label: string; href: string }>
  candidates?: Candidate[]
  draft?: string
}

export type Gap = { doctorId: string; doctorName: string; day: string; start: string; end: string; minutes: number; startAt: number }

const clock = (t: number) => new Date(t + 3 * 3_600_000).toISOString().slice(11, 16)
const dayLabel = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-GB', {
  weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
})

export function gapsFromDays(days: DoctorDay[], bookings: PiAppointment[], doctorNames: Map<string, string>, now: number, minMinutes = 30): Gap[] {
  const gaps: Gap[] = []
  for (const day of days) {
    if (!day.open || !day.shift) continue
    const busy = bookings
      .filter(b => b.doctorId === day.doctorId && occupiesTime(b.status))
      .map(b => ({ start: b.startAt.getTime(), end: b.endAt.getTime() }))
    const unavailable = [...day.breaks, ...day.blocked, ...busy].sort((a, b) => a.start - b.start)
    let cursor = Math.max(day.shift.start, now)
    const push = (end: number) => {
      const minutes = Math.round((end - cursor) / 60_000)
      if (minutes >= minMinutes) {
        gaps.push({ doctorId: day.doctorId, doctorName: doctorNames.get(day.doctorId) ?? 'Dentist', day: day.day, start: clock(cursor), end: clock(end), minutes, startAt: cursor })
      }
    }
    for (const u of unavailable) {
      if (u.end <= cursor) continue
      if (u.start >= day.shift.end) break
      if (u.start > cursor) push(Math.min(u.start, day.shift.end))
      cursor = Math.max(cursor, u.end)
    }
    if (cursor < day.shift.end) push(day.shift.end)
  }
  return gaps.sort((a, b) => a.startAt - b.startAt)
}

export function reminderDraft(a: { patientFirstName: string; doctorName: string; serviceName: string; startAt: Date }): string {
  const local = new Date(a.startAt.getTime() + 3 * 3_600_000)
  const day = local.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
  return `Hello ${a.patientFirstName}, this is Code Clinic reminding you of your ${a.serviceName} appointment with ${a.doctorName} on ${day} at ${clock(a.startAt.getTime())}. Please reply YES to confirm or let us know if you need a different time. Thank you!`
}

export function buildActions(input: {
  now: Date
  gaps: Gap[]
  upcoming: Array<PiAppointment & { patientFirstName: string; doctorName: string; patientPhone: string | null }>
  doctorDays: DoctorDay[]
  waitlist: Array<{ id: string; patientId: string; patientName: string; serviceName: string; durationMins: number; preferredDoctorId: string | null; preferredDateFrom: Date | null; preferredDateTo: Date | null; requestedAt: Date }>
  treatmentPlans: Array<{ id: string; patientId: string; patientName: string; doctorId: string | null; status: string; value: number; label: string; createdAt: Date }>
  recall: Array<{ patientId: string; patientName: string; recallStatus: string }>
  /** Missed appointments (last 30 days) whose patient has nothing booked since. */
  missed?: Array<{ appointmentId: string; patientId: string; patientName: string; serviceName: string; doctorId: string; startAt: Date; durationMins: number }>
  /** Communication preference notes by patient (opt-outs, preferred channel). */
  contactNotes?: Map<string, string>
}): ActionItem[] {
  const contact = (patientId: string) => input.contactNotes?.get(patientId) ?? null
  const missed = input.missed ?? []
  const now = input.now.getTime()
  const actions: ActionItem[] = []
  const used = new Set<string>()

  // ── Fill open slots in the next 7 days ───────────────────────────────────
  for (const gap of input.gaps.filter(g => g.startAt < now + 7 * 86_400_000).slice(0, 20)) {
    const candidates: Candidate[] = []
    for (const w of input.waitlist) {
      if (candidates.length >= 3) break
      if (used.has(w.patientId) || w.durationMins > gap.minutes) continue
      if (w.preferredDoctorId && w.preferredDoctorId !== gap.doctorId) continue
      if (w.preferredDateFrom && gap.startAt < w.preferredDateFrom.getTime()) continue
      if (w.preferredDateTo && gap.startAt > w.preferredDateTo.getTime() + 86_400_000) continue
      candidates.push({ patientId: w.patientId, patientName: w.patientName, source: 'WAITLIST', reason: `Waitlisted for ${w.serviceName} (${w.durationMins} min)`, href: `/waitlist` })
    }
    for (const p of input.treatmentPlans) {
      if (candidates.length >= 3) break
      if (used.has(p.patientId) || candidates.some(c => c.patientId === p.patientId)) continue
      if (p.doctorId && p.doctorId !== gap.doctorId) continue
      candidates.push({ patientId: p.patientId, patientName: p.patientName, source: 'TREATMENT_PLAN', reason: `Unscheduled ${p.label} · UGX ${p.value.toLocaleString()}`, href: `/patients/${p.patientId}?tab=treatment` })
    }
    for (const m of missed) {
      if (candidates.length >= 3) break
      if (used.has(m.patientId) || candidates.some(c => c.patientId === m.patientId) || m.durationMins > gap.minutes) continue
      candidates.push({ patientId: m.patientId, patientName: m.patientName, source: 'MISSED', reason: `Missed ${m.serviceName} on ${kampalaDayOf(m.startAt)} (${m.durationMins} min)`, href: `/patients/${m.patientId}?tab=appointments` })
    }
    for (const r of input.recall) {
      if (candidates.length >= 3) break
      if (used.has(r.patientId) || candidates.some(c => c.patientId === r.patientId)) continue
      candidates.push({ patientId: r.patientId, patientName: r.patientName, source: 'RECALL', reason: 'Due for a routine dental check-up', href: `/patients/${r.patientId}?tab=appointments` })
    }
    candidates.forEach(c => { used.add(c.patientId); c.contactNote = contact(c.patientId) })
    actions.push({
      evidenceKey: `slot:${gap.doctorId.slice(0, 36)}:${gap.day}:${gap.start.replace(':', '')}`,
      type: 'FILL_SLOT',
      title: `Fill ${gap.minutes} min with ${gap.doctorName}`,
      detail: `${dayLabel(gap.day)}, ${gap.start}–${gap.end} is available.${candidates.length ? ' Suggested patients are listed.' : ' No suitable patient was found from the waitlist, accepted treatments or routine check-ups.'}`,
      priority: gap.startAt - now < 2 * 86_400_000 ? 'high' : 'medium',
      valueUGX: null, when: new Date(gap.startAt).toISOString(),
      links: [{ label: 'Open this dentist and time', href: `/scheduling?date=${gap.day}&doctorId=${encodeURIComponent(gap.doctorId)}&start=${encodeURIComponent(gap.start)}` }],
      candidates,
    })
  }

  // ── Unscheduled accepted / planned treatment ─────────────────────────────
  for (const p of [...input.treatmentPlans].sort((a, b) => b.value - a.value).slice(0, 20)) {
    actions.push({
      evidenceKey: `treatment:${p.id.slice(0, 100)}`,
      type: 'SCHEDULE_TREATMENT',
      title: `Schedule ${p.label} for ${p.patientName}`,
      detail: `Treatment plan is ${p.status.toLowerCase()} with no upcoming appointment linked.`,
      priority: p.value >= 500_000 ? 'high' : p.value >= 100_000 ? 'medium' : 'low',
      valueUGX: p.value, when: null,
      links: [{ label: 'Open treatment plan', href: `/patients/${p.patientId}?tab=treatment` }, { label: 'Treatment pipeline', href: '/treatment-pipeline' }],
    })
  }

  // ── Reminder drafts for unconfirmed appointments in the next 48 hours ────
  for (const a of input.upcoming
    .filter(a => a.startAt.getTime() > now && a.startAt.getTime() < now + 48 * 3_600_000 && a.status === 'PENDING' && !a.staffConfirmedAt)
    .slice(0, 30)) {
    const day = kampalaDayOf(a.startAt)
    actions.push({
      evidenceKey: `reminder:${a.id.slice(0, 100)}`,
      type: 'SEND_REMINDER',
      title: `Confirm ${a.patientName} · ${dayLabel(day)} at ${clock(a.startAt.getTime())}`,
      detail: `${a.serviceName} with ${a.doctorName} is not yet confirmed. Review the draft, then contact the patient through the usual channel.`,
      priority: a.startAt.getTime() - now < 24 * 3_600_000 ? 'high' : 'medium',
      valueUGX: null, when: a.startAt.toISOString(),
      links: [{ label: 'Open appointment', href: `/scheduling?date=${day}&appointment=${encodeURIComponent(a.id)}` }, { label: 'Open patient', href: `/patients/${a.patientId}?tab=appointments` }],
      draft: reminderDraft(a),
    })
  }

  // ── Appointments that fall outside availability or overlap ───────────────
  const dayIndex = new Map(input.doctorDays.map(d => [`${d.doctorId}|${d.day}`, d]))
  const live = input.upcoming.filter(a => a.startAt.getTime() > now && occupiesTime(a.status))
  for (const a of live) {
    const day = kampalaDayOf(a.startAt)
    const dd = dayIndex.get(`${a.doctorId}|${day}`)
    let reason: string | null = null
    if (dd && !dd.open) reason = dd.closedBySpecialDay ? 'the clinic is closed that day' : 'the dentist is not scheduled that day'
    else if (dd && dd.absent) reason = 'the dentist is blocked for the whole day'
    else if (dd && dd.blocked.some(b => b.start < a.endAt.getTime() && b.end > a.startAt.getTime())) reason = 'it overlaps the dentist’s blocked time'
    else if (live.some(o => o.id !== a.id && o.doctorId === a.doctorId && o.startAt < a.endAt && o.endAt > a.startAt && o.createdAt < a.createdAt)) reason = 'it overlaps an earlier booking for the same dentist'
    if (!reason) continue
    const duration = Math.round((a.endAt.getTime() - a.startAt.getTime()) / 60_000)
    const alt = input.gaps.find(g => g.minutes >= duration && g.doctorId === a.doctorId && g.startAt > now) ??
      input.gaps.find(g => g.minutes >= duration && g.startAt > now)
    actions.push({
      evidenceKey: `reschedule:${a.id.slice(0, 100)}`,
      type: 'RESCHEDULE_APPOINTMENT',
      title: `Review ${a.patientName} on ${dayLabel(day)} at ${clock(a.startAt.getTime())}`,
      detail: `Suggested for rescheduling because ${reason}.${alt ? ` Nearest suitable opening: ${alt.doctorName}, ${dayLabel(alt.day)} at ${alt.start}.` : ' No suitable opening found in the next 14 days.'}`,
      priority: 'high', valueUGX: null, when: a.startAt.toISOString(),
      links: [{ label: 'Open appointment', href: `/scheduling?date=${day}&appointment=${encodeURIComponent(a.id)}` }, ...(alt ? [{ label: 'Open suggested time', href: `/scheduling?date=${alt.day}&doctorId=${encodeURIComponent(alt.doctorId)}&start=${encodeURIComponent(alt.start)}` }] : [])],
    })
  }

  // ── Missed appointments with nothing rebooked ────────────────────────────
  for (const m of missed.filter(m => !used.has(m.patientId)).slice(0, 15)) {
    const note = contact(m.patientId)
    actions.push({
      evidenceKey: `rebook:${m.patientId.slice(0, 100)}`,
      type: 'REBOOK_PATIENT',
      title: `Rebook ${m.patientName}`,
      detail: `Missed ${m.serviceName} on ${dayLabel(kampalaDayOf(m.startAt))} and has nothing booked since.${note ? ` ${note}.` : ''}`,
      priority: 'medium', valueUGX: null, when: null,
      links: [{ label: 'Open patient', href: `/patients/${m.patientId}?tab=appointments` }, { label: 'Missed appointment', href: `/scheduling?date=${kampalaDayOf(m.startAt)}&appointment=${encodeURIComponent(m.appointmentId)}` }],
    })
  }

  // ── Patients due for a routine check-up with nothing booked ──────────────
  for (const r of input.recall.filter(r => !used.has(r.patientId)).slice(0, 15)) {
    actions.push({
      evidenceKey: `recall:${r.patientId.slice(0, 100)}`,
      type: 'RECALL_PATIENT',
      title: `Arrange a routine check-up for ${r.patientName}`,
      detail: 'The patient is due for a routine dental check-up and has no future appointment.',
      priority: r.recallStatus === 'DUE' ? 'low' : 'medium', valueUGX: null, when: null,
      links: [{ label: 'Open patient', href: `/patients/${r.patientId}?tab=appointments` }, { label: 'CRM', href: '/crm' }],
    })
  }

  const rank = { high: 0, medium: 1, low: 2 }
  return actions.sort((a, b) => rank[a.priority] - rank[b.priority])
}
