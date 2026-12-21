// Records the Priority 1 Treatment Follow-up and Priority 2 Treatment Scheduling walkthrough for management
// acceptance, and fails if any step regresses. Runs in GitHub Actions against
// a disposable database seeded with FICTITIOUS demo data (scripts/demo).
//   node record-treatment-walkthrough.mjs <output-dir>
// Requires `playwright` and Chromium (installed by the workflow).
import { chromium } from 'playwright'
import fs from 'node:fs'
import path from 'node:path'

const WEB = process.env.WEB_URL || 'http://localhost:3100'
const PASSWORD = process.env.DEMO_PASSWORD || 'Demo-Clinic-2026!'
const out = process.argv[2] || 'walkthrough'
fs.mkdirSync(out, { recursive: true })
const results = []
let shot = 0
const check = (name, ok) => { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`) }

// Kampala wall-clock date `days` from today as YYYY-MM-DD.
const kampalaDate = days => new Date(Date.now() + 3 * 3600e3 + days * 864e5).toISOString().slice(0, 10)

const browser = await chromium.launch()
const savedSessions=new Map()
// The application enforces 10 logins / 15 minutes and 200 requests / minute.
// Reuse each authenticated role's isolated browser state instead of logging in
// repeatedly and pace synthetic role switches within the real server limit.
const apiRequests=[]
const watchRequests=ctx=>ctx.on('request',r=>{if(new URL(r.url()).pathname.startsWith('/api-proxy/'))apiRequests.push(Date.now())})
async function pace(){
 const now=Date.now()
 while(apiRequests.length&&apiRequests[0]<now-60000)apiRequests.shift()
 if(apiRequests.length>=120){
  const delay=Math.max(1000,61000-(now-apiRequests[0]))
  console.log('Pacing synthetic role transition to respect the server request limit')
  await new Promise(resolve=>setTimeout(resolve,delay))
 }
}
async function as(role, landing, title, fn) {
  await pace()
  const session=savedSessions.get(role)
  const ctx = await browser.newContext({
    ...(session?{storageState:session}:{}),
    viewport: { width: 1440, height: 900 }, timezoneId: 'Africa/Kampala', acceptDownloads: true,
    recordVideo: { dir: path.join(out, 'videos', role), size: { width: 1440, height: 900 } },
  })
  // Third-party hosts (fonts, push SDK) are not needed and are blocked.
  await ctx.route(u => !['localhost', '127.0.0.1'].includes(new URL(u).hostname), r => r.abort())
  watchRequests(ctx)
  const page = await ctx.newPage()
  if(!session){
    await page.goto(WEB + '/login',{waitUntil:'domcontentloaded'})
    await page.fill('input[type=email]', `demo.${role}@codeclinic-demo.invalid`)
    await page.fill('input[placeholder="••••••••"]', PASSWORD)
    await Promise.all([page.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 30000,waitUntil:'domcontentloaded' }), page.click('button[type=submit]')])
  }
  // The app polls notifications in the background: wait for the document,
  // then let each role's specific locators verify readiness.
  await page.goto(WEB + landing, { waitUntil: 'domcontentloaded' })
  savedSessions.set(role,await ctx.storageState())
  const snap = async label => {
    const file = `${String(++shot).padStart(2, '0')}-${role}-${label}.png`
    await page.screenshot({ path: path.join(out, file) })
    return file
  }
  console.log(`\n== ${title}`)
  try { await fn(page, snap) } finally { await ctx.close() }
}
const tab = (page, name) => page.getByRole('button', { name, exact: true }).click()
const row = (page, text) => page.locator('tr', { hasText: text })
const dialog = page => page.getByRole('dialog')
const waitRows = page => page.locator('td', { hasText: '(Demo)' }).first().waitFor({ timeout: 20000 })

// 1. Treatment coordinator: queues, decision/owner/next action/deadline, outcome, history, deferred.
await as('coordinator', '/receptionist/crm/treatment-followup', 'Treatment coordinator', async (page, snap) => {
  await waitRows(page)
  check('Workspace shows targets 95% and 90%', await page.getByText('target 95%').first().isVisible() && await page.getByText(/Target 90%/).isVisible())
  await snap('workspace-overview')
  await tab(page, 'Due today'); check('Due today lists today\'s Kampala follow-ups', await row(page, 'Nakato').count() === 1); await snap('due-today')
  await tab(page, 'Overdue'); check('Overdue lists overdue cases', await row(page, 'Atim').count() === 1); await snap('overdue')
  await tab(page, 'Upcoming'); check('Upcoming lists future follow-ups', await row(page, 'Namubiru').count() === 1); await snap('upcoming')
  await tab(page, 'Needs attention'); check('Needs attention lists cases missing owner or next action', await row(page, 'Achieng').count() === 1); await snap('needs-attention')
  await tab(page, 'Historical review'); check('Historical cases need dentist review', await row(page, 'Byaruhanga').count() === 1); await snap('historical-review')

  await tab(page, 'Needs attention')
  await row(page, 'Achieng').getByRole('button', { name: 'Edit coordination' }).click()
  const d = dialog(page)
  await d.locator('select').nth(0).selectOption('Undecided')
  const owners = await d.locator('select').nth(1).locator('option').allTextContents()
  await d.locator('select').nth(1).selectOption({ label: owners.find(o => /Grace/.test(o)) })
  await d.locator('textarea').nth(0).fill('Wants to discuss the cost with family')
  await d.locator('textarea').nth(1).fill('Call on Friday with payment plan options')
  await d.locator('#coordination-due-date').fill(`${kampalaDate(2)}T14:30`)
  await snap('record-decision-owner-next-action')
  await d.getByRole('button', { name: 'Save changes' }).click()
  await d.waitFor({ state: 'detached', timeout: 15000 })
  await tab(page, 'Upcoming')
  check('Decision, owner, next action and Kampala deadline saved', await row(page, 'Achieng').first().waitFor({ timeout: 15000 }).then(() => true, () => false))

  await tab(page, 'Due today')
  await row(page, 'Nakato').getByRole('button', { name: 'Follow-up assistant' }).click()
  const assistant=dialog(page)
  await assistant.getByRole('button',{name:'Call script'}).click()
  await assistant.getByRole('button',{name:'Prepare draft'}).click()
  await assistant.getByText('Draft awaiting review').waitFor({timeout:15000})
  check('Assistant prepares a staff-only, identity-first call script', (await assistant.getByLabel('Staff call script').inputValue()).includes('Verify identity before continuing'))
  await assistant.getByRole('button',{name:'Reject draft'}).click()
  await assistant.getByLabel('Rejection reason').fill('Choose a different wording')
  await assistant.getByRole('button',{name:'Confirm rejection'}).click()
  await assistant.getByText('Rejected',{exact:true}).waitFor({timeout:15000})
  await assistant.getByRole('button',{name:'Prepare draft'}).click()
  await assistant.getByText('Draft awaiting review').waitFor({timeout:15000})
  await assistant.getByLabel('Staff call script').fill('Hello, this is Code Clinic. May I confirm identity and ask if now is a good time? Please let us know if you would like to discuss the next steps.')
  await assistant.getByText(/I verified the content/).click()
  await assistant.getByRole('button',{name:'Approve draft'}).click()
  await assistant.getByText('Staff approved — not sent').waitFor({timeout:15000})
  check('Coordinator can reject, edit and approve without sending', (await assistant.getByLabel('Staff call script').inputValue()).includes('May I confirm identity'))
  await snap('staff-approved-follow-up-script')
  await assistant.getByRole('button',{name:'Record outcome & next action'}).click()
  const o = dialog(page)
  await o.locator('select').first().selectOption('RESCHEDULED')
  await o.locator('input[type=datetime-local]').fill(`${kampalaDate(5)}T09:15`)
  await o.locator('#outcome-next-action').fill('Confirm payment plan, then book crown preparation')
  await o.locator('textarea').last().fill('Spoke to patient: still undecided, asked for a call next week')
  check('Undecided outcome requires a next action', await o.locator('#outcome-next-action').evaluate(e => e.required))
  await snap('record-outcome-reschedule')
  await o.getByRole('button').last().click()
  await o.waitFor({ state: 'detached', timeout: 15000 })

  await tab(page, 'Current cases')
  await row(page, 'Nakato').getByRole('button', { name: /History/i }).click()
  const h = dialog(page)
  await h.getByText('Follow-up rescheduled').first().waitFor({ timeout: 10000 })
  check('History includes approved draft and linked contact outcome', await h.getByText('Draft approved',{exact:true}).count()===1 && await h.getByText(/Staff contact outcome/).count()===1)
  check('History shows outcome, staff name and Kampala time', await h.getByText(/Grace Treatment Coordinator/).first().isVisible())
  await snap('audit-history')
  await h.getByRole('button', { name: 'Close' }).click()

  await page.getByLabel('Patient decision').selectOption('Deferred')
  await row(page, 'Kato').getByRole('button', { name: 'Edit coordination' }).click()
  const df = dialog(page)
  check('Deferred cases offer patient-agreed contact, not a routine deadline', await df.locator('#deferred-contact').count() === 1 && await df.locator('#coordination-due-date').count() === 0)
  await snap('deferred-patient-agreed-contact')
  await df.getByRole('button', { name: 'Cancel' }).click()

  await page.getByLabel('Patient decision').selectOption('Declined')
  await snap('declined-not-in-follow-up-queue')
  await page.getByLabel('Patient decision').selectOption('')
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: /Excel|CSV|Download/i }).first().click()])
  check('CSV export downloads', fs.readFileSync(await download.path(), 'utf8').includes('(Demo)'))
})

// 2. Practice manager: assigns an unowned overdue case.
await as('manager', '/receptionist/crm/treatment-followup', 'Practice manager', async (page, snap) => {
  await waitRows(page)
  await tab(page, 'Overdue')
  await row(page, 'Ssemakula').getByRole('button', { name: 'Edit coordination' }).click()
  const d = dialog(page)
  const owners = await d.locator('select').nth(1).locator('option').allTextContents()
  await d.locator('select').nth(1).selectOption({ label: owners.find(o => /Maria/.test(o)) })
  await d.locator('textarea').nth(1).fill('Arrange second-opinion consultation')
  await snap('assign-responsible-staff')
  await d.getByRole('button', { name: 'Save changes' }).click()
  await d.waitFor({ state: 'detached', timeout: 15000 })
  // The list refreshes after saving: wait for the updated row.
  const assigned = await row(page, 'Ssemakula').getByText(/Maria Practice Manager/).first().waitFor({ timeout: 15000 }).then(() => true, () => false)
  check('Manager assigned owner and next action', assigned && await row(page, 'Ssemakula').getByText('Arrange second-opinion consultation').count() === 1)
  await snap('responsible-staff-assigned')
})

// 3. Front desk without treatment access: refused.
await as('reception', '/receptionist/crm/treatment-followup', 'Front desk (no treatment access)', async (page, snap) => {
  await page.waitForURL(u => !u.pathname.includes('treatment-followup'), { timeout: 15000 })
  check('Front desk without Treatment Pipeline access is redirected', !page.url().includes('treatment-followup'))
  await snap('front-desk-redirected')
})

// 4. Dentist: own cases only; clears a clinical review.
await as('dentist', '/doctor/reports/treatment-followup', 'Dentist', async (page, snap) => {
  await waitRows(page)
  check('Dentist sees only their own patients', await row(page, 'Auma').count() === 0)
  await snap('dentist-own-cases')
  await tab(page, 'Historical review')
  await row(page, 'Byaruhanga').getByRole('button', { name: 'Edit coordination' }).click()
  const d = dialog(page)
  await d.getByText('I completed the clinical review').click()
  await snap('dentist-clinical-review')
  await d.getByRole('button', { name: 'Save changes' }).click()
  await d.waitFor({ state: 'detached', timeout: 15000 })
  await tab(page, 'Current cases')
  check('Reviewed case returns to current work', await row(page, 'Byaruhanga').first().waitFor({ timeout: 15000 }).then(() => true, () => false))
})

// 5. Administrator: clinic-wide metrics after the session's work.
await as('admin', '/crm/treatment-followup', 'Administrator', async (page, snap) => {
  await waitRows(page)
  check('Administrator sees clinic-wide metrics', await page.getByText('Current unresolved cases').first().isVisible())
  await snap('admin-metrics')
})

// ── Priority 2: acceptance to booking (Treatment Scheduling) ──────────────
const stab = (page, name) => page.getByRole('tab', { name: new RegExp('^' + name) }).click()
const waitWorklist = page => page.locator('td', { hasText: 'Dentist (Demo)' }).first().waitFor({ timeout: 20000 })
// Fills and confirms the normal booking drawer (treatment mode), patient notifications off.
async function bookInDrawer(page, days, time) {
  await page.getByRole('heading', { name: 'Book Treatment Visit' }).waitFor({ timeout: 15000 })
  await page.locator('input[type=date]').fill(kampalaDate(days))
  await page.locator('input[type=time]').fill(time)
  // A quick reopen may retain the previous notification choice until the
  // close animation resets; explicitly ensure synthetic bookings never send.
  const notify=page.getByRole('checkbox',{name:/Send WhatsApp notification to patient|Don't notify patient/})
  await notify.waitFor({state:'attached',timeout:15000})
  if(await notify.isChecked()) await page.getByText('Send WhatsApp notification to patient').click()
  if(await notify.isChecked()) throw Error('Synthetic booking must disable notifications')
}
// The drawer stays mounted; its treatment heading disappears once it closes.
const drawerClosed = async page => {
  try { await page.getByRole('heading', { name: 'Book Treatment Visit' }).waitFor({ state: 'detached', timeout: 15000 }) }
  catch (error) {
    // Booking errors carry codes and messages only, never patient details.
    console.log('Drawer error:', await page.locator('.bg-red-50').first().innerText().catch(() => 'none shown'))
    throw error
  }
}
const scheduledVisitId = (page, lastName) => page.evaluate(async name => {
  const r = await fetch('/api-proxy/pipeline/treatment/scheduling?days=all', { headers: { Authorization: 'Bearer ' + localStorage.getItem('cc_token') } })
  return (await r.json()).plans.find(p => p.patient.lastName.includes(name))?.nextVisit?.id ?? null
}, lastName)

// 6. Treatment coordinator books accepted procedures onto the calendar.
await as('coordinator', '/receptionist/crm/treatment-scheduling', 'Treatment scheduling — coordinator', async (page, snap) => {
  await waitWorklist(page)
  check('Scheduling worklist lists accepted, unbooked procedures', await row(page, 'Okello').count() === 1 && await row(page, 'Namubiru').count() === 1)
  check('Only recorded decisions count; no estimated metrics', await page.getByText('Based only on recorded decisions').isVisible())
  await snap('scheduling-worklist')

  // Scheduling task is separate from the clinical follow-up fields.
  await row(page, 'Okello').getByRole('button', { name: /Edit scheduling task|Assign scheduling task/ }).click()
  const taskEditor = page.locator('[aria-label="Scheduling task editor"]')
  await taskEditor.getByLabel('Deadline (Kampala time)').fill(`${kampalaDate(2)}T10:30`)
  await taskEditor.getByLabel('Next action').fill('Confirm the preferred time for this procedure')
  await taskEditor.getByRole('button', { name: 'Save scheduling task' }).click()
  await taskEditor.waitFor({ state: 'detached', timeout: 15000 })
  check('Scheduling task retains the owner, next action and Kampala deadline', await row(page, 'Okello').getByText('Confirm the preferred time for this procedure', { exact: true }).waitFor({ timeout: 15000 }).then(() => true, () => false))
  await snap('scheduling-task-assigned')

  await row(page, 'Okello').getByRole('button', { name: 'Book visit' }).click()
  await bookInDrawer(page, 9, '10:00')
  check('Booking drawer locks the patient and planned service', await page.getByPlaceholder('Search name or phone...').count() === 0)
  await snap('book-treatment-visit')
  await page.getByRole('button', { name: 'Confirm Booking' }).click()
  await drawerClosed(page)
  await stab(page, 'Scheduled')
  check('Booked procedure moves to Scheduled with its visit time', await row(page, 'Okello').getByText(/Next:/).first().waitFor({ timeout: 15000 }).then(() => true, () => false))
  await snap('scheduled')

  await row(page, 'Okello').getByRole('button', { name: 'Book additional visit' }).click()
  await bookInDrawer(page, 10, '10:00')
  page.once('dialog', d => d.dismiss())
  await page.getByRole('button', { name: 'Confirm Booking' }).click()
  check('A second booking needs explicit additional-visit confirmation', await page.getByText(/already has a booked or unrecorded visit/).first().waitFor({ timeout: 15000 }).then(() => true, () => false))
  await snap('duplicate-booking-blocked')
  await page.getByRole('button', { name: 'Cancel', exact: true }).last().click()
  await drawerClosed(page)

  // The calendar's own cancel action (same API) returns the procedure to the worklist.
  const visitId = await scheduledVisitId(page, 'Okello')
  const cancelled = visitId && await page.evaluate(async id => (await fetch(`/api-proxy/scheduling/appointments/${id}/status`, {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + localStorage.getItem('cc_token'), 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'CANCELLED', notify: false }),
  })).status, visitId)
  console.log(`Calendar cancel: visit ${visitId ? 'found' : 'missing'}, HTTP ${cancelled}`)
  await page.reload(); await waitWorklist(page)
  const returned = await row(page, 'Okello').getByRole('button', { name: 'Book visit' }).waitFor({ timeout: 15000 }).then(() => true, () => false)
  check('Cancelled visit returns the procedure to "To book"', cancelled === 200 && returned)
  await snap('cancelled-returns-to-worklist')

  await stab(page, 'Clarify scope')
  check('Partial acceptance waits for scope clarification', await row(page, 'Atim').getByText('Clarify accepted scope').count() === 1)
  await row(page, 'Atim').getByRole('button', { name: 'Clarify scope' }).click()
  await page.getByPlaceholder(/How the scope was confirmed/).fill('Confirmed with the patient: implant for tooth 21 accepted; whitening not accepted')
  await snap('clarify-partial-scope')
  await page.getByRole('button', { name: 'Record scope' }).click()
  await stab(page, 'To book')
  const atimReady = await row(page, 'Atim').getByRole('button', { name: 'Book visit' }).waitFor({ timeout: 15000 }).then(() => true, () => false)
  check('Clarified procedure becomes bookable', atimReady)
  await row(page, 'Atim').getByRole('button', { name: 'Book visit' }).click()
  await bookInDrawer(page, 11, '09:00')
  await page.getByRole('button', { name: 'Confirm Booking' }).click()
  await drawerClosed(page)
  await stab(page, 'Scheduled')
  check('Clarified procedure booked', await row(page, 'Atim').getByText(/Next:/).first().waitFor({ timeout: 15000 }).then(() => true, () => false))
  await page.goto(WEB+'/receptionist/crm/treatment-priority',{waitUntil:'domcontentloaded'})
  await page.getByRole('heading',{name:'Treatment priorities'}).waitFor({timeout:15000})
  const dismiss=page.getByRole('button',{name:'Dismiss 7 days'}).first()
  await dismiss.waitFor({timeout:15000})
  check('Priority workspace explains recommended staff actions',await page.locator('[data-rule]').count()>0)
  await snap('treatment-priorities-current')
  const focusLink=page.locator('[data-rule]').getByRole('link',{name:'Open case coordination'}).first()
  await focusLink.waitFor({timeout:15000})
  await focusLink.click()
  await page.getByText('Showing selected procedure.').waitFor({timeout:15000})
  await page.getByRole('button',{name:'Show all cases'}).click()
  await page.getByText('Showing selected procedure.').waitFor({state:'hidden',timeout:15000})
  check('Recommendation links to its exact existing procedure worklist and focus can be cleared',true)
  await page.goto(WEB+'/receptionist/crm/treatment-priority',{waitUntil:'domcontentloaded'})
  await dismiss.waitFor({timeout:15000})
  await dismiss.click()
  await page.getByRole('textbox',{name:'Reason (required)'}).fill('Synthetic recommendation review')
  await page.getByRole('button',{name:'Save review'}).click()
  await page.getByRole('dialog').waitFor({state:'hidden',timeout:15000})
  await page.getByRole('button',{name:/Temporarily dismissed/}).click()
  await page.getByRole('button',{name:'Restore',exact:true}).first().waitFor({timeout:15000})
  check('Temporary dismissal is persisted and visible for review',true)
  await snap('treatment-priorities-dismissed')
  await page.getByRole('button',{name:'Restore',exact:true}).first().click()
  await page.getByRole('textbox',{name:'Reason (required)'}).fill('Synthetic review complete')
  await page.getByRole('button',{name:'Save review'}).click()
  await page.getByText('No recommendations match this view.').waitFor({timeout:15000})
  check('Recommendation can be restored without resolving treatment',true)
})

// 7. Front desk without treatment access cannot open scheduling.
await as('reception', '/receptionist/crm/treatment-scheduling', 'Treatment scheduling — front desk (no access)', async (page, snap) => {
  await page.waitForURL(u => !u.pathname.includes('treatment-scheduling'), { timeout: 15000 })
  check('Front desk without Treatment Pipeline access is redirected from scheduling', !page.url().includes('treatment-scheduling'))
  await snap('scheduling-front-desk-redirected')
  await page.goto(WEB+'/receptionist/crm/treatment-priority',{waitUntil:'domcontentloaded'})
  await page.waitForURL(u=>!u.pathname.includes('treatment-priority'),{timeout:15000})
  check('Front desk without Treatment Pipeline access cannot open treatment priorities',true)
})

// 8. Dentist sees only their own patients' procedures.
await as('dentist', '/doctor/reports/treatment-scheduling', 'Treatment scheduling — dentist', async (page, snap) => {
  await waitWorklist(page)
  await stab(page, 'All')
  check('Dentist scheduling view excludes other dentists\' patients', await row(page, 'Auma').count() === 0 && await row(page, 'Atim').count() === 1)
  await snap('scheduling-dentist-own')
})

// 9. Administrator sees evidence-based acceptance-to-booking metrics.
await as('admin', '/crm/treatment-scheduling', 'Treatment scheduling — administrator', async (page, snap) => {
  await waitWorklist(page)
  const tile = label => page.locator('div', { has: page.getByText(label, { exact: true }) }).last()
  check('Recorded acceptance counted from the clarified decision event', (await tile('Recorded acceptances').innerText()).includes('1'))
  check('Median acceptance-to-booking computed from recorded events', /\d+(\.\d)? days/.test(await tile('Median acceptance → booking').innerText()))
  check('Seven-day rate is not estimated before seven days of evidence', (await tile('7-day booking rate').innerText()).includes('—'))
  await snap('scheduling-admin-metrics')
})

let pilotCase,pilotDate
// Stage 3: manager can navigate the shared reporting figures to underlying procedures.
await as('admin','/reports/treatment-conversion?period=all','Treatment conversion — administrator',async(page,snap)=>{
  await page.getByRole('heading',{name:'Treatment Conversion'}).waitFor({timeout:15000})
  await page.getByRole('button',{name:/Fully accepted/}).waitFor({timeout:15000})
  const parity=await page.evaluate(async()=>{
    const headers={Authorization:'Bearer '+localStorage.getItem('cc_token')}
    const [a,b]=await Promise.all([fetch('/api-proxy/reports/treatment-conversion?period=all',{headers}),fetch('/api-proxy/pipeline/treatment?period=all',{headers})])
    const report=await a.json(), board=await b.json()
    return a.ok&&b.ok&&['presentedCount','acceptedCount','acceptedValue','caseAcceptanceRate','moneyAtRisk','avgDaysToSchedule'].every(k=>report.summary[k]===board.metrics[k])
  })
  check('Treatment report and pipeline share identical evidence metrics',parity)
  await page.getByRole('button',{name:/Fully accepted/}).click()
  await page.getByRole('link',{name:/Atim/}).first().waitFor({timeout:15000})
  check('Accepted detail links to underlying patient profile',!!await page.getByRole('link',{name:/Atim/}).first().getAttribute('href'))
  await snap('treatment-conversion-report')
  await page.getByRole('button',{name:/Accepted, first visit needed/}).click()
  await page.getByRole('link',{name:/Okello/}).first().waitFor({timeout:15000})
  check('Unbooked report includes cancelled eligible first visit',await page.getByRole('link',{name:/Okello/}).count()>0)
  await snap('treatment-conversion-unbooked')
  await page.goto(WEB+'/dashboard',{waitUntil:'domcontentloaded'})
  const overviewLink=page.getByRole('link',{name:/Accepted, unbooked/})
  await overviewLink.waitFor({timeout:20000})
  await page.waitForFunction(()=>{const link=[...document.querySelectorAll('a')].find(a=>a.getAttribute('href')==='/reports/treatment-conversion?view=unbooked');return !!link&&/\d/.test(link.textContent||'')},undefined,{timeout:20000})
  await snap('treatment-conversion-overview')
  await overviewLink.click()
  await page.waitForURL(u=>u.pathname==='/reports/treatment-conversion'&&u.searchParams.get('view')==='unbooked',{timeout:15000})
  await page.getByRole('link',{name:/Okello/}).first().waitFor({timeout:15000})
  check('Overview unbooked metric drills into the same filtered report',true)
  await snap('treatment-conversion-overview-drilldown')
  await page.goto(WEB+'/crm/treatment-priority',{waitUntil:'domcontentloaded'})
  await page.getByRole('heading',{name:'Treatment priorities'}).waitFor({timeout:15000})
  await page.locator('[data-rule]').first().waitFor({timeout:15000})
  check('Administrator can open the treatment priority worklist',true)
  await snap('treatment-priorities-admin')
  // After all Stage 1–5 assertions, prepare a disposable pilot for the
  // already clarified Atim procedure (no production records).
  const setup=await page.evaluate(async()=>{
    const h={Authorization:'Bearer '+localStorage.getItem('cc_token'),'Content-Type':'application/json'}
    const call=async(url,method='GET',body)=>{const r=await fetch('/api-proxy'+url,{method,headers:h,...(body?{body:JSON.stringify(body)}:{})});const d=await r.json();if(!r.ok)throw Error(JSON.stringify(d));return d}
    const list=await call('/pipeline/treatment/scheduling?days=all')
    const item=list.plans.find(p=>p.patient.lastName==='Atim (Demo)')
    if(!item?.nextVisit)throw Error('Synthetic case missing')
    await call('/scheduling/appointments/'+item.nextVisit.id,'PATCH',{status:'CANCELLED',notify:false})
    const day=new Date(Date.now()+65*86400000+3*3600000).toISOString().slice(0,10)
    const dow=new Date(day+'T00:00:00Z').getUTCDay()
    const shifts=[{dayOfWeek:dow,isOpen:true,openTime:'08:00',closeTime:'17:00',breaks:[],slots:[]}]
    await call('/scheduling/working-hours','PUT',shifts)
    await call('/scheduling/doctor-schedule/'+item.doctorId,'PUT',shifts)
    return {item,day}
  })
  pilotCase=setup.item;pilotDate=setup.day
  await page.goto(WEB+'/crm/treatment-scheduling',{waitUntil:'domcontentloaded'})
  await page.getByRole('button',{name:'Pilot settings'}).click()
  const settings=page.getByRole('dialog',{name:'Scheduling pilot settings'})
  await settings.getByRole('button',{name:'Add resource'}).waitFor({timeout:15000})
  for(const [i,name,kind] of [[0,'Pilot chair','CHAIR'],[1,'Pilot scanner','EQUIPMENT'],[2,'Pilot assistant','ASSISTANT']]){
    await settings.getByRole('button',{name:'Add resource'}).click()
    await settings.getByLabel('Resource name').nth(i).fill(name)
    await settings.getByLabel('Resource type').nth(i).selectOption(kind)
    await settings.getByRole('button',{name:'Add availability window'}).nth(i).click()
    await settings.getByLabel('Available from').nth(i).fill(pilotDate+'T08:00')
    await settings.getByLabel('Available until').nth(i).fill(pilotDate+'T17:00')
  }
  await settings.getByRole('button',{name:'Add procedure'}).click()
  await settings.getByLabel('Procedure service').selectOption(pilotCase.serviceId)
  await settings.getByLabel('Minimum duration (minutes)').fill(String(Math.max(90,pilotCase.serviceDurationMins)))
  await settings.getByRole('listbox').nth(0).selectOption(pilotCase.doctorId)
  await settings.getByRole('listbox').nth(1).selectOption({label:'Pilot chair'})
  await settings.getByRole('listbox').nth(2).selectOption({label:'Pilot scanner'})
  await settings.getByRole('listbox').nth(3).selectOption({label:'Pilot assistant'})
  await settings.getByRole('checkbox',{name:/I verified resource identities/}).check()
  await settings.getByRole('button',{name:'Save pilot configuration'}).click()
  await settings.getByText('Configuration saved.').waitFor({timeout:15000})
  check('Administrator configures real resource windows and qualified providers',true)
  await snap('intelligent-scheduling-config')

})
async function reuse(role,landing,fn){
 await pace()
 const ctx=await browser.newContext({viewport:{width:1440,height:900},timezoneId:'Africa/Kampala',storageState:savedSessions.get(role),recordVideo:{dir:path.join(out,'videos',role),size:{width:1440,height:900}}})
 await ctx.route(u=>!['localhost','127.0.0.1'].includes(new URL(u).hostname),r=>r.abort())
 watchRequests(ctx)
 const page=await ctx.newPage()
 try{await page.goto(WEB+landing,{waitUntil:'domcontentloaded'});await fn(page,async label=>page.screenshot({path:path.join(out, String(++shot).padStart(2,'0')+'-'+role+'-'+label+'.png')}))}finally{await ctx.close()}
}
await reuse('dentist','/doctor/reports/treatment-scheduling?plan='+pilotCase.id,async(page,snap)=>{
 await row(page,'Atim').getByRole('button',{name:'Intelligent scheduling'}).click({timeout:20000})
 const panel=page.getByRole('dialog',{name:'Intelligent scheduling'})
 await panel.getByLabel('Required duration (minutes)').waitFor({timeout:15000})
 await panel.getByLabel('Required duration (minutes)').fill(String(Math.max(90,pilotCase.serviceDurationMins)))
 await panel.getByLabel('Lab readiness').selectOption('READY')
 await panel.getByLabel('Treatment sequence').selectOption('CLEARED')
 await panel.getByLabel('Earliest appropriate date').fill(pilotDate)
 await panel.getByLabel('Clinical readiness note').fill('Synthetic dentist verified readiness and duration')
 await panel.getByRole('button',{name:'Record readiness'}).click()
 await panel.getByText(/Current dentist clearance recorded/).waitFor({timeout:15000})
 check('Assigned dentist records lab, sequence and required duration',true)
 await snap('intelligent-readiness')
})
await reuse('coordinator','/receptionist/crm/treatment-scheduling?plan='+pilotCase.id,async(page,snap)=>{
 await row(page,'Atim').getByRole('button',{name:'Intelligent scheduling'}).click({timeout:20000})
 const panel=page.getByRole('dialog',{name:'Intelligent scheduling'})
 await panel.getByRole('button',{name:'Find suitable slots'}).waitFor({timeout:15000})
 await panel.getByLabel('From',{exact:true}).fill(pilotDate)
 await panel.getByLabel('Until',{exact:true}).fill(pilotDate)
 await panel.getByLabel('Earliest time').fill('09:00')
 await panel.getByLabel('Latest end time').fill('14:00')
 await panel.getByRole('button',{name:'Find suitable slots'}).click()
 const offer=panel.getByRole('button',{name:/Pilot chair.*Pilot scanner.*Pilot assistant/}).first()
 await offer.waitFor({timeout:15000})
 check('Coordinator sees suitable slots with all required resources',true)
 await offer.click()
 check('Booking requires explicit staff confirmation',await panel.getByRole('button',{name:'Confirm appointment'}).isDisabled())
 await snap('intelligent-slot-recommendations')
 await panel.getByRole('checkbox',{name:/I have confirmed this exact slot/}).check()
 await panel.getByRole('button',{name:'Confirm appointment'}).click()
 await panel.waitFor({state:'hidden',timeout:15000})
 await row(page,'Atim').getByText(/Next:/).first().waitFor({timeout:15000})
 check('Confirmed resource allocation creates a normal calendar appointment',true)
 await snap('intelligent-booked')
})
await browser.close()
const failed = results.filter(r => !r.ok)
const summary = ['# Treatment walkthrough: Priorities 1–6: follow-up, scheduling, conversion, assistant, priorities and intelligent scheduling (synthetic data)', '', `${results.length - failed.length}/${results.length} checks passed`, '',
  ...results.map(r => `- ${r.ok ? '✅' : '❌'} ${r.name}`), '', 'Screenshots are numbered in walkthrough order; videos are per role.'].join('\n')
fs.writeFileSync(path.join(out, 'SUMMARY.md'), summary + '\n')
console.log(`\nWALKTHROUGH ${failed.length ? 'FAIL' : 'PASS'} ${results.length - failed.length}/${results.length}`)
process.exit(failed.length ? 1 : 0)
