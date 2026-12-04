import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { edgeReleases, chromeLatest, classify, browserReport, EDGE_CPE, CHROME_CPE } from '../src/lib/browsers.js';

const edgeFeed = [
  { Product: 'Beta', Releases: [{ Platform: 'Windows', Architecture: 'x64', ProductVersion: '143.0.3650.10' }] },
  { Product: 'Stable', Releases: [
    { Platform: 'Windows', Architecture: 'x64', ProductVersion: '142.0.3595.53', PublishedTime: '2026-11-20T00:00:00' },
    { Platform: 'Windows', Architecture: 'x64', ProductVersion: '142.0.3595.80', PublishedTime: '2026-12-01T00:00:00' },
    { Platform: 'Windows', Architecture: 'arm64', ProductVersion: '142.0.3595.99' },
    { Platform: 'MacOS', Architecture: 'universal', ProductVersion: '142.0.3595.99' }] },
  { Product: 'Extended Stable', Releases: [{ Platform: 'Windows', Architecture: 'x64', ProductVersion: '140.0.3485.130' }] },
  { Product: 'Policy', Releases: [{ Platform: 'Any', Architecture: 'Any', ProductVersion: '142.0.3595.53' }] }];

test('Edge feed: newest Windows x64 release per channel', () => {
  const r = edgeReleases(edgeFeed);
  assert.deepEqual(r.stable, { version: '142.0.3595.80', publishedAt: '2026-12-01T00:00:00' });
  assert.equal(r.extended.version, '140.0.3485.130');
  assert.deepEqual(edgeReleases([]), { stable: null, extended: null });
  assert.equal(edgeReleases(null).stable, null);
});

test('Chrome feed: newest version, ignoring duplicates and unknown_version', () => {
  assert.equal(chromeLatest({ versions: [{ version: '142.0.7444.59' }, { version: 'unknown_version' }, { version: '142.0.7444.60' }, { version: '142.0.7444.60' }] }).version, '142.0.7444.60');
  assert.equal(chromeLatest({}), null);
});

test('classify: current, Extended Stable, missing security update, behind, outdated', () => {
  const rel = { stable: { version: '142.0.3595.80' }, extended: { version: '140.0.3485.130' } };
  assert.equal(classify('142.0.3595.80', rel).status, 'current');
  assert.equal(classify('142.0.3600.1', rel).status, 'current');
  assert.equal(classify('140.0.3485.130', rel).label, 'Current (Extended Stable)');
  assert.equal(classify('142.0.3595.53', rel).status, 'update');
  assert.equal(classify('140.0.3485.100', rel).status, 'update', 'Extended Stable, older build');
  assert.deepEqual([classify('141.0.1.2', rel).status, classify('141.0.1.2', rel).behindMajors], ['behind', 1]);
  assert.deepEqual([classify('138.0.1.2', rel).status, classify('138.0.1.2', rel).label], ['outdated', '4 versions behind']);
  assert.equal(classify('(unknown)', rel).status, 'unknown');
  assert.equal(classify('142.0.1.1', {}).status, 'unknown');
});

test('report: devices per version, share current, CVEs from the NVD cache', () => {
  const inventory = [
    { displayName: 'Microsoft Edge', version: '142.0.3595.80', deviceCount: 300 },
    { displayName: 'Microsoft Edge', version: '140.0.3485.10', deviceCount: 12 },
    { displayName: 'Microsoft Edge Update', version: '1.3.195', deviceCount: 312 },
    { displayName: 'Microsoft Edge WebView2 Runtime', version: '142.0.1', deviceCount: 312 },
    { displayName: 'Google Chrome', version: '142.0.7444.60', deviceCount: 40 },
    { displayName: 'Google Chrome', version: '139.0.1.1', deviceCount: 4 }];
  const releases = { edge: edgeReleases(edgeFeed), chrome: { stable: { version: '142.0.7444.60' }, extended: null } };
  const caches = new Map([[EDGE_CPE, { fetchedAt: '2026-12-04T00:00:00Z', cves: [{ id: 'CVE-2026-1', sev: 'HIGH', score: 8, kev: true, rules: [{ ee: '140.0.3485.50' }] }] }]]);
  const r = browserReport({ inventory, releases, caches });
  assert.equal(r.edge.devices, 312); assert.equal(r.edge.current, 300); assert.equal(r.edge.percentCurrent, 96);
  assert.deepEqual(r.edge.versions.map(v => [v.version, v.devices, v.status, v.cves]), [['142.0.3595.80', 300, 'current', 0], ['140.0.3485.10', 12, 'update', 1]]);
  assert.equal(r.edge.knownExploitedDevices, 12); assert.equal(r.edge.exposedDevices, 12);
  assert.deepEqual(r.edge.versions[1].topCves, [{ id: 'CVE-2026-1', sev: 'HIGH', kev: true }]);
  assert.equal(r.chrome.devices, 44); assert.equal(r.chrome.versions[1].status, 'outdated');
  assert.equal(r.chrome.exposedDevices, null, 'no NVD data for Chrome yet');
  assert.equal(browserReport({ inventory: [], releases }).edge.percentCurrent, null);
});

test('wiring: the CVE sync also downloads Edge and Chrome; report route is for signed-in users', () => {
  assert.match(readFileSync(new URL('../src/functions/cve.js', import.meta.url), 'utf8'), /EDGE_CPE, CHROME_CPE\]\)\]/);
  assert.match(readFileSync(new URL('../src/functions/browsers.js', import.meta.url), 'utf8'), /route: 'reports\/browsers'[\s\S]*'viewer'/);
  assert.equal(CHROME_CPE, 'google:chrome');
});

test('portal: Browsers tab in App reports, sample data in the demo, Excel export', () => {
  const h = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
  assert.match(h, /data-reptab="browsers"/); assert.match(h, /data-reppanel="browsers"/);
  assert.match(h, /api\('\/reports\/browsers'\)/); assert.match(h, /REP\.browsers=\{head:\['Browser','Version'/);
  assert.match(h, /if\(b\.dataset\.reptab==='browsers'\) loadBrowsers\(\)/);
});
