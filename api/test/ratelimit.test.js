import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rateLimit, windowStart, retryMinutes, keyOf, clientIp, LIMITS } from '../src/lib/ratelimit.js';

// In-memory stand-in for Table Storage with ETags.
function memStore() {
  const rows = new Map(); let n = 0;
  return { rows,
    async getRow(_t, pk, rk) { const r = rows.get(pk + '/' + rk); return r ? { ...r } : null; },
    async putRowIf(_t, pk, rk, fields, etag) {
      const k = pk + '/' + rk, cur = rows.get(k);
      if (!etag && cur) { const e = new Error('exists'); e.statusCode = 409; throw e; }
      if (etag && cur?.etag !== etag) { const e = new Error('changed'); e.statusCode = 412; throw e; }
      rows.set(k, { ...fields, etag: String(++n) });
    } };
}

test('counts per window and refuses over the limit with a retry time', async () => {
  const store = memStore(), now = Date.parse('2026-12-01T10:15:00Z');
  for (let i = 1; i <= LIMITS.signup.max; i++) assert.equal(await rateLimit('signup', 'tenant-a', { now, store }), i);
  await assert.rejects(rateLimit('signup', 'tenant-a', { now, store }), e => e.status === 429 && /Try again in 45 minutes/.test(e.message) && e.retryAfter === 2700);
  assert.equal(await rateLimit('signup', 'tenant-b', { now, store }), 1, 'other keys are separate');
  assert.equal(await rateLimit('signup', 'tenant-a', { now: now + 3600e3, store }), 1, 'a new window starts again');
  assert.ok([...store.rows.keys()].every(k => !k.includes('tenant-a')), 'ids are hashed, not stored');
});

test('concurrent requests are all counted', async () => {
  const store = memStore(), now = Date.parse('2026-12-01T10:00:00Z');
  const results = await Promise.all(Array.from({ length: 8 }, () => rateLimit('invite', 't', { now, store })));
  assert.deepEqual(results.filter(Boolean).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('a storage failure lets the request through', async () => {
  const broken = { getRow: async () => { throw Object.assign(new Error('down'), { statusCode: 503 }); }, putRowIf: async () => {} };
  assert.equal(await rateLimit('contact', '1.2.3.4', { store: broken }), 0);
});

test('helpers', async () => {
  await assert.rejects(rateLimit('nope', 'x', { store: memStore() }), /Unknown rate limit/);
  assert.equal(windowStart(Date.parse('2026-12-01T10:59:59Z'), 3600), Date.parse('2026-12-01T10:00:00Z') / 1000);
  assert.equal(retryMinutes(Date.parse('2026-12-01T10:59:30Z'), 3600), 1);
  assert.match(keyOf('contact', 'a@b.c'), /^contact-[0-9a-f]{32}$/);
  const h = { get: n => ({ 'x-forwarded-for': '203.0.113.7:51544, 10.0.0.1' })[n] };
  assert.equal(clientIp({ headers: h }), '203.0.113.7');
});
