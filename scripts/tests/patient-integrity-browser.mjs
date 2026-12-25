import assert from 'node:assert/strict'
import { chromium } from 'playwright'
const web = 'http://localhost:3100'
// Stable synthetic fixture ID shared with the Stage 2 demo seed.
  const patientId = 'b22ee3b7-ce01-4373-8b37-8bc3655f9e72'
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
      // A self-start flex child can shrink below its column width even when
      // all vertical spacing checks pass. Check actual bounds at the user's
      // desktop size as well as ordinary desktop and mobile widths.
      for (const width of [1440, 2048, 1024, 390]) {
        await page.setViewportSize({width,height:900})
        const layout = await page.getByTestId('dashboard-card-grid').evaluate(grid => {
          const cols = [...grid.children]
          const rect = el => el.getBoundingClientRect()
          const bounds = cols.map(col => ({
            x: rect(col).x, right: rect(col).right, top: rect(col).top,
            cards: [...col.children].map(card => ({
              left: rect(card).left - rect(col).left,
              right: rect(col).right - rect(card).right,
              overflow: card.scrollWidth - card.clientWidth,
            })),
          }))
          const kpis = [...document.querySelector('[data-testid="dashboard-kpi-grid"]').children].map(rect)
          return {bounds, kpis: kpis.map(r => ({x:r.x,right:r.right})), gridLeft:rect(grid).left, gridRight:rect(grid).right}
        })
        for (const col of layout.bounds) {
          for (const tile of col.cards) {
            assert.ok(Math.abs(tile.left) <= 1 && Math.abs(tile.right) <= 1, `card must fill its column at ${width}px: ${JSON.stringify(tile)}`)
            assert.ok(tile.overflow <= 1, `card must not overflow at ${width}px`)
          }
        }
        if (width >= 1280) {
          for (let i=0; i<3; i++) {
            assert.ok(Math.abs(layout.kpis[i].x-layout.bounds[i].x)<=1 && Math.abs(layout.kpis[i].right-layout.bounds[i].right)<=1, 'top and lower dashboard columns must align')
            if (i>0) assert.ok(layout.bounds[i].x-layout.bounds[i-1].right<=14, 'horizontal gutter must be compact')
          }
          assert.ok(Math.abs(layout.bounds[0].x-layout.gridLeft)<=1 && Math.abs(layout.bounds[2].right-layout.gridRight)<=1, 'dashboard columns must span available width')
        }
      }
      await page.setViewportSize({width:390,height:844})
      assert.ok(await performance.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'AI card must fit on mobile')
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'CRM card must fit on mobile')
      await page.setViewportSize({width:1440,height:900})
      console.log('PASS: dashboard verified counts, payment empty state, heading contrast, compact cards and mobile width')
    }
    if (role !== 'dentist') {
      const loadedGrowth = page.waitForResponse(r => r.url().includes('/growth/overview?') && r.ok())
      await page.goto(web + prefix + '/crm')
      const growth = await (await loadedGrowth).json()
      assert.equal(growth.acquisition.newEnquiries, 0)
      assert.equal(growth.acquisition.confidence, 'INCOMPLETE')
      assert.equal(growth.enquiries.incomingConversations, 2)
      await page.getByRole('heading', {name:'Patient acquisition', exact:true}).waitFor()
      const nav = page.getByRole('navigation', {name:'Growth workspaces'})
      assert.equal(await nav.getByRole('link').count(), 6)
      for (const width of [1440,768,390]) {
        await page.setViewportSize({width,height:844})
        assert.ok(await page.getByRole('region',{name:'Patient acquisition'}).evaluate(el=>el.scrollWidth <= el.clientWidth+1), 'Growth overview must fit viewport')
      }
      await nav.getByRole('link',{name:'Leads & Acquisition',exact:true}).click()
      await page.getByRole('heading',{name:'Verified acquisition milestones'}).waitFor()
      await page.getByText('No verified enquiries match the selected dates and filters.',{exact:false}).waitFor()
      await nav.getByRole('link',{name:'Today',exact:true}).click()
      await page.getByRole('heading',{name:'Today',exact:true}).waitFor()
      await page.getByRole('link',{name:'Appointment confirmations',exact:true}).waitFor()
      await nav.getByRole('link',{name:'Marketing',exact:true}).click()
      await page.getByRole('heading',{name:'Marketing',exact:true}).waitFor()
      await nav.getByRole('link',{name:'Patient Retention',exact:true}).click()
      await page.getByRole('heading',{name:'Patient Retention',exact:true}).waitFor()
      await nav.getByRole('link',{name:'Insights',exact:true}).click()
      await page.getByRole('heading',{name:'Growth Insights',exact:true}).waitFor()
      await page.setViewportSize({width:1440,height:900})
      console.log('PASS: authenticated ' + role + ' six Growth workspaces, verified empty-state and responsive overview')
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
