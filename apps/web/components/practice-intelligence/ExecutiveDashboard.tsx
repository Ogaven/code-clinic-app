'use client'

import { useState, type ReactNode } from 'react'
import { Bar, BarChart, Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis, CartesianGrid } from 'recharts'
import {
  ArrowRight, CalendarCheck, CalendarClock, Clock, Gauge, HandCoins, HeartHandshake, Hourglass, Info, ListChecks, RefreshCw, Sparkles,
  Stethoscope, Target, UserCheck, Users, Wallet, type LucideIcon,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { openSarah } from '@/lib/notifications'
import { BRIEFING_PERIODS } from './ExecutiveBriefing'
import type { Briefing, BriefingPeriod } from './types'
import { compactUgx, ugx } from './ui'

/**
 * Inside the Practice Intelligence workspace the large signature banner is
 * replaced by a compact briefing card, followed by an executive analytics
 * dashboard. The full banner remains only on the main Overview dashboard.
 * Every figure comes from the deterministic /briefing endpoint.
 */
type Open = (section: string, period?: BriefingPeriod) => void

// Nearest half hour, exactly as the briefing narrative and notifications round it.
const hrs = (m: number) => { const h = Math.round(m / 30) / 2; return `${h % 1 === 0 ? h.toFixed(0) : h.toFixed(1)} h` }
const n = (v: number) => v.toLocaleString('en-US')

function formatRange(b: Briefing) {
  const f = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
  return b.startDate === b.endDate ? f(b.startDate) : `${f(b.startDate)} – ${f(b.endDate)}`
}

export function CompactBriefingCard({ data, period, loading, onPeriodChange, onRefresh }: {
  data: Briefing | null; period: BriefingPeriod; loading: boolean; onPeriodChange: (p: BriefingPeriod) => void; onRefresh: () => void
}) {
  const [more, setMore] = useState(false)
  const pct = data?.hero.percentOfGoal ?? null
  const gap = data?.hero.gapUGX ?? null
  const treatmentValueIncomplete = data?.hero.kind === 'production' && data.production.status === 'INCOMPLETE'
  return (
    <section aria-label="Briefing" className="pi-hero relative overflow-hidden rounded-3xl p-4 text-white shadow-[0_14px_40px_-22px_rgba(7,15,51,0.8)] ring-1 ring-white/10 sm:p-5">
      <div className="pointer-events-none absolute -right-16 -top-20 h-52 w-52 rounded-full bg-cyan-300/20 blur-3xl" aria-hidden />
      <div className="relative flex flex-wrap items-center gap-2">
        <span className="pi-orb h-7 w-7 shrink-0" aria-hidden />
        <p className="text-[11px] font-bold uppercase tracking-[0.16em] text-cyan-200">Briefing{data ? ` · ${formatRange(data)}` : ''}</p>
        <div className="ml-auto flex items-center gap-1.5">
          <button type="button" onClick={() => openSarah({ prompt: `How is my business performing ${period === 'week' ? 'this week' : period === 'month' ? 'this month' : period}?` })}
            className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2.5 py-1 text-[11px] font-semibold ring-1 ring-white/15 hover:bg-white/20"><Sparkles size={12} />Ask Sarah</button>
          <button type="button" onClick={onRefresh} disabled={loading} aria-label="Refresh briefing" className="grid h-7 w-7 place-items-center rounded-full bg-white/10 ring-1 ring-white/15 hover:bg-white/20 disabled:opacity-60"><RefreshCw size={12} className={cn(loading && 'motion-safe:animate-spin')} /></button>
        </div>
      </div>
      <div role="tablist" aria-label="Briefing period" className="relative -mx-1 mt-3 flex gap-1 overflow-x-auto px-1 [scrollbar-width:none]">
        {BRIEFING_PERIODS.map(p => (
          <button key={p.key} type="button" role="tab" aria-selected={period === p.key} onClick={() => onPeriodChange(p.key)}
            className={cn('shrink-0 rounded-full px-3 py-1 text-xs font-semibold transition', period === p.key ? 'bg-white text-[#13206b] shadow' : 'bg-white/10 text-white/85 ring-1 ring-white/15 hover:bg-white/20')}>{p.label}</button>
        ))}
      </div>
      {!data ? (
        <div className="relative mt-4 space-y-2" aria-busy="true"><div className="h-6 w-2/3 rounded-lg bg-white/15 motion-safe:animate-pulse" /><div className="h-4 w-full rounded bg-white/10 motion-safe:animate-pulse" /></div>
      ) : (
        <div className="relative mt-3 grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(220px,300px)] lg:items-end">
          <div className="min-w-0">
            <h2 className="text-lg font-extrabold leading-tight tracking-tight text-white sm:text-xl dark:text-white">{data.headline}</h2>
            <p className={cn('mt-1.5 text-[13.5px] leading-relaxed text-white/90', !more && 'line-clamp-3')}>{data.narrative.join(' ')}</p>
            {data.narrative.join(' ').length > 220 && <button type="button" onClick={() => setMore(v => !v)} className="mt-1 text-[11px] font-semibold text-cyan-200 hover:text-white">{more ? 'Show less' : 'Read full briefing'}</button>}
          </div>
          <div className="rounded-2xl bg-white/[0.08] p-3 ring-1 ring-white/15">
            <p className="text-[10.5px] font-bold uppercase tracking-[0.12em] text-cyan-200">{data.hero.label}</p>
            <p className="mt-0.5 text-[26px] font-black leading-none tabular-nums">{treatmentValueIncomplete && data.production.approvedUGX === 0 ? 'Awaiting treatment details' : <><span className="mr-1 text-sm font-bold text-white/70">UGX</span>{n(Math.round(data.hero.valueUGX))}</>}</p>
            {data.hero.goalUGX && !treatmentValueIncomplete ? (
              <>
                <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/15"><div className={cn('h-full rounded-full', (pct ?? 0) >= 100 ? 'bg-gradient-to-r from-emerald-300 to-lime-300' : 'bg-gradient-to-r from-cyan-300 to-sky-200')} style={{ width: `${Math.min(100, Math.max(2, pct ?? 0))}%` }} /></div>
                <p className="mt-1 flex justify-between text-[11px] text-white/80"><span>{pct ?? 0}% of {ugx(data.hero.goalUGX)}</span><span className={cn('font-semibold', gap !== null && gap > 0 ? 'text-amber-200' : 'text-emerald-200')}>{gap === null ? '' : gap > 0 ? `${compactUgx(gap)} ${data.hero.kind === 'scheduled' ? 'more to book' : 'to go'}` : `${compactUgx(-gap)} above`}</span></p>
              </>
            ) : <p className="mt-1 text-[11px] text-white/70">{treatmentValueIncomplete ? `${data.production.approvedUGX > 0 ? 'Recorded so far. ' : ''}Goal progress will be available after ${data.production.pendingCount + data.production.completedVisitsWithoutEntry} treatment record${data.production.pendingCount + data.production.completedVisitsWithoutEntry === 1 ? '' : 's'} ${data.production.pendingCount + data.production.completedVisitsWithoutEntry === 1 ? 'is' : 'are'} completed.` : 'No goal set for this period'}</p>}
          </div>
        </div>
      )}
    </section>
  )
}

// ── KPI cards ────────────────────────────────────────────────────────────

function KpiCard({ label, value, sub, icon: Icon, gradient, badge, progress, onClick }: {
  label: string; value: string; sub: ReactNode; icon: LucideIcon; gradient: string
  badge?: { text: string; tone: 'warn' | 'good' | 'muted' }; progress?: number | null; onClick?: () => void
}) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag type={onClick ? 'button' : undefined} onClick={onClick}
      className={cn('group relative flex min-w-0 flex-col items-stretch justify-start overflow-hidden rounded-2xl border border-gray-100 bg-white p-4 text-left shadow-sm transition dark:border-white/10 dark:bg-white/[0.04]', onClick && 'hover:-translate-y-0.5 hover:shadow-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400')}>
      <div className={cn('pointer-events-none absolute -right-8 -top-8 h-24 w-24 rounded-full bg-gradient-to-br opacity-[0.13] blur-xl dark:opacity-25', gradient)} aria-hidden />
      <div className="flex items-start justify-between gap-2">
        <p className="text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">{label}</p>
        <span className={cn('grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br text-white shadow-sm', gradient)}><Icon size={17} aria-hidden /></span>
      </div>
      <p className={cn('mt-1 font-black tabular-nums leading-none tracking-tight text-gray-900 dark:text-white', value.length > 9 ? 'text-2xl' : 'text-[30px]')}>{value}</p>
      {progress !== undefined && progress !== null && (
        <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-gray-100 dark:bg-white/10"><div className={cn('h-full rounded-full bg-gradient-to-r', gradient)} style={{ width: `${Math.min(100, Math.max(2, progress))}%` }} /></div>
      )}
      <div className="mt-1.5 text-[11.5px] leading-snug text-gray-500 dark:text-slate-400">{sub}</div>
      {badge && <span className={cn('mt-2 inline-block rounded-full px-2 py-0.5 text-[10px] font-bold', badge.tone === 'warn' ? 'bg-amber-100 text-amber-800 dark:bg-amber-400/15 dark:text-amber-200' : badge.tone === 'good' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-400/15 dark:text-emerald-200' : 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-slate-300')}>{badge.text}</span>}
    </Tag>
  )
}

