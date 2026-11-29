import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cleanReport, agentInventory, mergeInventory } from '../src/lib/deviceagent.js';

test('reports keep up to 40 recent log lines, cleaned', () => {
  const lines = Array.from({ length: 45 }, (_, i) => ({ at: '2026-11-28T12:00:00Z', level: i === 44 ? 'error' : 'nonsense', msg: 'line ' + i + '\u0007', detail: 'x'.repeat(400) }));
  const r = cleanReport({ kind: 'heartbeat', agent: { version: '1.1.0', recentLog: [...lines, { msg: '' }] } });
  assert.equal(r.agent.recentLog.length, 39);   // last 40 sent, the empty one dropped
  assert.equal(r.agent.recentLog.at(-1).level, 'error'); assert.equal(r.agent.recentLog[0].level, 'info');
  assert.equal(r.agent.recentLog[0].msg, 'line 6'); assert.equal(r.agent.recentLog[0].detail.length, 300);
  assert.deepEqual(cleanReport({ agent: {} }).agent.recentLog, []);
});

test('agent inventory counts each device once and skips revoked or stale devices', () => {
  const now = Date.parse('2026-11-28T12:00:00Z'), recent = '2026-11-28T10:00:00Z';
  const rows = [
    { status: 'active', lastFullAt: recent, apps: [{ name: 'Google Chrome', version: '131.0.1', publisher: 'Google LLC' }, { name: 'Google Chrome', version: '131.0.1' }, { name: '7-Zip 24.08 (x64)', version: '24.08' }] },
    { status: 'active', lastFullAt: recent, apps: [{ name: 'Google Chrome', version: '131.0.1' }] },
    { status: 'revoked', lastFullAt: recent, apps: [{ name: 'Google Chrome', version: '131.0.1' }] },
    { status: 'active', lastFullAt: '2026-11-01T00:00:00Z', apps: [{ name: 'Old App', version: '1' }] },
    { status: 'active', lastFullAt: null, apps: [] }];
  const a = agentInventory(rows, { now });
  assert.equal(a.devices, 2);
  assert.deepEqual(a.apps.find(x => x.displayName === 'Google Chrome'), { displayName: 'Google Chrome', publisher: 'Google LLC', version: '131.0.1', deviceCount: 2 });
  assert.equal(a.apps.length, 2);
});

test('merge uses the higher count per app and version, and adds apps Intune has not discovered yet', () => {
  const intune = [{ displayName: 'Google Chrome', publisher: '', version: '131.0.1', deviceCount: 5 }, { displayName: 'Zoom Workplace', publisher: 'Zoom', version: '6.2', deviceCount: 3 }];
  const agent = [{ displayName: 'google chrome', publisher: 'Google LLC', version: '131.0.1', deviceCount: 7 }, { displayName: '7-Zip 24.08 (x64)', publisher: 'Igor Pavlov', version: '24.08', deviceCount: 2 }];
  const m = mergeInventory(intune, agent), by = n => m.find(x => x.displayName.toLowerCase() === n.toLowerCase());
  assert.equal(m.length, 3);
  assert.deepEqual([by('Google Chrome').deviceCount, by('Google Chrome').source, by('Google Chrome').publisher], [7, 'both', 'Google LLC']);
  assert.deepEqual([by('Zoom Workplace').deviceCount, by('Zoom Workplace').source], [3, 'intune']);
  assert.deepEqual([by('7-Zip 24.08 (x64)').deviceCount, by('7-Zip 24.08 (x64)').source], [2, 'agent']);
});

test('wiring: inventory routes include the agent, and the release matches agent 1.1.0', () => {
  const inv = readFileSync(new URL('../src/functions/inventory.js', import.meta.url), 'utf8');
  assert.equal((inv.match(/await combinedInventory\(user\.tenantId\)/g) || []).length, 2);
  const rel = readFileSync(new URL('../src/lib/agentrelease.js', import.meta.url), 'utf8');
  assert.match(rel, /version: '1\.2\.0'/);
  assert.match(readFileSync(new URL('../../agent/main.go', import.meta.url), 'utf8'), /AgentVersion = "1\.2\.0"/);
});
