// Shared organization settings that the portal used to keep only in each admin's browser.
// Each setting is one row (PartitionKey = tenant, RowKey = key). Changes arrive as patches, so two admins
// editing different parts of the same setting don't overwrite each other:
//   object settings: { set: { subKey: value }, del: [subKey] }
//   list settings (items with an id): { set: { id: item }, del: [id] }   new items go first or last per key
// A setting can also be replaced whole: { replace: value } (used for the first upload from a browser).

export const STATE_KEYS = {
  apps: { kind: 'list', add: 'end', max: 3000 },        // this organization's catalog list, with its choices
  auto: { kind: 'object' },                               // auto-publish on/off per app
  settings: { kind: 'object' },                           // rings, grace period, tenant details
  policy: { kind: 'object' },                             // App Control base policy builder options
  pubPrefs: { kind: 'object' },                           // saved publish options per app
  discIgnored: { kind: 'object' },                        // apps hidden from discovery
  deployments: { kind: 'list', add: 'start', max: 300 }   // deployment history shown on Deployments
};
export const MAX_BYTES = 900 * 1024;      // keep well under Table Storage's 1 MB per row
const CHUNK = 30000;                      // characters per property (64 KB limit, UTF-16)

export const emptyOf = key => STATE_KEYS[key]?.kind === 'list' ? [] : {};

export function applyPatch(key, current, patch) {
  const spec = STATE_KEYS[key];
  if (!spec) throw new Error(`Unknown setting: ${key}`);
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'replace')) {
    const v = patch.replace;
    if (spec.kind === 'list' ? !Array.isArray(v) : (!v || typeof v !== 'object' || Array.isArray(v))) throw new Error(`${key} has the wrong shape.`);
    return spec.kind === 'list' ? v.filter(x => x && x.id !== undefined).slice(0, spec.max) : v;
  }
  const set = patch?.set && typeof patch.set === 'object' ? patch.set : {};
  const del = Array.isArray(patch?.del) ? patch.del.map(String) : [];
  if (spec.kind === 'object') {
    const out = { ...(current && typeof current === 'object' && !Array.isArray(current) ? current : {}) };
    for (const [k, v] of Object.entries(set)) out[k] = v;
    for (const k of del) delete out[k];
    return out;
  }
  let list = Array.isArray(current) ? current.slice() : [];
  const gone = new Set(del);
  list = list.filter(x => !gone.has(String(x.id)));
  const added = [];
  for (const [id, item] of Object.entries(set)) {
    if (!item || typeof item !== 'object') continue;
    const i = list.findIndex(x => String(x.id) === id);
    const value = { ...item, id: item.id ?? id };
    if (i >= 0) list[i] = value; else added.push(value);
  }
  list = spec.add === 'start' ? [...added.reverse(), ...list] : [...list, ...added];
  return list.slice(0, spec.max);
}

// Table row <-> value. Large values are split across properties c0, c1, ...
export function toRow(value) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > MAX_BYTES) throw new Error(`This setting is too large to save (${Math.round(Buffer.byteLength(json) / 1024)} KB).`);
  const row = { chunks: Math.max(1, Math.ceil(json.length / CHUNK)) };
  for (let i = 0; i < row.chunks; i++) row['c' + i] = json.slice(i * CHUNK, (i + 1) * CHUNK);
  return row;
}
export function fromRow(row) {
  if (!row) return undefined;
  let json = '';
  for (let i = 0; i < (Number(row.chunks) || 0); i++) json += row['c' + i] || '';
  try { return JSON.parse(json); } catch { return undefined; }
}
