'use client'

import { useState } from 'react'
import { CalendarRange, Clock, Gauge, Hourglass, Timer, UserMinus, Users } from 'lucide-react'
import type { Finding, Overview } from './types'
import { Kpi, Panel, Pill, Progress, hours, percent } from './ui'
import { DailyCapacityChart, FindingDrawer, FindingsList } from './OverviewTab'

const SCHEDULING_CATEGORIES = new Set(['capacity', 'scheduling', 'attendance'])

export default function CapacityTab({ data, onNavigate }: { data: Overview; onNavigate: (tab: string) => void }) {
  const [finding, setFinding] = useState<Finding | null>(null)
  const c = data.capacity
  const f = data.flow
  const conf = data.appointments.confirmation
  const unconfirmedRate = conf.unconfirmedResolved ? (100 * conf.unconfirmedNoShow) / conf.unconfirmedResolved : null
  const confirmedRate = conf.confirmedResolved ? (100 * conf.confirmedNoShow) / conf.confirmedResolved : null
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Available chair time" value={hours(c.availableMinutes)} sub={`${c.absentDoctorDays} dentist-days fully blocked`} icon={CalendarRange} />
        <Kpi label="Booked within hours" value={hours(c.occupiedMinutes)} sub={`${hours(c.unusedMinutes)} unfilled`} icon={Gauge} progress={c.utilizationPercent}
          tone={c.utilizationPercent === null ? 'default' : c.utilizationPercent >= 75 ? 'good' : c.utilizationPercent >= 50 ? 'warn' : 'bad'} />
        <Kpi label="Booked outside hours" value={hours(c.bookedOutsideAvailabilityMinutes)} sub="Overlaps, blocks or off-schedule" icon={UserMinus} tone={c.bookedOutsideAvailabilityMinutes > 0 ? 'warn' : 'good'} />
        <Kpi label="Median wait" value={f.medianWaitMinutes === null ? '—' : `${Math.round(f.medianWaitMinutes)} min`} sub={`${f.waitSamples} timed arrivals`} icon={Hourglass} />
        <Kpi label="Median lateness" value={f.medianLatenessMinutes === null ? '—' : `${f.medianLatenessMinutes} min`} sub={`${f.lateArrivals} of ${f.arrivalSamples} late >10 min`} icon={Clock} />
        <Kpi label="Procedure time" value={f.medianProcedureMinutes === null ? '—' : `${Math.round(f.medianProcedureMinutes)} min`}
          sub={f.procedureSamples ? `vs ${Math.round(f.medianScheduledMinutes ?? 0)} booked · ${f.overruns} overruns` : 'Not yet recorded'} icon={Timer} />
      </div>

      {c.profileScheduleDoctorDays > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          <span>{c.profileScheduleDoctorDays} dentist-days use profile hours that nobody has confirmed. They match what the booking system offers, but should be confirmed.</span>
          <button type="button" onClick={() => onNavigate('data-quality')} className="rounded-lg bg-white px-2.5 py-1 font-semibold text-amber-800 shadow-sm dark:bg-white/10 dark:text-amber-200">Confirm schedules</button>
        </div>
      )}

      <Panel title="Available versus booked time" icon={CalendarRange}>
        <DailyCapacityChart data={c.byDay} />
        <p className="mt-2 text-[11px] text-gray-500">Available time uses each dentist’s effective schedule (the same rules the booking system uses), minus breaks, blocked time and clinic closures. Bookings of any length count by their real duration.</p>
      </Panel>

      <div className="grid gap-4 xl:grid-cols-2">
        <Panel title="Dentist availability" icon={Users}>
          <ul className="space-y-3">
            {data.doctors.map(d => (
              <li key={d.doctorId}>
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-gray-800 dark:text-white">{d.name}</span>
                  <span className="flex items-center gap-2 text-gray-500">
                    {d.absentDays > 0 && <Pill tone="warn">{d.absentDays} absent</Pill>}
                    {d.openDays} working days · {hours(d.occupiedMinutes)} / {hours(d.availableMinutes)}
                  </span>
                </div>
                <Progress value={d.utilizationPercent ?? 0} label={`${d.name} chair time used`} />
              </li>
            ))}
          </ul>
        </Panel>
        <Panel title="Confirmations and attendance" icon={Users}>
          <div className="grid grid-cols-2 gap-3 text-center">
            <div className="rounded-xl bg-emerald-50 p-3 dark:bg-emerald-500/10">
              <p className="text-[11px] text-emerald-800 dark:text-emerald-200">Confirmed appointments</p>
              <p className="text-lg font-bold text-emerald-700 dark:text-emerald-300">{percent(confirmedRate)}</p>
              <p className="text-[11px] text-emerald-800/70 dark:text-emerald-200/70">no-show rate · {conf.confirmedResolved} visits</p>
            </div>
            <div className="rounded-xl bg-amber-50 p-3 dark:bg-amber-500/10">
              <p className="text-[11px] text-amber-800 dark:text-amber-200">Unconfirmed appointments</p>
              <p className="text-lg font-bold text-amber-700 dark:text-amber-300">{percent(unconfirmedRate)}</p>
              <p className="text-[11px] text-amber-800/70 dark:text-amber-200/70">no-show rate · {conf.unconfirmedResolved} visits</p>
            </div>
          </div>
          <p className="mt-3 text-[11px] text-gray-500">Walk-ins (booked within two hours of the visit) are excluded from both groups and counted separately as attended visits.</p>
        </Panel>
      </div>

      <Panel title="Scheduling diagnostics" icon={Gauge}>
        <FindingsList findings={data.findings.filter(x => SCHEDULING_CATEGORIES.has(x.category))} onOpen={setFinding} />
      </Panel>
      <FindingDrawer finding={finding} onClose={() => setFinding(null)} onNavigate={onNavigate} />
    </div>
  )
}

