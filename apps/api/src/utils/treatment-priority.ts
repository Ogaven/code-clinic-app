import { createHash } from 'node:crypto'
import { treatmentSchedulingState, treatmentVisitSummary, hasAccountableSchedulingTask, type LinkedVisit } from './treatment-booking'
import { NON_ACTIONABLE_STATUSES, treatmentCurrentCaseStart, TREATMENT_REVIEW_ACTIVATION_EVENTS } from './treatment-followup'
import { recordedTreatmentDecisions, type ReportEvent } from '../services/treatment-conversion.service'

export const PRIORITIES = ['Review required', 'Time sensitive', 'Next action', 'Routine'] as const
export type Priority = typeof PRIORITIES[number]
export const PRIORITY_REVIEW_EVENT = 'TREATMENT_PRIORITY_REVIEW'
export const PRIORITY_EVENT_TYPES = ['TREATMENT_PRESENTED', 'COORDINATION_UPDATED', ...TREATMENT_REVIEW_ACTIVATION_EVENTS, PRIORITY_REVIEW_EVENT]
const DAY = 86_400_000
export const REVIEW_DURATION_MS = 7 * DAY
export const PRIORITY_ACTIONS = ['DISMISS', 'OVERRIDE', 'RESTORE', 'USEFUL', 'INCORRECT'] as const

export type PriorityEvent = ReportEvent & { actorId?: string; outcome?: string | null }
export type PriorityVisit = LinkedVisit & { patientId: string; staffConfirmedAt: Date | null }
export interface PriorityPlan {
  id: string; patientId: string; doctorId: string | null; serviceId: string | null
  status: string; patientDecision: string | null; clinicalReviewRequired: boolean
  createdAt: Date; followUpAt: Date | null; deferredContactAt: Date | null
  coordinatorId: string | null; nextAction: string | null
  patient: { isActive: boolean }
  appointments: PriorityVisit[]
  coordinationEvents: PriorityEvent[]
}
export interface PriorityTask { status: string; assignedToId: string | null; dueAt: Date | null; description: string | null }
export interface Rule {
  code: string; reason: string; action: string; priority: Priority
  protected: boolean; destination: 'followup' | 'scheduling' | 'patient'
  anchorAt: Date | null; fingerprint: string
}
export interface ReviewedRule extends Rule {
  defaultPriority: Priority; dismissed: boolean; expiresAt: string | null
  reviewReason: string | null; reviewedBy: string | null
  feedback: 'USEFUL' | 'INCORRECT' | null
}

