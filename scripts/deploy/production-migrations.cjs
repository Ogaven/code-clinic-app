#!/usr/bin/env node
// Run on production under the existing deploy lock. Never print database URLs or SQL output.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawnSync} = require('node:child_process');
const root = '/var/www/codeclinic';
process.chdir(root);
process.umask(0o077);
const work = process.argv[2];
const mode = process.argv[3];
if (!work || !['apply','verify'].includes(mode)) process.exit(1);
const schema = path.join(work,'packages/database/prisma/schema.prisma');
const dir = path.join(path.dirname(schema),'migrations');
const dotenv = require(root+'/apps/api/node_modules/dotenv');
const url = dotenv.parse(fs.readFileSync('.env')).DATABASE_URL;
let u;
try {
 u = new URL(url);
} catch {
 console.error('Database gate failed: invalid production database configuration');
 process.exit(1);
}
if (u.protocol !== 'postgresql:' && u.protocol !== 'postgres:') throw Error('Unexpected database protocol');
if (u.hostname !== 'codeclinic-db-do-user-37384972-0.i.db.ondigitalocean.com' || u.pathname !== '/defaultdb' || u.port !== '25060' || (u.searchParams.get('schema') || 'public') !== 'public') throw Error('Unexpected production database target');
const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('PG')));
Object.assign(env,{PGHOST:u.hostname,PGPORT:u.port,PGUSER:decodeURIComponent(u.username),PGPASSWORD:decodeURIComponent(u.password),PGDATABASE:'defaultdb',PGSSLMODE:u.searchParams.get('sslmode')||'require',PGCONNECT_TIMEOUT:'10',PGOPTIONS:'-c default_transaction_read_only=on'});
const prisma = root+'/packages/database/node_modules/.bin/prisma';
function run(tool,args,environment,log) {
 const r=spawnSync(tool,args,{env:environment,encoding:'utf8',maxBuffer:16*1024*1024});
 fs.writeFileSync(path.join(work,log),(r.stdout||'')+(r.stderr||''));
 if(r.status!==0 || r.error) throw Error(log+' failed; inspect private server diagnostics');
 return r.stdout;
}
function ledger(log) {
 return JSON.parse(run('psql',['-XAtw','-v','ON_ERROR_STOP=1','-c','SELECT COALESCE(json_agg(m ORDER BY id),\'[]\'::json) FROM public."_prisma_migrations" m'],env,log));
}
function inspect(rows) {
 const names=fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name).sort();
 const active=new Map();
 for(const r of rows) {
  if(r.rolled_back_at) continue;
  if(!r.finished_at || active.has(r.migration_name)) throw Error('Unhealthy migration ledger');
  active.set(r.migration_name,r);
  if(r.migration_name==='0_init' && !names.includes('0_init')) continue;
  if(!names.includes(r.migration_name)) throw Error('Unknown applied migration');
  const checksum=crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,r.migration_name,'migration.sql'))).digest('hex');
  if(checksum!==r.checksum) throw Error('Applied migration checksum mismatch');
 }
 if(!active.has('0_init')) throw Error('Expected historical baseline missing');
 return names.filter(n=>!active.has(n));
}
try {
 const before=ledger('ledger-before.log');
 const pending=inspect(before);
 if(!pending.length){console.log('Database migration ledger verified; no pending migrations');process.exit(0);}
 if(mode==='verify') throw Error('Pending migrations; refusing cutover');
 // Only explicitly reviewed, backward-compatible migrations may auto-apply.
 const approved=JSON.parse(fs.readFileSync(path.join(work,'scripts/deploy/approved-migrations.json'),'utf8'));
 for(const n of pending){
  if(approved[n]!==fs.readFileSync(path.join(dir,n,'migration.sql'),'utf8')) throw Error('Pending migration is not approved for automatic deployment: '+n);
 }
 const dump=path.join(work,'production.dump');
 run('pg_dump',['-w','-Fc','-f',dump],env,'backup.log');
 if(!fs.statSync(dump).size) throw Error('Empty backup');
 run('pg_restore',['--list',dump],env,'backup-archive.log');
 console.log('Private backup verified: '+fs.statSync(dump).size+' bytes');
 run(prisma,['migrate','deploy','--schema',schema],{...process.env,DATABASE_URL:url},'prisma-deploy.log');
 const after=ledger('ledger-after.log');
 if(inspect(after).length) throw Error('Pending migrations remain');
 const oldIds=new Set(before.map(r=>r.id));
 const added=after.filter(r=>!oldIds.has(r.id)).map(r=>r.migration_name).sort();
 if(JSON.stringify(added)!==JSON.stringify(pending)) throw Error('Unexpected migration entries');
 if(JSON.stringify(after.filter(r=>oldIds.has(r.id)))!==JSON.stringify(before)) throw Error('Existing ledger changed');
 console.log('Migration verification passed: '+added.join(', '));
} catch(e){console.error('Database gate failed; private diagnostics: '+work);process.exitCode=1;}
