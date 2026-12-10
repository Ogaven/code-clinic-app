import { demographicFields, validPatientDob, samePatientName, lockPatientPhone, patientPhoneCandidates, auditPatientChange } from '../utils/patient-integrity'
import { Router } from 'express'
import { z } from 'zod'
import { requireAuth } from '../middleware/auth'
import { clinicalStaff, adminOnly, adminAndReceptionist } from '../middleware/rbac'
import { auditLog } from '../middleware/audit'
import { validate } from '../middleware/validate'
import { getPublicUrl } from '../services/storage/r2'
import { formatPatientId } from '../lib/utils'
import multer from 'multer'
import { uploadAvatar, deleteFile } from '../services/storage/r2'
import { uploadLimiter } from '../middleware/rateLimit'
import { prisma } from '../lib/prisma'
import { logAudit } from '../services/audit.service'
import { normalizePhone, phoneVariants } from '../utils/phone'
import { createPatientWithBotConsent } from '../services/patient-consent.service'
import { authenticatedDoctorId, requireDoctorPatientAccess } from '../lib/doctor-access'
import { submitWalkInIntake } from '../services/previsit-intake.service'

const createPatientSchema = z.object({
  firstName:          z.string().trim().min(1),
  lastName:           z.string().trim().min(1),
  phone:              z.string().trim().min(1),
  email:              z.string().email().optional().or(z.literal('')),
  gender:             z.enum(['MALE', 'FEMALE', 'OTHER']).optional(), // OTHER kept for backward compat
  dob:                z.string().optional().or(z.literal('')),
  address:            z.string().optional().or(z.literal('')),
  district:           z.string().optional().or(z.literal('')),
  nextOfKinName:      z.string().optional().or(z.literal('')),
  nextOfKinPhone:     z.string().optional().or(z.literal('')),
  nextOfKinRelation:  z.string().optional().or(z.literal('')),
  allergies:          z.string().optional().or(z.literal('')),
  medicalHistory:     z.union([z.string(), z.array(z.string())]).optional(),
  referralSource:     z.string().optional().or(z.literal('')),
  importSource:       z.string().optional(),
  patientType:        z.enum(['NEW', 'EXISTING']).optional(),
  consentBotComms:    z.boolean().optional().default(true),
  status:             z.enum(['NEW_LEAD','UPCOMING','ACTIVE','DUE_RECALL','LAPSED','DORMANT','BALANCE_OWING']).optional(),
})

const updatePatientSchema = createPatientSchema.omit({ consentBotComms: true, importSource: true }).partial().extend({
  isActive: z.boolean().optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
  confirmedClearFields: z.array(z.enum(demographicFields)).optional(),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER', '']).optional(),
  guardianId:   z.string().nullable().optional(),
  isMinor:      z.boolean().optional(),
  relationship: z.string().nullable().optional(),
}).strict()

function parseCSVLine(line: string): string[] {
  const result: string[] = []
  let current = ''
  let inQuotes = false
  for (const char of line) {
    if (char === '"') { inQuotes = !inQuotes }
    else if (char === ',' && !inQuotes) { result.push(current); current = '' }
    else { current += char }
  }
  result.push(current)
  return result
}

const MONTH_MAP: Record<string, string> = {
  jan:'01',feb:'02',mar:'03',apr:'04',may:'05',jun:'06',
  jul:'07',aug:'08',sep:'09',oct:'10',nov:'11',dec:'12',
}

export function parseDob(raw: string): Date | null {
  const value = raw?.trim()
  if (!value) return null
  const calendar = (year: string, month: string, day: string) => {
    const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
    return validPatientDob(iso) ? new Date(iso + 'T00:00:00.000Z') : null
  }
  if (/^\d{4,5}$/.test(value)) {
    const date = new Date(Date.UTC(1899, 11, 30) + Number(value) * 86400000)
    return validPatientDob(date.toISOString().slice(0,10)) ? date : null
  }
  let parts = value.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (parts) return calendar(parts[1], parts[2], parts[3])
  parts = value.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/)
  if (parts) return calendar(parts[3], parts[2], parts[1])
  parts = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/)
  if (parts) {
    const [, first, second, year] = parts
    if (Number(first) <= 12 && Number(second) <= 12 && Number(first) !== Number(second)) return null
    return Number(second) > 12 ? calendar(year, first, second) : calendar(year, second, first)
  }
  parts = value.match(/^([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})$/)
  if (parts) {
    const month = MONTH_MAP[parts[1].toLowerCase().slice(0,3)]
    return month ? calendar(parts[3], month, parts[2]) : null
  }
  parts = value.match(/^(\d{1,2})\s+([A-Za-z]{3,9})\s+(\d{4})$/)
  if (parts) {
    const month = MONTH_MAP[parts[2].toLowerCase().slice(0,3)]
    return month ? calendar(parts[3], month, parts[1]) : null
  }
  return null
}

function cleanError(msg: string): string {
  // Strip Prisma boilerplate — keep only the human-readable part
  const lines = msg.split('\n')
  const first = lines[0].replace(/^(PrismaClientKnownRequestError|PrismaClientValidationError):\s*/i, '')
  return first.substring(0, 120)
}

const router = Router()
router.use(requireAuth)
router.param('id', requireDoctorPatientAccess(prisma))
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } })

