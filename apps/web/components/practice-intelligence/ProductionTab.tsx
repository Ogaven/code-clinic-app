'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { BadgeCheck, ClipboardCheck, ClipboardList, Goal, Stethoscope, Target, Wallet } from 'lucide-react'
import type { Overview } from './types'
import { Drawer, ErrorNote, Kpi, Panel, Pill, Progress, compactUgx, percent, piFetch, ugx } from './ui'

type QueueItem = Overview['completedWithoutProduction'][number]

function toLocalInput(iso: string): string {
  return new Date(new Date(iso).getTime() + 3 * 3_600_000).toISOString().slice(0, 16)
}

/** Prefilled from a completed visit; staff confirm the delivered value. Another administrator approves it. */
export function RecordProductionDrawer({ item, onClose, onSaved }: { item: QueueItem | null; onClose: () => void; onSaved: () => void }) {
  const [amount, setAmount] = useState('')
  const [deliveredAt, setDeliveredAt] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!item) return
    setAmount('')
    setDeliveredAt(toLocalInput(item.deliveredAt))
    setNote(item.label.split(' · ').slice(2).join(' · '))
    setError('')
  }, [item])
  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!item) return
    const value = Number(amount)
    if (!Number.isInteger(value) || value < 1) { setError('Enter the delivered value in whole UGX.'); return }
    if (note.trim().length < 3) { setError('Describe the treatment delivered.'); return }
    setBusy(true)
    setError('')
    try {
      await piFetch('/clinical-production/entries', {
        method: 'POST',
        body: JSON.stringify({
          patientId: item.patientId, appointmentId: item.id, kind: 'DELIVERY', amountUGX: value,
          deliveredAt: new Date(deliveredAt + ':00+03:00').toISOString(),
          // One delivery per visit: a repeated submission cannot create a duplicate entry.
          sourceKey: `visit-delivery:${item.id}`, note: note.trim(),
        }),
      })
      onSaved()
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to record production')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Drawer open={Boolean(item)} title="Record treatment delivered" subtitle={item?.label} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3 text-sm">
        <p className="rounded-xl bg-cyan-50 p-3 text-xs text-cyan-900 dark:bg-cyan-500/10 dark:text-cyan-200">Record only treatment that was actually delivered at this visit. The entry stays pending until a different administrator approves it. Invoices and payments are not used.</p>
        <label className="block">Delivered at (Kampala time)
          <input type="datetime-local" required value={deliveredAt} onChange={e => setDeliveredAt(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-200 p-2 dark:border-white/10 dark:bg-slate-800" />
        </label>
        <label className="block">Delivered value (UGX)
          <input type="number" min={1} step={1} required inputMode="numeric" value={amount} onChange={e => setAmount(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-200 p-2 dark:border-white/10 dark:bg-slate-800" />
        </label>
        <label className="block">Treatment delivered
          <textarea required minLength={3} maxLength={2000} rows={3} value={note} onChange={e => setNote(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-200 p-2 dark:border-white/10 dark:bg-slate-800" />
        </label>
        {error && <p className="text-xs text-rose-600" role="alert">{error}</p>}
        <div className="flex gap-2">
          <button type="submit" disabled={busy} className="rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>{busy ? 'Submitting…' : 'Submit for approval'}</button>
          <Link href={item ? item.href : '#'} className="rounded-lg border border-gray-200 px-4 py-2 text-xs font-semibold dark:border-white/10">Open visit</Link>
        </div>
      </form>
    </Drawer>
  )
}

export function ProductionQueue({ items, onRecorded }: { items: QueueItem[]; onRecorded: () => void }) {
  const [active, setActive] = useState<QueueItem | null>(null)
  const [done, setDone] = useState<Set<string>>(new Set())
  const remaining = items.filter(i => !done.has(i.id))
  return (
    <>
      {remaining.length === 0 ? <p className="text-xs text-gray-500">Every completed visit in this period has a production entry.</p> : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100 dark:divide-white/10 dark:border-white/10">
          {remaining.slice(0, 50).map(item => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <Link href={item.href} className="min-w-0 flex-1 truncate text-gray-700 hover:text-cyan-700 dark:text-white/80">{item.label}</Link>
              <button type="button" onClick={() => setActive(item)} className="rounded-lg bg-cyan-600 px-2.5 py-1 font-semibold text-white hover:bg-cyan-700">Record delivery</button>
            </li>
          ))}
        </ul>
      )}
      {remaining.length > 50 && <p className="mt-2 text-[11px] text-gray-500">Showing 50 of {remaining.length}.</p>}
      <RecordProductionDrawer item={active} onClose={() => setActive(null)} onSaved={() => { if (active) setDone(prev => new Set(prev).add(active.id)); onRecorded() }} />
    </>
  )
}

function GoalsEditor({ onSaved }: { onSaved: () => void }) {
  const [weekday, setWeekday] = useState('')
  const [saturday, setSaturday] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    piFetch<{ weekdayProductionGoalUGX: number | null; saturdayProductionGoalUGX: number | null }>('/scheduling/practice-production-goals')
      .then(g => { setWeekday(g.weekdayProductionGoalUGX?.toString() ?? ''); setSaturday(g.saturdayProductionGoalUGX?.toString() ?? '') })
      .catch(() => setStatus('Goals could not be loaded.'))
  }, [])
  async function save(e: React.FormEvent) {
    e.preventDefault()
    const w = Number(weekday), s = Number(saturday)
    if (!Number.isInteger(w) || !Number.isInteger(s) || w < 0 || s < 0) { setStatus('Enter whole UGX amounts.'); return }
    setBusy(true)
    try {
      await piFetch('/scheduling/practice-production-goals', { method: 'PUT', body: JSON.stringify({ weekdayProductionGoalUGX: w, saturdayProductionGoalUGX: s }) })
      setStatus('Goals saved.')
      onSaved()
    } catch (err) {
      setStatus(err instanceof Error ? err.message : 'Unable to save goals')
    } finally { setBusy(false) }
  }
  return (
    <form onSubmit={save} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <label className="text-xs">Weekday goal (UGX)<input type="number" min={0} step={1000} value={weekday} onChange={e => setWeekday(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-200 p-2 text-sm dark:border-white/10 dark:bg-slate-800" /></label>
      <label className="text-xs">Saturday goal (UGX)<input type="number" min={0} step={1000} value={saturday} onChange={e => setSaturday(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-200 p-2 text-sm dark:border-white/10 dark:bg-slate-800" /></label>
      <button type="submit" disabled={busy} className="rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>{busy ? 'Saving…' : 'Save goals'}</button>
      {status && <p className="text-xs text-gray-600 sm:col-span-3" role="status">{status}</p>}
    </form>
  )
}

export default function ProductionTab({ data, reload }: { data: Overview; reload: () => void }) {
  const p = data.production
  const t = data.treatment
  const [error] = useState('')
  const rows = p.byDay.map(d => ({ day: d.day.slice(5), Approved: d.actual, Goal: d.goal ?? 0 }))
  return (
    <div className="space-y-4">
      {error && <ErrorNote message={error} />}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Approved production" value={compactUgx(p.netApprovedUGX)} sub="Approved clinical ledger only" icon={Wallet} tone={p.netApprovedUGX > 0 ? 'good' : 'bad'} />
        <Kpi label="Period goal" value={p.periodGoalUGX === null ? 'Not set' : compactUgx(p.periodGoalUGX)} sub={p.goalsConfigured ? 'Weekday and Saturday goals' : 'Set goals below'} icon={Target} />
        <Kpi label="Goal achieved" value={percent(p.goalAchievedPercent)} icon={Goal} progress={p.goalAchievedPercent}
          tone={p.goalAchievedPercent === null ? 'default' : p.goalAchievedPercent >= 90 ? 'good' : p.goalAchievedPercent >= 60 ? 'warn' : 'bad'} />
        <Kpi label="Awaiting approval" value={`${p.pendingApprovalCount}`} sub="Entries pending a second admin" icon={BadgeCheck} tone={p.pendingApprovalCount ? 'warn' : 'default'} />
        <Kpi label="Visits not recorded" value={`${p.completedVisitsWithoutProduction}`} sub={`of ${p.completedVisits} completed visits`} icon={ClipboardList} tone={p.completedVisitsWithoutProduction ? 'warn' : 'good'} />
        <Kpi label="Treatment acceptance" value={percent(t.acceptanceRatePercent)} sub={`${t.accepted} of ${t.presented} plans · ${compactUgx(t.acceptedValueUGX)}`} icon={Stethoscope} progress={t.acceptanceRatePercent} />
      </div>

      <Panel title="Approved production against goal" icon={Target}
        actions={<Link href="/clinical-production" className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Review approvals →</Link>}>
        <div className="h-64 w-full">
          <ResponsiveContainer>
            <ComposedChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
              <XAxis dataKey="day" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
              <YAxis tick={{ fontSize: 11 }} tickFormatter={v => compactUgx(Number(v))} />
              <Tooltip formatter={(v: number) => ugx(v)} contentStyle={{ fontSize: 12, borderRadius: 12 }} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="Approved" fill="#29ABE2" radius={[4, 4, 0, 0]}  isAnimationActive={false}/>
              {p.goalsConfigured && <Line type="stepAfter" dataKey="Goal" stroke="#818cf8" strokeDasharray="4 3" dot={false}  isAnimationActive={false}/>}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <p className="mt-2 text-[11px] text-gray-500">Production counts approved treatment deliveries on their delivery date. Invoices and cash collections are not production.</p>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Completed visits awaiting production" icon={ClipboardCheck}>
          <ProductionQueue items={data.completedWithoutProduction} onRecorded={reload} />
        </Panel>
        <div className="space-y-4">
          <Panel title="Daily production goals" icon={Goal}><GoalsEditor onSaved={reload} /></Panel>
          <Panel title="Treatment acceptance" icon={Stethoscope} actions={<Link href="/treatment-pipeline" className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Pipeline →</Link>}>
            <div className="space-y-2 text-xs">
              <div className="flex justify-between"><span>Plans presented</span><span className="font-semibold">{t.presented}</span></div>
              <div className="flex justify-between"><span>In progress or completed</span><span className="font-semibold">{t.accepted}</span></div>
              <div className="flex justify-between"><span>Declined</span><span className="font-semibold">{t.declined}</span></div>
              <Progress value={t.acceptanceRatePercent ?? 0} label="Treatment acceptance" />
              <p className="text-[11px] text-gray-500">Same definition as the Case Acceptance report: plans presented in this period that are now in progress or completed. <Pill tone="muted">{percent(t.acceptedValuePercent)} of value</Pill></p>
            </div>
          </Panel>
        </div>
      </div>
    </div>
  )
}
