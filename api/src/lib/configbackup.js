// Intune configuration backup: nightly snapshots of a company's Intune policies, apps and compliance settings,
// change alerts, and one-click restore. Pure helpers (no Azure SDK) so they are easy to test; Graph calls are in
// lib/configbackup-run.js and the routes in functions/configbackup.js.
//
// A snapshot is one gzip JSON blob per run: { version, tenantId, takenAt, types: { key: { count, error } },
// groups: { id: name }, items: [{ type, id, name, odataType, lastModified, hash, body, assignments, secrets }] }.
// Items are compared by hash between snapshots; a type that failed in either snapshot is never reported as deleted.
import { createHash } from 'node:crypto';
import { isFreePlan } from './plans.js';

export const CB_BUNDLE = 'configbackup';
export const CB_CONTAINER = process.env.CONFIG_BACKUP_CONTAINER || 'configbackup';
export const CB_RETENTION_DAYS = Math.max(14, Number(process.env.CONFIG_BACKUP_RETENTION_DAYS) || 90);
export const CB_CHANGE_DAYS = 365;
export const SNAPSHOT_VERSION = 1;

const B = '/beta/deviceManagement', A = '/beta/deviceAppManagement';
const GRAPH = 'https://graph.microsoft.com/beta/deviceManagement';

// What is backed up. rollback: how an item that still exists is put back to a snapshot's version.
//   patch: PATCH the item; put: PUT the whole item; definitionValues: replace the administrative template's values;
//   assignmentsOnly: only the assignments are put back (apps: the installer itself can't be restored from a backup).
// assign: the property name the item's /assign action expects (null: the item has no assignments).
export const TYPES = {
  deviceConfigurations: { label: 'Configuration profiles', base: `${B}/deviceConfigurations`, nameKey: 'displayName', assign: 'assignments', rollback: 'patch' },
  settingsCatalog: { label: 'Settings catalog and endpoint security', base: `${B}/configurationPolicies`, nameKey: 'name', assign: 'assignments', rollback: 'put' },
  compliance: { label: 'Compliance policies', base: `${B}/deviceCompliancePolicies`, list: '?$expand=scheduledActionsForRule($expand=scheduledActionConfigurations)', nameKey: 'displayName', assign: 'assignments', rollback: 'patch' },
  adminTemplates: { label: 'Administrative templates', base: `${B}/groupPolicyConfigurations`, nameKey: 'displayName', assign: 'assignments', rollback: 'definitionValues' },
  scripts: { label: 'PowerShell scripts', base: `${B}/deviceManagementScripts`, nameKey: 'displayName', assign: 'deviceManagementScriptAssignments', rollback: 'patch' },
  remediations: { label: 'Remediations', base: `${B}/deviceHealthScripts`, nameKey: 'displayName', assign: 'deviceHealthScriptAssignments', rollback: 'patch' },
  featureUpdates: { label: 'Windows feature updates', base: `${B}/windowsFeatureUpdateProfiles`, nameKey: 'displayName', assign: 'assignments', rollback: 'patch' },
  filters: { label: 'Assignment filters', base: `${B}/assignmentFilters`, nameKey: 'displayName', assign: null, rollback: 'patch' },
  iosAppProtection: { label: 'App protection (iOS/iPadOS)', base: `${A}/iosManagedAppProtections`, list: '?$expand=apps', nameKey: 'displayName', assign: 'assignments', rollback: 'patch', targetApps: true },
  androidAppProtection: { label: 'App protection (Android)', base: `${A}/androidManagedAppProtections`, list: '?$expand=apps', nameKey: 'displayName', assign: 'assignments', rollback: 'patch', targetApps: true },
  apps: { label: 'Apps and their assignments', base: `${A}/mobileApps`, nameKey: 'displayName', assign: 'mobileAppAssignments', rollback: 'assignmentsOnly' }
};
export const TYPE_KEYS = Object.keys(TYPES);
export const isType = k => Object.prototype.hasOwnProperty.call(TYPES, k);

