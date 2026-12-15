'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import Link from 'next/link'
import {
  ArrowRight, CalendarCheck, CalendarClock, ChevronDown, Clock, HandCoins, HeartHandshake, Info, RefreshCw, Sparkles,
  Stethoscope, Target, TrendingUp, UserCheck, Wallet, type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Briefing, BriefingPeriod } from './types'
import { piFetch } from './ui'

/**
 * Executive briefing: the signature AI Practice Intelligence banner.
 * Every figure and sentence comes from the deterministic /briefing endpoint.
 * Unrecorded data (e.g. collections) is labelled, never shown as zero.
 */
export const BRIEFING_PERIODS: Array<{ key: BriefingPeriod; label: string }> = [
  { key: 'yesterday', label: 'Yesterday' },
  { key: 'today', label: 'Today' },
  { key: 'tomorrow', label: 'Tomorrow' },
  { key: 'week', label: 'This week' },
  { key: 'month', label: 'This month' },
]

export const sectionHref = (section: string, period: BriefingPeriod) => `/practice-intelligence?period=${period}#${section}`

const fullUgx = (n: number) => `UGX ${Math.round(n).toLocaleString('en-US')}`
function shortUgx(n: number) {
  const a = Math.abs(n)
  if (a >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(a >= 10_000_000 ? 1 : 2)}M`
  if (a >= 1000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}
const hrs = (m: number) => { const h = Math.round(m / 6) / 10; return `${h % 1 === 0 ? h.toFixed(0) : h.toFixed(1)} h` }

type Card = { key: string; label: string; value: string; sub: string; icon: LucideIcon; accent: string; section: string; progress?: number | null }

function buildCards(b: Briefing): Card[] {
  const future = b.timeframe === 'future'
  const incomplete = b.production.status === 'INCOMPLETE'
  const prodPct = b.goal.achievedPercent
  return [
    {
      key: 'production', label: 'Completed treatment value', icon: Stethoscope, accent: 'from-emerald-300 to-teal-400', section: 'production',
      value: future ? '—' : incomplete ? (b.production.approvedUGX > 0 ? shortUgx(b.production.approvedUGX) : 'Awaiting details') : shortUgx(b.production.approvedUGX),
      sub: future ? 'Not delivered yet' : incomplete ? `${b.production.approvedUGX > 0 ? 'Recorded so far · ' : ''}${b.production.completedVisitsWithoutEntry} completed ${b.production.completedVisitsWithoutEntry === 1 ? 'visit needs' : 'visits need'} treatment details` : b.goal.businessUGX ? `${prodPct ?? 0}% of ${shortUgx(b.goal.businessUGX)} goal` : 'Completed and recorded',
      progress: future || incomplete ? null : prodPct,
    },
    {
      key: 'scheduled', label: 'Scheduled treatment', icon: CalendarCheck, accent: 'from-sky-300 to-cyan-400', section: 'scheduling',
      value: shortUgx(b.scheduled.totalUGX),
      sub: `${b.patients.booked} ${b.patients.booked === 1 ? 'patient' : 'patients'} booked`,
    },
    {
      key: 'open-time', label: b.capacity.sessionsFinished ? 'Clinic sessions' : b.timeframe === 'past' ? 'Unbooked time' : 'Open dentist time', icon: Clock, accent: 'from-amber-300 to-orange-400', section: 'scheduling',
      value: b.capacity.sessionsFinished ? 'Finished' : hrs(b.timeframe === 'past' ? b.capacity.unusedMinutes : b.capacity.freeMinutesRemaining),
      sub: b.capacity.utilisationPercent !== null ? `${b.capacity.utilisationPercent}% of available dentist time ${b.capacity.sessionsFinished ? 'was' : 'is'} booked` : 'No schedule data',
    },
    {
      key: 'unscheduled', label: 'Waiting to schedule', icon: CalendarClock, accent: 'from-fuchsia-300 to-violet-400', section: 'scheduling',
      value: String(b.unscheduled.totalCount),
      sub: b.unscheduled.totalUGX ? `${shortUgx(b.unscheduled.totalUGX)} of treatment` : 'No unscheduled treatment',
    },
    {
      key: 'attendance', label: 'Attendance', icon: UserCheck, accent: 'from-cyan-200 to-sky-400', section: 'performance',
      value: b.attendance.ratePercent === null ? '—' : `${b.attendance.ratePercent}%`,
      sub: b.attendance.ratePercent === null ? 'No visits resolved yet' : `${b.attendance.attended} attended · ${b.attendance.noShows} missed`,
    },
    {
      key: 'acceptance', label: 'Treatment acceptance', icon: HandCoins, accent: 'from-lime-200 to-emerald-400', section: 'production',
      value: b.treatment.acceptanceRatePercent === null ? '—' : `${b.treatment.acceptanceRatePercent}%`,
      sub: b.treatment.presented ? `${b.treatment.accepted} of ${b.treatment.presented} plans${b.treatment.targetPercent ? ` · target ${b.treatment.targetPercent}%` : ''}` : 'No plans presented',
    },
    {
      key: 'satisfaction', label: 'Patient satisfaction', icon: HeartHandshake, accent: 'from-rose-200 to-pink-400', section: 'experience',
      value: b.satisfaction.averageRating === null ? '—' : `${b.satisfaction.averageRating.toFixed(1)} / 5`,
      sub: b.satisfaction.responses ? `${b.satisfaction.responses} ${b.satisfaction.responses === 1 ? 'rating' : 'ratings'}` : 'No ratings in period',
    },
    {
      key: 'collections', label: 'Payments received', icon: Wallet, accent: 'from-yellow-200 to-amber-400', section: 'financial',
      value: b.collections.recorded ? shortUgx(b.collections.collectedUGX) : 'Not recorded',
      sub: b.collections.recorded ? `${shortUgx(b.collections.outstandingUGX)} outstanding` : 'Payments not captured in app',
    },
  ]
}

function CardShell({ section, period, onOpenSection, children, className, label }: {
  section: string; period: BriefingPeriod; onOpenSection?: (section: string, period: BriefingPeriod) => void
  children: ReactNode; className?: string; label: string
}) {
  return onOpenSection
    ? <button type="button" onClick={() => onOpenSection(section, period)} aria-label={label} className={cn('pi-glass pi-glass-hover text-left', className)}>{children}</button>
    : <Link href={sectionHref(section, period)} aria-label={label} className={cn('pi-glass pi-glass-hover block', className)}>{children}</Link>
}

function greeting() {
  const h = new Date(Date.now() + 3 * 3_600_000).getUTCHours()
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'
}

export default function ExecutiveBriefing({ firstName, compact = false, period: controlled, onPeriodChange, onOpenSection }: {
  firstName?: string
  compact?: boolean
  period?: BriefingPeriod
  onPeriodChange?: (p: BriefingPeriod) => void
  /** Inside the workspace: switch sections in place instead of navigating. */
  onOpenSection?: (section: string, period: BriefingPeriod) => void
}) {
  const [internal, setInternal] = useState<BriefingPeriod>('today')
  const period = controlled ?? internal
  const [data, setData] = useState<Partial<Record<BriefingPeriod, Briefing>>>({})
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [showNotes, setShowNotes] = useState(false)
  const inflight = useRef(new Set<BriefingPeriod>())

  const load = useCallback(async (p: BriefingPeriod, force = false) => {
    if (inflight.current.has(p)) return
    if (!force && data[p]) return
    inflight.current.add(p)
    if (p === period) { setLoading(true); setError(null) }
    try {
      const b = await piFetch<Briefing>(`/practice-intelligence/briefing?period=${p}`)
      setData(prev => ({ ...prev, [p]: b }))
    } catch (e) {
      if (p === period) setError(e instanceof Error ? e.message : 'Unable to load the briefing')
    } finally {
      inflight.current.delete(p)
      if (p === period) setLoading(false)
    }
  }, [data, period])

  useEffect(() => { void load(period) }, [period, load])

  const select = (p: BriefingPeriod) => { if (onPeriodChange) onPeriodChange(p); else setInternal(p) }
  const b = data[period]
  const cards = b ? buildCards(b) : []

  const incomplete = b?.hero.kind === 'production' && b.production.status === 'INCOMPLETE'
  const heroValue = b?.hero.valueUGX ?? 0
  const heroGoal = b?.hero.goalUGX ?? null
  const heroPct = b?.hero.percentOfGoal ?? null
  const gap = b?.hero.gapUGX ?? null

  return (
    <section aria-label="AI Practice Intelligence executive briefing" className="pi-hero relative overflow-hidden rounded-3xl text-white shadow-[0_18px_50px_-20px_rgba(7,15,51,0.75)] ring-1 ring-white/10">
      <div className="pointer-events-none absolute -right-24 -top-24 h-72 w-72 rounded-full bg-cyan-400/20 blur-3xl" aria-hidden />
      <div className={cn('relative grid gap-5 p-4 sm:p-6', !compact && 'xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)] xl:gap-6')}>
        {/* ── Left: narrative ─────────────────────────────────────────── */}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <span className="pi-orb h-10 w-10 shrink-0 sm:h-11 sm:w-11" aria-hidden />
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.18em] text-cyan-200">
                  <Sparkles size={12} aria-hidden /> AI Practice Intelligence
                </p>
                <p className="truncate text-xs text-white/75">{firstName ? `${greeting()}, ${firstName}` : 'Executive briefing'}{b ? ` · ${b.startDate === b.endDate ? formatDay(b.startDate) : `${formatDay(b.startDate)} – ${formatDay(b.endDate)}`}` : ''}</p>
              </div>
            </div>
            <button type="button" onClick={() => void load(period, true)} disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-[11px] font-semibold text-white/90 ring-1 ring-white/15 transition hover:bg-white/20 disabled:opacity-60" aria-label="Refresh briefing">
              <RefreshCw size={12} className={cn(loading && 'motion-safe:animate-spin')} aria-hidden /><span className="hidden sm:inline">Refresh</span>
            </button>
          </div>

          <div role="tablist" aria-label="Briefing period" className="-mx-1 mt-4 flex gap-1 overflow-x-auto px-1 pb-1 [scrollbar-width:none]">
            {BRIEFING_PERIODS.map(p => (
              <button key={p.key} type="button" role="tab" aria-selected={period === p.key}
                onClick={() => select(p.key)} onMouseEnter={() => void load(p.key)} onFocus={() => void load(p.key)}
                className={cn('shrink-0 rounded-full px-3.5 py-1.5 text-xs font-semibold transition sm:text-[13px]',
                  period === p.key ? 'bg-white text-[#13206b] shadow-md shadow-cyan-900/30' : 'bg-white/10 text-white/85 ring-1 ring-white/15 hover:bg-white/20')}>
                {p.label}
              </button>
            ))}
          </div>

          {error && !b && (
            <div className="mt-4 rounded-2xl bg-rose-500/20 p-3 text-sm ring-1 ring-rose-200/30" role="alert">
              {error} <button type="button" className="ml-2 font-semibold underline" onClick={() => void load(period, true)}>Try again</button>
            </div>
          )}

          {!b && !error && (
            <div className="mt-5 space-y-3" aria-busy="true" aria-label="Loading briefing">
              <div className="h-8 w-3/4 rounded-xl bg-white/15 motion-safe:animate-pulse" />
              <div className="h-4 w-full rounded bg-white/10 motion-safe:animate-pulse" />
              <div className="h-4 w-5/6 rounded bg-white/10 motion-safe:animate-pulse" />
              <div className="h-14 w-1/2 rounded-xl bg-white/15 motion-safe:animate-pulse" />
            </div>
          )}

          {b && (
            <div key={b.period} className="pi-rise">
              <h2 className="mt-4 text-[26px] font-extrabold leading-tight tracking-tight text-white sm:text-3xl xl:text-[34px]">{b.headline}</h2>
              <p className="mt-2.5 max-w-3xl text-[15px] leading-relaxed text-white/90 sm:text-base">{b.narrative.join(' ')}</p>

              <div className="mt-5 flex flex-wrap items-end gap-x-6 gap-y-3">
                <div className="min-w-0">
                  <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-cyan-200">{b.hero.label}</p>
                  <p className="mt-1 text-4xl font-black leading-none tracking-tight tabular-nums text-white drop-shadow-[0_2px_12px_rgba(34,211,238,0.35)] sm:text-5xl">
                    {incomplete && b.production.approvedUGX === 0 ? <span className="text-2xl sm:text-3xl">Awaiting treatment details</span> : <><span className="mr-1.5 align-top text-lg font-bold text-white/70 sm:text-xl">UGX</span>{Math.round(incomplete ? b.production.approvedUGX : heroValue).toLocaleString('en-US')}</>}
                  </p>
                </div>
                {incomplete && (
                  <div className="min-w-0 flex-1 text-xs text-white/85">
                    {b.production.approvedUGX !== 0 && <p className="font-semibold">Recorded so far</p>}
                    <p>Goal progress cannot be confirmed until missing treatment details are resolved.</p>
                    <Link href={sectionHref('production', period)} className="mt-1 inline-block font-semibold text-cyan-200 underline">Review treatment records →</Link>
                  </div>
                )}
                {!incomplete && heroGoal !== null && heroGoal > 0 && heroPct !== null && (
                  <div className="min-w-[200px] flex-1 pb-1 sm:max-w-xs">
                    <div className="flex items-center justify-between text-[11px] font-semibold text-white/80">
                      <span className="inline-flex items-center gap-1"><Target size={12} aria-hidden /> Goal {fullUgx(heroGoal)}</span>
                      <span className="tabular-nums">{heroPct ?? 0}%</span>
                    </div>
                    <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-white/15" role="progressbar" aria-valuenow={Math.round(Math.min(100, heroPct ?? 0))} aria-valuemin={0} aria-valuemax={100} aria-label="Progress towards goal">
                      <div className={cn('h-full rounded-full transition-[width] duration-700', (heroPct ?? 0) >= 100 ? 'bg-gradient-to-r from-emerald-300 to-lime-300' : 'bg-gradient-to-r from-cyan-300 to-sky-200')} style={{ width: `${Math.min(100, Math.max(2, heroPct ?? 0))}%` }} />
                    </div>
                    <p className={cn('mt-1.5 text-xs font-semibold', gap !== null && gap > 0 ? 'text-amber-200' : 'text-emerald-200')}>
                      {gap === null ? '' : gap > 0 ? `${fullUgx(gap)} below goal` : `${fullUgx(-gap)} above goal`}
                    </p>
                  </div>
                )}
                {!incomplete && heroGoal === null && (
                  <Link href={sectionHref('goals', period)} className="pb-1 text-xs font-semibold text-cyan-200 underline-offset-2 hover:underline">Set a treatment value goal →</Link>
                )}
              </div>
              {b.hero.kind === 'scheduled' && b.production.approvedUGX > 0 && (
                <p className="mt-2 text-xs text-white/75">Completed treatment value recorded so far: <span className="font-semibold text-white">{fullUgx(b.production.approvedUGX)}</span>. Booked treatment value is kept separate until treatment is actually completed.</p>
              )}
            </div>
          )}
        </div>

        {/* ── Right: metric cards ─────────────────────────────────────── */}
        {b && (
          <div key={`cards-${b.period}`} className={cn('pi-rise grid grid-cols-2 gap-2.5 self-start sm:grid-cols-4')}>
            {cards.map(c => (
              <CardShell key={c.key} period={period} onOpenSection={onOpenSection} section={c.section} label={`${c.label}: ${c.value}. Open details`} className="group min-w-0 rounded-2xl p-3">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-[10.5px] font-bold uppercase tracking-wider text-white/70">{c.label}</p>
                  <span className={cn('grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-gradient-to-br text-[#0b1a4f] shadow-sm', c.accent)}><c.icon size={14} aria-hidden /></span>
                </div>
                <p className={cn('mt-1 font-extrabold tabular-nums leading-tight text-white', c.value.length > 9 ? 'text-lg' : 'text-xl sm:text-2xl')}>{c.value}</p>
                {c.progress !== undefined && c.progress !== null && (
                  <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-white/15"><div className="h-full rounded-full bg-emerald-300" style={{ width: `${Math.min(100, Math.max(2, c.progress))}%` }} /></div>
                )}
                <p className="mt-1 truncate text-[11px] text-white/70" title={c.sub}>{c.sub}</p>
              </CardShell>
            ))}
          </div>
        )}
      </div>

      {/* ── Opportunities strip ────────────────────────────────────────── */}
      {b && (
        <div className="relative border-t border-white/10 bg-[#050b2a]/30 px-4 py-3 sm:px-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-[0.14em] text-cyan-200"><TrendingUp size={13} aria-hidden /> Opportunities</p>
            <div className="flex items-center gap-3">
              {b.notes.length > 0 && (
                <button type="button" onClick={() => setShowNotes(v => !v)} aria-expanded={showNotes}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-white/75 hover:text-white">
                  <Info size={12} aria-hidden /> About these figures <ChevronDown size={12} className={cn('transition', showNotes && 'rotate-180')} aria-hidden />
                </button>
              )}
              {!onOpenSection && (
                <Link href={sectionHref('briefing', period)} className="inline-flex items-center gap-1 rounded-full bg-white px-3 py-1 text-[11px] font-bold text-[#13206b] shadow-sm transition hover:bg-cyan-50">
                  Open Practice Intelligence <ArrowRight size={12} aria-hidden />
                </Link>
              )}
            </div>
          </div>
          {showNotes && (
            <ul className="mt-2 space-y-1 rounded-xl bg-white/5 p-3 text-xs text-white/80 ring-1 ring-white/10">
              {b.notes.map(n => <li key={n}>• {n}</li>)}
              <li>• Booked Treatment Value is planned work. Completed Treatment Value is treatment recorded as completed by the clinic.</li>
            </ul>
          )}
          {b.opportunities.length === 0
            ? <p className="mt-2 text-sm text-white/80">No open opportunities: the diary, records and follow-ups are up to date.</p>
            : (
              <div className="mt-2 grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                {b.opportunities.slice(0, compact ? 6 : 4).map(o => (
                  <CardShell key={o.key} period={period} onOpenSection={onOpenSection} section={o.section} label={`${o.title}. Open ${o.section}`} className="flex min-w-0 items-center gap-2.5 rounded-xl px-3 py-2">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', o.priority === 'high' ? 'bg-amber-300 shadow-[0_0_8px_rgba(252,211,77,.8)]' : o.priority === 'medium' ? 'bg-cyan-300' : 'bg-white/50')} aria-hidden />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-semibold text-white">{o.title}</span>
                      <span className="block truncate text-[11px] text-white/65">{o.valueUGX ? `${fullUgx(o.valueUGX)} · ` : ''}{o.detail}</span>
                    </span>
                    <ArrowRight size={14} className="shrink-0 text-white/60" aria-hidden />
                  </CardShell>
                ))}
              </div>
            )}
        </div>
      )}
    </section>
  )
}

function formatDay(day: string) {
  return new Date(day + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
}
