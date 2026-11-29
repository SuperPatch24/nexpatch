import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseExtensionId, cleanConfig, plan, nextHistory, packageFiles, installScript, uninstallScript, detectionScript, appBody, STORES } from '../src/lib/browserext.js';
import { zip } from '../src/lib/intunewin.js';

const UBO = 'ddkjiahejlhfcafbddmgiahcphecmpfh';
const EDGE = 'odfafepnkmbhccpbejgmiehpchacaeak';

test('extension IDs come from an ID or a store link', () => {
  assert.equal(parseExtensionId(UBO), UBO);
  assert.equal(parseExtensionId(' ' + UBO.toUpperCase() + ' '), UBO);
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/ublock-origin-lite/${UBO}`), UBO);
  assert.equal(parseExtensionId(`https://chromewebstore.google.com/detail/ublock-origin-lite/${UBO}?hl=en`), UBO);
  assert.equal(parseExtensionId(`https://microsoftedge.microsoft.com/addons/detail/ublock-origin/${EDGE}`), EDGE);
  assert.equal(parseExtensionId('abcdefghijklmnopqrstuvwxyzabcdef'), '');   // q-z are not valid
  assert.equal(parseExtensionId('short'), '');
  assert.equal(parseExtensionId(`${UBO}x`), '');
});

test('the wizard config is checked', () => {
  const ok = cleanConfig({ name: 'uBlock', mode: 'force', targets: [{ browser: 'chrome', id: UBO }, { browser: 'edge', id: EDGE, store: 'edge' }] });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.targets, [{ browser: 'chrome', id: UBO, store: 'chrome' }, { browser: 'edge', id: EDGE, store: 'edge' }]);
  // Chrome always uses the Chrome Web Store; Edge may use either store.
  assert.equal(cleanConfig({ name: 'x', mode: 'allow', targets: [{ browser: 'chrome', id: UBO, store: 'edge' }] }).targets[0].store, 'chrome');
  assert.equal(cleanConfig({ name: 'x', mode: 'allow', targets: [{ browser: 'edge', id: UBO, store: 'chrome' }] }).targets[0].store, 'chrome');
  assert.match(cleanConfig({ mode: 'force', targets: [{ browser: 'chrome', id: UBO }] }).errors.join(), /name/);
  assert.match(cleanConfig({ name: 'x', targets: [{ browser: 'chrome', id: UBO }] }).errors.join(), /install it for everyone/);
  assert.match(cleanConfig({ name: 'x', mode: 'force', targets: [] }).errors.join(), /Chrome, Microsoft Edge or both/);
  assert.match(cleanConfig({ name: 'x', mode: 'force', targets: [{ browser: 'firefox', id: UBO }] }).errors.join(), /Chrome, Microsoft Edge or both/);
  assert.match(cleanConfig({ name: 'x', mode: 'force', targets: [{ browser: 'edge', id: 'nope' }] }).errors.join(), /Microsoft Edge: enter the extension ID/);
  assert.match(cleanConfig({ name: 'x', mode: 'force', targets: [{ browser: 'edge', id: UBO }, { browser: 'edge', id: EDGE }] }).errors.join(), /twice/);
  assert.equal(cleanConfig({ name: 'a\r\nb', mode: 'force', targets: [{ browser: 'chrome', id: UBO }] }).name, 'a b');
});

test('plan: force entries use the right store, and later revisions clean up what they no longer deploy', () => {
  const first = { mode: 'force', targets: [{ browser: 'chrome', id: UBO, store: 'chrome' }, { browser: 'edge', id: UBO, store: 'chrome' }] };
  const p1 = plan(first);
  assert.deepEqual(p1.ensure.map(e => e.value), [`${UBO};${STORES.chrome.updateUrl}`, `${UBO};${STORES.chrome.updateUrl}`]);
  assert.deepEqual([p1.removeAllow, p1.removeForce], [[], []]);
  const h1 = nextHistory(first);
  assert.deepEqual(h1, { everTargets: [`chrome|${UBO}`, `edge|${UBO}`], everForced: [`chrome|${UBO}`, `edge|${UBO}`] });

  // Revision 2: Edge only, from Edge Add-ons, and only allowed.
  const second = { mode: 'allow', targets: [{ browser: 'edge', id: EDGE, store: 'edge' }], ...h1 };
  const p2 = plan(second);
  assert.equal(p2.ensure[0].value, '');
  assert.deepEqual(p2.removeAllow, [{ browser: 'chrome', id: UBO }, { browser: 'edge', id: UBO }]);
  assert.deepEqual(p2.removeForce, [{ browser: 'chrome', id: UBO }, { browser: 'edge', id: UBO }]);
  assert.deepEqual(p2.uninstallForce, [{ browser: 'chrome', id: UBO }, { browser: 'edge', id: UBO }]);   // allow mode never force-listed EDGE
  assert.deepEqual(p2.uninstallAllow, [{ browser: 'edge', id: EDGE }, { browser: 'chrome', id: UBO }, { browser: 'edge', id: UBO }]);

  // Force -> allow for the same extension removes only its force entry.
  const p3 = plan({ mode: 'allow', targets: [{ browser: 'chrome', id: UBO, store: 'chrome' }], everTargets: [`chrome|${UBO}`], everForced: [`chrome|${UBO}`] });
  assert.deepEqual([p3.removeAllow, p3.removeForce], [[], [{ browser: 'chrome', id: UBO }]]);
});