// GET /patients
router.get('/', requireAuth, async (req, res) => {
  try {
    const q        = (req.query.q || req.query.search) as string | undefined
    const filter   = req.query.filter   as string | undefined
    const sortBy   = req.query.sortBy   as string | undefined
    const limit    = Math.min(Number(req.query.limit) || 50, 500)
    const offset   = Number(req.query.offset) || 0
    const doctorId = await authenticatedDoctorId(prisma, req.user!)
    if (req.user!.role === 'DOCTOR' && !doctorId) {
      res.status(404).json({ error: 'Doctor record not found' }); return
    }

    // Build search where clause
    const ccMatch = q ? /^CC-(\d+)$/i.exec(q.trim()) : null
    const searchWhere: any = q ? (
      ccMatch
        ? { patientNumber: parseInt(ccMatch[1], 10) }
        : {
            OR: [
              { firstName: { contains: q,                       mode: 'insensitive' } },
              { lastName:  { contains: q,                       mode: 'insensitive' } },
              // A query that looks like a real (near-)complete number is matched against
              // every historical phone format so a search in local "0..." form still finds
              // patients stored as "+256...", and vice versa. Shorter typeahead digit
              // strings fall back to a plain substring match.
              ...(q.replace(/\D/g, '').length >= 9
                ? phoneVariants(q).map(v => ({ phone: { contains: v } }))
                : [{ phone: { contains: q.replace(/[\s-]/g, '') } }]),
              { email:     { contains: q,                       mode: 'insensitive' } },
            ],
          }
    ) : {}

    // Build filter clause
    const filterWhere: any = {}
    if (filter === 'with_photo') {
      filterWhere.avatarR2Key = { not: null }
    } else if (filter === 'record_only') {
      // No completed appointments of any kind
      filterWhere.appointments = { none: { status: { in: ['COMPLETED', 'DEPARTED', 'SESSION_COMPLETE'] } } }
    } else if (filter === 'new_patient') {
      // First COMPLETED appointment within last 30 days, not imported
      const thirtyDaysAgo = new Date(); thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)
      const rows = await prisma.$queryRaw<{ id: string }[]>`
        SELECT p.id
        FROM patients p
        WHERE (p."importSource" IS NULL OR p."importSource" = '')
        AND EXISTS (
          SELECT 1 FROM appointments a
          WHERE a."patientId" = p.id AND a.status = 'COMPLETED'
        )
        AND (
          SELECT MIN(a."startAt") FROM appointments a
          WHERE a."patientId" = p.id AND a.status = 'COMPLETED'
        ) >= ${thirtyDaysAgo}
      `
      filterWhere.id = { in: rows.map(r => r.id) }
    } else if (filter === 'returning') {
      // More than one COMPLETED appointment
      const rows = await prisma.$queryRaw<{ patientId: string }[]>`
        SELECT "patientId"
        FROM appointments
        WHERE status = 'COMPLETED'
        GROUP BY "patientId"
        HAVING COUNT(*) > 1
      `
      filterWhere.id = { in: rows.map(r => r.patientId) }
    } else if (filter === 'new_today') {
      const today = new Date(); today.setHours(0,0,0,0)
      filterWhere.createdAt = { gte: today }
    } else if (filter === 'has_balance') {
      filterWhere.accountBalance = { gt: 0 }
    } else if (filter === 'has_plan') {
      filterWhere.treatmentPlans = { some: {} }
    } else if (filter === 'male') {
      filterWhere.gender = 'MALE'
    } else if (filter === 'female') {
      filterWhere.gender = 'FEMALE'
    } else if (['NEW_LEAD','UPCOMING','ACTIVE','DUE_RECALL','LAPSED','DORMANT','BALANCE_OWING'].includes(filter || '')) {
      filterWhere.status = filter
    } else if (filter === 'this_month') {
      const now = new Date()
      const start = new Date(now.getFullYear(), now.getMonth(), 1)
      const end   = new Date(now.getFullYear(), now.getMonth() + 1, 0)
      filterWhere.createdAt = { gte: start, lte: end }
    }

    const where = {
      AND: [
        searchWhere,
        filterWhere,
        ...(doctorId ? [{ appointments: { some: { doctorId } } }] : []),
      ],
    }

    // Build order
    let orderBy: any = { createdAt: 'desc' }
    if (sortBy === 'name')      orderBy = [{ lastName: 'asc' }, { firstName: 'asc' }]
    if (sortBy === 'balance')   orderBy = { accountBalance: 'desc' }

    const [patients, total] = await Promise.all([
      prisma.patient.findMany({
        where,
        take: limit,
        skip: offset,
        orderBy,
        include: {
          _count: { select: { appointments: true, treatmentPlans: true, dependents: true } },
          treatmentNotes: { orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, followUpStatus: true } },
          guardian: { select: { id: true, firstName: true, lastName: true } },
        },
      }),
      prisma.patient.count({ where }),
    ])
    const withUrls = patients.map((p) => ({
      ...p,
      patientId: formatPatientId(p.patientNumber),
      accountBalance: Number(p.accountBalance),
      avatarUrl: p.avatarR2Key ? getPublicUrl(p.avatarR2Key) : null,
    }))
    res.json({ data: withUrls, total, limit, offset })
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to fetch patients' }) }
})

// POST /patients — receptionist, doctor, or admin only
router.post('/', requireAuth, clinicalStaff, validate(createPatientSchema), auditLog('patients'), async (req, res) => {
  try {
    const {
      firstName, lastName, phone, email, gender, dob, address, district,
      nextOfKinName, nextOfKinPhone, nextOfKinRelation, allergies, medicalHistory,
      referralSource, importSource, patientType, consentBotComms,
    } = req.body
    if (!firstName || !lastName || !phone) {
      res.status(400).json({ error: 'firstName, lastName and phone are required' }); return
    }
    if (dob && !validPatientDob(dob)) { res.status(400).json({ error: 'Enter a valid past date of birth (YYYY-MM-DD)' }); return }
    const medHistory = Array.isArray(medicalHistory) ? medicalHistory.join(', ') : (medicalHistory ?? undefined)
    const patient = await prisma.$transaction(async (tx) => {
      await lockPatientPhone(tx, phone)
      const candidates = await patientPhoneCandidates(tx, phone)
      if (candidates.some(candidate => samePatientName(candidate, { firstName, lastName }))) return null
      const created = await createPatientWithBotConsent(tx, {
        firstName, lastName, phone: normalizePhone(phone),
        email:             email             || undefined,
        gender:            gender            || undefined,
        dob:               dob               ? new Date(dob) : undefined,
        address:           address           || undefined,
        district:          district          || undefined,
        nextOfKinName:     nextOfKinName     || undefined,
        nextOfKinPhone:    nextOfKinPhone    || undefined,
        nextOfKinRelation: nextOfKinRelation || undefined,
        allergies:         allergies         || undefined,
        medicalHistory:    medHistory        || undefined,
        referralSource:    referralSource    || undefined,
        patientType:       patientType       || 'NEW',
        ...(importSource ? { importSource, status: 'ACTIVE' as any } : {}),
      }, consentBotComms)
      await auditPatientChange(tx, req.user!.id, created.id, 'CREATE', demographicFields.filter(field => req.body[field] != null && req.body[field] !== ''))
      return created
    })
    if (!patient) { res.status(409).json({ error: 'A patient with this name and contact already exists. Search and verify the existing patient before registering again.' }); return }
    res.status(201).json({ ...patient, patientId: formatPatientId(patient.patientNumber), accountBalance: Number(patient.accountBalance) })
  } catch { res.status(500).json({ error: 'Failed to create patient' }) }
})

