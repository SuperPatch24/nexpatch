// Safe rollouts and rollback.
//   timer every 30 minutes        adds the next ring of each running rollout when the earlier rings went well, or pauses it
//   GET  /api/rollouts            recent rollouts (viewer)
//   POST /api/rollouts/{id}       { action: 'resume' | 'stop' } (admin)
//   POST /api/autoupdate/rollback { name, downgrade } (admin): stop the newest version, skip it, optionally roll devices back
//   POST /api/autoupdate/hold     { name, release: true } (admin): stop skipping a held version
import { app, output } from '@azure/functions';
import { randomUUID } from 'node:crypto';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRow, listRows, getTenant, saveJob, getJob, listJobs, listActiveTenants, audit } from '../lib/store.js';
import { graph } from '../lib/graph.js';
import { assignToApp } from '../lib/publisher.js';
import { REPORT_SELECT, reportRows, explainRow } from '../lib/installstatus.js';
import { readSettings, cleanSettings, appStates, rebaseOptions } from '../lib/autoupdate.js';
import { gateDecision, nextRing } from '../lib/rollouts.js';
import { compareVersions } from '../lib/winget.js';
import { notifyOrg, SITE } from '../lib/notify.js';
import { planStatus } from '../lib/plan.js';
import { accessOf } from '../lib/tenantsettings.js';

const TABLE = 'AutoUpdate', B = '/beta/deviceAppManagement/mobileApps';
const queue = output.storageQueue({ queueName: 'publish-jobs', connection: 'AzureWebJobsStorage' });
const iso = () => new Date().toISOString();
const wall = ms => new Date(ms).toISOString().slice(0, 16) + ':00.000Z';   // Intune local-time stamp (server runs in UTC)
const settingsOf = async tid => readSettings(await getRow(TABLE, tid, 'settings'));

// Called by the publish worker after a gated publish: remember the rings still to add.
export async function saveRollout(tid, jobId, { appName, appId, version, rings, options, auto = false }) {
  const list = rings.map((r, i) => ({ index: i, label: r.label, group: r.group, intent: r.intent, startAt: r.startAt, added: i === 0, addedAt: i === 0 ? iso() : '' }));
  const keep = { method: 'rings', ringIntent: options.ringIntent, grace: options.grace, filter: options.filter, filterMode: options.filterMode, notify: options.notify, dop: options.dop,
    restart: options.restart, graceOn: options.graceOn, graceMin: options.graceMin, countdown: options.countdown, snooze: options.snooze };
  await putRow(TABLE, tid, `rollout-${jobId}`, { appName, appId, version, status: list.length > 1 ? 'running' : 'done', ringsJson: JSON.stringify(list), optionsJson: JSON.stringify(keep),
    createdAt: iso(), lastCheckAt: '', lastReason: list.length > 1 ? `${list[0].label} has it. ${list[1].label} follows on ${list[1].startAt.slice(0, 10)} if it goes well.` : '', auto });
}

export async function installCounts(tid, appId) {
  const body = skip => JSON.stringify({ select: REPORT_SELECT, filter: `(ApplicationId eq '${appId}')`, skip, top: 50, orderBy: [] });
  const read = async path => { const out = []; for (let skip = 0; skip < 2000; skip += 50) { const rows = reportRows(await graph(tid, path, { method: 'POST', body: body(skip) })); out.push(...rows); if (rows.length < 50) break; } return out; };
  let rows;
  try { rows = await read('/v1.0/deviceManagement/reports/microsoft.graph.retrieveDeviceAppInstallationStatusReport'); }
  catch (first) { try { rows = await read('/beta/deviceManagement/reports/getDeviceInstallStatusReport'); } catch { throw first; } }
  const list = rows.map(explainRow);
  const c = { installed: 0, failed: 0, pending: 0, notApplicable: 0 };
  for (const r of list) c[r.status] = (c[r.status] || 0) + 1;
  c.topErrors = [...new Set(list.filter(r => r.status === 'failed').map(r => r.code).filter(Boolean))].slice(0, 3);
  return c;
}

const shapeRollout = r => ({ id: r.rowKey.slice(8), appName: r.appName, version: r.version, appId: r.appId, status: r.status, createdAt: r.createdAt, auto: r.auto === true || r.auto === 'true',
  rings: JSON.parse(r.ringsJson || '[]'), lastCheckAt: r.lastCheckAt || '', lastReason: r.lastReason || '', counts: r.countsJson ? JSON.parse(r.countsJson) : null, pausedAt: r.pausedAt || '', stoppedBy: r.stoppedBy || '' });
export async function listRollouts(tid, limit = 30) {
  return (await listRows(TABLE, tid, 500)).filter(r => r.rowKey.startsWith('rollout-')).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit).map(shapeRollout);
}

