// Read-only release diagnostics. Print template metadata and aggregate counts only.
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const dotenv = require('/var/www/codeclinic/apps/api/node_modules/dotenv')

async function main() {
  const config = dotenv.parse(fs.readFileSync('/var/www/codeclinic/.env'))
  const { WHATSAPP_TOKEN: token, WHATSAPP_WABA_ID: wabaId } = config
  if (!token || !/^\d+$/.test(wabaId || '')) throw new Error('Meta configuration unavailable')
  const approved = []
  let after
  const seen = new Set()
  do {
    const url = new URL(`https://graph.facebook.com/v20.0/${wabaId}/message_templates`)
    url.searchParams.set('fields', 'name,status,category,language,components')
    url.searchParams.set('limit', '100')
    if (after) url.searchParams.set('after', after)
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw new Error(`Meta catalog HTTP ${response.status}`)
    const page = await response.json()
    if (!Array.isArray(page.data)) throw new Error('Unexpected Meta catalog response')
    for (const item of page.data) {
      if (item.status !== 'APPROVED' || !/^[a-z0-9_]+$/.test(item.name)) continue
      const body = item.components?.find(c => c.type === 'BODY')
      const variables = typeof body?.text === 'string' ? [...body.text.matchAll(/\{\{[^{}]+\}\}/g)].length : null
      const category = ['UTILITY','MARKETING','AUTHENTICATION'].includes(item.category) ? item.category : 'OTHER'
      const language = /^[a-z_]+$/i.test(item.language) ? item.language : 'other'
      approved.push(`${item.name} ${category} ${language} body-variables=${variables ?? 'unknown'}`)
    }
    after = page.paging?.next ? page.paging.cursors?.after : undefined
    if (page.paging?.next && (!after || seen.has(after))) throw new Error('Could not paginate Meta catalog')
    if (after) seen.add(after)
  } while (after)
  console.log(`Approved Meta templates: ${approved.length}`)
  for (const entry of approved.sort()) console.log(entry)

  const db = new URL(config.DATABASE_URL)
  const result = spawnSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1', '-c', `
    SELECT count(*) FILTER (WHERE a.wamid IS NOT NULL AND a.wamid = b.wamid),
           count(*) FILTER (WHERE a.wamid IS NOT NULL AND b.wamid IS NOT NULL AND a.wamid <> b.wamid),
           count(*) FILTER (WHERE a.wamid IS NULL OR b.wamid IS NULL)
    FROM ai_messages a
    JOIN ai_conversations c ON c.id = a."conversationId" AND c.channel = 'WHATSAPP'
    JOIN ai_messages b ON b."conversationId" = a."conversationId"
      AND b.role = 'AGENT' AND b.content = a.content
      AND b."createdAt" BETWEEN a."createdAt" - interval '5 seconds' AND a."createdAt" + interval '5 seconds'
      AND b.id > a.id
    WHERE a.role = 'AGENT' AND a."createdAt" >= now() - interval '24 hours'
      AND (a.status = 'failed' OR b.status = 'failed');
  `], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      PGHOST: db.hostname, PGPORT: db.port || '5432',
      PGUSER: decodeURIComponent(db.username), PGPASSWORD: decodeURIComponent(db.password),
      PGDATABASE: decodeURIComponent(db.pathname.slice(1)),
      PGSSLMODE: db.searchParams.get('sslmode') || 'require', PGCONNECT_TIMEOUT: '5',
      PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=5000',
    },
  })
  const counts = result.stdout?.trim()
  if (result.status === 0 && /^\d+\|\d+\|\d+$/.test(counts)) {
    console.log(`Recent duplicate candidates (same Meta ID | different Meta IDs | missing Meta ID): ${counts}`)
  } else {
    console.log('Duplicate candidate counts unavailable')
  }
}

main().catch(error => {
  const message = String(error?.message || '')
  console.error(/^Meta catalog HTTP \d+$/.test(message) ? message : 'Read-only Meta template inventory unavailable')
  process.exitCode = 1
})
