'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  BarChart3, BrainCircuit, CalendarRange, ClipboardCheck, ListChecks, RefreshCw, ShieldCheck, Stethoscope, Wand2,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Actions, DataQuality, Doctor, Forecast, Overview } from '@/components/practice-intelligence/types'
import { ErrorNote, Skeleton, piFetch } from '@/components/practice-intelligence/ui'
import OverviewTab from '@/components/practice-intelligence/OverviewTab'
import CapacityTab from '@/components/practice-intelligence/CapacityTab'
import ProductionTab from '@/components/practice-intelligence/ProductionTab'
import ForecastTab from '@/components/practice-intelligence/ForecastTab'
import ActionCentreTab from '@/components/practice-intelligence/ActionCentreTab'
import DataQualityTab from '@/components/practice-intelligence/DataQualityTab'

/**
 * AI Practice Intelligence: descriptive, diagnostic, predictive and
 * prescriptive views of clinic performance. Figures are deterministic
 * database calculations; the Action Centre only proposes work for staff.
 */
const TABS = [
  { key: 'overview', label: 'Overview', icon: BarChart3 },
  { key: 'capacity', label: 'Capacity & Scheduling', icon: CalendarRange },
  { key: 'production', label: 'Clinical Production', icon: Stethoscope },
  { key: 'forecasts', label: 'Forecasts & Insights', icon: BrainCircuit },
  { key: 'actions', label: 'Action Centre', icon: Wand2 },
  { key: 'data-quality', label: 'Data Quality', icon: ShieldCheck },
] as const
type TabKey = typeof TABS[number]['key']

type Preset = 'this-week' | 'last-week' | 'last-30' | 'this-month' | 'custom'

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
  if (preset === 'this-week') return { startDate: monday, endDate: addDays(monday, 6) }
  if (preset === 'last-week') return { startDate: addDays(monday, -7), endDate: addDays(monday, -1) }
  if (preset === 'this-month') {
    const next = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 1)).toISOString().slice(0, 10)
    return { startDate: today.slice(0, 8) + '01', endDate: addDays(next, -1) }
  }
  return { startDate: addDays(today, -29), endDate: today }
}

