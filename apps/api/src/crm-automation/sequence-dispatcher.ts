import { hasOpenWhatsAppWindow } from '../ai-suite/whatsapp/customer-service-window'
// ─────────────────────────────────────────────────────────────────────────
// CRM Automation — scheduled touch dispatcher (Part C execution).
//
// Enrollment (who gets in) is event-driven (automation-events.service.ts).
// This file is the unavoidably time-based half: once a patient/lead is
// enrolled, "day 3", "day 7-10", "day 30" touches are calendar facts, not
// events — nothing in the codebase can turn "wait N days" into a discrete
// trigger without eventually checking a clock. This mirrors the exact
// [status, scheduledFor] polling idiom already used by OutboundQueue and
// AiScheduledMessage elsewhere in this app; it is intentionally NOT used to
// decide who to enroll (see the file above for that).
// ─────────────────────────────────────────────────────────────────────────
import { prisma } from '../lib/prisma'
import { sendOrSimulate } from './dry-run'
import { getChannelConsentStatus, hasExplicitOptIn } from './consent-log.service'
import { decideLeadSend, isAllowed } from './lead-consent.service'
import { reprocessUnprocessedEvents } from './automation-events.service'
import { sendWhatsAppMessage, sendWhatsAppTemplate } from '../ai-suite/whatsapp/whatsapp.service'
import { sendSMS } from '../ai-suite/sms/sms.service'
import { resolveMetaTemplateSlot } from './sequence-meta-templates'
import type { ScheduledTouch, SequenceEnrollment, SequenceTouchTemplate, SequenceDefinition, Patient } from '@prisma/client'

type DueTouch = ScheduledTouch & {
  enrollment: SequenceEnrollment
  touchTemplate: SequenceTouchTemplate & { sequence: SequenceDefinition }
  patient: Patient | null
}

function renderTemplate(template: string, firstName: string, lastName: string): string {
  return template.replace(/\{firstName\}/g, firstName).replace(/\{lastName\}/g, lastName)
}

async function sendViaChannel(channel: string, to: string, body: string): Promise<void> {
  if (channel === 'WHATSAPP') { await sendWhatsAppMessage(to, body); return }
  if (channel === 'SMS')      { await sendSMS(to, body); return }
  throw new Error(`[CrmAutomation] Channel "${channel}" has no real send path wired for sequence touches yet`)
}

// Fail-closed Meta template gating for the 3 patient sequences in
// sequence-meta-templates.ts (recall/treatment follow-up). Free-text
// WhatsApp sends only deliver within Meta's 24h customer-service window
// (i.e. the patient messaged us in the last 24h). Outside it, Meta requires
// an APPROVED template — mirrors the exact fail-closed pattern already used
// by ai-suite/scheduler/followup.service.ts's appointment-confirmation send.
async function resolveRecipient(touch: DueTouch): Promise<{ to: string; firstName: string; lastName: string } | null> {
  if (touch.patient) {
    return { to: touch.patient.phone, firstName: touch.patient.firstName, lastName: touch.patient.lastName }
  }
  if (touch.enrollment.leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: touch.enrollment.leadId } })
    if (lead?.phone) {
      const [firstName, ...rest] = (lead.name || 'there').trim().split(/\s+/)
      return { to: lead.phone, firstName, lastName: rest.join(' ') }
    }
  }
  return null
}

// Pure eligibility guard, kept independently testable so converted leads
// never re-enter the outbound nurture path through a stale enrollment.
export function shouldStopLeadNurture(lead: { status: string; convertedToPatientId: string | null } | null): boolean {
  return !lead || lead.status === 'CONVERTED' || !!lead.convertedToPatientId
}