// Items Microsoft owns or that NexpatchOnline can't meaningfully back up.
export function skipItem(type, x) {
  if (type === 'remediations') return x.publisher === 'Microsoft' || x.isGlobalScript === true;
  if (type === 'apps') return /managed(IOS|Android)StoreApp$/.test(x['@odata.type'] || '') && x.appAvailability === 'global';
  return false;
}

// ---- Cleaning ----
// Fields Intune sets itself: never compared, never sent back.
export const VOLATILE = new Set(['id', 'createdDateTime', 'lastModifiedDateTime', 'version', 'supportsScopeTags', 'isAssigned', 'settingCount',
  'creationSource', 'uploadState', 'publishingState', 'committedContentVersion', 'size', 'dependentAppCount', 'supersedingAppCount',
  'supersededAppCount', 'largeIcon', 'deployedAppCount', 'assignments', 'deviceStatusOverview', 'userStatusOverview', 'priorityMetaData',
  'isGlobalScript', 'highestAvailableVersion', 'deviceHealthScriptType', 'payloads', 'endOfSupportDate', 'deployableContentDisplayName']);
const META = k => k === '@odata.context' || k === '@odata.etag' || /@odata\.(context|navigationLink|associationLink|nextLink|count)$/.test(k);

// Removes Graph metadata everywhere and Intune's own fields at the top level.
export function cleanBody(obj) {
  const strip = v => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([k]) => !META(k)).map(([k, x]) => [k, strip(x)])) : v;
  const out = strip(obj || {});
  for (const k of VOLATILE) delete out[k];
  return out;
}
export function cleanAssignment(a) {
  const t = a?.target || {};
  const target = { '@odata.type': t['@odata.type'] };
  for (const k of ['groupId', 'deviceAndAppManagementAssignmentFilterId', 'deviceAndAppManagementAssignmentFilterType', 'collectionId']) if (t[k]) target[k] = t[k];
  const out = { target };
  for (const k of ['intent', 'settings', 'runRemediationScript', 'runSchedule', '@odata.type']) if (a?.[k] !== undefined && a[k] !== null) out[k] = k === 'settings' ? cleanBody(a[k]) : a[k];
  return out;
}

// ---- Hash and diff ----
const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
const assignKey = a => JSON.stringify(stable(a));
export function itemHash(body, assignments = []) {
  const b = { ...body }; for (const k of VOLATILE) delete b[k];
  const as = (assignments || []).map(assignKey).sort();
  return createHash('sha256').update(JSON.stringify(stable({ b, as }))).digest('hex').slice(0, 32);
}

