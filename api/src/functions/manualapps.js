// Manual apps (lib/manualapps.js): the daily refresh and the Admin Center routes. Platform admins only.
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRow, deleteRow, listRows, listAllTenants, getInventory, audit } from '../lib/store.js';
import { platformRole } from '../lib/platform.js';
import { findApps } from '../lib/appfinder.js';
import { githubLatest, feedLatest, safeFeedUrl } from '../lib/versionwatch.js';
import { compareVersions } from '../lib/winget.js';
import { STARTER, manualId, harvest, matchesName, cleanManualApp, pageLatest, coveredBy, due, stats, CATEGORIES, LICENSES, STATUSES, ORIGINS } from '../lib/manualapps.js';

const T = 'ManualApps', P = 'a', META = 'meta', GLOBAL = 'global';
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; NexpatchOnline-check/1.0; +https://nexpatchonline.com)' };
const iso = () => new Date().toISOString();
const canRead = user => { if (!['superadmin', 'catalog', 'support'].includes(platformRole(user))) throw new HttpError(403, 'Your platform administrator role does not allow this action.'); };
const canEdit = user => { if (!['superadmin', 'catalog'].includes(platformRole(user))) throw new HttpError(403, 'Your platform administrator role does not allow this action.'); };

async function siteStatus(url) {
  if (!safeFeedUrl(url)) return 'broken';
  try {
    const r = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(10000) });
    r.body?.cancel?.().catch?.(() => {});
    if (r.status < 400) return 'ok';
    return [401, 403, 405, 429, 503].includes(r.status) ? 'blocked' : 'broken';   // some vendors refuse automated checks
  } catch { return 'broken'; }
}

