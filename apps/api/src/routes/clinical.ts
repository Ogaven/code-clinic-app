import { correctCompletedTreatment, TreatmentCorrectionError } from '../services/correct-completed-treatment'
import { recordCompletedTreatment } from '../services/record-completed-treatment'
import { trackProviderUsage } from '../lib/track-provider-usage'
import { Router } from 'express'
import { requireAuth } from '../middleware/auth'
import { doctorOrAdmin, clinicalStaff } from '../middleware/rbac'
import OpenAI from 'openai'
import multer from 'multer'
import { uploadAvatar, getPublicUrl } from '../services/storage/r2'
import { prisma } from '../lib/prisma'
import { logAudit } from '../services/audit.service'
import { authenticatedDoctorId, requireDoctorPatientAccess } from '../lib/doctor-access'
import { kampalaMonthToDateRange, kampalaPreviousMonthToDateRange, safePercentChange } from '../utils/kampala-time'
import { getTotalPatients, getPatientsSeen, splitNewAndReturning } from '../services/patient-analytics.service'
import { notifyUsers } from '../services/notification.service'
import { NON_ACTIONABLE_STATUSES, parseFollowUpFields, requiresHistoricalTreatmentReview } from '../utils/treatment-followup'

// Staff operational notification — someone other than the doctor themselves
// explicitly assigned this new treatment plan to a clinician. Mirrors
// pipeline.ts's notifyDoctorAssigned (kept local here since clinical.ts
// doesn't otherwise import from routes/pipeline.ts, and this is the only
// assignment-notification site this file needs).
export async function notifyDoctorAssignedOnCreate(doctorId: string, patientId: string): Promise<void> {
  try {
    const doctor = await prisma.doctor.findUnique({ where: { id: doctorId }, select: { userId: true } })
    if (!doctor) return
    await notifyUsers({
      userIds: [doctor.userId],
      type: 'SYSTEM',
      title: 'Treatment case assigned',
      body: 'A treatment case has been assigned to you. Tap to review.',
      href: `/patients/${patientId}`,
      category: 'treatment.assigned',
    })
  } catch (e: any) {
    console.error('[Clinical] notifyDoctorAssignedOnCreate failed:', e?.message)
  }
}

const router = Router()
router.use(requireAuth)
router.param('id', requireDoctorPatientAccess(prisma))
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })

// ─── Helper: log activity ─────────────────────────────────────────────────
async function logActivity(patientId: string, userId: string, userName: string, action: string, metadata?: any) {
  try {
    await prisma.patientActivity.create({
      data: {
        patientId,
        userId,
        userName,
        action,
        metadata: metadata ? JSON.stringify(metadata) : null,
      },
    })
  } catch (e) {
    console.error('[activity log]', e)
  }
}

// ─── DENTAL CHART ─────────────────────────────────────────────────────────

// GET /clinical/patients/:id/dental-chart
router.get('/patients/:id/dental-chart', requireAuth, async (req, res) => {
  try {
    const chart = await prisma.dentalChart.findUnique({ where: { patientId: req.params.id } })
    if (!chart) {
      res.json({ teeth: {}, periodontal: {}, aiSummary: null, aiPerioSummary: null })
      return
    }
    res.json({
      ...chart,
      teeth: JSON.parse(chart.teeth || '{}'),
      periodontal: JSON.parse(chart.periodontal || '{}'),
    })
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch dental chart' })
  }
})

// PUT /clinical/patients/:id/dental-chart
router.put('/patients/:id/dental-chart', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const { teeth, periodontal } = req.body
    const chart = await prisma.dentalChart.upsert({
      where: { patientId: req.params.id },
      create: {
        patientId: req.params.id,
        teeth: JSON.stringify(teeth || {}),
        periodontal: JSON.stringify(periodontal || {}),
      },
      update: {
        teeth: JSON.stringify(teeth || {}),
        periodontal: JSON.stringify(periodontal || {}),
      },
    })
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, 'Dental chart updated')
    res.json({ ...chart, teeth: JSON.parse(chart.teeth), periodontal: JSON.parse(chart.periodontal) })
  } catch (e) {
    res.status(500).json({ error: 'Failed to save dental chart' })
  }
})

// POST /clinical/patients/:id/dental-chart/ai-summary
router.post('/patients/:id/dental-chart/ai-summary', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const { chartData, type } = req.body
    const isPerio = type === 'perio'

    const systemPrompt = isPerio
      ? 'You are a periodontist. Analyze the periodontal chart data and provide a professional clinical summary. Include: BOP percentage, suggested 2017 AAP classification staging and grading, areas of concern, and recommended treatment priorities. Use clear clinical language suitable for a patient file.'
      : 'You are a dental assistant. Analyze the following dental chart data (in JSON format, using FDI notation) and provide a concise, professional summary for a patient file. Focus on active issues (caries, planned treatments), significant restorations (crowns, implants, root canals), and missing teeth. Be specific about tooth numbers.'

    const message = await trackProviderUsage({ workload: 'CLINICAL', channel: 'STAFF', model: 'gpt-5.6-sol' }, () => openai.responses.create({
      model: 'gpt-5.6-sol',
      input: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify(chartData) },
      ],
      max_output_tokens: 1024,
    }))

    const summary = message.output_text ?? ''

    const field = isPerio ? 'aiPerioSummary' : 'aiSummary'
    const chart = await prisma.dentalChart.upsert({
      where: { patientId: req.params.id },
      create: { patientId: req.params.id, [field]: summary },
      update: { [field]: summary },
    })

    res.json({ summary })
  } catch (e: any) {
    console.error('[ai-summary]', e)
    res.status(500).json({ error: e.message || 'Failed to generate AI summary' })
  }
})

// POST /clinical/dental-chart/smart-entry
router.post('/dental-chart/smart-entry', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const { command } = req.body

    const message = await trackProviderUsage({ workload: 'CLINICAL', channel: 'STAFF', model: 'gpt-5.6-luna' }, () => openai.responses.create({
      model: 'gpt-5.6-luna',
      input: [
        { role: 'system', content: `You are a dental charting assistant. Parse natural language into JSON commands. Use FDI notation. Return ONLY valid JSON with no markdown.
Format: { "commands": [{ "toothNumber": "string", "type": "surface"|"condition", "surface"?: "occlusal"|"buccal"|"lingual"|"mesial"|"distal", "status"?: "Healthy"|"Caries"|"Planned Treatment"|"Amalgam"|"Composite"|"Gold"|"Sealant", "condition"?: "Missing"|"Implant"|"Root Canal"|"Crown"|"Fracture"|"To be Extracted"|"Impacted"|"Mobile"|"Supraerupted"|"Bridge Abutment"|"Pontic"|"Denture" }]}
Examples:
Input: "Caries on 16 occlusal" -> {"commands":[{"toothNumber":"16","type":"surface","surface":"occlusal","status":"Caries"}]}
Input: "Mark 48 as missing" -> {"commands":[{"toothNumber":"48","type":"condition","condition":"Missing"}]}
Input: "Crown on 25" -> {"commands":[{"toothNumber":"25","type":"condition","condition":"Crown"}]}` },
        { role: 'user', content: command },
      ],
      max_output_tokens: 512,
    }))

    const text = message.output_text ?? '{}'
    const parsed = JSON.parse(text)
    res.json(parsed)
  } catch (e: any) {
    res.status(500).json({ error: 'Could not parse command', commands: [] })
  }
})

