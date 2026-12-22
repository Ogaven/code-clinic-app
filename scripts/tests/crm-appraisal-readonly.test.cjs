const { test } = require('node:test')
const assert = require('node:assert/strict')
const { boundaries, groups, collectBaseline } = require('../deploy/crm-appraisal-readonly.cjs')

test('Kampala month and day roll over at 21:00 UTC', () => {
  const before = boundaries(new Date('2026-12-31T20:59:59Z'))
  const after = boundaries(new Date('2026-12-31T21:00:00Z'))
  assert.equal(before.month.toISOString(), '2026-11-30T21:00:00.000Z')
  assert.equal(after.today.toISOString(), '2026-12-31T21:00:00.000Z')
  assert.equal(after.month.toISOString(), after.today.toISOString())
})
test('unknown labels count without disclosing raw values', () => {
  assert.deepEqual(groups([{kind:'NEW',_count:{_all:2}},{kind:'private text',_count:{_all:3}},{kind:null,_count:{_all:4}}], 'kind', ['NEW','LOST']), {NEW:2,LOST:0,UNKNOWN:7})
})
test('diagnostic establishes read-only isolation before querying and withholds unsupported metrics', async () => {
  const calls = []
  const model = { groupBy: async () => [], count: async () => 0 }
  const tx = new Proxy({}, {get: (_, key) => {
    if (key === '$executeRaw') return async (parts) => {calls.push(parts[0]); return 0}
    if (key === '$queryRaw') return async () => {calls.push('SELECT'); return [{}]}
    return model
  }})
  const result = await collectBaseline({ $transaction: async (callback, options) => {
    assert.equal(options.isolationLevel,'RepeatableRead')
    return callback(tx)
  }}, new Date('2026-12-22T08:00:00Z'))
  assert.equal(calls[0], 'SET TRANSACTION READ ONLY')
  assert.equal(calls[1], "SET LOCAL statement_timeout = '8s'")
  assert.equal(result.actualCollections, null)
  assert.equal(result.retention.confirmedDue, null)
  assert.equal(result.telephony.clinicAnswerRate, null)
})

test('SSH stdin execution runs the entry point, and missing config fails closed', () => {
  const { spawnSync } = require('node:child_process')
  const { readFileSync, mkdtempSync, rmSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const root = mkdtempSync(join(tmpdir(), 'crm-appraisal-test-'))
  try {
    // Substitute only the absolute deploy root: never load real credentials.
    const source = readFileSync(require.resolve('../deploy/crm-appraisal-readonly.cjs'), 'utf8')
      .replace("'/var/www/codeclinic'", JSON.stringify(root))
    const child = spawnSync(process.execPath, ['-'], {input:source,encoding:'utf8',timeout:5000})
    assert.equal(child.status,1)
    assert.match(child.stderr,/CRM appraisal aggregate unavailable/)
    assert.doesNotMatch(child.stdout,/CRM_APPRAISAL_AGGREGATE=/)
  } finally { rmSync(root,{recursive:true,force:true}) }
})