// A readable shape for comparing: settings and template values keyed by what they are, not their position.
function comparable(item, groups = {}) {
  const b = { ...(item.body || {}) };
  if (Array.isArray(b.settings)) b.settings = Object.fromEntries(b.settings.map((s, i) => [s?.settingInstance?.settingDefinitionId || String(i), s?.settingInstance || s]));
  if (Array.isArray(b.definitionValues)) b.definitionValues = Object.fromEntries(b.definitionValues.map((v, i) => [v?.definition?.displayName || v?.definition?.id || String(i), { enabled: v.enabled, values: (v.presentationValues || []).map(p => ({ ...p, presentation: p.presentation?.label || p.presentation?.id })) }]));
  if (Array.isArray(b.omaSettings)) b.omaSettings = Object.fromEntries(b.omaSettings.map((s, i) => [s?.omaUri || String(i), s]));
  if (Array.isArray(b.apps)) b.apps = (b.apps || []).map(a => a?.mobileAppIdentifier?.bundleId || a?.mobileAppIdentifier?.packageId || '').filter(Boolean).sort();
  const asg = {};
  for (const a of item.assignments || []) asg[targetLabel(a.target, groups) + (a.intent ? ` (${a.intent})` : '')] = a;
  for (const k of VOLATILE) delete b[k];
  return { settings: b, assignments: asg };
}
function flatten(v, path, out) {
  if (Array.isArray(v)) { if (!v.length) out[path] = '[]'; v.forEach((x, i) => flatten(x, `${path}[${i}]`, out)); }
  else if (v && typeof v === 'object') { const ks = Object.keys(v); if (!ks.length) out[path] = '{}'; for (const k of ks) flatten(v[k], path ? `${path}.${k}` : k, out); }
  else out[path] = v === null || v === undefined ? '' : String(v);
  return out;
}
const SECRET_KEY = /(scriptContent|password|presharedKey|secret|certificate|privateKey)/i;
const short = s => { s = String(s ?? ''); return s.length > 140 ? s.slice(0, 137) + '…' : s; };
// Settings catalog paths and values in words: "defender › allowrealtimemonitoring" and "0" instead of
// "device_vendor_msft_policy_config_defender_allowrealtimemonitoring.choiceSettingValue.value" and "..._0".
const DEF_PREFIX = /^(device|user)_vendor_msft_(policy_config_)?/;
export function readable(path) {
  const m = /^((?:device|user)_vendor_msft_[a-z0-9_]+)(\..*)?$/i.exec(path);
  if (!m) return { label: path, value: v => v };
  const id = m[1], rest = (m[2] || '').replace(/\.(choiceSettingValue|simpleSettingValue)\.value$/, '').replace(/\.(choiceSettingValue|simpleSettingValue|groupSettingCollectionValue|choiceSettingCollectionValue|simpleSettingCollectionValue)/g, '').replace(/\.children/g, '');
  const pretty = x => x.replace(DEF_PREFIX, '').replace(/_/g, ' › ');
  return { label: (pretty(id) + rest.replace(/[a-z]+_vendor_msft_[a-z0-9_]+/gi, x => ' › ' + pretty(x).split(' › ').pop())).replace(/(\[\d+\])?\.? ?› /g, ' › '),
    value: v => v === undefined ? v : String(v).replace(/^(?:device|user)_vendor_msft_[a-z0-9_]+?_([^_]+)$/i, (all, last) => all.startsWith(id + '_') ? all.slice(id.length + 1) : last) };
}
// Field-level differences between two versions of one item (at most `max`).
export function diffItems(before, after, { groups = {}, max = 25 } = {}) {
  const a = flatten(comparable(before, groups), '', {}), b = flatten(comparable(after, groups), '', {});
  const secrets = new Set([...(before.secrets || []), ...(after.secrets || [])]);
  const out = [];
  for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[p] === b[p] || /\.settingDefinitionId$/.test(p)) continue;
    const hidden = SECRET_KEY.test(p) || [...secrets].some(s => p.includes(s));
    const { label, value } = readable(p.replace(/^settings\./, ''));
    out.push({ path: label, before: hidden ? (a[p] === undefined ? '' : '(hidden)') : short(value(a[p])), after: hidden ? (b[p] === undefined ? '' : '(hidden)') : short(value(b[p])),
      assignment: p.startsWith('assignments.') });
  }
  out.sort((x, y) => Number(x.assignment) - Number(y.assignment) || x.path.localeCompare(y.path));
  return { fields: out.slice(0, max), more: Math.max(0, out.length - max), assignmentsChanged: out.some(x => x.assignment) };
}

// Who an assignment targets, in words.
export function targetLabel(t = {}, groups = {}) {
  const ty = String(t['@odata.type'] || '');
  const f = t.deviceAndAppManagementAssignmentFilterId && t.deviceAndAppManagementAssignmentFilterType && t.deviceAndAppManagementAssignmentFilterType !== 'none'
    ? ` [filter ${t.deviceAndAppManagementAssignmentFilterType}]` : '';
  if (ty.endsWith('allDevicesAssignmentTarget')) return 'All devices' + f;
  if (ty.endsWith('allLicensedUsersAssignmentTarget')) return 'All users' + f;
  const name = groups[t.groupId] || t.groupId || 'unknown group';
  return (ty.endsWith('exclusionGroupAssignmentTarget') ? 'Excluded: ' : '') + name + f;
}

