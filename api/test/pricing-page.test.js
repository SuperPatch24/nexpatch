// The public pricing page carries its own copy of the plan table. This keeps it identical to api/src/lib/plans.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TIERS, TRIAL_DAYS, ANNUAL_DISCOUNT, APP_CONTROL_PER_DEVICE, CONFIG_BACKUP_PER_DEVICE, estimate } from '../src/lib/plans.js';

const html = readFileSync(fileURLToPath(new URL('../../public/index.html', import.meta.url)), 'utf8');
const PLANS = JSON.parse(/const PLANS=\/\*plans\*\/(.*?)\/\*end\*\//s.exec(html)[1]);

test('page plan table equals the API plan table', () => {
  assert.equal(PLANS.trialDays, TRIAL_DAYS); assert.equal(PLANS.annualDiscount, ANNUAL_DISCOUNT); assert.equal(PLANS.appControlPerDevice, APP_CONTROL_PER_DEVICE); assert.equal(PLANS.backupPerDevice, CONFIG_BACKUP_PER_DEVICE);
  assert.equal(PLANS.packagingPerMonth, undefined, 'App packaging has no list price');
  for (const k of ['free', 'starter', 'pro', 'proplus']) assert.deepEqual(PLANS.tiers[k], TIERS[k], k);
  assert.deepEqual(Object.keys(PLANS.tiers), ['free', 'starter', 'pro', 'proplus']);
});
test('page estimator gives the same totals as the API estimator', () => {
  const src = /function planEstimate[\s\S]*?\n(?=function renderPlanCards)/.exec(html)[0];
  const planEstimate = new Function('PLANS', 'r2', `${src}; return planEstimate;`)(PLANS, n => Math.round(n * 100) / 100);
  for (const tier of ['free', 'starter', 'pro', 'proplus']) for (const devices of [1, 25, 100, 150, 300, 500, 600]) for (const billing of ['monthly', 'annual']) for (const ac of [false, true]) {
    const a = estimate({ tier, devices, billing, appControl: ac });
    if (a.error) continue;
    const p = planEstimate(tier, devices, billing, ac);
    assert.equal(p.total, a.monthly, `${tier} ${devices} ${billing} ${ac}`);
    for (let m = 1; m < 16; m++) {
      const services = { patching: !!(m & 1), packaging: !!(m & 2), appControl: !!(m & 4), backup: !!(m & 8) };
      const e = estimate({ tier, devices, billing, services }); if (e.error) continue;
      assert.equal(planEstimate(tier, devices, billing, services).total, e.monthly, `${tier} ${devices} ${billing} ${m}`);
    }
  }
});
test('the page offers the 15-day trial and no longer shows the old plans or the 30-day trial', () => {
  assert.ok(html.includes('Try it free for 15 days'));
  assert.ok(!/Starter<\/p><h3[^>]*>\$49/.test(html) && !html.includes('Restart 30-day trial'));
});
test('the page offers the Free plan, card checkout and registration links', () => {
  assert.ok(html.includes('data-start-free') && html.includes('/public/checkout') && html.includes('/public/registration'));
  assert.ok(/#register=/.test(html) && /#registered=/.test(html), 'registration and payment-return links are handled');
  assert.ok(html.includes("err.code=out.code"), 'API errors keep their code');
});

test('the website shows no prices: plans are by quote', () => {
  const sec = html.slice(html.indexOf('id="pub-pricing"'), html.indexOf('id="enterpriseContact"'));
  assert.ok(!/\$\d/.test(sec), 'no dollar amounts in the plans section');
  const cards = /function renderPlanCards[\s\S]*?\n(?=const EST_TIERS)/.exec(html)[0];
  assert.ok(!/money2?\(/.test(cards), 'plan cards show no prices');
  assert.ok(cards.includes('Request a quote'));
});
