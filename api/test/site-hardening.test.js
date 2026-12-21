import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const pub = f => readFileSync(new URL('../../public/' + f, import.meta.url), 'utf8');

test('website sends security headers, including a Content Security Policy', () => {
  const h = pub('_headers');
  for (const x of ['Strict-Transport-Security: max-age=31536000', "frame-ancestors 'none'", "object-src 'none'", 'https://login.microsoftonline.com', 'https://*.azurewebsites.net', 'Cross-Origin-Opener-Policy: same-origin-allow-popups'])
    assert.ok(h.includes(x), x);
  assert.match(pub('.well-known/security.txt'), /^Contact: https:\/\/nexpatchonline\.com\/#contact-legal$/m);
});

test('signed-in API answers are never cached', () => {
  const h = readFileSync(new URL('../src/lib/http.js', import.meta.url), 'utf8');
  assert.match(h, /SECURE_HEADERS = Object\.freeze\(\{ 'Cache-Control': 'no-store'/);
  assert.equal((h.match(/return secure\(json\(/g) || []).length, 3);
});

test('landing page is described for search engines', () => {
  const s = pub('index.html');
  const ld = JSON.parse(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(s)[1]);
  const faq = ld['@graph'].find(n => n['@type'] === 'FAQPage');
  assert.ok(faq && faq.mainEntity.length >= 5);
  assert.match(s, /<title>Intune third-party patching/);
  assert.match(pub('robots.txt'), /Sitemap: https:\/\/nexpatchonline\.com\/sitemap\.xml/);
  assert.doesNotMatch(pub('robots.txt'), /Disallow: \/config\.js/);
});