// POST /patients/import-csv — batch import with phone-based deduplication (skip if phone exists)
// Body: { records: Array<{ firstName, lastName, phone, email?, gender?, dob?, address?, referralSource? }> }
router.post('/import-csv', requireAuth, async (req, res) => {
  try {
    const { records } = req.body
    if (!Array.isArray(records) || records.length === 0) {
      res.status(400).json({ error: 'records array required' }); return
    }

    let created = 0, skipped = 0
    const errors: string[] = []

    for (let i = 0; i < records.length; i++) {
      try {
        const r = records[i]
        const firstName      = (r.firstName || '').trim()
        const normalizedPhone = normalizePhone((r.phone || '').trim())
        if (!firstName || !normalizedPhone) {
          skipped++
          errors.push(`Row ${i + 1}: missing first name or phone`)
          continue
        }

        let genderEnum: 'MALE' | 'FEMALE' | undefined
        if (r.gender?.toLowerCase().startsWith('m')) genderEnum = 'MALE'
        if (r.gender?.toLowerCase().startsWith('f')) genderEnum = 'FEMALE'
        const dobDate = r.dob ? parseDob(r.dob) ?? undefined : undefined
        if (r.dob && !dobDate) { skipped++; errors.push(`Row ${i + 1}: invalid or ambiguous date of birth; use YYYY-MM-DD`); continue }

        // Routed through the same advisory-lock-guarded find-or-create used by
        // the QR walk-in intake, so a concurrent QR submit and CSV import for
        // the same phone can't both pass a "not found" check and create two
        // rows, and an existing record's real data is never silently
        // overwritten by an imported row (only empty fields get filled in).
        const { outcome } = await submitWalkInIntake(prisma, {
          phone:     normalizedPhone,
          firstName,
          lastName:  (r.lastName || firstName).trim(),
          email:     r.email || undefined,
          gender:    genderEnum,
          dob:       dobDate ? dobDate.toISOString() : undefined,
          address:   r.address || undefined,
          referralSource: r.referralSource || undefined,
          importSource: 'CSV',
        })
        if (outcome === 'CREATED') created++
        else skipped++
      } catch (err: any) {
        errors.push(`Row ${i + 1}: ${cleanError(err.message)}`)
        skipped++
      }
    }

    console.log(`[patients/import-csv] created=${created} skipped=${skipped}`)
    res.json({ created, skipped, total: records.length, errors })
  } catch (err: any) { res.status(500).json({ error: err.message }) }
})

// POST /patients/import-sheet — import from public Google Sheet
// Body:
//   { sheetUrl, previewOnly?: true }                       → returns { headers, rows (first 5) }
//   { sheetUrl, columnMap: { firstName, lastName, phone, email, dob, gender, address } }  → imports
router.post('/import-sheet', requireAuth, async (req, res) => {
  try {
    const { sheetUrl, previewOnly, columnMap } = req.body
    if (!sheetUrl) { res.status(400).json({ error: 'Sheet URL required' }); return }
    // Extract sheet ID from any Google Sheets URL format
    const match = (sheetUrl as string).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)
    if (!match) { res.status(400).json({ error: 'Invalid Google Sheets URL. Expected: https://docs.google.com/spreadsheets/d/{ID}/...' }); return }
    const sheetId = match[1]
    const csvUrl  = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`
    const response = await fetch(csvUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CodeClinic/1.0)' },
      redirect: 'follow',
    })
    if (!response.ok) {
      res.status(400).json({ error: 'Could not access sheet. Make sure it is shared publicly (Anyone with link → can view)' }); return
    }
    const csvText = await response.text()
    // Google returns HTML login/error page when sheet is private or doesn't exist
    if (csvText.trimStart().startsWith('<!DOCTYPE') || csvText.trimStart().startsWith('<html')) {
      res.status(400).json({ error: 'Sheet is not publicly accessible. Open the sheet → Share → Anyone with the link → Viewer.' }); return
    }
    const lines   = csvText.trim().split('\n')
    if (lines.length < 2) { res.status(400).json({ error: 'Sheet appears to be empty or has no data rows' }); return }
    const headers = parseCSVLine(lines[0]).map(h => h.trim())

    // Preview mode: return headers + first 5 data rows + total row count
    if (previewOnly) {
      const dataLines = lines.slice(1).filter(l => l.trim())
      const rows = dataLines.slice(0, 5).map(line => {
        const values = parseCSVLine(line)
        const row: Record<string, string> = {}
        headers.forEach((h, idx) => { row[h] = values[idx]?.trim() || '' })
        return row
      })
      res.json({ headers, rows, total: dataLines.length })
      return
    }

    // Build field extractor using explicit columnMap if provided, else fall back to auto-detect
    const cm = columnMap as Record<string, string> | undefined
    const getField = (row: Record<string, string>, field: string, fallbacks: string[]): string => {
      if (cm?.[field]) return row[cm[field]] || ''
      for (const key of fallbacks) {
        const val = row[key] ?? row[key.toLowerCase()] ?? ''
        if (val) return val
      }
      return ''
    }

    let created = 0, updated = 0, skipped = 0
    const errors: string[] = []

    for (let i = 1; i < lines.length; i++) {
      if (!lines[i].trim()) continue
      try {
        const values = parseCSVLine(lines[i])
        const rawRow: Record<string, string> = {}
        headers.forEach((h, idx) => { rawRow[h] = values[idx]?.trim() || '' })
        // Also store lowercase-keyed version for auto-detect fallback
        const row: Record<string, string> = {}
        Object.entries(rawRow).forEach(([k, v]) => { row[k.toLowerCase()] = v; row[k] = v })

        const firstName = getField(row, 'firstName', ['first name', 'firstname', 'first_name']) || row['name']?.split(' ')[0] || ''
        const lastName  = getField(row, 'lastName',  ['last name', 'lastname', 'last_name'])   || row['name']?.split(' ').slice(1).join(' ') || ''
        const phone     = getField(row, 'phone',     ['phone', 'phone number', 'contact', 'tel', 'mobile'])
        const email     = getField(row, 'email',     ['email', 'email address'])
        const dob       = getField(row, 'dob',       ['dob', 'date of birth', 'birth date', 'birthdate'])
        const gender    = getField(row, 'gender',    ['gender', 'sex'])
        const address   = getField(row, 'address',   ['address', 'location'])

        const normalizedPhone = normalizePhone(phone)
        if (!firstName || !normalizedPhone) { skipped++; errors.push(`Row ${i + 1}: missing first name or phone`); continue }

        let genderEnum: 'MALE' | 'FEMALE' | undefined
        if (gender.toLowerCase().startsWith('m')) genderEnum = 'MALE'
        if (gender.toLowerCase().startsWith('f')) genderEnum = 'FEMALE'

        // parseDob returns null for invalid dates — never skip a row for bad DOB
        const dobDate = parseDob(dob) ?? undefined
        if (dob && !dobDate) { skipped++; errors.push(`Row ${i}: invalid or ambiguous date of birth; use YYYY-MM-DD`); continue }

        // Same advisory-lock-guarded find-or-create as the QR walk-in intake
        // and CSV import — prevents a concurrent QR submit / CSV import for
        // the same phone from creating a duplicate row, and never overwrites
        // a real stored value on an existing patient (only fills fields that
        // are currently empty; a genuine name/DOB mismatch is reported back
        // as requiring manual review instead of being silently applied).
        const { outcome, conflicts } = await submitWalkInIntake(prisma, {
          phone: normalizedPhone,
          firstName,
          lastName: lastName || firstName,
          email:    email || undefined,
          dob:      dobDate ? dobDate.toISOString() : undefined,
          gender:   genderEnum,
          address:  address || undefined,
          importSource: 'SHEET',
        })
        if (outcome === 'CREATED') created++
        else if (outcome === 'REQUIRES_REVIEW') {
          skipped++
          errors.push(`Row ${i + 1}: existing patient's ${conflicts!.join('/')} differs from sheet data — left unchanged, requires manual review`)
        } else updated++
      } catch (err: any) { errors.push(`Row ${i + 1}: ${cleanError(err.message)}`); skipped++ }
    }
    res.json({ created, updated, skipped, total: lines.length - 1, errors })
  } catch (err: any) { res.status(500).json({ error: err.message }) }
})

