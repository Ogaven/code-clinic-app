import assert from 'node:assert/strict'
import { chromium } from 'playwright'
const web = 'http://localhost:3100'
const patientId = 'demo-patient-due-today'
const browser = await chromium.launch()
try {
  for (const [role, prefix] of [['reception','/receptionist'],['admin',''],['dentist','/doctor']]) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    await context.route(url => !['localhost','127.0.0.1'].includes(new URL(url).hostname), route => route.abort())
    const page = await context.newPage()
    await page.goto(web + '/login')
    await page.fill('input[type=email]', `demo.${role}@codeclinic-demo.invalid`)
    await page.fill('input[placeholder="••••••••"]', 'Demo-Clinic-2026!')
    await Promise.all([page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 30000 }), page.click('button[type=submit]')])
    await page.goto(web + prefix + '/patients/' + patientId + '?tab=overview')
    const edit = role === 'reception' ? page.getByRole('button', {name:'Edit',exact:true}) : page.getByTitle('Edit patient')
    await edit.first().click()
    const email = page.locator('input[type=email]').last()
    const save = page.getByRole('button', {name:/^Save( Changes)?$/i}).last()
    await email.fill('invalid-email')
    await save.click()
    await page.getByRole('alert').filter({hasText:/email/i}).first().waitFor()
    assert.equal(await email.inputValue(), 'invalid-email')
    const accepted = `integrity-${role}@example.invalid`
    await email.fill(accepted)
    const valid = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().includes('/patients/'))
    await save.click()
    assert.equal((await valid).status(), 200)
    await email.waitFor({state:'hidden'})
    await page.reload()
    await page.getByText(accepted, {exact:true}).first().waitFor()
    await edit.first().click()
    await email.fill('')
    page.once('dialog', dialog => dialog.dismiss())
    await save.click()
    assert.equal(await email.inputValue(), '')
    await email.fill(accepted)
    console.log('PASS: authenticated ' + role + ' retains failed edits, saves, reloads, and confirms clearing')
    await context.close()
  }
} finally { await browser.close() }