// One check of one rollout. force: add the next ring now whatever the results (Resume).
async function advance(tid, row, { force = false, by = 'timer', logger = console } = {}) {
  const r = shapeRollout(row), settings = await settingsOf(tid), now = Date.now();
  const ring = force ? r.rings.find(x => !x.added) : nextRing(r.rings, now, settings.window);
  if (!ring) {
    if (!r.rings.some(x => !x.added)) await putRow(TABLE, tid, row.rowKey, { status: 'done', lastReason: 'Every ring has it.' }, 'Merge');
    return { action: 'none' };
  }
  let decision = { action: 'proceed', reason: `Resumed by ${by}.` }, counts = null;
  if (!force) {
    counts = await installCounts(tid, r.appId);
    decision = gateDecision(counts, settings.rollout, { waitedMs: now - Date.parse(ring.startAt) });
  }
  const patch = { lastCheckAt: iso(), lastReason: decision.reason, ...(counts ? { countsJson: JSON.stringify(counts) } : {}) };
  if (decision.action === 'pause') {
    await putRow(TABLE, tid, row.rowKey, { ...patch, status: 'paused', pausedAt: iso() }, 'Merge');
    await audit(tid, 'Safe rollout', 'paused rollout', `${r.appName} ${r.version}: ${decision.reason}`).catch(() => {});
    await notifyOrg(tid, 'rolloutPaused', { title: `Rollout paused: ${r.appName} ${r.version}`, text: `${decision.reason} ${ring.label} and later rings didn’t get it. Resume, stop or roll back in Deployments.`,
      facts: [['App', `${r.appName} ${r.version}`], ['Installed', counts?.installed ?? 0], ['Failed', counts?.failed ?? 0], ...(counts?.topErrors?.length ? [['Errors', counts.topErrors.join(', ')]] : [])] }, { once: `paused|${row.rowKey}`, logger });
    return decision;
  }
  if (decision.action === 'wait') { await putRow(TABLE, tid, row.rowKey, patch, 'Merge'); return decision; }
  const o = JSON.parse(row.optionsJson || '{}'), lines = [];
  const asg = { label: ring.label, target: 'group', group: ring.group, mode: 'include', intent: ring.intent || o.ringIntent, start: wall(now),
    deadline: (ring.intent || o.ringIntent) === 'available' ? null : wall(now + (+o.grace || 0) * 36e5), filter: o.filter, filterMode: o.filterMode };
  await assignToApp(tid, r.appId, [asg], o, async t => { lines.push(t); });
  const rings = r.rings.map(x => (x.index === ring.index ? { ...x, added: true, addedAt: iso() } : x));
  const done = !rings.some(x => !x.added);
  await putRow(TABLE, tid, row.rowKey, { ...patch, ringsJson: JSON.stringify(rings), status: done ? 'done' : 'running', lastReason: `${ring.label} added. ${decision.reason}${lines.length ? ' ' + lines.at(-1) : ''}`.slice(0, 500) }, 'Merge');
  await audit(tid, by === 'timer' ? 'Safe rollout' : by, 'added ring', `${r.appName} ${r.version} → ${ring.label}`).catch(() => {});
  return decision;
}

app.timer('rolloutTick', { schedule: '0 */30 * * * *', handler: async (_t, context) => {
  for (const t of await listActiveTenants()) {
    if (!planStatus(t).active || accessOf(t) !== 'active') continue;
    let rows; try { rows = (await listRows(TABLE, t.rowKey, 500)).filter(r => r.rowKey.startsWith('rollout-') && r.status === 'running'); } catch { continue; }
    for (const row of rows) { try { await advance(t.rowKey, row, { logger: context }); } catch (e) { context.warn?.(`Rollout ${t.rowKey}/${row.rowKey}: ${e.message}`); await putRow(TABLE, t.rowKey, row.rowKey, { lastCheckAt: iso(), lastReason: `Check failed: ${String(e.message).slice(0, 200)}` }, 'Merge').catch(() => {}); } }
  }
} });

app.http('rolloutsList', { methods: ['GET'], authLevel: 'anonymous', route: 'rollouts', handler: withUser(async (_r, _c, user) => ({ rollouts: await listRollouts(user.tenantId) }), 'viewer') });

app.http('rolloutAction', { methods: ['POST'], authLevel: 'anonymous', route: 'rollouts/{id}', handler: withUser(async (req, _c, user) => {
  const key = `rollout-${String(req.params.id || '').slice(0, 60)}`, row = await getRow(TABLE, user.tenantId, key);
  if (!row) throw new HttpError(404, 'That rollout wasn’t found.');
  const { action } = await readJson(req), by = user.email || user.userId;
  if (action === 'stop') {
    await putRow(TABLE, user.tenantId, key, { status: 'stopped', stoppedBy: by, lastReason: `Stopped by ${by}. Rings not added yet won’t get it.` }, 'Merge');
    await audit(user.tenantId, by, 'stopped rollout', `${row.appName} ${row.version}`);
  } else if (action === 'resume') {
    if (!['paused', 'running'].includes(row.status)) throw new HttpError(409, 'Only a paused or running rollout can be resumed.');
    await putRow(TABLE, user.tenantId, key, { status: 'running' }, 'Merge');
    await advance(user.tenantId, { ...row, status: 'running' }, { force: true, by });
  } else throw new HttpError(400, 'Choose resume or stop.');
  return { rollout: shapeRollout(await getRow(TABLE, user.tenantId, key)) };
}, 'admin') });

