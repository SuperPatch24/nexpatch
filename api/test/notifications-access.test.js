// Only platform administrators manage notifications; everyone signed in still sees the active-notice banner.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/functions/notifications.js', import.meta.url)), 'utf8');
const html = readFileSync(fileURLToPath(new URL('../../public/index.html', import.meta.url)), 'utf8');
const block = name => { const i = src.indexOf(`app.http('${name}'`); const j = src.indexOf('app.http(', i + 1); return src.slice(i, j < 0 ? undefined : j); };

test('every notification route except the banner needs a platform administrator', () => {
  for (const r of ['noticeTemplates', 'noticeSettingsSave', 'noticeList', 'noticeSend', 'noticeResolve', 'noticeToastScript'])
    assert.match(block(r), /withUser\(platformOnly\(/, r);
  assert.doesNotMatch(block('noticeActive'), /platformOnly/);
  assert.match(src, /if \(!isPlatformAdmin\(user\)\) throw new HttpError\(403/);
});
test('the portal hides the Notifications menu from everyone but platform administrators', () => {
  assert.ok(html.includes('body:not([data-platform]) .nav a[data-view=notifications]'));
  assert.ok(html.includes("document.body.toggleAttribute('data-platform', !!SERVER.me.platformAdmin)"));
});