const rec = { rowKey: 'a1b2c3d4e5f6', name: 'uBlock Origin Lite — “ad” blocker', mode: 'force', revision: 3,
  targets: [{ browser: 'chrome', id: UBO, store: 'chrome' }, { browser: 'edge', id: EDGE, store: 'edge' }], everTargets: [], everForced: [] };

test('the package has the four files the brief asks for, and the cmd files call the ps1 files', () => {
  const files = packageFiles(rec);
  assert.deepEqual(Object.keys(files).sort(), ['install.cmd', 'install.ps1', 'uninstall.cmd', 'uninstall.ps1']);
  assert.match(files['install.cmd'], /-ExecutionPolicy Bypass -File "%~dp0install\.ps1"/);
  assert.match(files['uninstall.cmd'], /-File "%~dp0uninstall\.ps1"/);
  assert.match(files['install.cmd'], /Sysnative/);
  assert.match(files['install.cmd'], /exit \/b %ERRORLEVEL%/);
  for (const [name, text] of Object.entries(files)) {
    assert.ok(!/[^\r]\n/.test(text), `${name} uses CRLF line endings`);
    assert.ok(/^[\x09\x0A\x0D\x20-\x7E]*$/.test(text), `${name} is plain ASCII`);
  }
  assert.ok(zip(files).length > 1000);
});

test('install adds to the allow list and, for force install, the force list of each chosen browser', () => {
  const s = installScript(rec);
  assert.match(s, /Key = 'SOFTWARE\\Policies\\Google\\Chrome'; Id = 'ddkjiahejlhfcafbddmgiahcphecmpfh'; Force = 'ddkjiahejlhfcafbddmgiahcphecmpfh;https:\/\/clients2\.google\.com\/service\/update2\/crx'/);
  assert.match(s, /Key = 'SOFTWARE\\Policies\\Microsoft\\Edge'; Id = 'odfafepnkmbhccpbejgmiehpchacaeak'; Force = 'odfafepnkmbhccpbejgmiehpchacaeak;https:\/\/edge\.microsoft\.com\/extensionwebstorebase\/v1\/crx'/);
  assert.match(s, /\\ExtensionInstallAllowlist'\) \$x\.Id \$x\.Id/);
  assert.match(s, /\$Mode -eq 'force'[\s\S]*ExtensionInstallForcelist/);
  assert.match(s, /\$Revision = '3'/);
  assert.match(s, /# NexpatchOnline browser extension: uBlock Origin Lite \? \?ad\? blocker/);
  assert.ok(!/\[Microsoft\.Win32|\[System\.|Add-Type|New-Object/.test(s), 'no .NET calls, so it runs in Constrained Language Mode');
  // The allow-mode script never writes a force entry.
  const allow = installScript({ ...rec, mode: 'allow' });
  assert.match(allow, /\$Mode = 'allow'/);
  assert.match(allow, /Force = ''/);
});

test('uninstall removes the entries and renumbers the list; detection checks every list and the revision', () => {
  const u = uninstallScript(rec);
  assert.match(u, /Remove-ListEntry \('HKLM:\\' \+ \$x\.Key \+ '\\ExtensionInstallForcelist'\)/);
  assert.match(u, /Remove-ListEntry \('HKLM:\\' \+ \$x\.Key \+ '\\ExtensionInstallAllowlist'\)/);
  assert.match(u, /numbered again from 1/);
  assert.ok(!/Add-ListEntry \(/.test(u.split('function Remove-ListEntry')[1]));
  const d = detectionScript(rec);
  assert.match(d, /Write-Output "Installed \(revision \$Revision\)"/);
  assert.match(d, /exit 1/);
  const body = appBody(rec);
  assert.equal(body.setupFilePath, 'install.cmd');
  assert.equal(body.installCommandLine, 'install.cmd');
  assert.equal(body.uninstallCommandLine, 'uninstall.cmd');
  assert.equal(body.installExperience.runAsAccount, 'system');
  assert.equal(body.displayVersion, '1.3');
  assert.equal(body.detectionRules[0].runAs32Bit, false);
  assert.equal(Buffer.from(body.detectionRules[0].scriptContent, 'base64').toString('utf8'), d);
});

test('PowerShell quoting cannot be broken by a name', () => {
  const s = installScript({ ...rec, name: "It's \n$(evil)" });
  assert.match(s, /^# NexpatchOnline browser extension: It's \r?\n?/m);
  // The name only appears in comments; every comment line starts with '#'.
  for (const line of s.split('\r\n').filter(l => l.includes('evil'))) assert.match(line, /^#/);
});