// Changes between the previous snapshot and this one. Types that failed in either snapshot are left out.
export function compareSnapshots(prev, cur) {
  if (!prev || !cur) return [];
  const ok = s => new Set(Object.entries(s.types || {}).filter(([, v]) => !v.error).map(([k]) => k));
  const both = new Set([...ok(prev)].filter(k => ok(cur).has(k)));
  const key = i => `${i.type}|${i.id}`;
  const before = new Map((prev.items || []).filter(i => both.has(i.type)).map(i => [key(i), i]));
  const after = new Map((cur.items || []).filter(i => both.has(i.type)).map(i => [key(i), i]));
  const groups = { ...(prev.groups || {}), ...(cur.groups || {}) };
  const out = [];
  for (const [k, i] of after) {
    const p = before.get(k);
    if (!p) out.push({ kind: 'added', type: i.type, id: i.id, name: i.name, fields: [], more: 0, assignmentsChanged: false });
    else if (p.hash !== i.hash) { const d = diffItems(p, i, { groups }); out.push({ kind: 'changed', type: i.type, id: i.id, name: i.name, renamedFrom: p.name !== i.name ? p.name : '', ...d }); }
  }
  for (const [k, p] of before) if (!after.has(k)) out.push({ kind: 'deleted', type: p.type, id: p.id, name: p.name, fields: [], more: 0, assignmentsChanged: false });
  const order = { deleted: 0, changed: 1, added: 2 };
  return out.sort((a, b) => order[a.kind] - order[b.kind] || String(a.name).localeCompare(String(b.name)));
}

// ---- Who made the change (Intune audit log, best effort) ----
export function actorsFrom(events = []) {
  const m = new Map();
  for (const e of [...events].sort((a, b) => String(a.activityDateTime).localeCompare(String(b.activityDateTime)))) {
    const who = e?.actor?.userPrincipalName || e?.actor?.applicationDisplayName || '';
    if (!who) continue;
    for (const r of e.resources || []) if (r?.resourceId) m.set(String(r.resourceId).toLowerCase(), { actor: who, activity: e.activity || e.activityType || '', at: e.activityDateTime || null });
  }
  return m;
}

// ---- Restore bodies ----
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o?.[k] !== undefined && o[k] !== null).map(k => [k, o[k]]));
export const RECREATABLE_APPS = {
  '#microsoft.graph.winGetApp': ['displayName', 'description', 'publisher', 'packageIdentifier', 'installExperience', 'informationUrl', 'privacyInformationUrl', 'notes', 'owner', 'developer', 'roleScopeTagIds', 'isFeatured'],
  '#microsoft.graph.webApp': ['displayName', 'description', 'publisher', 'appUrl', 'useManagedBrowser', 'roleScopeTagIds', 'isFeatured'],
  '#microsoft.graph.windowsWebApp': ['displayName', 'description', 'publisher', 'appUrl', 'roleScopeTagIds', 'isFeatured'],
  '#microsoft.graph.iosStoreApp': ['displayName', 'description', 'publisher', 'bundleId', 'appStoreUrl', 'applicableDeviceType', 'minimumSupportedOperatingSystem', 'roleScopeTagIds', 'isFeatured'],
  '#microsoft.graph.androidStoreApp': ['displayName', 'description', 'publisher', 'packageId', 'appStoreUrl', 'minimumSupportedOperatingSystem', 'roleScopeTagIds', 'isFeatured']
};
// Can a deleted item be created again from the backup? (Apps whose installer lives in Intune can't.)
export function canRecreate(item) {
  if (item.type !== 'apps') return true;
  return Object.prototype.hasOwnProperty.call(RECREATABLE_APPS, item.odataType || item.body?.['@odata.type']);
}
export const SCRIPT_FIELDS = ['displayName', 'description', 'scriptContent', 'runAsAccount', 'enforceSignatureCheck', 'fileName', 'roleScopeTagIds', 'runAs32Bit'];
export const REMEDIATION_FIELDS = ['displayName', 'description', 'publisher', 'runAsAccount', 'enforceSignatureCheck', 'runAs32Bit', 'detectionScriptContent', 'remediationScriptContent', 'roleScopeTagIds', 'detectionScriptParameters', 'remediationScriptParameters'];
export const FEATURE_UPDATE_FIELDS = ['displayName', 'description', 'featureUpdateVersion', 'rolloutSettings', 'roleScopeTagIds', 'installLatestWindows10OnWindows11IneligibleDevice', 'installFeatureUpdatesOptional'];

