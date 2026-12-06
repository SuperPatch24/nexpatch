// Intune configuration backup: nightly snapshots, change alerts and one-click restore (lib/configbackup*.js).
import { app } from '@azure/functions';
import { gzipSync, gunzipSync } from 'node:zlib';
import { withUser, HttpError, readJson, json } from '../lib/http.js';
import { getRow, putRow, deleteRow, listRows, getTenant, saveTenant, listActiveTenants, listMemberRows, audit } from '../lib/store.js';
import { container } from '../lib/blobs.js';
import { graph, graphAllAs } from '../lib/graph.js';
import { rateLimit } from '../lib/ratelimit.js';
import { sendEmail, emailIsConfigured, escapeHtml } from '../lib/email.js';
import { accessOf } from '../lib/tenantsettings.js';
import { planStatus } from '../lib/plan.js';
import { TYPES, TYPE_KEYS, isType, CB_BUNDLE, CB_CONTAINER, CB_RETENTION_DAYS, CB_CHANGE_DAYS, compareSnapshots, actorsFrom, snapshotKey, snapshotBlob,
  isSnapshotKey, summarize, cleanSettings, alertable, SETTINGS_DEFAULT, parseGroups, MAX_ALERT_RECIPIENTS, targetLabel, canRecreate, diffItems, configBackupOn, CB_NOT_ON } from '../lib/configbackup.js';
import { takeSnapshot, auditSince, restoreItem, readItem } from '../lib/configbackup-run.js';

const SNAPS = 'ConfigSnapshots', CHANGES = 'ConfigChanges';
const SITE = () => String(process.env.PUBLIC_APP_URL || process.env.WEBSITE_URL || 'https://nexpatchonline.com').replace(/\/$/, '');
const by = user => user.email || user.userId;

// Graph for one organization, signed in with the Configuration backup app registration.
export function graphFor(tenantId) {
  const all = graphAllAs(CB_BUNDLE);
  const send = method => (path, body) => graph(tenantId, path, { bundle: CB_BUNDLE, method, body: JSON.stringify(body ?? {}) });
  return { get: path => graph(tenantId, path, { bundle: CB_BUNDLE }), all: path => all(tenantId, path), post: send('POST'), patch: send('PATCH'), put: send('PUT') };
}

async function saveSnapshotBlob(tenantId, rk, snap) {
  const buf = gzipSync(Buffer.from(JSON.stringify(snap)));
  await (await container(CB_CONTAINER)).getBlockBlobClient(snapshotBlob(tenantId, rk)).uploadData(buf, { blobHTTPHeaders: { blobContentType: 'application/json', blobContentEncoding: 'gzip' } });
  return buf.length;
}
async function loadSnapshot(tenantId, rk) {
  try { return JSON.parse(gunzipSync(await (await container(CB_CONTAINER)).getBlockBlobClient(snapshotBlob(tenantId, rk)).downloadToBuffer()).toString('utf8')); }
  catch (e) { if (e.statusCode === 404) return null; throw e; }
}
const settingsOf = t => ({ alert: t?.cbAlert || SETTINGS_DEFAULT.alert, alertAdmins: t?.cbAlertAdmins !== false, alertEmails: t?.cbAlertEmails || '', alertGroups: parseGroups(t?.cbAlertGroups) });

