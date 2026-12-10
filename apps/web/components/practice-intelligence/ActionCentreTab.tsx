'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  BellRing, CalendarClock, CalendarPlus, CalendarX, CheckCircle2, ClipboardCheck, Copy, ListTodo, Repeat, ShieldCheck, Stethoscope, UserRoundSearch, Users,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { ActionItem, Actions } from './types'
import { ErrorNote, Kpi, Panel, Pill, compactUgx, hours, piFetch, ugx } from './ui'

const TYPE_META: Record<ActionItem['type'], { label: string; icon: typeof CalendarPlus }> = {
  FILL_SLOT: { label: 'Fill open slot', icon: CalendarPlus },
  SCHEDULE_TREATMENT: { label: 'Schedule treatment', icon: Stethoscope },
  SEND_REMINDER: { label: 'Confirm appointment', icon: BellRing },
  RESCHEDULE_APPOINTMENT: { label: 'Reschedule', icon: Repeat },
  RECALL_PATIENT: { label: 'Routine check-up', icon: UserRoundSearch },
  REBOOK_PATIENT: { label: 'Rebook missed', icon: CalendarX },
}

type ReviewTask = {
  id: string; entityId: string; title: string; description: string | null; proposedAction: string | null
  approvalStatus: string | null; status: string; assignedToId: string | null; createdAt: string
  completionFindings: string | null; outcome?: string | null
}
type Staff = { id: string; firstName: string; lastName: string; role: string }

function taskLabel(task: ActionItem['task']): { text: string; tone: 'muted' | 'warn' | 'good' | 'bad' | 'default' } | null {
  if (!task) return null
  if (task.approvalStatus === 'PENDING_REVIEW') return { text: 'Awaiting approval', tone: 'warn' }
  if (task.approvalStatus === 'REJECTED') return { text: 'Rejected', tone: 'bad' }
  if (task.status === 'DONE') return { text: 'Completed', tone: 'good' }
  if (task.assignedToId) return { text: 'Approved · assigned', tone: 'default' }
  return { text: 'Approved · unassigned', tone: 'default' }
}

