import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { eolFindings, RULES } from '../src/lib/eol.js';
import { cleanSla, trackExposures, slaState, fixStats, tierOf } from '../src/lib/sla.js';
import { cleanTickets, maskTickets, serviceNowRequest, jiraRequest, ticketRef, instanceProblem } from '../src/lib/tickets.js';
import { complianceReport, monthRange, patchLevel } from '../src/lib/compliance.js';
import { MAC_APPS, macScript, INSTALLOMATOR, macApp } from '../src/lib/maccatalog.js';
import { REMOVE_APP, DETECT_ABSENT } from '../src/lib/templates.js';
import { BUNDLES, bundleStatus } from '../src/lib/bundles.js';

const NOW = Date.parse('2026-12-27T12:00:00Z'), D = 864e5;
const cyc = (cycle, eol, releaseDate = '2020-01-01') => ({ cycle, eol, releaseDate });
const cycles = new Map([
  ['python', [cyc('3.13', '2029-10-31', '2024-10-07'), cyc('3.8', '2024-10-07', '2019-10-14'), cyc('2.7', '2020-01-01', '2010-07-03'), cyc('3.12', '2028-10-31', '2023-10-02')]],
  ['oracle-jdk', [cyc('21', '2028-09-30', '2023-09-19'), cyc('8', '2022-03-31', '2014-03-18')]],
  ['dotnet', [cyc('8', '2026-11-10', '2023-11-14'), cyc('9', '2027-05-12', '2024-11-12'), cyc('6', '2024-11-12', '2021-11-08'), cyc('3.1', '2022-12-13', '2019-12-03')]],
  ['mssqlserver', [cyc('13.0-sp2', '2022-10-11'), cyc('13.0-sp3', '2026-07-14')]],
  ['nodejs', [cyc('22', '2027-04-30', '2024-04-24'), cyc('18', '2025-04-30', '2022-04-19')]]
]);

test('end-of-life finder matches installed apps to verified release cycles only', () => {
  const inv = [
    { displayName: 'Python 3.8.10 (64-bit)', version: '3.8.10150.0', deviceCount: 12 }, { displayName: 'Python 3.8.10 Core Interpreter (64-bit)', version: '3.8.10150.0', deviceCount: 12 },
    { displayName: 'Python 3.13.1 (64-bit)', version: '3.13.1150.0', deviceCount: 40 }, { displayName: 'Python Launcher', version: '3.13.1', deviceCount: 40 },
    { displayName: 'Java 8 Update 401 (64-bit)', version: '8.0.4010.10', deviceCount: 30 }, { displayName: 'Java Auto Updater', version: '2.8.401', deviceCount: 30 },
    { displayName: 'Microsoft .NET Runtime - 6.0.25 (x64)', version: '48.103.40', deviceCount: 7 }, { displayName: 'Microsoft Windows Desktop Runtime - 8.0.11 (x64)', version: '64.44.1', deviceCount: 50 },
    { displayName: 'Microsoft SQL Server 2016 (64-bit)', version: '13.0.6300.2', deviceCount: 2 }, { displayName: 'Microsoft SQL Server 2016 Setup (English)', version: '13.0.6300.2', deviceCount: 2 },
    { displayName: 'Adobe Flash Player 32 NPAPI', version: '32.0.0.465', deviceCount: 3 }, { displayName: 'Python 3.99.0 (64-bit)', version: '3.99', deviceCount: 1 }, { displayName: 'Node.js', version: '18.20.4', deviceCount: 5 }];
  const f = eolFindings({ inventory: inv, cycles, now: NOW });
  const by = Object.fromEntries(f.map(x => [`${x.label} ${x.cycle}`, x]));
  assert.equal(by['Python 3.8'].status, 'eol'); assert.equal(by['Python 3.8'].devices, 12); assert.equal(by['Python 3.8'].supported, '3.13');
  assert.equal(by['Oracle Java 8'].eol, '2022-03-31');
  assert.equal(by['.NET 6'].status, 'eol');
  assert.equal(by['.NET 8'].status, 'eol');                                // ended 2026-11-10
  assert.equal(by['Adobe Flash Player '].status, 'eol');
  assert.equal(by['Node.js 18'].status, 'eol');
  assert.ok(!f.some(x => x.cycle === '3.13'));                             // supported, not near its end
  assert.ok(!f.some(x => x.cycle === '3.99'));                             // unknown cycle: no claim
  assert.equal(by['Microsoft SQL Server 13.0-sp3'].status, 'eol');          // SP3 support ended 2026-07-14
  assert.deepEqual(by['Microsoft SQL Server 13.0-sp3'].apps, ['Microsoft SQL Server 2016 (64-bit)']);   // the Setup entry isn't counted
  assert.ok(RULES.every(r => r.product && r.match instanceof RegExp));
});