// Who gets the alert: owners and admins, extra addresses, and the members of the chosen Entra groups (nested groups
// included; people without a mailbox are left out). A group that can't be read is reported, not fatal.
export async function alertRecipients(tenantId, s, g = graphFor(tenantId)) {
  const out = new Set(String(s.alertEmails || '').split(',').filter(Boolean)), problems = [];
  if (s.alertAdmins) for (const m of await listMemberRows(tenantId)) if (m.kind === 'member' && ['owner', 'admin'].includes(m.role) && m.email) out.add(String(m.email).toLowerCase());
  for (const grp of s.alertGroups || []) {
    try {
      for (const u of await g.all(`/v1.0/groups/${grp.id}/transitiveMembers/microsoft.graph.user?$select=mail,userPrincipalName&$top=999`)) {
        const e = String(u.mail || '').trim().toLowerCase();
        if (u.accountEnabled !== false && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) out.add(e);
      }
    } catch (e) { problems.push(`${grp.name || grp.id}: ${String(e.message || e).slice(0, 160)}`); }
  }
  return { to: [...out].slice(0, MAX_ALERT_RECIPIENTS), total: out.size, problems };
}
const KIND = { added: 'Added', changed: 'Changed', deleted: 'Deleted' };
async function sendAlert(t, changes, context) {
  const s = settingsOf(t), list = alertable(changes, s.alert);
  if (!list.length || !emailIsConfigured()) return 0;
  const { to, problems } = await alertRecipients(t.rowKey, s);
  if (problems.length) await saveTenant(t.rowKey, { cbAlertError: problems.join('; ').slice(0, 500) }).catch(() => {});
  if (!to.length) return 0;
  const deleted = list.filter(c => c.kind === 'deleted').length;
  const org = t.displayName || t.name || 'your organization';
  const rows = list.slice(0, 40).map(c => `<tr><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb"><b style="color:${c.kind === 'deleted' ? '#b42318' : c.kind === 'added' ? '#067647' : '#1d4ed8'}">${KIND[c.kind]}</b></td><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb">${escapeHtml(c.name)}<br><span style="color:#667085;font-size:12px">${escapeHtml(TYPES[c.type]?.label || c.type)}${c.actor ? ' · by ' + escapeHtml(c.actor) : ''}</span></td></tr>`).join('');
  const link = `${SITE()}/#config-backup`;
  const subject = `${org}: ${list.length} Intune change${list.length === 1 ? '' : 's'}${deleted ? ` (${deleted} deleted)` : ''}`;
  const r = await sendEmail({ to: to.map(email => ({ email })), subject, tags: ['nexpatchonline', 'config-backup'],
    htmlContent: `<div style="font-family:Arial,sans-serif;max-width:640px;margin:auto"><h2>Intune changes in ${escapeHtml(org)}</h2><p>NexpatchOnline found these changes since the previous backup. Every earlier version is kept, so you can restore any of them.</p><table style="border-collapse:collapse;width:100%;font-size:14px">${rows}</table>${list.length > 40 ? `<p>And ${list.length - 40} more.</p>` : ''}<p><a href="${link}" style="display:inline-block;background:#3346E0;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Review and restore</a></p><p style="color:#667085;font-size:12px">You get this because you are an administrator of ${escapeHtml(org)} on NexpatchOnline. Change who gets these emails under Configuration backup → Alerts.</p></div>`,
    textContent: `Intune changes in ${org}:\n` + list.slice(0, 40).map(c => `- ${KIND[c.kind]}: ${c.name} (${TYPES[c.type]?.label || c.type})${c.actor ? ' by ' + c.actor : ''}`).join('\n') + `\n\nReview and restore: ${link}` }, context).catch(() => ({ sent: false }));
  return r?.sent === false ? 0 : to.length;
}

// One backup run for one organization: snapshot, compare with the last one, record and alert, prune old ones.
export async function runBackup(tenantId, { trigger = 'nightly', budgetMs = 150000, context = console } = {}) {
  const t = await getTenant(tenantId);
  const g = graphFor(tenantId);
  const [prevRow] = await listRows(SNAPS, tenantId, 1);
  const prev = prevRow ? await loadSnapshot(tenantId, prevRow.rowKey).catch(() => null) : null;
  const snap = await takeSnapshot(g, { tenantId, budgetMs, previousGroups: prev?.groups || {} });
  if (!snap.items.length && Object.values(snap.types).every(v => v.error)) {
    const why = Object.values(snap.types)[0]?.error || 'Intune couldn’t be read.';
    await saveTenant(tenantId, { cbFailAt: snap.takenAt, cbLastStatus: 'failed', cbLastError: why.slice(0, 300) });
    throw new HttpError(502, `The backup couldn’t read Intune: ${why}`);
  }
  const changes = compareSnapshots(prev, snap);
  if (changes.length) {
    const actors = actorsFrom(await auditSince(g, prev?.takenAt));
    for (const c of changes) { const a = actors.get(String(c.id).toLowerCase()); if (a) Object.assign(c, { actor: a.actor, activity: a.activity, actedAt: a.at }); }
  }
  const rk = snapshotKey(snap.takenAt), sum = summarize(snap);
  const bytes = await saveSnapshotBlob(tenantId, rk, snap);
  const count = k => changes.filter(c => c.kind === k).length;
  await putRow(SNAPS, tenantId, rk, { takenAt: snap.takenAt, trigger, items: sum.items, counts: JSON.stringify(sum.counts), errors: JSON.stringify(sum.errors), partial: !!snap.partial,
    first: !prev, changes: changes.length, added: count('added'), changed: count('changed'), deleted: count('deleted'), bytes }, 'Replace');
  let i = 0;
  for (const c of changes) {
    await putRow(CHANGES, tenantId, `${rk}_${String(i++).padStart(4, '0')}`, { at: snap.takenAt, snapshot: rk, previous: prevRow?.rowKey || '', kind: c.kind, type: c.type, itemId: c.id,
      name: String(c.name).slice(0, 300), renamedFrom: c.renamedFrom || '', actor: c.actor || '', activity: c.activity || '', actedAt: c.actedAt || '',
      fields: JSON.stringify(c.fields || []).slice(0, 30000), more: c.more || 0, assignmentsChanged: !!c.assignmentsChanged }, 'Replace');
  }
  const alerted = prev ? await sendAlert({ ...t, rowKey: tenantId }, changes, context) : 0;
  await saveTenant(tenantId, { cbLastAt: snap.takenAt, cbLastStatus: snap.partial ? 'partial' : 'ok', cbLastError: snap.partial ? JSON.stringify(sum.errors).slice(0, 300) : '', cbLastChanges: changes.length });
  await prune(tenantId).catch(e => context.warn?.(`Backup prune for ${tenantId}: ${e.message}`));
  return { snapshot: rk, takenAt: snap.takenAt, items: sum.items, errors: sum.errors, changes: changes.length, added: count('added'), changed: count('changed'), deleted: count('deleted'), alerted, first: !prev };
}