const PRODUCTION_BADGE: Record<string, { text: string; tone: 'warn' | 'good' | 'muted' } | undefined> = {
  INCOMPLETE: { text: 'Records incomplete', tone: 'warn' },
  ZERO: { text: 'Genuine zero: all visits recorded', tone: 'muted' },
  NOT_YET: { text: 'No completed visits yet', tone: 'muted' },
  RECORDED: { text: 'All completed visits recorded', tone: 'good' },
}

function ChartCard({ title, icon: Icon, children, className, action }: { title: string; icon: LucideIcon; children: ReactNode; className?: string; action?: ReactNode }) {
  return (
    <section className={cn('min-w-0 rounded-2xl border border-gray-100 bg-white p-4 shadow-sm dark:border-white/10 dark:bg-white/[0.04]', className)}>
      <header className="mb-3 flex items-center gap-2">
        <span className="grid h-7 w-7 place-items-center rounded-lg bg-[#1A237E]/[0.08] text-[#1A237E] dark:bg-cyan-400/15 dark:text-cyan-200"><Icon size={15} /></span>
        <h3 className="text-sm font-extrabold tracking-tight text-gray-900 dark:text-white">{title}</h3>
        {action && <div className="ml-auto">{action}</div>}
      </header>
      {children}
    </section>
  )
}

