import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gateDecision, nextRing, cleanWindow, inWindow, nextWindowStart, cleanAlerts, webhookProblem, maskAlerts, chatBody, weeklyNumbers, weeklyEmail, cleanRollout } from '../src/lib/rollouts.js';
import { cleanSettings, appStates, planUpdates, rebaseOptions } from '../src/lib/autoupdate.js';
import { WRAPPER, DETECT_RANGE } from '../src/lib/templates.js';

const H = 36e5, D = 24 * H;
const rules = cleanRollout({});

test('safe rollout gate: proceed, pause on too many failures, wait for results, move on after a quiet wait', () => {
  assert.equal(gateDecision({ installed: 9, failed: 1 }, rules).action, 'proceed');           // 10% is the limit, not over it
  const p = gateDecision({ installed: 7, failed: 3 }, rules);
  assert.equal(p.action, 'pause'); assert.match(p.reason, /3 of 10 installs failed \(30%\)/);
  assert.equal(gateDecision({ installed: 0, pending: 4 }, rules).action, 'wait');
  assert.equal(gateDecision({ installed: 0, pending: 4 }, rules, { waitedMs: 49 * H }).action, 'proceed');
  assert.equal(gateDecision({ installed: 0, failed: 1 }, rules, { waitedMs: 99 * H }).action, 'pause');
  assert.equal(gateDecision({ installed: 2, failed: 0 }, cleanRollout({ minInstalled: 5 })).action, 'wait');
});

test('nextRing waits for the ring start and for the maintenance window', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');   // a Monday, noon
  const rings = [{ index: 0, added: true, startAt: '2026-12-27T00:00:00Z' }, { index: 1, added: false, startAt: '2026-12-28T10:00:00Z' }, { index: 2, added: false, startAt: '2027-01-01T00:00:00Z' }];
  assert.equal(nextRing(rings, now).index, 1);
  assert.equal(nextRing(rings, Date.parse('2026-12-28T09:00:00Z')), null);
  const nights = cleanWindow({ enabled: true, days: [1, 2, 3, 4, 5], start: '22:00', end: '05:00' });
  assert.equal(nextRing(rings, now, nights), null);
  assert.equal(nextRing(rings, Date.parse('2026-12-28T23:00:00Z'), nights).index, 1);
});

test('maintenance windows cross midnight and find the next opening', () => {
  const w = cleanWindow({ enabled: true, days: [1], start: '22:00', end: '05:00' });   // Monday night
  assert.equal(inWindow(Date.parse('2026-12-28T23:30:00Z'), w), true);                  // Monday 23:30
  assert.equal(inWindow(Date.parse('2026-12-29T04:00:00Z'), w), true);                  // Tuesday 04:00, still Monday's window
  assert.equal(inWindow(Date.parse('2026-12-29T06:00:00Z'), w), false);
  assert.equal(new Date(nextWindowStart(Date.parse('2026-12-29T06:00:00Z'), w)).toISOString(), '2027-01-04T22:00:00.000Z');
  assert.equal(nextWindowStart(123, { enabled: false }), 123);
  assert.deepEqual(cleanWindow({ days: [9, 'x'], start: '25:00' }).days, [1, 2, 3, 4, 5]);
});

test('automatic updates use the window, skip held versions and wait for approval', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const w = cleanWindow({ enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '05:00' });
  const g = rebaseOptions({ method: 'groups', assignments: [{ intent: 'required', mode: 'include', target: 'group', deadline: 'x' }] }, { now, deadlineHours: 24, window: w });
  assert.equal(g.assignments[0].start, '2026-12-28T22:00');
  assert.equal(g.assignments[0].deadline, '2026-12-29T22:00');
  const r = rebaseOptions({ method: 'rings', rollback: { to: '1' }, pinVersion: '1', gated: true }, { now, window: w });
  assert.equal(r.ringStart, '2026-12-28T22:00:00.000Z'); assert.equal(r.rollback, undefined); assert.equal(r.pinVersion, undefined);

  const jobs = [{ rowKey: 'a', appName: 'Zoom', status: 'succeeded', version: '6.0', finishedAt: new Date(now - D).toISOString() }];
  let p = planUpdates({ states: appStates(jobs), settings: cleanSettings({ enabled: true, holds: { Zoom: { skip: '6.1' } } }), latest: () => '6.1' });
  assert.equal(p.skipped[0].reason, 'held');
  p = planUpdates({ states: appStates(jobs), settings: cleanSettings({ enabled: true, holds: { Zoom: { skip: '6.1' } } }), latest: () => '6.2' });
  assert.equal(p.updates[0].to, '6.2');                                               // a newer fix gets through
  p = planUpdates({ states: appStates(jobs), settings: cleanSettings({ enabled: true, approval: true }), latest: () => '6.2', approvals: { 'Zoom|6.2': 'pending' } });
  assert.equal(p.skipped[0].reason, 'awaiting-approval');
  p = planUpdates({ states: appStates(jobs), settings: cleanSettings({ enabled: true, approval: true }), latest: () => '6.2', approvals: { 'Zoom|6.2': 'skipped' } });
  assert.equal(p.skipped[0].reason, 'skipped-version');
});

