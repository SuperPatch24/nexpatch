// Apps > Browser extensions: force-install or allow Chrome and Edge extensions through an Intune Win32 app.
import { app } from '@azure/functions';
import { randomBytes } from 'node:crypto';
import { isFreePlan, FREE_NOT_INCLUDED } from '../lib/plans.js';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getTenant, getRow, putRow, deleteRow, listRows, audit } from '../lib/store.js';
import { graph } from '../lib/graph.js';
import { planStatus } from '../lib/plan.js';
import { anyFeatureOn, featureMessage } from '../lib/tenantsettings.js';
import { normalizeGroupInputs } from '../lib/acgroups.js';
import { buildContent } from '../lib/intunewin.js';
import { uploadContent } from '../lib/publisher.js';
import { cleanConfig, targetKey, nextHistory, packageFiles, detectionScript, appBody, appName, assignmentBody, wantedTargets, targetSig, BROWSERS } from '../lib/browserext.js';

const T = 'BrowserExtensions';
const B = '/beta/deviceAppManagement/mobileApps';
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

async function activeTenant(tid) {
  const t = await getTenant(tid);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization on the Connect page first.');
  return t;
}
function canDeploy(t) {
  if (!planStatus(t).active) throw new HttpError(402, 'Your free trial has ended. Subscribe to deploy browser extensions.');
  if (!anyFeatureOn(t, 'apps', 'packaging')) throw new HttpError(403, featureMessage('packaging'));
  if (isFreePlan(t)) throw new HttpError(403, FREE_NOT_INCLUDED('Browser extensions'));
}
const shape = r => ({ id: r.rowKey, name: r.name, mode: r.mode, targets: parse(r.targets, []), revision: Number(r.revision) || 1,
  appId: r.appId || '', appName: appName(r), groups: parse(r.groups, []), allDevices: r.allDevices === true, status: r.status || 'deployed',
  updatedAt: r.updatedAt || '', updatedBy: r.updatedBy || '', createdAt: r.createdAt || '' });
const record = r => ({ ...r, targets: parse(r.targets, []), everTargets: parse(r.everTargets, []), everForced: parse(r.everForced, []), revision: Number(r.revision) || 1 });

async function resolveGroups(tid, list) {
  const out = [];
  for (const g of normalizeGroupInputs(list)) {
    if (g.id) {
      const f = await graph(tid, `/v1.0/groups/${g.id}?$select=id,displayName`).catch(e => { if (/\(404\)/.test(String(e.message))) return null; throw e; });
      if (!f) throw new HttpError(409, `No Entra group with ID ${g.id} was found.`);
      out.push({ id: f.id, name: f.displayName });
    } else {
      const q = encodeURIComponent(`displayName eq '${g.name.replace(/'/g, "''")}'`);
      const f = (await graph(tid, `/v1.0/groups?$filter=${q}&$select=id,displayName`)).value || [];
      if (f.length !== 1) throw new HttpError(409, f.length ? `More than one group is named "${g.name}". Pick it from the list.` : `No Entra group named "${g.name}" was found.`);
      out.push({ id: f[0].id, name: f[0].displayName });
    }
  }
  return out;
}

// The wizard's config, checked, with the revision and history it would get if deployed now.
async function draft(tid, body) {
  const c = cleanConfig(body);
  if (c.errors.length) throw new HttpError(400, c.errors.join(' '));
  const all = await listRows(T, tid, 500);
  const existing = body.id ? all.find(r => r.rowKey === String(body.id)) : null;
  if (body.id && !existing) throw new HttpError(404, 'That browser extension isn’t in NexpatchOnline any more. Refresh the list.');
  const mine = new Set(c.targets.map(targetKey));
  for (const r of all) {
    if (existing && r.rowKey === existing.rowKey) continue;
    const clash = parse(r.targets, []).find(t => mine.has(targetKey(t)));
    if (clash) throw new HttpError(409, `${BROWSERS[clash.browser].label} extension ${clash.id} is already deployed as "${r.name}". Edit that one instead.`);
  }
  const prev = existing ? record(existing) : { everTargets: [], everForced: [], revision: 0 };
  const rowKey = existing?.rowKey || randomBytes(6).toString('hex');
  const r = { rowKey, name: c.name, mode: c.mode, targets: c.targets, everTargets: prev.everTargets, everForced: prev.everForced, revision: prev.revision + 1 };
  return { r, existing };
}

