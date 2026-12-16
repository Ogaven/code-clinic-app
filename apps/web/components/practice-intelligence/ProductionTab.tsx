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

/** Prefilled from a completed visit; authorized staff confirm the delivered value. */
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
      setError(err instanceof Error ? err.message : 'Unable to record treatment')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Drawer open={Boolean(item)} title="Record treatment delivered" subtitle={item?.label} onClose={onClose}>
      <form onSubmit={submit} className="space-y-3 text-sm">
        <p className="rounded-xl bg-cyan-50 p-3 text-xs text-cyan-900 dark:bg-cyan-500/10 dark:text-cyan-200">Record only treatment that was actually delivered at this visit. The completed treatment value is recorded immediately. Invoices and payments are not used.</p>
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
          <button type="submit" disabled={busy} className="rounded-lg px-4 py-2 text-xs font-semibold text-white disabled:opacity-60" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>{busy ? 'Saving…' : 'Save completed treatment'}</button>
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
      {remaining.length === 0 ? <p className="text-xs text-gray-500">Every completed visit in this period has a treatment record.</p> : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100 dark:divide-white/10 dark:border-white/10">
          {remaining.slice(0, 50).map(item => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
              <Link href={item.href} className="min-w-0 flex-1 truncate text-gray-700 hover:text-cyan-700 dark:text-white/80">{item.label}</Link>
              <Link href={item.href} className="rounded-lg bg-cyan-600 px-2.5 py-1 font-semibold text-white hover:bg-cyan-700">Open visit</Link>
            </li>
          ))}
        </ul>
      )}
      {remaining.length > 50 && <p className="mt-2 text-[11px] text-gray-500">Showing 50 of {remaining.length}.</p>}
      <RecordProductionDrawer item={active} onClose={() => setActive(null)} onSaved={() => { if (active) setDone(prev => new Set(prev).add(active.id)); onRecorded() }} />
    </>
  )
}


export default function ProductionTab({ data, reload }: { data: Overview; reload: () => void }) {
  const p = data.production
  const t = data.treatment
  const productionIncomplete = p.completedVisitsWithoutProduction > 0 || p.pendingApprovalCount > 0
  const [error] = useState('')
  const rows = p.byDay.map(d => ({ day: d.day.slice(5), Completed: d.actual, Goal: d.goal ?? 0 }))
  return (
    <div className="space-y-4">
      {error && <ErrorNote message={error} />}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Completed Treatment Value" value={compactUgx(p.netApprovedUGX)} sub="Recorded completed treatments" icon={Wallet} tone={p.netApprovedUGX > 0 ? 'good' : 'bad'} />
        <Kpi label="Period goal" value={p.periodGoalUGX === null ? 'Not set' : compactUgx(p.periodGoalUGX)} sub={p.goalsConfigured ? 'From Business Goals' : 'Set in Business Goals'} icon={Target} />
        <Kpi label="Goal progress" value={productionIncomplete ? 'Waiting for details' : percent(p.goalAchievedPercent)}
          sub={productionIncomplete ? 'Complete the listed treatment records before comparing with the goal' : undefined}
          icon={Goal} progress={productionIncomplete ? null : p.goalAchievedPercent}
          tone={productionIncomplete || p.goalAchievedPercent === null ? 'default' : p.goalAchievedPercent >= 90 ? 'good' : p.goalAchievedPercent >= 60 ? 'warn' : 'bad'} />
        <Kpi label="Older records to review" value={`${p.pendingApprovalCount}`} sub="Created before direct recording" icon={BadgeCheck} tone={p.pendingApprovalCount ? 'warn' : 'default'} />
        <Kpi label="Visits not recorded" value={`${p.completedVisitsWithoutProduction}`} sub={`of ${p.completedVisits} completed visits`} icon={ClipboardList} tone={p.completedVisitsWithoutProduction ? 'warn' : 'good'} />
        <Kpi label="Treatment acceptance" value={percent(t.acceptanceRatePercent)} sub={`${t.accepted} of ${t.presented} plans · ${compactUgx(t.acceptedValueUGX)}`} icon={Stethoscope} progress={t.acceptanceRatePercent} />
      </div>

      <Panel title="Value of completed treatments against goal" icon={Target}
        actions={<Link href="/clinical-production" className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Review older records →</Link>}>
        <div className="h-64 w-full">
          <ResponsiveContainer>
            <ComposedChart data={rows} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
              <XAxis dataKey="day" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
              <YAxis tick={{ fontSize: 11 }} tickFormatter={v => compactUgx(Number(v))} />
              <Tooltip formatter={(v: number) => ugx(v)} contentStyle={{ fontSize: 12, borderRadius: 12 }} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="Completed" fill="#29ABE2" radius={[4, 4, 0, 0]}  isAnimationActive={false}/>
              {p.goalsConfigured && <Line type="stepAfter" dataKey="Goal" stroke="#818cf8" strokeDasharray="4 3" dot={false}  isAnimationActive={false}/>}
            </ComposedChart>
          </ResponsiveContainer>
        </div>
        <p className="mt-2 text-[11px] text-gray-500">{productionIncomplete ? `The chart shows UGX ${Math.round(p.netApprovedUGX).toLocaleString('en-US')} recorded so far. Goal progress remains provisional until ${p.completedVisitsWithoutProduction + p.pendingApprovalCount} treatment ${p.completedVisitsWithoutProduction + p.pendingApprovalCount === 1 ? 'record is' : 'records are'} complete.` : 'Completed treatment values are recorded on the day treatment is completed.'} Payments received are reported separately.</p>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Visits needing treatment-plan review" icon={ClipboardCheck}>
          <p className="mb-3 text-xs text-gray-600 dark:text-white/70">Complete the actual procedure in the patient’s treatment plan. Its agreed value is recorded automatically; do not enter it again. Only visits without a reliable treatment record need review.</p>
          <ProductionQueue items={data.completedWithoutProduction} onRecorded={reload} />
        </Panel>
        <div className="space-y-4">
          <Panel title="Treatment value goals" icon={Goal}>
            <p className="text-xs text-gray-600 dark:text-white/70">Goals are set per working day in Business Goals, with an effective date and management approval. Past periods keep the goal that applied at the time.</p>
            <a href="#goals" className="mt-2 inline-block text-xs font-semibold text-cyan-700 dark:text-cyan-300">Open Business Goals →</a>
          </Panel>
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