// ─── TREATMENT PLANS ─────────────────────────────────────────────────────

// GET /clinical/patients/:id/treatment-plans
router.get('/patients/:id/treatment-plans', requireAuth, async (req, res) => {
  try {
    const plans = await prisma.treatmentPlan.findMany({
      where: { patientId: req.params.id },
      orderBy: { dateAdded: 'desc' },
    })
    res.json(plans)
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch treatment plans' })
  }
})

// POST /clinical/patients/:id/treatment-plans
router.post('/patients/:id/treatment-plans', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const { serviceId, toothNumber, quantity, costPerUnit, discount, notes, status } = req.body
    if (status === 'Completed') return res.status(400).json({ error: 'Create the treatment first, then mark the performed treatment complete.' })
    const doctorId = req.user!.role === 'DOCTOR'
      ? await authenticatedDoctorId(prisma, req.user!)
      : (req.body.doctorId || null)
    if (req.user!.role === 'DOCTOR' && !doctorId) { res.status(404).json({ error: 'Doctor record not found' }); return }
    // Root cause of "Unassigned" pipeline cards: an admin creating a plan on
    // a doctor's behalf previously had no required way to say whose case it
    // is, so doctorId silently stayed null. Rather than guess (patient has no
    // reliably-maintained primary-doctor field — see Patient.providerId,
    // which nothing currently sets), require the admin to pick the treating
    // doctor explicitly. A doctor creating their own plan is unaffected.
    if (req.user!.role === 'ADMIN' && !doctorId) {
      res.status(400).json({ error: 'Please select the treating doctor for this treatment.' }); return
    }
    const { data: followUpData, error: followUpError } = parseFollowUpFields(req.body)
    if (followUpError) { res.status(400).json({ error: followUpError }); return }
    const plan = await prisma.treatmentPlan.create({
      data: {
        patientId: req.params.id,
        doctorId,
        serviceId: serviceId || null,
        toothNumber: toothNumber || null,
        quantity: Number(quantity) || 1,
        costPerUnit: Number(costPerUnit) || 0,
        discount: Number(discount) || 0,
        notes,
        status: status || 'Planned',
        ...followUpData,
      },
    })
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, `Treatment plan item added: ${toothNumber || 'General'}`)
    logAudit({ userId: req.user!.id, actionType: 'CREATE', entityType: 'TREATMENT_PLAN', entityId: plan.id, entityName: `${toothNumber || 'General'} — patient ${req.params.id}`, req })

    // Only when someone OTHER than the assigned doctor did the assigning —
    // a doctor creating their own plan already knows about it.
    if (req.user!.role !== 'DOCTOR' && doctorId) {
      notifyDoctorAssignedOnCreate(doctorId, req.params.id).catch(() => {})
    }

    res.status(201).json(plan)
  } catch (e) {
    res.status(500).json({ error: 'Failed to create treatment plan' })
  }
})