test('alert channels: only Teams and Slack webhooks, masked when shown', () => {
  assert.equal(webhookProblem('https://contoso.webhook.office.com/webhookb2/abc'), '');
  assert.equal(webhookProblem('https://prod-12.westus.logic.azure.com/workflows/x'), '');
  assert.equal(webhookProblem('https://hooks.slack.com/services/T/B/X'), '');
  assert.match(webhookProblem('http://hooks.slack.com/x'), /https/);
  assert.match(webhookProblem('https://evil.example/hook'), /Teams/);
  assert.match(webhookProblem('https://169.254.169.254/'), /Teams/);
  const { settings, errors } = cleanAlerts({ webhooks: [{ url: 'https://hooks.slack.com/services/T/B/SECRET1' }, { url: 'https://x.test' }], events: { kev: false }, extraEmails: 'a@b.co, nope' });
  assert.equal(settings.webhooks.length, 1); assert.equal(settings.webhooks[0].type, 'slack'); assert.equal(errors.length, 1);
  assert.equal(settings.events.kev, false); assert.equal(settings.events.publishFailed, true); assert.equal(settings.extraEmails, 'a@b.co');
  const m = maskAlerts(settings);
  assert.ok(!JSON.stringify(m).includes('SECRET1'.slice(0, 4) + 'X')); assert.equal(m.webhooks[0].keep, 1); assert.match(m.webhooks[0].url, /^…/);
  // A masked address sent back keeps the stored one.
  assert.equal(cleanAlerts({ webhooks: [{ keep: 1, url: '…' }] }, { keepUrls: ['https://hooks.slack.com/services/T/B/SECRET1'] }).settings.webhooks[0].url, 'https://hooks.slack.com/services/T/B/SECRET1');
});

test('chat messages for Teams (adaptive card) and Slack (blocks)', () => {
  const t = chatBody('teams', { title: 'T', text: 'x', link: 'https://nexpatchonline.com', facts: [['A', 1]] });
  assert.equal(t.attachments[0].contentType, 'application/vnd.microsoft.card.adaptive');
  assert.equal(t.attachments[0].content.actions[0].url, 'https://nexpatchonline.com');
  const s = chatBody('slack', { title: 'T', text: 'x', facts: [['A', 1]] });
  assert.match(s.text, /\*T\*/); assert.equal(s.blocks[1].fields[0].text, '*A*\n1');
});

test('weekly report numbers and email', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  const jobs = [{ appName: 'Zoom', version: '6.3', status: 'succeeded', autoUpdate: true, finishedAt: new Date(now - D).toISOString() },
    { appName: 'Chrome', status: 'failed', finishedAt: new Date(now - 2 * D).toISOString() }, { appName: 'Old', status: 'succeeded', finishedAt: new Date(now - 30 * D).toISOString() }];
  const n = weeklyNumbers({ jobs, installReports: [{ installed: 90, failed: 10 }], vuln: { knownExploited: 2, cves: { CRITICAL: 3 } }, now });
  assert.deepEqual([n.published, n.automatic, n.failed, n.installRate, n.knownExploited], [1, 1, 1, 90, 2]);
  const e = weeklyEmail('Contoso <b>', n, 'https://nexpatchonline.com/#reports');
  assert.match(e.subject, /Contoso <b>: your week in patching — 1 update, 1 failed/);
  assert.ok(e.html.includes('Contoso &lt;b&gt;')); assert.ok(!e.html.includes('Contoso <b>'));
});

test('rollback installs a pinned version and detects the range below the bad version', () => {
  assert.match(WRAPPER, /if \(\$PinVersion\) \{ \$pin = @\('--version', \$PinVersion, '--force'\) \}/);
  assert.match(DETECT_RANGE, /\[version\]\$a -ge \[version\]\$b -and \[version\]\$a -lt \[version\]\$c/);
  const pub = readFileSync(new URL('../src/lib/publisher.js', import.meta.url), 'utf8');
  assert.match(pub, /if \(o\.gated && out\.length > 1\) out = out\.slice\(0, 1\);/);
  assert.match(pub, /export async function assignToApp/);
});

test('new routes: changing things needs an admin', () => {
  const r = readFileSync(new URL('../src/functions/rollouts.js', import.meta.url), 'utf8');
  for (const route of ['rollouts/{id}', 'autoupdate/rollback', 'autoupdate/hold']) assert.match(r, new RegExp(`route: '${route.replace(/[{}/]/g, m => '\\' + m)}'[\\s\\S]*?\\}, 'admin'\\) \\}\\);`), route);
  const a = readFileSync(new URL('../src/functions/alerts.js', import.meta.url), 'utf8');
  assert.match(a, /route: 'alerts', handler: withUser\(async \(req[\s\S]*?\}, 'admin'\) \}\);/);
  assert.match(a, /route: 'alerts\/test'[\s\S]*?rateLimit\('alertTest'/);
  const u = readFileSync(new URL('../src/functions/autoupdate.js', import.meta.url), 'utf8');
  assert.match(u, /route: 'autoupdate\/approvals\/\{id\}'[\s\S]*?\}, 'admin'\) \}\);/);
});