// POST /patients/bulk-delete — admin + receptionist only
router.post('/bulk-delete', requireAuth, adminAndReceptionist, async (req, res) => {
  // Legacy destructive action is disabled. Each patient can be deactivated
  // explicitly on their profile without deleting clinical or financial records.
  res.status(409).json({ error: 'Permanent bulk deletion is disabled. Deactivate verified patient records individually.' })
})

// GET /patients/referral-stats — MUST be before /:id to avoid Express matching as param
router.get('/referral-stats', requireAuth, async (_req, res) => {
  try {
    const now = new Date()
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1)

    const patients = await prisma.patient.findMany({
      select: {
        referralSource: true,
        createdAt:      true,
        invoices:       { select: { paidUGX: true } },
      },
    })

    const NOT_RECORDED = 'Not Recorded'
    const statsMap: Record<string, { count: number; revenue: number; thisMonth: number }> = {}
    for (const p of patients) {
      // NULL and empty-string both go to 'Not Recorded' — kept separate from named sources
      const src = p.referralSource?.trim() || NOT_RECORDED
      if (!statsMap[src]) statsMap[src] = { count: 0, revenue: 0, thisMonth: 0 }
      statsMap[src].count++
      statsMap[src].revenue += p.invoices.reduce((s, inv) => s + Number(inv.paidUGX), 0)
      if (new Date(p.createdAt) >= startOfMonth) statsMap[src].thisMonth++
    }

    // Named sources sorted by count descending; 'Not Recorded' always last
    const named = Object.entries(statsMap)
      .filter(([src]) => src !== NOT_RECORDED)
      .map(([source, d]) => ({ source, ...d }))
      .sort((a, b) => b.count - a.count)
    const notRecorded = statsMap[NOT_RECORDED]
    const stats = notRecorded
      ? [...named, { source: NOT_RECORDED, ...notRecorded }]
      : named

    res.json({ stats })
  } catch { res.status(500).json({ error: 'Failed to fetch referral stats' }) }
})