// PUT /clinical/patients/:id/treatment-plans/:planId
router.put('/patients/:id/treatment-plans/:planId', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const doctorId = await authenticatedDoctorId(prisma, req.user!)
    if (req.user!.role === 'DOCTOR' && !doctorId) return res.status(403).json({ error: 'Dentist record not found' })
    const existing = await prisma.treatmentPlan.findFirst({ where: { id: req.params.planId, patientId: req.params.id, ...(doctorId ? { doctorId } : {}) } })
    if (!existing) { res.status(404).json({ error: 'Treatment plan not found' }); return }
    const { serviceId, toothNumber, quantity, costPerUnit, discount, notes, status } = req.body
    if (req.body.expectedUpdatedAt && new Date(req.body.expectedUpdatedAt).getTime() !== existing.updatedAt.getTime()) {
      return res.status(409).json({ error: 'Treatment changed. Reload before saving.' })
    }
    const { data: followUpData, error: followUpError } = parseFollowUpFields(req.body)
    if (followUpError) { res.status(400).json({ error: followUpError }); return }
    if (status !== 'Cancelled' && followUpData.followUpAt && await requiresHistoricalTreatmentReview(prisma, existing)) {
      res.status(409).json({ error: 'An assigned dentist must review this historical treatment before reactivation' }); return
    }
    if (status !== 'Cancelled' && followUpData.followUpAt && (NON_ACTIONABLE_STATUSES.includes(status || existing.status) ||
      existing.clinicalReviewRequired || existing.patientDecision === 'Declined' || existing.patientDecision === 'Deferred')) {
      res.status(409).json({ error: 'This treatment is not eligible for routine follow-up scheduling' }); return
    }
    const changes = {
      serviceId: serviceId === undefined ? existing.serviceId : serviceId || null,
      toothNumber: toothNumber === undefined ? existing.toothNumber : toothNumber || null,
      quantity: quantity === undefined ? existing.quantity : Number(quantity),
      costPerUnit: costPerUnit === undefined ? existing.costPerUnit : Number(costPerUnit),
      discount: discount === undefined ? existing.discount : Number(discount),
      notes,
      status,
      ...followUpData,
    }
    const value = changes.quantity * changes.costPerUnit - changes.discount
    if (status && !['Planned', 'In Progress', 'Completed', 'On Hold', 'Declined', 'Cancelled'].includes(status)) {
      return res.status(400).json({ error: 'Choose a valid treatment status.' })
    }
    if (!Number.isSafeInteger(changes.quantity) || changes.quantity < 1 || changes.quantity > 2147483647 ||
      !Number.isSafeInteger(changes.costPerUnit) || changes.costPerUnit < 0 || changes.costPerUnit > 2147483647 ||
      !Number.isSafeInteger(changes.discount) || changes.discount < 0 || changes.discount > 2147483647 ||
      !Number.isSafeInteger(value) || value < 0 || value > 2147483647) {
      return res.status(400).json({ error: 'Enter a valid quantity, price and discount.' })
    }
    if (req.user!.role === 'DOCTOR' && 'doctorId' in followUpData && followUpData.doctorId !== existing.doctorId) {
      return res.status(403).json({ error: 'You cannot change the assigned dentist.' })
    }
    const nowCompleting = status === 'Completed' && existing.status !== 'Completed'
    const removing = existing.status === 'Completed' && !!status && status !== 'Completed'
    if (existing.status === 'Completed' && (
      ('doctorId' in followUpData && followUpData.doctorId !== existing.doctorId)
    )) {
      return res.status(409).json({ error: 'To undo a mistaken completion, remove the treatment from this plan and add it again if needed. The treating dentist cannot be changed after completion.' })
    }
    if (existing.status !== 'Completed' && 'doctorId' in followUpData && followUpData.doctorId !== existing.doctorId &&
      await prisma.clinicalProductionEntry.findFirst({
        where: { kind: 'DELIVERY', OR: [{ treatmentPlanId: existing.id }, { appointment: { treatmentPlanId: existing.id } }] }, select: { id: true },
      })) {
      return res.status(409).json({ error: 'The treating dentist cannot be changed after a treatment value has been recorded.' })
    }
    if (status === 'Cancelled') Object.assign(changes, { followUpAt: null, followUpReason: null, followUpNote: null })
    const update = { where: { id: req.params.planId, updatedAt: existing.updatedAt }, data: changes }
    let plan
    if (existing.status === 'Completed' && (removing || changes.quantity !== existing.quantity ||
      changes.costPerUnit !== existing.costPerUnit || changes.discount !== existing.discount ||
      changes.serviceId !== existing.serviceId || changes.toothNumber !== existing.toothNumber)) {
      if (removing) {
        // Keep the original clinical details and clear the inactive follow-up.
        plan = await correctCompletedTreatment(existing, { ...update, data: {
          status, followUpAt: null, followUpReason: null, followUpNote: null,
        } }, 0, req.user!.id, true)
      } else {
        const oldValue = existing.quantity * existing.costPerUnit - existing.discount
        if (value === 0 && oldValue !== 0) return res.status(400).json({ error: 'A completed treatment must have a positive value. If it was entered by mistake, remove it instead.' })
        plan = await correctCompletedTreatment(existing, update, value === oldValue ? null : value, req.user!.id)
      }
    } else if (nowCompleting) {
      if (!existing.doctorId || !Number.isSafeInteger(changes.quantity) || changes.quantity < 1 ||
        !Number.isSafeInteger(changes.costPerUnit) || changes.costPerUnit < 1 ||
        !Number.isSafeInteger(changes.discount) || changes.discount < 0 ||
        !Number.isSafeInteger(value) || value <= 0 || value > 2147483647) {
        return res.status(400).json({ error: 'Please confirm the treating dentist and agreed treatment price, quantity and discount before recording completion.' })
      }
      if ('doctorId' in followUpData && followUpData.doctorId !== existing.doctorId) {
        return res.status(400).json({ error: 'Confirm the treating dentist before marking the treatment complete.' })
      }
      const result = await recordCompletedTreatment(existing, update, value, req.user!.id)
      if (!result) return res.status(409).json({ error: 'An existing treatment record may cover this treatment. Check Completed Treatment Records before completing it again.' })
      plan = result
    } else if (existing.status === 'Cancelled' || status === 'Cancelled') {
      plan = await correctCompletedTreatment(existing, update, status === 'Cancelled' ? 0 : null, req.user!.id, status === 'Cancelled')
    } else {
      plan = await prisma.treatmentPlan.update(update)
    }
    if (nowCompleting) {
      await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, `Treatment completed: ${toothNumber || 'General'}`)
    }
    logAudit({ userId: req.user!.id, actionType: 'UPDATE', entityType: 'TREATMENT_PLAN', entityId: plan.id, entityName: `${toothNumber || 'General'} — patient ${req.params.id}`, notes: status, req })
    res.json(plan)
  } catch (e) {
    if (e instanceof TreatmentCorrectionError) return res.status(409).json({ error: e.message })
    if ((e as { code?: string })?.code === 'P2025') {
      res.status(409).json({ error: 'Treatment plan changed. Reload before saving.' }); return
    }
    res.status(500).json({ error: 'Failed to update treatment plan' })
  }
})

// DELETE /clinical/patients/:id/treatment-plans/:planId
router.delete('/patients/:id/treatment-plans/:planId', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const doctorId = await authenticatedDoctorId(prisma, req.user!)
    if (req.user!.role === 'DOCTOR' && !doctorId) return res.status(403).json({ error: 'Dentist record not found' })
    const existing = await prisma.treatmentPlan.findFirst({ where: { id: req.params.planId, patientId: req.params.id, ...(doctorId ? { doctorId } : {}) } })
    if (!existing) return res.status(404).json({ error: 'Treatment plan not found' })
    if (existing.status !== 'Cancelled' && req.body?.expectedUpdatedAt &&
        new Date(req.body.expectedUpdatedAt).getTime() !== existing.updatedAt.getTime()) {
      return res.status(409).json({ error: 'Treatment changed. Reload before removing.' })
    }
    const plan = await correctCompletedTreatment(existing, {
      where: { id: existing.id, updatedAt: existing.updatedAt },
      data: { status: 'Cancelled', followUpAt: null, followUpReason: null, followUpNote: null },
    }, 0, req.user!.id, true)
    res.json({ message: 'Treatment removed. History retained.', plan })
  } catch (e) {
    if (e instanceof TreatmentCorrectionError) return res.status(409).json({ error: e.message })
    if ((e as { code?: string })?.code === 'P2025') return res.status(409).json({ error: 'Treatment changed. Reload before removing.' })
    res.status(500).json({ error: 'Could not remove treatment. Please try again.' })
  }
})

// ─── TREATMENT NOTES ─────────────────────────────────────────────────────

// GET /clinical/patients/:id/treatment-notes
router.get('/patients/:id/treatment-notes', requireAuth, async (req, res) => {
  try {
    const notes = await prisma.treatmentNote.findMany({
      where: { patientId: req.params.id },
      orderBy: { createdAt: 'desc' },
      include: { author: { select: { id: true, firstName: true, lastName: true } } },
    })
    res.json(notes)
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch notes' })
  }
})

