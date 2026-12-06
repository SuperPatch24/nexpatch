// Takes an Intune configuration snapshot and restores items from one. Graph access is passed in as `g`
// ({ get, all, post, patch, put }) so this runs against a fake in tests; functions/configbackup.js wires the real one.
import { TYPES, TYPE_KEYS, SNAPSHOT_VERSION, skipItem, cleanBody, cleanAssignment, itemHash, createBody, rollbackBody, assignBody,
  definitionValuesAdded, dropMissingGroups, canRecreate, restoredName } from './configbackup.js';

export async function pool(list, n, fn) {
  const out = new Array(list.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); } }));
  return out;
}
const enc = s => encodeURIComponent(String(s)).replace(/'/g, '%27');

// Custom (OMA-URI) profiles keep secret values encrypted; Intune gives the plain value on request so a restore works.
async function decryptOma(g, base, id, body) {
  const secrets = [];
  for (const s of body.omaSettings || []) {
    if (!s?.isEncrypted || !s.secretReferenceValueId) continue;
    try {
      const r = await g.get(`${base}/${id}/getOmaSettingPlainTextValue(secretReferenceValueId='${enc(s.secretReferenceValueId)}')`);
      s.value = r?.value ?? s.value; s.isEncrypted = false; delete s.secretReferenceValueId; secrets.push(s.omaUri || '');
    } catch { secrets.push(s.omaUri || ''); }
  }
  return secrets.filter(Boolean);
}

async function readType(g, type, { deadline }) {
  const t = TYPES[type];
  const list = (await g.all(t.base + (t.list || ''))).filter(x => !skipItem(type, x));
  return pool(list, 5, async x => {
    if (Date.now() > deadline) throw new Error('Ran out of time');
    return enrich(g, type, x);
  });
}

// One item as it is in Intune now, in snapshot form (null if it no longer exists).
export async function readItem(g, type, id) {
  const t = TYPES[type];
  let x;
  try { x = await g.get(`${t.base}/${id}${t.list || ''}`); }
  catch (e) { if (/\(404\)|not found|ResourceNotFound/i.test(String(e?.message))) return null; throw e; }
  return enrich(g, type, x);
}

async function enrich(g, type, x) {
  const t = TYPES[type];
  {
    let body = x, secrets = [];
    if (type === 'settingsCatalog') body = { ...x, settings: await g.all(`${t.base}/${x.id}/settings`) };
    else if (type === 'scripts' || type === 'remediations') body = await g.get(`${t.base}/${x.id}`);
    else if (type === 'adminTemplates') body = { ...x, definitionValues: await g.all(`${t.base}/${x.id}/definitionValues?$expand=definition($select=id,displayName,classType,categoryPath),presentationValues($expand=presentation($select=id,label))`) };
    else if (type === 'deviceConfigurations' && /windows10CustomConfiguration$/.test(x['@odata.type'] || '')) { body = structuredClone(x); secrets = await decryptOma(g, t.base, x.id, body); }
    const assignments = t.assign ? (await g.all(`${t.base}/${x.id}/assignments`)).map(cleanAssignment) : [];
    const clean = cleanBody(body);
    if (type === 'adminTemplates') clean.definitionValues = (body.definitionValues || []).map(v => ({ enabled: v.enabled !== false,
      definition: v.definition ? { id: v.definition.id, displayName: v.definition.displayName, classType: v.definition.classType, categoryPath: v.definition.categoryPath } : null,
      presentationValues: (v.presentationValues || []).map(p => { const c = cleanBody(p); delete c.createdDateTime; delete c.lastModifiedDateTime; return c; }) }));
    const item = { type, id: x.id, name: String(x[t.nameKey] || x.displayName || x.name || x.id), odataType: x['@odata.type'] || '', lastModified: x.lastModifiedDateTime || null,
      body: clean, assignments, ...(secrets.length ? { secrets } : {}) };
    item.hash = itemHash(item.body, item.assignments);
    return item;
  }
}

// Group names for the assignments (so a change says "Sales laptops", not a GUID; a deleted group shows its old name).
export async function groupNames(g, ids) {
  const out = {};
  const list = [...new Set(ids)].filter(id => /^[0-9a-f-]{36}$/i.test(id));
  for (let i = 0; i < list.length; i += 15) {
    const chunk = list.slice(i, i + 15);
    try { for (const r of await g.all(`/v1.0/groups?$filter=id in (${chunk.map(x => `'${x}'`).join(',')})&$select=id,displayName`)) out[r.id] = r.displayName; } catch { /* names are a nicety */ }
  }
  return out;
}

// One snapshot of everything in TYPES. A type that fails (for example a permission that isn't approved) is recorded
// with its error and the rest carry on.
export async function takeSnapshot(g, { tenantId, budgetMs = 240000, now = Date.now(), previousGroups = {} } = {}) {
  const deadline = now + budgetMs;
  const snap = { version: SNAPSHOT_VERSION, tenantId, takenAt: new Date(now).toISOString(), types: {}, groups: {}, items: [] };
  for (const type of TYPE_KEYS) {
    if (Date.now() > deadline) { snap.types[type] = { count: 0, error: 'Ran out of time' }; continue; }
    try { const items = await readType(g, type, { deadline }); snap.items.push(...items); snap.types[type] = { count: items.length }; }
    catch (e) { snap.types[type] = { count: 0, error: String(e?.message || e).slice(0, 300) }; }
  }
  const ids = snap.items.flatMap(i => (i.assignments || []).map(a => a.target?.groupId).filter(Boolean));
  const found = await groupNames(g, ids);
  // Keep the old name of a group that has since been deleted, marked as such.
  for (const id of new Set(ids)) snap.groups[id] = found[id] || (previousGroups[id] ? `${String(previousGroups[id]).replace(/ \(deleted group\)$/, '')} (deleted group)` : '');
  snap.partial = Object.values(snap.types).some(v => v.error);
  return snap;
}

// Who changed what since `since` (Intune audit log). Best effort: an empty list if it can't be read.
export async function auditSince(g, since) {
  if (!since) return [];
  try { return (await g.all(`/beta/deviceManagement/auditEvents?$filter=activityDateTime ge ${new Date(since).toISOString()}&$top=500`)).slice(0, 3000); }
  catch { return []; }
}

async function existingGroups(g, item) {
  const ids = [...new Set((item.assignments || []).map(a => a?.target?.groupId).filter(Boolean))];
  const found = await groupNames(g, ids);
  return new Set(Object.keys(found));
}
async function itemExists(g, item) {
  try { await g.get(`${TYPES[item.type].base}/${item.id}?$select=id`); return true; }
  catch (e) { if (/\(404\)|not found|doesn.t exist|ResourceNotFound/i.test(String(e?.message))) return false; throw e; }
}

// Restore one item from a snapshot.
//   mode 'auto': put it back if it still exists, otherwise create it again.
//   mode 'copy': always create a new item named "<name> (restored YYYY-MM-DD)".
// withAssignments: also put back who it was assigned to (assignments to deleted groups are skipped).
export async function restoreItem(g, item, { mode = 'auto', withAssignments = true, now = Date.now() } = {}) {
  const t = TYPES[item.type];
  if (!t) throw new Error('Unknown item type.');
  const exists = mode === 'copy' ? false : await itemExists(g, item);
  const result = { type: item.type, name: item.name, action: '', id: item.id, assignments: 0, skippedGroups: [] };

  if (exists) {
    result.action = 'rolledBack';
    if (t.rollback === 'patch') await g.patch(`${t.base}/${item.id}`, rollbackBody(item));
    else if (t.rollback === 'put') await g.put(`${t.base}/${item.id}`, rollbackBody(item));
    else if (t.rollback === 'definitionValues') {
      await g.patch(`${t.base}/${item.id}`, rollbackBody(item));
      const current = await g.all(`${t.base}/${item.id}/definitionValues?$select=id`);
      await g.post(`${t.base}/${item.id}/updateDefinitionValues`, { added: definitionValuesAdded(item.body.definitionValues), updated: [], deletedIds: current.map(v => v.id) });
    } else result.action = 'assignmentsOnly';
  } else {
    if (!canRecreate(item)) throw new Error(`${item.name} can’t be created again from a backup because its installer is stored in Intune. Publish it again, then restore its assignments.`);
    const name = mode === 'copy' ? restoredName(item.name, now) : item.name;
    const created = await g.post(t.base, createBody(item, name));
    if (!created?.id) throw new Error('Intune didn’t return the new item.');
    result.action = mode === 'copy' ? 'copied' : 'recreated'; result.id = created.id; result.name = name;
    if (item.type === 'adminTemplates' && (item.body.definitionValues || []).length)
      await g.post(`${t.base}/${created.id}/updateDefinitionValues`, { added: definitionValuesAdded(item.body.definitionValues), updated: [], deletedIds: [] });
    if (t.targetApps && (item.body.apps || []).length)
      await g.post(`${t.base}/${created.id}/targetApps`, { apps: item.body.apps.map(a => ({ mobileAppIdentifier: a.mobileAppIdentifier })) });
    if (item.type === 'compliance') { /* scheduled actions are part of the create body */ }
  }

  if (withAssignments && t.assign) {
    const { item: kept, missing } = dropMissingGroups(item, await existingGroups(g, item));
    await g.post(`${t.base}/${result.id}/assign`, assignBody(kept));
    result.assignments = kept.assignments.length; result.skippedGroups = missing;
  }
  return result;
}
