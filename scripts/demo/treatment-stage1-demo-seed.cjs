#!/usr/bin/env node
// Synthetic data for the LOCAL Stage 1 treatment follow-up demonstration.
// Every person here is fictitious and marked "(Demo)"; phone numbers use a
// reserved test range and emails use the non-routable .invalid domain.
// Refuses to run against anything except a local *_demo_disposable database.
// Dates are relative to "now" in Africa/Kampala so the queues look right on
// the day of the demonstration.
const path = require('node:path')
const root = path.resolve(__dirname, '../..')
const { PrismaClient } = require(require.resolve('@prisma/client', { paths: [path.join(root, 'packages/database')] }))
const bcrypt = require(require.resolve('bcryptjs', { paths: [path.join(root, 'apps/api')] }))

const url = process.env.DATABASE_URL || ''
const localDemo = /^postgres(ql)?:\/\/[^@/]*@?(localhost|127\.0\.0\.1)(:\d+)?\/[a-z0-9_]*_demo_disposable(\?.*)?$/.test(url)
// The online staging environment uses its own dedicated database and role.
const stagingDb = process.env.CODECLINIC_ENV === 'staging' && /\/codeclinic_staging(\?|$)/.test(url) && /^postgres(ql)?:\/\/codeclinic_staging[:@]/.test(url)
if (!localDemo && !stagingDb) {
  console.error('Refusing: DATABASE_URL must be a local *_demo_disposable database or the dedicated staging database'); process.exit(1)
}
const PASSWORD = process.env.DEMO_PASSWORD || (stagingDb ? '' : 'Demo-Clinic-2026!')
if (!PASSWORD || PASSWORD.length < 12) { console.error('Refusing: staging requires DEMO_PASSWORD (12+ characters)'); process.exit(1) }
const prisma = new PrismaClient()
// Stable UUIDs like real patient ids (the booking API validates patientId as a UUID).
const demoUuid = key => {
  const h = require('node:crypto').createHash('sha256').update('codeclinic-demo:' + key).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}
const H = 3600e3, D = 24 * H
// Kampala wall-clock time `dayOffset` days from today, as a UTC instant.
const kampala = (dayOffset, hour, minute = 0) => {
  const k = new Date(Date.now() + 3 * H)
  return new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate() + dayOffset, hour - 3, minute))
}