// PATCH /clinical/patients/:id/treatment-notes/:noteId/followup-status
router.patch('/patients/:id/treatment-notes/:noteId/followup-status', requireAuth, async (req, res) => {
  try {
    const { status } = req.body
    const allowed = ['NONE', 'CONTACT', 'CONTACTED', 'DO_NOT_CONTACT']
    if (!allowed.includes(status)) { res.status(400).json({ error: 'Invalid status' }); return }
    const note = await prisma.treatmentNote.update({
      where: { id: req.params.noteId },
      data:  { followUpStatus: status },
    })
    res.json(note)
  } catch (e) {
    res.status(500).json({ error: 'Failed to update follow-up status' })
  }
})

// POST /clinical/patients/:id/treatment-notes/followup-status
// Creates a blank note if none exists, updates followUpStatus on the most recent note
router.post('/patients/:id/treatment-notes/followup-status', requireAuth, async (req, res) => {
  try {
    const { status } = req.body
    const allowed = ['NONE', 'CONTACT', 'CONTACTED', 'DO_NOT_CONTACT']
    if (!allowed.includes(status)) { res.status(400).json({ error: 'Invalid status' }); return }

    let note = await prisma.treatmentNote.findFirst({
      where: { patientId: req.params.id },
      orderBy: { createdAt: 'desc' },
    })

    if (!note) {
      note = await prisma.treatmentNote.create({
        data: { patientId: req.params.id, content: '', authorId: req.user!.id },
      })
    }

    const updated = await prisma.treatmentNote.update({
      where: { id: note.id },
      data:  { followUpStatus: status },
    })
    res.json(updated)
  } catch (e) {
    res.status(500).json({ error: 'Failed to update follow-up status' })
  }
})

// POST /clinical/patients/:id/treatment-notes
// requireAuth only — receptionists need to be able to add notes too
router.post('/patients/:id/treatment-notes', requireAuth, async (req, res) => {
  try {
    const { content } = req.body
    if (!content?.trim()) { res.status(400).json({ error: 'Content required' }); return }
    const note = await prisma.treatmentNote.create({
      data: { patientId: req.params.id, content, authorId: req.user!.id },
    })
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, 'Treatment note added')
    logAudit({ userId: req.user!.id, actionType: 'CREATE', entityType: 'NOTE', entityId: note.id, entityName: `note for patient ${req.params.id}`, req })
    res.status(201).json(note)
  } catch (e) {
    res.status(500).json({ error: 'Failed to create note' })
  }
})

// PUT /clinical/patients/:id/treatment-notes/:noteId
router.put('/patients/:id/treatment-notes/:noteId', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const existing = await prisma.treatmentNote.findUnique({ where: { id: req.params.noteId } })
    if (!existing) { res.status(404).json({ error: 'Note not found' }); return }
    if (existing.authorId !== req.user!.id && req.user!.role !== 'ADMIN') {
      res.status(403).json({ error: 'Only the author can edit this note' }); return
    }
    const note = await prisma.treatmentNote.update({
      where: { id: req.params.noteId },
      data: { content: req.body.content },
    })
    res.json(note)
  } catch (e) {
    res.status(500).json({ error: 'Failed to update note' })
  }
})

// DELETE /clinical/patients/:id/treatment-notes/:noteId
router.delete('/patients/:id/treatment-notes/:noteId', requireAuth, doctorOrAdmin, async (req, res) => {
  try {
    const existing = await prisma.treatmentNote.findUnique({ where: { id: req.params.noteId } })
    if (!existing) { res.status(404).json({ error: 'Note not found' }); return }
    if (existing.authorId !== req.user!.id && req.user!.role !== 'ADMIN') {
      res.status(403).json({ error: 'Only the author can delete this note' }); return
    }
    await prisma.treatmentNote.delete({ where: { id: req.params.noteId } })
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, 'Treatment note deleted')
    res.json({ message: 'Deleted' })
  } catch (e) {
    res.status(500).json({ error: 'Failed to delete note' })
  }
})

// ─── DOCUMENTS ────────────────────────────────────────────────────────────

// GET /clinical/patients/:id/documents
router.get('/patients/:id/documents', requireAuth, async (req, res) => {
  try {
    const docs = await prisma.patientDocument.findMany({
      where: { patientId: req.params.id },
      orderBy: { createdAt: 'desc' },
    })
    res.json(docs)
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch documents' })
  }
})

// POST /clinical/patients/:id/documents
router.post('/patients/:id/documents', requireAuth, clinicalStaff, upload.single('file'), async (req, res) => {
  try {
    if (!req.file && !req.body.fileUrl) { res.status(400).json({ error: 'No file provided' }); return }

    let fileUrl = req.body.fileUrl || ''

    if (req.file) {
      try {
        const r2Key = await uploadAvatar(req.file.buffer, req.file.mimetype, 'patients', req.params.id + '-doc-' + Date.now())
        fileUrl = getPublicUrl(r2Key)
      } catch {
        // Fallback: store as base64 data URL
        const b64 = req.file.buffer.toString('base64')
        fileUrl = `data:${req.file.mimetype};base64,${b64}`
      }
    }

    const doc = await prisma.patientDocument.create({
      data: {
        patientId: req.params.id,
        fileName: req.file?.originalname || req.body.fileName || 'document',
        fileType: req.file?.mimetype || req.body.fileType || 'application/octet-stream',
        fileUrl,
        uploadedBy: `${req.user!.firstName} ${req.user!.lastName}`,
      },
    })
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, `Document uploaded: ${doc.fileName}`)
    res.status(201).json(doc)
  } catch (e: any) {
    res.status(500).json({ error: e.message || 'Failed to upload document' })
  }
})

// DELETE /clinical/patients/:id/documents/:docId
router.delete('/patients/:id/documents/:docId', requireAuth, clinicalStaff, async (req, res) => {
  try {
    const doc = await prisma.patientDocument.findUnique({ where: { id: req.params.docId } })
    if (!doc) { res.status(404).json({ error: 'Not found' }); return }
    await prisma.patientDocument.delete({ where: { id: req.params.docId } })
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, `Document deleted: ${doc.fileName}`)
    res.json({ message: 'Deleted' })
  } catch (e) {
    res.status(500).json({ error: 'Failed to delete document' })
  }
})

// ─── STAFF-ONLY PATIENT INSTRUCTIONS ──────────────────────────────────────
// Stored as typed patient activities; never returned by patient-facing messaging APIs.
// The existing doctor/patient authorization middleware applies to every route.
const STAFF_INSTRUCTION = 'STAFF_INTERNAL_INSTRUCTION'
const STAFF_INSTRUCTION_HANDLED = 'STAFF_INTERNAL_INSTRUCTION_HANDLED'
const STAFF_ROLES = ['DOCTOR', 'RECEPTIONIST', 'ADMIN']

