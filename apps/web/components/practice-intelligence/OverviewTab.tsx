'use client'

import { useState } from 'react'
import Link from 'next/link'
import { Bar, CartesianGrid, ComposedChart, Legend, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import {
  Activity, CalendarCheck2, ChevronDown, Clock3, Gauge, Lightbulb, Sparkles, Stethoscope, TrendingUp, UserX, Wallet,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import type { Finding, Overview } from './types'
import { Drawer, EvidenceList, Kpi, Panel, Pill, Progress, SeverityIcon, compactUgx, hours, percent, piFetch, ugx } from './ui'

const STAGES: Array<[string, string]> = [
  ['BOOKED', 'Booked'], ['CONFIRMED', 'Confirmed'], ['ARRIVED', 'Arrived'],
  ['SEATED', 'Seated'], ['COMPLETED', 'Completed'], ['CHECKED_OUT', 'Checked out'],
]

const FINDING_CATEGORY: Record<Finding['category'], string> = {
  capacity: 'Dentist time', attendance: 'Patient attendance', production: 'Completed treatments',
  treatment: 'Treatment plans', scheduling: 'Appointments', data: 'Record quality',
}

export function FindingsList({ findings, onOpen, limit }: { findings: Finding[]; onOpen: (f: Finding) => void; limit?: number }) {
  const shown = limit ? findings.slice(0, limit) : findings
  if (!shown.length) return <p className="text-xs text-gray-500">No issues were detected from the recorded data in this period.</p>
  return (
    <ul className="space-y-2">
      {shown.map(f => (
        <li key={f.key}>
          <button type="button" onClick={() => onOpen(f)}
            className="flex w-full items-start gap-3 rounded-xl border border-gray-100 p-3 text-left transition hover:border-cyan-200 hover:bg-cyan-50/40 dark:border-white/10 dark:hover:bg-white/5">
            <SeverityIcon severity={f.severity} />
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold text-gray-800 dark:text-white">{f.title}</span>
                <Pill tone={f.severity === 'critical' ? 'bad' : f.severity === 'warning' ? 'warn' : 'default'}>{f.metric}</Pill>
              </span>
              <span className="mt-0.5 line-clamp-2 block text-xs text-gray-500 dark:text-white/60">{f.detail}</span>
            </span>
            <span className="shrink-0 text-[11px] font-semibold text-cyan-700 dark:text-cyan-300">{f.evidenceCount} {f.evidenceCount === 1 ? 'record' : 'records'}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

export function FindingDrawer({ finding, onClose, onNavigate }: { finding: Finding | null; onClose: () => void; onNavigate: (hash: string) => void }) {
  return (
    <Drawer open={Boolean(finding)} title={finding?.title ?? ''} subtitle={finding ? `${finding.metric} · ${FINDING_CATEGORY[finding.category]}` : ''} onClose={onClose}>
      {finding && (
        <div className="space-y-4">
          <p className="text-sm text-gray-700 dark:text-white/80">{finding.detail}</p>
          <p className="text-[11px] text-gray-500">Calculated from stored records. Associations are shown as evidence, not proof of cause.</p>
          {finding.action && (finding.action.href.startsWith('#')
            ? <button type="button" onClick={() => { onClose(); onNavigate(finding.action!.href.slice(1)) }} className="rounded-lg px-3 py-1.5 text-xs font-semibold text-white" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>{finding.action.label}</button>
            : <Link href={finding.action.href} className="inline-block rounded-lg px-3 py-1.5 text-xs font-semibold text-white" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>{finding.action.label}</Link>)}
          <div>
            <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500">Supporting records</h4>
            <EvidenceList items={finding.evidence} total={finding.evidenceCount} />
          </div>
        </div>
      )}
    </Drawer>
  )
}

export function DailyCapacityChart({ data }: { data: Overview['capacity']['byDay'] }) {
  const rows = data.map(d => ({
    day: d.day.slice(5),
    Available: Math.round(d.availableMinutes / 6) / 10,
    Occupied: Math.round(d.occupiedMinutes / 6) / 10,
    Attended: d.attended,
  }))
  return (
    <div className="h-64 w-full">
      <ResponsiveContainer>
        <ComposedChart data={rows} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#94a3b833" vertical={false} />
          <XAxis dataKey="day" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
          <YAxis yAxisId="h" tick={{ fontSize: 11 }} />
          <YAxis yAxisId="v" orientation="right" tick={{ fontSize: 11 }} allowDecimals={false} />
          <Tooltip contentStyle={{ fontSize: 12, borderRadius: 12 }} />
          <Legend wrapperStyle={{ fontSize: 11 }} />
          <Bar yAxisId="h" dataKey="Available" name="Available hours" fill="#c7e9f6" radius={[4, 4, 0, 0]}  isAnimationActive={false}/>
          <Bar yAxisId="h" dataKey="Occupied" name="Booked hours" fill="#29ABE2" radius={[4, 4, 0, 0]}  isAnimationActive={false}/>
          <Line yAxisId="v" type="linear" dataKey="Attended" name="Attended visits" stroke="#818cf8" strokeWidth={2} dot={false}  isAnimationActive={false}/>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}

export default function OverviewTab({ data, onNavigate }: { data: Overview; onNavigate: (tab: string) => void }) {
  const [finding, setFinding] = useState<Finding | null>(null)
  const [explain, setExplain] = useState<{ text: string; model: string } | null>(null)
  const [explaining, setExplaining] = useState(false)
  const [explainError, setExplainError] = useState('')
  const [showDoctors, setShowDoctors] = useState(true)
  const a = data.appointments
  const c = data.capacity
  const p = data.production
  const productionIncomplete = p.completedVisitsWithoutProduction > 0 || p.pendingApprovalCount > 0
  const maxStage = Math.max(1, ...STAGES.map(([k]) => data.appointments.stageCounts[k] ?? 0))

  async function runExplain() {
    setExplaining(true)
    setExplainError('')
    try {
      const result = await piFetch<{ text: string; model: string }>('/practice-intelligence/explain', {
        method: 'POST', body: JSON.stringify({ startDate: data.range.startDate, endDate: data.range.endDate, ...(data.range.doctorId ? { doctorId: data.range.doctorId } : {}) }),
      })
      setExplain(result)
    } catch (e) {
      setExplainError(e instanceof Error ? e.message : 'Explanation unavailable')
    } finally {
      setExplaining(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Attended" value={`${a.attended}`} sub={`${a.booked} booked · ${a.walkIns} walk-ins`} icon={CalendarCheck2} onClick={() => onNavigate('capacity')} />
        <Kpi label="Attendance rate" value={percent(a.attendanceRatePercent)} sub={`Scheduled only ${percent(a.scheduledAttendanceRatePercent)}`} icon={Activity}
          tone={a.attendanceRatePercent === null ? 'default' : a.attendanceRatePercent >= 85 ? 'good' : a.attendanceRatePercent >= 70 ? 'warn' : 'bad'}
          progress={a.attendanceRatePercent} />
        <Kpi label="Chair time used" value={percent(c.utilizationPercent)} sub={`${hours(c.occupiedMinutes)} of ${hours(c.availableMinutes)}`} icon={Gauge}
          tone={c.utilizationPercent === null ? 'default' : c.utilizationPercent >= 75 ? 'good' : c.utilizationPercent >= 50 ? 'warn' : 'bad'}
          progress={c.utilizationPercent} onClick={() => onNavigate('capacity')} />
        <Kpi label="Value of completed treatments" value={p.netApprovedUGX > 0 ? compactUgx(p.netApprovedUGX) : productionIncomplete ? 'Awaiting details' : compactUgx(0)}
          sub={productionIncomplete ? `${p.netApprovedUGX > 0 ? 'Recorded so far · ' : ''}${p.completedVisitsWithoutProduction + p.pendingApprovalCount} treatment ${p.completedVisitsWithoutProduction + p.pendingApprovalCount === 1 ? 'record needs' : 'records need'} attention` : p.periodGoalUGX ? `Goal ${compactUgx(p.periodGoalUGX)} · ${percent(p.goalAchievedPercent)}` : 'Set goals in Treatment Performance'}
          icon={Wallet} tone={productionIncomplete ? 'warn' : p.netApprovedUGX === 0 ? 'bad' : 'default'} progress={productionIncomplete ? null : p.goalAchievedPercent} onClick={() => onNavigate('production')} />
        <Kpi label="Treatment acceptance" value={percent(data.treatment.acceptanceRatePercent)} sub={`${data.treatment.accepted} of ${data.treatment.presented} plans`} icon={Stethoscope}
          progress={data.treatment.acceptanceRatePercent} onClick={() => onNavigate('production')} />
        <Kpi label="No-shows · cancellations" value={`${a.noShows} · ${a.cancellations}`} sub={`${a.rescheduled} rescheduled · ${a.lateCancellations} late cancels`} icon={UserX}
          tone={(a.noShowRatePercent ?? 0) > 15 ? 'bad' : (a.noShowRatePercent ?? 0) > 8 ? 'warn' : 'default'} />
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="Daily capacity and attendance" icon={TrendingUp} className="xl:col-span-2"
          actions={<span className="text-[11px] text-gray-500">{a.bookedPerWeek} visits/week · reference {a.weeklyReference} (not a target)</span>}>
          <DailyCapacityChart data={c.byDay} />
        </Panel>
        <Panel title="Appointment lifecycle" icon={Clock3}>
          <ul className="space-y-2.5">
            {STAGES.map(([key, label]) => (
              <li key={key}>
                <div className="mb-1 flex justify-between text-xs"><span className="text-gray-600 dark:text-white/70">{label}</span><span className="font-semibold tabular-nums">{a.stageCounts[key] ?? 0}</span></div>
                <Progress value={(100 * (a.stageCounts[key] ?? 0)) / maxStage} label={label} />
              </li>
            ))}
          </ul>
          <p className="mt-3 text-[11px] text-gray-500">Current stage of each appointment in the period. {a.unresolvedOutcomes > 0 && <button type="button" className="font-semibold text-amber-700 underline" onClick={() => onNavigate('data-quality')}>{a.unresolvedOutcomes} past appointments have no outcome.</button>}</p>
        </Panel>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel title="What needs attention" icon={Lightbulb} className="xl:col-span-2"
          actions={<button type="button" onClick={() => onNavigate('forecasts')} className="text-xs font-semibold text-cyan-700 dark:text-cyan-300">All insights →</button>}>
          <FindingsList findings={data.findings} onOpen={setFinding} limit={5} />
        </Panel>
        <Panel title="AI summary" icon={Sparkles}>
          <p className="text-xs text-gray-500">An optional plain-language reading of the figures on this page. Only totals are sent, never patient details.</p>
          {explain ? (
            <div className="mt-3 space-y-1 whitespace-pre-line text-sm text-gray-700 dark:text-white/80">{explain.text}<p className="pt-2 text-[11px] text-gray-400">Generated by {explain.model}. Check against the figures before acting.</p></div>
          ) : (
            <button type="button" onClick={() => void runExplain()} disabled={explaining}
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-60" style={{ background: 'linear-gradient(135deg,#1A237E,#29ABE2)' }}>
              <Sparkles size={13} aria-hidden />{explaining ? 'Summarising…' : 'Summarise this period'}
            </button>
          )}
          {explainError && <p className="mt-2 text-xs text-rose-600">{explainError}</p>}
        </Panel>
      </div>

      <Panel title="By dentist" icon={Stethoscope}
        actions={<button type="button" onClick={() => setShowDoctors(v => !v)} className="flex items-center gap-1 text-xs text-gray-500" aria-expanded={showDoctors}>{showDoctors ? 'Hide' : 'Show'}<ChevronDown size={14} className={cn('transition', showDoctors && 'rotate-180')} /></button>}>
        {showDoctors && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead className="text-[11px] uppercase tracking-wide text-gray-500">
                <tr><th className="py-2">Dentist</th><th>Chair time used</th><th>Available</th><th>Attended</th><th>No-shows</th><th>Cancelled</th><th>Absent days</th><th className="text-right">Value of completed treatments</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/10">
                {data.doctors.map(d => (
                  <tr key={d.doctorId}>
                    <td className="py-2 font-medium text-gray-800 dark:text-white">{d.name}{d.profileScheduleDays > 0 && <span className="ml-2"><Pill tone="warn">unconfirmed hours</Pill></span>}</td>
                    <td className="w-40"><div className="flex items-center gap-2"><Progress value={d.utilizationPercent ?? 0} className="w-20" /><span className="tabular-nums">{percent(d.utilizationPercent)}</span></div></td>
                    <td className="tabular-nums">{hours(d.availableMinutes)}</td>
                    <td className="tabular-nums">{d.attended}</td>
                    <td className="tabular-nums">{d.noShows}</td>
                    <td className="tabular-nums">{d.cancellations}</td>
                    <td className="tabular-nums">{d.absentDays}</td>
                    <td className="text-right tabular-nums">{ugx(d.productionUGX)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <FindingDrawer finding={finding} onClose={() => setFinding(null)} onNavigate={onNavigate} />
    </div>
  )
}