// GET /api/browser-extensions
app.http('browserExtList', { methods: ['GET'], authLevel: 'anonymous', route: 'browser-extensions',
  handler: withUser(async (_req, _c, user) => {
    await activeTenant(user.tenantId);
    const rows = (await listRows(T, user.tenantId, 500)).map(shape).sort((a, b) => a.name.localeCompare(b.name));
    return { extensions: rows };
  }, 'viewer') });

// POST /api/browser-extensions/preview – the package scripts for the wizard's review step. Changes nothing.
app.http('browserExtPreview', { methods: ['POST'], authLevel: 'anonymous', route: 'browser-extensions/preview',
  handler: withUser(async (req, _c, user) => {
    await activeTenant(user.tenantId);
    const { r } = await draft(user.tenantId, await readJson(req));
    return { appName: appName(r), revision: r.revision, files: { ...packageFiles(r), 'detect.ps1 (Intune detection rule)': detectionScript(r) } };
  }, 'admin') });

// POST /api/browser-extensions  { id?, name, mode, targets:[{browser,id,store}], groups, allDevices }
// Creates the Win32 app (or uploads a new revision of it), then makes its required assignments match the wizard.
app.http('browserExtDeploy', { methods: ['POST'], authLevel: 'anonymous', route: 'browser-extensions',
  handler: withUser(async (req, _c, user) => {
    const tid = user.tenantId, t = await activeTenant(tid); canDeploy(t);
    const body = await readJson(req);
    const { r, existing } = await draft(tid, body);
    const groups = await resolveGroups(tid, body.groups);
    const allDevices = body.allDevices === true;
    if (!groups.length && !allDevices) throw new HttpError(400, 'Choose at least one group (start with a pilot group), or All devices.');
    const log = [];
    const say = async m => { log.push(m); };

    let appId = existing?.appId || '', created = false;
    if (appId) {
      const live = await graph(tid, `${B}/${appId}`).catch(e => { if (/\(404\)/.test(String(e.message))) return null; throw e; });
      if (!live) { await say('The Intune app was deleted outside NexpatchOnline; creating it again'); appId = ''; }
    }
    const bodyJson = appBody(r);
    if (!appId) {
      await say(`Creating "${bodyJson.displayName}" in Intune`);
      appId = (await graph(tid, B, { method: 'POST', body: JSON.stringify(bodyJson) })).id; created = true;
    } else {
      await say(`Updating "${bodyJson.displayName}" to revision ${r.revision}`);
      const { fileName, setupFilePath, ...patch } = bodyJson;
      await graph(tid, `${B}/${appId}`, { method: 'PATCH', body: JSON.stringify(patch) });
    }
    try { await uploadContent(tid, appId, buildContent(packageFiles(r)), say, 'BrowserExtension.intunewin'); }
    catch (err) { if (created) await graph(tid, `${B}/${appId}`, { method: 'DELETE' }).catch(() => {}); throw err; }

    // Assignments: required for the chosen targets; anything else (including an earlier "uninstall") is removed.
    const wanted = wantedTargets({ groupIds: groups.map(g => g.id), allDevices });
    const want = new Set(wanted.map(targetSig));
    const current = (await graph(tid, `${B}/${appId}/assignments`)).value || [];
    let removed = 0, added = 0;
    for (const a of current) {
      if (a.intent === 'required' && want.has(targetSig(a.target))) continue;
      await graph(tid, `${B}/${appId}/assignments/${a.id}`, { method: 'DELETE' }); removed++;
    }
    const keep = new Set(current.filter(a => a.intent === 'required' && want.has(targetSig(a.target))).map(a => targetSig(a.target)));
    for (const target of wanted) {
      if (keep.has(targetSig(target))) continue;
      const payload = JSON.stringify(assignmentBody(target, 'required'));
      try { await graph(tid, `${B}/${appId}/assignments`, { method: 'POST', body: payload }); }
      catch (err) { if (!/\(400\)/.test(err.message)) throw err; await new Promise(res => setTimeout(res, 15000)); await graph(tid, `${B}/${appId}/assignments`, { method: 'POST', body: payload }); }
      added++;
    }
    await say(added || removed ? `Assignments: ${added} added${removed ? `, ${removed} removed` : ''}` : 'Assignments were already in place');

    const now = new Date().toISOString(), hist = nextHistory(r);
    await putRow(T, tid, r.rowKey, { name: r.name, mode: r.mode, targets: JSON.stringify(r.targets), everTargets: JSON.stringify(hist.everTargets), everForced: JSON.stringify(hist.everForced),
      revision: r.revision, appId, groups: JSON.stringify(groups), allDevices, status: 'deployed', updatedAt: now, updatedBy: user.email || user.userId,
      ...(existing ? {} : { createdAt: now }) }, 'Replace');
    await audit(tid, user.email || user.userId, existing ? 'updated browser extension' : 'deployed browser extension',
      `${r.name} (${r.mode === 'force' ? 'force install' : 'allowed'}; ${r.targets.map(x => `${BROWSERS[x.browser].label} ${x.id}`).join(', ')}) to ${[...groups.map(g => g.name), ...(allDevices ? ['All devices'] : [])].join(', ')}`);
    return { extension: shape(await getRow(T, tid, r.rowKey)), created, log };
  }, 'admin') });