function ActionCard({ item, onSubmit, busy }: { item: ActionItem; onSubmit: (item: ActionItem) => void; busy: boolean }) {
  const [copied, setCopied] = useState(false)
  const meta = TYPE_META[item.type]
  const status = taskLabel(item.task)
  return (
    <li className="rounded-2xl border border-gray-100 bg-white p-3.5 shadow-sm dark:border-white/10 dark:bg-white/5">
      <div className="flex items-start gap-3">
        <span className="rounded-xl bg-cyan-50 p-2 text-cyan-700 dark:bg-cyan-500/10 dark:text-cyan-300"><meta.icon size={16} aria-hidden /></span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-gray-800 dark:text-white">{item.title}</p>
            <Pill tone={item.priority === 'high' ? 'bad' : item.priority === 'medium' ? 'warn' : 'muted'}>{item.priority}</Pill>
            {item.valueUGX ? <Pill tone="good">{ugx(item.valueUGX)}</Pill> : null}
            {status && <Pill tone={status.tone}>{status.text}</Pill>}
          </div>
          <p className="mt-1 text-xs text-gray-600 dark:text-white/70">{item.detail}</p>
          {item.candidates && item.candidates.length > 0 && (
            <ul className="mt-2 space-y-1">
              {item.candidates.map(c => (
                <li key={c.patientId}>
                  <Link href={c.href} className="flex flex-wrap items-center gap-2 rounded-lg bg-gray-50 px-2 py-1.5 text-xs hover:bg-cyan-50 dark:bg-white/5 dark:hover:bg-white/10">
                    <Users size={12} className="text-gray-400" aria-hidden />
                    <span className="font-medium text-gray-800 dark:text-white">{c.patientName}</span>
                    <span className="text-gray-500">{c.reason}</span>
                    {c.contactNote && <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-500/10 dark:text-amber-200">{c.contactNote}</span>}
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {item.draft && (
            <div className="mt-2 rounded-xl border border-dashed border-gray-200 p-2.5 text-xs text-gray-700 dark:border-white/15 dark:text-white/80">
              <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Reminder draft · not sent</p>
              <p>{item.draft}</p>
              <button type="button" onClick={() => { void navigator.clipboard?.writeText(item.draft!).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }) }}
                className="mt-2 inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2 py-1 text-[11px] font-semibold dark:border-white/15">
                <Copy size={12} aria-hidden />{copied ? 'Copied' : 'Copy draft'}
              </button>
            </div>
          )}
          <div className="mt-2.5 flex flex-wrap gap-2">
            {item.links.map(l => (
              <Link key={l.href + l.label} href={l.href} className="rounded-lg border border-gray-200 px-2.5 py-1 text-[11px] font-semibold text-gray-700 hover:border-cyan-300 dark:border-white/15 dark:text-white/80">{l.label}</Link>
            ))}
            {!item.task && (
              <button type="button" disabled={busy} onClick={() => onSubmit(item)}
                className="rounded-lg px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-60" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
                Approve & Assign
              </button>
            )}
          </div>
        </div>
      </div>
    </li>
  )
}

function ReviewQueue({ refreshKey, onChanged }: { refreshKey: number; onChanged: () => void }) {
  const [tasks, setTasks] = useState<ReviewTask[]>([])
  const [staff, setStaff] = useState<Staff[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      const [r, s] = await Promise.all([
        piFetch<{ tasks: ReviewTask[] }>('/practice-intelligence-tasks/recommendations'),
        piFetch<{ users: Staff[] }>('/practice-intelligence-tasks/assignees'),
      ])
      setTasks(r.tasks)
      setStaff(s.users)
      setError('')
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to load the review queue') }
  }, [])
  useEffect(() => { void load() }, [load, refreshKey])
  async function act(id: string, run: () => Promise<unknown>) {
    setBusy(id)
    try { await run(); await load(); onChanged() } catch (e) { setError(e instanceof Error ? e.message : 'Action failed') } finally { setBusy(null) }
  }
  const open = tasks.filter(t => t.approvalStatus === 'PENDING_REVIEW' || (t.approvalStatus === 'APPROVED' && t.status !== 'DONE'))
  const done = tasks.filter(t => t.status === 'DONE').slice(0, 8)
  const staffName = (id: string | null) => { const s = staff.find(x => x.id === id); return s ? `${s.firstName} ${s.lastName}` : 'Unassigned' }
  return (
    <div className="space-y-3">
      {error && <ErrorNote message={error} onRetry={() => void load()} />}
      {open.length === 0 && <p className="text-xs text-gray-500">No open recommendations. Assign an action to a team member to get started.</p>}
      <ul className="space-y-2">
        {open.map(t => (
          <li key={t.id} className="rounded-xl border border-gray-100 p-3 text-xs dark:border-white/10">
            <div className="flex flex-wrap items-center gap-2"><span className="font-semibold text-gray-800 dark:text-white">{t.title}</span><Pill tone={t.approvalStatus === 'PENDING_REVIEW' ? 'warn' : 'default'}>{t.approvalStatus === 'PENDING_REVIEW' ? 'Awaiting approval' : 'Approved'}</Pill></div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {t.approvalStatus === 'PENDING_REVIEW' && (
                <>
                  <button type="button" disabled={busy === t.id} onClick={() => void act(t.id, () => piFetch(`/practice-intelligence-tasks/recommendations/${t.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'APPROVED', notes: 'Approved from Action Centre' }) }))} className="rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white disabled:opacity-60">Approve</button>
                  <button type="button" disabled={busy === t.id} onClick={() => void act(t.id, () => piFetch(`/practice-intelligence-tasks/recommendations/${t.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'REJECTED', notes: 'Rejected from Action Centre' }) }))} className="rounded-lg border border-gray-200 px-2.5 py-1 font-semibold disabled:opacity-60 dark:border-white/15">Reject</button>
                </>
              )}
              <label className="flex items-center gap-1">
                <span className="sr-only">Assign to</span>
                <select value={t.assignedToId ?? ''} disabled={busy === t.id}
                  onChange={e => void act(t.id, () => piFetch(`/practice-intelligence-tasks/recommendations/${t.id}/assign`, { method: 'POST', body: JSON.stringify({ assignedToId: e.target.value || null }) }))}
                  className="rounded-lg border border-gray-200 bg-transparent px-2 py-1 dark:border-white/15">
                  <option value="">Unassigned</option>
                  {staff.map(s => <option key={s.id} value={s.id}>{s.firstName} {s.lastName} · {s.role.toLowerCase()}</option>)}
                </select>
              </label>
              {t.assignedToId && <span className="text-gray-500">→ {staffName(t.assignedToId)}</span>}
            </div>
          </li>
        ))}
      </ul>
      {done.length > 0 && (
        <div>
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-500">Recent outcomes</p>
          <ul className="space-y-1 text-xs">
            {done.map(t => (
              <li key={t.id} className="flex items-start gap-2"><CheckCircle2 size={13} className="mt-0.5 shrink-0 text-emerald-600" aria-hidden /><span><span className="font-medium">{t.title}</span>{t.outcome ? ` · ${t.outcome.toLowerCase().replace(/_/g, ' ')}` : ''}{t.completionFindings ? ` — ${t.completionFindings}` : ''}</span></li>
            ))}
          </ul>
        </div>
      )}
      <Link href="/practice-intelligence/reviews" className="inline-block text-xs font-semibold text-cyan-700 dark:text-cyan-300">Full review history →</Link>
    </div>
  )
}

export default function ActionCentreTab({ data, reload, initialFilter = 'ALL' }: { data: Actions; reload: () => void; initialFilter?: ActionItem['type'] | 'ALL' }) {
  const [filter, setFilter] = useState<ActionItem['type'] | 'ALL'>(initialFilter)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [refreshKey, setRefreshKey] = useState(0)
  const [selected, setSelected] = useState<ActionItem | null>(null)
  const [assignees, setAssignees] = useState<Staff[]>([])
  const [assignee, setAssignee] = useState('')
  async function prepare(item: ActionItem) {
    setBusy(true); setMessage('')
    try { const result = await piFetch<{ users: Staff[] }>('/practice-intelligence-tasks/assignees'); setAssignees(result.users); setAssignee(''); setSelected(item) }
    catch (e) { setMessage(e instanceof Error ? e.message : 'Unable to load staff') }
    finally { setBusy(false) }
  }
  const items = useMemo(() => data.actions.filter(a => filter === 'ALL' || a.type === filter), [data.actions, filter])
  const counts = useMemo(() => {
    const m: Record<string, number> = {}
    for (const a of data.actions) m[a.type] = (m[a.type] ?? 0) + 1
    return m
  }, [data.actions])

  async function submit(item: ActionItem) {
    setBusy(true)
    setMessage('')
    try {
      const description = [item.detail, ...(item.candidates ?? []).map(c => `Candidate: ${c.patientName} — ${c.reason}`), ...item.links.map(l => `${l.label}: ${l.href}`)].join('\n').slice(0, 2000)
      await piFetch('/practice-intelligence-tasks/recommendations', {
        method: 'POST', body: JSON.stringify({ evidenceKey: item.evidenceKey, title: item.title.slice(0, 200), description, proposedAction: item.type, approve: true, assignedToId: assignee }),
      })
      setSelected(null)
      setMessage('Assigned. Nothing is sent or changed until staff act on it.')
      setRefreshKey(k => k + 1)
      reload()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Unable to submit')
    } finally { setBusy(false) }
  }

  const s = data.summary
  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-cyan-100 bg-gradient-to-r from-cyan-50 to-indigo-50 p-4 text-sm text-slate-700 dark:border-cyan-500/20 dark:from-cyan-500/10 dark:to-indigo-500/10 dark:text-slate-200">
        <h2 className="font-bold text-slate-900 dark:text-white">Turn business opportunities into clear staff tasks</h2>
        <p className="mt-1">Action Centre explains what needs attention, why it matters and which patient or appointment supports it. Management assigns the work; authorized staff still contact patients and make booking changes through the normal clinic workflow. Completion and measurable results appear in Business Impact.</p>
      </section>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Open slots · 7 days" value={`${s.openSlots}`} sub={`${hours(s.openMinutes)} free`} icon={CalendarClock} />
        <Kpi label="Treatment plans needing a next step" value={compactUgx(s.unscheduledTreatmentUGX)} sub={`${s.acceptedUnscheduled ?? 0} accepted plans for ${s.acceptedUnscheduledPatients ?? 0} patients · ${s.unscheduledTreatments - (s.acceptedUnscheduled ?? 0)} plans awaiting decisions for ${s.awaitingDecisionPatients ?? 0} patients`} icon={Stethoscope} />
        <Kpi label="Active waitlist" value={`${s.activeWaitlist}`} icon={ListTodo} />
        <Kpi label="Check-ups due, not booked" value={`${s.recallWithoutBooking}`} icon={UserRoundSearch} />
        <Kpi label="Reminders to confirm" value={`${counts.SEND_REMINDER ?? 0}`} sub="Next 48 hours" icon={BellRing} />
        <Kpi label="To reschedule" value={`${counts.RESCHEDULE_APPOINTMENT ?? 0}`} icon={Repeat} tone={(counts.RESCHEDULE_APPOINTMENT ?? 0) ? 'warn' : 'default'} />
      </div>

      <div className="flex items-start gap-2 rounded-xl border border-cyan-100 bg-cyan-50/60 p-3 text-xs text-cyan-900 dark:border-cyan-500/20 dark:bg-cyan-500/5 dark:text-cyan-200">
        <ShieldCheck size={16} className="mt-0.5 shrink-0" aria-hidden />
        <p>Assigning a recommendation creates a staff task only. It does not contact a patient or create, move or cancel an appointment. Those actions stay with authorized clinic staff.</p>
      </div>

      {selected && <Panel title="Assign recommendation">
        <p className="text-sm font-semibold">{selected.title}</p>
        <label className="mt-2 block text-xs">Assign to
          <select value={assignee} onChange={e => setAssignee(e.target.value)} disabled={busy} className="mt-1 block w-full rounded-lg border bg-transparent p-2">
            <option value="">Select staff member</option>
            {assignees.map(s => <option key={s.id} value={s.id}>{s.firstName} {s.lastName} · {s.role.toLowerCase()}</option>)}
          </select>
        </label>
        <p className="mt-2 text-xs">This assigns a task only. No patient contact or appointment change is performed.</p>
        <div className="mt-3 flex gap-2">
          <button type="button" disabled={busy || !assignee} onClick={() => void submit(selected)} className="rounded-lg bg-[#1A237E] px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Assign task</button>
          <button type="button" disabled={busy} onClick={() => setSelected(null)} className="rounded-lg border px-3 py-2 text-xs">Cancel</button>
        </div>
      </Panel>}
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-3 xl:col-span-2">
          <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter actions">
            {(['ALL', 'FILL_SLOT', 'SCHEDULE_TREATMENT', 'SEND_REMINDER', 'REBOOK_PATIENT', 'RESCHEDULE_APPOINTMENT', 'RECALL_PATIENT'] as const).map(t => (
              <button key={t} type="button" role="tab" aria-selected={filter === t} onClick={() => setFilter(t)}
                className={cn('rounded-full px-3 py-1 text-xs font-semibold transition', filter === t ? 'bg-[#1A237E] text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200 dark:bg-white/10 dark:text-white/70')}>
                {t === 'ALL' ? `All (${data.actions.length})` : `${TYPE_META[t].label} (${counts[t] ?? 0})`}
              </button>
            ))}
          </div>
          {message && <p className="text-xs text-gray-600 dark:text-white/70" role="status">{message}</p>}
          {items.length === 0 ? <Panel><p className="text-xs text-gray-500">No actions of this type right now.</p></Panel> : (
            <ul className="space-y-2.5">{items.map(item => <ActionCard key={item.evidenceKey} item={item} onSubmit={i => void prepare(i)} busy={busy} />)}</ul>
          )}
        </div>
        <Panel title="Assigned work and outcomes" icon={ClipboardCheck} className="h-fit">
          <ReviewQueue refreshKey={refreshKey} onChanged={reload} />
        </Panel>
      </div>
    </div>
  )
}

