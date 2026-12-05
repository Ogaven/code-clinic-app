'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { CalendarCheck, CalendarPlus, RefreshCw } from 'lucide-react'
import BookingDrawer, { type TreatmentBookingContext } from '@/components/scheduling/BookingDrawer'

// Priority 2 — Acceptance to Booking. Accepted procedures that still need a
// visit, booked through the existing appointment calendar. Read-only except
// for (a) booking through the normal BookingDrawer in treatment mode and
// (b) clarifying the scope of a partial acceptance via the audited Stage 1
// coordination endpoint. Nothing is booked or messaged automatically.

type SchedulingState =
  | 'ready-to-book' | 'next-visit' | 'scheduled' | 'outcome-pending'
  | 'scope-required' | 'review-required' | 'dentist-required' | 'not-accepted' | 'inactive'

interface WorklistItem {
  id: string
  patientId: string
  patient: { id: string; firstName: string; lastName: string; patientNumber?: number; phone: string }
  treatmentName: string
  toothNumber: string | null
  serviceId: string | null
  serviceDurationMins: number | null
  doctorId: string | null
  doctorName: string | null
  status: string
  patientDecision: string | null
  decisionReason: string | null
  state: SchedulingState
  attendedVisits: number
  unrecordedVisits: number
  upcomingVisits: number
  nextVisit: { id: string; startAt: string; status: string } | null
  updatedAt: string
}

interface Metrics {
  windowDays: number | null
  acceptedRecorded: number
  maturedForSevenDayRate: number
  bookedWithinSevenDays: number
  sevenDayBookingRatePct: number | null
  bookedAfterAcceptance: number
  medianDaysAcceptanceToBooking: number | null
  bookedBeforeDecisionRecorded: number
  awaitingBooking: number
}

const STATE_LABELS: Record<SchedulingState, string> = {
  'ready-to-book': 'Ready to book',
  'next-visit': 'Next visit needed',
  scheduled: 'Scheduled',
  'outcome-pending': 'Visit outcome not recorded',
  'scope-required': 'Clarify accepted scope',
  'review-required': 'Awaiting dentist review',
  'dentist-required': 'Presenting dentist missing',
  'not-accepted': 'Not accepted',
  inactive: 'Inactive',
}

const STATE_STYLES: Record<SchedulingState, string> = {
  'ready-to-book': 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300',
  'next-visit': 'bg-indigo-50 text-indigo-700 dark:bg-indigo-900/30 dark:text-indigo-300',
  scheduled: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300',
  'outcome-pending': 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  'scope-required': 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300',
  'review-required': 'bg-rose-50 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
  'dentist-required': 'bg-rose-50 text-rose-700 dark:bg-rose-900/30 dark:text-rose-300',
  'not-accepted': 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300',
  inactive: 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300',
}

const VIEWS = [
  { key: 'to-book', label: 'To book', states: ['ready-to-book', 'next-visit'] },
  { key: 'clarify', label: 'Clarify scope', states: ['scope-required'] },
  { key: 'attention', label: 'Needs attention', states: ['outcome-pending', 'review-required', 'dentist-required'] },
  { key: 'scheduled', label: 'Scheduled', states: ['scheduled'] },
  { key: 'all', label: 'All', states: [] as string[] },
] as const
type ViewKey = typeof VIEWS[number]['key']