// GET /patients/:id
router.get('/:id', requireAuth, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: req.params.id },
      include: {
        appointments: {
          include: {
            service: { select: { name: true, colour: true, priceUGX: true } },
            doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
          },
          orderBy: { startAt: 'desc' }, take: 20,
        },
        invoices: { orderBy: { createdAt: 'desc' }, take: 10 },
        feedback: { orderBy: { submittedAt: 'desc' }, take: 10 },
        // Structured treatment summary for the Patient Overview — one
        // reliable place staff can see active/completed treatments and any
        // outstanding patient-requested follow-up without hopping to the
        // Treatment Plan tab or the Pipeline board (which only show their
        // own page-scoped query). Same fields clinical.ts's treatment-plans
        // list already returns to these same authenticated roles.
        treatmentPlans: {
          select: {
            id: true, serviceId: true, toothNumber: true, status: true, stage: true,
            quantity: true, costPerUnit: true, discount: true, notes: true,
            followUpAt: true, followUpReason: true, followUpNote: true,
            doctorId: true, doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
            createdAt: true, updatedAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
        guardian: { select: { id: true, firstName: true, lastName: true, phone: true, patientNumber: true } },
        dependents: {
          select: { id: true, firstName: true, lastName: true, phone: true, patientNumber: true, relationship: true, isMinor: true, accountBalance: true },
          orderBy: { firstName: 'asc' },
        },
      },
    })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    const avatarUrl = patient.avatarR2Key ? getPublicUrl(patient.avatarR2Key) : null
    // medicalNotesEncrypted is deeper clinical content than allergies/
    // medicalHistory (which front-desk legitimately needs for safety/intake)
    // — every patient-profile UI already treats it as Doctor/Admin-only (it's
    // never rendered on the Receptionist patient page), and the same field
    // was already recognised as GDPR-sensitive when it was found leaking
    // into the receptionist AI agent's output (see agent-tools.ts history).
    // This endpoint was the one place that boundary wasn't enforced
    // server-side — any authenticated role could read it directly from the
    // API response even though no UI for their role displayed it.
    const isClinicalRole = req.user!.role === 'ADMIN' || req.user!.role === 'DOCTOR'
    // Read-audit only the genuinely sensitive case — a clinical role actually
    // receiving real medicalNotesEncrypted content — not every profile open.
    // Reception opens this same route dozens of times a day for ordinary
    // front-desk work with the field already redacted above; auditing that
    // traffic would bury the signal this exists to capture. Never logs the
    // note content itself, only who/what/when it was viewed.
    if (isClinicalRole && patient.medicalNotesEncrypted) {
      await logAudit({
        userId: req.user!.id,
        actionType: 'VIEW_SENSITIVE',
        entityType: 'PATIENT',
        entityId: patient.id,
        entityName: `${patient.firstName} ${patient.lastName}`,
        notes: 'Viewed clinical notes (medicalNotesEncrypted) via patient profile',
        req,
      })
    }
    res.json({
      ...patient,
      medicalNotesEncrypted: isClinicalRole ? patient.medicalNotesEncrypted : null,
      patientId: formatPatientId(patient.patientNumber),
      accountBalance: Number(patient.accountBalance),
      avatarUrl,
      invoices: patient.invoices.map(i => ({ ...i, totalUGX: Number(i.totalUGX), subtotalUGX: Number(i.subtotalUGX), vatUGX: Number(i.vatUGX), paidUGX: Number(i.paidUGX) })),
      dependents: patient.dependents.map(d => ({ ...d, accountBalance: Number(d.accountBalance) })),
    })
  } catch { res.status(500).json({ error: 'Failed to fetch patient' }) }
})

// GET /patients/:id/family-balance — guardian's own balance + all dependents
router.get('/:id/family-balance', requireAuth, async (req, res) => {
  try {
    const guardian = await prisma.patient.findUnique({
      where: { id: req.params.id },
      select: { id: true, firstName: true, lastName: true, accountBalance: true, patientNumber: true, dependents: {
        select: { id: true, firstName: true, lastName: true, accountBalance: true, patientNumber: true, relationship: true },
        orderBy: { firstName: 'asc' },
      } },
    })
    if (!guardian) { res.status(404).json({ error: 'Patient not found' }); return }
    const guardianBalance = Number(guardian.accountBalance)
    const dependentBalances = guardian.dependents.map(d => ({ ...d, accountBalance: Number(d.accountBalance) }))
    const familyTotal = guardianBalance + dependentBalances.reduce((s, d) => s + d.accountBalance, 0)
    res.json({ guardianBalance, dependents: dependentBalances, familyTotal })
  } catch { res.status(500).json({ error: 'Failed to fetch family balance' }) }
})

// GET /patients/:id/ai-conversation — preview for the Patient Profile Overview tab.
// Prefers a conversation directly linked via patientId; falls back to matching the
// patient's own phone number (both +/no-+ forms) for older conversations that predate
// the patient record being linked, or were created before the patientId FK was set.
router.get('/:id/ai-conversation', requireAuth, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: req.params.id },
      select: { phone: true },
    })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }

    let conversation = await prisma.aiConversation.findFirst({
      where: { patientId: req.params.id },
      orderBy: { updatedAt: 'desc' },
    })

    if (!conversation && patient.phone) {
      conversation = await prisma.aiConversation.findFirst({
        where: { phoneNumber: { in: phoneVariants(patient.phone) } },
        orderBy: { updatedAt: 'desc' },
      })
    }

    if (!conversation) { res.json({ found: false }); return }

    const messages = await prisma.aiMessage.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { id: true, role: true, content: true, createdAt: true },
    })

    res.json({
      found:          true,
      conversationId: conversation.id,
      channel:        conversation.channel,
      phoneNumber:    conversation.phoneNumber,
      updatedAt:      conversation.updatedAt,
      messages:       messages.reverse(),
    })
  } catch (err: any) {
    console.error('[Patients] ai-conversation fetch error:', err.message)
    res.status(500).json({ error: 'Failed to fetch AI conversation' })
  }
})

// GET /patients/:id/timeline
router.get('/:id/timeline', requireAuth, async (req, res) => {
  try {
    const { id } = req.params

    const patient = await prisma.patient.findUnique({
      where: { id },
      select: { phone: true, createdAt: true, status: true, importSource: true },
    })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }

    const [appointments, invoices, conversations] = await Promise.all([
      prisma.appointment.findMany({
        where: { patientId: id },
        include: {
          service: { select: { name: true, colour: true } },
          doctor:  { include: { user: { select: { firstName: true, lastName: true } } } },
        },
        orderBy: { startAt: 'desc' },
      }),
      prisma.invoice.findMany({
        where: { patientId: id },
        select: { totalUGX: true, paidUGX: true, status: true },
      }),
      prisma.aiConversation.findMany({
        where: { phoneNumber: patient.phone },
        include: {
          messages: { orderBy: { createdAt: 'asc' }, take: 50 },
          _count:   { select: { messages: true } },
        },
        orderBy: { updatedAt: 'desc' },
      }),
    ])

    const totalBilled  = invoices.reduce((s, i) => s + Number(i.totalUGX), 0)
    const totalPaid    = invoices.reduce((s, i) => s + Number(i.paidUGX),   0)
    const outstanding  = totalBilled - totalPaid

    const now = new Date()
    const lastCompleted = appointments.find(
      a => a.status === 'COMPLETED' && new Date(a.startAt) <= now,
    )
    // Imported patients default to ACTIVE if no appointment history yet
    let patientStatus: string = patient.importSource ? 'ACTIVE' : 'NEW_LEAD'
    if (lastCompleted) {
      const days = (now.getTime() - new Date(lastCompleted.startAt).getTime()) / 86_400_000
      if      (days <= 90)  patientStatus = 'ACTIVE'
      else if (days <= 365) patientStatus = 'LAPSED'
      else                  patientStatus = 'DORMANT'
    } else if (appointments.some(a => new Date(a.startAt) > now)) {
      patientStatus = 'UPCOMING'
    }

    res.json({
      appointments,
      financial: { totalBilled, totalPaid, outstanding, invoiceCount: invoices.length },
      conversations: conversations.map(c => ({
        id:           c.id,
        channel:      c.channel,
        phoneNumber:  c.phoneNumber,
        status:       c.status,
        agentEnabled: c.agentEnabled,
        createdAt:    c.createdAt,
        updatedAt:    c.updatedAt,
        messageCount: c._count.messages,
        messages:     c.messages,
      })),
      patientStatus,
      savedStatus: patient.status,  // stored DB status for the override dropdown
    })
  } catch (e) { console.error(e); res.status(500).json({ error: 'Failed to fetch timeline' }) }
})

