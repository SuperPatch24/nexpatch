import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { entityToLine, lineToEntity, expiredDays, exportTable, dayOf } from '../src/lib/backupformat.js';

test('a row survives the round trip with its types, without etag and timestamp', () => {
  const e = { partitionKey: 't1', rowKey: 'r1', name: 'Contoso', count: 3, ok: true, at: new Date('2026-12-01T03:10:00Z'), blob: new Uint8Array([1, 2, 3]),
    big: { value: '9007199254740993', type: 'Int64' }, etag: 'W/"x"', timestamp: '2026-12-01T03:10:00Z', 'odata.etag': 'y' };
  const line = entityToLine(e);
  assert.ok(!line.includes('etag') && !line.includes('timestamp'));
  const back = lineToEntity(line);
  assert.deepEqual(Object.keys(back).sort(), ['at', 'big', 'blob', 'count', 'name', 'ok', 'partitionKey', 'rowKey']);
  assert.ok(back.at instanceof Date); assert.equal(back.at.toISOString(), '2026-12-01T03:10:00.000Z');
  assert.ok(back.blob instanceof Uint8Array); assert.deepEqual([...back.blob], [1, 2, 3]);
  assert.deepEqual(back.big, { value: '9007199254740993', type: 'Int64' });
  // A string that merely looks like a tag is left alone unless it is the only key.
  assert.deepEqual(lineToEntity('{"x":{"$date":"a","y":1}}').x, { $date: 'a', y: 1 });
});

test('retention keeps the window and always the newest complete day', () => {
  const now = new Date('2026-12-31T05:00:00Z');
  const days = ['2026-11-20', '2026-11-25', '2026-11-26', '2026-11-27', '2026-12-30', 'latest.json', 'junk'];
  assert.deepEqual(expiredDays(days, now, 35), ['2026-11-20', '2026-11-25']);
  assert.deepEqual(expiredDays(days, now, 35, '2026-11-25'), ['2026-11-20']);
  assert.equal(dayOf(now), '2026-12-31');
});

test('a table streams into one gzip blob of JSON lines, with rows, size and hash', async () => {
  const rows = Array.from({ length: 2500 }, (_, i) => ({ partitionKey: 'p', rowKey: String(i), v: 'x'.repeat(50), at: new Date(0) }));
  async function* gen() { for (const r of rows) yield r; }
  let uploaded = Buffer.alloc(0);
  const blob = { uploadStream: async stream => { const parts = []; for await (const c of stream) parts.push(c); uploaded = Buffer.concat(parts); } };
  const r = await exportTable('T', blob, gen);
  assert.equal(r.rows, 2500); assert.equal(r.bytes, uploaded.length);
  assert.equal(r.sha256, createHash('sha256').update(uploaded).digest('hex'));
  const lines = gunzipSync(uploaded).toString('utf8').trim().split('\n');
  assert.equal(lines.length, 2500);
  assert.deepEqual(lineToEntity(lines[42]), { ...rows[42], at: new Date(0) });
  // A failure while reading the table is reported, not swallowed.
  async function* bad() { yield rows[0]; throw new Error('table read failed'); }
  await assert.rejects(exportTable('T', { uploadStream: async s => { for await (const _ of s); } }, bad), /table read failed/);
});