function formatKampala(value: string): string {
  return new Date(value).toLocaleString('en-GB', {
    timeZone: 'Africa/Kampala', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
}

export default function TreatmentSchedulingWorkspace({ patientHref, calendarHref, followUpHref }: {
  patientHref: (patientId: string) => string
  calendarHref: string
  followUpHref: string
}) {
  const [items, setItems] = useState<WorklistItem[]>([])
  const [counts, setCounts] = useState<Record<string, number>>({})
  const [metrics, setMetrics] = useState<Metrics | null>(null)
  const [days, setDays] = useState('90')
  const [view, setView] = useState<ViewKey>('to-book')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [booking, setBooking] = useState<WorklistItem | null>(null)
  const [clarifying, setClarifying] = useState<WorklistItem | null>(null)
  const [scopeDecision, setScopeDecision] = useState<'Accepted' | 'Declined'>('Accepted')
  const [scopeNote, setScopeNote] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const response = await fetch(`/api-proxy/pipeline/treatment/scheduling?days=${days}`, {
        headers: { Authorization: `Bearer ${localStorage.getItem('cc_token')}` },
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || 'Unable to load the treatment scheduling worklist')
      setItems(Array.isArray(data.plans) ? data.plans : [])
      setCounts(data.counts || {})
      setMetrics(data.metrics || null)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load the treatment scheduling worklist')
    } finally {
      setLoading(false)
    }
  }, [days])

  useEffect(() => { load() }, [load])
  // Bookings, cancellations and reschedules made on the calendar refresh the list.
  useEffect(() => {
    const refresh = () => { load() }
    window.addEventListener('appointment-updated', refresh)
    return () => window.removeEventListener('appointment-updated', refresh)
  }, [load])

  const activeView = VIEWS.find(v => v.key === view) ?? VIEWS[0]
  const visible = items.filter(item => !activeView.states.length || (activeView.states as readonly string[]).includes(item.state))
  const countFor = (states: readonly string[]) => states.length ? states.reduce((sum, s) => sum + (counts[s] ?? 0), 0) : items.length

  const saveScope = async () => {
    if (!clarifying || !scopeNote.trim()) return
    setSaving(true)
    setError('')
    try {
      const response = await fetch(`/api-proxy/pipeline/treatment/${clarifying.id}/coordination`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${localStorage.getItem('cc_token')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ patientDecision: scopeDecision, decisionReason: scopeNote.trim(), expectedUpdatedAt: clarifying.updatedAt }),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(data.error || 'Could not record the clarified scope')
      setClarifying(null)
      setScopeNote('')
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not record the clarified scope')
    } finally {
      setSaving(false)
    }
  }

  const bookingContext: TreatmentBookingContext | undefined = booking ? {
    planId: booking.id,
    name: booking.treatmentName + (booking.toothNumber ? ` · tooth ${booking.toothNumber}` : ''),
    serviceId: booking.serviceId,
    doctorId: booking.doctorId,
    durationMins: booking.serviceDurationMins,
  } : undefined

  const metricTiles = metrics ? [
    {
      label: '7-day booking rate',
      value: metrics.sevenDayBookingRatePct === null ? '—' : `${metrics.sevenDayBookingRatePct}%`,
      detail: metrics.maturedForSevenDayRate
        ? `${metrics.bookedWithinSevenDays} of ${metrics.maturedForSevenDayRate} acceptances booked within 7 days`
        : 'No acceptance recorded at least 7 days ago yet',
    },
    {
      label: 'Median acceptance → booking',
      value: metrics.medianDaysAcceptanceToBooking === null ? '—' : `${metrics.medianDaysAcceptanceToBooking} days`,
      detail: metrics.bookedAfterAcceptance ? `From ${metrics.bookedAfterAcceptance} booked procedure${metrics.bookedAfterAcceptance === 1 ? '' : 's'}` : 'No booking after a recorded acceptance yet',
    },
    { label: 'Recorded acceptances', value: String(metrics.acceptedRecorded), detail: metrics.windowDays ? `Last ${metrics.windowDays} days` : 'All recorded' },
    { label: 'Accepted, not yet booked', value: String(metrics.awaitingBooking), detail: metrics.bookedBeforeDecisionRecorded ? `${metrics.bookedBeforeDecisionRecorded} booked before the decision was recorded (excluded)` : 'Recorded acceptances without a booking' },
  ] : []

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-clinic-navy dark:text-white"><CalendarCheck size={20} /> Treatment Scheduling</h1>
          <p className="mt-1 max-w-2xl text-sm text-gray-500 dark:text-gray-400">
            Accepted procedures that still need a visit. Bookings go onto the normal appointment calendar. Cancelled or missed visits return here automatically.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link href={calendarHref} className="rounded-lg border border-gray-200 px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/5">Open calendar</Link>
          <button onClick={load} className="flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 dark:border-white/10 dark:text-gray-200 dark:hover:bg-white/5">
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} /> Refresh
          </button>
        </div>
      </div>

      <section aria-label="Booking metrics" data-sarah="treatment-scheduling-metrics" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">Acceptance to booking</h2>
          <label className="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
            Acceptances recorded in
            <select value={days} onChange={e => setDays(e.target.value)} className="rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs dark:border-white/10 dark:bg-gray-800 dark:text-gray-200">
              <option value="30">last 30 days</option>
              <option value="90">last 90 days</option>
              <option value="365">last 12 months</option>
              <option value="all">all time</option>
            </select>
          </label>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {metricTiles.map(tile => (
            <div key={tile.label} className="rounded-xl border border-gray-200 bg-white p-4 dark:border-white/10 dark:bg-gray-900">
              <p className="text-xs font-semibold text-gray-500 dark:text-gray-400">{tile.label}</p>
              <p className="mt-1 text-2xl font-bold text-clinic-navy dark:text-white">{tile.value}</p>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{tile.detail}</p>
            </div>
          ))}
        </div>
        <p className="text-xs text-gray-400">
          Based only on recorded decisions (a procedure changed to Accepted) and recorded bookings linked to that procedure. Historical plans without a recorded decision are not counted or estimated.
        </p>
      </section>

      <div className="flex flex-wrap gap-2" role="tablist" data-sarah="treatment-scheduling-tabs">
        {VIEWS.map(v => (
          <button key={v.key} role="tab" aria-selected={view === v.key} onClick={() => setView(v.key)}
            className={`rounded-full px-3 py-1.5 text-sm font-semibold transition-colors ${view === v.key ? 'bg-clinic-navy text-white dark:bg-blue-600' : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-white/10 dark:text-gray-200'}`}>
            {v.label} <span className="ml-1 opacity-70">{countFor(v.states)}</span>
          </button>
        ))}
      </div>

      {error && <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      {clarifying && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 dark:border-amber-700/40 dark:bg-amber-900/10">
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">
            Clarify scope: {clarifying.treatmentName}{clarifying.toothNumber ? ` · tooth ${clarifying.toothNumber}` : ''} for {clarifying.patient.firstName} {clarifying.patient.lastName}
          </p>
          {clarifying.decisionReason && <p className="mt-1 text-xs text-gray-600 dark:text-gray-300">Recorded: {clarifying.decisionReason}</p>}
          <div className="mt-3 flex flex-wrap gap-4 text-sm text-gray-700 dark:text-gray-200">
            <label className="flex items-center gap-2"><input type="radio" checked={scopeDecision === 'Accepted'} onChange={() => setScopeDecision('Accepted')} /> Patient accepted this procedure</label>
            <label className="flex items-center gap-2"><input type="radio" checked={scopeDecision === 'Declined'} onChange={() => setScopeDecision('Declined')} /> Patient did not accept this procedure</label>
          </div>
          <textarea value={scopeNote} onChange={e => setScopeNote(e.target.value)} rows={2} maxLength={2000}
            placeholder="How the scope was confirmed (required), e.g. confirmed with the patient by phone"
            className="mt-3 w-full rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm dark:border-white/10 dark:bg-gray-800 dark:text-gray-100" />
          <div className="mt-3 flex gap-2">
            <button onClick={saveScope} disabled={saving || !scopeNote.trim()} className="rounded-lg bg-clinic-navy px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 dark:bg-blue-600">{saving ? 'Saving…' : 'Record scope'}</button>
            <button onClick={() => { setClarifying(null); setScopeNote('') }} className="rounded-lg px-4 py-2 text-sm font-semibold text-gray-600 hover:bg-white/60 dark:text-gray-300">Cancel</button>
          </div>
        </div>
      )}

      <div data-sarah="treatment-scheduling-list" className="overflow-x-auto rounded-xl border border-gray-200 bg-white dark:border-white/10 dark:bg-gray-900">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 text-left text-xs font-semibold uppercase tracking-wide text-gray-500 dark:bg-white/5 dark:text-gray-400">
            <tr>
              <th className="px-4 py-3">Patient</th>
              <th className="px-4 py-3">Procedure</th>
              <th className="px-4 py-3">Dentist</th>
              <th className="px-4 py-3">Status</th>
              <th className="px-4 py-3">Visits</th>
              <th className="px-4 py-3 text-right">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-white/5">
            {loading && !items.length && <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">Loading…</td></tr>}
            {!loading && !visible.length && (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">
                {view === 'to-book' ? 'No accepted procedures are waiting to be booked.' : 'Nothing in this view.'}
              </td></tr>
            )}
            {visible.map(item => (
              <tr key={item.id} className="align-top">
                <td className="px-4 py-3">
                  <Link href={patientHref(item.patientId)} className="font-semibold text-clinic-navy hover:underline dark:text-blue-300">
                    {item.patient.firstName} {item.patient.lastName}
                  </Link>
                  {item.patient.patientNumber ? <p className="text-xs text-gray-400">#{item.patient.patientNumber}</p> : null}
                </td>
                <td className="px-4 py-3 text-gray-700 dark:text-gray-200">
                  {item.treatmentName}{item.toothNumber ? <span className="text-gray-400"> · tooth {item.toothNumber}</span> : null}
                  <p className="text-xs text-gray-400">{item.patientDecision} · {item.status}</p>
                </td>
                <td className="px-4 py-3 text-gray-700 dark:text-gray-200">{item.doctorName ?? <span className="text-rose-600">Not recorded</span>}</td>
                <td className="px-4 py-3">
                  <span className={`inline-block rounded-full px-2.5 py-1 text-xs font-semibold ${STATE_STYLES[item.state]}`}>{STATE_LABELS[item.state]}</span>
                </td>
                <td className="px-4 py-3 text-xs text-gray-600 dark:text-gray-300">
                  {item.nextVisit && <p>Next: {formatKampala(item.nextVisit.startAt)}</p>}
                  {item.attendedVisits > 0 && <p>{item.attendedVisits} attended</p>}
                  {item.unrecordedVisits > 0 && <p className="text-amber-700 dark:text-amber-300">{item.unrecordedVisits} past visit{item.unrecordedVisits === 1 ? '' : 's'} without outcome</p>}
                  {!item.nextVisit && !item.attendedVisits && !item.unrecordedVisits && <p className="text-gray-400">None booked</p>}
                </td>
                <td className="px-4 py-3 text-right">
                  {(item.state === 'ready-to-book' || item.state === 'next-visit') && (
                    <button onClick={() => setBooking(item)} className="inline-flex items-center gap-1.5 rounded-lg bg-clinic-navy px-3 py-1.5 text-xs font-semibold text-white hover:opacity-90 dark:bg-blue-600">
                      <CalendarPlus size={13} /> {item.state === 'next-visit' ? 'Book next visit' : 'Book visit'}
                    </button>
                  )}
                  {(item.state === 'scheduled' || item.state === 'outcome-pending') && (
                    <div className="flex flex-col items-end gap-1">
                      <Link href={calendarHref} className="text-xs font-semibold text-blue-600 hover:underline">{item.state === 'outcome-pending' ? 'Record outcome on calendar' : 'View on calendar'}</Link>
                      <button onClick={() => setBooking(item)} className="text-xs font-semibold text-gray-500 hover:underline">Book additional visit</button>
                    </div>
                  )}
                  {item.state === 'scope-required' && (
                    <button onClick={() => { setClarifying(item); setScopeDecision('Accepted'); setScopeNote('') }} className="rounded-lg border border-amber-300 px-3 py-1.5 text-xs font-semibold text-amber-800 hover:bg-amber-50 dark:text-amber-300">
                      Clarify scope
                    </button>
                  )}
                  {item.state === 'review-required' && <Link href={followUpHref} className="text-xs font-semibold text-blue-600 hover:underline">Open dentist review</Link>}
                  {item.state === 'dentist-required' && <Link href={patientHref(item.patientId)} className="text-xs font-semibold text-blue-600 hover:underline">Record dentist on plan</Link>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <BookingDrawer
        open={!!booking}
        onClose={() => setBooking(null)}
        prefillPatient={booking ? { id: booking.patient.id, firstName: booking.patient.firstName, lastName: booking.patient.lastName, phone: booking.patient.phone } : undefined}
        treatment={bookingContext}
        onBooked={() => { setBooking(null); load() }}
      />
    </div>
  )
}
