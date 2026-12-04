import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');

test('dedicated packaging engineer: offered on the pricing page, quote requests carry the topic', () => {
  const h = read('../../public/index.html');
  assert.match(h, /id="pub-packaging-service"/);
  assert.match(h, /data-quote="packaging">Contact us for a quote</);
  assert.match(h, /<option value="packaging">Dedicated packaging engineer<\/option>/);
  const s = read('../src/functions/sales.js');
  assert.match(s, /packaging: 'Dedicated packaging engineer'/);
  assert.match(s, /Object\.hasOwn\(TOPICS, body\.topic\) \? body\.topic : 'enterprise'/);
  assert.match(read('../src/functions/platform.js'), /topic:x\.topic\|\|'enterprise'/);
});

test('landing: security-first copy, report charts, no App packaging list price', () => {
  const h = read('../../public/index.html');
  assert.match(h, /Security-first patching for Microsoft Intune/);
  for (const t of ['Patching report', 'Installation report', 'Vulnerability report', 'Exposure window']) assert.ok(h.includes('<b>' + t + '</b>'), t);
  assert.ok(!/packagingPerMonth/.test(h), 'no App packaging price on the page');
  assert.match(h, /App packaging and a dedicated packaging engineer are priced on request/);
});