async function versionOf(e) {
  if (e.versionSource === 'github') return (await githubLatest(e.versionRepo, e.versionPattern)).version;
  if (e.versionSource === 'rss') return (await feedLatest(e.versionUrl, e.versionPattern)).version;
  if (e.versionSource === 'page') {
    const url = safeFeedUrl(e.versionUrl); if (!url) throw new Error('The version address isn’t allowed.');
    const r = await fetch(url, { headers: UA, redirect: 'follow', signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`The version page returned HTTP ${r.status}.`);
    return pageLatest(await r.text(), e.versionPattern);
  }
  return '';
}

// Checks one app: vendor site, verified sources, version. Returns the fields to save.
export async function checkApp(e) {
  const f = { checkedAt: iso() };
  if (e.homepage) { f.homepageStatus = await siteStatus(e.homepage); f.homepageCheckedAt = f.checkedAt; }
  try {
    const res = await findApps(e.match || e.name);
    if (!res.results.length && res.notes.length) throw new Error(res.notes.join(' ').slice(0, 200));   // the search itself failed
    const found = coveredBy(e, res.results);
    f.sourceCheckedAt = f.checkedAt; f.sourceError = '';
    if (found) { f.verifiedSource = found.source; f.verifiedId = found.id; f.verifiedName = found.name; if (e.status === 'manual') f.status = 'covered'; }
    else if (e.status === 'covered') { f.status = 'manual'; f.verifiedSource = ''; f.verifiedId = ''; f.verifiedName = ''; }
  } catch (err) { f.sourceError = String(err.message || err).slice(0, 200); }
  if (e.versionSource && e.versionSource !== 'none') {
    try {
      const v = await versionOf(e);
      if (v && v !== e.latestVersion) { f.previousVersion = e.latestVersion || ''; f.latestVersion = v; if (e.latestVersion && compareVersions(v, e.latestVersion) > 0) f.versionChangedAt = f.checkedAt; }
      f.versionError = '';
    } catch (err) { f.versionError = String(err.message || err).slice(0, 200); }
    f.versionCheckedAt = f.checkedAt;
  }
  return f;
}

// The daily refresh: starter list, customer devices, then checks for the apps checked longest ago.
export async function refreshManualApps({ budgetMs = 8 * 60e3, checks = 40, context } = {}) {
  const deadline = Date.now() + budgetMs, started = iso();
  let rows = await listRows(T, P, 5000);
  const have = new Set(rows.map(r => r.rowKey));
  let added = 0, fromDevices = 0, checked = 0;
  for (const s of STARTER) {
    const id = manualId(s.name);
    if (have.has(id)) continue;
    await putRow(T, P, id, { ...s, homepage: s.homepage, origin: 'starter', status: 'manual', versionSource: 'none', addedAt: started }, 'Replace');
    have.add(id); added++;
  }
  rows = await listRows(T, P, 5000);
  // Customer devices: apps the catalog doesn't cover.
  const catalog = await listRows('Catalog', GLOBAL, 5000);
  const inventories = [];
  for (const t of (await listAllTenants()).slice(0, 500)) {
    if (Date.now() > deadline - 60e3) break;
    try { inventories.push({ tenantId: t.rowKey, rows: await getInventory(t.rowKey) }); } catch (err) { context?.warn?.(`Manual apps inventory ${t.rowKey}: ${err.message}`); }
  }
  const { updates, fresh } = harvest(inventories, catalog, rows);
  for (const r of rows) {
    const u = updates[r.rowKey] || { orgCount: 0, deviceCount: 0 };
    const packaged = catalog.find(c => matchesName(c.reg || c.name, r.match || r.name) || matchesName(r.name, c.reg || c.name));
    const fields = { orgCount: u.orgCount, deviceCount: u.deviceCount, ...(u.seenVersion ? { seenVersion: u.seenVersion } : {}), catalogId: packaged ? packaged.rowKey : '' };
    if (Number(r.orgCount || 0) !== fields.orgCount || Number(r.deviceCount || 0) !== fields.deviceCount || (u.seenVersion && u.seenVersion !== r.seenVersion) || (r.catalogId || '') !== fields.catalogId)
      await putRow(T, P, r.rowKey, fields);
  }
  for (const n of fresh) {
    if (have.has(n.id)) continue;
    await putRow(T, P, n.id, { name: n.name, vendor: n.vendor, homepage: '', category: 'Other', license: 'commercial', origin: 'devices', status: 'manual', versionSource: 'none',
      orgCount: n.orgCount, deviceCount: n.deviceCount, seenVersion: n.seenVersion, addedAt: started }, 'Replace');
    have.add(n.id); fromDevices++;
  }
  rows = await listRows(T, P, 5000);
  for (const e of due(rows, { limit: checks })) {
    if (Date.now() > deadline) break;
    try { await putRow(T, P, e.rowKey, await checkApp(e)); checked++; } catch (err) { context?.warn?.(`Manual apps check ${e.rowKey}: ${err.message}`); }
  }
  const run = { startedAt: started, finishedAt: iso(), added, fromDevices, checked, organizations: inventories.length };
  await putRow(T, META, 'lastRun', run, 'Replace');
  return run;
}

app.timer('manualAppsRefresh', { schedule: '0 10 4 * * *', handler: async (_t, context) => {
  const r = await refreshManualApps({ context });
  context.log(`Manual apps: ${r.added} from the starter list, ${r.fromDevices} from devices, ${r.checked} checked`);
} });

const view = r => ({
  id: r.rowKey, name: r.name, vendor: r.vendor || '', homepage: r.homepage || '', downloadPage: r.downloadPage || '', category: r.category || 'Other',
  license: r.license || 'commercial', match: r.match || '', notes: r.notes || '', origin: r.origin || 'admin', status: r.status || 'manual',
  versionSource: r.versionSource || 'none', versionRepo: r.versionRepo || '', versionUrl: r.versionUrl || '', versionPattern: r.versionPattern || '',
  latestVersion: r.latestVersion || '', previousVersion: r.previousVersion || '', versionChangedAt: r.versionChangedAt || null, versionError: r.versionError || '',
  seenVersion: r.seenVersion || '', orgCount: Number(r.orgCount) || 0, deviceCount: Number(r.deviceCount) || 0,
  homepageStatus: r.homepageStatus || '', verifiedSource: r.verifiedSource || '', verifiedId: r.verifiedId || '', verifiedName: r.verifiedName || '',
  sourceError: r.sourceError || '', catalogId: r.catalogId || '', checkedAt: r.checkedAt || null, addedAt: r.addedAt || null
});

app.http('platformManualApps', { methods: ['GET'], authLevel: 'anonymous', route: 'platform/manual-apps', handler: withUser(async (_r, _c, user) => {
  canRead(user);
  const [rows, run] = await Promise.all([listRows(T, P, 5000), getRow(T, META, 'lastRun')]);
  return { apps: rows.map(view), stats: stats(rows), lastRun: run ? { startedAt: run.startedAt, finishedAt: run.finishedAt, added: run.added, fromDevices: run.fromDevices, checked: run.checked, organizations: run.organizations } : null,
    categories: CATEGORIES, licenses: LICENSES, statuses: STATUSES, origins: ORIGINS };
}, 'any') });

app.http('platformManualAppSave', { methods: ['PUT'], authLevel: 'anonymous', route: 'platform/manual-apps', handler: withUser(async (req, _c, user) => {
  canEdit(user);
  const b = await readJson(req);
  const c = cleanManualApp(b);
  if (c.error) throw new HttpError(400, c.error);
  const id = b.id ? String(b.id) : c.id;
  const old = await getRow(T, P, id);
  if (!b.id && old) throw new HttpError(409, `${old.name} is already on the list.`);
  if (b.id && !old) throw new HttpError(404, 'That app isn’t on the list any more.');
  await putRow(T, P, id, { ...c.value, ...(old ? {} : { origin: 'admin', status: 'manual', addedAt: iso() }), updatedAt: iso(), updatedBy: user.email || user.userId });
  await audit(GLOBAL, user.email || user.userId, old ? 'manual-app.updated' : 'manual-app.added', c.value.name);
  return { app: view(await getRow(T, P, id)) };
}, 'any') });

app.http('platformManualAppCheck', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/manual-apps/{id}/check', handler: withUser(async (req, _c, user) => {
  canEdit(user);
  const e = await getRow(T, P, String(req.params.id));
  if (!e) throw new HttpError(404, 'That app isn’t on the list any more.');
  await putRow(T, P, e.rowKey, await checkApp(e));
  return { app: view(await getRow(T, P, e.rowKey)) };
}, 'any') });