// Admin-only clinic-wide worklist. This endpoint deliberately returns internal events only.
router.get('/staff-instructions/worklist', requireAuth, async (req, res) => {
  if (req.user?.role !== 'ADMIN') { res.status(403).json({ error: 'Admin access required' }); return }
  try {
    const rows = await prisma.patientActivity.findMany({
      where: { action: { in: [STAFF_INSTRUCTION, STAFF_INSTRUCTION_HANDLED] } },
      orderBy: { createdAt: 'desc' },
      take: 2000,
      select: { id: true, patientId: true, userId: true, userName: true, action: true, metadata: true, createdAt: true },
    })
    const handled = new Set<string>()
    const instructions: Array<Record<string, unknown>> = []
    for (const row of rows) {
      let data: Record<string, unknown> = {}
      try { data = JSON.parse(row.metadata || '{}') } catch { /* malformed legacy data */ }
      if (row.action === STAFF_INSTRUCTION_HANDLED) {
        if (typeof data.instructionId === 'string') handled.add(data.instructionId)
      } else {
        instructions.push({ id: row.id, patientId: row.patientId, userId: row.userId,
          userName: row.userName, createdAt: row.createdAt, message: data.message,
          recipientId: data.recipientId, replyToId: data.replyToId })
      }
    }
    // Resolve status from the full selected window, not the order of event appearance.
    const patientIds = [...new Set(instructions.map(row => String(row.patientId)))]
    const recipientIds = [...new Set(instructions.map(row => String(row.recipientId || '')).filter(Boolean))]
    const [patients, recipients] = await Promise.all([
      prisma.patient.findMany({ where: { id: { in: patientIds } }, select: { id: true, firstName: true, lastName: true } }),
      prisma.user.findMany({ where: { id: { in: recipientIds } }, select: { id: true, firstName: true, lastName: true } }),
    ])
    const patientNames = new Map(patients.map(p => [p.id, [p.firstName, p.lastName].filter(Boolean).join(' ')]))
    const recipientNames = new Map(recipients.map(p => [p.id, [p.firstName, p.lastName].filter(Boolean).join(' ')]))
    res.json({ items: instructions.map(row => ({
      ...row, handled: handled.has(String(row.id)),
      patientName: patientNames.get(String(row.patientId)) || 'Patient',
      recipientName: recipientNames.get(String(row.recipientId)) || 'Staff',
    })), limited: rows.length === 2000 })
  } catch (error) {
    console.error('[StaffInstructions] worklist failed', error)
    res.status(500).json({ error: 'Failed to load treatment coordination worklist' })
  }
})

router.get('/patients/:id/staff-instructions/recipients', requireAuth, clinicalStaff, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({ where: { id: req.params.id }, select: { id: true } })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    const users = await prisma.user.findMany({
      where: { isActive: true, role: { in: ['ADMIN', 'DOCTOR', 'RECEPTIONIST'] } },
      select: { id: true, firstName: true, lastName: true, role: true, doctor: { select: { id: true } } },
    })
    const doctorIds = users.flatMap(user => user.doctor ? [user.doctor.id] : [])
    const appointments = await prisma.appointment.findMany({
      where: { patientId: patient.id, doctorId: { in: doctorIds } }, select: { doctorId: true },
    })
    const assigned = new Set(appointments.map(appointment => appointment.doctorId))
    res.json(users.filter(user => user.role !== 'DOCTOR' || (user.doctor && assigned.has(user.doctor.id)))
      .map(({ id, firstName, lastName, role }) => ({ id, firstName, lastName, role })))
  } catch (error) {
    console.error('[StaffInstructions] recipient lookup failed', error)
    res.status(500).json({ error: 'Failed to list recipients' })
  }
})

router.get('/patients/:id/staff-instructions', requireAuth, clinicalStaff, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({ where: { id: req.params.id }, select: { id: true } })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    const rows = await prisma.patientActivity.findMany({
      where: { patientId: patient.id, action: { in: [STAFF_INSTRUCTION, STAFF_INSTRUCTION_HANDLED] } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    })
    // Fetch the most recent events, then restore chronological display order.
    const messages = rows.reverse().map(row => {
      let data: Record<string, unknown> = {}
      try { data = JSON.parse(row.metadata || '{}') } catch { /* legacy malformed metadata */ }
      return { ...data, id: row.id, userId: row.userId, userName: row.userName, action: row.action, createdAt: row.createdAt }
    })
    res.json(messages)
  } catch (error) {
    console.error('[StaffInstructions] read failed', error)
    res.status(500).json({ error: 'Failed to fetch staff instructions' })
  }
})

router.post('/patients/:id/staff-instructions', requireAuth, clinicalStaff, async (req, res) => {
  try {
    const body = typeof req.body?.message === 'string' ? req.body.message.trim() : ''
    const recipientId = typeof req.body?.recipientId === 'string' ? req.body.recipientId : ''
    const replyToId = typeof req.body?.replyToId === 'string' ? req.body.replyToId : null
    if (!body || body.length > 4000 || !recipientId) {
      res.status(400).json({ error: 'A recipient and message of up to 4000 characters are required' }); return
    }
    const [patient, recipient] = await Promise.all([
      prisma.patient.findUnique({ where: { id: req.params.id }, select: { id: true } }),
      prisma.user.findUnique({ where: { id: recipientId }, select: { id: true, role: true, isActive: true } }),
    ])
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    if (!recipient || !recipient.isActive || !STAFF_ROLES.includes(recipient.role)) {
      res.status(400).json({ error: 'Choose an active doctor, receptionist or admin' }); return
    }
    if (recipient.role === 'DOCTOR') {
      const doctorId = await prisma.doctor.findUnique({ where: { userId: recipient.id }, select: { id: true } })
      const assigned = doctorId && await prisma.appointment.findFirst({
        where: { doctorId: doctorId.id, patientId: patient.id }, select: { id: true },
      })
      if (!assigned) { res.status(400).json({ error: 'The selected doctor is not assigned to this patient' }); return }
    }
    if (replyToId) {
      const parent = await prisma.patientActivity.findFirst({
        where: { id: replyToId, patientId: patient.id, action: STAFF_INSTRUCTION },
        select: { id: true, userId: true, metadata: true },
      })
      if (!parent) { res.status(400).json({ error: 'Reply target not found for this patient' }); return }
      let parentRecipientId = ''
      try { parentRecipientId = JSON.parse(parent.metadata || '{}').recipientId || '' } catch { /* ignore */ }
      if (req.user!.role !== 'ADMIN' && req.user!.id !== parent.userId && req.user!.id !== parentRecipientId) {
        res.status(403).json({ error: 'Only participants or admin may reply to this instruction' }); return
      }
      if (req.user!.role !== 'ADMIN' && recipientId !== parent.userId && recipientId !== parentRecipientId) {
        res.status(400).json({ error: 'Replies must stay between the original participants' }); return
      }
    }
    const row = await prisma.patientActivity.create({
      data: {
        patientId: patient.id, userId: req.user!.id,
        userName: `${req.user!.firstName} ${req.user!.lastName}`,
        action: STAFF_INSTRUCTION,
        metadata: JSON.stringify({ message: body, recipientId, replyToId }),
      },
    })
    // In-app record is durable; OS push contains no patient details.
    try {
      await notifyUsers({
        userIds: recipientId === req.user!.id ? [] : [recipientId],
        type: 'SYSTEM', title: 'New internal staff instruction',
        body: 'A colleague sent you an internal patient instruction. Open the patient record to respond.',
        pushBody: 'You have a new internal staff instruction.',
        href: recipient.role === 'DOCTOR' ? `/doctor/patients/${patient.id}` :
          recipient.role === 'RECEPTIONIST' ? `/receptionist/patients/${patient.id}` : `/patients/${patient.id}`,
        category: 'patient.staff_instruction',
      })
    } catch (notificationError) {
      console.error('[StaffInstructions] notification failed after instruction saved', notificationError)
    }
    res.status(201).json({ id: row.id, createdAt: row.createdAt })
  } catch (error) {
    console.error('[StaffInstructions] create failed', error)
    res.status(500).json({ error: 'Failed to send staff instruction' })
  }
})

