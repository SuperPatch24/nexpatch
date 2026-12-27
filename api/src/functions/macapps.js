// Mac apps (Catalog → Mac apps): install and keep Mac apps up to date with Intune macOS shell scripts that run the
// pinned, checksum-verified Installomator. Uses the "Mac apps" permission bundle.
//   GET    /api/macapps[?status=1]   the verified Mac catalog and what this organization deployed (viewer)
//   POST   /api/macapps              deploy or change one app: { label, groups, frequency, whenOpen } (admin)
//   DELETE /api/macapps/{label}      stop managing it and delete the script from Intune (admin)
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRow, deleteRow, listRows, getTenant, saveTenant, audit } from '../lib/store.js';
import { graph as graphCore, graphAs } from '../lib/graph.js';
import { MAC_APPS, macApp, macScript, FREQUENCIES, WHEN_OPEN, INSTALLOMATOR } from '../lib/maccatalog.js';
import { planStatus } from '../lib/plan.js';
import { featureOn, featureMessage } from '../lib/tenantsettings.js';

const graph = graphAs('macapps');
const S = '/beta/deviceManagement/deviceShellScripts', TABLE = 'MacApps', iso = () => new Date().toISOString();
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const permHelp = err => { if (/\(403\)|Forbidden|Authorization/i.test(String(err?.message))) throw new HttpError(403, 'NexpatchOnline doesn’t have the Mac apps permission in your organization yet. Approve “Mac apps” on the Connect page, then try again.'); throw err; };

async function resolveGroups(tid, list) {
  const out = [];
  for (const v of (Array.isArray(list) ? list : []).map(x => String(x?.id || x?.name || x || '').trim()).filter(Boolean).slice(0, 10)) {
    if (GUID.test(v)) { const g = await graphCore(tid, `/v1.0/groups/${v}?$select=id,displayName`).catch(() => null); if (!g) throw new HttpError(409, `No Entra group with ID ${v} was found.`); out.push({ id: g.id, name: g.displayName }); continue; }
    const f = (await graphCore(tid, `/v1.0/groups?$filter=${encodeURIComponent(`displayName eq '${v.replace(/'/g, "''")}'`)}&$select=id,displayName`)).value || [];
    if (f.length !== 1) throw new HttpError(409, f.length ? `More than one group is named “${v}”. Use its object ID.` : `No Entra group named “${v}” was found.`);
    out.push({ id: f[0].id, name: f[0].displayName });
  }
  return out;
}
const shape = r => ({ label: r.rowKey, scriptId: r.scriptId, groups: JSON.parse(r.groupsJson || '[]'), frequency: r.frequency, whenOpen: r.whenOpen, createdAt: r.createdAt, createdBy: r.createdBy, updatedAt: r.updatedAt || '' });

app.http('macAppsList', { methods: ['GET'], authLevel: 'anonymous', route: 'macapps', handler: withUser(async (req, _c, user) => {
  const rows = (await listRows(TABLE, user.tenantId, 500)).map(shape);
  if (req.query.get('status') === '1') {
    for (const r of rows) {
      try { const s = await graph(user.tenantId, `${S}/${r.scriptId}/runSummary`); r.status = { ok: s.successDeviceCount || 0, failed: s.errorDeviceCount || 0, pending: (s.pendingDeviceCount || 0) + (s.notApplicableDeviceCount || 0) }; }
      catch (e) { r.status = { error: /\(404\)/.test(String(e.message)) ? 'The script is no longer in Intune.' : String(e.message).slice(0, 160) }; }
    }
  }
  return { apps: MAC_APPS, deployed: rows, frequencies: FREQUENCIES, whenOpen: WHEN_OPEN, installomator: { version: INSTALLOMATOR.version, url: INSTALLOMATOR.url, sha256: INSTALLOMATOR.sha256 } };
}, 'viewer') });