// POST /api/browser-extensions/{id}/remove – Intune runs uninstall.cmd on the same devices.
app.http('browserExtRemove', { methods: ['POST'], authLevel: 'anonymous', route: 'browser-extensions/{id}/remove',
  handler: withUser(async (req, _c, user) => {
    const tid = user.tenantId, t = await activeTenant(tid); canDeploy(t);
    const row = await getRow(T, tid, String(req.params.id));
    if (!row) throw new HttpError(404, 'That browser extension isn’t in NexpatchOnline any more. Refresh the list.');
    if (!row.appId) throw new HttpError(409, 'This extension has no Intune app yet.');
    const current = (await graph(tid, `${B}/${row.appId}/assignments`)).value || [];
    const targets = current.length ? current.map(a => { const { deviceAndAppManagementAssignmentFilterId, deviceAndAppManagementAssignmentFilterType, ...rest } = a.target || {}; return rest; })
      : wantedTargets({ groupIds: parse(row.groups, []).map(g => g.id), allDevices: row.allDevices === true });
    for (const a of current) await graph(tid, `${B}/${row.appId}/assignments/${a.id}`, { method: 'DELETE' });
    const seen = new Set();
    for (const target of targets) {
      if (/exclusion/i.test(target['@odata.type'] || '') || seen.has(targetSig(target))) continue;
      seen.add(targetSig(target));
      await graph(tid, `${B}/${row.appId}/assignments`, { method: 'POST', body: JSON.stringify(assignmentBody(target, 'uninstall')) });
    }
    await putRow(T, tid, row.rowKey, { status: 'removing', updatedAt: new Date().toISOString(), updatedBy: user.email || user.userId });
    await audit(tid, user.email || user.userId, 'removed browser extension from devices', row.name);
    return { extension: shape(await getRow(T, tid, row.rowKey)), log: [`Assigned "${appName(row)}" as Uninstall to ${seen.size} target${seen.size === 1 ? '' : 's'}`] };
  }, 'admin') });

// DELETE /api/browser-extensions/{id} – deletes the Intune app. Only after Remove from devices, so no device is left with the setting.
app.http('browserExtDelete', { methods: ['DELETE'], authLevel: 'anonymous', route: 'browser-extensions/{id}',
  handler: withUser(async (req, _c, user) => {
    const tid = user.tenantId; await activeTenant(tid);
    const row = await getRow(T, tid, String(req.params.id));
    if (!row) return { deleted: true };
    if (row.appId && row.status !== 'removing') throw new HttpError(409, 'Remove it from devices first, and give devices a day to check in. Otherwise they keep the extension setting.');
    if (row.appId) await graph(tid, `${B}/${row.appId}`, { method: 'DELETE' }).catch(e => { if (!/\(404\)/.test(String(e.message))) throw e; });
    await deleteRow(T, tid, row.rowKey);
    await audit(tid, user.email || user.userId, 'deleted browser extension app', row.name);
    return { deleted: true };
  }, 'admin') });