async function prune(tenantId, now = Date.now()) {
  const cutoff = now - CB_RETENTION_DAYS * 864e5, changeCutoff = now - CB_CHANGE_DAYS * 864e5;
  const rows = await listRows(SNAPS, tenantId, 5000);
  const c = await container(CB_CONTAINER);
  for (const r of rows.slice(1)) if (Date.parse(r.takenAt) < cutoff) { await c.getBlockBlobClient(snapshotBlob(tenantId, r.rowKey)).deleteIfExists(); await deleteRow(SNAPS, tenantId, r.rowKey); }
  for (const r of await listRows(CHANGES, tenantId, 20000)) if (Date.parse(r.at) < changeCutoff) await deleteRow(CHANGES, tenantId, r.rowKey);
}

async function requireOn(user) {
  const t = await getTenant(user.tenantId);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  if (!configBackupOn(t)) throw new HttpError(402, CB_NOT_ON, 'FEATURE_OFF');
  return t;
}
const snapView = r => ({ id: r.rowKey, takenAt: r.takenAt, trigger: r.trigger, items: r.items, counts: JSON.parse(r.counts || '{}'), errors: JSON.parse(r.errors || '{}'),
  partial: r.partial === true, first: r.first === true, changes: r.changes || 0, added: r.added || 0, changed: r.changed || 0, deleted: r.deleted || 0 });
const changeView = r => ({ id: r.rowKey, at: r.at, snapshot: r.snapshot, previous: r.previous, kind: r.kind, type: r.type, typeLabel: TYPES[r.type]?.label || r.type, itemId: r.itemId,
  name: r.name, renamedFrom: r.renamedFrom || '', actor: r.actor || '', activity: r.activity || '', actedAt: r.actedAt || null, fields: JSON.parse(r.fields || '[]'), more: r.more || 0,
  assignmentsChanged: r.assignmentsChanged === true, restoredBy: r.restoredBy || '', restoredAt: r.restoredAt || null, restoreNote: r.restoreNote || '' });
const loadSnap = async (user, rk) => {
  if (!isSnapshotKey(rk)) throw new HttpError(400, 'That backup wasn’t found.');
  const s = await loadSnapshot(user.tenantId, rk);
  if (!s) throw new HttpError(404, 'That backup wasn’t found. It may be older than the ' + CB_RETENTION_DAYS + ' days that are kept.');
  return s;
};

app.http('configBackupOverview', { methods: ['GET'], authLevel: 'anonymous', route: 'config-backup', handler: withUser(async (_r, _c, user) => {
  const t = await getTenant(user.tenantId);
  const on = configBackupOn(t);
  const snaps = on ? (await listRows(SNAPS, user.tenantId, 120)).map(snapView) : [];
  return { enabled: on, message: on ? '' : CB_NOT_ON, settings: settingsOf(t), emailConfigured: emailIsConfigured(), retentionDays: CB_RETENTION_DAYS,
    alertError: t?.cbAlertError || '', last: t?.cbLastAt || t?.cbFailAt ? { at: t.cbLastAt || null, failedAt: t.cbLastStatus === 'failed' ? t.cbFailAt || null : null, status: t.cbLastStatus || '', error: t.cbLastError || '', changes: t.cbLastChanges || 0 } : null,
    types: Object.fromEntries(TYPE_KEYS.map(k => [k, TYPES[k].label])), snapshots: snaps };
}) });

