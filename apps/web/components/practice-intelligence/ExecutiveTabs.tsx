'use client'

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react'
import Link from 'next/link'
import { Bar, BarChart, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import {
  Award, BadgeCheck, Bot, CalendarCheck, CalendarDays, CheckCircle2, Clock, FileText, Gauge, Goal, HandCoins,
  HeartHandshake, History, Info, Landmark, LineChart, MessageSquareQuote, Send, ShieldCheck, Sparkles, Star, Target, TrendingUp,
  UserCheck, UserPlus, Users, Wallet, XCircle,
} from 'lucide-react'
import { CompactBriefingCard, ExecutiveAnalytics } from './ExecutiveDashboard'
import type {
  AdvisorAnswer, Briefing, BriefingPeriod, DentistsPayload, ExperiencePayload, FinancialPayload, GoalTargets, GoalsPayload, GrowthPayload,
  ImpactPayload,
} from './types'
import { ErrorNote, Kpi, Panel, Pill, Progress, Skeleton, compactUgx, hours, percent, piFetch, ugx } from './ui'

type Range = { startDate: string; endDate: string }
type OpenSection = (section: string, period?: BriefingPeriod) => void

function useLoad<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const load = useCallback(async () => {
    if (!path) return
    setLoading(true); setError('')
    try { setData(await piFetch<T>(path)) } catch (e) { setError(e instanceof Error ? e.message : 'Unable to load') } finally { setLoading(false) }
  }, [path])
  useEffect(() => { void load() }, [load])
  return { data, error, loading, reload: load }
}

function Loading() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>
      <Skeleton className="h-64" />
    </div>
  )
}

function Explainer({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-xl border border-cyan-100 bg-cyan-50/60 p-3 text-xs text-cyan-900 dark:border-cyan-500/20 dark:bg-cyan-500/5 dark:text-cyan-100">
      <Info size={15} className="mt-0.5 shrink-0" aria-hidden />
      <div className="space-y-1">{children}</div>
    </div>
  )
}

const rq = (r: Range) => `startDate=${r.startDate}&endDate=${r.endDate}`

// ── Daily Briefing ───────────────────────────────────────────────────────────