export function priorityFields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function evaluateTreatmentPriority(plan: PriorityPlan, opts: {
  now: Date; owners: ReadonlySet<string>; dentistAvailable: boolean; serviceAvailable: boolean; task: PriorityTask | null
}): { historical: boolean; rules: Rule[]; decisionDays: number | null } {
  const { now, owners, dentistAvailable, serviceAvailable, task } = opts
  const history = plan.coordinationEvents.filter(e => e.createdAt <= now).sort((a,b) => +a.createdAt - +b.createdAt)
  const decisions = recordedTreatmentDecisions(history)
  const latest = decisions[decisions.length-1]
  const presentation = history.find(e => e.eventType === 'TREATMENT_PRESENTED')?.createdAt ?? null
  const firstDecision = decisions.find(d => d.decision !== null && d.decision !== 'Undecided' && !!presentation && d.at >= presentation)
  const decisionDays = firstDecision && presentation && !decisions.some(d => d.decision !== null && d.at < presentation) ? (+firstDecision.at - +presentation) / DAY : null
  const historical = !plan.followUpAt && plan.createdAt < treatmentCurrentCaseStart(now) &&
    !history.some(e => TREATMENT_REVIEW_ACTIVATION_EVENTS.includes(e.eventType))
  const rules: Rule[] = []
  const result = { historical, rules, decisionDays }
  if (!plan.patient.isActive || NON_ACTIONABLE_STATUSES.includes(plan.status) || plan.patientDecision === 'Declined') return result
  const visits = [...plan.appointments].sort((a,b) => a.id.localeCompare(b.id))
  const ownerValid = !!plan.coordinatorId && owners.has(plan.coordinatorId)
  const taskAssigned = !!task && task.status === 'OPEN' && hasAccountableSchedulingTask({coordinatorId:task.assignedToId,followUpAt:task.dueAt,nextAction:task.description},owners)
  const evidence = [plan.id, plan.patientId, plan.doctorId, plan.serviceId, plan.status, plan.patientDecision,
    plan.clinicalReviewRequired, plan.followUpAt, plan.deferredContactAt, plan.coordinatorId, plan.nextAction, ownerValid,
    dentistAvailable, serviceAvailable, historical, latest ?? null, presentation, task, taskAssigned, visits]
  const add = (code: string, reason: string, action: string, priority: Priority, destination: Rule['destination'], anchorAt: Date | null = null, protect = false) => {
    const fingerprint = createHash('sha256').update(JSON.stringify([evidence, code, priority, anchorAt])).digest('hex')
    rules.push({code,reason,action,priority,destination,anchorAt,protected:protect,fingerprint})
  }
  if (plan.clinicalReviewRequired) {
    add('CLINICAL_REVIEW', 'A clinician review hold is recorded.', 'Ask the responsible dentist to review the case. Do not book or initiate routine contact while held.', 'Review required','followup',null,true)
    return {...result,historical:false}
  }
  if (historical) {
    add('HISTORICAL_REVIEW','This is an older procedure without a current follow-up or recorded reactivation.','Review the record with the treating dentist before any scheduling or contact.','Review required','followup',null,true)
    return result
  }
  if (visits.some(v => v.patientId !== plan.patientId)) {
    add('LINK_MISMATCH','A linked appointment has a different patient identity.','Ask authorized staff to reconcile the procedure and appointment links before any contact or booking.','Review required','patient',null,true)
    return result
  }
  if (plan.status === 'On Hold') {
    add('ON_HOLD','Treatment is on hold.','Review the recorded hold and next step with the treating dentist. Do not initiate routine contact.','Review required','followup',null,true)
    return result
  }
  if ((latest?.decision ?? null) !== plan.patientDecision) {
    add('DECISION_MISMATCH','The current patient decision is not supported by the recorded decision history.','Verify and document the decision before using it to schedule or contact the patient.','Review required','followup',null,true)
    return result
  }
  if (plan.patientDecision === 'Deferred') {
    const agreement = [...history].reverse().find(e => ['COORDINATION_UPDATED','CLINICAL_REVIEW_CLEARED'].includes(e.eventType) && 'deferredContactAt' in priorityFields(e.newValues))
    const values = priorityFields(agreement?.newValues)
    const agreed = !!plan.deferredContactAt && values.patientAgreedDeferredContact === true && values.deferredContactAt === plan.deferredContactAt.toISOString()
    if (!agreed) add('DEFERRED_REVIEW','No verified patient-agreed return date matches the deferred decision.','Review the agreement internally. Do not initiate outreach.','Review required','followup',null,true)
    else if (plan.deferredContactAt! <= now) add('DEFERRED_DUE','The documented patient-agreed contact date has arrived.','Review the agreement and current contact preferences before staff decide whether to contact.','Time sensitive','followup',plan.deferredContactAt)
    return result
  }
  if (!dentistAvailable || !serviceAvailable) {
    add('INCOMPLETE_RECORD', !dentistAvailable && !serviceAvailable ? 'An available treating dentist and recorded service are missing.' : !dentistAvailable ? 'The treating dentist is missing or inactive.' : 'The procedure service is missing or unavailable.', 'Ask staff to correct the record; do not guess a dentist or service.','Review required','patient',null,true)
    return result
  }
  const state = treatmentSchedulingState(plan, false, visits, now)
  if (state === 'ready-to-book' || state === 'next-visit') {
    add(state === 'ready-to-book' ? 'ACCEPTED_UNBOOKED' : 'NEXT_VISIT', state === 'ready-to-book' ? 'A recorded acceptance has no current linked visit.' : 'A previous visit was attended and the accepted procedure remains open without another visit.', 'Open scheduling and verify the patient’s availability before offering an appropriate slot.','Next action','scheduling',latest?.at ?? null)
    if (!taskAssigned) add('SCHEDULING_OWNER','No open scheduling task has an eligible assignee, deadline and action.','Assign an accountable scheduling task to an eligible staff member.','Next action','scheduling')
    else if (task?.dueAt && task.dueAt < now) add('SCHEDULING_OVERDUE','The assigned scheduling task is past its deadline.','Review the owner’s worklist and agree the next action.','Time sensitive','scheduling',task.dueAt)
  } else if (state === 'outcome-pending') {
    add('VISIT_OUTCOME','A past linked visit has no recorded outcome.','Verify what happened at the visit before arranging another appointment.','Review required','scheduling',null,true)
  } else if (state === 'scope-required') {
    add('PARTIAL_SCOPE','The patient has recorded partial acceptance, not acceptance of the full procedure.','Clarify and record the accepted scope with the treating dentist and patient.','Review required','followup',latest?.at ?? null,true)
  }
  const upcoming = treatmentVisitSummary(visits,now).upcoming.filter(v => v.startAt >= now && v.status === 'PENDING' && !(v as PriorityVisit).staffConfirmedAt)
  if (upcoming.length) {
    const appointment = upcoming[0]
    add('UNCONFIRMED_VISIT','An upcoming linked appointment is pending and has no staff confirmation.','Review the exact appointment and confirm only through the clinic’s existing verified contact workflow.', +appointment.startAt - +now <= 2*DAY ? 'Time sensitive' : 'Next action','patient',appointment.startAt)
  }
  if (plan.followUpAt && plan.followUpAt < now) add('OVERDUE_FOLLOWUP','The recorded follow-up deadline has passed.','Review the case and the documented contact preference, then record the staff action.','Time sensitive','followup',plan.followUpAt)
  else if (plan.followUpAt && +plan.followUpAt - +now <= DAY) add('DUE_SOON','The recorded follow-up deadline is within 24 hours.','Review the planned next action and assign staff time.','Next action','followup',plan.followUpAt)
  if (plan.patientDecision === null || plan.patientDecision === 'Undecided') {
    const since = latest?.decision === 'Undecided' ? latest.at : presentation
    if (!since) add('MISSING_PRESENTATION','No explicit presentation or decision date is recorded.','Check whether treatment was presented and document the patient’s decision when known.','Routine','followup')
    else if (+now - +since >= 14*DAY) add('PENDING_DECISION','The recorded presentation or undecided decision is at least 14 days old.','Review the patient’s decision and preferences; offer information or arrange dentist review if requested.','Next action','followup',since)
  }
  if ((!ownerValid || !plan.nextAction?.trim() || (!plan.followUpAt && state !== 'scheduled')) && state !== 'ready-to-book' && state !== 'next-visit') {
    add('FOLLOWUP_OWNER','The procedure lacks an eligible owner, documented next action or required follow-up deadline.','Allocate responsibility and record the appropriate action and deadline.','Routine','followup')
  }
  return result
}

