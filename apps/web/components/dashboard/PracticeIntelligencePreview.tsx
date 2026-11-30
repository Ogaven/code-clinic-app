'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import {
  Activity, AlertTriangle, ArrowRight, BrainCircuit, ChevronRight, ClipboardCheck, Gauge, Info, ShieldCheck,
  Sparkles, Stethoscope, TrendingUp, Wallet, XCircle,
} from 'lucide-react'
import { cn } from '@/lib/utils'

/**
 * Compact executive preview of AI Practice Intelligence for the Overview
 * dashboard. Reads one deterministic summary endpoint; no AI call is made.
 * Unavailable or unrecorded data is labelled as such, never shown as zero.
 */
type Summary = {
  week: { startDate: string; endDate: string }
  attendance: { ratePercent: number | null; attended: number; booked: number; walkIns: number; noShows: number }
  capacity: { utilizationPercent: number | null; availableMinutes: number; bookedMinutes: number; treatedMinutes: number; treatedVisits: number; attendedVisits: number }
  treatment: { acceptanceRatePercent: number | null; accepted: number; presented: number }
  production: { approvedUGX: number; goalUGX: number | null; achievedPercent: number | null; goalsConfigured: boolean; pendingApproval: number; visitsWithoutEntry: number }
  insights: Array<{ key: string; title: string; metric: string; severity: 'info' | 'warning' | 'critical'; category: string; records: number }>
  actions: { awaitingApproval: number; approvedOpen: number; suggestions: number; highPriority: number; suggestionsByType: Record<string, number> }
  forecast: {
    attendance: { expected: number; low: number; high: number } | null
    attendanceRequirements: Array<{ label: string; have: number; need: number }>
    noShowRiskReady: boolean; highNoShowRisks: number; overrunRiskReady: boolean; overrunRisks: number; openMinutesNext14Days: number
  }
}

type Tone = 'good' | 'warn' | 'bad' | 'muted' | 'default'
const TONE_TEXT: Record<Tone, string> = {
  good: 'text-emerald-600 dark:text-emerald-300', warn: 'text-amber-600 dark:text-amber-300', bad: 'text-rose-600 dark:text-rose-300',
  muted: 'text-gray-400 dark:text-white/40', default: 'text-clinic-navy dark:text-white',
}
const TONE_BAR: Record<Tone, string> = {
  good: 'bg-emerald-500', warn: 'bg-amber-500', bad: 'bg-rose-500', muted: 'bg-gray-300 dark:bg-white/20', default: 'bg-cyan-500',
}
const TONE_ICON: Record<Tone, string> = {
  good: 'bg-emerald-50 text-emerald-600 dark:bg-emerald-400/10 dark:text-emerald-300',
  warn: 'bg-amber-50 text-amber-600 dark:bg-amber-400/10 dark:text-amber-300',
  bad: 'bg-rose-50 text-rose-600 dark:bg-rose-400/10 dark:text-rose-300',
  muted: 'bg-gray-100 text-gray-400 dark:bg-white/10 dark:text-white/40',
  default: 'bg-cyan-50 text-cyan-600 dark:bg-cyan-400/10 dark:text-cyan-300',
}

const ACTION_LABELS: Record<string, string> = {
  FILL_SLOT: 'Fill slots', SCHEDULE_TREATMENT: 'Schedule treatment', SEND_REMINDER: 'Confirm', RESCHEDULE_APPOINTMENT: 'Reschedule', RECALL_PATIENT: 'Recall',
}

const TAB_BY_CATEGORY: Record<string, string> = {
  capacity: 'capacity', scheduling: 'capacity', attendance: 'capacity', production: 'production', treatment: 'production', data: 'data-quality',
}