async function main() {
  const passwordHash = await bcrypt.hash(PASSWORD, 10)
  // Proposed safe role mapping (see docs/releases/treatment-stage1-management-acceptance.md).
  const staff = [
    { key: 'admin', role: 'ADMIN', firstName: 'Alex', lastName: 'Administrator (Demo)', permissions: {} },
    { key: 'manager', role: 'RECEPTIONIST', firstName: 'Maria', lastName: 'Practice Manager (Demo)', permissions: { treatmentPipeline: true } },
    { key: 'coordinator', role: 'RECEPTIONIST', firstName: 'Grace', lastName: 'Treatment Coordinator (Demo)', permissions: { treatmentPipeline: true } },
    { key: 'reception', role: 'RECEPTIONIST', firstName: 'Ruth', lastName: 'Front Desk (Demo)', permissions: { treatmentPipeline: false } },
    { key: 'dentist', role: 'DOCTOR', firstName: 'Daniel', lastName: 'Dentist (Demo)', permissions: {} },
    { key: 'dentist2', role: 'DOCTOR', firstName: 'Esther', lastName: 'Second Dentist (Demo)', permissions: {} },
  ]
  const users = {}
  for (const s of staff) {
    users[s.key] = await prisma.user.upsert({
      where: { email: `demo.${s.key}@codeclinic-demo.invalid` },
      update: { role: s.role, isActive: true, passwordHash, twoFactorEnabled: false, permissions: JSON.stringify(s.permissions) },
      create: { email: `demo.${s.key}@codeclinic-demo.invalid`, role: s.role, firstName: s.firstName, lastName: s.lastName, passwordHash, isActive: true, permissions: JSON.stringify(s.permissions) },
    })
  }
  const dentist = await prisma.doctor.upsert({ where: { userId: users.dentist.id }, update: { isActive: true }, create: { userId: users.dentist.id } })
  const dentist2 = await prisma.doctor.upsert({ where: { userId: users.dentist2.id }, update: { isActive: true }, create: { userId: users.dentist2.id } })
  const services = {}
  for (const [name, category, priceUGX] of [
    ['Porcelain Crown (Demo)', 'Restorative', 900000], ['Root Canal Treatment (Demo)', 'Endodontics', 650000],
    ['Dental Implant (Demo)', 'Implants', 3500000], ['Clear Aligners (Demo)', 'Orthodontics', 6000000],
    ['Scaling and Polishing (Demo)', 'Hygiene', 150000],
  ]) services[category] = await prisma.service.upsert({ where: { name }, update: {}, create: { name, category, priceUGX } })

  const cases = [
    // key, first name, last name, service category, dentist, plan fields
    ['due-today', 'Amina', 'Nakato', 'Restorative', dentist, { followUpAt: kampala(0, 15), coordinatorId: users.coordinator.id, patientDecision: 'Undecided', decisionReason: 'Considering cost; asked about a payment plan', nextAction: 'Call with 3-month payment plan options', toothNumber: '36' }],
    ['due-today-2', 'Brian', 'Okello', 'Endodontics', dentist, { followUpAt: kampala(0, 11, 30), coordinatorId: users.manager.id, patientDecision: 'Accepted', decisionReason: null, nextAction: 'Confirm preferred appointment week', toothNumber: '46' }],
    ['overdue', 'Catherine', 'Atim', 'Implants', dentist, { followUpAt: kampala(-2, 10), coordinatorId: users.coordinator.id, patientDecision: 'Partially Accepted', decisionReason: 'Implant agreed; whitening later', nextAction: 'Send revised implant-only quotation', toothNumber: '21' }],
    ['overdue-unassigned', 'David', 'Ssemakula', 'Orthodontics', dentist2, { followUpAt: kampala(-5, 14), patientDecision: 'Undecided', decisionReason: 'Wants second opinion' }],
    ['upcoming', 'Esther', 'Namubiru', 'Restorative', dentist, { followUpAt: kampala(3, 10), coordinatorId: users.coordinator.id, patientDecision: 'Accepted', nextAction: 'Book crown preparation visit', toothNumber: '14' }],
    ['upcoming-no-action', 'Frank', 'Mugisha', 'Hygiene', dentist2, { followUpAt: kampala(7, 9), coordinatorId: users.manager.id }],
    ['needs-attention', 'Gloria', 'Achieng', 'Endodontics', dentist, { createdAt: new Date(Date.now() - 4 * D) }],
    ['deferred', 'Henry', 'Kato', 'Implants', dentist, { patientDecision: 'Deferred', decisionReason: 'Travelling until March; agreed we call on return', deferredContactAt: kampala(75, 10), toothNumber: '36' }],
    ['declined', 'Irene', 'Nansubuga', 'Orthodontics', dentist2, { patientDecision: 'Declined', decisionReason: 'Prefers to monitor; not interested in aligners', stage: 'Follow-up Due' }],
    ['clinical-hold', 'James', 'Opio', 'Restorative', dentist, { clinicalReviewRequired: true, decisionReason: 'X-ray is 11 months old; dentist to confirm plan', createdAt: new Date(Date.now() - 330 * D), toothNumber: '27' }],
    ['historical-1', 'Kevin', 'Byaruhanga', 'Endodontics', dentist, { createdAt: new Date(Date.now() - 240 * D), toothNumber: '16' }],
    ['historical-2', 'Lillian', 'Akello', 'Implants', dentist2, { createdAt: new Date(Date.now() - 420 * D) }],
    ['completed', 'Moses', 'Tumusiime', 'Hygiene', dentist, { status: 'Completed', stage: 'Completed' }],
    ['other-dentist', 'Naomi', 'Auma', 'Restorative', dentist2, { followUpAt: kampala(1, 16), coordinatorId: users.coordinator.id, patientDecision: 'Accepted', nextAction: 'Confirm insurance pre-authorisation' }],
  ]
  let n = 0
  for (const [key, firstName, lastName, category, doctor, plan] of cases) {
    const id = demoUuid('patient-' + key)
    await prisma.patient.upsert({ where: { id }, update: {}, create: { id, firstName, lastName: lastName + ' (Demo)', dob:new Date('1985-01-01'), phone: '+25670099' + String(++n).padStart(4, '0') } })
    // cuid-shaped like real plan ids (the booking API validates treatmentPlanId as a cuid).
    const planId = 'cdemoplan' + key.replace(/-/g, '_')
    if (await prisma.treatmentPlan.findUnique({ where: { id: planId } })) continue
    await prisma.treatmentPlan.create({ data: {
      id: planId, patientId: id, doctorId: doctor.id, serviceId: services[category].id, status: 'Planned',
      stage: 'Treatment Presented', costPerUnit: services[category].priceUGX, notes: `${services[category].name} plan (synthetic)`, ...plan,
    } })
  }
  // Fillers keep the API's development auto-seed from adding unrelated demo rows
  // (it tops up when there are fewer than 30 patients or 30 appointments).
  for (let i = cases.length + 1; i <= 30; i++) {
    const id = demoUuid('patient-filler-' + i)
    await prisma.patient.upsert({ where: { id }, update: {}, create: { id, firstName: 'Recall', lastName: `Patient ${i} (Demo)`, phone: '+25670099' + String(i).padStart(4, '0') } })
  }
  const appointments = await prisma.appointment.count()
  for (let i = appointments; i < 30; i++) {
    const start = kampala(-30 - i, 9 + (i % 7))
    await prisma.appointment.create({ data: {
      patientId: demoUuid('patient-filler-' + (cases.length + 1 + (i % (30 - cases.length)))), doctorId: (i % 2 ? dentist : dentist2).id,
      serviceId: services.Hygiene.id, startAt: start, endAt: new Date(start.getTime() + 30 * 60e3), status: 'COMPLETED',
    } })
  }
  console.log('DEMO_SEED=COMPLETE')
  console.log('Synthetic accounts (password: DEMO_PASSWORD, never printed):')
  for (const s of staff) console.log(`  ${s.lastName.replace(' (Demo)', '').padEnd(22)} demo.${s.key}@codeclinic-demo.invalid`)
}
main().catch(e => { console.error(e); process.exit(1) }).finally(() => prisma.$disconnect())