export function BriefingTab({ period, onPeriodChange, onOpen }: { period: BriefingPeriod; onPeriodChange: (p: BriefingPeriod) => void; onOpen: OpenSection }) {
  const { data, error, loading, reload } = useLoad<Briefing>(`/practice-intelligence/briefing?period=${period}`)
  const current = data && data.period === period ? data : null
  return (
    <div className="space-y-4">
      <CompactBriefingCard data={current} period={period} loading={loading} onPeriodChange={onPeriodChange} onRefresh={() => void reload()} />
      {error && !current && <ErrorNote message={error} onRetry={() => void reload()} />}
      {current ? <ExecutiveAnalytics data={current} onOpen={onOpen} /> : !error && <Loading />}
      {data && data.topFindings.length > 0 && (
        <Panel title="What the records show" icon={LineChart} actions={<button type="button" onClick={() => onOpen('performance')} className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Performance board →</button>}>
          <ul className="grid gap-2 md:grid-cols-3">
            {data.topFindings.map(f => (
              <li key={f.key} className="rounded-xl border border-gray-100 p-3 text-xs dark:border-white/10">
                <Pill tone={f.severity === 'critical' ? 'bad' : f.severity === 'warning' ? 'warn' : 'default'}>{{ capacity: 'Dentist time', attendance: 'Attendance', production: 'Completed treatments', treatment: 'Treatment plans', scheduling: 'Appointments', data: 'Record quality' }[f.category]}</Pill>
                <p className="mt-1.5 font-semibold text-gray-900 dark:text-white">{f.title}</p>
                <p className="text-gray-500 dark:text-white/60">{f.metric} · {f.records} records</p>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  )
}

function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl bg-gray-50 p-2.5 dark:bg-white/5" title={hint}>
      <p className="text-[10.5px] font-semibold uppercase tracking-wide text-gray-500 dark:text-white/50">{label}</p>
      <p className="mt-0.5 text-sm font-bold tabular-nums text-gray-900 dark:text-white">{value}</p>
    </div>
  )
}

// ── Dentist Performance ──────────────────────────────────────────────────────

export function DentistsTab({ range }: { range: Range }) {
  const { data, error, reload } = useLoad<DentistsPayload>(`/practice-intelligence/dentists?${rq(range)}`)
  if (error) return <ErrorNote message={error} onRetry={reload} />
  if (!data) return <Loading />
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Available dentist time" value={hours(data.clinic.availableMinutes)} icon={Clock} />
        <Kpi label="Booked within hours" value={hours(data.clinic.occupiedMinutes)} sub={`${percent(data.clinic.utilizationPercent)} of available`} icon={CalendarCheck} progress={data.clinic.utilizationPercent} />
        <Kpi label="Value of completed treatments" value={compactUgx(data.clinic.productionUGX)} icon={HandCoins} />
        <Kpi label="Dentists" value={String(data.dentists.length)} icon={Users} />
      </div>
      <Panel title="Capacity-adjusted dentist performance" icon={Award}>
        <div className="-mx-4 overflow-x-auto px-4">
          <table className="w-full min-w-[900px] text-xs">
            <thead className="text-left text-[10.5px] uppercase tracking-wide text-gray-500 dark:text-white/50">
              <tr>
                {['Dentist', 'Available', 'Booked', 'Time used', 'Measured treatment', 'Median visit (booked)', 'Attendance', 'Acceptance', 'Value of completed treatments', 'Per available hour', 'Absent days', 'Actions open / done'].map(h => <th key={h} className="whitespace-nowrap px-2 py-2 font-semibold">{h}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-white/10">
              {data.dentists.map(d => (
                <tr key={d.doctorId} className="text-gray-800 dark:text-white/85">
                  <td className="whitespace-nowrap px-2 py-2 font-semibold">{d.name}</td>
                  <td className="px-2 py-2 tabular-nums">{hours(d.availableMinutes)}</td>
                  <td className="px-2 py-2 tabular-nums">{hours(d.bookedMinutes ?? d.occupiedMinutes)}</td>
                  <td className="px-2 py-2"><div className="flex items-center gap-2"><span className="w-10 tabular-nums">{percent(d.utilizationPercent)}</span><Progress value={d.utilizationPercent ?? 0} className="w-16" /></div></td>
                  <td className="px-2 py-2 tabular-nums">{d.timedVisits ? `${hours(d.measuredTreatmentMinutes ?? 0)} · ${d.timedVisits} visits` : '—'}</td>
                  <td className="px-2 py-2 tabular-nums">{d.medianProcedureMinutes != null ? `${Math.round(d.medianProcedureMinutes)} min (${Math.round(d.medianBookedMinutes ?? 0)})` : '—'}{(d.overruns ?? 0) > 0 && <span className="ml-1 text-amber-600">· {d.overruns} over</span>}</td>
                  <td className="px-2 py-2 tabular-nums">{percent(d.attendanceRatePercent)}</td>
                  <td className="px-2 py-2 tabular-nums">{d.plansPresented ? `${percent(d.acceptanceRatePercent)} (${d.plansAccepted}/${d.plansPresented})` : '—'}</td>
                  <td className="px-2 py-2 tabular-nums">{ugx(d.productionUGX)}</td>
                  <td className="px-2 py-2 tabular-nums">{d.productionPerAvailableHourUGX != null ? ugx(d.productionPerAvailableHourUGX) : '—'}</td>
                  <td className="px-2 py-2 tabular-nums">{d.absentDays}</td>
                  <td className="px-2 py-2 tabular-nums">{d.openActions ?? 0} / {d.completedActions ?? 0}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <Explainer>{data.fairness.map(f => <p key={f}>{f}</p>)}</Explainer>
    </div>
  )
}

// ── Patient Growth and Retention ─────────────────────────────────────────────

const SOURCE_LABEL = (s: string) => (s === 'NOT_RECORDED' ? 'Not recorded' : s.replace(/_/g, ' ').toLowerCase().replace(/^./, c => c.toUpperCase()))

export function GrowthTab({ range, onOpen }: { range: Range; onOpen: OpenSection }) {
  const { data, error, reload } = useLoad<GrowthPayload>(`/practice-intelligence/growth?${rq(range)}`)
  if (error) return <ErrorNote message={error} onRetry={reload} />
  if (!data) return <Loading />
  const recallOrder = ['CHECKUP_INFORMATION_MISSING', 'NOT_DUE', 'DUE', 'OVERDUE_30', 'OVERDUE_90', 'OVERDUE_180_PLUS']
  const recallLabel: Record<string, string> = { CHECKUP_INFORMATION_MISSING: 'Check-up information not recorded', NOT_DUE: 'Check-up not due', DUE: 'Check-up due', OVERDUE_30: 'Check-up overdue 30+ days', OVERDUE_90: 'Check-up overdue 90+ days', OVERDUE_180_PLUS: 'Check-up overdue 180+ days' }
  const recallTotal = recallOrder.reduce((s, k) => s + (data.recall[k] ?? 0), 0)
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Kpi label="New patients" value={String(data.newPatients)} icon={UserPlus} />
        <Kpi label="Patients seen" value={String(data.patientsSeen)} icon={UserCheck} />
        <Kpi label="First visits" value={String(data.firstVisits)} sub="First attended visit in period" icon={Sparkles} />
        <Kpi label="Returning patients" value={String(data.returningPatientsSeen)} icon={History} />
        <Kpi label="Check-ups due, not booked" value={String(data.recallDueWithoutBooking)} icon={CalendarDays} tone={data.recallDueWithoutBooking ? 'warn' : 'default'} onClick={() => onOpen('actions')} />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Where new patients came from" icon={TrendingUp}>
          {data.newBySource.length === 0 ? <p className="text-xs text-gray-500">No new patients in this period.</p> : (
            <ul className="space-y-2 text-xs">{data.newBySource.map(s => (
              <li key={s.source}>
                <div className="flex justify-between"><span>{SOURCE_LABEL(s.source)}</span><span className="font-semibold">{s.count}</span></div>
                <Progress value={(s.count / Math.max(1, data.newPatients)) * 100} className="mt-1" />
              </li>
            ))}</ul>
          )}
        </Panel>
        <Panel title="Routine check-up information (active patients)" icon={CalendarDays}>
          <ul className="space-y-2 text-xs">{recallOrder.map(k => (
            <li key={k}>
              <div className="flex justify-between"><span>{recallLabel[k]}</span><span className="font-semibold">{(data.recall[k] ?? 0).toLocaleString()}</span></div>
              <Progress value={((data.recall[k] ?? 0) / Math.max(1, recallTotal)) * 100} className="mt-1" tone={k.startsWith('OVERDUE') || k === 'CHECKUP_INFORMATION_MISSING' ? 'warn' : 'default'} />
            </li>
          ))}</ul>
        </Panel>
        <Panel title="Enquiries (leads)" icon={MessageSquareQuote} actions={<Link href="/crm" className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">CRM →</Link>}>
          <p className="text-2xl font-bold tabular-nums text-gray-900 dark:text-white">{data.leads.total}</p>
          <ul className="mt-2 space-y-1 text-xs">{Object.entries(data.leads.byStatus).map(([k, v]) => <li key={k} className="flex justify-between"><span>{SOURCE_LABEL(k)}</span><span className="font-semibold">{v}</span></li>)}</ul>
        </Panel>
      </div>
      <Explainer><p>New patient registrations count profiles created in this period. First visits count patients whose first recorded attended appointment occurred in this period; the two figures need not match. Patients without a recorded check-up interval are shown separately. Suggested check-ups and rebookings appear in Smart Scheduling and Action Centre, and authorized staff decide whether to contact each patient.</p></Explainer>
    </div>
  )
}

// ── Financial Intelligence ───────────────────────────────────────────────────

export function FinancialTab({ range }: { range: Range }) {
  const { data, error, reload } = useLoad<FinancialPayload>(`/practice-intelligence/financial?${rq(range)}`)
  if (error) return <ErrorNote message={error} onRetry={reload} />
  if (!data) return <Loading />
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <Kpi label="Completed Treatment Value" value={compactUgx(data.approvedProductionUGX)} sub={`${data.approvedEntries} completed treatment records`} icon={BadgeCheck} tone="good" />
        <Kpi label="Older records to review" value={compactUgx(data.pendingProductionUGX)} sub={`${data.pendingEntries} created before direct recording`} icon={Clock} tone={data.pendingEntries ? 'warn' : 'default'} />
        <Kpi label="Invoiced" value={compactUgx(data.invoicedUGX)} sub={`${data.invoices} invoices`} icon={FileText} />
        <Kpi label="Payments received" value={data.collectedUGX === null ? 'Not recorded' : compactUgx(data.collectedUGX)} sub={data.collectionsRecorded ? `${data.payments} payments` : 'No payment records in app'} icon={Wallet} tone={data.collectionsRecorded ? 'default' : 'warn'} />
        <Kpi label="Outstanding balances" value={compactUgx(data.outstandingUGX)} sub={`${data.outstandingInvoices} open invoices`} icon={Landmark} />
      </div>
      {data.collectionsExplanation && (
        <div className="rounded-xl border border-dashed border-amber-300 bg-amber-50/60 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/5 dark:text-amber-100" role="note">
          <p className="font-semibold">Why Payments Received is not shown</p>
          <p className="mt-1">{data.collectionsExplanation}</p>
        </div>
      )}
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Six-month trend" icon={LineChart} className="xl:col-span-2">
          <div className="h-64">
            <ResponsiveContainer>
              <ComposedChart data={data.trend} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} tickFormatter={v => compactUgx(Number(v))} width={48} />
                <Tooltip formatter={(v: number) => ugx(v)} contentStyle={{ fontSize: 12, borderRadius: 12 }} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="approvedUGX" name="Value of completed treatments" fill="#1A237E" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                <Bar dataKey="invoicedUGX" name="Invoiced" fill="#29ABE2" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                {data.collectionsRecorded && <Line dataKey="collectedUGX" name="Payments received" stroke="#10b981" strokeWidth={2} dot={false} isAnimationActive={false} />}
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </Panel>
        <Panel title="What each figure means" icon={Info}>
          <dl className="space-y-2 text-xs">{data.definitions.map(d => (
            <div key={d.term}><dt className="font-semibold text-gray-900 dark:text-white">{d.term}</dt><dd className="text-gray-600 dark:text-white/70">{d.meaning}</dd></div>
          ))}</dl>
        </Panel>
      </div>
      {data.invoiceStatus.length > 0 && (
        <Panel title="Invoices raised in this period by status" icon={FileText}>
          <div className="flex flex-wrap gap-2">{data.invoiceStatus.map(s => <Pill key={s.status} tone={s.status === 'PAID' ? 'good' : s.status === 'OVERDUE' ? 'bad' : 'muted'}>{s.status.toLowerCase()}: {s.count} · {compactUgx(s.totalUGX)}</Pill>)}</div>
          <p className="mt-2 text-[11px] text-gray-500">Billing workflows are unchanged. These figures are read-only.</p>
        </Panel>
      )}
    </div>
  )
}

// ── Patient Experience ───────────────────────────────────────────────────────

function useGoogleRating() {
  const [rating, setRating] = useState<{ averageRating: number; totalReviewCount: number } | null | 'unavailable'>(null)
  useEffect(() => {
    void (async () => {
      try {
        const locations = await piFetch<{ results?: Array<{ account: string; locations?: Array<{ name: string; title?: string }> }> }>('/business-profile/locations')
        const all = (locations.results ?? []).flatMap(e => (e.locations ?? []).map(l => ({ account: e.account, location: l })))
        const clinic = all.find(e => /code clinic/i.test(e.location.title ?? '')) ?? (all.length === 1 ? all[0] : null)
        if (!clinic) { setRating('unavailable'); return }
        const q = new URLSearchParams({ accountId: clinic.account, locationId: clinic.location.name })
        const s = await piFetch<{ connected?: boolean; averageRating: number | null; totalReviewCount: number }>(`/business-profile/reviews/summary?${q}`)
        setRating(s.connected !== false && typeof s.averageRating === 'number' ? { averageRating: s.averageRating, totalReviewCount: s.totalReviewCount } : 'unavailable')
      } catch { setRating('unavailable') }
    })()
  }, [])
  return rating
}

export function ExperienceTab({ range }: { range: Range }) {
  const { data, error, reload } = useLoad<ExperiencePayload>(`/practice-intelligence/experience?${rq(range)}`)
  const google = useGoogleRating()
  if (error) return <ErrorNote message={error} onRetry={reload} />
  if (!data) return <Loading />
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Internal rating" value={data.averageRating === null ? '—' : `${data.averageRating.toFixed(1)} / 5`} sub={`${data.responses} ratings in period`} icon={Star} />
        <Kpi label="Google rating" value={google === null ? '…' : google === 'unavailable' ? 'Unavailable' : `${google.averageRating.toFixed(1)} / 5`} sub={google && google !== 'unavailable' ? `${google.totalReviewCount} public reviews` : 'Business Profile not connected'} icon={Award} />
        <Kpi label="Low ratings (3 or below)" value={String(data.lowRatingCount)} icon={XCircle} tone={data.lowRatingCount ? 'warn' : 'good'} />
        <Kpi label="Ratings with comments" value={String(data.withComments)} icon={MessageSquareQuote} />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Rating trend, last 12 weeks" icon={LineChart} className="xl:col-span-2">
          {data.trend.every(w => w.responses === 0) ? <p className="text-xs text-gray-500">No patient feedback has been recorded in the last 12 weeks.</p> : (
            <div className="h-56">
              <ResponsiveContainer>
                <ComposedChart data={data.trend} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
                  <XAxis dataKey="weekStart" tick={{ fontSize: 10 }} tickFormatter={v => String(v).slice(5)} />
                  <YAxis yAxisId="r" domain={[1, 5]} tick={{ fontSize: 10 }} width={28} />
                  <YAxis yAxisId="n" orientation="right" tick={{ fontSize: 10 }} width={28} />
                  <Tooltip contentStyle={{ fontSize: 12, borderRadius: 12 }} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar yAxisId="n" dataKey="responses" name="Ratings" fill="#29ABE244" radius={[3, 3, 0, 0]} isAnimationActive={false} />
                  <Line yAxisId="r" dataKey="averageRating" name="Average rating" stroke="#1A237E" strokeWidth={2} connectNulls isAnimationActive={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </Panel>
        <Panel title="Rating distribution" icon={Star}>
          <ul className="space-y-1.5 text-xs">{[...data.distribution].reverse().map(d => (
            <li key={d.rating} className="flex items-center gap-2"><span className="w-8">{d.rating} ★</span><Progress value={(d.count / Math.max(1, data.responses)) * 100} className="flex-1" tone={d.rating <= 3 ? 'warn' : 'good'} /><span className="w-6 text-right font-semibold">{d.count}</span></li>
          ))}</ul>
          <p className="mt-3 text-[11px] text-gray-500">Review requests are {data.reviewRequests.active ? 'switched on' : 'switched off'}. {Object.entries(data.reviewRequests.byStatus).map(([k, v]) => `${k.toLowerCase().replace(/_/g, ' ')}: ${v}`).join(' · ')}</p>
        </Panel>
      </div>
      <Panel title="Concerns to follow up" icon={HeartHandshake} actions={<Link href="/crm/reviews" className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Google reviews →</Link>}>
        {data.lowRatings.length === 0 ? <p className="text-xs text-gray-500">No low ratings in this period.</p> : (
          <ul className="divide-y divide-gray-100 text-xs dark:divide-white/10">{data.lowRatings.map(r => (
            <li key={r.id} className="py-2">
              <Link href={r.href} className="flex flex-wrap items-baseline justify-between gap-2 hover:text-cyan-700">
                <span className="font-semibold text-gray-900 dark:text-white">{r.patientName} <span className="font-normal text-amber-600">{'★'.repeat(r.rating)}</span></span>
                <span className="text-gray-500">{r.submittedAt.slice(0, 10)}{r.dentist ? ` · ${r.dentist}` : ''}</span>
              </Link>
              {r.comment && <p className="mt-0.5 text-gray-600 dark:text-white/70">“{r.comment}”</p>}
            </li>
          ))}</ul>
        )}
      </Panel>
      <Explainer><p>{data.guardrail}</p></Explainer>
    </div>
  )
}

// ── Intelligence Impact ──────────────────────────────────────────────────────

const OUTCOME_LABEL: Record<string, string> = {
  TREATMENT_BOOKED: 'Patients waiting to schedule treatment booked', SLOT_FILLED: 'Open slot filled', PATIENT_REACTIVATED: 'Patient reactivated',
  APPOINTMENT_RECOVERED: 'Appointment recovered', REMINDED_ATTENDED: 'Reminded patient attended', TREATMENT_DELIVERED: 'Approved treatment delivered', COLLECTED: 'Payment collected',
}

export function ImpactTab({ month, onMonthChange }: { month: string; onMonthChange: (m: string) => void }) {
  const { data, error, reload } = useLoad<ImpactPayload>(`/practice-intelligence/impact?month=${month}`)
  if (error) return <ErrorNote message={error} onRetry={reload} />
  if (!data) return <Loading />
  const a = data.attribution
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-xs font-semibold text-gray-600 dark:text-white/70">Report month
          <input type="month" value={month} onChange={e => e.target.value && onMonthChange(e.target.value)} className="ml-2 rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs dark:border-white/10 dark:bg-slate-800" />
        </label>
        <button type="button" onClick={() => window.print()} className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 dark:border-white/10 dark:text-white/80 dark:hover:bg-white/10">Print monthly report</button>
      </div>
      <div className="relative overflow-hidden rounded-2xl p-5 text-white shadow-sm pi-hero">
        <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-cyan-200">Verified value · {data.month}</p>
        <p className="mt-1 text-3xl font-black tabular-nums sm:text-4xl">{ugx(a.deliveredValueUGX)}</p>
        <p className="mt-1 max-w-2xl text-sm text-white/85">Completed Treatment Value linked to Practice Intelligence recommendations, from {a.deliveredEntries} completed treatment {a.deliveredEntries === 1 ? 'record' : 'records'}. {a.collectedUGX === null ? 'Payments received cannot be linked until payment records are captured in Code Clinic.' : `Payments received for those visits: ${ugx(a.collectedUGX)}.`}</p>
      </div>
      <div className="rounded-xl border border-slate-200 bg-white p-3 text-xs text-slate-700 dark:border-white/10 dark:bg-white/5 dark:text-slate-200" role="status">
        {data.activity.recommendationsCreated === 0
          ? 'No recommendations were created in this month, so there is no activity to measure.'
          : data.activity.completed === 0
            ? `${data.activity.recommendationsCreated} recommendations were created, but no assigned task has been completed yet.`
            : data.outcomes.length === 0
              ? `${data.activity.completed} staff task${data.activity.completed === 1 ? ' was' : 's were'} completed, but no booking, attendance or completed treatment has yet been safely linked to those tasks.`
              : `${data.outcomes.length} measurable outcome${data.outcomes.length === 1 ? ' is' : 's are'} linked to completed staff work. Unrelated clinic activity is excluded.`}
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Treatments booked" value={String(a.treatmentsBooked)} sub={`Previously unscheduled · ${a.bookedTreatmentAttended} attended`} icon={CalendarCheck} />
        <Kpi label="Slots filled" value={String(a.slotsFilled)} sub={`${a.hoursFilled} clinical hours`} icon={Clock} />
        <Kpi label="Appointments recovered" value={String(a.appointmentsRecovered)} sub={`${a.recoveredAttended} attended`} icon={History} />
        <Kpi label="Patients reactivated" value={String(a.patientsReactivated)} sub={`${a.reactivatedAttended} attended`} icon={UserPlus} />
        <Kpi label="Reminded and attended" value={String(a.remindedAttended)} icon={CheckCircle2} />
        <Kpi label="Recommendations completed" value={`${data.activity.completed}`} sub={`${data.activity.approved} approved · ${data.activity.rejected} rejected`} icon={BadgeCheck} />
      </div>
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Six-month trend of linked outcomes" icon={TrendingUp} className="xl:col-span-2">
          <div className="h-56">
            <ResponsiveContainer>
              <ComposedChart data={data.trend} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
                <XAxis dataKey="month" tick={{ fontSize: 11 }} />
                <YAxis yAxisId="v" tick={{ fontSize: 10 }} tickFormatter={v => compactUgx(Number(v))} width={44} />
                <YAxis yAxisId="n" orientation="right" tick={{ fontSize: 10 }} width={28} allowDecimals={false} />
                <Tooltip contentStyle={{ fontSize: 12, borderRadius: 12 }} formatter={(v: number, n: string) => (n === 'Delivered value' ? ugx(v) : v)} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar yAxisId="v" dataKey="deliveredUGX" name="Delivered value" fill="#1A237E" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                <Line yAxisId="n" dataKey="outcomes" name="Linked outcomes" stroke="#29ABE2" strokeWidth={2} isAnimationActive={false} />
              </ComposedChart>
            </ResponsiveContainer>
          </div>
        </Panel>
        <Panel title="Team response" icon={Gauge}>
          <ul className="space-y-2 text-xs">
            <li className="flex justify-between"><span>Recommendations raised</span><span className="font-semibold">{data.activity.recommendationsCreated}</span></li>
            <li className="flex justify-between"><span>Median time to decision</span><span className="font-semibold">{data.activity.medianHoursToDecision === null ? '—' : `${data.activity.medianHoursToDecision} h`}</span></li>
            <li className="flex justify-between"><span>Median time to complete</span><span className="font-semibold">{data.activity.medianHoursToComplete === null ? '—' : `${data.activity.medianHoursToComplete} h`}</span></li>
            <li className="flex justify-between"><span>Approved, still open</span><span className="font-semibold">{data.activity.openApproved}</span></li>
            <li className="flex justify-between"><span>Awaiting approval</span><span className="font-semibold">{data.activity.awaitingApproval}</span></li>
          </ul>
          <div className="mt-3 rounded-xl bg-gray-50 p-3 text-xs dark:bg-white/5">
            <p className="font-semibold text-gray-900 dark:text-white">Potential value: {ugx(data.potential.openRecommendationValueUGX)}</p>
            <p className="mt-0.5 text-gray-500">{data.potential.note}</p>
          </div>
        </Panel>
      </div>
      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Linked outcomes this month" icon={ShieldCheck}>
          {data.outcomes.length === 0 ? <p className="text-xs text-gray-500">No outcomes are linked to approved recommendations this month yet. Outcomes appear when an approved recommendation leads to a booking, attendance or completed treatment value.</p> : (
            <ul className="max-h-80 divide-y divide-gray-100 overflow-y-auto text-xs dark:divide-white/10">{data.outcomes.map(o => (
              <li key={`${o.type}-${o.recordId}`} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
                <span><span className="font-semibold text-gray-900 dark:text-white">{OUTCOME_LABEL[o.type] ?? o.type}</span> <span className="text-gray-500">· {o.recommendation}</span></span>
                <span className="tabular-nums text-gray-500">{o.at.slice(0, 10)}{o.valueUGX ? ` · ${ugx(o.valueUGX)}` : ''}{o.minutes ? ` · ${o.minutes} min` : ''}</span>
              </li>
            ))}</ul>
          )}
        </Panel>
        <Panel title="How impact is measured" icon={Info}>
          <ul className="space-y-1.5 text-xs text-gray-700 dark:text-white/80">{data.rules.map(r => <li key={r}>• {r}</li>)}</ul>
          <div className="mt-3 rounded-xl border border-gray-100 p-3 text-xs dark:border-white/10">
            <p className="font-semibold text-gray-900 dark:text-white">General business context (not attributed)</p>
            <p className="mt-1 text-gray-600 dark:text-white/70">Clinic-wide Completed Treatment Value: {ugx(data.context.clinicProductionThisMonthUGX)} this month, against {ugx(data.context.clinicProductionLastMonthUGX)} last month.</p>
            <p className="mt-1 text-gray-500">{data.context.note}</p>
          </div>
        </Panel>
      </div>
    </div>
  )
}

// ── Ask Your Advisor ─────────────────────────────────────────────────────────

type Exchange = { question: string; answer: AdvisorAnswer | null; error?: string }

export function AdvisorTab({ onOpen }: { onOpen: OpenSection }) {
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [question, setQuestion] = useState('')
  const [history, setHistory] = useState<Exchange[]>([])
  const [busy, setBusy] = useState(false)
  useEffect(() => { piFetch<{ questions: string[] }>('/practice-intelligence/advisor/suggestions').then(r => setSuggestions(r.questions)).catch(() => {}) }, [])
  async function ask(q: string, e?: FormEvent) {
    e?.preventDefault()
    const text = q.trim()
    if (text.length < 3 || busy) return
    setBusy(true); setQuestion('')
    setHistory(h => [...h, { question: text, answer: null }])
    try {
      const answer = await piFetch<AdvisorAnswer>('/practice-intelligence/advisor', { method: 'POST', body: JSON.stringify({ question: text }) })
      setHistory(h => h.map((x, i) => (i === h.length - 1 ? { ...x, answer } : x)))
    } catch (err) {
      setHistory(h => h.map((x, i) => (i === h.length - 1 ? { ...x, error: err instanceof Error ? err.message : 'The advisor is unavailable' } : x)))
    } finally { setBusy(false) }
  }
  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_320px]">
      <Panel title="Ask your advisor" icon={Bot}>
        <div className="space-y-4" aria-live="polite">
          {history.length === 0 && (
            <div className="rounded-2xl p-4 text-white pi-hero">
              <div className="flex items-center gap-3"><span className="pi-orb h-9 w-9 shrink-0" aria-hidden /><p className="text-sm font-semibold">Ask about performance, goals, dentist time or today’s priorities. Answers are calculated from your clinic records.</p></div>
            </div>
          )}
          {history.map((x, i) => (
            <div key={i} className="space-y-2">
              <p className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-[#1A237E] px-3 py-2 text-sm text-white">{x.question}</p>
              {x.error ? <ErrorNote message={x.error} /> : !x.answer ? <Skeleton className="h-20 w-3/4" /> : (
                <div className="max-w-[92%] rounded-2xl rounded-bl-md border border-gray-100 bg-white p-3 text-sm text-gray-800 shadow-sm dark:border-white/10 dark:bg-white/5 dark:text-white/90">
                  <div className="space-y-1.5">{x.answer.answer.map((line, j) => <p key={j}>{line}</p>)}</div>
                  {x.answer.figures.length > 0 && (
                    <div className="mt-3 flex flex-wrap gap-2">{x.answer.figures.map(f => <span key={f.label} className="rounded-lg bg-gray-50 px-2 py-1 text-[11px] dark:bg-white/10"><span className="text-gray-500 dark:text-white/60">{f.label}:</span> <span className="font-semibold">{f.value}</span></span>)}</div>
                  )}
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    {x.answer.links.map(l => <button key={l.label} type="button" onClick={() => onOpen(l.section, l.period)} className="rounded-full bg-cyan-50 px-2.5 py-1 text-[11px] font-semibold text-cyan-800 hover:bg-cyan-100 dark:bg-cyan-500/10 dark:text-cyan-200">{l.label} →</button>)}
                    <Pill tone="muted">{x.answer.basis === 'CLINIC_RECORDS' ? 'Calculated from clinic records' : 'AI-worded from aggregate figures'}</Pill>
                  </div>
                </div>
              )}
            </div>
          ))}
          <form onSubmit={e => void ask(question, e)} className="flex gap-2">
            <label className="sr-only" htmlFor="advisor-question">Your question</label>
            <input id="advisor-question" value={question} onChange={e => setQuestion(e.target.value)} maxLength={500} placeholder="e.g. Are we on track to achieve this month's goal?"
              className="min-w-0 flex-1 rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm dark:border-white/10 dark:bg-slate-800 dark:text-white" />
            <button type="submit" disabled={busy || question.trim().length < 3} className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
              <Send size={14} aria-hidden />Ask
            </button>
          </form>
        </div>
      </Panel>
      <Panel title="Suggested questions" icon={Sparkles} className="h-fit">
        <ul className="space-y-1.5">{suggestions.map(s => (
          <li key={s}><button type="button" onClick={() => void ask(s)} disabled={busy} className="w-full rounded-xl border border-gray-100 px-3 py-2 text-left text-xs font-medium text-gray-700 transition hover:border-cyan-200 hover:bg-cyan-50/60 disabled:opacity-60 dark:border-white/10 dark:text-white/80 dark:hover:bg-white/5">{s}</button></li>
        ))}</ul>
        <p className="mt-3 text-[11px] text-gray-500">Figures come from deterministic calculations. The AI is used only to word answers to other questions, and receives totals only: never names, phone numbers or records.</p>
      </Panel>
    </div>
  )
}

// ── Business Goals ───────────────────────────────────────────────────────────

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const TARGET_FIELDS: Array<{ key: keyof GoalTargets; label: string; suffix: string; max: number; step: number; hint: string }> = [
  { key: 'treatmentAcceptancePercent', label: 'Treatment acceptance', suffix: '%', max: 100, step: 1, hint: 'Accepted plans as a share of plans presented' },
  { key: 'attendancePercent', label: 'Patient attendance', suffix: '%', max: 100, step: 1, hint: 'Attended as a share of attended plus missed' },
  { key: 'capacityUtilisationPercent', label: 'Clinical capacity used', suffix: '%', max: 100, step: 1, hint: 'Booked dentist time as a share of available time' },
  { key: 'satisfactionRating', label: 'Patient satisfaction', suffix: '/ 5', max: 5, step: 0.1, hint: 'Average internal feedback rating' },
  { key: 'collectionPercent', label: 'Payments received', suffix: '%', max: 100, step: 1, hint: 'Payments received as a share of Completed Treatment Value. Reported only once payments are recorded.' },
]

/** Whole-UGX amount input shown with thousands separators (stores digits only). */
function MoneyInput({ value, onChange, className, required, label }: { value: string; onChange: (v: string) => void; className: string; required?: boolean; label?: string }) {
  const shown = value === '' ? '' : Number(value).toLocaleString('en-US')
  return (
    <input type="text" inputMode="numeric" autoComplete="off" required={required} aria-label={label} value={shown} placeholder="0"
      onChange={e => { const digits = e.target.value.replace(/[^0-9]/g, '').replace(/^0+(?=\d)/, '').slice(0, 10); onChange(digits) }}
      className={className} />
  )
}

export function GoalsTab({ onChanged }: { onChanged?: () => void }) {
  const { data, error, reload } = useLoad<GoalsPayload>('/practice-intelligence/goals')
  const [daily, setDaily] = useState<string[]>(Array(7).fill(''))
  const [targets, setTargets] = useState<Record<keyof GoalTargets, string>>({ treatmentAcceptancePercent: '', attendancePercent: '', capacityUtilisationPercent: '', satisfactionRating: '', collectionPercent: '' })
  const [effectiveFrom, setEffectiveFrom] = useState('')
  const [note, setNote] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [override, setOverride] = useState({ date: '', goal: '', reason: '' })

  useEffect(() => {
    if (!data) return
    // Start from the latest approved goals (an upcoming change if there is one).
    setDaily((data.upcoming?.dailyProductionUGX ?? data.dailyProductionUGX ?? Array(7).fill(0)).map(n => String(n)))
    const t = data.upcoming?.targets ?? data.targets
    setTargets({
      treatmentAcceptancePercent: t?.treatmentAcceptancePercent?.toString() ?? '', attendancePercent: t?.attendancePercent?.toString() ?? '',
      capacityUtilisationPercent: t?.capacityUtilisationPercent?.toString() ?? '', satisfactionRating: t?.satisfactionRating?.toString() ?? '',
      collectionPercent: t?.collectionPercent?.toString() ?? '',
    })
    setEffectiveFrom(prev => prev || data.today)
  }, [data])

  const preview = useMemo(() => {
    const nums = daily.map(v => Number(v) || 0)
    return { weekly: nums.reduce((s, n) => s + n, 0) }
  }, [daily])

  async function act(fn: () => Promise<unknown>, ok: string) {
    setBusy(true); setMessage('')
    try { await fn(); setMessage(ok); await reload(); onChanged?.() } catch (e) { setMessage(e instanceof Error ? e.message : 'Unable to save') } finally { setBusy(false) }
  }

  const direct = Boolean(data?.canSaveDirectly)

  function propose(e: FormEvent) {
    e.preventDefault()
    const nums = daily.map(v => Number(v === '' ? NaN : v))
    if (nums.some(n => !Number.isSafeInteger(n) || n < 0)) { setMessage('Enter whole UGX amounts for every day (0 for closed days).'); return }
    const t = Object.fromEntries(Object.entries(targets).map(([k, v]) => [k, v.trim() === '' ? null : Number(v)])) as GoalTargets
    const weekly = nums.reduce((s, n) => s + n, 0)
    const confirmText = direct
      ? `Save new business goals?\n\nWeekly total ${ugx(weekly)}, effective from ${effectiveFrom}.\nDays before ${effectiveFrom} keep the goals that applied at the time.`
      : `Submit this goal change for approval?\n\nWeekly total ${ugx(weekly)}, effective from ${effectiveFrom}.`
    if (!window.confirm(confirmText)) return
    void act(() => piFetch('/practice-intelligence/goals/versions', { method: 'POST', body: JSON.stringify({ effectiveFrom, dailyProductionUGX: nums, targets: t, note: note.trim() || null }) }),
      direct ? `Saved. The new goals apply from ${effectiveFrom}.` : 'Submitted. The change is not active until management approves it.')
  }

  function saveOverride(e: FormEvent) {
    e.preventDefault()
    const goalUGX = Number(override.goal)
    if (!Number.isSafeInteger(goalUGX)) { setMessage('Enter a whole UGX amount for the day.'); return }
    if (!window.confirm(`${direct ? 'Save' : 'Submit'} a goal of ${ugx(goalUGX)} for ${override.date}?`)) return
    void act(() => piFetch('/practice-intelligence/goals/overrides', { method: 'POST', body: JSON.stringify({ date: override.date, goalUGX, reason: override.reason }) }),
      direct ? `Saved. ${override.date} now has a goal of ${ugx(goalUGX)}.` : 'Day goal submitted for approval.')
  }

  if (error) return <ErrorNote message={error} onRetry={reload} />
  if (!data) return <Loading />
  const inputCls = 'mt-1 w-full rounded-lg border border-gray-200 bg-white p-2 text-sm tabular-nums dark:border-white/10 dark:bg-slate-800 dark:text-white'
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Weekly goal" value={data.implied ? compactUgx(data.implied.weekly) : 'Not set'} icon={Goal} />
        <Kpi label={`Monthly goal · ${data.implied?.monthLabel ?? ''}`} value={data.monthGoalAfterClosuresUGX === null ? 'Not set' : compactUgx(data.monthGoalAfterClosuresUGX)} sub="After closures and day overrides" icon={CalendarDays} />
        <Kpi label={`Annual goal · ${data.implied?.year ?? ''}`} value={data.implied ? compactUgx(data.implied.annual) : 'Not set'} sub="Before closures" icon={TrendingUp} />
        <Kpi label="Goal source" value={data.source === 'VERSION' ? 'Approved' : data.source === 'LEGACY' ? 'Original' : 'None'} sub={data.upcoming ? `Approved change from ${data.upcoming.effectiveFrom}` : data.current ? `Since ${data.current.effectiveFrom}` : data.source === 'LEGACY' ? 'Weekday and Saturday goals' : 'Set goals below'} icon={ShieldCheck} />
      </div>

      {data.pending.length > 0 && (
        <Panel title={direct ? 'Proposals waiting for your decision' : 'Waiting for management approval'} icon={BadgeCheck} className="border-amber-200 dark:border-amber-500/30">
          {data.pending.map(v => (
            <div key={v.id} className="space-y-2 text-xs">
              <p>Proposed by <span className="font-semibold">{v.proposedByName}</span> on {v.proposedAt.slice(0, 10)}, effective <span className="font-semibold">{v.effectiveFrom}</span>{v.note ? ` · “${v.note}”` : ''}</p>
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-7">{v.dailyProductionUGX.map((n, i) => <Fact key={i} label={WEEKDAYS[i].slice(0, 3)} value={compactUgx(n)} />)}</div>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={busy} onClick={() => void act(() => piFetch(`/practice-intelligence/goals/versions/${v.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'APPROVED' }) }), `Approved. Goals apply from ${v.effectiveFrom}.`)}
                  className="rounded-lg bg-emerald-600 px-3 py-1.5 font-semibold text-white disabled:opacity-60">Approve and activate</button>
                <button type="button" disabled={busy} onClick={() => void act(() => piFetch(`/practice-intelligence/goals/versions/${v.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'REJECTED' }) }), 'Rejected. Current goals are unchanged.')}
                  className="rounded-lg border border-gray-200 px-3 py-1.5 font-semibold text-gray-700 disabled:opacity-60 dark:border-white/10 dark:text-white/80">Reject</button>
              </div>
            </div>
          ))}
        </Panel>
      )}

      {message && <p className="rounded-xl bg-gray-50 p-2.5 text-xs text-gray-700 dark:bg-white/5 dark:text-white/80" role="status">{message}</p>}

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title={direct ? 'Change business goals' : 'Propose a goal change'} icon={Target} className="xl:col-span-2">
          <form onSubmit={propose} className="space-y-4" data-sarah="goals-daily-form">
            <div>
              <p className="text-xs font-semibold text-gray-700 dark:text-white/80">Daily treatment value goal by working day (UGX)</p>
              <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                {WEEKDAYS.map((d, i) => (
                  <label key={d} className="text-[11px] font-medium text-gray-600 dark:text-white/70">{d}
                    <MoneyInput required label={`${d} goal in UGX`} value={daily[i]} onChange={v => setDaily(cur => cur.map((x, j) => (j === i ? v : x)))} className={inputCls} />
                  </label>
                ))}
              </div>
              <p className="mt-1.5 text-[11px] text-gray-500">Weekly total {ugx(preview.weekly)}. Enter 0 for days the clinic is closed. Monthly and annual goals are calculated from the calendar.</p>
            </div>
            <div>
              <p className="text-xs font-semibold text-gray-700 dark:text-white/80">Supporting targets (optional)</p>
              <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {TARGET_FIELDS.map(f => (
                  <label key={f.key} className="text-[11px] font-medium text-gray-600 dark:text-white/70" title={f.hint}>{f.label} ({f.suffix})
                    <input type="number" min={f.key === 'satisfactionRating' ? 1 : 0} max={f.max} step={f.step} value={targets[f.key]} onChange={e => setTargets(t => ({ ...t, [f.key]: e.target.value }))} className={inputCls} placeholder="Not set" />
                  </label>
                ))}
              </div>
            </div>
            <div className="grid gap-2 sm:grid-cols-[180px_minmax(0,1fr)]">
              <label className="text-[11px] font-medium text-gray-600 dark:text-white/70">Effective from
                <input type="date" required min={data.today} value={effectiveFrom} onChange={e => setEffectiveFrom(e.target.value)} className={inputCls} />
              </label>
              <label className="text-[11px] font-medium text-gray-600 dark:text-white/70">Reason for the change
                <input type="text" maxLength={500} value={note} onChange={e => setNote(e.target.value)} className={inputCls} placeholder="e.g. New dentist joins in January" />
              </label>
            </div>
            <button type="submit" data-sarah="goals-save" disabled={busy || (!direct && data.pending.length > 0)} className="rounded-xl px-4 py-2 text-sm font-semibold text-white disabled:opacity-50" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
              {direct ? 'Save changes' : data.pending.length > 0 ? 'A change is already waiting for approval' : 'Submit for approval'}
            </button>
            <p className="text-[11px] text-gray-500">{direct
              ? 'You have goal-management authority, so your changes apply from the effective date once you confirm. Every change is kept in the goal history and audit log. Goals cannot start in the past, so earlier reports keep the goal that applied at the time.'
              : 'Nothing changes until management approves. Goals cannot start in the past, so earlier reports keep the goal that applied at the time.'}</p>
          </form>
        </Panel>
        <div className="space-y-4">
          <Panel title="One-day goal override" icon={CalendarDays}>
            <form onSubmit={saveOverride} className="space-y-2">
              <label className="block text-[11px] font-medium text-gray-600 dark:text-white/70">Date<input type="date" required min={data.today} value={override.date} onChange={e => setOverride(o => ({ ...o, date: e.target.value }))} className={inputCls} /></label>
              <label className="block text-[11px] font-medium text-gray-600 dark:text-white/70">Goal for that day (UGX)<MoneyInput required value={override.goal} onChange={v => setOverride(o => ({ ...o, goal: v }))} className={inputCls} /></label>
              <label className="block text-[11px] font-medium text-gray-600 dark:text-white/70">Reason<input type="text" required minLength={3} maxLength={300} value={override.reason} onChange={e => setOverride(o => ({ ...o, reason: e.target.value }))} className={inputCls} placeholder="e.g. Half-day for staff training" /></label>
              <button type="submit" disabled={busy} className="rounded-lg bg-[#1A237E] px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60">{direct ? 'Save day goal' : 'Submit for approval'}</button>
            </form>
            {data.overrides.length > 0 && (
              <ul className="mt-3 space-y-1.5 text-xs">{data.overrides.slice(0, 8).map(o => (
                <li key={o.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span>{o.date} · {ugx(o.goalUGX)} · {o.reason}</span>
                  {o.status === 'PENDING' ? (
                    <span className="flex gap-1">
                      <button type="button" disabled={busy} onClick={() => void act(() => piFetch(`/practice-intelligence/goals/overrides/${o.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'APPROVED' }) }), 'Day goal approved.')} className="rounded bg-emerald-600 px-2 py-0.5 font-semibold text-white">Approve</button>
                      <button type="button" disabled={busy} onClick={() => void act(() => piFetch(`/practice-intelligence/goals/overrides/${o.id}/decision`, { method: 'POST', body: JSON.stringify({ decision: 'REJECTED' }) }), 'Day goal rejected.')} className="rounded border border-gray-200 px-2 py-0.5 font-semibold dark:border-white/10">Reject</button>
                    </span>
                  ) : <Pill tone={o.status === 'APPROVED' ? 'good' : 'muted'}>{o.status.toLowerCase()}</Pill>}
                </li>
              ))}</ul>
            )}
          </Panel>
          <Panel title="Holidays and closures" icon={Landmark} actions={<Link href="/scheduling" className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Manage →</Link>}>
            {data.upcomingClosures.length === 0 ? <p className="text-xs text-gray-500">No closures recorded for the next 120 days. Public holidays and clinic closures are set as days off in the calendar’s special days, and automatically carry no goal.</p> : (
              <ul className="space-y-1 text-xs">{data.upcomingClosures.map(c => <li key={c.date} className="flex justify-between"><span>{c.date}</span><span className="text-gray-500">{c.note ?? 'Closed'}</span></li>)}</ul>
            )}
          </Panel>
        </div>
      </div>

      <Panel title="Goal history" icon={History}>
        {data.history.length === 0 ? <p className="text-xs text-gray-500">No goal changes have been recorded yet. The original weekday and Saturday goals ({ugx(data.dailyProductionUGX?.[1] ?? null)} and {ugx(data.dailyProductionUGX?.[6] ?? null)}) apply until a change is approved.</p> : (
          <div className="-mx-4 overflow-x-auto px-4">
            <table className="w-full min-w-[720px] text-xs">
              <thead className="text-left text-[10.5px] uppercase tracking-wide text-gray-500"><tr>{['Effective', 'Status', 'Weekly', 'Proposed', 'Decided', 'Note'].map(h => <th key={h} className="px-2 py-1.5">{h}</th>)}</tr></thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/10">{data.history.map(v => (
                <tr key={v.id}>
                  <td className="px-2 py-1.5 font-semibold">{v.effectiveFrom}</td>
                  <td className="px-2 py-1.5"><Pill tone={v.status === 'APPROVED' ? 'good' : v.status === 'PENDING' ? 'warn' : 'muted'}>{v.status.toLowerCase()}</Pill></td>
                  <td className="px-2 py-1.5 tabular-nums">{ugx(v.dailyProductionUGX.reduce((s, n) => s + n, 0))}</td>
                  <td className="px-2 py-1.5">{v.proposedByName} · {v.proposedAt.slice(0, 10)}</td>
                  <td className="px-2 py-1.5">{v.decisionNote?.startsWith('Saved directly') ? `Saved directly · ${v.decidedAt?.slice(0, 10)}` : v.decidedByName ? `${v.decidedByName} · ${v.decidedAt?.slice(0, 10)}` : '—'}</td>
                  <td className="px-2 py-1.5 text-gray-500">{v.note ?? ''}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  )
}


