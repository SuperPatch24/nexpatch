// Backup file format and helpers with no Azure SDK, so they are easy to test (used by lib/backup.js).
import { createGzip } from 'node:zlib';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';

export const RETENTION_DAYS = Math.max(7, Number(process.env.BACKUP_RETENTION_DAYS) || 35);

// ---- Entity <-> line. Dates and binary values are tagged so a restore writes the same types back. ----
export function entityToLine(e) {
  const { etag, timestamp, 'odata.etag': _oe, ...rest } = e;
  return JSON.stringify(rest, function (k, v) {
    const raw = this[k];
    if (raw instanceof Date) return { $date: raw.toISOString() };
    if (raw instanceof Uint8Array) return { $bin: Buffer.from(raw).toString('base64') };
    return v;
  });
}
export function lineToEntity(line) {
  return JSON.parse(line, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === '$date') return new Date(v.$date);
      if (keys.length === 1 && keys[0] === '$bin') return new Uint8Array(Buffer.from(v.$bin, 'base64'));
    }
    return v;
  });
}

export const dayOf = (d = new Date()) => d.toISOString().slice(0, 10);
// Backup days to delete: older than the retention window. The newest complete day is always kept.
export function expiredDays(days, now = new Date(), keepDays = RETENTION_DAYS, newestComplete = '') {
  const cut = dayOf(new Date(now.getTime() - keepDays * 864e5));
  return days.filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d < cut && d !== newestComplete);
}

// Streams one table into a gzip blob. Returns { rows, bytes, sha256 }.
export async function exportTable(name, blockBlob, rowsOf) {
  const gz = createGzip({ level: 6 }), out = new PassThrough(), hash = createHash('sha256');
  let bytes = 0, rows = 0;
  gz.on('data', c => { hash.update(c); bytes += c.length; });
  gz.pipe(out);
  const upload = blockBlob.uploadStream(out, 4 * 1024 * 1024, 4, { blobHTTPHeaders: { blobContentType: 'application/x-ndjson', blobContentEncoding: 'gzip' } });
  try {
    for await (const e of rowsOf(name)) {
      rows++;
      if (!gz.write(entityToLine(e) + '\n')) await once(gz, 'drain');
    }
  } catch (err) { gz.on('error', () => {}); out.on('error', () => {}); gz.destroy(); out.destroy(err); await upload.catch(() => {}); throw err; }
  gz.end();
  await upload;
  return { rows, bytes, sha256: hash.digest('hex') };
}