// GET /patients/:id/activity
router.get('/:id/activity', requireAuth, async (req, res) => {
  try {
    const activities = await prisma.patientActivity.findMany({
      where: { patientId: req.params.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
    res.json(activities)
  } catch { res.status(500).json({ error: 'Failed to fetch activities' }) }
})

// GET /patients/activity/batch?patientIds=a,b,c&startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
// One-query alternative to calling GET /patients/:id/activity per patient —
// used by the Patient Flow report, which otherwise fires one request per
// appointment (real risk on a "month" view with many appointments). Scoped
// to a date range (same Africa/Nairobi convention as scheduling.ts) since
// every caller of this route already knows the appointment period and stage
// activity always lands within it, so it also bounds the row count instead
// of relying on a per-patient take() that a batch query can't express.
router.get('/activity/batch', requireAuth, async (req, res) => {
  try {
    const patientIds = ((req.query.patientIds as string) || '').split(',').map(s => s.trim()).filter(Boolean)
    if (patientIds.length === 0) { res.json([]); return }

    const startDate = req.query.startDate as string | undefined
    const endDate   = req.query.endDate   as string | undefined
    const where: any = { patientId: { in: patientIds } }
    if (startDate || endDate) {
      where.createdAt = {}
      if (startDate) where.createdAt.gte = new Date(startDate + 'T00:00:00+03:00')
      if (endDate)   where.createdAt.lte = new Date(endDate   + 'T23:59:59+03:00')
    }

    const activities = await prisma.patientActivity.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    })
    res.json(activities)
  } catch { res.status(500).json({ error: 'Failed to fetch activities' }) }
})

// PATCH /patients/:id — clinical staff only
router.patch('/:id', requireAuth, clinicalStaff, validate(updatePatientSchema), async (req, res) => {
  try {
    const { expectedUpdatedAt, confirmedClearFields = [], ...requested } = req.body
    if (requested.guardianId === req.params.id) {
      res.status(400).json({ error: 'A patient cannot be their own guardian' }); return
    }
    if (requested.dob && !validPatientDob(requested.dob)) {
      res.status(400).json({ error: 'Enter a valid past date of birth (YYYY-MM-DD)' }); return
    }
    const result = await prisma.$transaction(async tx => {
      const before = await tx.patient.findUnique({ where: { id: req.params.id } })
      if (!before) return { status: 404, error: 'Patient not found' }
      if (expectedUpdatedAt && expectedUpdatedAt !== before.updatedAt.toISOString()) {
        return { status: 409, error: 'This profile changed since it was opened. Reopen it and review your edits.' }
      }
      const data: Record<string, unknown> = {}
      for (const [key, raw] of Object.entries(requested)) {
        const old = (before as unknown as Record<string, unknown>)[key]
        let value: unknown = typeof raw === 'string' ? raw.trim() : raw
        if (key === 'medicalHistory' && Array.isArray(value)) value = value.join(', ').trim()
        if (key === 'phone' && value) value = normalizePhone(value as string)
        if (key === 'dob' && value) value = new Date(value as string)
        const demographic = demographicFields.includes(key as typeof demographicFields[number])
        if (demographic && value === '') {
          if (['firstName','lastName','phone'].includes(key)) return { status: 400, error: 'Name and phone cannot be empty' }
          if (old == null || old === '') continue
          if (!confirmedClearFields.includes(key)) return { status: 400, error: `Confirm removal of ${key} before saving` }
          value = null
        }
        if (key === 'guardianId' || key === 'relationship') value = value || null
        if (value instanceof Date && old instanceof Date ? value.getTime() === old.getTime() : value === old) continue
        data[key] = value
      }
      const fields = Object.keys(data)
      if (fields.some(field => demographicFields.includes(field as typeof demographicFields[number])) && !expectedUpdatedAt) {
        return { status: 409, error: 'Reload the patient profile before changing personal information' }
      }
      if (requested.isActive === true && await tx.auditLog.findFirst({ where: { resource: 'PATIENT', resourceId: before.id, action: 'MERGE_SOURCE' }, select: { id: true } })) {
        return { status: 409, error: 'This duplicate was archived during a merge. Contact an administrator to review the merge history.' }
      }
      if (fields.some(field => ['firstName', 'lastName', 'phone'].includes(field))) {
        const nextPhone = (data.phone as string | undefined) ?? before.phone
        await lockPatientPhone(tx, nextPhone)
        const matches = await patientPhoneCandidates(tx, nextPhone)
        const nextName = { firstName: (data.firstName as string | undefined) ?? before.firstName, lastName: (data.lastName as string | undefined) ?? before.lastName }
        if (matches.some(candidate => candidate.id !== before.id && samePatientName(candidate, nextName))) {
          return { status: 409, error: 'This identity matches another patient. Review for duplicates before changing name or contact.' }
        }
      }
      if (!fields.length) return { status: 200, patient: before }
      const changed = await tx.patient.updateMany({ where: { id: before.id, updatedAt: before.updatedAt }, data: { ...data, updatedAt: new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1)) } })
      if (changed.count !== 1) return { status: 409, error: 'Patient information changed during saving. Review and retry.' }
      await auditPatientChange(tx, req.user!.id, before.id, 'UPDATE', fields)
      return { status: 200, patient: await tx.patient.findUniqueOrThrow({ where: { id: before.id } }) }
    })
    if (!result.patient) { res.status(result.status).json({ error: result.error }); return }
    const patient = result.patient
    res.json({ ...patient, medicalNotesEncrypted: req.user!.role === 'RECEPTIONIST' ? null : patient.medicalNotesEncrypted, patientId: formatPatientId(patient.patientNumber), accountBalance: Number(patient.accountBalance) })
  } catch { res.status(500).json({ error: 'Failed to update patient' }) }
})

