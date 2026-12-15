'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
  Award, BarChart3, Bot, BrainCircuit, CalendarRange, ClipboardCheck, Goal, HeartHandshake, ListChecks, Newspaper, RefreshCw, ShieldCheck,
  Sparkles, Stethoscope, TrendingUp, UserPlus, Wallet, Wand2, type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Actions, BriefingPeriod, DataQuality, Doctor, Forecast, Overview } from '@/components/practice-intelligence/types'
import { ErrorNote, Skeleton, piFetch } from '@/components/practice-intelligence/ui'
import OverviewTab from '@/components/practice-intelligence/OverviewTab'
import CapacityTab from '@/components/practice-intelligence/CapacityTab'
import ProductionTab from '@/components/practice-intelligence/ProductionTab'
import ForecastTab from '@/components/practice-intelligence/ForecastTab'
import ActionCentreTab from '@/components/practice-intelligence/ActionCentreTab'
import DataQualityTab from '@/components/practice-intelligence/DataQualityTab'
import {
  AdvisorTab, BriefingTab, DentistsTab, ExperienceTab, FinancialTab, GoalsTab, GrowthTab, ImpactTab,
} from '@/components/practice-intelligence/ExecutiveTabs'

/**
 * AI Practice Intelligence workspace: descriptive, diagnostic, predictive,
 * prescriptive and agentic views of clinic performance. Figures are
 * deterministic database calculations; the Action Centre only proposes work
 * for staff to approve. The selected period travels in the URL
 * (?period=…#section) so every dashboard link opens the matching view.
 */
type SectionKey =
  | 'briefing' | 'actions' | 'scheduling' | 'performance' | 'dentists' | 'production' | 'financial'
  | 'growth' | 'experience' | 'forecasts' | 'impact' | 'advisor' | 'goals' | 'data-quality'

const GROUPS: Array<{ key: string; label: string; sections: Array<{ key: SectionKey; label: string; icon: LucideIcon }> }> = [
  { key: 'today', label: 'Today', sections: [
    { key: 'briefing', label: 'Daily Briefing', icon: Newspaper },
    { key: 'actions', label: 'Action Centre', icon: Wand2 },
    { key: 'scheduling', label: 'Smart Scheduling', icon: CalendarRange },
  ] },
  { key: 'performance', label: 'Performance', sections: [
    { key: 'performance', label: 'Performance Board', icon: BarChart3 },
    { key: 'dentists', label: 'Team Performance', icon: Award },
    { key: 'production', label: 'Treatment Performance', icon: Stethoscope },
    { key: 'financial', label: 'Financial Performance', icon: Wallet },
  ] },
  { key: 'patients', label: 'Patients', sections: [
    { key: 'growth', label: 'Growth Opportunities', icon: UserPlus },
    { key: 'experience', label: 'Patient Experience', icon: HeartHandshake },
  ] },
  { key: 'insights', label: 'Insights', sections: [
    { key: 'forecasts', label: 'Business Outlook', icon: BrainCircuit },
    { key: 'impact', label: 'Business Impact', icon: TrendingUp },
    { key: 'advisor', label: 'Ask Sarah', icon: Bot },
  ] },
  { key: 'setup', label: 'Setup', sections: [
    { key: 'goals', label: 'Business Goals', icon: Goal },
    { key: 'data-quality', label: 'Records Needing Attention', icon: ShieldCheck },
  ] },
]
const ALL_SECTIONS = GROUPS.flatMap(g => g.sections.map(s => ({ ...s, group: g.key })))
// Earlier links used these keys.
const LEGACY: Record<string, SectionKey> = { overview: 'performance', capacity: 'scheduling' }
const isSection = (k: string): k is SectionKey => ALL_SECTIONS.some(s => s.key === k)

type Preset = BriefingPeriod | 'last-week' | 'last-30' | 'custom'
const PRESETS: Array<{ key: Preset; label: string }> = [
  { key: 'yesterday', label: 'Yesterday' }, { key: 'today', label: 'Today' }, { key: 'tomorrow', label: 'Tomorrow' },
  { key: 'week', label: 'This week' }, { key: 'month', label: 'This month' },
  { key: 'last-week', label: 'Last week' }, { key: 'last-30', label: 'Last 30 days' }, { key: 'custom', label: 'Custom (up to 92 days)' },
]
const BRIEFING: BriefingPeriod[] = ['yesterday', 'today', 'tomorrow', 'week', 'month']
const isPreset = (v: string | null): v is Preset => PRESETS.some(p => p.key === v)

