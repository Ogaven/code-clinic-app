// Validate operator-normalized, provider-verified daily charges without writing the ledger.
'use strict'

const { readFileSync } = require('node:fs')

function prepareReconciliation(input) {
  const { month, throughUtc, sources } = input
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Invalid UTC month')
  const cutoff = new Date(throughUtc)
  const starts = new Date(`${month}-01T00:00:00.000Z`)
  const ends = new Date(starts)
  ends.setUTCMonth(ends.getUTCMonth() + 1)
  if (!Number.isFinite(cutoff.getTime()) || cutoff.toISOString() !== throughUtc || cutoff <= starts || cutoff > ends) {
    throw new Error('Invalid exclusive UTC cutoff')
  }

  const providers = {}
  for (const provider of ['openai', 'deepseek']) {
    const source = sources?.[provider]
    if (!source || source.currency !== 'USD' || !/^[0-9a-f]{64}$/.test(source.sha256) ||
        typeof source.scope !== 'string' || !source.scope.trim() || !Array.isArray(source.days)) {
      throw new Error(`Missing USD source, scope or SHA-256 for ${provider}`)
    }

    let total = 0n
    let index = 0
    for (const day = new Date(starts); day < cutoff; day.setUTCDate(day.getUTCDate() + 1)) {
      const expected = day.toISOString().slice(0, 10)
      const row = source.days[index++]
      if (row?.day !== expected || typeof row.chargesUsd !== 'string' || !/^\d{1,9}(\.\d{1,6})?$/.test(row.chargesUsd)) {
        throw new Error(`Invalid or missing ${provider} charges for ${expected}`)
      }
      const [whole, fraction = ''] = row.chargesUsd.split('.')
      total += BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'))
    }
    if (source.days.length !== index) throw new Error(`Unexpected or duplicate ${provider} days`)
    providers[provider] = {
      scope: source.scope,
      sourceSha256: source.sha256,
      chargesUsd: `${total / 1_000_000n}.${String(total % 1_000_000n).padStart(6, '0')}`,
    }
  }
  return { month, throughUtc, providers }
}

module.exports = { prepareReconciliation }

if (require.main === module) {
  try {
    const file = process.argv[2]
    if (!file) throw new Error('Provide a normalized JSON file')
    console.log(JSON.stringify(prepareReconciliation(JSON.parse(readFileSync(file, 'utf8'))), null, 2))
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid reconciliation JSON' : error.message)
    process.exitCode = 1
  }
}
