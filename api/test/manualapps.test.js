import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { STARTER, manualId, baseName, isNoise, harvest, cleanManualApp, pageLatest, coveredBy, due, stats, CATEGORIES, LICENSES } from '../src/lib/manualapps.js';

test('starter list: unique, https home pages only, no IDs or download links invented', () => {
  const ids = STARTER.map(s => manualId(s.name));
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(STARTER.length >= 60);
  for (const s of STARTER) {
    assert.match(s.homepage, /^https:\/\/[a-z0-9.-]+\.[a-z]+\/([a-z]+\/)?$/, s.name);
    assert.ok(CATEGORIES.includes(s.category), s.name); assert.ok(LICENSES[s.license], s.name);
    assert.deepEqual(Object.keys(s).sort(), ['category', 'homepage', 'license', 'name', 'vendor']);
  }
});

test('names: versions and architectures are dropped; Windows parts are noise', () => {
  assert.equal(baseName('Cisco Secure Client - AnyConnect VPN 5.1.2.42 (x64)'), 'Cisco Secure Client - AnyConnect VPN');
  assert.equal(manualId('Stata 18 v18.0.1'), manualId('Stata 18'));
  for (const n of ['Microsoft Visual C++ 2015-2022 Redistributable (x64)', 'Update for Windows 10 (KB5001716)', 'Intel(R) Management Engine Components', 'Microsoft Edge', 'NexpatchOnline Agent'])
    assert.ok(isNoise(n), n);
  assert.ok(isNoise('Some App', 'CN=1234'));
  assert.ok(!isNoise('Stata 18', 'StataCorp'));
});

test('harvest: apps the catalog doesn’t cover, counted per organization; known apps updated, not duplicated', () => {
  const catalog = [{ rowKey: 'chrome', name: 'Google Chrome', reg: 'Google Chrome' }];
  const existing = [{ rowKey: manualId('Stata'), name: 'Stata', vendor: 'StataCorp' }];
  const inv = [
    { tenantId: 't1', rows: [{ displayName: 'Google Chrome', version: '120', deviceCount: 9 }, { displayName: 'Stata 18', version: '18.0', deviceCount: 3 }, { displayName: 'Acme Ledger 4.2.1', publisher: 'Acme', version: '4.2.1', deviceCount: 2 }] },
    { tenantId: 't2', rows: [{ displayName: 'Acme Ledger 4.3', publisher: 'Acme', version: '4.3', deviceCount: 5 }, { displayName: 'Microsoft Visual C++ 2015 Redistributable', deviceCount: 50 }, { displayName: 'Ghost App', deviceCount: 0 }] }];
  const { updates, fresh } = harvest(inv, catalog, existing);
  assert.deepEqual(updates[manualId('Stata')], { orgCount: 1, deviceCount: 3, seenVersion: '18.0' });
  assert.equal(fresh.length, 1);
  assert.deepEqual(fresh[0], { id: manualId('Acme Ledger'), name: 'Acme Ledger', vendor: 'Acme', orgCount: 2, deviceCount: 7, seenVersion: '4.3' });
});

test('admin edits: https only, version sources need what they check', () => {
  assert.match(cleanManualApp({}).error, /name/);
  assert.match(cleanManualApp({ name: 'X App', homepage: 'http://x.com' }).error, /https/);
  assert.match(cleanManualApp({ name: 'X App', homepage: 'https://10.0.0.1/' }).error, /https/);
  assert.match(cleanManualApp({ name: 'X App', versionSource: 'page', versionUrl: 'https://x.com/notes' }).error, /pattern/);
  assert.match(cleanManualApp({ name: 'X App', versionSource: 'github', versionRepo: 'nope' }).error, /owner\/name/);
  const ok = cleanManualApp({ name: ' X  App ', homepage: 'https://x.com', versionSource: 'page', versionUrl: 'https://x.com/notes', versionPattern: 'Version (\\d+\\.\\d+(?:\\.\\d+)?)', category: 'Nope', license: 'free' });
  assert.equal(ok.id, 'm-x-app'); assert.equal(ok.value.name, 'X App'); assert.equal(ok.value.category, 'Other'); assert.equal(ok.value.license, 'free');
});

test('version from a vendor page; verified-source match needs name and publisher', () => {
  assert.equal(pageLatest('<h2>Release notes</h2><script>var v="9.9.9"</script><p>Version&nbsp;<b>5.12.3</b> released</p>', 'Version (\\d+(?:\\.\\d+)+)'), '5.12.3');
  assert.throws(() => pageLatest('<p>nothing</p>', 'Version (\\d+)'), /found nothing/);
  const r = [{ status: 'verified', source: 'winget', id: 'Acme.Ledger', name: 'Acme Ledger', publisher: 'Acme Inc.' }];
  assert.deepEqual(coveredBy({ name: 'Acme Ledger', vendor: 'Acme' }, r), { source: 'winget', id: 'Acme.Ledger', name: 'Acme Ledger' });
  assert.equal(coveredBy({ name: 'Acme Ledger', vendor: 'Other Corp' }, r), null);
  assert.equal(coveredBy({ name: 'Acme Ledger', vendor: 'Acme' }, [{ ...r[0], status: 'unverified' }]), null);
  assert.equal(coveredBy({ name: 'Acme Ledger Pro Max', vendor: 'Acme' }, r), null);
});

test('due and stats', () => {
  const now = Date.parse('2026-12-04T00:00:00Z');
  const rows = [{ rowKey: 'a', checkedAt: '2026-12-03T00:00:00Z' }, { rowKey: 'b' }, { rowKey: 'c', checkedAt: '2026-11-01T00:00:00Z' }, { rowKey: 'd', status: 'ignored' }];
  assert.deepEqual(due(rows, { now }).map(r => r.rowKey), ['b', 'c']);
  const s = stats([{ status: 'manual', orgCount: 2 }, { status: 'covered' }, { status: 'ignored' }, { status: 'manual', catalogId: 'x', homepageStatus: 'broken' }]);
  assert.deepEqual(s, { total: 3, manual: 2, covered: 1, onDevices: 1, packaged: 1, siteProblems: 1, ignored: 1 });
});

test('wiring: daily timer, platform roles, starter and device apps are ignored rather than deleted', () => {
  const f = readFileSync(new URL('../src/functions/manualapps.js', import.meta.url), 'utf8');
  assert.match(f, /app\.timer\('manualAppsRefresh', \{ schedule: '0 10 4 \* \* \*'/);
  assert.match(f, /canEdit\(user\)/); assert.match(f, /e\.origin !== 'admin'/);
  assert.match(readFileSync(new URL('../src/lib/store.js', import.meta.url), 'utf8'), /'ManualApps'[,\]]/);
});
