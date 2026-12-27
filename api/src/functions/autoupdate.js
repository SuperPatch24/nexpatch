// Automatic updates and cleanup of old versions (Deployments → Automatic updates).
//   GET  /api/autoupdate        settings, each published app's state and the last runs
//   PUT  /api/autoupdate        save settings (admin)
//   POST /api/autoupdate/run    run now for this organization; { dryRun: true } only shows what would happen (admin)
//   timer every 3 hours         runs every organization that turned automatic updates or cleanup on
import { app, output } from '@azure/functions';
import { randomUUID } from 'node:crypto';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getTenant, getRow, putRow, listRows, deleteRow, saveJob, getJob, listJobs, listActiveTenants, audit } from '../lib/store.js';
import { graph, graphAll } from '../lib/graph.js';
import { planStatus } from '../lib/plan.js';
import { freeOverLimit } from '../lib/plans.js';
import { accessOf, featureOn } from '../lib/tenantsettings.js';
import { latestWingetVersion } from '../lib/winget.js';
import { isUpdateAppName } from '../lib/naming.js';
import { isOurApp, removeIntuneApp } from '../lib/removal.js';
import { cleanSettings, readSettings, appStates, appOn, planUpdates, rebaseOptions, planCleanup, remainingRelationships, SKIP_TEXT, AUTO_BY } from '../lib/autoupdate.js';

const TABLE = 'AutoUpdate', B = '/beta/deviceAppManagement/mobileApps';
const queue = output.storageQueue({ queueName: 'publish-jobs', connection: 'AzureWebJobsStorage' });
const iso = () => new Date().toISOString();
const KEEP_RUNS = 20;

const settingsOf = async tid => readSettings(await getRow(TABLE, tid, 'settings'));

// Newest known version: the catalog's version watch first (no extra calls), then winget directly.
function latestLookup() {
  const cat = new Map(), seen = new Map();
  return async (state, request) => {
    const a = request?.app || {};
    const key = `${a.source}|${a.catalogId}|${a.winget}`;
    if (seen.has(key)) return seen.get(key);
    let v = null;
    try {
      if (a.catalogId) {
        if (!cat.has(a.catalogId)) cat.set(a.catalogId, await getRow('Catalog', 'global', String(a.catalogId)));
        const entry = cat.get(a.catalogId);
        if (a.source === 'package' && entry?.packageId) {
          const pkg = await getRow('CatalogPackages', 'global', entry.packageId);
          if (pkg?.status === 'in-catalog') v = JSON.parse(pkg.settings || '{}').version || null;
        } else if (entry?.latestVersion && entry.latestCheckedAt && Date.now() - Date.parse(entry.latestCheckedAt) < 3 * 864e5) v = entry.latestVersion;
      }
      if (!v && a.source !== 'package' && a.winget) v = await latestWingetVersion(a.winget);
    } catch { v = null; }
    seen.set(key, v);
    return v;
  };
}

// Why this organization can't run automatic updates right now, or '' when it can.
function blocked(t) {
  if (!t || t.status !== 'active') return 'Connect your organization first.';
  if (!planStatus(t).active) return 'The plan has ended, so nothing is published.';
  if (accessOf(t) !== 'active') return 'Access to this organization is paused.';
  if (!featureOn(t, 'apps')) return 'Patching is turned off for this organization.';
  if (freeOverLimit(t)?.blocked) return 'The organization has more computers than its plan covers.';
  return '';
}

