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
    if (role === 'admin') {
      const aiLoaded = page.waitForResponse(r => r.url().includes('/ai-suite/reception-performance') && r.ok())
      const loaded = page.waitForResponse(r => r.url().includes('/reports/enquiry-overview') && r.ok())
      await page.goto(web + '/dashboard')
      const data = await (await loaded).json()
      const ai = await (await aiLoaded).json()
      assert.equal(ai.incomingConversations, 2)
      assert.equal(ai.channels.WEBSITE.incomingThreads, 2)
      assert.equal(ai.channels.WEBSITE.inboxChats, 2)
      assert.equal(ai.channels.FACEBOOK_COMMENT.trackedPosts, 0)
      const performance = page.getByTestId('dashboard-ai-performance')
      await performance.getByText('Incoming conversations', {exact:true}).waitFor()
      for (const [label,channel] of [['WhatsApp','whatsapp'],['Instagram messages','instagram'],['Facebook messages','facebook'],['Website','website'],['Facebook comments','facebook_comment'],['Instagram comments','instagram_comment']]) {
        assert.equal(await performance.getByRole('link',{name:new RegExp(label,'i')}).getAttribute('href'), '/ai-suite/inbox?channel='+channel)
      }
      assert.equal(data.suggestions.PENDING,1)
      assert.equal(data.enquiries.total, 2)
      assert.equal(data.enquiries.pending, 1)
      assert.equal(data.enquiries.service, 1)
      assert.equal(data.enquiries.historicalPending, 1)
      const card = page.getByRole('region', {name:'Patient enquiries and growth'})
      await card.getByText('1 of 2 reviewed',{exact:true}).waitFor()
      assert.equal(await card.getByRole('heading').evaluate(el => getComputedStyle(el).color), 'rgb(255, 255, 255)')
      const financial = page.getByTestId('dashboard-financial')
      const satisfaction = page.getByTestId('dashboard-satisfaction')
      await financial.getByText('No payment records this month').waitFor()
      for (const tile of [financial,satisfaction]) {
        assert.ok(await tile.evaluate(el => {
          const children = [...el.children]
          return el.getBoundingClientRect().bottom - children.at(-1).getBoundingClientRect().bottom < 28
        }), 'dashboard tile must not stretch below its own content')
      }
      assert.ok(await satisfaction.evaluate(el => el.nextElementSibling.getBoundingClientRect().top - el.getBoundingClientRect().bottom < 20))
      assert.ok(await financial.evaluate(el => el.nextElementSibling.getBoundingClientRect().top - el.getBoundingClientRect().bottom < 20))
      await page.setViewportSize({width:390,height:844})
      assert.ok(await performance.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'AI card must fit on mobile')
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'CRM card must fit on mobile')
      await page.setViewportSize({width:1440,height:900})
      console.log('PASS: dashboard verified counts, payment empty state, heading contrast, compact cards and mobile width')
    }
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