app.http('platformManualAppStatus', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/manual-apps/{id}/status', handler: withUser(async (req, _c, user) => {
  canEdit(user);
  const e = await getRow(T, P, String(req.params.id));
  if (!e) throw new HttpError(404, 'That app isn’t on the list any more.');
  const { status } = await readJson(req);
  if (!['manual', 'ignored'].includes(status)) throw new HttpError(400, 'Choose manual or ignored.');
  await putRow(T, P, e.rowKey, { status, updatedAt: iso(), updatedBy: user.email || user.userId });
  await audit(GLOBAL, user.email || user.userId, status === 'ignored' ? 'manual-app.ignored' : 'manual-app.restored', e.name);
  return { app: view(await getRow(T, P, e.rowKey)) };
}, 'any') });

// Only apps an admin added can be deleted; starter and device apps would come back, so they are ignored instead.
app.http('platformManualAppDelete', { methods: ['DELETE'], authLevel: 'anonymous', route: 'platform/manual-apps/{id}', handler: withUser(async (req, _c, user) => {
  canEdit(user);
  const e = await getRow(T, P, String(req.params.id));
  if (!e) throw new HttpError(404, 'That app isn’t on the list any more.');
  if (e.origin !== 'admin') throw new HttpError(400, 'Apps from the starter list or from customer devices come back on the next refresh. Ignore them instead.');
  await deleteRow(T, P, e.rowKey);
  await audit(GLOBAL, user.email || user.userId, 'manual-app.deleted', e.name);
  return { deleted: true };
}, 'any') });

app.http('platformManualAppsRefresh', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/manual-apps/refresh', handler: withUser(async (_r, ctx, user) => {
  canEdit(user);
  const run = await refreshManualApps({ budgetMs: 70e3, checks: 12, context: ctx });
  await audit(GLOBAL, user.email || user.userId, 'manual-apps.refreshed', `${run.added + run.fromDevices} new, ${run.checked} checked`);
  return { run };
}, 'any') });