async function runFor(t, { dryRun = false, by = 'timer', context } = {}) {
  const tid = t.rowKey, settings = await settingsOf(tid), started = iso();
  const out = { startedAt: started, dryRun, by, published: [], skipped: [], upToDate: [], cleaned: [], cleanupErrors: [], error: '' };
  const why = blocked(t);
  if (why) { out.error = why; return out; }
  const jobs = await listJobs(tid, 2000);
  const states = appStates(jobs);
  const messages = [];

  if (settings.enabled) {
    const lookup = latestLookup(), requests = new Map(), versions = new Map();
    for (const s of states) {
      if (!appOn(settings, s.name)) continue;
      const full = await getJob(tid, s.last.rowKey).catch(() => null);
      const request = full?.request ? JSON.parse(full.request) : null;
      if (!request?.app) continue;
      if (request.app.source === 'package' && !featureOn(t, 'packaging')) continue;
      requests.set(s.name, request);
      versions.set(s.name, await lookup(s, request));
    }
    const plan = planUpdates({ states: states.filter(s => !appOn(settings, s.name) || requests.has(s.name)), settings, latest: s => versions.get(s.name) || null });
    out.upToDate = plan.upToDate;
    out.skipped = plan.skipped.filter(x => x.reason !== 'off').map(x => ({ ...x, text: SKIP_TEXT[x.reason] }));
    for (const u of plan.updates) {
      const request = requests.get(u.name);
      if (dryRun) { out.published.push({ name: u.name, from: u.from, to: u.to, dryRun: true }); continue; }
      const jobId = randomUUID();
      const options = rebaseOptions(request.options, { deadlineHours: settings.deadlineHours });
      await saveJob(tid, jobId, {
        status: 'queued', appName: request.app.name, wingetId: request.app.winget || '', source: request.app.source, operationType: 'deployment',
        summary: `Automatic update to ${u.to}`, createdBy: AUTO_BY, createdAt: iso(), log: JSON.stringify([]), autoUpdate: true, autoTarget: u.to, autoFrom: u.from,
        request: JSON.stringify({ app: request.app, options })
      });
      messages.push({ tenantId: tid, jobId });
      out.published.push({ name: u.name, from: u.from, to: u.to, jobId });
      await audit(tid, AUTO_BY, 'started publishing', `${u.name} ${u.from || '?'} → ${u.to}`).catch(() => {});
    }
  }

  if (settings.cleanup.enabled) {
    let all = null;
    try { all = await graphAll(tid, `${B}?$filter=${encodeURIComponent("isof('microsoft.graph.win32LobApp')")}`); }
    catch (e) { out.cleanupErrors.push(`Couldn’t read the apps in Intune: ${String(e.message).slice(0, 200)}`); }
    for (const s of all ? states : []) {
      const family = all.filter(a => a.displayName === s.name || isUpdateAppName(a.displayName, s.name));
      const plan = planCleanup({ name: s.name, apps: family, isOurs: isOurApp, keep: settings.cleanup.keep, graceDays: settings.cleanup.graceDays });
      for (const { app: old, replacedBy } of plan) {
        const item = { name: s.name, version: old.displayVersion || '', appId: old.id, replacedBy: replacedBy.displayVersion || '' };
        if (dryRun) { out.cleaned.push({ ...item, dryRun: true }); continue; }
        try {
          // Unlink it from the apps that supersede it, then delete it.
          for (const parent of family.filter(a => a.id !== old.id && isOurApp(a))) {
            const rels = (await graph(tid, `${B}/${parent.id}/relationships`)).value || [];
            if (!rels.some(r => r.targetType === 'child' && r.targetId === old.id)) continue;
            await graph(tid, `${B}/${parent.id}/updateRelationships`, { method: 'POST', body: JSON.stringify({ relationships: remainingRelationships(rels, old.id) }) });
          }
          const r = await removeIntuneApp({ graph: (p, o) => graph(tid, p, o) }, old.id);
          if (r.status === 'removed' || r.status === 'already-gone') {
            for (const j of jobs) if (j.appId === old.id && !j.removedAt) await saveJob(tid, j.rowKey, { removedAt: iso(), removedBy: AUTO_BY, removal: 'cleanup' });
            out.cleaned.push({ ...item, status: r.status });
            await audit(tid, AUTO_BY, 'removed old version', `${s.name} ${item.version} (replaced by ${item.replacedBy})`).catch(() => {});
          }
        } catch (e) { out.cleanupErrors.push(`${s.name} ${item.version}: ${String(e.message).slice(0, 200)}`); }
      }
    }
  }

  out.finishedAt = iso();
  if (!dryRun) {
    await putRow(TABLE, tid, `run-${out.startedAt}`, { resultJson: JSON.stringify(out).slice(0, 30000) });
    await putRow(TABLE, tid, 'settings', { lastRunAt: out.finishedAt, lastRunSummary: summarize(out) }, 'Merge');
    const runs = (await listRows(TABLE, tid, 200)).filter(r => r.rowKey.startsWith('run-')).sort((a, b) => b.rowKey.localeCompare(a.rowKey));
    for (const r of runs.slice(KEEP_RUNS)) await deleteRow(TABLE, tid, r.rowKey).catch(() => {});
  }
  context?.log?.(`Auto-update ${tid}: ${summarize(out)}`);
  return { out, messages };
}

