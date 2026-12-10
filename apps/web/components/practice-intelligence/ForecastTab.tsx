'use client'

import { useState } from 'react'
import Link from 'next/link'
import { Area, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { AlarmClockOff, CalendarSearch, ChevronRight, Lightbulb, TrendingUp, UserX, Wallet } from 'lucide-react'
import type { Finding, Forecast, Overview } from './types'
import { Panel, Pill, ReadinessNotice, compactUgx, hours, ugx } from './ui'
import { FindingDrawer, FindingsList } from './OverviewTab'

function RiskList({ items, empty }: { items: Array<{ appointmentId: string; patientName: string; serviceName: string; day: string; startAt: string; riskPercent: number; lowPercent: number; highPercent: number; basisSize: number; href: string; reasons?: string[] }>; empty: string }) {
  if (!items.length) return <p className="text-xs text-gray-500">{empty}</p>
  return (
    <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100 dark:divide-white/10 dark:border-white/10">
      {items.map(r => (
        <li key={r.appointmentId}>
          <Link href={r.href} className="flex items-center gap-3 px-3 py-2 text-xs hover:bg-cyan-50/50 dark:hover:bg-white/5">
            <span className="w-12 shrink-0 text-right text-sm font-bold tabular-nums text-rose-600 dark:text-rose-300">{Math.round(r.riskPercent)}%</span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-gray-800 dark:text-white">{r.patientName} · {r.serviceName}</span>
              <span className="block truncate text-gray-500">
                {r.day} {new Date(r.startAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Kampala' })}
                {' · '}range {Math.round(r.lowPercent)}–{Math.round(r.highPercent)}% from {r.basisSize} visits{r.reasons?.length ? ` · ${r.reasons.join(', ')}` : ''}
              </span>
            </span>
            <ChevronRight size={14} className="shrink-0 text-gray-400" aria-hidden />
          </Link>
        </li>
      ))}
    </ul>
  )
}

export default function ForecastTab({ forecast, overview, onNavigate }: { forecast: Forecast; overview: Overview; onNavigate: (tab: string) => void }) {
  const [finding, setFinding] = useState<Finding | null>(null)
  const att = forecast.attendance
  const backtestRows = att.backtest.map(b => ({ week: b.weekStart.slice(5), Predicted: b.predicted, Actual: b.actual, range: [b.low, b.high] as [number, number] }))
  return (
    <div className="space-y-4">
      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Expected patient attendance · next 7 days" icon={TrendingUp}>
          {att.forecast ? (
            <div>
              <p className="text-3xl font-bold tabular-nums text-gray-900 dark:text-white">{att.validationReliable ? att.forecast.expected : 'Not dependable yet'}</p>
              <p className="text-xs text-gray-500">{att.validationReliable ? `Likely range ${att.forecast.low}–${att.forecast.high} visits · ` : ''}{att.forecast.bookedAppointments} appointments booked so far</p>
              {!att.validationReliable && <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900 dark:bg-amber-500/10 dark:text-amber-100">{att.validationMessage}</p>}
              <p className="mt-2 text-[11px] text-gray-500">{att.forecast.method}</p>
            </div>
          ) : <ReadinessNotice readiness={att.readiness} what="attendance" />}
        </Panel>
        <Panel title="Expected completed treatment value · next 7 days" icon={Wallet}>
          {forecast.production.forecast ? (
            <div>
              <p className="text-3xl font-bold tabular-nums text-gray-900 dark:text-white">{compactUgx(forecast.production.forecast.expectedUGX)}</p>
              <p className="text-xs text-gray-500">80% range {ugx(forecast.production.forecast.lowUGX)} – {ugx(forecast.production.forecast.highUGX)}</p>
              <p className="mt-2 text-[11px] text-gray-500">{forecast.production.forecast.method} ({ugx(forecast.production.forecast.perVisitUGX)} per visit)</p>
            </div>
          ) : <ReadinessNotice readiness={forecast.production.readiness} what="production" />}
        </Panel>
        <Panel title="Known scheduling gaps · next 14 days" icon={CalendarSearch}
          actions={<button type="button" onClick={() => onNavigate('actions')} className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">Fill gaps →</button>}>
          <p className="text-3xl font-bold tabular-nums text-gray-900 dark:text-white">{hours(forecast.gaps.totalMinutes)}</p>
          <p className="text-xs text-gray-500">{forecast.gaps.items.length} open blocks of 30 minutes or more</p>
          <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto text-xs">
            {forecast.gaps.items.slice(0, 12).map(g => (
              <li key={`${g.doctorId}-${g.day}-${g.start}`}>
                <Link href={`/scheduling?date=${g.day}`} className="flex justify-between gap-2 rounded-lg px-2 py-1 hover:bg-cyan-50 dark:hover:bg-white/5">
                  <span className="truncate">{g.day.slice(5)} {g.start}–{g.end} · {g.doctorName}</span><span className="shrink-0 tabular-nums text-gray-500">{g.minutes} min</span>
                </Link>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-[11px] text-gray-500">{forecast.gaps.method}</p>
        </Panel>
      </div>

      {att.forecast && att.backtest.length > 0 && (
        <Panel title="Forecast validation" icon={TrendingUp}
          actions={<span className="flex gap-2 text-[11px]">{att.backtestMae !== null && <Pill tone="muted">average error {att.backtestMae.toFixed(1)} visits</Pill>}{att.backtestCoveragePercent !== null && <Pill tone={att.backtestCoveragePercent >= 60 ? 'good' : 'warn'}>{att.backtestCoveragePercent}% within range</Pill>}</span>}>
          <div className="h-56 w-full">
            <ResponsiveContainer>
              <ComposedChart data={backtestRows} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
                <XAxis dataKey="week" tick={{ fontSize: 11 }} />
                <YAxis tick={{ fontSize: 11 }} allowDecimals={false} />
                <Tooltip contentStyle={{ fontSize: 12, borderRadius: 12 }} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Area dataKey="range" name="80% range" fill="#c7e9f6" stroke="none"  isAnimationActive={false}/>
                <Line dataKey="Predicted" stroke="#29ABE2" strokeWidth={2}  isAnimationActive={false}/>
                <Line dataKey="Actual" stroke="#818cf8" strokeWidth={2}  isAnimationActive={false}/>
              </ComposedChart>
            </ResponsiveContainer>
          </div>
          <p className="mt-2 text-[11px] text-gray-500">Each past week was estimated using only the appointments and history known before that week began. The result is then compared with actual attendance. {att.validationMessage}</p>
        </Panel>
      )}

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="No-show risk · next 7 days" icon={UserX}>
          {forecast.noShowRisk.readiness.ready
            ? <RiskList items={forecast.noShowRisk.items} empty={`No upcoming appointment is above the clinic’s usual ${forecast.noShowRisk.overallRatePercent}% no-show rate.`} />
            : <ReadinessNotice readiness={forecast.noShowRisk.readiness} what="no-show risk" />}
        </Panel>
        <Panel title="Overrun risk · next 7 days" icon={AlarmClockOff}>
          {forecast.overrunRisk.readiness.ready
            ? <RiskList items={forecast.overrunRisk.items} empty="No upcoming service has a history of running over its booked time." />
            : <ReadinessNotice readiness={forecast.overrunRisk.readiness} what="overrun risk" />}
        </Panel>
      </div>

      <Panel title="All insights for the selected period" icon={Lightbulb}>
        <FindingsList findings={overview.findings} onOpen={setFinding} />
      </Panel>
      <FindingDrawer finding={finding} onClose={() => setFinding(null)} onNavigate={onNavigate} />
    </div>
  )
}

