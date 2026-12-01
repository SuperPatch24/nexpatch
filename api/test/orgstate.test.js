import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPatch, toRow, fromRow, STATE_KEYS, MAX_BYTES } from '../src/lib/orgstate.js';

test('object settings merge per sub-key, so two admins changing different apps both win', () => {
  let auto = applyPatch('auto', undefined, { replace: { chrome: true } });
  auto = applyPatch('auto', auto, { set: { zoom: true } });            // admin A
  auto = applyPatch('auto', auto, { set: { acrobat: false }, del: ['chrome'] });   // admin B
  assert.deepEqual(auto, { zoom: true, acrobat: false });
});

test('list settings merge by id; new deployments go first, new catalog apps last', () => {
  let apps = applyPatch('apps', [], { replace: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
  apps = applyPatch('apps', apps, { set: { c: { id: 'c', name: 'C' }, a: { id: 'a', name: 'A2' } }, del: ['b'] });
  assert.deepEqual(apps.map(x => x.id + x.name), ['aA2', 'cC']);
  let d = applyPatch('deployments', [{ id: 1 }], { set: { 2: { id: 2 } } });
  assert.deepEqual(d.map(x => x.id), [2, 1]);
  d = applyPatch('deployments', Array.from({ length: 300 }, (_, i) => ({ id: i })), { set: { new: { id: 'new' } } });
  assert.equal(d.length, STATE_KEYS.deployments.max); assert.equal(d[0].id, 'new');
});

test('wrong shapes and unknown settings are refused', () => {
  assert.throws(() => applyPatch('nope', {}, {}), /Unknown setting/);
  assert.throws(() => applyPatch('apps', [], { replace: {} }), /wrong shape/);
  assert.throws(() => applyPatch('auto', {}, { replace: [] }), /wrong shape/);
});

test('large values are split across properties and read back', () => {
  const apps = Array.from({ length: 900 }, (_, i) => ({ id: 'app' + i, name: 'Application ' + i, notes: 'é'.repeat(120) }));
  const row = toRow(apps);
  assert.ok(row.chunks > 3);
  for (let i = 0; i < row.chunks; i++) assert.ok(row['c' + i].length <= 30000);
  assert.deepEqual(fromRow(row), apps);
  assert.throws(() => toRow('x'.repeat(MAX_BYTES + 10)), /too large/);
  assert.equal(fromRow(undefined), undefined);
});
