#!/usr/bin/env node
// Restores Table Storage from a NexpatchOnline backup (see docs/BACKUPS.md).
//
//   node scripts/restore-tables.mjs --list
//   node scripts/restore-tables.mjs --day 2026-12-01 --dry-run
//   node scripts/restore-tables.mjs --day 2026-12-01 --tables Tenants,Members --yes
//
// Reads the same settings as the Function App: TABLES_URL or TABLES_CONNECTION for the tables, and
// BACKUP_STORAGE_URL / BACKUP_STORAGE_CONNECTION (or BLOB_STORAGE_*) for the backups. Sign in first with
// `az login`; your account needs Storage Table Data Contributor and Storage Blob Data Reader.
// Rows are upserted (replaced) one by one. Rows that exist now but not in the backup are left alone.
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { lineToEntity, backupContainer, PREFIX, listBackups } from '../src/lib/backup.js';
import { ALL_TABLES, upsertEntity } from '../src/lib/store.js';

const args = process.argv.slice(2), flag = n => args.includes(`--${n}`), val = n => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };

if (flag('list') || !val('day')) {
  for (const b of await listBackups(60)) console.log(`${b.day}  ${b.complete ? 'complete' : 'PARTIAL '}  ${String(b.rows).padStart(8)} rows  ${(b.bytes / 1048576).toFixed(1)} MB${b.failed.length ? '  missing: ' + b.failed.map(f => f.table).join(', ') : ''}`);
  if (!val('day')) console.log('\nChoose a day with --day YYYY-MM-DD. Add --dry-run to only count rows.');
  process.exit(0);
}
const day = val('day');
if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) { console.error('--day must look like 2026-12-01'); process.exit(1); }
const c = await backupContainer();
const manifest = JSON.parse((await c.getBlockBlobClient(`${PREFIX}${day}/manifest.json`).downloadToBuffer()).toString('utf8'));
const wanted = val('tables') ? val('tables').split(',').map(s => s.trim()).filter(Boolean) : Object.keys(manifest.tables);
const unknown = wanted.filter(t => !ALL_TABLES.includes(t) || !manifest.tables[t]?.done);
if (unknown.length) { console.error(`Not in this backup (or not finished): ${unknown.join(', ')}`); process.exit(1); }
const dry = flag('dry-run');
if (!dry && !flag('yes')) { console.error(`This replaces rows in ${wanted.length} table(s) with the ${day} backup. Run again with --yes to go ahead, or --dry-run to count rows.`); process.exit(1); }

for (const name of wanted) {
  const res = await c.getBlockBlobClient(`${PREFIX}${day}/${name}.jsonl.gz`).download();
  const lines = createInterface({ input: res.readableStreamBody.pipe(createGunzip()), crlfDelay: Infinity });
  let n = 0;
  for await (const line of lines) {
    if (!line) continue;
    const e = lineToEntity(line);
    if (!dry) await upsertEntity(name, e, 'Replace');
    if (++n % 1000 === 0) process.stdout.write(`\r${name}: ${n}`);
  }
  const expect = manifest.tables[name].rows;
  console.log(`\r${name}: ${n} rows ${dry ? 'counted' : 'restored'}${n !== expect ? ` (manifest says ${expect})` : ''}`);
}
