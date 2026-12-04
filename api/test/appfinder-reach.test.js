import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reachable } from '../src/lib/appfinder.js';

const fake = (plan) => { const calls = []; const fn = async (url, o) => { calls.push(o.method + (o.headers.Range ? ' range' : '')); const s = plan.shift(); if (s instanceof Error) throw s; return { ok: s >= 200 && s < 300, status: s, body: null }; }; fn.calls = calls; return fn; };

test('installer reachability: HEAD, then a 1-byte GET; bot refusals are reachable with a note; missing files fail', async () => {
  assert.deepEqual(await reachable('https://x.com/a.msi', fake([200])), { ok: true, detail: '' });
  const f = fake([405, 206]); assert.equal((await reachable('https://x.com/a.msi', f)).ok, true); assert.deepEqual(f.calls, ['HEAD', 'GET range']);
  const blocked = await reachable('https://downloadmirror.intel.com/a.exe', fake([403, 403]));
  assert.equal(blocked.ok, true); assert.match(blocked.detail, /refuses automated checks \(HTTP 403\)/);
  assert.deepEqual(await reachable('https://x.com/a.msi', fake([404])), { ok: false, detail: 'the file is gone (HTTP 404)' });
  assert.deepEqual(await reachable('https://x.com/a.msi', fake([405, 410])), { ok: false, detail: 'the file is gone (HTTP 410)' });
  assert.equal((await reachable('https://x.com/a.msi', fake([500, 502, 503]))).detail, 'HTTP 503');
  assert.equal((await reachable('https://x.com/a.msi', fake([new Error('x'), new Error('x'), 200]))).ok, true, 'one retry after network errors');
  assert.equal((await reachable('http://x.com/a.msi', fake([]))).ok, false);
});