export function applyPriorityReviews(rules: Rule[], events: PriorityEvent[], now: Date): ReviewedRule[] {
  const history = events.filter(e => e.eventType === PRIORITY_REVIEW_EVENT && e.createdAt <= now).sort((a,b) => +a.createdAt - +b.createdAt)
  return rules.map(rule => {
    const matching = history.filter(e => {const v=priorityFields(e.newValues);return v.ruleCode===rule.code&&v.fingerprint===rule.fingerprint})
    const latest = [...matching].reverse().find(e => ['DISMISS','OVERRIDE','RESTORE'].includes(String(priorityFields(e.newValues).action)))
    const feedbackEvent = [...matching].reverse().find(e => ['USEFUL','INCORRECT'].includes(String(priorityFields(e.newValues).action)))
    const v = priorityFields(latest?.newValues)
    const active = !!latest && typeof v.expiresAt === 'string' && new Date(v.expiresAt) > now
    const requested = PRIORITIES.find(p => p === v.priority)
    const overridden = active && v.action === 'OVERRIDE' && requested && (!rule.protected || PRIORITIES.indexOf(requested) <= PRIORITIES.indexOf(rule.priority))
    const dismissed = active && v.action === 'DISMISS' && !rule.protected
    return {...rule,defaultPriority:rule.priority,priority:overridden?requested:rule.priority,dismissed,
      expiresAt:dismissed||overridden?String(v.expiresAt):null,
      reviewReason:dismissed||overridden?latest?.outcome??null:null,
      reviewedBy:dismissed||overridden?latest?.actorId??null:null,
      feedback:feedbackEvent?priorityFields(feedbackEvent.newValues).action as 'USEFUL'|'INCORRECT':null}
  })
}
