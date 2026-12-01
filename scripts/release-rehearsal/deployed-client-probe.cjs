#!/usr/bin/env node
// Rollback compatibility probe. Loads the Prisma client the DEPLOYED API is
// running (generated for the deployed schema) and reads one row through every
// model against the migrated rehearsal copy. If the release were rolled back,
// this is exactly the code that would run against the migrated database.
// Prints model names and outcomes only, never row contents.
//   node deployed-client-probe.cjs <api dir> <database url>
const { createRequire } = require('node:module')
const [apiDir, url] = process.argv.slice(2)
if (!apiDir || !url || !/^postgresql:\/\/postgres@localhost:\d+\/codeclinic_release_rehearsal\?host=\/var\/tmp\/codeclinic-release-rehearsal\.[A-Za-z0-9]+$/.test(url)) {
  console.error('Refusing: probe only runs against the isolated rehearsal cluster'); process.exit(1)
}
const req = createRequire(apiDir.replace(/\/?$/, '/') + 'package.json')
const { PrismaClient, Prisma } = req('@prisma/client')
const db = new PrismaClient({ datasources: { db: { url } } })
;(async () => {
  const models = Prisma.dmmf.datamodel.models.map(m => m.name)
  let failed = 0
  for (const name of models) {
    const delegate = db[name.charAt(0).toLowerCase() + name.slice(1)]
    try { await delegate.findFirst(); console.log(`PROBE_READ ${name} ok`) } catch (e) { failed++; console.log(`PROBE_READ ${name} failed: ${String(e.message).split('\n').filter(Boolean).pop().slice(0, 200)}`) }
  }
  console.log(`PROBE_MODELS total=${models.length} failed=${failed}`)
  await db.$disconnect()
  process.exit(failed ? 1 : 0)
})().catch(e => { console.log(`PROBE_ERROR ${String(e.message).slice(0, 200)}`); process.exit(1) })
