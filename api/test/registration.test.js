import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newRegCode, looksLikeReg, regHash, registrationLink, cleanInvite, planFieldsFor, inviteProblem, registrationDecision, isRegistered, checkoutInvite, domainOf } from '../src/lib/registration.js';
import { publicCheckoutParams } from '../src/lib/billing.js';

const now = Date.parse('2026-12-05T12:00:00Z');

test('codes and links', () => {
  const c = newRegCode();
  assert.match(c, /^REG-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.ok(looksLikeReg(c)); assert.ok(looksLikeReg(c.toLowerCase().replace(/-/g, ' ')));
  assert.equal(regHash(c), regHash(c.toLowerCase())); assert.notEqual(regHash(c), regHash(newRegCode()));
  assert.equal(registrationLink('REG-AAAA-BBBB-CCCC', 'https://x.com/'), 'https://x.com/#register=REG-AAAA-BBBB-CCCC');
  assert.equal(domainOf('Anna@Contoso.COM'), 'contoso.com');
});

test('admin invitations: trial, paid after a quote, free', () => {
  assert.match(cleanInvite({}).error, /company/);
  assert.match(cleanInvite({ company: 'Contoso', email: 'nope' }).error, /email/);
  const t = cleanInvite({ company: ' Contoso ', email: 'IT@contoso.com', kind: 'trial', trialDays: 30 }).value;
  assert.deepEqual([t.company, t.email, t.domain, t.trialDays, t.lockDomain, t.expiresDays], ['Contoso', 'it@contoso.com', 'contoso.com', 30, true, 14]);
  assert.match(cleanInvite({ company: 'Co', email: 'a@b.co', kind: 'paid', tier: 'free' }).error, /plan/i);
  const p = cleanInvite({ company: 'Fabrikam', email: 'a@fabrikam.com', kind: 'paid', tier: 'pro', billing: 'annual', services: { patching: true, packaging: true }, priceNote: '$180/mo' }).value;
  assert.deepEqual([p.tier, p.billing, p.services, p.priceNote], ['pro', 'annual', 'patching,packaging', '$180/mo']);
  assert.equal(cleanInvite({ company: 'Sx', email: 'a@s.co', kind: 'paid', tier: 'starter', billing: 'annual' }).value.billing, 'monthly', 'Starter is monthly only');
});

test('plan when registering', () => {
  const trial = planFieldsFor({ kind: 'trial', trialDays: 30 }, now);
  assert.equal(trial.plan, 'trial'); assert.equal(trial.trialEndsAt, '2027-01-04T12:00:00.000Z');
  const paid = planFieldsFor({ kind: 'paid', tier: 'pro', billing: 'annual', services: 'patching,packaging', priceNote: '$180/mo' }, now);
  assert.deepEqual([paid.plan, paid.tier, paid.services, paid.feat_packaging, paid.feat_appControl, paid.planNote], ['active', 'pro', 'patching,packaging', 'on', 'off', 'Quoted: $180/mo']);
  const free = planFieldsFor({ kind: 'free' });
  assert.deepEqual([free.plan, free.tier, free.feat_packaging, free.feat_appControl, free.feat_automation], ['active', 'free', 'off', 'off', 'off']);
  const co = planFieldsFor(checkoutInvite({ code: 'REG-A', email: 'x@y.com', planFields: { plan: 'active', tier: 'starter', stripeSubscriptionId: 'sub_1' } }));
  assert.deepEqual([co.plan, co.tier, co.stripeSubscriptionId], ['active', 'starter', 'sub_1']);
});

test('invitation checks: used, expired, cancelled, wrong domain', () => {
  const inv = { domain: 'contoso.com', lockDomain: true, expiresAt: '2026-12-10T00:00:00Z' };
  assert.equal(inviteProblem(inv, { email: 'anna@contoso.com', now }), '');
  assert.match(inviteProblem(inv, { email: 'anna@gmail.com', now }), /for @contoso\.com accounts/);
  assert.equal(inviteProblem({ ...inv, lockDomain: false }, { email: 'anna@gmail.com', now }), '');
  assert.match(inviteProblem({ ...inv, usedAt: 'x' }, { now }), /already been used/);
  assert.match(inviteProblem({ ...inv, cancelledAt: 'x' }, { now }), /isn’t valid/);
  assert.match(inviteProblem({ ...inv, expiresAt: '2026-12-01T00:00:00Z' }, { email: 'a@contoso.com', now }), /expired/);
  assert.match(inviteProblem(null), /isn’t valid/);
});

test('who may register: reconnecting always; new ones need a link, choose Free, or open registration', () => {
  assert.equal(isRegistered({ activatedAt: 'x' }), true); assert.equal(isRegistered(null), false);
  assert.deepEqual(registrationDecision({ existing: { plan: 'trial' } }), { allowed: true, fields: null });
  const blocked = registrationDecision({ existing: null, mode: 'invite' });
  assert.equal(blocked.allowed, false); assert.equal(blocked.code, 'REGISTRATION_REQUIRED'); assert.match(blocked.message, /free trial/);
  assert.equal(registrationDecision({ existing: null, mode: 'invite', wantsFree: true, freeSelfServe: false }).allowed, false, 'Free is by invitation');
  assert.equal(registrationDecision({ existing: null, mode: 'invite', wantsFree: true, freeSelfServe: true }).fields.tier, 'free');
  assert.deepEqual(registrationDecision({ existing: null, mode: 'open' }), { allowed: true, fields: null });
  const inv = { kind: 'trial', trialDays: 15 };
  assert.equal(registrationDecision({ existing: null, invite: inv }).fields.plan, 'trial');
  assert.equal(registrationDecision({ existing: null, invite: inv, inviteError: 'expired', mode: 'open' }).allowed, false, 'a bad link is reported, not ignored');
});

test('buying on the website without an account', () => {
  assert.match(publicCheckoutParams({ email: 'x', tier: 'pro' }).error, /email/);
  assert.match(publicCheckoutParams({ email: 'a@b.co', tier: 'free' }).error, /Free plan needs no payment/);
  assert.match(publicCheckoutParams({ email: 'a@b.co', tier: 'starter', devices: 150 }).error, /up to 100/);
  assert.match(publicCheckoutParams({ email: 'a@b.co', tier: 'pro', services: { packaging: true } }).error, /priced on request/);
  const c = publicCheckoutParams({ email: 'a@contoso.com', company: 'Contoso', tier: 'pro', billing: 'monthly', devices: 150, siteUrl: 'https://x.com' });
  assert.equal(c.params.customer_email, 'a@contoso.com');
  assert.equal(c.params.metadata.registration, 'pending'); assert.equal(c.params.metadata.company, 'Contoso');
  assert.equal(c.params.metadata.tenantId, undefined); assert.equal(c.params.client_reference_id, undefined);
  assert.equal(c.params.success_url, 'https://x.com/#registered={CHECKOUT_SESSION_ID}');
  assert.deepEqual(c.params.subscription_data.metadata, c.params.metadata);
});

test('wiring: activation checks registration; webhook and confirmation page make the link; Admin Center routes', () => {
  const t = readFileSync(new URL('../src/functions/tenant.js', import.meta.url), 'utf8');
  assert.match(t, /registrationDecision\(\{ existing, mode: await registrationMode\(\), invite, inviteError, wantsFree: body\?\.plan === 'free', wantsStarter: body\?\.plan === 'starter-free' \}\)/);
  assert.ok(t.indexOf('registrationDecision(') < t.indexOf("graph(tid, '/beta/deviceManagement/detectedApps?$top=1')"), 'checked before anything is saved');
  const b = readFileSync(new URL('../src/functions/billing.js', import.meta.url), 'utf8');
  assert.match(b, /sub\?\.metadata\?\.registration === 'pending'/); assert.match(b, /route: 'public\/checkout\/\{session\}'/);
  const r = readFileSync(new URL('../src/functions/registrations.js', import.meta.url), 'utf8');
  for (const route of ["'platform/registrations'", "'platform/registrations/mode'", "'platform/registrations/{id}/resend'"]) assert.ok(r.includes(route), route);
});

test('Starter free for one year: anyone can register, up to 50 computers, ends after a year', async () => {
  const { starterOfferFields, freeOverLimit, deviceCapOf, STARTER_OFFER } = await import('../src/lib/plans.js');
  const { planStatus } = await import('../src/lib/plan.js');
  const d = registrationDecision({ existing: null, mode: 'invite', wantsStarter: true, starterOffer: true });
  assert.equal(d.allowed, true); assert.equal(d.fields.tier, 'starter'); assert.equal(d.fields.offer, 'starter-free');
  assert.equal(registrationDecision({ existing: null, mode: 'invite', wantsStarter: true, starterOffer: false }).allowed, false);
  const now = Date.parse('2026-12-09T00:00:00Z'), f = starterOfferFields(now);
  assert.equal(f.offerEndsAt, '2027-12-09T00:00:00.000Z'); assert.equal(STARTER_OFFER.maxDevices, 50);
  assert.equal(deviceCapOf(f), 50);
  assert.equal(freeOverLimit({ ...f, deviceEstimate: 50 }), null);
  const o = freeOverLimit({ ...f, deviceEstimate: 64, overLimitSince: '2026-12-01T00:00:00Z' }, now);
  assert.equal(o.cap, 50); assert.equal(o.blocked, false); assert.equal(o.planName, 'the free Starter year');
  assert.equal(planStatus({ ...f, offerEndsAt: new Date(Date.now() + 10 * 864e5).toISOString() }).active, true);
  const ended = planStatus({ ...f, offerEndsAt: new Date(Date.now() - 864e5).toISOString() });
  assert.equal(ended.active, false); assert.equal(ended.offerEnded, true);
  assert.equal(deviceCapOf({ plan: 'active', tier: 'starter' }), null, 'a paid Starter has no 50-computer cap');
});
