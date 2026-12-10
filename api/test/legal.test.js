import test from 'node:test';
import assert from 'node:assert/strict';
import { legalNeeds, LEGAL, userKey } from '../src/lib/legaldocs.js';

test('everyone accepts the Terms; only admins and owners accept the DPA', () => {
  const current = { termsVersion: LEGAL.terms, privacyVersion: LEGAL.privacy };
  assert.deepEqual([legalNeeds(null, null, 'viewer').needsTerms, legalNeeds(null, null, 'viewer').needsDpa], [true, false]);
  assert.equal(legalNeeds(current, null, 'viewer').needsTerms, false);
  assert.equal(legalNeeds(current, null, 'admin').needsDpa, true);
  assert.equal(legalNeeds(current, { version: LEGAL.dpa }, 'owner').needsDpa, false);
});

test('a new document version asks again', () => {
  const old = { termsVersion: '2020-01-01', privacyVersion: LEGAL.privacy };
  assert.equal(legalNeeds(old, null, 'viewer').needsTerms, true);
  assert.equal(legalNeeds({ termsVersion: LEGAL.terms, privacyVersion: LEGAL.privacy }, { version: '2020-01-01' }, 'admin').needsDpa, true);
});

test('user keys are stable and bounded', () => {
  assert.equal(userKey('ABC'), 'user-abc');
  assert.ok(userKey('x'.repeat(500)).length <= 120);
});

test('legal pages: current versions, no email address shown, contact through the website form', async () => {
  const { readFileSync } = await import('node:fs');
  const read = f => readFileSync(new URL('../../public/' + f, import.meta.url), 'utf8');
  for (const [doc, v] of Object.entries(LEGAL)) {
    const h = read(`legal/${doc}.html`);
    assert.ok(h.includes(`Version ${v}`), `${doc} shows version ${v}`);
    assert.ok(!/legal@|mailto:/i.test(h), `${doc} shows no email address`);
    assert.ok(h.includes('href="/#contact-legal"'), `${doc} links to the contact form`);
  }
  const idx = read('index.html');
  assert.ok(!idx.includes('legal@nexpatchonline.com'));
  assert.ok(idx.includes('<option value="legal">') && idx.includes("h==='#contact-legal'"));
  const order = [...idx.matchAll(/<section class="wrap sec" id="(pub-[a-z]+)"/g)].map(m => m[1]);
  assert.ok(order.indexOf('pub-reports') === 1, 'reports right after the platform section');
  assert.ok(order.indexOf('pub-faq') === order.length - 2, 'questions just before contact');
});