test('SQL Server uses its longest-supported service pack', () => {
  const f = eolFindings({ inventory: [{ displayName: 'Microsoft SQL Server 2016 (64-bit)', version: '13.0.6300.2', deviceCount: 2 }], cycles, now: Date.parse('2026-05-01T00:00:00Z') });
  assert.equal(f.length, 1); assert.equal(f[0].status, 'soon'); assert.equal(f[0].cycle, '13.0-sp3');
});

test('fix deadlines: start on first sight, shorten on escalation, resolve with on-time flag', () => {
  const sla = cleanSla({});
  const e = { appId: 'zoom', app: 'Zoom', version: '5.0', maxSeverity: 'HIGH', knownExploited: 0, devices: 10, cveCount: 3 };
  let rows = new Map(trackExposures({ exposures: [e], sla, now: NOW }).map(r => [r.key, r]));
  const r1 = [...rows.values()][0];
  assert.equal(r1.tier, 'high'); assert.equal(r1.dueAt, new Date(NOW + 30 * D).toISOString());
  // Becomes known exploited 3 days later: 7 days from first sight.
  rows = new Map(trackExposures({ exposures: [{ ...e, knownExploited: 1 }], rows, sla, now: NOW + 3 * D }).map(r => [r.key, r]));
  assert.equal([...rows.values()][0].dueAt, new Date(NOW + 7 * D).toISOString());
  assert.equal(slaState([...rows.values()][0], NOW + 6 * D), 'soon');
  assert.equal(slaState([...rows.values()][0], NOW + 8 * D), 'overdue');
  // Fixed on day 5.
  const fixed = trackExposures({ exposures: [], rows, sla, now: NOW + 5 * D });
  assert.equal(fixed[0].resolvedAt, new Date(NOW + 5 * D).toISOString()); assert.equal(fixed[0].metSla, true);
  const st = fixStats(fixed, { from: NOW, to: NOW + 10 * D });
  assert.deepEqual(st.kev, { fixed: 1, medianDays: 5, onTime: 1 });
  assert.equal(tierOf({ maxSeverity: 'UNKNOWN' }), 'low');
  assert.equal(cleanSla({ days: { kev: 999, low: -1 } }).days.kev, 365);
});

test('tickets: only ServiceNow and Jira Cloud addresses, secrets kept and never shown', () => {
  assert.equal(instanceProblem('servicenow', 'https://contoso.service-now.com/').host, 'contoso.service-now.com');
  assert.match(instanceProblem('servicenow', 'evil.example').why, /ServiceNow/);
  assert.match(instanceProblem('jira', 'contoso.atlassian.net.evil.example').why, /Jira/);
  const first = cleanTickets({ servicenow: { enabled: true, instance: 'contoso.service-now.com', user: 'svc', password: 'p@ss' }, jira: { enabled: true, site: 'contoso.atlassian.net', email: 'it@contoso.com', token: 'tok', project: 'it' } });
  assert.deepEqual(first.errors, []); assert.equal(first.settings.jira.project, 'IT');
  const again = cleanTickets({ servicenow: { enabled: true, instance: 'contoso.service-now.com', user: 'svc', password: '' }, jira: { enabled: true, site: 'contoso.atlassian.net', email: 'it@contoso.com', token: '', project: 'IT' } }, first.settings);
  assert.equal(again.settings.servicenow.password, 'p@ss'); assert.equal(again.settings.jira.token, 'tok');
  const m = JSON.stringify(maskTickets(again.settings)); assert.ok(!m.includes('p@ss') && !m.includes('"tok"'));
  const msg = { title: 'Publish failed: Zoom', text: 'Intune said no', facts: [['App', 'Zoom']], link: 'https://nexpatchonline.com' };
  const sn = serviceNowRequest(again.settings.servicenow, msg, 'Contoso');
  assert.equal(sn.url, 'https://contoso.service-now.com/api/now/table/incident'); assert.match(JSON.parse(sn.init.body).short_description, /^\[NexpatchOnline\] Publish failed/);
  const j = jiraRequest(again.settings.jira, msg, 'Contoso');
  assert.equal(j.url, 'https://contoso.atlassian.net/rest/api/2/issue'); assert.equal(JSON.parse(j.init.body).fields.project.key, 'IT');
  assert.equal(ticketRef('jira', { key: 'IT-12' }), 'IT-12'); assert.equal(ticketRef('servicenow', { result: { number: 'INC0010001' } }), 'INC0010001');
});