// DELETE /patients/:id — admin + receptionist only
router.delete('/:id', requireAuth, adminAndReceptionist, async (_req, res) => {
  res.status(409).json({ error: 'Permanent patient deletion is disabled. Use Deactivate to preserve the patient history.' })
})

// POST /patients/:id/merge — admin + receptionist
router.post('/:id/merge', requireAuth, adminOnly, async (req, res) => {
  try {
    const targetId = req.params.id
    const { sourceId, confirmedSamePatient, targetUpdatedAt, sourceUpdatedAt } = req.body
    if (typeof sourceId !== 'string' || sourceId === targetId || confirmedSamePatient !== true) {
      res.status(400).json({ error: 'Select a different patient and explicitly confirm the identity' }); return
    }
    const result = await prisma.$transaction(async tx => {
      const [target, source] = await Promise.all([
        tx.patient.findUnique({ where: { id: targetId } }),
        tx.patient.findUnique({ where: { id: sourceId } }),
      ])
      if (!target || !source) return { status: 404, error: 'Patient not found' }
      if (!target.isActive || !source.isActive || target.updatedAt.toISOString() !== targetUpdatedAt || source.updatedAt.toISOString() !== sourceUpdatedAt) {
        return { status: 409, error: 'Both records must be active and freshly reviewed before merging' }
      }
      if (!samePatientName(target, source) || !target.dob || !source.dob || target.dob.getTime() !== source.dob.getTime() ||
        normalizePhone(target.phone) !== normalizePhone(source.phone)) {
        return { status: 409, error: 'Names, date of birth and contact must corroborate the same identity before merging' }
      }
      // Preserve record IDs and all original values. Relations that can be
      // safely transferred are moved atomically; conflicts and active
      // automation or immutable production ledgers require manual reconciliation.
      const dependencies = await tx.patient.findUniqueOrThrow({ where: { id: sourceId }, select: {
        _count: { select: {
          nurtureLogs: true, agentLogs: true, agentMemory: true, outboundQueue: true,
          aiConversations: true, aiScheduledMessages: true, patientSponsors: true,
          botMessageLogs: true, sequenceEnrollments: true, scheduledTouches: true,
          callEvents: true, waitlistNotifications: true, reviewRequestLogs: true,
          waitlistEntries: true, clinicalProductionEntries: true, dependents: true, crmReferrals: true,
        } }, dentalChart: { select: { id: true } }, collectionsCase: { select: { id: true } },
      } })
      if (Object.values(dependencies._count).some(count => count > 0) || dependencies.collectionsCase ||
          source.accountBalance !== 0 || source.guardianId || source.familyAccountId || source.crmReferredByPatientId ||
          source.medicalNotesEncrypted || source.avatarR2Key) {
        return { status: 409, error: 'This duplicate has dependencies or balances requiring clinical reconciliation before merging.' }
      }
      if (dependencies.dentalChart && await tx.dentalChart.findUnique({ where: { patientId: targetId }, select: { id: true } })) {
        return { status: 409, error: 'Both records contain dental charts. A dentist must reconcile them first.' }
      }
      const [legacyConsents, channelConsents] = await Promise.all([
        tx.patientConsent.findMany({ where: { patientId: { in: [sourceId, targetId] } }, orderBy: [{ grantedAt: 'desc' }, { id: 'desc' }] }),
        tx.consentLog.findMany({ where: { patientId: { in: [sourceId, targetId] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      ])
      const latestLegacy = (id: string) => {
        const decisions = new Map<string, boolean>()
        for (const row of legacyConsents) if (row.patientId === id && !decisions.has(row.consentType)) decisions.set(row.consentType, row.granted && !row.revokedAt)
        return decisions
      }
      const latestChannel = (id: string) => {
        const decisions = new Map<string, string>()
        for (const row of channelConsents) if (row.patientId === id && !decisions.has(row.channel)) decisions.set(row.channel, row.status)
        return decisions
      }
      const conflicts = <T,>(a: Map<string,T>, b: Map<string,T>) => [...a].some(([key, value]) => b.has(key) && b.get(key) !== value)
      const effectiveWhatsApp = (id: string) => latestChannel(id).has('WHATSAPP') ? latestChannel(id).get('WHATSAPP') === 'OPT_IN' : latestLegacy(id).get('BOT_COMMUNICATION')
      const sourceWhatsApp = effectiveWhatsApp(sourceId), targetWhatsApp = effectiveWhatsApp(targetId)
      if ((sourceWhatsApp !== undefined && targetWhatsApp !== undefined && sourceWhatsApp !== targetWhatsApp) || conflicts(latestLegacy(sourceId), latestLegacy(targetId)) || conflicts(latestChannel(sourceId), latestChannel(targetId))) {
        return { status: 409, error: 'Consent histories disagree. Verify patient preferences and reconcile before merging.' }
      }
      const data: Record<string, unknown> = {}
      const blocked: string[] = []
      for (const field of demographicFields) {
        const a = target[field], b = source[field]
        if (a == null || a === '') { if (b != null && b !== '') data[field] = b }
        else if (b != null && b !== '' && (a instanceof Date && b instanceof Date ? a.getTime() !== b.getTime() : a !== b)) {
          if (!['firstName','lastName','phone'].includes(field)) blocked.push(field)
        }
      }
      if (blocked.length) return { status: 409, error: 'Resolve conflicting patient fields before merging: ' + blocked.join(', ') }
      const archived = await tx.patient.updateMany({ where: { id: sourceId, updatedAt: source.updatedAt, isActive: true }, data: { isActive: false } })
      if (archived.count !== 1) throw new Error('PATIENT_CHANGED')
      const updated = await tx.patient.updateMany({ where: { id: targetId, updatedAt: target.updatedAt, isActive: true }, data: { ...data, updatedAt: new Date() } })
      if (updated.count !== 1) throw new Error('PATIENT_CHANGED')
      const move = { where: { patientId: sourceId }, data: { patientId: targetId } }
      // Every supported record retains its own ID and timestamps; patient links
      // are the sole transferred values. Existing appointment/invoice relations
      // still reference the same record IDs after the transfer.
      await tx.appointment.updateMany(move)
      await tx.invoice.updateMany(move)
      await tx.payment.updateMany(move)
      await tx.patientFeedback.updateMany(move)
      await tx.treatmentPlan.updateMany(move)
      await tx.treatmentNote.updateMany(move)
      await tx.patientDocument.updateMany(move)
      await tx.patientActivity.updateMany(move)
      await tx.patientRecareCall.updateMany(move)
      await tx.dentalChart.updateMany(move)
      await tx.patientConsent.updateMany(move)
      await tx.consentLog.updateMany(move)
      await auditPatientChange(tx, req.user!.id, sourceId, 'MERGE_SOURCE', ['isActive'], targetId)
      await auditPatientChange(tx, req.user!.id, targetId, 'MERGE_TARGET', Object.keys(data), sourceId)
      return { status: 200 }
    }, { isolationLevel: 'Serializable' })
    if (result.status !== 200) { res.status(result.status).json({ error: result.error }); return }
    res.json({ merged: true, targetId, archivedSourceId: sourceId })
  } catch (error) {
    if ((error as {code?: string})?.code === 'P2034' || (error instanceof Error && error.message === 'PATIENT_CHANGED')) {
      res.status(409).json({ error: 'Patient records changed. Review both profiles again.' }); return
    }
    res.status(500).json({ error: 'Failed to merge patients' })
  }
})

// ── Guardian / FamilyAccount management ──────────────────────────────────────
// GET /patients/:id/guardians — list guardians for the patient's family account
router.get('/:id/guardians', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: req.params.id },
      select: { familyAccountId: true },
    })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    if (!patient.familyAccountId) { res.json({ guardians: [] }); return }
    const guardians = await prisma.guardian.findMany({
      where: { familyAccountId: patient.familyAccountId },
      orderBy: [{ isCommunicationContact: 'desc' }, { createdAt: 'asc' }],
    })
    res.json({ guardians })
  } catch { res.status(500).json({ error: 'Failed to fetch guardians' }) }
})

