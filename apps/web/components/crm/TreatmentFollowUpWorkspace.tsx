'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import TreatmentDraftAssistant from './TreatmentDraftAssistant'
import { ClipboardList, Download, RefreshCw } from 'lucide-react'

interface FollowUpPlan {
  id: string
  patientId: string
  patient: { firstName: string; lastName: string; patientNumber?: number; phone?: string | null }
  treatmentName: string
  stage: string
  status: string
  doctorName: string
  treatmentCategory?: string | null
  value?: number
  followUpAt: string | null
  followUpReason: string | null
  followUpNote: string | null
  notes: string | null
  patientDecision?: string | null
  decisionReason?: string | null
  coordinatorId?: string | null
  nextAction?: string | null
  clinicalReviewRequired?: boolean
  historicalReviewRequired?: boolean
  deferredContactAt?: string | null
  updatedAt?: string
}

// Date-only keys must be stable across browsers and locales.
function kampalaDateKey(value: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(value)
  const part = (type: string) => parts.find(p => p.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

function kampalaDateTimeInput(value: string): string {
  const date = new Date(value)
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Kampala', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(date)
  return `${kampalaDateKey(date)}T${time}`
}

function formatKampalaDateTime(value: string): string {
  return new Date(value).toLocaleString('en-GB', {
    timeZone: 'Africa/Kampala', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  })
}

const HISTORY_EVENT_LABELS: Record<string, string> = {
  COORDINATION_UPDATED: 'Coordination updated',
  TREATMENT_PRIORITY_REVIEW: 'Priority recommendation reviewed',
  CLINICAL_REVIEW_CLEARED: 'Clinical review cleared by dentist',
  FOLLOW_UP_UPDATED: 'Follow-up details updated',
  FOLLOW_UP_COMPLETED: 'Follow-up completed',
  FOLLOW_UP_RESCHEDULED: 'Follow-up rescheduled',
  FOLLOW_UP_DISMISSED: 'Follow-up dismissed',
  FOLLOW_UP_DRAFT_CREATED:'Follow-up draft prepared', FOLLOW_UP_DRAFT_APPROVED:'Draft approved', FOLLOW_UP_DRAFT_REJECTED:'Draft rejected', FOLLOW_UP_DRAFT_SEND_STARTED:'WhatsApp attempt recorded', FOLLOW_UP_DRAFT_SEND_ACCEPTED:'WhatsApp provider accepted', FOLLOW_UP_DRAFT_SEND_REVIEW:'WhatsApp send needs review',
}

const HISTORY_FIELD_LABELS: Record<string, string> = {
  patientDecision: 'Patient decision', decisionReason: 'Decision reason', nextAction: 'Next action',
  coordinatorId: 'Coordinator', followUpAt: 'Follow-up deadline', deferredContactAt: 'Patient-agreed contact',
  clinicalReviewRequired: 'Clinical hold', followUpNote: 'Follow-up note', followUpReason: 'Follow-up reason',
  doctorId: 'Presenting dentist changed', patientAgreedDeferredContact: 'Patient agreement recorded',
  draftResponse:'Staff contact outcome', source:'Draft source', channel:'Contact channel', edited:'Edited by staff', text:'Recorded draft text', suggestedNextStep:'Suggested next action',
}

// Readable summary of one immutable history event's recorded changes.
function historyChanges(values: unknown, previous: unknown, staff: { id: string; firstName: string; lastName: string }[]): [string, string][] {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return []
  const before = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous as Record<string, unknown> : {}
  return Object.entries(values as Record<string, unknown>).flatMap(([key, value]): [string, string][] => {
    const label = HISTORY_FIELD_LABELS[key]
    // Saving the form resubmits every field: show only values that actually changed.
    if (!label || (key in before && (before[key] ?? null) === (value ?? null))) return []
    if (value === null || value === '') return [[label, 'Cleared']]
    if (typeof value === 'boolean') return [[label, key === 'clinicalReviewRequired' ? (value ? 'Placed' : 'Cleared') : value ? 'Yes' : 'No']]
    if (key === 'coordinatorId') {
      const owner = staff.find(member => member.id === value)
      return [[label, owner ? `${owner.firstName} ${owner.lastName}` : 'Assigned staff member']]
    }
    if (key === 'doctorId') return [[label, 'Yes']]
    if ((key === 'followUpAt' || key === 'deferredContactAt') && typeof value === 'string') return [[label, formatKampalaDateTime(value)]]
    return [[label, String(value)]]
  })
}

export default function TreatmentFollowUpWorkspace({ patientHref, dentistReview = false }: { patientHref: (id: string) => string; dentistReview?: boolean }) {
  const [focusedPlan,setFocusedPlan]=useState('')
  useEffect(()=>{const params=new URLSearchParams(window.location.search);const plan=params.get('plan');if(plan){setFocusedPlan(plan);setView(params.get('historical')==='1'?'historical':'all')}},[])
  const [items, setItems] = useState<FollowUpPlan[]>([])
  const [triageItems, setTriageItems] = useState<FollowUpPlan[]>([])
  const [metrics, setMetrics] = useState<{ active: number; assignedWithNextAction: number; assignmentCoveragePct: number | null; overdue: number; unassigned: number; clinicalReviewHeld: number; onTimeCompletionPct: number | null; assessedFollowUps: number; completedOnTime: number } | null>(null)
  const [assistantMetrics,setAssistantMetrics]=useState<{prepared:number;approved:number;rejected:number;providerAccepted:number;outcomes:number;responses:number;assessedResponses:number;complaints:number;fallbacks:number;avgReviewMins:number|null}|null>(null)
  const [coordinators, setCoordinators] = useState<{ id: string; firstName: string; lastName: string }[]>([])
  const [ownerId, setOwnerId] = useState('')
  const [history, setHistory] = useState<{ eventType: string; actorId: string; actorName?: string | null; createdAt: string; previousValues?: unknown; newValues: unknown; outcome?: string | null }[]>([])
  const [historyFor, setHistoryFor] = useState<FollowUpPlan | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [view, setView] = useState<'due' | 'overdue' | 'upcoming' | 'all' | 'triage' | 'historical'>('all')
  const [ownerFilter, setOwnerFilter] = useState('all')
  const [doctorFilter, setDoctorFilter] = useState('')
  const [categoryFilter, setCategoryFilter] = useState('')
  const [decisionFilter, setDecisionFilter] = useState('')
  const [savingId, setSavingId] = useState<string | null>(null)
  const [editing, setEditing] = useState<FollowUpPlan | null>(null)
  const [draftFor,setDraftFor]=useState<FollowUpPlan|null>(null)
  const [draftOutcome,setDraftOutcome]=useState<{draftId:string;draftResponse:string}|null>(null)
  const [outcome, setOutcome] = useState('')
  const [outcomeNextAction, setOutcomeNextAction] = useState('')
  const [resolution, setResolution] = useState<'COMPLETED' | 'DISMISSED' | 'RESCHEDULED'>('COMPLETED')
  const [rescheduleDate, setRescheduleDate] = useState('')
  const [coordination, setCoordination] = useState<FollowUpPlan | null>(null)
  const [decision, setDecision] = useState('')
  const [reason, setReason] = useState('')
  const [nextAction, setNextAction] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [deferredDate, setDeferredDate] = useState('')
  const [patientAgreed, setPatientAgreed] = useState(false)
  const [reviewCleared, setReviewCleared] = useState(false)
  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const token = localStorage.getItem('cc_token')
      const response = await fetch('/api-proxy/pipeline/treatment?period=all', {
        headers: { Authorization: `Bearer ${token}` },
        cache: 'no-store',
      })
      if (!response.ok) throw new Error('Unable to load treatment follow-ups')
      const data = await response.json()
      if (!Array.isArray(data.followUps)) throw new Error('Invalid Treatment Pipeline response')
      setItems(data.followUps)
      setTriageItems(Array.isArray(data.coordinationNeedsAttention) ? data.coordinationNeedsAttention : [])
      setMetrics(data.coordinationMetrics || null)
      if(!dentistReview){
        const assistantResponse=await fetch('/api-proxy/pipeline/treatment/follow-up/draft-metrics',{headers:{Authorization:`Bearer ${token}`},cache:'no-store'}).catch(()=>null)
        if(assistantResponse?.ok)setAssistantMetrics(await assistantResponse.json())
      }
      const owners = await fetch('/api-proxy/pipeline/treatment/coordinators', { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (owners.ok) { const result = await owners.json(); setCoordinators(Array.isArray(result.coordinators) ? result.coordinators : []) }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load treatment follow-ups')
    } finally {
      setLoading(false)
    }
  }, [dentistReview])
  useEffect(() => { void load() }, [load])

  function downloadFollowUps() {
    if (loading || error || items.length === 0) return
    // Spreadsheet-safe CSV: quote cells, strip control characters and prevent formula execution.
    const cell = (value: unknown) => {
      const clean = String(value ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim()
      const safe = /^[=+@\-]/.test(clean) ? "'" + clean : clean
      return '"' + safe.replace(/"/g, '""') + '"'
    }
    const columns = ['Patient name', 'Phone number', 'Treatment / procedure', 'Follow-up date', 'Follow-up reason', 'Follow-up note', 'Status', 'Doctor']
    const rows = items.map(p => [
      [p.patient?.firstName, p.patient?.lastName].filter(Boolean).join(' '),
      p.patient?.phone ?? '',
      p.treatmentName,
      p.followUpAt ? new Date(p.followUpAt).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' }) : '',
      p.followUpReason ?? '',
      p.followUpNote ?? p.notes ?? '',
      p.status,
      p.doctorName,
    ])
    const csv = '\uFEFF' + [columns, ...rows].map(row => row.map(cell).join(',')).join('\r\n')
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }))
    const link = document.createElement('a')
    link.href = url
    link.download = 'code-clinic-treatment-followups-' + new Date().toISOString().slice(0, 10) + '.csv'
    document.body.appendChild(link)
    link.click()
    link.remove()
    URL.revokeObjectURL(url)
  }

  const today = kampalaDateKey(new Date())
  const cases = [...items, ...triageItems]
  const filtered = (view === 'triage' || view === 'historical' || view === 'all' ? cases : items).filter(item => {
    if (focusedPlan) return item.id===focusedPlan
    if ((view === 'historical') !== !!item.historicalReviewRequired) return false
    const hasOwner = coordinators.some(user => user.id === item.coordinatorId)
    if (ownerFilter !== 'all' && (hasOwner ? item.coordinatorId : 'unassigned') !== ownerFilter) return false
    if (doctorFilter && item.doctorName !== doctorFilter) return false
    if (categoryFilter && item.treatmentCategory !== categoryFilter) return false
    if (decisionFilter && (item.patientDecision || 'unrecorded') !== decisionFilter) return false
    if (view === 'triage') return !hasOwner || !item.nextAction?.trim() || !!item.clinicalReviewRequired
    if (view === 'all' || view === 'historical') return true
    if (!item.followUpAt) return false
    const day = kampalaDateKey(new Date(item.followUpAt))
    if (view === 'due') return day === today
    if (view === 'overdue') return Date.parse(item.followUpAt) < Date.now()
    return day > today
  })
  const saveOutcome = async (item: FollowUpPlan) => {
    if (!outcome.trim() || (resolution === 'RESCHEDULED' && !rescheduleDate)) return
    setSavingId(item.id)
    setError('')
    try {
      const token = localStorage.getItem('cc_token')
      const response = await fetch(`/api-proxy/pipeline/treatment/${item.id}/follow-up/resolve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ resolution, note: outcome.trim(), nextAction: outcomeNextAction.trim(), expectedUpdatedAt: item.updatedAt, ...(draftOutcome??{}), ...(resolution === 'RESCHEDULED' ? { rescheduleTo: `${rescheduleDate}:00+03:00` } : {}) }),
      })
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || 'Could not record outcome') }
      setEditing(null)
      setDraftOutcome(null)
      setOutcome('')
      await load()
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to save outcome') }
    finally { setSavingId(null) }
  }

  const editCoordination = (item: FollowUpPlan) => {
    setCoordination(item)
    setDecision(item.patientDecision || '')
    setOwnerId(item.coordinatorId || '')
    setReason(item.decisionReason || '')
    setNextAction(item.nextAction || '')
    setDueDate(item.followUpAt ? kampalaDateTimeInput(item.followUpAt) : '')
    setDeferredDate(item.deferredContactAt ? kampalaDateTimeInput(item.deferredContactAt) : '')
    setPatientAgreed(false)
    setReviewCleared(false)
  }
  const saveCoordination = async () => {
    if (!coordination) return
    if (dueDate && !['Declined', 'Deferred'].includes(decision) && coordination.clinicalReviewRequired && !reviewCleared) {
      setError('A dentist must clear the clinical hold before routine follow-up can be scheduled.')
      return
    }
    setSavingId(coordination.id)
    setError('')
    try {
      const response = await fetch(`/api-proxy/pipeline/treatment/${coordination.id}/coordination`, {
        method: 'PATCH',
        headers: { Authorization: `Bearer ${localStorage.getItem('cc_token')}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ patientDecision: decision || null, decisionReason: reason, nextAction, coordinatorId: ownerId || null, expectedUpdatedAt: coordination.updatedAt, followUpAt: dueDate && !['Declined', 'Deferred'].includes(decision) ? `${dueDate}:00+03:00` : null,
          ...(reviewCleared ? { clinicalReviewRequired: false } : {}),
          ...(decision === 'Deferred' && deferredDate !== (coordination.deferredContactAt ? kampalaDateTimeInput(coordination.deferredContactAt) : '')
            ? { deferredContactAt: deferredDate ? `${deferredDate}:00+03:00` : null, patientAgreedDeferredContact: patientAgreed }
            : {}),
        }),
      })
      if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || 'Could not save coordination') }
      setCoordination(null)
      await load()
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to save coordination') }
    finally { setSavingId(null) }
  }

  const showHistory = async (item: FollowUpPlan) => {
    setError('')
    try {
      const response = await fetch(`/api-proxy/pipeline/treatment/${item.id}/coordination-history`, { headers: { Authorization: `Bearer ${localStorage.getItem('cc_token')}` }, cache: 'no-store' })
      if (!response.ok) throw new Error('Unable to load coordination history')
      const data = await response.json()
      setHistory(Array.isArray(data.events) ? data.events : [])
      setHistoryFor(item)
    } catch (err) { setError(err instanceof Error ? err.message : 'Unable to load history') }
  }

  const pipelineHref = typeof window !== 'undefined' && window.location.pathname.startsWith('/receptionist')
    ? '/receptionist/treatment-pipeline' : dentistReview ? '/doctor/reports/treatment-pipeline' : '/treatment-pipeline'

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-extrabold text-gray-800 dark:text-white">
            <ClipboardList size={20} className="text-emerald-500" /> Treatment Follow-up
          </h1>
          <p className="text-sm text-gray-500 dark:text-white/50">
            Review treatment decisions, assigned coordinators and follow-up deadlines.
          </p>
        </div>
        <div className="flex items-center gap-3 text-sm">
          <button type="button" onClick={downloadFollowUps} disabled={loading || !!error || items.length === 0}
            className="flex items-center gap-1 rounded-lg border px-3 py-2 font-semibold disabled:opacity-50"
            title="Download all outstanding treatment follow-ups as an Excel-compatible CSV">
            <Download size={14} /> Download Excel report
          </button>
          <button type="button" onClick={() => void load()} disabled={loading}
            className="flex items-center gap-1 rounded-lg border px-3 py-2 disabled:opacity-50">
            <RefreshCw size={14} /> Refresh
          </button>
          {!dentistReview&&<Link href={(pipelineHref.startsWith('/receptionist')?'/receptionist':'')+'/crm/treatment-priority'} className="font-semibold text-blue-600 hover:underline">Treatment priorities</Link>}
          <Link href={pipelineHref} className="font-semibold text-blue-600 hover:underline">Open Treatment Pipeline</Link>
        </div>
      </div>
      {metrics && <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <div className="rounded-xl border p-3"><div className="text-xs text-gray-500">Current unresolved cases</div><div className="text-2xl font-bold dark:text-white">{metrics.active}</div></div>
        <div className="rounded-xl border p-3"><div className="text-xs text-gray-500">Owner + next action</div><div className="text-2xl font-bold dark:text-white">{metrics.assignmentCoveragePct === null ? '—' : `${metrics.assignmentCoveragePct}%`}</div><div className="text-xs text-gray-500">{metrics.assignedWithNextAction} cases · target 95%</div></div>
        <div className="rounded-xl border p-3"><div className="text-xs text-gray-500">Overdue</div><div className="text-2xl font-bold dark:text-white">{metrics.overdue}</div></div>
        <div className="rounded-xl border p-3"><div className="text-xs text-gray-500">Unassigned</div><div className="text-2xl font-bold dark:text-white">{metrics.unassigned}</div></div>
      </div>}
      {metrics && <p className="text-sm text-gray-600 dark:text-white/70">On-time completion: <strong>{metrics.onTimeCompletionPct === null ? 'Not yet measurable' : `${metrics.onTimeCompletionPct}%`}</strong> ({metrics.completedOnTime} of {metrics.assessedFollowUps} assessable deadlines in the last 30 Kampala calendar days, including overdue open work. Target 90%.)</p>}
      {assistantMetrics&&<details className="rounded-xl border px-3 py-2 text-sm dark:text-white"><summary className="cursor-pointer font-semibold">Follow-up assistant · last 30 days</summary><div className="mt-2 flex flex-wrap gap-x-5 gap-y-2 text-xs text-gray-600 dark:text-gray-300"><span>Prepared: <strong>{assistantMetrics.prepared}</strong></span><span>Approved: <strong>{assistantMetrics.approved}</strong></span><span>Rejected: <strong>{assistantMetrics.rejected}</strong></span><span>Average draft-to-approval: <strong>{assistantMetrics.avgReviewMins==null?'Not measured':assistantMetrics.avgReviewMins.toFixed(1)+' min'}</strong></span><span>Recorded outcomes: <strong>{assistantMetrics.outcomes}</strong></span><span>Response among recorded outcomes: <strong>{assistantMetrics.assessedResponses?Math.round(100*assistantMetrics.responses/assistantMetrics.assessedResponses)+'%':'Not measured'}</strong></span><span>Provider accepted: <strong>{assistantMetrics.providerAccepted}</strong></span><span>AI fallback: <strong>{assistantMetrics.fallbacks}</strong></span><span>Complaints: <strong>{assistantMetrics.complaints}</strong></span></div></details>}
      <div className="flex flex-wrap gap-2">{(['all', 'due', 'overdue', 'upcoming', 'triage', 'historical'] as const).map(key => <button key={key} type="button" onClick={() => setView(key)} className={`rounded-lg border px-3 py-2 text-sm ${view === key ? 'bg-blue-700 text-white' : 'bg-white text-gray-700'}`}>{key === 'due' ? 'Due today' : key === 'overdue' ? 'Overdue' : key === 'upcoming' ? 'Upcoming' : key === 'all' ? 'Current cases' : key === 'historical' ? 'Historical review' : 'Needs attention'}</button>)}</div>
      {draftFor && <TreatmentDraftAssistant planId={draftFor.id} patientName={draftFor.patient.firstName+' '+draftFor.patient.lastName} onClose={()=>{setDraftFor(null);void load()}} onOutcome={(draftId,draftResponse)=>{
        setDraftOutcome({draftId,draftResponse})
        setEditing(draftFor);setDraftFor(null);setOutcome('');setRescheduleDate('')
        setOutcomeNextAction(draftResponse==='CLINICAL_QUESTION'?'Ask the presenting dentist to review the patient’s question.':'')
        setResolution(['NO_ANSWER','CALL_BACK'].includes(draftResponse)?'RESCHEDULED':'COMPLETED')
      }}/>}
      {historyFor && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <section role="dialog" aria-modal="true" aria-labelledby="history-title" className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-900">
          <h2 id="history-title" className="text-lg font-bold dark:text-white">Coordination history</h2>
          <p className="mt-1 text-sm text-gray-500">{historyFor.patient.firstName} {historyFor.patient.lastName}</p>
          <div className="mt-4 max-h-80 space-y-3 overflow-y-auto">{history.length === 0 ? <p className="text-sm text-gray-500">No coordination events recorded yet.</p> : history.map((event, index) => <div key={index} className="rounded-lg border p-3 text-sm dark:text-white"><div className="font-semibold">{HISTORY_EVENT_LABELS[event.eventType] || event.eventType}</div><div className="text-xs text-gray-500">{event.actorName || 'Staff member'} · {formatKampalaDateTime(event.createdAt)} (Kampala)</div>{event.outcome && <p className="mt-2 whitespace-pre-wrap">Outcome: {event.outcome}</p>}<dl className="mt-2 space-y-1 text-xs">{historyChanges(event.newValues, event.previousValues, coordinators).map(([label, value]) => <div key={label}><dt className="inline font-semibold">{label}: </dt><dd className="inline break-words">{value}</dd></div>)}</dl></div>)}</div>
          <div className="mt-4 text-right"><button type="button" onClick={() => setHistoryFor(null)} className="rounded-lg border px-4 py-2 dark:text-white">Close</button></div>
        </section>
      </div>}
      {coordination && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
        <section role="dialog" aria-modal="true" aria-labelledby="coordination-title" className="w-full max-w-lg space-y-3 rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-900">
          <h2 id="coordination-title" className="text-lg font-bold dark:text-white">Edit treatment coordination</h2>
          <p className="text-sm text-gray-500">{coordination.patient.firstName} {coordination.patient.lastName} — {coordination.treatmentName}</p>
          <label className="block text-sm font-semibold dark:text-white">Patient decision</label>
          <select value={decision} onChange={e => setDecision(e.target.value)} className="w-full rounded-lg border p-2 text-gray-900"><option value="">Not recorded</option>{['Accepted', 'Partially Accepted', 'Undecided', 'Deferred', 'Declined'].map(d => <option key={d} value={d}>{d}</option>)}</select>
          <label className="block text-sm font-semibold dark:text-white">Assigned coordinator</label><select value={ownerId} onChange={e => setOwnerId(e.target.value)} className="w-full rounded-lg border p-2 text-gray-900"><option value="">Unassigned</option>{coordinators.map(user => <option key={user.id} value={user.id}>{user.firstName} {user.lastName}</option>)}</select>
          <label className="block text-sm font-semibold dark:text-white">Decision reason</label><textarea value={reason} maxLength={2000} onChange={e => setReason(e.target.value)} className="w-full rounded-lg border p-2 text-gray-900" rows={2} />
          <label className="block text-sm font-semibold dark:text-white">Next action</label><textarea value={nextAction} maxLength={2000} onChange={e => setNextAction(e.target.value)} className="w-full rounded-lg border p-2 text-gray-900" rows={2} />
          {coordination.clinicalReviewRequired && <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">Clinical review required. A doctor must clear this hold before routine follow-up can be scheduled.</p>}
          {dentistReview && (coordination.clinicalReviewRequired || coordination.historicalReviewRequired) && <label className="flex items-center gap-2 text-sm dark:text-white">
            <input type="checkbox" checked={reviewCleared} onChange={event => setReviewCleared(event.target.checked)} />
            I completed the clinical review and am clearing this hold
          </label>}
          {decision === 'Deferred' && <>
            <label htmlFor="deferred-contact" className="block text-sm font-semibold dark:text-white">Patient-agreed contact time (Kampala)</label>
            <input id="deferred-contact" type="datetime-local" value={deferredDate} onChange={event => { setDeferredDate(event.target.value); setPatientAgreed(false) }} className="w-full rounded-lg border p-2 text-gray-900" />
            {deferredDate && deferredDate !== (coordination.deferredContactAt ? kampalaDateTimeInput(coordination.deferredContactAt) : '') &&
              <label className="flex items-center gap-2 text-sm dark:text-white">
                <input type="checkbox" checked={patientAgreed} onChange={event => setPatientAgreed(event.target.checked)} />
                The patient agreed to this contact time. I recorded the agreement in the decision reason.
              </label>}
          </>}
          {!['Declined', 'Deferred'].includes(decision) && <>
            <label htmlFor="coordination-due-date" className="block text-sm font-semibold dark:text-white">Follow-up deadline (Kampala)</label>
            <input id="coordination-due-date" type="datetime-local" value={dueDate} onChange={event => setDueDate(event.target.value)} className="w-full rounded-lg border p-2 text-gray-900" />
          </>}
          <div className="flex justify-end gap-2"><button type="button" disabled={!!savingId} onClick={() => setCoordination(null)} className="rounded-lg border px-4 py-2 dark:text-white">Cancel</button><button type="button" disabled={!!savingId} onClick={() => void saveCoordination()} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50">Save changes</button></div>
        </section>
      </div>}
      {editing && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="presentation" onMouseDown={e => { if (e.target === e.currentTarget && !savingId){setEditing(null);setDraftOutcome(null)} }}>
        <section role="dialog" aria-modal="true" aria-labelledby="followup-outcome-title" className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-xl dark:bg-gray-900">
          <h2 id="followup-outcome-title" className="text-lg font-bold text-gray-900 dark:text-white">Record follow-up outcome</h2>{draftOutcome&&<p className="mt-2 rounded-lg bg-blue-50 p-2 text-sm text-blue-800">Linked to reviewed draft · {draftOutcome.draftResponse.replaceAll('_',' ').toLowerCase()}</p>}
          <p className="mt-1 text-sm text-gray-500">{editing.patient.firstName} {editing.patient.lastName} — {editing.treatmentName}</p>
          <label className="mt-4 block text-sm font-semibold text-gray-800 dark:text-white">Action</label>
          <select value={resolution} onChange={e => setResolution(e.target.value as typeof resolution)} className="mt-1 w-full rounded-lg border p-2 text-gray-900">
            <option value="COMPLETED">Completed follow-up</option><option value="RESCHEDULED">Reschedule follow-up</option><option value="DISMISSED">Dismiss follow-up</option>
          </select>
          {resolution === 'RESCHEDULED' && <><label className="mt-4 block text-sm font-semibold dark:text-white">New deadline (Kampala)</label><input type="datetime-local" value={rescheduleDate} onChange={e => setRescheduleDate(e.target.value)} className="mt-1 w-full rounded-lg border p-2 text-gray-900" /></>}
          <label htmlFor="outcome-next-action" className="mt-4 block text-sm font-semibold dark:text-white">Next action</label>
          <textarea id="outcome-next-action" value={outcomeNextAction} onChange={event => setOutcomeNextAction(event.target.value)}
            maxLength={2000} rows={2} className="mt-1 w-full rounded-lg border p-2 text-gray-900"
            required={editing.patientDecision === 'Undecided' && !editing.clinicalReviewRequired} />
          <label className="mt-4 block text-sm font-semibold dark:text-white">Outcome notes (required)</label>
          <textarea value={outcome} onChange={e => setOutcome(e.target.value)} maxLength={2000} rows={4} className="mt-1 w-full rounded-lg border p-2 text-gray-900" placeholder="What happened and what was agreed?" />
          <div className="mt-5 flex justify-end gap-2"><button type="button" disabled={!!savingId} onClick={() => {setEditing(null);setDraftOutcome(null)}} className="rounded-lg border px-4 py-2 dark:text-white">Cancel</button><button type="button" disabled={!!savingId || !outcome.trim() || (resolution === 'RESCHEDULED' && !rescheduleDate) || (editing.patientDecision === 'Undecided' && resolution !== 'DISMISSED' && !outcomeNextAction.trim())} onClick={() => void saveOutcome(editing)} className="rounded-lg bg-blue-700 px-4 py-2 font-semibold text-white disabled:opacity-50">{savingId ? 'Saving…' : 'Save outcome'}</button></div>
        </section>
      </div>}
      <div className="flex flex-wrap items-center gap-3"><label htmlFor="followup-owner" className="text-sm font-semibold dark:text-white">Coordinator</label><select id="followup-owner" value={ownerFilter} onChange={e => setOwnerFilter(e.target.value)} className="rounded-lg border bg-white px-3 py-2 text-sm text-gray-900"><option value="all">All coordinators</option><option value="unassigned">Unassigned</option>{coordinators.map(user => <option key={user.id} value={user.id}>{user.firstName} {user.lastName}</option>)}</select></div>
      <div className="flex flex-wrap gap-3">
        <select aria-label="Presenting dentist" value={doctorFilter} onChange={event => setDoctorFilter(event.target.value)} className="rounded-lg border bg-white px-3 py-2 text-sm text-gray-900">
          <option value="">All presenting dentists</option>
          {[...new Set(cases.map(item => item.doctorName))].sort().map(name => <option key={name}>{name}</option>)}
        </select>
        <select aria-label="Treatment category" value={categoryFilter} onChange={event => setCategoryFilter(event.target.value)} className="rounded-lg border bg-white px-3 py-2 text-sm text-gray-900">
          <option value="">All treatment categories</option>
          {[...new Set(cases.flatMap(item => item.treatmentCategory ? [item.treatmentCategory] : []))].sort().map(category => <option key={category}>{category}</option>)}
        </select>
        <select aria-label="Patient decision" value={decisionFilter} onChange={event => setDecisionFilter(event.target.value)} className="rounded-lg border bg-white px-3 py-2 text-sm text-gray-900">
          <option value="">All patient decisions</option>
          <option value="unrecorded">Decision not recorded</option>
          {['Accepted', 'Partially Accepted', 'Undecided', 'Deferred', 'Declined'].map(value => <option key={value}>{value}</option>)}
        </select>
      </div>
      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
        {error} <button type="button" onClick={() => void load()} className="ml-2 underline">Retry</button>
      </div>}
      {focusedPlan&&<div className="rounded-lg border p-2 text-sm">Showing selected procedure. <button className="text-blue-600 underline" onClick={()=>setFocusedPlan('')}>Show all cases</button></div>}
      {loading ? <p className="text-sm text-gray-500">Loading live follow-ups…</p> : !error && filtered.length === 0
        ? <p className="rounded-xl border bg-white p-8 text-sm text-gray-500 dark:bg-white/5">{view === 'triage' ? 'No cases need review for these filters.' : 'No cases match these filters.'}</p>
        : !error && <div className="overflow-x-auto rounded-2xl border border-gray-100 bg-white dark:border-white/10 dark:bg-white/5">
          <div className="border-b px-4 py-3 text-sm font-semibold text-gray-700 dark:text-white">{filtered.length} {filtered.length === 1 ? 'case' : 'cases'}</div>
          <table className="w-full text-left text-sm">
            <thead className="bg-gray-50 text-xs text-gray-500 dark:bg-white/5"><tr>
              <th className="px-4 py-3">Patient</th><th className="px-4 py-3">Treatment / Notes</th>
              <th className="px-4 py-3">Follow-up Date</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Doctor</th><th className="px-4 py-3">Coordination</th><th className="px-4 py-3">Action</th>
            </tr></thead>
            <tbody className="divide-y divide-gray-100 dark:divide-white/10">
              {filtered.map(p => <tr key={p.id}>
                <td className="px-4 py-3"><Link href={patientHref(p.patientId)} className="font-semibold text-blue-700 hover:underline dark:text-blue-300">
                  {p.patient?.firstName} {p.patient?.lastName}</Link>
                  {p.patient?.patientNumber != null && <div className="text-xs text-gray-400">CC-{String(p.patient.patientNumber).padStart(4, '0')}</div>}</td>
                <td className="px-4 py-3 text-gray-700 dark:text-white/80">
                  <div className="font-semibold">{p.treatmentName}</div>
                  {p.value != null && p.value > 0 && <div className="text-xs">UGX {p.value.toLocaleString('en-UG')}</div>}
                  {p.followUpReason && <div className="text-xs">Reason: {p.followUpReason}</div>}
                  {p.followUpNote && <div className="text-xs">Follow-up: {p.followUpNote}</div>}
                  {p.notes && <div className="text-xs">Treatment: {p.notes}</div>}
                </td>
                <td className="px-4 py-3 text-gray-600 dark:text-white/70">{p.deferredContactAt ? `Patient-agreed contact: ${new Date(p.deferredContactAt).toLocaleString('en-GB', { timeZone: 'Africa/Kampala' })}` : p.followUpAt ? new Date(p.followUpAt).toLocaleString('en-GB', { timeZone: 'Africa/Kampala', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'}</td>
                <td className="px-4 py-3 text-gray-600 dark:text-white/70">{p.status}<div className="text-xs text-gray-400">{p.stage}</div></td>
                <td className="px-4 py-3 text-gray-600 dark:text-white/70">{p.doctorName || 'Unassigned'}</td>
                <td className="px-4 py-3 text-xs"><div>{p.patientDecision || 'Decision not recorded'}</div>{p.decisionReason && <div>{p.decisionReason}</div>}{(p.clinicalReviewRequired || p.historicalReviewRequired) && <div>Clinical review required</div>}<div>{p.nextAction || 'Next action not recorded'}</div><div>{p.coordinatorId ? (coordinators.find(u => u.id === p.coordinatorId)?.firstName || 'Assigned') + ' ' + (coordinators.find(u => u.id === p.coordinatorId)?.lastName || '') : 'Coordinator unassigned'}</div></td>
                <td className="px-4 py-3"><div className="flex flex-col gap-2">{(!p.historicalReviewRequired || dentistReview) && <button type="button" onClick={() => editCoordination(p)} className="rounded-lg border px-3 py-2 text-xs font-semibold dark:text-white">Edit coordination</button>}<button type="button" onClick={() => void showHistory(p)} className="rounded-lg border px-3 py-2 text-xs dark:text-white">History</button>{!dentistReview && p.followUpAt && <button type="button" onClick={()=>setDraftFor(p)} className="rounded-lg border border-blue-200 px-3 py-2 text-xs font-semibold text-blue-700 dark:text-blue-300">Follow-up assistant</button>}{p.followUpAt && !p.clinicalReviewRequired && <button type="button" disabled={savingId === p.id} onClick={() => { setDraftOutcome(null);setEditing(p); setOutcome(''); setOutcomeNextAction(''); setResolution('COMPLETED'); setRescheduleDate('') }} className="rounded-lg bg-blue-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50">Record outcome</button>}</div></td>
              </tr>)}
            </tbody>
          </table>
        </div>}
    </div>
  )
}
