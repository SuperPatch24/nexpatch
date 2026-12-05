import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { orgStatus, hoursAgo } from '../src/lib/orgstatus.js';

const now = Date.parse('2026-12-05T12:00:00Z');
const h = n => new Date(now - n * 36e5).toISOString();
const by = (r, id) => r.items.find(i => i.id === id);

test('a healthy company', () => {
  const r = orgStatus({ now, tenant: { status: 'active', lastSyncAt: h(5) }, features: { apps: true, packaging: true },
    publishJobs: [{ status: 'succeeded', finishedAt: h(10) }, { status: 'succeeded', finishedAt: h(30) }],
    agentDevices: [{ lastSeenAt: h(2) }, { lastSeenAt: h(40) }] });
  assert.equal(r.overall, 'ok');
  assert.match(by(r, 'intune').detail, /synced 5 hours ago/);
  assert.match(by(r, 'publishing').detail, /2 of 2 publishes succeeded/);
  assert.match(by(r, 'agent').detail, /1 of 2 devices reported/);
  assert.equal(by(r, 'packaging').status, 'ok');
});

test('problems are the company’s own: not connected, failed publish, packaging retry, quiet agents', () => {
  assert.equal(by(orgStatus({ now, tenant: {} }), 'intune').status, 'fail');
  assert.equal(by(orgStatus({ now, tenant: { status: 'active', lastSyncAt: h(50) } }), 'intune').status, 'warn');
  const r = orgStatus({ now, tenant: { status: 'active', lastSyncAt: h(1) },
    publishJobs: [{ status: 'failed', appName: '7-Zip', error: 'Graph said no', finishedAt: h(1) }, { status: 'succeeded', finishedAt: h(5) }],
    packagingJobs: [{ status: 'retry-required', updatedAt: h(3) }], agentDevices: [{ lastSeenAt: h(30) }] });
  assert.equal(by(r, 'publishing').status, 'warn'); assert.match(by(r, 'publishing').detail, /The latest \(7-Zip\) failed: Graph said no/);
  assert.equal(by(r, 'packaging').status, 'warn'); assert.equal(by(r, 'agent').status, 'warn');
  assert.equal(r.overall, 'warn');
});

test('parts not in the plan are "not in use"; platform problems and notices show through', () => {
  const r = orgStatus({ now, tenant: { status: 'active', lastSyncAt: h(1) }, features: { apps: false, packaging: false },
    platform: [{ id: 'api', status: 'fail' }], notice: { text: 'Intune is slow today', level: 'degraded' } });
  assert.equal(by(r, 'publishing').status, 'off'); assert.equal(by(r, 'packaging').status, 'off'); assert.equal(by(r, 'agent').status, 'off');
  assert.equal(by(r, 'service').status, 'fail'); assert.equal(r.overall, 'fail'); assert.equal(r.notice.text, 'Intune is slow today');
  assert.equal(orgStatus({ now, tenant: { status: 'active', lastSyncAt: h(1) }, notice: { text: 'x', level: 'degraded' } }).overall, 'warn');
});

test('wording and wiring: status is per company and needs sign-in; no public status page', () => {
  assert.equal(hoursAgo(h(0.5), now), '30 min ago'); assert.equal(hoursAgo(null, now), 'never'); assert.equal(hoursAgo(h(72), now), '3 days ago');
  const f = readFileSync(new URL('../src/functions/health.js', import.meta.url), 'utf8');
  assert.match(f, /route: 'org\/status', handler: withUser/);
  assert.match(f, /route: 'status', handler: withUser/);
  const landing = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
  assert.ok(!/href="\/status\/"/.test(landing), 'no link to a public status page');
  assert.match(landing, /id="view-service-status"/);
});

test('App Control activity: allow into an existing supplemental policy, and CSV export', () => {
  const h = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
  assert.match(h, /name="acqMode" value="merge"/);
  assert.match(h, /mode:'merge', name:p\.name, intuneId:p\.intuneId/);
  assert.match(h, /id="acCsv">Export CSV</);
  assert.match(h, /'app-control-activity-'\+new Date\(\)\.toISOString\(\)\.slice\(0,10\)\+'\.csv'/);
});

test('Admin Center partners: platform admins create codes for a partner and end links; customers still approve', () => {
  const f = readFileSync(new URL('../src/functions/partners.js', import.meta.url), 'utf8');
  assert.match(f, /route: 'platform\/partners\/invites'/); assert.match(f, /route: 'platform\/partners\/\{msp\}\/customers\/\{customer\}'/);
  assert.match(f, /createdBy: `NexpatchOnline \(\$\{by\(user\)\}\)`/);
  assert.ok(!/putRow\(L, [^)]*platform/.test(f), 'platform admins never create a link directly');
  const a = readFileSync(new URL('../../public/admin/index.html', import.meta.url), 'utf8');
  assert.match(a, /data-tab="partners"/); assert.match(a, /Move to another partner/);
});