// POST /patients/:id/family-account — create a family account and link this patient to it
router.post('/:id/family-account', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({ where: { id: req.params.id } })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    if (patient.familyAccountId) {
      res.status(409).json({ error: 'Patient already linked to a family account', familyAccountId: patient.familyAccountId })
      return
    }
    const name = req.body.name || `${patient.firstName} ${patient.lastName} Family`
    const account = await prisma.familyAccount.create({ data: { name } })
    await prisma.patient.update({ where: { id: req.params.id }, data: { familyAccountId: account.id } })
    res.status(201).json({ familyAccount: account })
  } catch { res.status(500).json({ error: 'Failed to create family account' }) }
})

// POST /patients/:id/guardians — add a guardian to the patient's family account
router.post('/:id/guardians', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const patient = await prisma.patient.findUnique({ where: { id: req.params.id }, select: { familyAccountId: true } })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    if (!patient.familyAccountId) {
      res.status(422).json({ error: 'Patient must be linked to a family account first' })
      return
    }
    const { firstName, lastName, phone, email, relationship, isCommunicationContact } = req.body
    if (!firstName || !lastName || !phone || !relationship) {
      res.status(400).json({ error: 'firstName, lastName, phone, and relationship are required' })
      return
    }
    const guardian = await prisma.guardian.create({
      data: {
        familyAccountId: patient.familyAccountId,
        firstName, lastName, phone: normalizePhone(phone),
        email: email || null,
        relationship,
        isCommunicationContact: isCommunicationContact !== false,
      },
    })
    res.status(201).json({ guardian })
  } catch { res.status(500).json({ error: 'Failed to add guardian' }) }
})

// PATCH /patients/:id/guardians/:guardianId — update a guardian
router.patch('/:id/guardians/:guardianId', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    const { guardianId } = req.params
    const { firstName, lastName, phone, email, relationship, isCommunicationContact, isActive } = req.body
    const guardian = await prisma.guardian.update({
      where: { id: guardianId },
      data: {
        ...(firstName !== undefined && { firstName }),
        ...(lastName  !== undefined && { lastName }),
        ...(phone     !== undefined && { phone: normalizePhone(phone) }),
        ...(email     !== undefined && { email }),
        ...(relationship !== undefined && { relationship }),
        ...(isCommunicationContact !== undefined && { isCommunicationContact }),
        ...(isActive !== undefined && { isActive }),
      },
    })
    res.json({ guardian })
  } catch { res.status(500).json({ error: 'Failed to update guardian' }) }
})

// DELETE /patients/:id/guardians/:guardianId — deactivate (soft-delete) a guardian
router.delete('/:id/guardians/:guardianId', requireAuth, adminAndReceptionist, async (req, res) => {
  try {
    await prisma.guardian.update({ where: { id: req.params.guardianId }, data: { isActive: false } })
    res.json({ ok: true })
  } catch { res.status(500).json({ error: 'Failed to deactivate guardian' }) }
})

// POST /patients/:id/avatar
router.post('/:id/avatar', requireAuth, uploadLimiter, upload.single('avatar'), async (req, res) => {
  try {
    if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return }
    if (!['image/jpeg','image/png','image/webp'].includes(req.file.mimetype)) {
      res.status(400).json({ error: 'Only JPEG, PNG or WebP allowed' }); return
    }
    const patient = await prisma.patient.findUnique({ where: { id: req.params.id } })
    if (!patient) { res.status(404).json({ error: 'Patient not found' }); return }
    if (patient.avatarR2Key) await deleteFile(patient.avatarR2Key).catch(() => {})
    const r2Key = await uploadAvatar(req.file.buffer, req.file.mimetype, 'patients', req.params.id)
    await prisma.patient.update({ where: { id: req.params.id }, data: { avatarR2Key: r2Key } })
    const avatarUrl = getPublicUrl(r2Key)
    res.json({ avatarUrl, r2Key })
  } catch { res.status(500).json({ error: 'Upload failed' }) }
})

export default router