export async function processDueScheduledTouches(limit = 200): Promise<{ processed: number; sent: number; dryRun: number; skipped: number }> {
  const due = (await prisma.scheduledTouch.findMany({
    where:   { status: 'PENDING', scheduledFor: { lte: new Date() }, enrollment: { OR: [{ leadId:null }, { lead: { acquisitionCategory:'NEW_PATIENT' } }] } },
    take:    limit,
    include: { enrollment: true, touchTemplate: { include: { sequence: true } }, patient: true },
  })) as DueTouch[]

  let sent = 0, dryRunCount = 0, skipped = 0

  for (const touch of due) {
    if (touch.enrollment.status !== 'ACTIVE') {
      await prisma.scheduledTouch.update({
        where: { id: touch.id },
        data:  { status: 'CANCELLED', resultDetail: 'enrollment_not_active' },
      })
      skipped++
      continue
    }

    // Fail closed for leads already converted to patients, even if a prior
    // post-commit enrollment-exit attempt failed. Never send lead nurture to
    // a converted patient. Cancel this pending touch and repair enrollment.
    if (touch.enrollment.leadId) {
      const currentLead = await prisma.lead.findUnique({
        where: { id: touch.enrollment.leadId },
        select: { status: true, convertedToPatientId: true, acquisitionCategory: true },
      })
      if (currentLead?.acquisitionCategory && currentLead.acquisitionCategory !== 'NEW_PATIENT') {
        skipped++
        continue
      }
      if (shouldStopLeadNurture(currentLead)) {
        await prisma.$transaction(async tx => {
          await tx.scheduledTouch.updateMany({
            where: { id: touch.id, status: 'PENDING' },
            data: { status: 'CANCELLED', resultDetail: 'lead_converted_or_missing' },
          })
          await tx.sequenceEnrollment.updateMany({
            where: { id: touch.enrollmentId, status: 'ACTIVE' },
            data: { status: 'EXITED_BOOKED', exitReason: 'lead_converted_recovery', exitedAt: new Date() },
          })
          await tx.scheduledTouch.updateMany({
            where: { enrollmentId: touch.enrollmentId, status: 'PENDING' },
            data: { status: 'CANCELLED', resultDetail: 'lead_converted_recovery' },
          })
        })
        skipped++
        continue
      }
    }

    // Re-check clinical eligibility immediately before any recall send.
    // A booked hygiene visit, interval removal, deactivation, or stale tag
    // must prevent an already-enrolled patient from receiving a recall.
    if (touch.patientId && touch.touchTemplate.sequence.triggerEventType === 'recall_status_changed') {
      const { isConfirmedRecallDue } = await import('./recall-eligibility.service')
      if (!(await isConfirmedRecallDue(touch.patientId))) {
        await prisma.scheduledTouch.update({
          where: { id: touch.id },
          data: { status: 'SKIPPED', resultDetail: 'recall_clinical_eligibility_not_confirmed' },
        })
        skipped++
        continue
      }
    }

    const recipient = await resolveRecipient(touch)
    if (!recipient) {
      await prisma.scheduledTouch.update({
        where: { id: touch.id },
        data:  { status: 'SKIPPED', resultDetail: 'no_recipient_address' },
      })
      skipped++
      continue
    }

    const channel = touch.touchTemplate.channel

    if ((channel === 'SMS' || channel === 'WHATSAPP')) {
      const isMarketing = touch.touchTemplate.sequence.isMarketing

      if (touch.patientId) {
        // Marketing-classified sequences (the default for new ones — see
        // SequenceDefinition.isMarketing) require a REAL logged opt-in, never
        // the legacy default-opt-in fallback used for operational comms
        // elsewhere in this codebase. See the compliance note in
        // consent-log.service.ts for the full rationale.
        const consented = isMarketing
          ? await hasExplicitOptIn(touch.patientId, channel as 'SMS' | 'WHATSAPP')
          : await getChannelConsentStatus(touch.patientId, channel as 'SMS' | 'WHATSAPP')
        if (!consented) {
          await prisma.scheduledTouch.update({
            where: { id: touch.id },
            data:  { status: 'SKIPPED', resultDetail: isMarketing ? 'no_explicit_opt_in' : 'consent_declined' },
          })
          skipped++
          continue
        }
      } else if (touch.enrollment.leadId) {
        // Lead-targeted sequence touch — never bypass the centralized lead
        // consent decision, same as every other lead-directed send path
        // (acknowledgement, SLA-30, backlog campaign).
        const decision = await decideLeadSend(touch.enrollment.leadId, channel as 'SMS' | 'WHATSAPP', isMarketing ? 'MARKETING' : 'OPERATIONAL')
        if (!isAllowed(decision)) {
          await prisma.scheduledTouch.update({
            where: { id: touch.id },
            data:  { status: 'SKIPPED', resultDetail: decision.reason },
          })
          skipped++
          continue
        }
      }
    }

    const body = renderTemplate(touch.touchTemplate.messageTemplate, recipient.firstName, recipient.lastName)

    // Meta template fail-closed gate — only applies to touches mapped in
    // sequence-meta-templates.ts. Every other sequence/channel is completely
    // unaffected and keeps sending free-text exactly as before.
    let realSend: () => Promise<unknown> = () => sendViaChannel(channel, recipient.to, body)
    if (channel === 'WHATSAPP' && touch.patientId) {
      const metaSlot = resolveMetaTemplateSlot(touch.touchTemplate.sequence.key, touch.touchTemplate.order)
      if (metaSlot) {
        const withinWindow = await hasOpenWhatsAppWindow(recipient.to)
        if (!withinWindow) {
          const templateName = process.env[metaSlot.envVar]
          if (!templateName) {
            console.warn(`[CrmAutomation] BLOCKED_TEMPLATE_REQUIRED for touch ${touch.id} (${touch.touchTemplate.sequence.key} order ${touch.touchTemplate.order}) — outside the 24h WhatsApp session window and ${metaSlot.envVar} not configured. No free-text fallback attempted.`)
            await prisma.scheduledTouch.update({
              where: { id: touch.id },
              data:  { status: 'SKIPPED', resultDetail: 'blocked_template_required' },
            })
            skipped++
            continue
          }
          // Outside the window, only a template send is attempted — never
          // fall back to free text, which Meta would reject anyway.
          realSend = () => sendWhatsAppTemplate(recipient.to, templateName, [recipient.firstName], false)
        }
      }
    }

    if (channel === 'WHATSAPP') {
      const claimed = await prisma.scheduledTouch.updateMany({
        where: { id: touch.id, status: 'PENDING' },
        data: { status: 'PROCESSING', resultDetail: 'whatsapp_attempt_claimed' },
      })
      // Never automatically retry a claimed touch after an ambiguous crash.
      if (!claimed.count) continue
    }

    let result
    try {
      const feature = touch.touchTemplate.sequence.isMarketing ? 'MARKETING' : 'OPERATIONAL'
      result = await sendOrSimulate(feature, channel as 'SMS' | 'WHATSAPP' | 'EMAIL', recipient.to, body, realSend)
    } catch (err: any) {
      await prisma.scheduledTouch.update({
        where: { id: touch.id },
        data:  { status: 'FAILED', resultDetail: err?.message || 'send_failed' },
      })
      continue
    }

    if (result.dryRun) dryRunCount++; else sent++

    await prisma.scheduledTouch.update({
      where: { id: touch.id },
      data: {
        status:       result.dryRun ? 'DRY_RUN' : 'SENT',
        sentAt:       new Date(),
        dryRun:       result.dryRun,
        resultDetail: result.dryRun ? 'dry_run_no_real_send' : 'sent',
      },
    })

    if (touch.patientId) {
      await prisma.nurtureLog.create({
        data: {
          patientId: touch.patientId,
          channel,
          message: body,
          status:  result.dryRun ? 'DRY_RUN' : 'SENT',
          sentAt:  new Date(),
        },
      })
    }

    const remaining = await prisma.scheduledTouch.count({
      where: { enrollmentId: touch.enrollmentId, status: { in: ['PENDING', 'PROCESSING'] } },
    })
    if (remaining === 0) {
      await prisma.sequenceEnrollment.update({
        where: { id: touch.enrollmentId },
        data:  { status: 'COMPLETED', exitedAt: new Date() },
      })
    }
  }

  // Crash-recovery safety net for event emission — see automation-events.service.ts.
  await reprocessUnprocessedEvents()

  return { processed: due.length, sent, dryRun: dryRunCount, skipped }
}