export function summarize(o) {
  if (o.error) return o.error;
  const p = o.published.length, c = o.cleaned.length;
  const parts = [p ? `${p} update${p === 1 ? '' : 's'} ${o.dryRun ? 'would start' : 'started'}` : 'No new versions to publish',
    c ? `${c} old version${c === 1 ? '' : 's'} ${o.dryRun ? 'would be removed' : 'removed'}` : ''];
  if (o.cleanupErrors.length) parts.push(`${o.cleanupErrors.length} cleanup problem${o.cleanupErrors.length === 1 ? '' : 's'}`);
  return parts.filter(Boolean).join(' · ') + '.';
}

// GET /api/autoupdate
app.http('autoUpdateGet', { methods: ['GET'], authLevel: 'anonymous', route: 'autoupdate', handler: withUser(async (_req, _c, user) => {
  const tid = user.tenantId;
  const row = await getRow(TABLE, tid, 'settings');
  const settings = readSettings(row);
  const jobs = await listJobs(tid, 2000);
  const lookup = latestLookup();
  const apps = [];
  for (const s of appStates(jobs).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = await getJob(tid, s.last.rowKey).catch(() => null);
    const request = full?.request ? JSON.parse(full.request) : null;
    const latest = request ? await lookup(s, request) : null;
    const lastAuto = s.auto.sort((a, b) => at(b).localeCompare(at(a)))[0] || null;
    apps.push({ name: s.name, on: appOn(settings, s.name), version: s.last.version || '', latest, publishedAt: s.last.finishedAt || s.last.createdAt, busy: s.busy,
      source: request?.app?.source || '', target: request?.options?.method === 'rings' ? 'Rings' : (request?.options?.assignments || []).filter(a => a.mode !== 'exclude').map(a => a.target === 'allDevices' ? 'All devices' : a.target === 'allUsers' ? 'All users' : a.groupName || a.group).join(', '),
      lastAuto: lastAuto ? { status: lastAuto.status, to: lastAuto.autoTarget || lastAuto.version || '', at: at(lastAuto), error: lastAuto.error || '' } : null });
  }
  const runs = (await listRows(TABLE, tid, 200)).filter(r => r.rowKey.startsWith('run-')).sort((a, b) => b.rowKey.localeCompare(a.rowKey)).slice(0, 10)
    .map(r => { try { return JSON.parse(r.resultJson); } catch { return null; } }).filter(Boolean);
  const t = await getTenant(tid);
  return { settings, apps, runs, lastRunAt: row?.lastRunAt || null, lastRunSummary: row?.lastRunSummary || '', blocked: blocked(t), schedule: 'Every 3 hours' };
}, 'viewer') });
const at = j => String(j.finishedAt || j.createdAt || '');

// PUT /api/autoupdate
app.http('autoUpdatePut', { methods: ['PUT'], authLevel: 'anonymous', route: 'autoupdate', handler: withUser(async (req, _c, user) => {
  const settings = cleanSettings(await readJson(req));
  await putRow(TABLE, user.tenantId, 'settings', { settingsJson: JSON.stringify(settings), updatedAt: iso(), updatedBy: user.email || user.userId }, 'Merge');
  await audit(user.tenantId, user.email || user.userId, 'changed automatic updates',
    `updates ${settings.enabled ? 'on' : 'off'}, cleanup ${settings.cleanup.enabled ? `on (keep ${settings.cleanup.keep}, after ${settings.cleanup.graceDays} days)` : 'off'}`);
  return { settings };
}, 'admin') });

// POST /api/autoupdate/run
app.http('autoUpdateRun', { methods: ['POST'], authLevel: 'anonymous', route: 'autoupdate/run', extraOutputs: [queue], handler: withUser(async (req, context, user) => {
  const body = await readJson(req).catch(() => ({}));
  const t = await getTenant(user.tenantId);
  const why = blocked(t); if (why) throw new HttpError(409, why);
  const { out, messages } = await runFor(t, { dryRun: body?.dryRun === true, by: user.email || user.userId, context });
  if (messages.length) context.extraOutputs.set(queue, messages);
  return { ...out, summary: summarize(out) };
}, 'admin') });

// Every 3 hours, a few minutes past the hour so it doesn't start with everything else.
app.timer('autoUpdateTick', { schedule: '0 7 */3 * * *', extraOutputs: [queue], handler: async (_t, context) => {
  const all = [];
  for (const t of await listActiveTenants()) {
    const s = await settingsOf(t.rowKey).catch(() => null);
    if (!s || (!s.enabled && !s.cleanup.enabled) || blocked(t)) continue;
    try { const { messages } = await runFor(t, { context }); all.push(...messages); }
    catch (e) { context.warn?.(`Auto-update ${t.rowKey}: ${e.message}`); }
  }
  if (all.length) context.extraOutputs.set(queue, all);
} });
