import test from 'node:test';
import assert from 'node:assert/strict';
import { TIERS, TRIAL_DAYS, estimate, limitsFor, limitMessage, countThisMonth, monthStart, APP_CONTROL_PER_DEVICE, tierFor, freeOverLimit, validatePlanRequest } from '../src/lib/plans.js';
import { subscriptionLines } from '../src/lib/billing.js';
import { planStatus } from '../src/lib/plan.js';

test('the free trial is 15 days', () => {
  assert.equal(TRIAL_DAYS, 15);
  const t = { plan: 'trial', trialEndsAt: new Date(Date.now() + 15 * 864e5 - 1000).toISOString() };
  assert.equal(planStatus(t).daysLeft, 15);
});
test('Free: up to 25 computers, Patching only, nothing to pay', () => {
  const e = estimate({ tier: 'free', devices: 20 });
  assert.equal(e.monthly, 0); assert.equal(e.overLimit, false);
  assert.equal(estimate({ tier: 'free', devices: 40 }).suggest, 'starter');
  assert.match(estimate({ tier: 'free', devices: 10, services: { patching: true, appControl: true } }).error, /Patching only/);
  assert.match(subscriptionLines({ tier: 'free' }).error, /needs no payment/);
  assert.match(validatePlanRequest({ tier: 'free', services: { patching: true, packaging: true } }).error, /Patching only/);
});
test('plan by number of computers: 1–25 Free, 26–100 Starter, 101–300 Pro, 301–500 Pro Plus, more Enterprise', () => {
  assert.deepEqual([0, 25, 26, 100, 101, 300, 301, 500, 501, 5000].map(tierFor), ['free', 'free', 'starter', 'starter', 'pro', 'pro', 'proplus', 'proplus', 'enterprise', 'enterprise']);
});
test('Starter is $49 flat, monthly only, up to 100 computers', () => {
  const e = estimate({ tier: 'starter', devices: 80 });
  assert.equal(e.monthly, 49); assert.equal(e.usage, 0); assert.equal(e.overLimit, false);
  assert.ok(estimate({ tier: 'starter', devices: 80, billing: 'annual' }).error);
  assert.equal(estimate({ tier: 'starter', devices: 140 }).suggest, 'pro');
});
test('Pro $49 + $0.75 and Pro Plus $129 + $0.60 per computer; annual discounts the license only', () => {
  assert.equal(estimate({ tier: 'pro', devices: 200 }).monthly, 49 + 150);
  const a = estimate({ tier: 'pro', devices: 200, billing: 'annual' });
  assert.equal(a.platform, 41.65); assert.equal(a.usage, 150); assert.equal(a.annualLicenseTotal, 499.8);
  assert.equal(estimate({ tier: 'proplus', devices: 400 }).monthly, 129 + 240);
  assert.equal(estimate({ tier: 'pro', devices: 300 }).suggest, null);
  assert.equal(estimate({ tier: 'pro', devices: 350 }).suggest, 'proplus');
  assert.equal(estimate({ tier: 'proplus', devices: 600 }).suggest, 'enterprise');
});
test('App Control adds a small per-device price', () => {
  const e = estimate({ tier: 'pro', devices: 200, appControl: true });
  assert.equal(e.appControl, 30); assert.equal(APP_CONTROL_PER_DEVICE, 0.15); assert.equal(e.monthly, 49 + 150 + 30);
});
test('Free over 25 computers: 14 days of grace, then new publishes pause', () => {
  const now = Date.parse('2026-12-20T00:00:00Z');
  assert.equal(freeOverLimit({ plan: 'active', tier: 'free', deviceEstimate: 25 }, now), null);
  assert.equal(freeOverLimit({ plan: 'active', tier: 'starter', deviceEstimate: 90 }, now), null);
  const g = freeOverLimit({ plan: 'active', tier: 'free', deviceEstimate: 40, overLimitSince: '2026-12-10T00:00:00Z' }, now);
  assert.deepEqual([g.blocked, g.suggest, g.graceEndsAt], [false, 'starter', '2026-12-24T00:00:00.000Z']);
  assert.equal(freeOverLimit({ plan: 'active', tier: 'free', deviceEstimate: 40, overLimitSince: '2026-12-01T00:00:00Z' }, now).blocked, true);
  assert.equal(limitsFor({ plan: 'active', tier: 'free' }).customApps, 0);
});
test('Enterprise is a quote, and unknown plans are rejected', () => {
  assert.equal(estimate({ tier: 'enterprise', devices: 5 }).contact, true);
  assert.ok(estimate({ tier: 'gold' }).error);
});
test('limits: trials get Pro limits, paid follow their tier, old paid orgs and Enterprise are unlimited, expired fall back to Starter', () => {
  assert.equal(limitsFor({ plan: 'trial', trialEndsAt: 'x' }).customApps, TIERS.pro.customApps);
  assert.equal(limitsFor({ plan: 'active', tier: 'proplus' }).packageRequests, TIERS.proplus.packageRequests);
  assert.equal(limitsFor({ plan: 'active' }).customApps, Infinity);
  assert.equal(limitsFor({ plan: 'active', tier: 'enterprise' }).devices, Infinity);
  assert.equal(limitsFor({ plan: 'expired' }).customApps, TIERS.starter.customApps);
});
test('monthly limit messages and counting', () => {
  const lim = limitsFor({ plan: 'active', tier: 'starter' });
  assert.equal(limitMessage('customApps', lim, 1), '');
  assert.match(limitMessage('customApps', lim, 2), /2 custom app builds per month/);
  assert.equal(limitMessage('customApps', limitsFor({ plan: 'active' }), 999), '');
  const now = new Date('2026-11-15T10:00:00Z');
  assert.equal(monthStart(now), '2026-11-01T00:00:00.000Z');
  assert.equal(countThisMonth([{ createdAt: '2026-10-31T23:59:59Z' }, { createdAt: '2026-11-02T00:00:00Z' }, {}], 'createdAt', now), 1);
});
