import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FEATURES, PRODUCT_FEATURES, featureFields, featureMap, featureOn } from '../src/lib/tenantsettings.js';

const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');

test('Patching, App packaging, App Control and Automation can each be granted or revoked', () => {
  for (const k of ['apps', 'packaging', 'appControl', 'automation']) assert.ok(FEATURES[k], k);
  assert.deepEqual(PRODUCT_FEATURES.slice(0, 4), ['apps', 'packaging', 'appControl', 'automation']);
});
test('only the switches that are sent change; unknown or non-boolean values are ignored', () => {
  assert.deepEqual(featureFields({ appControl: false }), { feat_appControl: 'off' });
  assert.deepEqual(featureFields({ automation: true, nope: false, apps: 'yes' }), { feat_automation: 'on' });
  assert.deepEqual(featureFields(undefined), {});
});
test('a company keeps everything unless something is switched off', () => {
  assert.equal(Object.values(featureMap({})).every(Boolean), true);
  const m = featureMap({ feat_appControl: 'off', feat_apps: 'on' });
  assert.equal(m.appControl, false); assert.equal(m.apps, true); assert.equal(featureOn({ feat_automation: 'off' }, 'automation'), false);
});
test('wiring: apps are gated on publish, sync and the nightly job; the Admin Center has the Company access tab; /me tells the app what is off', () => {
  assert.match(read('../src/functions/publish.js'), /source === 'package' \? 'packaging' : 'apps'/);
  assert.match(read('../src/functions/packaging.js'), /needPackaging\(user\.tenantId\)/);
  assert.match(read('../src/functions/requests.js'), /featureOn\(await getTenant\(user\.tenantId\),'packaging'\)/);
  assert.match(read('../src/functions/agent.js'), /anyFeatureOn\(t, 'apps', 'appControl'\)/);
  assert.match(read('../src/functions/inventory.js'), /featureOn\(t, 'apps'\)/);
  assert.match(read('../src/functions/nightlySync.js'), /featureOn\(x, 'apps'\)/);
  const p = read('../src/functions/platform.js');
  assert.match(p, /platform\/tenants\/\{id\}\/features/); assert.match(p, /serviceFeatureFields\(sv\)/);
  assert.doesNotMatch(p, /fields\['feat_' \+ k\] = b\.features/, 'saving org settings must not re-enable switches it was not sent');
  assert.match(read('../src/functions/me.js'), /features: t \? \{ \.\.\.featureMap\(t\)/);
  const a = read('../../public/admin/index.html');
  assert.match(a, /data-tab="access"/); assert.match(a, /id="tab-access"/);
  assert.match(read('../../public/index.html'), /body\[data-off~=appControl\]/);
});

test('portal: App packaging has its own page and menu item, hidden when the service is off', () => {
  const h = read('../../public/index.html');
  assert.match(h, /id="view-packaging"/); assert.match(h, /<a href="#packaging" data-view="packaging">App packaging<\/a>/);
  assert.match(h, /const VIEWS=\[[^\]]*'packaging'/);
  assert.match(h, /body\[data-off~=packaging\] \.nav a\[data-view=packaging\]/);
  assert.match(h, /body\[data-off~=apps\]\[data-off~=appControl\] \.nav a\[data-view=agent\]/);
  assert.ok(!/<details class="panel" id="catalogPackaging"/.test(h), 'packaging is no longer folded into the catalog');
  for (const p of ['planReq', 'planDlg']) for (const k of ['Patch', 'Pkg', 'AC']) assert.ok(h.includes(`id="${p}${k}"`), p + k);
  assert.ok(h.includes('id="estPatch"') && h.includes('id="estAC"') && !h.includes('id="estPkg"'), 'App packaging is quoted, not on the public estimator');
});
test('landing: one closing call to action; browser extension internals are not shown', () => {
  const h = read('../../public/index.html');
  assert.ok(!h.includes('Start with this month’s Patch Tuesday'));
  assert.ok(!/ExtensionInstallForcelist|install\.ps1/.test(h));
  assert.ok(!/ExtensionInstallForcelist|install\.ps1/.test(read('../../public/docs/company-admin/index.html')));
});
