import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkPublishing, checkPackaging, checkAgent, checkBackups, checkBilling, runChecks, logLines, worst, publicStatusOf } from '../src/lib/health.js';

const now = Date.parse('2026-12-01T12:00:00Z'), hAgo = h => new Date(now - h * 36e5).toISOString();

test('publishing: mostly failing or stuck is degraded', () => {
  assert.equal(checkPublishing([{ status: 'succeeded', updatedAt: hAgo(1) }], now).status, 'ok');
  assert.equal(checkPublishing([{ status: 'failed', updatedAt: hAgo(1) }, { status: 'failed', updatedAt: hAgo(2) }, { status: 'succeeded', updatedAt: hAgo(1) }], now).status, 'warn');
  assert.equal(checkPublishing([{ status: 'failed', updatedAt: hAgo(5) }, { status: 'failed', updatedAt: hAgo(5) }, { status: 'failed', updatedAt: hAgo(5) }], now).status, 'ok', 'older than 3 h');
  assert.match(checkPublishing([{ status: 'running', timestamp: hAgo(3) }], now).detail, /running for more than 2 hours/);
});

test('packaging, agent, backups and billing', () => {
  assert.equal(checkPackaging([{ status: 'queued', updatedAt: hAgo(2) }], now).status, 'warn');
  assert.equal(checkPackaging([{ status: 'queued', updatedAt: hAgo(0.2) }, { status: 'retry-required', updatedAt: hAgo(30) }], now).status, 'ok');
  assert.equal(checkAgent([], now).status, 'ok');
  // One or two organizations whose devices are off: warn operators, keep the status page Operational.
  const few = checkAgent([[{ lastSeenAt: hAgo(9) }]], now);
  assert.deepEqual([few.status, publicStatusOf(few)], ['warn', 'ok']);
  assert.equal(publicStatusOf(checkAgent([[{ lastSeenAt: hAgo(1) }], [{ lastSeenAt: hAgo(9) }]], now)), 'ok');
  // Devices quiet for over a week don't count at all.
  assert.equal(checkAgent([[{ lastSeenAt: hAgo(24 * 8) }]], now).status, 'ok');
  // Enough organizations: all quiet is an outage, half quiet is degraded, a few quiet stays Operational.
  const orgs = (quiet, total) => Array.from({ length: total }, (_, i) => [{ lastSeenAt: hAgo(i < quiet ? 9 : 1) }]);
  assert.deepEqual([checkAgent(orgs(3, 3), now).status, publicStatusOf(checkAgent(orgs(3, 3), now))], ['fail', 'fail']);
  assert.equal(publicStatusOf(checkAgent(orgs(2, 4), now)), 'warn');
  assert.deepEqual([checkAgent(orgs(1, 4), now).status, publicStatusOf(checkAgent(orgs(1, 4), now))], ['warn', 'ok']);
  assert.equal(checkAgent([[{ status: 'revoked', lastSeenAt: hAgo(1) }, { lastSeenAt: hAgo(9) }]], now).status, 'warn', 'revoked devices never count as reporting');
  assert.equal(checkAgent([[{ status: 'revoked', lastSeenAt: hAgo(99) }]], now).status, 'ok');
  assert.equal(checkBackups(null, now).status, 'warn');
  assert.equal(checkBackups({ day: '2026-12-01', finishedAt: hAgo(3), rows: 5 }, now).status, 'ok');
  assert.equal(checkBackups({ day: '2026-11-29', finishedAt: hAgo(40) }, now).status, 'fail');
  assert.equal(checkBilling([{ ok: false, at: hAgo(2), detail: 'x' }], now).status, 'warn');
  assert.equal(checkBilling(Array.from({ length: 6 }, () => ({ ok: false, at: hAgo(1) })), now).status, 'fail');
  assert.equal(worst(['ok', 'warn', 'ok']), 'warn'); assert.equal(worst(['warn', 'fail']), 'fail');
});

test('a failing data source fails only its own check, and the log lines say so', async () => {
  const src = { ping: async () => ({}), publishJobs: async () => [], packagingJobs: async () => { throw new Error('boom'); },
    agentDevices: async () => [], latestBackup: async () => null, billingEvents: async () => [] };
  const checks = await runChecks(src, now);
  assert.deepEqual(checks.map(c => `${c.id}:${c.status}`), ['api:ok', 'publishing:ok', 'packaging:fail', 'agent:ok', 'backups:warn', 'billing:ok']);
  const lines = logLines(checks);
  assert.match(lines[0], /^NXHEALTH RUN api=ok publishing=ok packaging=fail/);
  assert.ok(lines.includes('NXHEALTH FAIL packaging: Check failed: boom'));
  assert.ok(lines.some(l => l.startsWith('NXHEALTH WARN backups:')));
});
