import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { subscriptionEnd } from '../src/lib/plan.js';
import { companyHealth, permissionItem, installItem } from '../src/lib/companyhealth.js';
import { buildDashboard } from '../src/lib/dashboard.js';

const NOW = Date.parse('2026-12-20T12:00:00Z');
const D = 864e5;
const iso = ms => new Date(ms).toISOString();

test('subscriptionEnd: paid plan ending in 3 days without renewal is ending soon', () => {
  const e = subscriptionEnd({ status: 'active', plan: 'active', paidUntil: '2026-12-22' }, NOW);
  assert.equal(e.kind, 'paid'); assert.equal(e.endingSoon, true); assert.equal(e.renews, false); assert.equal(e.daysLeft, 3);
});

test('subscriptionEnd: a card subscription that renews by itself is not ending soon', () => {
  const e = subscriptionEnd({ status: 'active', plan: 'active', paidUntil: '2026-12-22', stripeStatus: 'active' }, NOW);
  assert.equal(e.renews, true); assert.equal(e.endingSoon, false);
});

test('subscriptionEnd: cancelled renewal counts down and says so', () => {
  const e = subscriptionEnd({ status: 'active', plan: 'active', paidUntil: '2026-12-24', stripeStatus: 'active', cancelAtPeriodEnd: true }, NOW);
  assert.equal(e.cancelled, true); assert.equal(e.endingSoon, true);
});

test('subscriptionEnd: trial and Starter free year', () => {
  assert.equal(subscriptionEnd({ status: 'active', plan: 'trial', trialEndsAt: iso(NOW + 2 * D) }, NOW).kind, 'trial');
  assert.equal(subscriptionEnd({ status: 'active', plan: 'trial', trialEndsAt: iso(NOW + 20 * D) }, NOW).endingSoon, false);
  const o = subscriptionEnd({ status: 'active', plan: 'active', offer: 'starter-free', offerEndsAt: iso(NOW + 5 * D) }, NOW);
  assert.equal(o.kind, 'offer'); assert.equal(o.endingSoon, true);
  assert.equal(subscriptionEnd({ status: 'active', plan: 'active' }, NOW), null);
});

test('permissionItem lists what each service is missing', () => {
  const p = permissionItem({ checkedAt: iso(NOW - 36e5), bundles: [
    { id: 'core', label: 'Apps and patching', needed: true, missing: [] },
    { id: 'appcontrol', label: 'App Control', needed: true, missing: ['ThreatHunting.Read.All'] },
    { id: 'automation', label: 'Automation', needed: false, missing: ['Device.Read.All'] }] }, NOW);
  assert.equal(p.status, 'warn');
  assert.deepEqual(p.missing, [{ service: 'App Control', id: 'appcontrol', permissions: ['ThreatHunting.Read.All'] }]);
  assert.match(p.detail, /App Control: missing ThreatHunting\.Read\.All/);
  assert.equal(permissionItem({ bundles: [{ id: 'core', label: 'Apps and patching', needed: true, missing: ['Group.Read.All'] }] }).status, 'fail');
  assert.equal(permissionItem(null).status, 'off');
});

test('installItem flags a high failure rate and names the failing apps', () => {
  const i = installItem([{ app: 'Zoom', installed: 2, failed: 6 }, { app: 'Chrome', installed: 10, failed: 0, pending: 1 }]);
  assert.equal(i.status, 'warn'); assert.equal(i.failed, 6); assert.equal(i.topFailing[0].app, 'Zoom');
  assert.equal(installItem([{ app: 'Zoom', installed: 1, failed: 9 }]).status, 'fail');
  assert.equal(installItem([]).status, 'off');
});

test('companyHealth: name, sync error, backup failure and subscription ending', () => {
  const h = companyHealth({ now: NOW,
    tenant: { rowKey: '11111111-1111-1111-1111-111111111111', status: 'active', orgName: 'Contoso Ltd', orgDomain: 'contoso.com', plan: 'trial', trialEndsAt: iso(NOW + 3 * D),
      lastSyncAt: iso(NOW - 36e5), lastSyncError: 'Forbidden', cbLastAt: iso(NOW - 36e5), cbLastStatus: 'failed', cbLastError: 'Token expired' },
    features: { configBackup: true } });
  assert.equal(h.name, 'Contoso Ltd'); assert.equal(h.domain, 'contoso.com');
  assert.equal(h.overall, 'fail');
  assert.equal(h.items.find(i => i.id === 'intune').status, 'warn');
  assert.match(h.items.find(i => i.id === 'backup').detail, /Token expired/);
  assert.match(h.items.find(i => i.id === 'subscription').detail, /Free trial ends in 3 days/);
  assert.ok(!h.items.some(i => i.id === 'service'));
});

test('dashboard shows org names and lists subscriptions ending within 7 days', () => {
  const d = buildDashboard({ now: NOW, tenants: [
    { rowKey: 'a', orgName: 'Fabrikam', plan: 'active', paidUntil: '2026-12-23' },
    { rowKey: 'b', company: 'Northwind', plan: 'active', paidUntil: '2027-06-01' },
    { rowKey: 'c', activatedBy: 'it@tailspin.example', plan: 'trial', trialEndsAt: iso(NOW + D) }] });
  assert.deepEqual(d.organizations.map(o => o.name).sort(), ['Fabrikam', 'Northwind', 'tailspin.example']);
  assert.deepEqual(d.endingSoon.map(o => o.name), ['tailspin.example', 'Fabrikam']);
});

test('company health routes are platform-only', () => {
  const f = readFileSync(new URL('../src/functions/companyhealth.js', import.meta.url), 'utf8');
  assert.equal((f.match(/requireOps\(user\)/g) || []).length, 2);
  assert.match(f, /route: 'platform\/company-health'/);
});