function Segmented({ parts }: { parts: Array<{ label: string; value: number; className: string }> }) {
  const total = parts.reduce((s, p) => s + Math.max(0, p.value), 0) || 1
  return (
    <div>
      <div className="flex h-4 overflow-hidden rounded-full bg-gray-100 dark:bg-white/10">
        {parts.map(p => p.value > 0 && <div key={p.label} className={p.className} style={{ width: `${(p.value / total) * 100}%` }} title={`${p.label}: ${ugx(p.value)}`} />)}
      </div>
      <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11.5px] text-gray-600 dark:text-slate-300">
        {parts.map(p => <li key={p.label} className="flex items-center gap-1.5"><span className={cn('h-2.5 w-2.5 rounded-full', p.className)} />{p.label} <span className="font-semibold tabular-nums text-gray-900 dark:text-white">{ugx(p.value)}</span></li>)}
      </ul>
    </div>
  )
}

const tooltipStyle = { fontSize: 12, borderRadius: 12, border: '1px solid #e5e7eb' }

export function ExecutiveAnalytics({ data, onOpen }: { data: Briefing; onOpen: Open }) {
  const b = data
  const period = b.period
  const future = b.timeframe === 'future'
  const past = b.timeframe === 'past'
  const appts = b.patients.appointments ?? b.patients.booked
  const denominator = b.attendance.denominator ?? b.attendance.attended + b.attendance.noShows
  const open = past ? b.capacity.unusedMinutes : b.capacity.freeMinutesRemaining
  const booked = Math.max(0, b.capacity.availableMinutes - b.capacity.unusedMinutes)
  const goal = b.goal.businessUGX
  const incomplete = b.production.status === 'INCOMPLETE'
  const sessionsFinished = period === 'today' && b.capacity.sessionsFinished
  const go = (s: string) => () => onOpen(s, period)

  const timeData = [
    { name: 'Booked', value: booked, color: '#1A237E' },
    { name: past ? 'Unbooked' : 'Open', value: b.capacity.unusedMinutes, color: '#29ABE2' },
    { name: 'Unavailable', value: b.capacity.lostToAbsenceMinutes, color: '#F59E0B' },
  ].filter(d => d.value > 0)
  const sourceData = [
    { name: 'Linked treatment plans', value: b.scheduled.planLinkedUGX, color: '#7C3AED' },
    { name: 'Standard service fees', value: b.scheduled.standardFeeUGX, color: '#22D3EE' },
  ].filter(d => d.value > 0)
  const pipeline = [
    { name: 'Accepted, not booked', count: b.unscheduled.acceptedCount, value: b.unscheduled.acceptedUGX, fill: '#10B981' },
    { name: 'Awaiting decision', count: b.unscheduled.plannedCount, value: b.unscheduled.plannedUGX, fill: '#8B5CF6' },
    { name: 'Agreed later date', count: b.unscheduled.onHoldCount, value: 0, fill: '#94A3B8' },
  ]

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
        <KpiCard label="Value of completed treatments" icon={Stethoscope} gradient="from-emerald-400 to-teal-500" onClick={go('production')}
          value={future ? '—' : incomplete && b.production.approvedUGX === 0 ? 'Awaiting details' : compactUgx(b.production.approvedUGX)}
          sub={future ? 'Not delivered yet' : incomplete ? `${b.production.approvedUGX > 0 ? 'Recorded so far · ' : ''}${b.production.completedVisitsWithoutEntry} completed ${b.production.completedVisitsWithoutEntry === 1 ? 'visit needs' : 'visits need'} treatment details` : goal ? `${b.goal.achievedPercent ?? 0}% of ${compactUgx(goal)} goal` : 'Completed and recorded'}
          progress={future || incomplete ? null : b.goal.achievedPercent} badge={future ? undefined : PRODUCTION_BADGE[b.production.status ?? '']} />
        <KpiCard label="Value of booked treatments" icon={CalendarCheck} gradient="from-sky-400 to-blue-600" onClick={go('scheduling')}
          value={compactUgx(b.scheduled.totalUGX)} sub={<>Expected treatment value{b.scheduled.unpricedVisits ? ` · ${b.scheduled.unpricedVisits} unpriced` : ''}</>} />
        <KpiCard label="Goal outlook" icon={Target} gradient="from-indigo-500 to-violet-500" onClick={go('goals')}
          value={incomplete ? 'Waiting for details' : goal ? `${b.goal.projectedPercent ?? 0}%` : '—'}
          sub={incomplete ? 'Complete the listed treatment records before comparing with the goal' : goal ? <>Projected if every booked visit goes ahead ({compactUgx(b.goal.projectedUGX)} of {compactUgx(goal)})</> : 'Set a goal in Business Goals'}
          progress={goal && !incomplete ? b.goal.projectedPercent : null} />
        <KpiCard label="Patients" icon={Users} gradient="from-cyan-400 to-sky-500" onClick={go('performance')}
          value={n(b.patients.booked)} sub={<>{n(appts)} {appts === 1 ? 'appointment' : 'appointments'} · {n(b.patients.newPatients)} new {b.patients.newPatients === 1 ? 'patient' : 'patients'}</>} />
        <KpiCard label="Attendance" icon={UserCheck} gradient="from-teal-400 to-emerald-500" onClick={go('performance')}
          value={b.attendance.ratePercent === null ? '—' : `${b.attendance.ratePercent}%`}
          sub={denominator ? <>{b.attendance.attended} attended of {denominator} resolved visits{b.attendance.unresolved ? ` · ${b.attendance.unresolved} awaiting outcome` : ''}</> : 'No visits resolved yet'}
          progress={b.attendance.ratePercent} />
        <KpiCard label={sessionsFinished ? 'Clinic sessions' : past ? 'Unbooked dentist time' : 'Open dentist time'} icon={Clock} gradient="from-amber-400 to-orange-500" onClick={go('scheduling')}
          value={sessionsFinished ? 'Finished' : hrs(open)} sub={b.capacity.utilisationPercent !== null ? sessionsFinished ? <>{b.capacity.utilisationPercent}% of available dentist time was booked · {hrs(b.capacity.unusedMinutes)} was unbooked</> : <>{b.capacity.utilisationPercent}% of {hrs(b.capacity.availableMinutes)} available is booked</> : 'No schedule data'} />
        <KpiCard label="Ready to schedule" icon={CalendarClock} gradient="from-green-400 to-emerald-600" onClick={go('scheduling')}
          value={n(b.unscheduled.acceptedCount)} sub={<>{n(b.unscheduled.acceptedPatientCount)} unique patients · {compactUgx(b.unscheduled.acceptedUGX)}</>} />
        <KpiCard label="Awaiting decision" icon={Hourglass} gradient="from-violet-500 to-fuchsia-500" onClick={go('actions')}
          value={n(b.unscheduled.plannedCount)} sub={<>{n(b.unscheduled.plannedPatientCount)} unique patients · {compactUgx(b.unscheduled.plannedUGX)}{b.unscheduled.onHoldCount ? ` · ${b.unscheduled.onHoldCount} with agreed later date` : ''}</>} />
        <KpiCard label="Patient satisfaction" icon={HeartHandshake} gradient="from-rose-400 to-pink-500" onClick={go('experience')}
          value={b.satisfaction.averageRating === null ? '—' : `${b.satisfaction.averageRating.toFixed(1)}/5`}
          sub={b.satisfaction.responses ? <>{b.satisfaction.responses} ratings{b.satisfaction.lowRatings ? ` · ${b.satisfaction.lowRatings} at 3 or below` : ''}</> : 'No ratings in this period'} />
        <KpiCard label="Payments received" icon={Wallet} gradient="from-yellow-400 to-amber-500" onClick={go('financial')}
          value={b.collections.recorded ? compactUgx(b.collections.collectedUGX) : 'Not recorded'}
          sub={b.collections.recorded ? <>{compactUgx(b.collections.outstandingUGX)} outstanding on invoices</> : 'Payments are not captured in Code Clinic yet'} />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <ChartCard title="Progress towards the goal" icon={Gauge} className="xl:col-span-2" action={<button type="button" onClick={go('goals')} className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Business Goals →</button>}>
          {goal && incomplete ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-100">
              <p className="font-bold">Goal progress is waiting for complete treatment details</p>
              <p className="mt-1 text-xs">{b.production.completedVisitsWithoutEntry} completed visits still need treatment recorded. The recorded value is shown for reference, but Code Clinic will not declare a shortfall or missed goal until those records are complete.</p>
            </div>
          ) : goal ? (
            <div className="space-y-4">
              <Segmented parts={[
                { label: 'Value of completed treatments', value: b.production.approvedUGX, className: 'bg-gradient-to-r from-emerald-400 to-teal-500' },
                { label: 'Scheduled still ahead', value: b.scheduled.aheadUGX, className: 'bg-gradient-to-r from-sky-300 to-sky-500' },
                { label: 'Gap to goal', value: Math.max(0, goal - b.goal.projectedUGX), className: 'bg-gray-300 dark:bg-white/20' },
              ]} />
              {b.goal.days.length > 1 && (
                <div className="h-52">
                  <ResponsiveContainer>
                    <BarChart data={b.goal.days.map(d => ({ day: d.day.slice(5), Goal: d.businessGoalUGX ?? 0, 'Capacity-adjusted': d.operationalGoalUGX ?? 0 }))} margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
                      <XAxis dataKey="day" tick={{ fontSize: 10 }} interval="preserveStartEnd" />
                      <YAxis tick={{ fontSize: 10 }} tickFormatter={v => compactUgx(Number(v))} width={44} />
                      <Tooltip formatter={(v: number) => ugx(v)} contentStyle={tooltipStyle} />
                      <Legend wrapperStyle={{ fontSize: 11 }} />
                      <Bar dataKey="Goal" fill="#1A237E" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                      <Bar dataKey="Capacity-adjusted" fill="#29ABE2" radius={[4, 4, 0, 0]} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              )}
              <p className="text-[11px] text-gray-500 dark:text-slate-400">The period goal is the sum of each day's goal in force on that day. Only completed treatment value counts towards it; scheduled treatment is shown as a forecast.</p>
            </div>
          ) : <p className="text-sm text-gray-600 dark:text-slate-300">No treatment value goal is configured. <button type="button" onClick={go('goals')} className="font-semibold text-cyan-700 dark:text-cyan-300">Set Business Goals →</button></p>}
        </ChartCard>

        <ChartCard title="Dentist time" icon={Clock}>
          {timeData.length ? (
            <div className="relative h-48">
              <ResponsiveContainer>
                <PieChart>
                  <Pie data={timeData} dataKey="value" nameKey="name" innerRadius={52} outerRadius={78} paddingAngle={2} isAnimationActive={false}>
                    {timeData.map(d => <Cell key={d.name} fill={d.color} />)}
                  </Pie>
                  <Tooltip formatter={(v: number) => hrs(v)} contentStyle={tooltipStyle} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
              <div className="pointer-events-none absolute inset-x-0 top-[62px] text-center">
                <p className="text-xl font-black tabular-nums text-gray-900 dark:text-white">{b.capacity.utilisationPercent ?? '—'}{b.capacity.utilisationPercent !== null ? '%' : ''}</p>
                <p className="text-[10px] uppercase tracking-wide text-gray-500">booked</p>
              </div>
            </div>
          ) : <p className="text-sm text-gray-500">No dentist schedule for this period.</p>}
          <p className="mt-1 text-[11px] text-gray-500 dark:text-slate-400">Booked time is diary time. Measured treatment time is in Dentist Performance.</p>
        </ChartCard>

        <ChartCard title="Treatment plans waiting for the next step" icon={HandCoins} className="xl:col-span-2" action={<button type="button" onClick={go('scheduling')} className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Smart Scheduling →</button>}>
          <div className="h-44">
            <ResponsiveContainer>
              <BarChart data={pipeline} layout="vertical" margin={{ top: 0, right: 16, left: 0, bottom: 0 }}>
                <XAxis type="number" hide allowDecimals={false} />
                <YAxis type="category" dataKey="name" width={130} tick={{ fontSize: 11 }} />
                <Tooltip formatter={(v: number, _k, item) => [`${v} patients${item?.payload?.value ? ` · ${ugx(item.payload.value)}` : ''}`, '']} contentStyle={tooltipStyle} />
                <Bar dataKey="count" radius={[0, 6, 6, 0]} isAnimationActive={false} label={{ position: 'right', fontSize: 11 }}>
                  {pipeline.map(p => <Cell key={p.name} fill={p.fill} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
          <p className="text-[11px] text-gray-500 dark:text-slate-400">Accepted treatment (plan in progress) is kept apart from plans still awaiting the patient's decision. Plans with an agreed future follow-up date are respected and not chased.</p>
        </ChartCard>

        <ChartCard title="Where scheduled value comes from" icon={ListChecks}>
          {sourceData.length ? (
            <div className="h-44">
              <ResponsiveContainer>
                <PieChart>
                  <Pie data={sourceData} dataKey="value" nameKey="name" outerRadius={70} isAnimationActive={false}>{sourceData.map(d => <Cell key={d.name} fill={d.color} />)}</Pie>
                  <Tooltip formatter={(v: number) => ugx(v)} contentStyle={tooltipStyle} />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                </PieChart>
              </ResponsiveContainer>
            </div>
          ) : <p className="text-sm text-gray-500">No priced visits in this period.</p>}
          <p className="text-[11px] text-gray-500 dark:text-slate-400">A multi-visit plan is counted once; value already delivered is not counted again.</p>
        </ChartCard>
      </div>

      {b.opportunities.length > 0 && (
        <ChartCard title="Opportunities" icon={Sparkles} action={<button type="button" onClick={() => openSarah({ prompt: 'Which business opportunities need immediate attention?' })} className="inline-flex items-center gap-1 text-xs font-semibold text-cyan-700 dark:text-cyan-300"><Sparkles size={12} />Ask Sarah</button>}>
          <ul className="grid gap-2 md:grid-cols-2 xl:grid-cols-3">
            {b.opportunities.map(o => (
              <li key={o.key}>
                <button type="button" onClick={() => onOpen(o.section, period)} className="flex w-full items-start gap-3 rounded-xl border border-gray-100 p-3 text-left transition hover:border-cyan-200 hover:bg-cyan-50/40 dark:border-white/10 dark:hover:bg-white/5">
                  <span className={cn('mt-1 h-2.5 w-2.5 shrink-0 rounded-full', o.priority === 'high' ? 'bg-amber-400 shadow-[0_0_0_4px_rgba(251,191,36,.2)]' : o.priority === 'medium' ? 'bg-cyan-400' : 'bg-gray-300')} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-bold text-gray-900 dark:text-white">{o.title}</span>
                    <span className="block text-[11.5px] text-gray-500 dark:text-slate-400">{o.valueUGX ? `${ugx(o.valueUGX)} · ` : ''}{o.detail}</span>
                  </span>
                  <ArrowRight size={14} className="mt-1 shrink-0 text-gray-400" />
                </button>
              </li>
            ))}
          </ul>
        </ChartCard>
      )}

      {b.notes.length > 0 && (
        <details className="rounded-2xl border border-gray-100 bg-white p-4 text-xs text-gray-600 shadow-sm dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300">
          <summary className="flex cursor-pointer items-center gap-1.5 font-semibold text-gray-800 dark:text-white"><Info size={13} />About these figures</summary>
          <ul className="mt-2 space-y-1">{b.notes.map(x => <li key={x}>• {x}</li>)}<li>• Scheduled treatment is booked work. Completed treatment values come from completed treatment records.</li></ul>
        </details>
      )}
    </div>
  )
}

