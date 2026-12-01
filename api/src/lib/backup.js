// Nightly backup of every Table Storage table to blob storage.
// Layout in the backup container (default "backups"):
//   tables/<YYYY-MM-DD>/<Table>.jsonl.gz   one entity per line, gzip
//   tables/<YYYY-MM-DD>/manifest.json      rows, bytes and SHA-256 per table; complete=true when every table is done
//   tables/latest.json                     the newest complete manifest
// A run that runs out of time leaves complete=false; the next run carries on with the tables still missing.
// Restore with api/scripts/restore-tables.mjs.
import { BlobServiceClient } from '@azure/storage-blob';
import { DefaultAzureCredential } from '@azure/identity';
import { blobService } from './blobs.js';
import { ALL_TABLES, scanTable } from './store.js';
import { entityToLine, lineToEntity, dayOf, expiredDays, exportTable as exportRows, RETENTION_DAYS } from './backupformat.js';
export { entityToLine, lineToEntity, dayOf, expiredDays, RETENTION_DAYS };
export const exportTable = (name, blockBlob) => exportRows(name, blockBlob, scanTable);

export const BACKUP_CONTAINER = process.env.BACKUP_CONTAINER || 'backups';
export const PREFIX = 'tables/';

// Backups can go to a separate storage account (recommended): BACKUP_STORAGE_CONNECTION or BACKUP_STORAGE_URL.
let svc;
export function backupService() {
  if (svc) return svc;
  if (process.env.BACKUP_STORAGE_CONNECTION) svc = BlobServiceClient.fromConnectionString(process.env.BACKUP_STORAGE_CONNECTION);
  else if (process.env.BACKUP_STORAGE_URL) svc = new BlobServiceClient(process.env.BACKUP_STORAGE_URL, new DefaultAzureCredential());
  else svc = blobService();
  return svc;
}
export const separateAccount = () => !!(process.env.BACKUP_STORAGE_CONNECTION || process.env.BACKUP_STORAGE_URL);

const readJson = async blob => { try { return JSON.parse((await blob.downloadToBuffer()).toString('utf8')); } catch (e) { if (e.statusCode === 404) return null; throw e; } };
const writeJson = (blob, obj) => { const b = Buffer.from(JSON.stringify(obj, null, 2)); return blob.upload(b, b.length, { blobHTTPHeaders: { blobContentType: 'application/json' } }); };

export async function backupContainer() { const c = backupService().getContainerClient(BACKUP_CONTAINER); await c.createIfNotExists(); return c; }

// One backup run for today. budgetMs keeps it inside the Functions time limit; the next run finishes the rest.
export async function runBackup({ now = new Date(), budgetMs = 8 * 60e3, log = () => {}, tables = ALL_TABLES } = {}) {
  const started = Date.now(), day = dayOf(now), c = await backupContainer();
  const manifestBlob = c.getBlockBlobClient(`${PREFIX}${day}/manifest.json`);
  const m = (await readJson(manifestBlob)) || { day, startedAt: now.toISOString(), tables: {}, complete: false, retentionDays: RETENTION_DAYS };
  if (m.complete) return { ...m, skipped: true };
  for (const name of tables) {
    if (m.tables[name]?.done) continue;
    if (Date.now() - started > budgetMs) { log(`Backup ${day}: out of time, ${name} and later tables wait for the next run`); break; }
    const t0 = Date.now();
    try {
      const r = await exportTable(name, c.getBlockBlobClient(`${PREFIX}${day}/${name}.jsonl.gz`));
      m.tables[name] = { done: true, ...r, seconds: Math.round((Date.now() - t0) / 100) / 10 };
      log(`Backup ${day}: ${name} ${r.rows} rows`);
    } catch (err) {
      m.tables[name] = { done: false, error: String(err.message || err).slice(0, 300) };
      log(`Backup ${day}: ${name} failed: ${m.tables[name].error}`);
    }
    await writeJson(manifestBlob, m);
  }
  m.complete = tables.every(n => m.tables[n]?.done);
  m.rows = Object.values(m.tables).reduce((a, t) => a + (t.rows || 0), 0);
  m.bytes = Object.values(m.tables).reduce((a, t) => a + (t.bytes || 0), 0);
  if (m.complete) m.finishedAt = new Date().toISOString();
  await writeJson(manifestBlob, m);
  if (m.complete) { await writeJson(c.getBlockBlobClient(`${PREFIX}latest.json`), m); await prune(c, now, day, log); }
  return m;
}

async function prune(c, now, newestComplete, log) {
  const days = [];
  for await (const item of c.listBlobsByHierarchy('/', { prefix: PREFIX })) if (item.kind === 'prefix') days.push(item.name.slice(PREFIX.length).replace(/\/$/, ''));
  for (const d of expiredDays(days, now, RETENTION_DAYS, newestComplete)) {
    let n = 0;
    for await (const b of c.listBlobsFlat({ prefix: `${PREFIX}${d}/` })) { await c.deleteBlob(b.name).catch(() => {}); n++; }
    log(`Backup: removed ${d} (${n} files, older than ${RETENTION_DAYS} days)`);
  }
}

// Recent backup days with their manifests (newest first).
export async function listBackups(limit = 40) {
  const c = await backupContainer(), days = [];
  for await (const item of c.listBlobsByHierarchy('/', { prefix: PREFIX })) if (item.kind === 'prefix') days.push(item.name.slice(PREFIX.length).replace(/\/$/, ''));
  days.sort().reverse();
  const out = [];
  for (const d of days.slice(0, limit)) {
    const m = await readJson(c.getBlockBlobClient(`${PREFIX}${d}/manifest.json`));
    if (!m) continue;
    const failed = Object.entries(m.tables || {}).filter(([, t]) => !t.done).map(([n, t]) => ({ table: n, error: t.error || 'not done yet' }));
    out.push({ day: d, complete: !!m.complete, rows: m.rows || 0, bytes: m.bytes || 0, tables: Object.keys(m.tables || {}).length, failed, startedAt: m.startedAt, finishedAt: m.finishedAt || null });
  }
  return out;
}