router.post('/patients/:id/staff-instructions/:instructionId/handled', requireAuth, clinicalStaff, async (req, res) => {
  try {
    const instruction = await prisma.patientActivity.findFirst({
      where: { id: req.params.instructionId, patientId: req.params.id, action: STAFF_INSTRUCTION },
      select: { id: true, metadata: true },
    })
    if (!instruction) { res.status(404).json({ error: 'Instruction not found' }); return }
    let recipientId = ''
    try { recipientId = JSON.parse(instruction.metadata || '{}').recipientId || '' } catch { /* ignore */ }
    if (req.user!.role !== 'ADMIN' && req.user!.id !== recipientId) {
      res.status(403).json({ error: 'Only the assigned recipient or admin may mark this handled' }); return
    }
    const existing = await prisma.patientActivity.findMany({
      where: { patientId: req.params.id, action: STAFF_INSTRUCTION_HANDLED },
      select: { metadata: true },
    })
    if (existing.some(row => {
      try { return JSON.parse(row.metadata || '{}').instructionId === instruction.id } catch { return false }
    })) { res.json({ handled: true }); return }
    const row = await prisma.patientActivity.create({
      data: { patientId: req.params.id, userId: req.user!.id,
        userName: `${req.user!.firstName} ${req.user!.lastName}`,
        action: STAFF_INSTRUCTION_HANDLED, metadata: JSON.stringify({ instructionId: instruction.id }) },
    })
    res.json({ handled: true, id: row.id })
  } catch (error) {
    console.error('[StaffInstructions] handled failed', error)
    res.status(500).json({ error: 'Failed to update instruction' })
  }
})

// ─── ACTIVITY ─────────────────────────────────────────────────────────────

