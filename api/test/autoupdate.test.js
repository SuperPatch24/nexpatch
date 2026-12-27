import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanSettings, appStates, planUpdates, rebaseOptions, planCleanup, remainingRelationships, appOn, MAX_TRIES } from '../src/lib/autoupdate.js';

const NOW = Date.parse('2026-12-26T12:00:00Z'), D = 864e5;
const iso = ms => new Date(ms).toISOString();
const job = (o) => ({ rowKey: o.id || Math.random().toString(36).slice(2), appName: 'Zoom', status: 'succeeded', version: '6.0.0', operationType: 'deployment', source: 'winget', finishedAt: iso(NOW - D), ...o });

test('settings are cleaned and bounded', () => {
  const s = cleanSettings({ enabled: 'true', deadlineHours: 9999, apps: { Zoom: false, ' ': true }, cleanup: { enabled: true, keep: 0, graceDays: -5 } });
  assert.equal(s.enabled, true); assert.equal(s.deadlineHours, 336); assert.deepEqual(s.apps, { Zoom: false });
  assert.deepEqual(s.cleanup, { enabled: true, keep: 1, graceDays: 0 });
  assert.equal(cleanSettings({}).defaultOn, true);
  assert.equal(appOn(s, 'Zoom'), false); assert.equal(appOn(s, 'Chrome'), true);
});

test('appStates uses the last successful deployment and ignores removed, update-only and Store publishes', () => {
  const st = appStates([job({ version: '5.0' , finishedAt: iso(NOW - 9 * D) }), job({ version: '6.0' }), job({ status: 'running', version: '' }),
    job({ appName: 'Chrome', removedAt: iso(NOW) }), job({ appName: 'Edge', operationType: 'update' }), job({ appName: 'Teams', source: 'msstore' })]);
  assert.deepEqual(st.map(s => s.name), ['Zoom']);
  assert.equal(st[0].last.version, '6.0'); assert.equal(st[0].busy, true);
});

test('planUpdates publishes newer versions only, once, and stops after repeated failures', () => {
  const settings = cleanSettings({ enabled: true });
  const base = [job({ id: 'z' }), job({ appName: 'Chrome', version: '120.0' })];
  let p = planUpdates({ states: appStates(base), settings, latest: s => (s.name === 'Zoom' ? '6.1.0' : '120.0') });
  assert.deepEqual(p.updates.map(u => [u.name, u.from, u.to]), [['Zoom', '6.0.0', '6.1.0']]);
  assert.deepEqual(p.upToDate, ['Chrome']);
  // A newer version that fails 3 times is given up.
  const fails = Array.from({ length: MAX_TRIES }, (_, i) => job({ status: 'failed', autoUpdate: true, autoTarget: '6.1.0', finishedAt: iso(NOW - (i + 1) * D) }));
  p = planUpdates({ states: appStates([...base, ...fails]), settings, latest: () => '6.1.0', now: NOW });
  assert.equal(p.skipped.find(x => x.name === 'Zoom').reason, 'gave-up');
  // A recent failure waits before retrying.
  p = planUpdates({ states: appStates([...base, job({ status: 'failed', autoUpdate: true, autoTarget: '6.1.0', finishedAt: iso(NOW - 36e5) })]), settings, latest: () => '6.1.0', now: NOW });
  assert.equal(p.skipped.find(x => x.name === 'Zoom').reason, 'waiting-retry');
  // Already published automatically: no loop even if the version number didn't move.
  p = planUpdates({ states: appStates([...base, job({ autoUpdate: true, autoTarget: '6.1.0', version: '6.0.0', finishedAt: iso(NOW) })]), settings, latest: () => '6.1.0' });
  assert.equal(p.updates.length, 0);
  // Switched off for one app.
  p = planUpdates({ states: appStates(base), settings: cleanSettings({ enabled: true, apps: { Zoom: false } }), latest: () => '999.0' });
  assert.deepEqual(p.updates.map(u => u.name), ['Chrome']);
});

test('rebaseOptions supersedes and replaces past deadlines', () => {
  const o = rebaseOptions({ method: 'groups', updateOnly: true, supersede: false, assignments: [
    { intent: 'required', target: 'group', group: 'g', mode: 'include', start: '2026-01-01T00:00', deadline: '2026-01-02T00:00' },
    { intent: 'available', target: 'allUsers', mode: 'include', start: '2026-01-01T00:00' }] }, { now: NOW, deadlineHours: 48 });
  assert.equal(o.supersede, true); assert.equal(o.updateOnly, false); assert.equal(o.superType, 'Update');
  assert.equal(o.assignments[0].deadline, '2026-12-28T12:00'); assert.equal(o.assignments[0].start, '');
  assert.equal(o.assignments[1].deadline, '');
  assert.equal(rebaseOptions({ method: 'rings', superType: 'Replace' }).superType, 'Replace');
});

test('planCleanup keeps the newest versions and waits for the grace period', () => {
  const mk = (id, v, daysAgo, ours = true, name = 'Zoom') => ({ id, displayName: name, displayVersion: v, createdDateTime: iso(NOW - daysAgo * D), description: ours ? 'Published by NexpatchOnline' : 'manual' });
  const apps = [mk('a', '4', 60), mk('b', '5', 30), mk('c', '6', 20), mk('d', '7', 3), mk('m', '3', 90, false)];
  const isOurs = x => /NexpatchOnline/.test(x.description);
  const r = planCleanup({ name: 'Zoom', apps, isOurs, keep: 2, graceDays: 14, now: NOW });
  // keep 7 and 6; 5 was replaced by 6 (20 days ago) → remove; 4 replaced by 5 (30 days) → remove; the manual app stays.
  assert.deepEqual(r.map(x => x.app.id).sort(), ['a', 'b']);
  assert.equal(planCleanup({ name: 'Zoom', apps, isOurs, keep: 2, graceDays: 25, now: NOW }).map(x => x.app.id).join(), 'a');
  assert.equal(planCleanup({ name: 'Zoom', apps: [mk('x', '1', 99)], isOurs, keep: 1, now: NOW }).length, 0);
});

test('remainingRelationships drops only the removed app', () => {
  const rels = [{ '@odata.type': '#microsoft.graph.mobileAppSupersedence', targetType: 'child', targetId: 'old', supersedenceType: 'update' },
    { '@odata.type': '#microsoft.graph.mobileAppDependency', targetType: 'child', targetId: 'vc', dependencyType: 'autoInstall' },
    { '@odata.type': '#microsoft.graph.mobileAppSupersedence', targetType: 'parent', targetId: 'newer' }];
  assert.deepEqual(remainingRelationships(rels, 'old'), [{ '@odata.type': '#microsoft.graph.mobileAppDependency', dependencyType: 'autoInstall', targetId: 'vc' }]);
});

test('automatic update routes: admin to change, cleanup only deletes NexpatchOnline apps', () => {
  const f = readFileSync(new URL('../src/functions/autoupdate.js', import.meta.url), 'utf8');
  assert.match(f, /route: 'autoupdate', handler: withUser\([\s\S]*?\}, 'admin'\) \}\);\n\n\/\/ POST/);
  assert.match(f, /planCleanup\(\{[^}]*isOurs: isOurApp/);
  assert.match(f, /schedule: '0 7 \*\/3 \* \* \*'/);
});
