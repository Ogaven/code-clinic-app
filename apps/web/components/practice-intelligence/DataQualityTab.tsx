'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { AlertTriangle, BookOpenCheck, CalendarCog, CalendarX2, CheckCircle2, ClipboardCheck, Layers, Plus, Receipt, Trash2 } from 'lucide-react'
import type { DataQuality, ScheduleDay } from './types'
import { Drawer, EvidenceList, Panel, Pill, compactUgx, piFetch, ugx } from './ui'
import { ProductionQueue } from './ProductionTab'

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

const METRIC_GUIDE = [
  ['Completed Treatment Value', 'Completed treatment records, including linked corrections and reversals', 'Sum of recorded completed treatment value for the selected Kampala dates', 'Procedures', 'Shown as incomplete when completed visits or older records still need review'],
  ['Booked Treatment Value', 'Live appointments, linked treatment plans and service fees', 'Remaining plan value is shared across its remaining visits; otherwise the booked service fee is used', 'Appointments and treatment plans', 'Cancelled, moved, missed and imported appointments are excluded'],
  ['Payments Received', 'Payment records', 'Sum of payments recorded in the selected Kampala dates', 'Payments', 'Unavailable when Code Clinic has no reliable payment records'],
  ['Available Dentist Time', 'Dentist schedules, breaks, leave, blocks and clinic closures', 'Scheduled working minutes after subtracting unavailable time', 'Dentist minutes', 'Profile-only hours are flagged for confirmation'],
  ['Booked Dentist Time', 'Live appointments inside available working hours', 'Unique overlapping booked intervals inside each dentist’s available time', 'Dentist minutes', 'Overlaps are never counted twice'],
  ['Attendance', 'Appointments with attended or missed outcomes', 'Attended ÷ (attended + missed)', 'Appointments', 'Future and unresolved appointments are excluded'],
  ['Patients seen', 'Attended appointments', 'Unique patient references with an attended visit in the selected dates', 'Patients', 'Multiple visits by one patient count once'],
  ['New patient registrations', 'Patient profile creation date', 'Profiles created in the selected Kampala dates', 'Patients', 'Different from a patient’s first attended visit'],
  ['First visits', 'Attended appointment history', 'Patients whose earliest attended appointment falls in the selected dates', 'Patients', 'Registration date is not used'],
  ['Accepted treatments ready to book', 'Treatment plans marked In Progress', 'Plans with remaining value, no live future appointment and no future agreed follow-up date', 'Treatment plans and unique patients', 'Completed, declined and already-booked plans are excluded'],
  ['Treatments awaiting a patient decision', 'Treatment plans marked Planned', 'Presented plans without acceptance, completion, decline or a live future appointment', 'Treatment plans and unique patients', 'Displayed separately from accepted treatments'],
  ['Routine check-ups due', 'Recorded check-up interval and check-up status', 'Active patients marked due or overdue with no future live appointment', 'Patients', 'Patients without enough check-up information are a separate group'],
  ['Patient source', 'Source selected during registration or captured by an integrated enquiry channel', 'New registrations grouped by recorded source', 'Patients', 'Missing sources are shown as Not recorded and never guessed'],
  ['Recommendations completed', 'Practice Intelligence staff tasks', 'Tasks marked completed in the selected month', 'Tasks', 'Does not by itself claim a patient or financial outcome'],
  ['Business Impact', 'Approved recommendations linked to later appointments, attendance and completed treatment records', 'Each downstream record is attributed once within the stated time window', 'Appointments, patients, minutes and procedures', 'Unrelated clinic activity and unlinked historical activity are excluded'],
] as const