export function settingsCatalogBody(b) {
  const out = pick(b, ['name', 'description', 'platforms', 'technologies', 'roleScopeTagIds']);
  out.settings = (b.settings || []).map(s => ({ '@odata.type': '#microsoft.graph.deviceManagementConfigurationSetting', settingInstance: s.settingInstance }));
  if (b.templateReference?.templateId) out.templateReference = { templateId: b.templateReference.templateId };
  return out;
}
export function complianceActions(b) {
  const rules = (b.scheduledActionsForRule || []).map(r => ({ ruleName: r.ruleName || 'PasswordRequired',
    scheduledActionConfigurations: (r.scheduledActionConfigurations || []).map(c => pick(c, ['actionType', 'gracePeriodHours', 'notificationTemplateId', 'notificationMessageCCList'])) }))
    .filter(r => r.scheduledActionConfigurations.length);
  return rules.length ? rules : [{ ruleName: 'PasswordRequired', scheduledActionConfigurations: [{ actionType: 'block', gracePeriodHours: 0, notificationTemplateId: '', notificationMessageCCList: [] }] }];
}
export function definitionValuesAdded(values = []) {
  return values.filter(v => v?.definition?.id).map(v => ({
    enabled: v.enabled !== false,
    'definition@odata.bind': `${GRAPH}/groupPolicyDefinitions('${v.definition.id}')`,
    presentationValues: (v.presentationValues || []).filter(p => p?.presentation?.id).map(p => {
      const { id, createdDateTime, lastModifiedDateTime, presentation, definitionValue, ...rest } = cleanBody(p);
      return { ...rest, 'presentation@odata.bind': `${GRAPH}/groupPolicyDefinitions('${v.definition.id}')/presentations('${p.presentation.id}')` };
    })
  }));
}
// The body that creates the item again (name: what to call it).
export function createBody(item, name) {
  const b = cleanBody(item.body), n = name || item.name;
  switch (item.type) {
    case 'settingsCatalog': return { ...settingsCatalogBody(b), name: n };
    case 'compliance': return { ...b, displayName: n, scheduledActionsForRule: complianceActions(item.body) };
    case 'adminTemplates': return { ...pick(b, ['description', 'roleScopeTagIds']), displayName: n };
    case 'scripts': return { ...pick(b, SCRIPT_FIELDS), displayName: n };
    case 'remediations': return { ...pick(b, REMEDIATION_FIELDS), displayName: n };
    case 'featureUpdates': return { ...pick(b, FEATURE_UPDATE_FIELDS), displayName: n };
    case 'filters': return { ...pick(b, ['description', 'platform', 'rule', 'roleScopeTags', 'assignmentFilterManagementType']), displayName: n };
    case 'iosAppProtection': case 'androidAppProtection': { const { apps, ...rest } = b; return { ...rest, displayName: n }; }
    case 'apps': { const t = item.odataType || b['@odata.type']; return { '@odata.type': t, ...pick(b, RECREATABLE_APPS[t] || []), displayName: n }; }
    default: return { ...b, displayName: n };
  }
}
// The body that puts an existing item back to this version (PATCH, or PUT for the settings catalog).
export function rollbackBody(item) {
  const b = cleanBody(item.body);
  switch (item.type) {
    case 'settingsCatalog': return settingsCatalogBody(b);
    case 'compliance': { const { scheduledActionsForRule, ...rest } = b; return rest; }
    case 'adminTemplates': return pick(b, ['displayName', 'description']);
    case 'scripts': return pick(b, SCRIPT_FIELDS);
    case 'remediations': return pick(b, REMEDIATION_FIELDS);
    case 'featureUpdates': return pick(b, FEATURE_UPDATE_FIELDS);
    case 'filters': return pick(b, ['displayName', 'description', 'rule']);
    case 'iosAppProtection': case 'androidAppProtection': { const { apps, ...rest } = b; return rest; }
    default: return b;
  }
}
export function assignBody(item) {
  const t = TYPES[item.type]; if (!t?.assign) return null;
  const list = (item.assignments || []).map(a => {
    const c = cleanAssignment(a);
    if (item.type === 'apps') return { '@odata.type': '#microsoft.graph.mobileAppAssignment', intent: c.intent, target: c.target, ...(c.settings ? { settings: c.settings } : {}) };
    if (item.type === 'remediations') return { target: c.target, runRemediationScript: c.runRemediationScript !== false, ...(c.runSchedule ? { runSchedule: c.runSchedule } : {}) };
    return { target: c.target };
  });
  return { [t.assign]: list };
}
// Assignments to groups that no longer exist are left out (and reported).
export function dropMissingGroups(item, exists) {
  const missing = [];
  const assignments = (item.assignments || []).filter(a => { const g = a?.target?.groupId; if (g && !exists.has(g)) { missing.push(g); return false; } return true; });
  return { item: { ...item, assignments }, missing };
}