app.http('configBackupChanges', { methods: ['GET'], authLevel: 'anonymous', route: 'config-backup/changes', handler: withUser(async (req, _c, user) => {
  await requireOn(user);
  const days = Math.min(CB_CHANGE_DAYS, Math.max(1, Number(req.query.get('days')) || 30)), since = Date.now() - days * 864e5;
  const rows = (await listRows(CHANGES, user.tenantId, 5000)).filter(r => Date.parse(r.at) >= since);
  return { days, changes: rows.map(changeView) };
}) });

app.http('configBackupRun', { methods: ['POST'], authLevel: 'anonymous', route: 'config-backup/run', handler: withUser(async (_r, context, user) => {
  await requireOn(user);
  await rateLimit('cbRun', user.tenantId);
  const r = await runBackup(user.tenantId, { trigger: by(user), budgetMs: 200000, context });
  await audit(user.tenantId, by(user), 'configbackup.run', `${r.items} items, ${r.changes} changes`);
  return r;
}, 'admin') });

app.http('configBackupSettings', { methods: ['PUT'], authLevel: 'anonymous', route: 'config-backup/settings', handler: withUser(async (req, _c, user) => {
  await requireOn(user);
  const c = cleanSettings(await readJson(req)); if (c.error) throw new HttpError(400, c.error);
  await saveTenant(user.tenantId, { cbAlert: c.value.alert, cbAlertAdmins: c.value.alertAdmins, cbAlertEmails: c.value.alertEmails, cbAlertGroups: JSON.stringify(c.value.alertGroups), cbAlertError: '' });
  await audit(user.tenantId, by(user), 'configbackup.settings', `Alerts: ${c.value.alert}` + (c.value.alertGroups.length ? `; groups: ${c.value.alertGroups.map(g => g.name || g.id).join(', ')}` : ''));
  return { settings: c.value };
}, 'admin') });

// Sends a test alert to everyone who would get one, so admins can check the groups and addresses.
app.http('configBackupTestAlert', { methods: ['POST'], authLevel: 'anonymous', route: 'config-backup/settings/test', handler: withUser(async (_r, context, user) => {
  const t = await requireOn(user);
  await rateLimit('cbRun', user.tenantId);
  if (!emailIsConfigured()) throw new HttpError(503, 'Email sending isn’t set up on NexpatchOnline yet.');
  const { to, total, problems } = await alertRecipients(user.tenantId, settingsOf(t));
  if (!to.length) throw new HttpError(400, 'Nobody would get the alert. Add owners and admins, a group or an email address.' + (problems.length ? ' ' + problems.join('; ') : ''));
  const org = t.displayName || t.name || 'your organization';
  const r = await sendEmail({ to: to.map(email => ({ email })), subject: `${org}: test of Intune change alerts`, tags: ['nexpatchonline', 'config-backup'],
    htmlContent: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto"><h2>Intune change alerts work</h2><p>${escapeHtml(by(user))} sent this test from NexpatchOnline. You will get an email like this when the nightly backup of ${escapeHtml(org)} finds changes in Intune.</p></div>`,
    textContent: `${by(user)} sent this test from NexpatchOnline. You will get an email when the nightly backup of ${org} finds changes in Intune.` }, context).catch(() => ({ sent: false }));
  if (r?.sent === false) throw new HttpError(502, 'The test email couldn’t be sent. Try again in a minute.');
  await audit(user.tenantId, by(user), 'configbackup.testalert', `${to.length} recipient(s)`);
  return { sent: to.length, capped: total > to.length, problems };
}, 'admin') });

// What a backup holds, without the full settings.
app.http('configBackupSnapshot', { methods: ['GET'], authLevel: 'anonymous', route: 'config-backup/snapshots/{id}', handler: withUser(async (req, _c, user) => {
  await requireOn(user);
  const s = await loadSnap(user, req.params.id);
  return { id: req.params.id, takenAt: s.takenAt, partial: !!s.partial,
    types: Object.fromEntries(TYPE_KEYS.map(k => [k, { label: TYPES[k].label, count: s.types?.[k]?.count || 0, error: s.types?.[k]?.error || '' }])),
    items: s.items.map(i => ({ type: i.type, id: i.id, name: i.name, odataType: i.odataType, lastModified: i.lastModified, hash: i.hash, canRecreate: canRecreate(i),
      targets: (i.assignments || []).map(a => targetLabel(a.target, s.groups) + (a.intent ? ` (${a.intent})` : '')) })) };
}) });

