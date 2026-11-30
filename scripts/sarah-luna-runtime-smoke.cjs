// Production synthetic verification. No application messages, bookings, or patient data.
'use strict'
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { spawnSync } = require('node:child_process')

async function run() {
  const req = createRequire('/var/www/codeclinic/apps/api/package.json')
  const config = req('dotenv').parse(readFileSync('/var/www/codeclinic/.env'))
  const db = new URL(config.DATABASE_URL)
  const ledger = spawnSync('psql', ['-XAtw', '-v', 'ON_ERROR_STOP=1', '-c', `
    SELECT json_build_object(
      'windowUtc', to_char(now() AT TIME ZONE 'UTC','YYYY-MM'),
      'budget', (SELECT json_build_object('reconciled', historically_reconciled, 'openaiUsd', openai_spent_usd, 'deepseekUsd', deepseek_spent_usd)
        FROM ai_budget_months WHERE month_key = to_char(now() AT TIME ZONE 'UTC','YYYY-MM')),
      'outstandingReservations', (SELECT count(*) FROM ai_budget_reservations
        WHERE month_key=to_char(now() AT TIME ZONE 'UTC','YYYY-MM') AND status IN ('RESERVED','UNKNOWN')),
      'providerRouting', (SELECT CASE WHEN value::jsonb->>'routineLuna'='true' THEN 'enabled' ELSE 'disabled' END FROM app_settings WHERE key='sarah_provider_routing')
    )
  `], { encoding: 'utf8', env: {
    PATH: process.env.PATH, PGHOST: db.hostname, PGPORT: db.port || '5432',
    PGUSER: decodeURIComponent(db.username), PGPASSWORD: decodeURIComponent(db.password),
    PGDATABASE: decodeURIComponent(db.pathname.slice(1)), PGSSLMODE: db.searchParams.get('sslmode') || 'require',
    PGCONNECT_TIMEOUT: '5', PGOPTIONS: '-c default_transaction_read_only=on -c statement_timeout=5000',
  } })
  if (ledger.status !== 0) console.log('Budget ledger inspection unavailable')
  else console.log('Read-only budget ledger: ' + JSON.stringify(JSON.parse(ledger.stdout)))
  console.log('Metering flags: ' + JSON.stringify({
    openaiMetering: config.AI_METERED_OPENAI_ENABLED === 'true',
    hybrid: config.HYBRID_AI_ENABLED === 'true',
    publicLunaFallback: config.PUBLIC_AI_LUNA_FALLBACK_ENABLED === 'true',
  }))
  if (!config.OPENAI_API_KEY) throw new Error('OpenAI credential absent')
  const tool = { type: 'function', name: 'search_fixture_services', strict: true,
    description: 'Read-only synthetic list lookup',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }
  const input = [
    { role: 'system', content: 'You are Sarah, a friendly fictional receptionist. This is a test. Only use synthetic data.' },
    { role: 'user', content: 'Look up the fictional cleaning service. Then return JSON with its name under service.' },
  ]
  let tokensIn = 0, tokensOut = 0
  async function complete(payload) {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Authorization: 'Bearer ' + config.OPENAI_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-5.6-luna', max_output_tokens: 512, ...payload }),
    })
    if (!response.ok) throw new Error('OpenAI HTTP ' + response.status)
    const data = await response.json()
    if (!String(data.model).startsWith('gpt-5.6-luna') || !Number.isSafeInteger(data.usage?.input_tokens) ||
        !Number.isSafeInteger(data.usage?.output_tokens)) throw new Error('Unexpected model or usage')
    tokensIn += data.usage.input_tokens
    tokensOut += data.usage.output_tokens
    return data
  }
  const first = await complete({ input, tools: [tool], tool_choice: { type: 'function', name: tool.name } })
  const calls = first.output.filter(item => item.type === 'function_call')
  if (calls.length !== 1 || calls[0].name !== tool.name || !calls[0].call_id ||
      !/clean/i.test(JSON.parse(calls[0].arguments).query)) throw new Error('Unexpected synthetic tool call')
  const final = await complete({
    input: [...input, ...first.output, { type: 'function_call_output', call_id: calls[0].call_id, output: '{"name":"Synthetic Cleaning"}' }],
    text: { format: { type: 'json_schema', name: 'fixture', strict: true,
      schema: { type: 'object', properties: { service: { type: 'string' } }, required: ['service'], additionalProperties: false } } },
  })
  const content = final.output.flatMap(item => item.content ?? []).find(item => item.type === 'output_text')?.text
  if (JSON.parse(content).service !== 'Synthetic Cleaning') throw new Error('Unexpected synthetic JSON')
  console.log(`PASS Luna tool and JSON | model=${final.model} | input=${tokensIn} | output=${tokensOut}`)
}
run().catch(error => {
  const message = error?.message ?? ''
  console.error(/^OpenAI HTTP \d+$/.test(message) ? message : 'Luna synthetic verification did not complete')
  process.exitCode = 1
})