function ScheduleDrawer({ doctor, onClose, onSaved }: { doctor: DataQuality['schedules']['items'][number] | null; onClose: () => void; onSaved: () => void }) {
  const [days, setDays] = useState<ScheduleDay[]>([])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { if (doctor) { setDays(doctor.proposal.map(d => ({ ...d, breaks: [...d.breaks] }))); setError('') } }, [doctor])
  const update = (i: number, patch: Partial<ScheduleDay>) => setDays(prev => prev.map((d, j) => (j === i ? { ...d, ...patch } : d)))
  async function save() {
    if (!doctor) return
    setBusy(true)
    setError('')
    try {
      await piFetch(`/practice-intelligence/schedules/${doctor.doctorId}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ days: days.map(d => ({ dayOfWeek: d.dayOfWeek, isOpen: d.isOpen, openTime: d.isOpen ? d.openTime : null, closeTime: d.isOpen ? d.closeTime : null, breaks: d.isOpen ? d.breaks : [] })) }),
      })
      onSaved()
      onClose()
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to save') } finally { setBusy(false) }
  }
  return (
    <Drawer open={Boolean(doctor)} title={`Confirm ${doctor?.name ?? ''}’s working schedule`} subtitle="Pre-filled with the hours the booking system currently uses. Edit anything that is wrong, then confirm." onClose={onClose}>
      <div className="space-y-2">
        {days.map((d, i) => (
          <div key={d.dayOfWeek} className="rounded-xl border border-gray-100 p-2.5 text-xs dark:border-white/10">
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex w-28 items-center gap-2 font-medium"><input type="checkbox" checked={d.isOpen} onChange={e => update(i, { isOpen: e.target.checked, openTime: d.openTime ?? '08:00', closeTime: d.closeTime ?? '17:00' })} />{DAY_NAMES[d.dayOfWeek]}</label>
              {d.isOpen ? (
                <>
                  <input type="time" aria-label={`${DAY_NAMES[d.dayOfWeek]} start`} value={d.openTime ?? ''} onChange={e => update(i, { openTime: e.target.value })} className="rounded-lg border border-gray-200 p-1 dark:border-white/10 dark:bg-slate-800" />
                  <span>to</span>
                  <input type="time" aria-label={`${DAY_NAMES[d.dayOfWeek]} end`} value={d.closeTime ?? ''} onChange={e => update(i, { closeTime: e.target.value })} className="rounded-lg border border-gray-200 p-1 dark:border-white/10 dark:bg-slate-800" />
                  <button type="button" onClick={() => update(i, { breaks: [...d.breaks, { start: '13:00', end: '14:00' }] })} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2 py-1 dark:border-white/10"><Plus size={12} aria-hidden />Break</button>
                </>
              ) : <span className="text-gray-500">Not working</span>}
            </div>
            {d.isOpen && d.breaks.map((b, bi) => (
              <div key={bi} className="mt-2 flex items-center gap-2 pl-28">
                <span className="text-gray-500">Break</span>
                <input type="time" aria-label="Break start" value={b.start} onChange={e => update(i, { breaks: d.breaks.map((x, k) => (k === bi ? { ...x, start: e.target.value } : x)) })} className="rounded-lg border border-gray-200 p-1 dark:border-white/10 dark:bg-slate-800" />
                <span>to</span>
                <input type="time" aria-label="Break end" value={b.end} onChange={e => update(i, { breaks: d.breaks.map((x, k) => (k === bi ? { ...x, end: e.target.value } : x)) })} className="rounded-lg border border-gray-200 p-1 dark:border-white/10 dark:bg-slate-800" />
                <button type="button" aria-label="Remove break" onClick={() => update(i, { breaks: d.breaks.filter((_, k) => k !== bi) })} className="rounded p-1 text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10"><Trash2 size={12} /></button>
              </div>
            ))}
          </div>
        ))}
        {error && <p className="text-xs text-rose-600" role="alert">{error}</p>}
        <div className="flex gap-2 pt-2">
          <button type="button" disabled={busy} onClick={() => void save()} className="rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>{busy ? 'Saving…' : 'Confirm schedule'}</button>
          <button type="button" onClick={onClose} className="rounded-lg border border-gray-200 px-4 py-2 text-xs font-semibold dark:border-white/10">Cancel</button>
        </div>
        <p className="text-[11px] text-gray-500">Saving writes these seven days as the dentist’s explicit schedule, which the calendar and Sarah’s booking also use. The change is recorded in the audit log.</p>
      </div>
    </Drawer>
  )
}

export default function DataQualityTab({ data, reload }: { data: DataQuality; reload: () => void }) {
  const [editing, setEditing] = useState<DataQuality['schedules']['items'][number] | null>(null)
  const sched = data.schedules.items
  const needs = sched.filter(s => s.status !== 'CONFIRMED')
  const col = data.collections
  const checks = [
    { label: 'Dentist schedules confirmed', ok: needs.length === 0, detail: `${sched.length - needs.length} of ${sched.length}` },
    { label: 'No overlapping bookings', ok: data.overlaps.items.length === 0, detail: `${data.overlaps.totalMinutes} min overlapping` },
    { label: 'Every past appointment has an outcome', ok: data.unresolvedOutcomes.count === 0, detail: `${data.unresolvedOutcomes.count} unresolved` },
    { label: 'Completed visits have treatment values', ok: data.production.completedWithoutEntry.length === 0, detail: `${data.production.completedWithoutEntry.length} missing a completed treatment record` },
    { label: 'Payments received are recorded', ok: col.paymentsLast30Days > 0 || col.invoicesLast30Days === 0, detail: `${col.paymentsLast30Days} payments vs ${col.invoicesLast30Days} invoices` },
    { label: 'Valid appointment durations', ok: data.invalidDurations === 0, detail: `${data.invalidDurations} invalid` },
  ]
  return (
    <div className="space-y-4">
      <Panel title="Data health" icon={ClipboardCheck} actions={<span className="text-[11px] text-gray-500">{data.window.startDate} to {data.window.endDate}</span>}>
        <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {checks.map(c => (
            <li key={c.label} className="flex items-center gap-2 rounded-xl border border-gray-100 p-2.5 text-xs dark:border-white/10">
              {c.ok ? <CheckCircle2 size={16} className="shrink-0 text-emerald-600" aria-label="Passing" /> : <AlertTriangle size={16} className="shrink-0 text-amber-500" aria-label="Needs attention" />}
              <span className="min-w-0"><span className="block font-medium text-gray-800 dark:text-white">{c.label}</span><span className="text-gray-500">{c.detail}</span></span>
            </li>
          ))}
        </ul>
      </Panel>

      <Panel title="How the business figures are calculated" icon={BookOpenCheck}>
        <p className="mb-3 text-xs text-gray-600 dark:text-white/70">All reporting dates use Kampala time. The selected period and dentist filter apply unless the description explicitly says clinic-wide. Missing information is shown as unavailable or incomplete, never silently changed to zero.</p>
        <div className="overflow-x-auto">
          <table className="min-w-[980px] w-full text-left text-[11px]">
            <thead><tr className="border-b border-gray-100 text-gray-500 dark:border-white/10"><th className="p-2">Figure</th><th className="p-2">Source</th><th className="p-2">Calculation</th><th className="p-2">What it counts</th><th className="p-2">Safeguards</th></tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-white/10">{METRIC_GUIDE.map(row => <tr key={row[0]}>{row.map((cell, i) => <td key={cell} className={i === 0 ? 'p-2 font-semibold text-gray-900 dark:text-white' : 'p-2 align-top text-gray-600 dark:text-white/70'}>{cell}</td>)}</tr>)}</tbody>
          </table>
        </div>
      </Panel>

      <Panel title="Dentist schedules" icon={CalendarCog}>
        <p className="mb-3 text-xs text-gray-600 dark:text-white/70">{data.schedules.explanation}</p>
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100 dark:divide-white/10 dark:border-white/10">
          {sched.map(s => (
            <li key={s.doctorId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs">
              <span className="font-medium text-gray-800 dark:text-white">{s.name}</span>
              <span className="flex flex-wrap items-center gap-2">
                <Pill tone={s.status === 'CONFIRMED' ? 'good' : 'warn'}>{s.status === 'CONFIRMED' ? 'Confirmed' : s.status === 'PARTIAL' ? `${7 - s.configuredDays} days missing` : 'Profile hours only'}</Pill>
                <span className="text-gray-500">{s.weeklyScheduledHours} h/week</span>
                <button type="button" onClick={() => setEditing(s)} className="rounded-lg border border-gray-200 px-2.5 py-1 font-semibold hover:border-cyan-300 dark:border-white/15">{s.status === 'CONFIRMED' ? 'Review' : 'Confirm schedule'}</button>
              </span>
            </li>
          ))}
        </ul>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Overlapping bookings" icon={Layers} actions={<Pill tone={data.overlaps.items.length ? 'warn' : 'good'}>{data.overlaps.totalMinutes} min</Pill>}>
          <p className="mb-3 text-xs text-gray-600 dark:text-white/70">{data.overlaps.explanation}</p>
          {data.overlaps.items.length === 0 ? <p className="text-xs text-gray-500">No overlaps in this window.</p> : (
            <ul className="max-h-80 space-y-2 overflow-y-auto">
              {data.overlaps.items.slice(0, 60).map(o => (
                <li key={o.first.id + o.second.id} className="rounded-xl border border-gray-100 p-2 text-xs dark:border-white/10">
                  <div className="mb-1 flex items-center gap-2"><Pill tone="warn">{o.minutes} min</Pill>{o.samePatient && <Pill tone="bad">same patient twice</Pill>}</div>
                  <Link href={o.first.href} className="block truncate text-gray-700 hover:text-cyan-700 dark:text-white/80">{o.first.label}</Link>
                  <Link href={o.second.href} className="block truncate text-gray-700 hover:text-cyan-700 dark:text-white/80">{o.second.label}</Link>
                </li>
              ))}
            </ul>
          )}
        </Panel>
        <Panel title="Past appointments without an outcome" icon={CalendarX2} actions={<Pill tone={data.unresolvedOutcomes.count ? 'warn' : 'good'}>{data.unresolvedOutcomes.count}</Pill>}>
          <p className="mb-3 text-xs text-gray-600 dark:text-white/70">{data.unresolvedOutcomes.explanation}</p>
          <div className="max-h-80 overflow-y-auto"><EvidenceList items={data.unresolvedOutcomes.items.slice(0, 60)} total={data.unresolvedOutcomes.count} /></div>
        </Panel>
      </div>

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Treatment performance records" icon={ClipboardCheck}
          actions={<span className="flex gap-1.5">{Object.entries(data.production.byStatus).map(([k, v]) => <Pill key={k} tone={k === 'APPROVED' ? 'good' : k === 'PENDING' ? 'warn' : 'muted'}>{k.toLowerCase()} {v}</Pill>)}</span>}>
          <p className="mb-3 text-xs text-gray-600 dark:text-white/70">{data.production.explanation}</p>
          <ProductionQueue items={data.production.completedWithoutEntry} onRecorded={reload} />
        </Panel>
        <Panel title="Payments received" icon={Receipt} actions={col.billingChangeRequired ? <Pill tone="bad">Billing decision needed</Pill> : null}>
          <div className="mb-3 grid grid-cols-2 gap-2 text-center text-xs">
            <div className="rounded-xl bg-gray-50 p-2.5 dark:bg-white/5"><p className="text-gray-500">Invoiced · 30 days</p><p className="text-base font-bold">{compactUgx(col.invoicedLast30DaysUGX)}</p><p className="text-gray-500">{col.invoicesLast30Days} invoices</p></div>
            <div className="rounded-xl bg-gray-50 p-2.5 dark:bg-white/5"><p className="text-gray-500">Payments recorded · 30 days</p><p className="text-base font-bold">{ugx(col.collectedLast30DaysUGX)}</p><p className="text-gray-500">{col.paymentsLast30Days} payments · {col.paymentRecordsAllTime} ever</p></div>
          </div>
          <p className="text-xs text-gray-600 dark:text-white/70">{col.explanation}</p>
          <p className="mt-2 text-[11px] text-gray-500">Invoice statuses: {Object.entries(col.invoicesByStatus).map(([k, v]) => `${k.toLowerCase()} ${v}`).join(' · ') || 'none'}. Practice Intelligence never creates financial records.</p>
        </Panel>
      </div>

      <ScheduleDrawer doctor={editing} onClose={() => setEditing(null)} onSaved={reload} />
    </div>
  )
}