app.http('configBackupItem', { methods: ['GET'], authLevel: 'anonymous', route: 'config-backup/snapshots/{id}/items/{type}/{item}', handler: withUser(async (req, _c, user) => {
  await requireOn(user);
  if (!isType(req.params.type)) throw new HttpError(400, 'Unknown item type.');
  const s = await loadSnap(user, req.params.id);
  const i = s.items.find(x => x.type === req.params.type && x.id === req.params.item);
  if (!i) throw new HttpError(404, 'That item isn’t in this backup.');
  const out = { item: { ...i, targets: (i.assignments || []).map(a => targetLabel(a.target, s.groups) + (a.intent ? ` (${a.intent})` : '')) }, takenAt: s.takenAt, canRecreate: canRecreate(i) };
  // Compare with Intune now (?compare=1).
  if (req.query.get('compare') === '1') {
    const live = await readItem(graphFor(user.tenantId), i.type, i.id);
    out.live = live ? { exists: true, same: live.hash === i.hash, name: live.name, ...diffItems(i, live, { groups: s.groups, max: 60 }) } : { exists: false };
  }
  return out;
}) });

app.http('configBackupDownload', { methods: ['GET'], authLevel: 'anonymous', route: 'config-backup/snapshots/{id}/download', handler: withUser(async (req, _c, user) => {
  await requireOn(user);
  const s = await loadSnap(user, req.params.id);
  await audit(user.tenantId, by(user), 'configbackup.download', s.takenAt);
  return json(200, s, { headers: { 'Content-Disposition': `attachment; filename="intune-backup-${s.takenAt.slice(0, 10)}.json"` } });
}, 'admin') });

app.http('configBackupRestore', { methods: ['POST'], authLevel: 'anonymous', route: 'config-backup/restore', handler: withUser(async (req, _c, user) => {
  await requireOn(user);
  await rateLimit('cbRestore', user.tenantId);
  const b = await readJson(req);
  if (!isType(b.type)) throw new HttpError(400, 'Unknown item type.');
  const s = await loadSnap(user, String(b.snapshot || ''));
  const item = s.items.find(x => x.type === b.type && x.id === String(b.id || ''));
  if (!item) throw new HttpError(404, 'That item isn’t in this backup.');
  const mode = b.mode === 'copy' ? 'copy' : 'auto';
  let r;
  try { r = await restoreItem(graphFor(user.tenantId), item, { mode, withAssignments: b.assignments !== false }); }
  catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(400, String(e.message || e)); }
  const what = { rolledBack: 'Put back to the version from', recreated: 'Created again from', copied: 'Restored as a copy from', assignmentsOnly: 'Assignments put back from' }[r.action] || 'Restored from';
  await audit(user.tenantId, by(user), 'configbackup.restore', `${what} ${s.takenAt.slice(0, 16).replace('T', ' ')} UTC: ${item.name} (${TYPES[item.type].label})`);
  if (b.change && /^\d{13}_\d{4}$/.test(String(b.change))) await putRow(CHANGES, user.tenantId, String(b.change), { restoredBy: by(user), restoredAt: new Date().toISOString(), restoreNote: `${what} ${s.takenAt.slice(0, 10)}` }).catch(() => {});
  return { ...r, message: `${what} the backup of ${new Date(s.takenAt).toUTCString().slice(0, 22)}.` + (r.skippedGroups.length ? ` ${r.skippedGroups.length} assignment${r.skippedGroups.length === 1 ? '' : 's'} to deleted groups were skipped.` : '') };
}, 'admin') });

// Every 20 minutes, back up the organizations that are due (once a day each), within one run's time.
app.timer('configBackupNightly', { schedule: '0 */20 * * * *', handler: async (_t, context) => {
  const start = Date.now();
  const due = (await listActiveTenants()).filter(t => planStatus(t).active && accessOf(t) === 'active' && configBackupOn(t)
    && (!t.cbLastAt || Date.now() - Date.parse(t.cbLastAt) > 22 * 3600e3) && (!t.cbFailAt || Date.now() - Date.parse(t.cbFailAt) > 3 * 3600e3))
    .sort((a, b) => String(a.cbLastAt || '').localeCompare(String(b.cbLastAt || '')));
  for (const t of due) {
    if (Date.now() - start > 90000) break;
    try { const r = await runBackup(t.rowKey, { trigger: 'nightly', budgetMs: 150000, context }); context.log(`Config backup ${t.rowKey}: ${r.items} items, ${r.changes} changes`); }
    catch (e) { context.warn(`Config backup ${t.rowKey} failed: ${e.message}`); await saveTenant(t.rowKey, { cbFailAt: new Date().toISOString(), cbLastStatus: 'failed', cbLastError: String(e.message).slice(0, 300) }).catch(() => {}); }
  }
} });