// GET /clinical/patients/:id/activity
router.get('/patients/:id/activity', requireAuth, async (req, res) => {
  try {
    const activities = await prisma.patientActivity.findMany({
      where: { patientId: req.params.id, action: { notIn: [STAFF_INSTRUCTION, STAFF_INSTRUCTION_HANDLED] } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
    res.json(activities)
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch activity' })
  }
})

// POST /clinical/patients/:id/activity (internal)
router.post('/patients/:id/activity', requireAuth, clinicalStaff, async (req, res) => {
  try {
    const { action, metadata } = req.body
    if (action === STAFF_INSTRUCTION || action === STAFF_INSTRUCTION_HANDLED) {
      res.status(400).json({ error: 'Use the internal staff instruction workflow' }); return
    }
    await logActivity(req.params.id, req.user!.id, `${req.user!.firstName} ${req.user!.lastName}`, action, metadata)
    res.status(201).json({ message: 'Logged' })
  } catch (e) {
    res.status(500).json({ error: 'Failed to log activity' })
  }
})

// ─── ANALYTICS ────────────────────────────────────────────────────────────

// GET /clinical/analytics/patient-journey
router.get('/analytics/patient-journey', requireAuth, async (req, res) => {
  try {
    const [totalPatients, appointments, plans] = await Promise.all([
      prisma.patient.count({ where: { isActive: true } }),
      prisma.appointment.findMany({ select: { patientId: true, status: true, createdAt: true } }),
      prisma.treatmentPlan.findMany({ select: { patientId: true, status: true } }),
    ])

    const thirtyDaysAgo = new Date()
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)

    const newPatients = await prisma.patient.count({
      where: { createdAt: { gte: thirtyDaysAgo } },
    })

    const patientWithAppts = new Set(appointments.map(a => a.patientId))
    const patientWithMultiple = new Map<string, number>()
    appointments.forEach(a => {
      patientWithMultiple.set(a.patientId, (patientWithMultiple.get(a.patientId) || 0) + 1)
    })
    const returning = Array.from(patientWithMultiple.values()).filter(c => c > 1).length
    const activeTreatment = new Set(plans.filter(p => p.status === 'In Progress' || p.status === 'Planned').map(p => p.patientId)).size
    const completed = new Set(plans.filter(p => p.status === 'Completed').map(p => p.patientId)).size

    res.json({
      leads: await prisma.lead.count({where:{acquisitionCategory:'NEW_PATIENT'}}),
      newPatients,
      returning,
      activeTreatment,
      completed,
      total: totalPatients,
    })
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch analytics' })
  }
})

// GET /clinical/analytics/treatment-acceptance
router.get('/analytics/treatment-acceptance', requireAuth, async (req, res) => {
  try {
    const [planned, completed] = await Promise.all([
      prisma.treatmentPlan.count(),
      prisma.treatmentPlan.count({ where: { status: 'Completed' } }),
    ])
    const rate = planned > 0 ? Math.round((completed / planned) * 100) : 0
    res.json({ planned, completed, rate })
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch treatment acceptance' })
  }
})

// GET /clinical/analytics/service-mix
router.get('/analytics/service-mix', requireAuth, async (req, res) => {
  try {
    const startOfMonth = new Date()
    startOfMonth.setDate(1)
    startOfMonth.setHours(0, 0, 0, 0)

    const appointments = await prisma.appointment.findMany({
      where: { createdAt: { gte: startOfMonth }, status: { not: 'CANCELLED' } },
      include: { service: { select: { name: true, colour: true } } },
    })

    const serviceCount = new Map<string, { name: string; colour: string; count: number }>()
    appointments.forEach(a => {
      const key = a.serviceId
      const existing = serviceCount.get(key)
      if (existing) existing.count++
      else serviceCount.set(key, { name: a.service.name, colour: a.service.colour, count: 1 })
    })

    const sorted = Array.from(serviceCount.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)

    res.json(sorted)
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch service mix' })
  }
})

// GET /clinical/analytics/provider-workload
router.get('/analytics/provider-workload', requireAuth, async (req, res) => {
  try {
    const startOfMonth = new Date()
    startOfMonth.setDate(1)
    startOfMonth.setHours(0, 0, 0, 0)

    const appointments = await prisma.appointment.findMany({
      where: { createdAt: { gte: startOfMonth }, status: { not: 'CANCELLED' } },
      include: {
        doctor: {
          select: { colour: true, user: { select: { firstName: true, lastName: true } } },
        },
      },
    })

    const providerMap = new Map<string, { name: string; colour: string; count: number }>()
    appointments.forEach(a => {
      const key = a.doctorId
      const existing = providerMap.get(key)
      const name = `Dr. ${a.doctor.user.firstName} ${a.doctor.user.lastName}`
      if (existing) existing.count++
      else providerMap.set(key, { name, colour: a.doctor.colour, count: 1 })
    })

    res.json(Array.from(providerMap.values()).sort((a, b) => b.count - a.count))
  } catch (e) {
    res.status(500).json({ error: 'Failed to fetch provider workload' })
  }
})

// GET /clinical/analytics/dental-dashboard
// Returns: recent dental activity, treatment pipeline stats, today's chart count
router.get('/analytics/dental-dashboard', requireAuth, async (req, res) => {
  try {
    const today = new Date(); today.setHours(0, 0, 0, 0)

    const [rawActivity, treatmentPlans, chartsToday, treatmentsCompleted] = await Promise.all([
      // Last 20 dental chart update activities (deduplicated to 10 unique patients below)
      prisma.patientActivity.findMany({
        where: { action: 'Dental chart updated' },
        orderBy: { createdAt: 'desc' },
        take: 20,
        include: { patient: { select: { id: true, firstName: true, lastName: true } } },
      }),
      // All treatment plans for pipeline
      prisma.treatmentPlan.findMany({
        select: { status: true, costPerUnit: true, quantity: true, discount: true },
      }),
      // Charts updated today
      prisma.patientActivity.count({
        where: { action: 'Dental chart updated', createdAt: { gte: today } },
      }),
      // Treatments completed today
      prisma.patientActivity.count({
        where: { action: { startsWith: 'Treatment completed' }, createdAt: { gte: today } },
      }),
    ])

    // Deduplicate activity: one entry per patient (most recent)
    const seenPatients = new Set<string>()
    const recentActivity = rawActivity.filter(a => {
      if (seenPatients.has(a.patientId)) return false
      seenPatients.add(a.patientId)
      return true
    }).slice(0, 10)

    // Pipeline: group by status, sum UGX
    const pipeline: Record<string, { count: number; totalUGX: number }> = {}
    treatmentPlans.forEach(p => {
      if (!pipeline[p.status]) pipeline[p.status] = { count: 0, totalUGX: 0 }
      pipeline[p.status].count++
      pipeline[p.status].totalUGX += (Number(p.costPerUnit) * p.quantity - Number(p.discount))
    })

    res.json({
      recentActivity,
      pipeline,
      chartsToday,
      treatmentsCompleted,
    })
  } catch (e) {
    console.error(e)
    res.status(500).json({ error: 'Failed to fetch dental dashboard data' })
  }
})

// GET /clinical/analytics/dashboard
// One-request aggregation of all metrics and chart data for the main dashboard.
router.get('/analytics/dashboard', requireAuth, async (_req, res) => {
  try {
    const now          = new Date()
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

    const weekStart = new Date(now)
    const dow = weekStart.getDay()
    weekStart.setDate(weekStart.getDate() - (dow === 0 ? 6 : dow - 1))
    weekStart.setHours(0, 0, 0, 0)

    const [
      noShowWeek,
      totalWeekAppts,
      collectedThisMonth,
      billedThisMonth,
      unscheduledPlans,
      lapsedCount,
      statusCounts,
      agentConversations,
      aiBooked,
      messagesSent,
    ] = await Promise.all([
      prisma.appointment.count({ where: { startAt: { gte: weekStart }, status: 'NO_SHOW' } }),
      prisma.appointment.count({ where: { startAt: { gte: weekStart } } }),
      prisma.payment.aggregate({ _sum: { amountUGX: true }, where: { paidAt: { gte: startOfMonth } } }),
      prisma.invoice.aggregate({  _sum: { totalUGX:  true }, where: { createdAt: { gte: startOfMonth } } }),
      prisma.treatmentPlan.findMany({
        where:  { stage: 'Accepted & Unscheduled' },
        select: { costPerUnit: true, quantity: true, discount: true },
      }),
      prisma.patient.count({ where: { status: 'LAPSED' } }),
      prisma.patient.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.agentLog.count({ where: { createdAt: { gte: startOfMonth } } }),
      prisma.agentLog.count({ where: { createdAt: { gte: startOfMonth }, outcome: 'BOOKED' } }),
      prisma.nurtureLog.count({ where: { createdAt: { gte: startOfMonth }, status: { in: ['SENT', 'DELIVERED'] } } }),
    ])

    // Total/Seen/New/Returning — Kampala month-to-date, via the shared
    // patient-analytics service (patient-analytics.service.ts) so this
    // endpoint agrees with Reports rather than re-deriving the definitions
    // locally with a naive `new Date()` month boundary.
    //
    // "Seen" is deliberately reported as New + Returning (not the service's
    // raw getPatientsSeen count) because splitNewAndReturning excludes
    // imported patients with no known prior visit from BOTH buckets (their
    // true history predates the import and is unknown) — using the raw
    // attended count here could make Seen > New + Returning on the card,
    // which would look like a bug. This mirrors the reconciliation the
    // dashboard already relied on before this refactor (Seen was always
    // shown as the sum of the other two, never fetched independently).
    const mtdRange = kampalaMonthToDateRange()
    const [totalPatients, seenMtd] = await Promise.all([
      getTotalPatients(),
      getPatientsSeen(mtdRange),
    ])
    const { newIds, returningIds } = await splitNewAndReturning(seenMtd.patientIds, mtdRange.start)
    const newPatientsThisMonth       = newIds.length
    const returningPatientsThisMonth = returningIds.length
    const patientsSeenThisMonth      = newPatientsThisMonth + returningPatientsThisMonth

    // Avatar preview samples for the Patients Overview card — pulled from the
    // SAME canonical newIds/returningIds this endpoint already computed above,
    // not a separately-defined "new"/"returning" query. Previously the
    // frontend fetched these via GET /patients?filter=new_patient|returning,
    // which uses a different rule (COMPLETED-only, rolling 30 days, no
    // Kampala month boundary) — same headline number, different faces
    // underneath it. Small `take` since this is just a 3-avatar preview.
    const [newAvatarRows, returningAvatarRows] = await Promise.all([
      newIds.length > 0
        ? prisma.patient.findMany({ where: { id: { in: newIds } }, select: { id: true, firstName: true, lastName: true, avatarR2Key: true }, take: 3 })
        : [],
      returningIds.length > 0
        ? prisma.patient.findMany({ where: { id: { in: returningIds } }, select: { id: true, firstName: true, lastName: true, avatarR2Key: true }, take: 3 })
        : [],
    ])
    const toAvatar = (p: { id: string; firstName: string; lastName: string; avatarR2Key: string | null }) => ({
      id: p.id, firstName: p.firstName, lastName: p.lastName,
      avatarUrl: p.avatarR2Key ? getPublicUrl(p.avatarR2Key) : null,
    })
    const newAvatars       = newAvatarRows.map(toAvatar)
    const returningAvatars = returningAvatarRows.map(toAvatar)

    // Referral source for truly new patients this month (same rule as
    // before: only non-imported patients whose first attended visit is in
    // range are eligible — splitNewAndReturning already enforces that for newIds).
    const newPatientReferrals = newIds.length > 0
      ? await prisma.patient.findMany({ where: { id: { in: newIds } }, select: { referralSource: true } })
      : []
    const sourceMap: Record<string, number> = {}
    newPatientReferrals.forEach((p: { referralSource: string | null }) => {
      const s = p.referralSource || 'Unknown'
      sourceMap[s] = (sourceMap[s] || 0) + 1
    })
    const topReferralSource = Object.entries(sourceMap).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null

    const collected        = Number(collectedThisMonth._sum.amountUGX) || 0
    const billed           = Number(billedThisMonth._sum.totalUGX)     || 0
    const collectionRate   = billed > 0 ? Math.round((collected / billed) * 100) : 0
    const noShowRate       = totalWeekAppts > 0 ? Math.round((noShowWeek / totalWeekAppts) * 100) : 0
    const unscheduledValue = unscheduledPlans.reduce(
      (s, p) => s + Number(p.costPerUnit) * p.quantity - Number(p.discount), 0,
    )

    const revenueTrendRaw = await prisma.$queryRaw<{ month: string; revenue: bigint }[]>`
      SELECT TO_CHAR(DATE_TRUNC('month', "paidAt"), 'Mon') AS month,
             SUM("amountUGX")                              AS revenue
      FROM   payments
      WHERE  "paidAt" >= NOW() - INTERVAL '6 months'
      GROUP  BY DATE_TRUNC('month', "paidAt"), TO_CHAR(DATE_TRUNC('month', "paidAt"), 'Mon')
      ORDER  BY DATE_TRUNC('month', "paidAt")
    `

    res.json({
      metrics: {
        totalPatients,
        patientsSeenThisMonth,
        newPatientsThisMonth,
        returningPatientsThisMonth,
        topReferralSource,
        noShowRate,
        noShowCount:               noShowWeek,
        totalWeekAppts,
        revenueCollected:          collected,
        revenueBilled:             billed,
        collectionRate,
        unscheduledTreatmentValue: unscheduledValue,
        lapsedCount,
      },
      avatars: {
        new:       newAvatars,
        returning: returningAvatars,
      },
      charts: {
        revenueTrend:    revenueTrendRaw.map(r => ({ month: r.month, revenue: Number(r.revenue) })),
        statusBreakdown: statusCounts.map(s => ({ status: s.status, count: s._count._all })),
        aiPerformance: {
          conversationsHandled: agentConversations,
          appointmentsBooked:   aiBooked,
          messagesSent,
        },
      },
    })
  } catch (e) {
    console.error('[Dashboard Analytics]', e)
    res.status(500).json({ error: 'Failed to fetch dashboard analytics' })
  }
})

// GET /clinical/analytics/dashboard/trend
// Current Kampala month-to-date vs the same number of days into the
// previous month (kampalaPreviousMonthToDateRange — a fair "same day count"
// comparison, not partial-vs-full-month) for each of the 4 Patients
// Overview metrics. percentChange is always null (never Infinity/NaN) when
// the previous-period value is 0 — see safePercentChange in kampala-time.ts.
router.get('/analytics/dashboard/trend', requireAuth, async (_req, res) => {
  try {
    const currentRange  = kampalaMonthToDateRange()
    const previousRange = kampalaPreviousMonthToDateRange()

    const [currentSeen, previousSeen, totalPatientsNow, totalPatientsAsOfPrevious] = await Promise.all([
      getPatientsSeen(currentRange),
      getPatientsSeen(previousRange),
      getTotalPatients(),
      // "Total Patients" a month ago, for a fair growth comparison — patients
      // whose record existed by the equivalent point in the previous month.
      prisma.patient.count({ where: { createdAt: { lt: previousRange.end } } }),
    ])
    const [currentSplit, previousSplit] = await Promise.all([
      splitNewAndReturning(currentSeen.patientIds, currentRange.start),
      splitNewAndReturning(previousSeen.patientIds, previousRange.start),
    ])

    // Same New+Returning reconciliation as the main endpoint — see comment there.
    const currentSeenTotal  = currentSplit.newIds.length + currentSplit.returningIds.length
    const previousSeenTotal = previousSplit.newIds.length + previousSplit.returningIds.length

    const trend = (current: number, previous: number) => ({
      current,
      previous,
      percentChange: safePercentChange(current, previous),
    })

    res.json({
      range: {
        current:  { start: currentRange.start, end: currentRange.end },
        previous: { start: previousRange.start, end: previousRange.end },
      },
      trends: {
        totalPatients:     trend(totalPatientsNow, totalPatientsAsOfPrevious),
        patientsSeen:      trend(currentSeenTotal, previousSeenTotal),
        newPatients:       trend(currentSplit.newIds.length, previousSplit.newIds.length),
        returningPatients: trend(currentSplit.returningIds.length, previousSplit.returningIds.length),
      },
    })
  } catch (e) {
    console.error('[Dashboard Trend]', e)
    res.status(500).json({ error: 'Failed to fetch dashboard trend' })
  }
})

export default router