app.http('macAppsDeploy', { methods: ['POST'], authLevel: 'anonymous', route: 'macapps', handler: withUser(async (req, _c, user) => {
  const tid = user.tenantId, t = await getTenant(tid);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  if (!planStatus(t).active) throw new HttpError(402, 'Your plan has ended. Renew to deploy apps.');
  if (!featureOn(t, 'apps')) throw new HttpError(403, featureMessage('apps'));
  const b = await readJson(req), a = macApp(String(b.label || ''));
  if (!a) throw new HttpError(400, 'Choose an app from the Mac list.');
  const frequency = FREQUENCIES[b.frequency] ? b.frequency : 'P1D', whenOpen = WHEN_OPEN[b.whenOpen] ? b.whenOpen : 'prompt_user';
  const groups = await resolveGroups(tid, b.groups);
  if (!groups.length) throw new HttpError(400, 'Choose at least one group of Macs or users.');
  if (t.macApps !== true && t.macApps !== 'true') await saveTenant(tid, { macApps: true });
  const body = { '@odata.type': '#microsoft.graph.deviceShellScript', displayName: `NexpatchOnline – ${a.name}`, description: `Installs and updates ${a.name} with Installomator ${INSTALLOMATOR.version} (label ${a.label}). Created by NexpatchOnline.`,
    scriptContent: Buffer.from(macScript(a.label, { whenOpen })).toString('base64'), runAsAccount: 'system', fileName: `nexpatch-${a.label}.sh`, executionFrequency: frequency, retryCount: 2, blockExecutionNotifications: true };
  const prev = await getRow(TABLE, tid, a.label);
  let scriptId = prev?.scriptId;
  try {
    if (scriptId) await graph(tid, `${S}/${scriptId}`, { method: 'PATCH', body: JSON.stringify(body) }).catch(async e => { if (/\(404\)/.test(String(e.message))) scriptId = null; else throw e; });
    if (!scriptId) scriptId = (await graph(tid, S, { method: 'POST', body: JSON.stringify(body) })).id;
    await graph(tid, `${S}/${scriptId}/assign`, { method: 'POST', body: JSON.stringify({ deviceManagementScriptAssignments: groups.map(g => ({ '@odata.type': '#microsoft.graph.deviceManagementScriptAssignment', target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: g.id } })) }) });
  } catch (e) { permHelp(e); }
  await putRow(TABLE, tid, a.label, { scriptId, groupsJson: JSON.stringify(groups), frequency, whenOpen, ...(prev ? { updatedAt: iso(), updatedBy: user.email || user.userId } : { createdAt: iso(), createdBy: user.email || user.userId }) });
  await audit(tid, user.email || user.userId, prev ? 'changed Mac app' : 'deployed Mac app', `${a.name} → ${groups.map(g => g.name).join(', ')} (${FREQUENCIES[frequency]})`);
  return { deployed: shape(await getRow(TABLE, tid, a.label)) };
}, 'admin') });

app.http('macAppsRemove', { methods: ['DELETE'], authLevel: 'anonymous', route: 'macapps/{label}', handler: withUser(async (req, _c, user) => {
  const tid = user.tenantId, label = String(req.params.label || ''), row = await getRow(TABLE, tid, label);
  if (!row) throw new HttpError(404, 'That Mac app isn’t deployed.');
  let removed = 'already-gone';
  try {
    const s = await graph(tid, `${S}/${row.scriptId}?$select=id,description`).catch(e => { if (/\(404\)/.test(String(e.message))) return null; throw e; });
    if (s && /NexpatchOnline/.test(s.description || '')) { await graph(tid, `${S}/${row.scriptId}`, { method: 'DELETE' }); removed = 'removed'; } else if (s) removed = 'not-ours';
  } catch (e) { permHelp(e); }
  await deleteRow(TABLE, tid, label);
  await audit(tid, user.email || user.userId, 'removed Mac app', `${macApp(label)?.name || label}: ${removed}`);
  return { status: removed, message: removed === 'removed' ? 'Removed from Intune. Macs keep the app; it just won’t be updated by NexpatchOnline any more.' : removed === 'not-ours' ? 'The script in Intune wasn’t made by NexpatchOnline, so it was left there.' : 'It was already gone from Intune.' };
}, 'admin') });