function tier(value: number | null, good: number, warn: number): Tone {
  if (value === null) return 'muted'
  return value >= good ? 'good' : value >= warn ? 'warn' : 'bad'
}
const hrs = (minutes: number) => `${(minutes / 60).toFixed(minutes >= 600 ? 0 : 1)} h`
const ugxShort = (n: number) => (Math.abs(n) >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : Math.abs(n) >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`)
const shortDay = (day: string) => new Date(day + 'T12:00:00Z').toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })

function Metric({ label, value, sub, tone, icon: Icon, progress, href, note }: {
  label: string; value: string; sub: string; tone: Tone; icon: typeof Activity; progress: number | null; href: string; note?: string
}) {
  return (
    <Link href={href} className="group flex min-w-0 flex-col rounded-xl border border-gray-100 bg-slate-50/70 p-3 transition hover:border-cyan-200 hover:bg-white hover:shadow-sm dark:border-white/10 dark:bg-white/[0.03] dark:hover:bg-white/[0.06]">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">{label}</p>
        <span className={cn('grid h-6 w-6 flex-shrink-0 place-items-center rounded-lg', TONE_ICON[tone])}><Icon size={12} aria-hidden /></span>
      </div>
      <p className={cn('mt-1 text-xl font-extrabold leading-tight tabular-nums', TONE_TEXT[tone === 'muted' ? 'muted' : 'default'])}>{value}</p>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-200/70 dark:bg-white/10" role="progressbar" aria-label={label}
        aria-valuenow={progress === null ? undefined : Math.round(progress)} aria-valuemin={0} aria-valuemax={100}>
        {progress !== null && <div className={cn('h-full rounded-full', TONE_BAR[tone])} style={{ width: `${Math.max(2, Math.min(100, progress))}%` }} />}
      </div>
      <p className="mt-1.5 truncate text-[11px] text-gray-600 dark:text-slate-300" title={sub}>{sub}</p>
      {note && <p className="truncate text-[10px] text-gray-400 dark:text-slate-500" title={note}>{note}</p>}
    </Link>
  )
}

function SeverityDot({ severity }: { severity: 'info' | 'warning' | 'critical' }) {
  if (severity === 'critical') return <XCircle size={14} className="mt-0.5 flex-shrink-0 text-rose-500" aria-label="Needs urgent attention" />
  if (severity === 'warning') return <AlertTriangle size={14} className="mt-0.5 flex-shrink-0 text-amber-500" aria-label="Needs attention" />
  return <Info size={14} className="mt-0.5 flex-shrink-0 text-cyan-500" aria-label="Information" />
}

export default function PracticeIntelligencePreview() {
  const [data, setData] = useState<Summary | null>(null)
  const [error, setError] = useState(false)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setError(false)
    fetch('/api-proxy/practice-intelligence/summary', { headers: { Authorization: `Bearer ${localStorage.getItem('cc_token') ?? ''}` }, cache: 'no-store' })
      .then(r => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(d => { if (!cancelled) setData(d) })
      .catch(() => { if (!cancelled) setError(true) })
    return () => { cancelled = true }
  }, [attempt])

  const a = data?.attendance
  const c = data?.capacity
  const t = data?.treatment
  const p = data?.production
  const productionUnrecorded = Boolean(p && p.approvedUGX === 0 && p.visitsWithoutEntry > 0)

  return (
    <section aria-labelledby="pi-preview-title" className="min-w-0 rounded-2xl border border-gray-100 bg-white p-3.5 shadow-sm dark:border-white/10 dark:bg-white/5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="grid h-8 w-8 flex-shrink-0 place-items-center rounded-xl text-white shadow-sm" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
            <BrainCircuit size={16} aria-hidden />
          </span>
          <div className="min-w-0">
            <p id="pi-preview-title" className="text-[11px] font-bold uppercase tracking-wide text-gray-700 dark:text-slate-200">AI Practice Intelligence</p>
            <p className="text-[10px] text-gray-500 dark:text-slate-400">
              {data ? `This week · ${shortDay(data.week.startDate)} – ${shortDay(data.week.endDate)} · calculated from clinic records` : 'This week'}
            </p>
          </div>
        </div>
        <Link href="/practice-intelligence" className="inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11px] font-semibold text-white shadow-sm transition hover:-translate-y-0.5"
          style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
          Explore Practice Intelligence <ArrowRight size={12} aria-hidden />
        </Link>
      </div>

      {error ? (
        <div className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-dashed border-gray-200 p-4 text-xs text-gray-500 dark:border-white/10" role="status">
          <span>Practice Intelligence figures could not be loaded. No figures are estimated.</span>
          <button type="button" onClick={() => setAttempt(n => n + 1)} className="rounded-lg border border-gray-200 px-2.5 py-1 font-semibold text-clinic-navy hover:border-cyan-300 dark:border-white/15 dark:text-white">Retry</button>
        </div>
      ) : !data ? (
        <div className="space-y-2.5" aria-busy="true">
          <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i} className="h-[104px] animate-pulse rounded-xl bg-gray-100 dark:bg-white/5" />)}</div>
          <div className="grid gap-2.5 md:grid-cols-2 xl:grid-cols-[1.4fr_1fr_1fr]">{Array.from({ length: 3 }, (_, i) => <div key={i} className="h-[112px] animate-pulse rounded-xl bg-gray-100 dark:bg-white/5" />)}</div>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 items-stretch gap-2.5 md:grid-cols-4">
            <Metric label="Attendance" icon={Activity} href="/practice-intelligence#capacity"
              value={a!.ratePercent === null ? '—' : `${Math.round(a!.ratePercent)}%`}
              tone={tier(a!.ratePercent, 85, 70)} progress={a!.ratePercent}
              sub={a!.ratePercent === null ? 'No visit outcomes yet' : `${a!.attended} attended · ${a!.noShows} no-show`}
              note={a!.walkIns ? `${a!.walkIns} walk-ins included` : undefined} />
            <Metric label="Chair time booked" icon={Gauge} href="/practice-intelligence#capacity"
              value={c!.utilizationPercent === null ? '—' : `${Math.round(c!.utilizationPercent)}%`}
              tone={c!.utilizationPercent === null ? 'muted' : tier(c!.utilizationPercent, 75, 50)} progress={c!.utilizationPercent}
              sub={c!.availableMinutes ? `${hrs(c!.bookedMinutes)} booked of ${hrs(c!.availableMinutes)}` : 'No dentist hours available'}
              note={c!.treatedVisits ? `Treated ${hrs(c!.treatedMinutes)} · measured on ${c!.treatedVisits} of ${c!.attendedVisits} visits` : 'Actual treatment time not yet recorded'} />
            <Metric label="Treatment acceptance" icon={Stethoscope} href="/practice-intelligence#production"
              value={t!.acceptanceRatePercent === null ? '—' : `${Math.round(t!.acceptanceRatePercent)}%`}
              tone={tier(t!.acceptanceRatePercent, 60, 40)} progress={t!.acceptanceRatePercent}
              sub={t!.presented ? `${t!.accepted} of ${t!.presented} plans this week` : 'No plans presented this week'} />
            <Metric label="Approved production" icon={Wallet} href="/practice-intelligence#production"
              value={productionUnrecorded ? 'Not recorded' : `UGX ${ugxShort(p!.approvedUGX)}`}
              tone={productionUnrecorded ? 'muted' : p!.achievedPercent === null ? 'default' : tier(p!.achievedPercent, 90, 60)}
              progress={p!.achievedPercent}
              sub={p!.goalsConfigured && p!.goalUGX ? `Goal UGX ${ugxShort(p!.goalUGX)} · ${p!.achievedPercent === null ? '—' : `${Math.round(p!.achievedPercent)}%`}` : 'Weekly goal not set'}
              note={productionUnrecorded ? `${p!.visitsWithoutEntry} completed visits awaiting entry` : p!.pendingApproval ? `${p!.pendingApproval} entries awaiting approval` : undefined} />
          </div>

          <div className="grid items-stretch gap-2.5 md:grid-cols-2 xl:grid-cols-[1.4fr_1fr_1fr]">

          <div className="flex min-w-0 flex-col rounded-xl border border-gray-100 p-3 md:col-span-2 xl:col-span-1 dark:border-white/10">
            <p className="mb-2 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400"><Sparkles size={12} className="text-cyan-500" aria-hidden />Top insights</p>
            {data.insights.length === 0 ? (
              <p className="flex flex-1 items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-300"><ShieldCheck size={14} aria-hidden />No issues detected from this week’s records.</p>
            ) : (
              <ul className="space-y-1">
                {data.insights.map(i => (
                  <li key={i.key}>
                    <Link href={`/practice-intelligence#${TAB_BY_CATEGORY[i.category] ?? 'overview'}`}
                      className="flex items-start gap-2 rounded-lg px-1.5 py-1 text-xs hover:bg-cyan-50/70 dark:hover:bg-white/5">
                      <SeverityDot severity={i.severity} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-semibold text-gray-800 dark:text-white">{i.title}</span>
                        <span className="block truncate text-[10px] text-gray-500 dark:text-slate-400">{i.metric} · {i.records} {i.records === 1 ? 'record' : 'records'}</span>
                      </span>
                      <ChevronRight size={13} className="mt-0.5 flex-shrink-0 text-gray-300" aria-hidden />
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>

            <Link href="/practice-intelligence#actions" className="flex min-w-0 flex-col rounded-xl border border-gray-100 p-3 transition hover:border-cyan-200 dark:border-white/10">
              <p className="mb-1.5 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400"><ClipboardCheck size={12} className="text-violet-500" aria-hidden />Recommended actions</p>
              <div className="flex items-baseline gap-3 text-xs">
                <span><strong className={cn('text-lg font-extrabold tabular-nums', data.actions.awaitingApproval ? 'text-amber-600 dark:text-amber-300' : 'text-clinic-navy dark:text-white')}>{data.actions.awaitingApproval}</strong> <span className="text-gray-500">to approve</span></span>
                <span><strong className="text-lg font-extrabold tabular-nums text-clinic-navy dark:text-white">{data.actions.approvedOpen}</strong> <span className="text-gray-500">in progress</span></span>
              </div>
              <p className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">{data.actions.suggestions} new suggestions{data.actions.highPriority ? ` · ${data.actions.highPriority} high priority` : ''}</p>
              {Object.keys(data.actions.suggestionsByType).length > 0 && (
                <div className="mt-auto flex flex-wrap gap-1 pt-2">
                  {Object.entries(data.actions.suggestionsByType).sort((x, y) => y[1] - x[1]).map(([type, n]) => (
                    <span key={type} className="rounded-full bg-violet-50 px-2 py-0.5 text-[10px] font-semibold text-violet-700 dark:bg-violet-400/10 dark:text-violet-200">
                      {ACTION_LABELS[type] ?? type.toLowerCase().replace(/_/g, ' ')} {n}
                    </span>
                  ))}
                </div>
              )}
            </Link>
            <Link href="/practice-intelligence#forecasts" className="flex min-w-0 flex-col rounded-xl border border-gray-100 p-3 transition hover:border-cyan-200 dark:border-white/10">
              <p className="mb-1.5 flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400"><TrendingUp size={12} className="text-indigo-500" aria-hidden />Forecast · next 7 days</p>
              {data.forecast.attendance ? (
                <>
                  <p className="text-xs text-gray-700 dark:text-slate-200"><strong className="text-lg font-extrabold tabular-nums text-clinic-navy dark:text-white">{data.forecast.attendance.expected}</strong> expected visits <span className="text-gray-400">({data.forecast.attendance.low}–{data.forecast.attendance.high})</span></p>
                  <p className="mt-auto pt-1 text-[11px] text-gray-500 dark:text-slate-400">
                    {data.forecast.noShowRiskReady ? `${data.forecast.highNoShowRisks} elevated no-show risks` : 'No-show risk needs more history'}
                    {data.forecast.overrunRiskReady ? ` · ${data.forecast.overrunRisks} overrun risks` : ''}
                  </p>
                </>
              ) : (
                <>
                  <p className="text-xs font-semibold text-gray-500 dark:text-slate-300">Not enough history yet</p>
                  <p className="truncate text-[11px] text-gray-400 dark:text-slate-500" title={data.forecast.attendanceRequirements.map(r => `${r.label}: ${r.have} of ${r.need}`).join('; ')}>
                    {data.forecast.attendanceRequirements[0] ? `${data.forecast.attendanceRequirements[0].label}: ${data.forecast.attendanceRequirements[0].have} of ${data.forecast.attendanceRequirements[0].need}` : 'Collecting outcomes'}
                  </p>
                  {data.forecast.attendanceRequirements[0] && (
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-200/70 dark:bg-white/10" role="progressbar" aria-label="Forecast readiness"
                      aria-valuenow={Math.round(100 * data.forecast.attendanceRequirements[0].have / data.forecast.attendanceRequirements[0].need)} aria-valuemin={0} aria-valuemax={100}>
                      <div className="h-full rounded-full bg-indigo-400" style={{ width: `${Math.min(100, 100 * data.forecast.attendanceRequirements[0].have / data.forecast.attendanceRequirements[0].need)}%` }} />
                    </div>
                  )}
                  <p className="mt-auto pt-1.5 text-[11px] text-gray-500 dark:text-slate-400">{hrs(data.forecast.openMinutesNext14Days)} of open chair time in the next 14 days</p>
                </>
              )}
            </Link>
          </div>
        </div>
      )}
    </section>
  )
}