test('compliance report: month range, patch level, fix times and change record', () => {
  assert.deepEqual(monthRange('2026-11', NOW), { month: '2026-11', from: Date.parse('2026-11-01T00:00:00Z'), to: Date.parse('2026-12-01T00:00:00Z') - 1 });
  const p = patchLevel([{ name: 'Zoom', reg: 'Zoom', latestVersion: '6.3' }], [{ displayName: 'Zoom Workplace', version: '6.3.1', deviceCount: 8 }, { displayName: 'Zoom Workplace', version: '6.1', deviceCount: 2 }]);
  assert.equal(p.pct, 80);
  const r = complianceReport({ org: 'Contoso', month: '2026-12', now: NOW, catalog: [{ name: 'Zoom', reg: 'Zoom', latestVersion: '6.3' }], inventory: [{ displayName: 'Zoom', version: '6.3', deviceCount: 4 }],
    jobs: [{ status: 'succeeded', finishedAt: '2026-12-05T00:00:00Z', autoUpdate: true }, { status: 'failed', finishedAt: '2026-12-06T00:00:00Z' }, { status: 'succeeded', finishedAt: '2026-11-05T00:00:00Z' }],
    audit: [{ at: '2026-12-02T00:00:00Z', actor: 'a', action: 'published', detail: 'Zoom 6.3' }, { at: '2026-11-02T00:00:00Z', actor: 'a', action: 'x' }],
    vulnTrack: [{ tier: 'critical', firstSeenAt: '2026-12-01T00:00:00Z', resolvedAt: '2026-12-04T00:00:00Z', metSla: true }, { tier: 'high', app: 'VLC', version: '3.0', firstSeenAt: '2026-11-01T00:00:00Z', dueAt: '2026-12-01T00:00:00Z' }], sla: cleanSla({}) });
  assert.deepEqual([r.publishing.succeeded, r.publishing.failed, r.publishing.automatic], [1, 1, 1]);
  assert.equal(r.vulnerabilities.fixed.find(x => x.tier === 'critical').medianDays, 3);
  assert.equal(r.vulnerabilities.overdue, 1); assert.equal(r.changesTotal, 1); assert.equal(r.patch.pct, 100);
});

test('Mac apps: verified Installomator labels, pinned and checksum-checked, never a dry run', () => {
  assert.ok(MAC_APPS.length >= 40);
  assert.ok(MAC_APPS.every(a => /^[a-z0-9]+$/.test(a.label) && /^[A-Z0-9]{10}$/.test(a.team) && a.name));
  assert.equal(new Set(MAC_APPS.map(a => a.label)).size, MAC_APPS.length);
  assert.match(INSTALLOMATOR.url, /^https:\/\/raw\.githubusercontent\.com\/Installomator\/Installomator\/v10\.10\/Installomator\.sh$/);
  assert.match(INSTALLOMATOR.sha256, /^[0-9a-f]{64}$/);
  const s = macScript('googlechromepkg', { whenOpen: 'tell_user_then_kill' });
  assert.match(s, /^#!\/bin\/zsh\n/); assert.match(s, /DEBUG=0/); assert.match(s, /BLOCKING_PROCESS_ACTION=tell_user_then_kill/);
  assert.match(s, /shasum -a 256/); assert.match(s, /Checksum mismatch/);
  assert.throws(() => macScript('notarealapp'));
  assert.equal(macApp('zoom').name, 'zoom.us');
  assert.ok(BUNDLES.macapps.roles.includes('DeviceManagementScripts.ReadWrite.All'));
  assert.equal(bundleStatus('macapps', [], { macApps: true }).needed, true);
  assert.equal(bundleStatus('macapps', [], {}).needed, false);
});

test('removal package: uninstalls by name with silent switches, done when the app is gone', () => {
  assert.match(REMOVE_APP, /msiexec\.exe' -ArgumentList @\('\/x', \$Matches\[2\], '\/qn', '\/norestart'\)/);
  assert.match(REMOVE_APP, /unins\\d\+\\\.exe/); assert.match(REMOVE_APP, /\/VERYSILENT \/SUPPRESSMSGBOXES \/NORESTART/); assert.match(REMOVE_APP, /\$extra = '\/S'/);
  assert.match(REMOVE_APP, /needs silent uninstall switches/);
  assert.match(DETECT_ABSENT, /if \(-not \(Get-ItemProperty[\s\S]*Write-Output 'Removed'/);
  const s = REMOVE_APP.replace(/__[A-Z]+__/g, 'x');
  assert.equal((s.match(/\{/g) || []).length, (s.match(/\}/g) || []).length);
  const f = readFileSync(new URL('../src/functions/eol.js', import.meta.url), 'utf8');
  assert.match(f, /route: 'removals', extraOutputs: \[queue\][\s\S]*?\}, 'admin'\) \}\);/);
  assert.match(f, /looks like part of Windows/);
});