export function restoredName(name, at = new Date()) { return `${name} (restored ${new Date(at).toISOString().slice(0, 10)})`.slice(0, 200); }

// ---- Snapshot keys ----
// Newest first in Table Storage: the row key counts down.
export const snapshotKey = (at = Date.now()) => String(9999999999999 - Number(new Date(at))).padStart(13, '0');
export const snapshotTime = rk => new Date(9999999999999 - Number(rk)).toISOString();
export const snapshotBlob = (tenantId, rk) => `${tenantId}/${rk}.json.gz`;
export const isSnapshotKey = rk => /^\d{13}$/.test(String(rk || ''));

export const SETTINGS_DEFAULT = { alert: 'all', alertAdmins: true, alertEmails: '', alertGroups: [] };
export const MAX_ALERT_GROUPS = 5, MAX_ALERT_RECIPIENTS = 100;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Stored groups: [{ id, name }] as JSON on the organization.
export const parseGroups = v => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.filter(g => GUID.test(g?.id)).map(g => ({ id: g.id, name: String(g.name || '').slice(0, 200) })) : []; } catch { return []; } };
export function cleanSettings(b = {}) {
  const alert = ['all', 'deletions', 'off'].includes(b.alert) ? b.alert : 'all';
  const emails = String(b.alertEmails || '').split(/[\s,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
  const bad = emails.find(e => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
  if (bad) return { error: `“${bad}” isn’t an email address.` };
  if (emails.length > 20) return { error: 'Add at most 20 email addresses.' };
  const raw = Array.isArray(b.alertGroups) ? b.alertGroups : [];
  if (raw.some(g => !GUID.test(String(g?.id || '')))) return { error: 'Choose the groups from the list.' };
  const groups = [...new Map(raw.map(g => [String(g.id).toLowerCase(), { id: String(g.id).toLowerCase(), name: String(g.name || '').trim().slice(0, 200) }])).values()];
  if (groups.length > MAX_ALERT_GROUPS) return { error: `Add at most ${MAX_ALERT_GROUPS} groups.` };
  return { value: { alert, alertAdmins: b.alertAdmins !== false, alertEmails: emails.join(','), alertGroups: groups } };
}
// Which changes are worth an email under this setting.
export const alertable = (changes, alert) => alert === 'off' ? [] : alert === 'deletions' ? changes.filter(c => c.kind === 'deleted') : changes;

// Counts by type for the snapshot list.
export function summarize(snap) {
  const counts = {};
  for (const i of snap.items || []) counts[i.type] = (counts[i.type] || 0) + 1;
  return { items: (snap.items || []).length, counts, errors: Object.fromEntries(Object.entries(snap.types || {}).filter(([, v]) => v.error).map(([k, v]) => [k, v.error])) };
}

// Is Configuration backup on for this organization? Trials get it; paid plans when they bought the add-on or the
// platform operator switched it on; never on Free.
export function configBackupOn(t) {
  if (!t || isFreePlan(t)) return false;
  if (t.feat_configBackup === 'off') return false;
  if (t.feat_configBackup === 'on' || /(^|,)backup(,|$)/.test(t.services || '')) return true;
  return t.plan === 'trial';
}
export const CB_NOT_ON = 'Configuration backup isn’t part of your plan. Add it under Organization → Billing, or contact NexpatchOnline.';