function kampalaToday(): string {
  return new Date(Date.now() + 3 * 3_600_000).toISOString().slice(0, 10)
}
function addDays(day: string, n: number): string {
  return new Date(Date.parse(day + 'T12:00:00Z') + n * 86_400_000).toISOString().slice(0, 10)
}
function presetRange(preset: Exclude<Preset, 'custom'>): { startDate: string; endDate: string } {
  const today = kampalaToday()
  const weekday = new Date(today + 'T12:00:00Z').getUTCDay()
  const monday = addDays(today, -((weekday + 6) % 7))
  switch (preset) {
    case 'yesterday': return { startDate: addDays(today, -1), endDate: addDays(today, -1) }
    case 'today': return { startDate: today, endDate: today }
    case 'tomorrow': return { startDate: addDays(today, 1), endDate: addDays(today, 1) }
    case 'week': return { startDate: monday, endDate: addDays(monday, 6) }
    case 'last-week': return { startDate: addDays(monday, -7), endDate: addDays(monday, -1) }
    case 'month': {
      const next = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 1)).toISOString().slice(0, 10)
      return { startDate: today.slice(0, 8) + '01', endDate: addDays(next, -1) }
    }
    case 'last-30': return { startDate: addDays(today, -29), endDate: today }
  }
}

export default function PracticeIntelligencePage() {
  const [authorized, setAuthorized] = useState<boolean | null>(null)
  const [section, setSection] = useState<SectionKey>('briefing')
  const [preset, setPreset] = useState<Preset>('today')
  const [range, setRange] = useState(() => presetRange('today'))
  const [doctorId, setDoctorId] = useState('')
  const [doctors, setDoctors] = useState<Doctor[]>([])
  const [impactMonth, setImpactMonth] = useState(() => kampalaToday().slice(0, 7))
  const [overview, setOverview] = useState<Overview | null>(null)
  const [forecast, setForecast] = useState<Forecast | null>(null)
  const [actions, setActions] = useState<Actions | null>(null)
  const [quality, setQuality] = useState<DataQuality | null>(null)
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const topRef = useRef<HTMLDivElement>(null)

  const writeUrl = useCallback((s: SectionKey, p: Preset) => {
    window.history.replaceState(null, '', `?period=${p}#${s}`)
  }, [])

  // Read the section and period from the URL (dashboard links preserve the selected period).
  useEffect(() => {
    try {
      const user = JSON.parse(localStorage.getItem('cc_user') || 'null') as { role?: string } | null
      setAuthorized(user?.role === 'ADMIN')
    } catch { setAuthorized(false) }
    const applyUrl = () => {
      const raw = window.location.hash.slice(1)
      const key = LEGACY[raw] ?? raw
      if (isSection(key)) setSection(key)
      const p = new URLSearchParams(window.location.search).get('period')
      if (isPreset(p) && p !== 'custom') { setPreset(p); setRange(presetRange(p)) }
    }
    applyUrl()
    window.addEventListener('hashchange', applyUrl)
    return () => window.removeEventListener('hashchange', applyUrl)
  }, [])

  const navigate = useCallback((key: string, period?: BriefingPeriod) => {
    const target = LEGACY[key] ?? key
    if (!isSection(target)) return
    setSection(target)
    let p = preset
    if (period) { p = period; setPreset(period); setRange(presetRange(period)) }
    writeUrl(target, p)
    // The admin layout scrolls inside <main>, not the window: scroll the
    // workspace itself into view so the new section never starts hidden.
    topRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }, [preset, writeUrl])

  const choosePreset = (p: Preset) => {
    setPreset(p)
    if (p !== 'custom') setRange(presetRange(p))
    writeUrl(section, p)
  }

  const run = useCallback(async <T,>(key: string, load: () => Promise<T>, set: (v: T) => void) => {
    setLoading(prev => ({ ...prev, [key]: true }))
    setErrors(prev => ({ ...prev, [key]: '' }))
    try { set(await load()) } catch (e) { setErrors(prev => ({ ...prev, [key]: e instanceof Error ? e.message : 'Unable to load' })) }
    finally { setLoading(prev => ({ ...prev, [key]: false })) }
  }, [])

  const query = useMemo(() => `startDate=${range.startDate}&endDate=${range.endDate}${doctorId ? `&doctorId=${doctorId}` : ''}`, [range, doctorId])
  const doctorQuery = doctorId ? `?doctorId=${doctorId}` : ''
  const loadOverview = useCallback(() => run('overview', () => piFetch<Overview>(`/practice-intelligence/overview?${query}`), setOverview), [run, query])
  const loadForecast = useCallback(() => run('forecast', () => piFetch<Forecast>(`/practice-intelligence/forecast${doctorQuery}`), setForecast), [run, doctorQuery])
  const loadActions = useCallback(() => run('actions', () => piFetch<Actions>(`/practice-intelligence/actions${doctorQuery}`), setActions), [run, doctorQuery])
  const loadQuality = useCallback(() => run('quality', () => piFetch<DataQuality>('/practice-intelligence/data-quality'), setQuality), [run])

  const needsOverview = ['performance', 'scheduling', 'production', 'forecasts'].includes(section)
  useEffect(() => {
    if (!authorized) return
    piFetch<{ doctors: Doctor[] }>('/practice-intelligence/doctors').then(r => setDoctors(r.doctors)).catch(() => {})
  }, [authorized])
  useEffect(() => { setOverview(null) }, [query])
  useEffect(() => { if (authorized && needsOverview && !overview && !loading.overview && !errors.overview) void loadOverview() }, [authorized, needsOverview, overview, loading.overview, errors.overview, loadOverview])
  useEffect(() => { setForecast(null); setActions(null); setErrors(prev => ({ ...prev, forecast: '', actions: '' })) }, [doctorId])
  useEffect(() => {
    if (!authorized) return
    if (section === 'forecasts' && !forecast && !loading.forecast && !errors.forecast) void loadForecast()
    if ((section === 'actions' || section === 'scheduling') && !actions && !loading.actions && !errors.actions) void loadActions()
    if (section === 'data-quality' && !quality && !loading.quality && !errors.quality) void loadQuality()
  }, [authorized, section, forecast, actions, quality, loading, errors, loadForecast, loadActions, loadQuality])

  const [refreshKey, setRefreshKey] = useState(0)
  function refresh() {
    setErrors({})
    if (needsOverview) void loadOverview()
    if (section === 'forecasts') void loadForecast()
    if (section === 'actions' || section === 'scheduling') void loadActions()
    if (section === 'data-quality') void loadQuality()
    setRefreshKey(k => k + 1)
  }

  if (authorized === null) return <div className="p-6"><Skeleton className="h-40" /></div>
  if (!authorized) {
    return (
      <main className="p-6">
        <h1 className="text-xl font-bold text-gray-900 dark:text-white">AI Practice Intelligence</h1>
        <p className="mt-2 text-sm text-gray-600 dark:text-white/70">Administrator access is required. Assigned tasks are under <Link href="/practice-intelligence/my-assignments" className="font-semibold text-cyan-700">My assignments</Link>.</p>
      </main>
    )
  }

  const busy = Boolean(loading.overview || loading.forecast || loading.actions || loading.quality)
  const tabError = section === 'forecasts' ? errors.forecast || errors.overview
    : section === 'actions' ? errors.actions
      : section === 'scheduling' ? errors.actions || errors.overview
        : section === 'data-quality' ? errors.quality
          : needsOverview ? errors.overview : ''
  const current = ALL_SECTIONS.find(s => s.key === section)!
  const activeGroup = current.group
  const usesRange = ['performance', 'scheduling', 'production', 'dentists', 'financial', 'growth', 'experience'].includes(section)
  const usesDoctor = ['performance', 'scheduling', 'production', 'forecasts', 'actions'].includes(section)
  const briefingPeriod: BriefingPeriod = (BRIEFING as string[]).includes(preset) ? preset as BriefingPeriod : 'week'
  const scope = section === 'briefing' ? 'Kampala time' : section === 'impact' ? `Report month ${impactMonth}`
    : section === 'data-quality' ? 'Last 30 and next 30 days' : section === 'forecasts' || section === 'actions' ? 'Next 7–14 days, from 12 weeks of history'
      : section === 'goals' || section === 'advisor' ? '' : `${range.startDate} → ${range.endDate}`

  return (
    <div ref={topRef} className="mx-auto max-w-[1600px] scroll-mt-4 space-y-4 px-1 py-2 sm:px-3">
      <header className="relative overflow-hidden rounded-3xl border border-gray-100 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-white/[0.04] sm:p-5">
        <div className="pointer-events-none absolute -right-24 -top-24 h-56 w-56 rounded-full bg-gradient-to-br from-cyan-300/30 to-indigo-400/20 blur-3xl dark:from-cyan-400/15 dark:to-indigo-500/10" aria-hidden />
        <div className="relative flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="pi-orb h-10 w-10 shrink-0" aria-hidden />
            <div className="min-w-0">
              <h1 className="text-lg font-extrabold tracking-tight text-gray-900 sm:text-xl dark:text-white">AI Practice Intelligence</h1>
              <p className="mt-0.5 truncate text-xs text-gray-500 dark:text-slate-400">{current.label}{scope ? ` · ${scope}` : ''}</p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/practice-intelligence/reviews" className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:border-cyan-300 dark:border-white/10 dark:text-slate-200"><ClipboardCheck size={13} aria-hidden />Reviews</Link>
            <Link href="/practice-intelligence/my-assignments" className="inline-flex items-center gap-1.5 rounded-full border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-700 hover:border-cyan-300 dark:border-white/10 dark:text-slate-200"><ListChecks size={13} aria-hidden />My assignments</Link>
            <button type="button" onClick={refresh} disabled={busy} className="inline-flex items-center gap-1.5 rounded-full bg-[#1A237E] px-3 py-1.5 text-xs font-semibold text-white shadow-sm disabled:opacity-70 dark:bg-cyan-400 dark:text-[#06122b]">
              <RefreshCw size={13} className={cn(busy && 'motion-safe:animate-spin')} aria-hidden />Refresh
            </button>
          </div>
        </div>
        {(usesRange || usesDoctor) && (
          <div className="relative mt-4 flex flex-wrap items-end gap-2">
            {usesRange && (
              <label className="text-[11px] font-medium text-gray-500 dark:text-slate-400">Period
                <select value={preset} onChange={e => choosePreset(e.target.value as Preset)}
                  className="mt-0.5 block rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-xs font-semibold text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-white">
                  {PRESETS.map(p => <option key={p.key} value={p.key}>{p.label}</option>)}
                </select>
              </label>
            )}
            {preset === 'custom' && usesRange && (
              <>
                <label className="text-[11px] font-medium text-gray-500 dark:text-slate-400">From<input type="date" value={range.startDate} max={range.endDate} onChange={e => e.target.value && setRange(r => ({ ...r, startDate: e.target.value }))} className="mt-0.5 block rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-white" /></label>
                <label className="text-[11px] font-medium text-gray-500 dark:text-slate-400">To<input type="date" value={range.endDate} min={range.startDate} onChange={e => e.target.value && setRange(r => ({ ...r, endDate: e.target.value }))} className="mt-0.5 block rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-white" /></label>
              </>
            )}
            {usesDoctor && (
              <label className="text-[11px] font-medium text-gray-500 dark:text-slate-400">Dentist
                <select value={doctorId} onChange={e => setDoctorId(e.target.value)}
                  className="mt-0.5 block rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-xs font-semibold text-gray-800 dark:border-white/10 dark:bg-white/5 dark:text-white">
                  <option value="">All dentists</option>
                  {doctors.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
                </select>
              </label>
            )}
          </div>
        )}
      </header>

      {/* Sticky within the scrolling <main>: opaque, above content, never covering it. */}
      <nav aria-label="Practice Intelligence sections" className="sticky top-0 z-20 -mx-1 space-y-2 bg-clinic-bg/90 px-1 py-2 backdrop-blur-md dark:bg-[#06122b]/85 sm:-mx-3 sm:px-3">
        <div className="-mx-3 overflow-x-auto px-3 sm:mx-0 sm:px-0">
          <div className="flex min-w-max gap-1 rounded-2xl border border-gray-100 bg-white p-1 shadow-sm dark:border-white/10 dark:bg-white/5">
            {GROUPS.map(g => (
              <button key={g.key} type="button" data-sarah={`pi-group-${g.key}`} aria-current={activeGroup === g.key ? 'true' : undefined} onClick={() => navigate(g.sections[0].key)}
                className={cn('rounded-xl px-3.5 py-2 text-xs font-bold transition',
                  activeGroup === g.key ? 'bg-[#1A237E] text-white shadow-sm' : 'text-gray-600 hover:bg-gray-100 dark:text-white/70 dark:hover:bg-white/10')}>
                {g.label}
              </button>
            ))}
          </div>
        </div>
        <div className="-mx-3 overflow-x-auto px-3 sm:mx-0 sm:px-0" role="tablist" aria-label={`${GROUPS.find(g => g.key === activeGroup)?.label} sections`}>
          <div className="flex min-w-max gap-1.5">
            {GROUPS.find(g => g.key === activeGroup)!.sections.map(s => (
              <button key={s.key} type="button" role="tab" data-sarah={`pi-section-${s.key}`} aria-selected={section === s.key} onClick={() => navigate(s.key)}
                className={cn('flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-semibold transition',
                  section === s.key ? 'border-cyan-300 bg-cyan-50 text-cyan-900 dark:border-cyan-400/40 dark:bg-cyan-400/10 dark:text-cyan-100' : 'border-gray-200 bg-white text-gray-600 hover:border-cyan-200 dark:border-white/10 dark:bg-white/5 dark:text-white/70')}>
                <s.icon size={13} aria-hidden />{s.label}
              </button>
            ))}
          </div>
        </div>
      </nav>

      {tabError && <ErrorNote message={tabError} onRetry={refresh} />}

      <main key={`${section}-${refreshKey}`} className="scroll-mt-28">
        {section === 'briefing' && <BriefingTab period={briefingPeriod} onPeriodChange={p => choosePreset(p)} onOpen={navigate} />}
        {section === 'performance' && (overview ? <OverviewTab data={overview} onNavigate={navigate} /> : !errors.overview && <LoadingGrid />)}
        {section === 'scheduling' && (
          <div className="space-y-4">
            <div className="flex items-start gap-2 rounded-2xl border border-cyan-100 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-white/5">
              <Sparkles size={18} className="mt-0.5 shrink-0 text-cyan-600" aria-hidden />
              <div className="text-xs text-gray-700 dark:text-white/80">
                <p className="text-sm font-bold text-gray-900 dark:text-white">Smart Scheduling and Patient Finder</p>
                <p className="mt-0.5">Available time comes from each dentist’s schedule after breaks, absences and current appointments. Suggested patients come from accepted treatments ready to book, the waitlist, missed appointments not yet rebooked, agreed follow-ups and patients due for a routine dental check-up. Patients with a future follow-up date, a declined treatment or an existing appointment are excluded. Authorized staff decide every patient contact and booking.</p>
                <p className="mt-1 text-gray-500 dark:text-white/60">Smart Scheduling finds the right time and suitable patients. Action Centre is where recommendations are assigned, completed and measured.</p>
              </div>
            </div>
            {actions && (
              <div className="grid gap-3 rounded-2xl border border-gray-200 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-white/5 sm:grid-cols-3">
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Appointments to confirm</p>
                  <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-white">{actions.actions.filter(a => a.type === 'SEND_REMINDER').length}</p>
                </div>
                <div>
                  <p className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">Appointments to reschedule</p>
                  <p className="mt-1 text-2xl font-bold text-gray-900 dark:text-white">{actions.actions.filter(a => a.type === 'RESCHEDULE_APPOINTMENT').length}</p>
                </div>
                <div className="flex items-end sm:justify-end">
                  <button type="button" onClick={() => navigate('actions')} className="rounded-xl bg-[#1A237E] px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-[#151c68]">Open Action Centre</button>
                </div>
                <p className="sm:col-span-3 text-[11px] text-gray-500">These figures use the same live recommendations as Action Centre, so they cannot disagree between the two pages.</p>
              </div>
            )}
            {overview && <CapacityTab data={overview} onNavigate={navigate} />}
          </div>
        )}
        {section === 'production' && (overview ? <ProductionTab data={overview} reload={() => void loadOverview()} /> : !errors.overview && <LoadingGrid />)}
        {section === 'forecasts' && (forecast && overview ? <ForecastTab forecast={forecast} overview={overview} onNavigate={navigate} /> : !errors.forecast && <LoadingGrid />)}
        {section === 'actions' && (actions ? <ActionCentreTab data={actions} reload={() => void loadActions()} /> : !errors.actions && <LoadingGrid />)}
        {section === 'data-quality' && (quality ? <DataQualityTab data={quality} reload={() => { void loadQuality(); setOverview(null) }} /> : !errors.quality && <LoadingGrid />)}
        {section === 'dentists' && <DentistsTab range={range} />}
        {section === 'financial' && <FinancialTab range={range} />}
        {section === 'growth' && <GrowthTab range={range} onOpen={navigate} />}
        {section === 'experience' && <ExperienceTab range={range} />}
        {section === 'impact' && <ImpactTab month={impactMonth} onMonthChange={setImpactMonth} />}
        {section === 'advisor' && <AdvisorTab onOpen={navigate} />}
        {section === 'goals' && <GoalsTab onChanged={() => setOverview(null)} />}
      </main>
    </div>
  )
}

function LoadingGrid() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>
      <Skeleton className="h-72" />
    </div>
  )
}