export default function PracticeIntelligencePage() {
  const [authorized, setAuthorized] = useState<boolean | null>(null)
  const [tab, setTab] = useState<TabKey>('overview')
  const [preset, setPreset] = useState<Preset>('this-week')
  const [range, setRange] = useState(() => presetRange('this-week'))
  const [doctorId, setDoctorId] = useState('')
  const [doctors, setDoctors] = useState<Doctor[]>([])
  const [overview, setOverview] = useState<Overview | null>(null)
  const [forecast, setForecast] = useState<Forecast | null>(null)
  const [actions, setActions] = useState<Actions | null>(null)
  const [quality, setQuality] = useState<DataQuality | null>(null)
  const [loading, setLoading] = useState<Record<string, boolean>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})

  useEffect(() => {
    try {
      const user = JSON.parse(localStorage.getItem('cc_user') || 'null') as { role?: string } | null
      setAuthorized(user?.role === 'ADMIN')
    } catch { setAuthorized(false) }
    const hash = window.location.hash.slice(1) as TabKey
    if (TABS.some(t => t.key === hash)) setTab(hash)
  }, [])

  const navigate = useCallback((key: string) => {
    if (!TABS.some(t => t.key === key)) return
    setTab(key as TabKey)
    window.history.replaceState(null, '', `#${key}`)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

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

  useEffect(() => {
    if (!authorized) return
    piFetch<{ doctors: Doctor[] }>('/practice-intelligence/doctors').then(r => setDoctors(r.doctors)).catch(() => {})
  }, [authorized])
  useEffect(() => { if (authorized) void loadOverview() }, [authorized, loadOverview])
  useEffect(() => { setForecast(null); setActions(null); setErrors(prev => ({ ...prev, forecast: '', actions: '' })) }, [doctorId])
  useEffect(() => {
    if (!authorized) return
    if (tab === 'forecasts' && !forecast && !loading.forecast && !errors.forecast) void loadForecast()
    if (tab === 'actions' && !actions && !loading.actions && !errors.actions) void loadActions()
    if (tab === 'data-quality' && !quality && !loading.quality && !errors.quality) void loadQuality()
  }, [authorized, tab, forecast, actions, quality, loading, errors, loadForecast, loadActions, loadQuality])

  function refresh() {
    void loadOverview()
    if (tab === 'forecasts') void loadForecast()
    if (tab === 'actions') void loadActions()
    if (tab === 'data-quality') void loadQuality()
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
  const tabError = tab === 'forecasts' ? errors.forecast || errors.overview : tab === 'actions' ? errors.actions : tab === 'data-quality' ? errors.quality : errors.overview
  const usesRange = tab === 'overview' || tab === 'capacity' || tab === 'production'

  return (
    <div className="mx-auto max-w-[1500px] space-y-4 px-3 py-4 sm:px-5">
      <header className="overflow-hidden rounded-2xl p-4 text-white shadow-sm sm:p-5" style={{ background: 'linear-gradient(135deg,#0c1e50,#1A237E 45%,#29ABE2)' }}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-lg font-bold text-white sm:text-xl dark:text-white"><BrainCircuit size={20} className="text-white" aria-hidden />AI Practice Intelligence</h1>
            <p className="mt-0.5 text-xs text-white/85">What happened, why, what is likely next, and what to do about it.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/practice-intelligence/reviews" className="inline-flex items-center gap-1.5 rounded-lg bg-white/15 px-3 py-1.5 text-xs font-semibold hover:bg-white/25"><ClipboardCheck size={13} aria-hidden />Reviews</Link>
            <Link href="/practice-intelligence/my-assignments" className="inline-flex items-center gap-1.5 rounded-lg bg-white/15 px-3 py-1.5 text-xs font-semibold hover:bg-white/25"><ListChecks size={13} aria-hidden />My assignments</Link>
            <button type="button" onClick={refresh} disabled={busy} className="inline-flex items-center gap-1.5 rounded-lg bg-white px-3 py-1.5 text-xs font-semibold text-[#1A237E] disabled:opacity-70">
              <RefreshCw size={13} className={cn(busy && 'animate-spin')} aria-hidden />Refresh
            </button>
          </div>
        </div>
        <div className="mt-4 flex flex-wrap items-end gap-2">
          <label className="text-[11px] text-white/85">Period
            <select value={preset} disabled={!usesRange}
              onChange={e => { const p = e.target.value as Preset; setPreset(p); if (p !== 'custom') setRange(presetRange(p)) }}
              className="select-on-dark mt-0.5 block rounded-lg border-0 bg-white/15 px-2 py-1.5 text-xs font-semibold text-white disabled:opacity-60 [&>option]:text-gray-900">
              <option value="this-week">This week</option>
              <option value="last-week">Last week</option>
              <option value="this-month">This month</option>
              <option value="last-30">Last 30 days</option>
              <option value="custom">Custom (up to 92 days)</option>
            </select>
          </label>
          {preset === 'custom' && usesRange && (
            <>
              <label className="text-[11px] text-white/85">From<input type="date" value={range.startDate} max={range.endDate} onChange={e => e.target.value && setRange(r => ({ ...r, startDate: e.target.value }))} className="mt-0.5 block rounded-lg border-0 bg-white/15 px-2 py-1 text-xs text-white" /></label>
              <label className="text-[11px] text-white/85">To<input type="date" value={range.endDate} min={range.startDate} onChange={e => e.target.value && setRange(r => ({ ...r, endDate: e.target.value }))} className="mt-0.5 block rounded-lg border-0 bg-white/15 px-2 py-1 text-xs text-white" /></label>
            </>
          )}
          <label className="text-[11px] text-white/85">Dentist
            <select value={doctorId} onChange={e => setDoctorId(e.target.value)} disabled={tab === 'data-quality'}
              className="select-on-dark mt-0.5 block rounded-lg border-0 bg-white/15 px-2 py-1.5 text-xs font-semibold text-white disabled:opacity-60 [&>option]:text-gray-900">
              <option value="">All dentists</option>
              {doctors.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <span className="pb-1.5 text-[11px] text-white/70">
            {usesRange ? `${range.startDate} → ${range.endDate}` : tab === 'data-quality' ? 'Last 30 and next 30 days' : 'Next 7–14 days, from 12 weeks of history'}
          </span>
        </div>
      </header>

      <nav className="-mx-3 overflow-x-auto px-3 sm:mx-0 sm:px-0" aria-label="Practice Intelligence sections">
        <div className="flex min-w-max gap-1 rounded-2xl border border-gray-100 bg-white p-1 shadow-sm dark:border-white/10 dark:bg-white/5" role="tablist">
          {TABS.map(t => (
            <button key={t.key} type="button" role="tab" aria-selected={tab === t.key} onClick={() => navigate(t.key)}
              className={cn('flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition',
                tab === t.key ? 'bg-[#1A237E] text-white shadow-sm' : 'text-gray-600 hover:bg-gray-100 dark:text-white/70 dark:hover:bg-white/10')}>
              <t.icon size={14} aria-hidden />{t.label}
            </button>
          ))}
        </div>
      </nav>

      {tabError && <ErrorNote message={tabError} onRetry={refresh} />}

      <main>
        {tab === 'overview' && (overview ? <OverviewTab data={overview} onNavigate={navigate} /> : !errors.overview && <LoadingGrid />)}
        {tab === 'capacity' && (overview ? <CapacityTab data={overview} onNavigate={navigate} /> : !errors.overview && <LoadingGrid />)}
        {tab === 'production' && (overview ? <ProductionTab data={overview} reload={() => void loadOverview()} /> : !errors.overview && <LoadingGrid />)}
        {tab === 'forecasts' && (forecast && overview ? <ForecastTab forecast={forecast} overview={overview} onNavigate={navigate} /> : !errors.forecast && <LoadingGrid />)}
        {tab === 'actions' && (actions ? <ActionCentreTab data={actions} reload={() => void loadActions()} /> : !errors.actions && <LoadingGrid />)}
        {tab === 'data-quality' && (quality ? <DataQualityTab data={quality} reload={() => { void loadQuality(); void loadOverview() }} /> : !errors.quality && <LoadingGrid />)}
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