// Rollback: 1) remove the newest version's assignments so no more devices get it, 2) skip that version in automatic
// updates, 3) with downgrade (winget apps), publish the previous version pinned, replacing the newest one on devices.
app.http('autoUpdateRollback', { methods: ['POST'], authLevel: 'anonymous', route: 'autoupdate/rollback', extraOutputs: [queue], handler: withUser(async (req, context, user) => {
  const { name, downgrade } = await readJson(req), tid = user.tenantId, by = user.email || user.userId;
  const t = await getTenant(tid); if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  const jobs = await listJobs(tid, 2000);
  const state = appStates(jobs).find(s => s.name === name); if (!state) throw new HttpError(404, 'That app hasn’t been published from NexpatchOnline.');
  const cur = state.last;
  const prev = jobs.filter(j => j.appName === name && j.status === 'succeeded' && !j.removedAt && (j.operationType || 'deployment') === 'deployment' && j.version && cur.version && compareVersions(j.version, cur.version) < 0)
    .sort((a, b) => String(b.finishedAt || b.createdAt).localeCompare(String(a.finishedAt || a.createdAt)))[0] || null;
  const steps = [];
  // 1. Stop the newest version.
  if (cur.appId) {
    const asg = (await graph(tid, `${B}/${cur.appId}/assignments`)).value || [];
    for (const a of asg) await graph(tid, `${B}/${cur.appId}/assignments/${a.id}`, { method: 'DELETE' });
    steps.push(`Removed ${asg.length} assignment${asg.length === 1 ? '' : 's'} from ${name} ${cur.version}, so no more devices get it.`);
  }
  for (const r of (await listRows(TABLE, tid, 500)).filter(r => r.rowKey.startsWith('rollout-') && r.appId === cur.appId && ['running', 'paused'].includes(r.status))) {
    await putRow(TABLE, tid, r.rowKey, { status: 'stopped', stoppedBy: by, lastReason: `Rolled back by ${by}.` }, 'Merge');
  }
  // 2. Skip this version in automatic updates.
  const row = await getRow(TABLE, tid, 'settings'), settings = readSettings(row);
  settings.holds[name] = { skip: cur.version || '', at: iso(), by };
  await putRow(TABLE, tid, 'settings', { settingsJson: JSON.stringify(cleanSettings(settings)) }, 'Merge');
  steps.push(`Automatic updates skip ${name} ${cur.version} until a newer version comes out.`);
  // 3. Downgrade the devices that already have it.
  let jobId = null;
  if (downgrade) {
    const full = await getJob(tid, cur.rowKey), request = full?.request ? JSON.parse(full.request) : null;
    if (!prev) steps.push('No earlier version was published from NexpatchOnline, so devices keep the newest one.');
    else if (request?.app?.source !== 'winget') steps.push('This is a packaged app, so devices that already updated keep the newest version. Publish the older package again if you need to.');
    else {
      const o = rebaseOptions(request.options, { deadlineHours: settings.deadlineHours });
      if (o.method === 'rings') o.rings = (o.rings || []).map(r => ({ ...r, defer: 0 }));
      o.rollback = { to: prev.version, from: cur.version, fromAppId: cur.appId || '' }; o.summary = `Rollback to ${prev.version}`;
      jobId = randomUUID();
      await saveJob(tid, jobId, { status: 'queued', appName: name, wingetId: request.app.winget || '', source: 'winget', operationType: 'deployment', summary: `Rollback from ${cur.version} to ${prev.version}`,
        createdBy: by, createdAt: iso(), log: JSON.stringify([]), request: JSON.stringify({ app: request.app, options: o }) });
      context.extraOutputs.set(queue, { tenantId: tid, jobId });
      steps.push(`Publishing ${name} ${prev.version} to the same groups. Devices with ${cur.version} uninstall it and get ${prev.version}.`);
    }
  }
  await audit(tid, by, 'rolled back', `${name} ${cur.version}${prev ? ' → ' + prev.version : ''}${downgrade ? ' (devices too)' : ''}`);
  return { steps, jobId, from: cur.version, to: prev?.version || null };
}, 'admin') });

app.http('autoUpdateHold', { methods: ['POST'], authLevel: 'anonymous', route: 'autoupdate/hold', handler: withUser(async (req, _c, user) => {
  const { name, release, skip } = await readJson(req), tid = user.tenantId, by = user.email || user.userId;
  const settings = readSettings(await getRow(TABLE, tid, 'settings'));
  if (release) delete settings.holds[name]; else settings.holds[name] = { skip: String(skip || ''), at: iso(), by };
  await putRow(TABLE, tid, 'settings', { settingsJson: JSON.stringify(cleanSettings(settings)) }, 'Merge');
  await audit(tid, by, release ? 'released hold' : 'held version', `${name}${skip ? ' ' + skip : ''}`);
  return { holds: cleanSettings(settings).holds };
}, 'admin') });

export { SITE };
