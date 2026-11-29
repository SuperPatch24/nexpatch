// App Control policy lists and the supplemental policy wizard (new policy, or merge into an existing one).
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getTenant, listRows, audit } from '../lib/store.js';
import { graphAs } from '../lib/graph.js';
import { planStatus } from '../lib/plan.js';
import { featureOn, featureMessage } from '../lib/tenantsettings.js';
import { normalizeGroupInputs } from '../lib/acgroups.js';
import { listAcPolicies, getAcPolicy, deployAcPolicy } from '../lib/acdeploy.js';
import { parsePolicy, cleanRules, buildSupplementalXml, mergeIntoPolicy, sizeCheck } from '../lib/acpolicy.js';

const graph = graphAs('appcontrol');
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function activeTenant(tid) {
  const t = await getTenant(tid);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  return t;
}
// Graph errors in words an admin can act on.
function graphError(err) {
  const m = String(err?.message || err);
  if (/\(40[13]\)/.test(m)) return new HttpError(403, 'NexpatchOnline can’t read App Control policies in Intune yet. Approve the App Control add-on on the Connect page.');
  return new HttpError(502, `Intune didn’t answer as expected: ${m.slice(0, 200)}`);
}

// Group IDs in assignments -> names, in one call.
async function groupNames(tid, ids) {
  const list = [...new Set(ids)].filter(id => GUID.test(id)).slice(0, 1000);
  if (!list.length) return new Map();
  const res = await graph(tid, '/v1.0/directoryObjects/getByIds', { method: 'POST', body: JSON.stringify({ ids: list, types: ['group'] }) }).catch(() => ({ value: [] }));
  return new Map((res.value || []).map(g => [g.id, g.displayName || g.id]));
}

function shapeAssignments(list, names) {
  return list.map(a => {
    const t = a.target || {}, type = String(t['@odata.type'] || '');
    if (/allDevices/i.test(type)) return { type: 'allDevices', name: 'All devices' };
    if (/allLicensedUsers/i.test(type)) return { type: 'allUsers', name: 'All users' };
    if (t.groupId) return { type: 'group', id: t.groupId, name: names.get(t.groupId) || t.groupId, exclude: /exclusion/i.test(type) };
    return null;
  }).filter(Boolean);
}

// GET /api/appcontrol/policies?kind=base|supplemental – the App Control policies deployed in Intune.
app.http('acPoliciesList', { methods: ['GET'], authLevel: 'anonymous', route: 'appcontrol/policies',
  handler: withUser(async (req, _c, user) => {
    await activeTenant(user.tenantId);
    const kind = req.query.get('kind') === 'base' ? 'base' : 'supplemental';
    let raw; try { raw = await listAcPolicies(user.tenantId, kind); } catch (err) { throw graphError(err); }
    const names = await groupNames(user.tenantId, raw.flatMap(p => p.assignments.map(a => a.target?.groupId).filter(Boolean)));
    const policies = raw.map(p => {
      const x = parsePolicy(p.xml);
      return { intuneId: p.intuneId, name: p.name, lastModified: p.lastModified, managed: /^Managed by NexpatchOnline/.test(p.description),
        policyId: x.policyId, basePolicyId: x.basePolicyId, version: x.version, mode: x.mode, bytes: x.bytes, counts: x.counts, readable: x.valid,
        allowsSupplemental: x.options.includes('Enabled:Allow Supplemental Policies'),
        assignments: shapeAssignments(p.assignments, names) };
    }).sort((a, b) => String(b.lastModified).localeCompare(String(a.lastModified)));
    if (kind === 'supplemental') {   // name each supplemental policy's base policy when it is in Intune too
      let bases = []; try { bases = (await listAcPolicies(user.tenantId, 'base')).map(b => ({ name: b.name, id: parsePolicy(b.xml).policyId })); } catch { /* optional */ }
      for (const p of policies) p.baseName = bases.find(b => b.id && b.id.toUpperCase() === String(p.basePolicyId).toUpperCase())?.name || '';
    }
    return { kind, policies };
  }, 'viewer') });

// Rules from the wizard: apps allowed on the Activity tab (by key) plus file hashes and folders typed in.
async function collectRules(tid, body) {
  const keys = new Set((Array.isArray(body.decisionKeys) ? body.decisionKeys : []).map(String));
  const fromDecisions = [];
  if (keys.size) {
    for (const d of await listRows('AcDecisions', tid, 3000)) {
      if (!keys.has(d.rowKey)) continue;
      if (d.decision === 'allowPublisher' && d.issuerTbs && d.publisher) fromDecisions.push({ kind: 'publisher', publisher: d.publisher, issuer: d.issuer || '', issuerTbs: d.issuerTbs, label: d.publisher });
      else if (d.decision === 'allowFile' && d.sha256) fromDecisions.push({ kind: 'hash', sha256: d.sha256, label: d.file || 'File' });
    }
  }
  const { rules, errors } = cleanRules([...fromDecisions, ...(Array.isArray(body.rules) ? body.rules.slice(0, 5000) : [])]);
  if (errors.length) throw new HttpError(400, errors.slice(0, 5).join(' ') + (errors.length > 5 ? ` (and ${errors.length - 5} more)` : ''));
  if (!rules.length) throw new HttpError(400, 'Add at least one rule: an app you allowed on the Activity tab, a file hash or a folder.');
  return rules;
}

async function resolveGroupIds(tid, list) {
  const out = [];
  for (const g of normalizeGroupInputs(list)) {
    if (g.id) { out.push(g.id); continue; }
    const q = encodeURIComponent(`displayName eq '${g.name.replace(/'/g, "''")}'`);
    const found = (await graph(tid, `/v1.0/groups?$filter=${q}&$select=id`)).value || [];
    if (found.length !== 1) throw new HttpError(409, found.length ? `More than one group is named "${g.name}". Pick it from the list as you type.` : `No Entra group named "${g.name}" was found.`);
    out.push(found[0].id);
  }
  return out;
}

// POST /api/appcontrol/supplemental/build
// { mode: 'new'|'merge', name, basePolicyId, intuneId (merge), decisionKeys, rules, groups, allDevices, deploy, includeXml }
// Without deploy it only checks: size, rules added and skipped. With deploy it creates or updates the policy in Intune.
app.http('acSuppBuild', { methods: ['POST'], authLevel: 'anonymous', route: 'appcontrol/supplemental/build',
  handler: withUser(async (req, _c, user) => {
    const tid = user.tenantId, t = await activeTenant(tid), body = await readJson(req);
    const rules = await collectRules(tid, body);
    let built, name, intuneId = null, kept = false;
    if (body.mode === 'merge') {
      if (!body.intuneId) throw new HttpError(400, 'Choose the supplemental policy to add these rules to.');
      let existing; try { existing = await getAcPolicy(tid, String(body.intuneId)); } catch (err) { throw graphError(err); }
      if (existing.kind !== 'supplemental') throw new HttpError(400, 'You can only merge into a supplemental policy.');
      if (!existing.xml) throw new HttpError(409, 'That policy’s XML couldn’t be read from Intune.');
      try { built = mergeIntoPolicy(existing.xml, rules); } catch (err) { throw new HttpError(400, err.message); }
      name = existing.name; intuneId = existing.intuneId;
      built.policyId = parsePolicy(built.xml).policyId;
    } else {
      name = String(body.name || '').trim().slice(0, 120);
      if (!name) throw new HttpError(400, 'Give the supplemental policy a name, for example "Finance apps".');
      const baseInIntune = (await listAcPolicies(tid, 'base').catch(() => [])).map(b => parsePolicy(b.xml)).find(b => b.policyId && b.policyId.toUpperCase() === String(body.basePolicyId || '').replace(/[{}]/g, '').replace(/^/, '{').replace(/$/, '}').toUpperCase());
      if (baseInIntune && !baseInIntune.options.includes('Enabled:Allow Supplemental Policies')) throw new HttpError(400, 'That base policy doesn\u2019t allow supplemental policies, so Windows would ignore this one. Turn on "Allow supplemental policies" in the base policy first.');
      try { built = buildSupplementalXml({ name, basePolicyId: body.basePolicyId, rules }); } catch (err) { throw new HttpError(400, err.message); }
    }
    const size = sizeCheck(built.bytes);
    const summary = { name, mode: body.mode === 'merge' ? 'merge' : 'new', policyId: built.policyId, version: parsePolicy(built.xml).version,
      added: built.added, skipped: built.skipped || 0, unchanged: !!built.unchanged, size, counts: parsePolicy(built.xml).counts };
    if (!size.ok) throw new HttpError(413, size.message);
    if (!body.deploy) return { ...summary, ...(body.includeXml ? { xml: built.xml } : {}) };

    if (!planStatus(t).active) throw new HttpError(402, 'Your free trial has ended. Subscribe to deploy App Control policies.');
    if (!featureOn(t, 'appControl')) throw new HttpError(403, featureMessage('appControl'));
    if (built.unchanged) return { ...summary, deployed: false, log: ['Nothing to add: the policy already has every rule.'] };
    const groupsGiven = Array.isArray(body.groups) && body.groups.length > 0;
    const groupIds = groupsGiven ? await resolveGroupIds(tid, body.groups) : [];
    kept = summary.mode === 'merge' && !groupsGiven && body.allDevices === undefined;
    if (summary.mode === 'new') {
      if (!groupIds.length && !body.allDevices) throw new HttpError(400, 'Choose at least one group (or All devices). Assign it to the same devices as its base policy.');
      const same = (await listAcPolicies(tid, 'supplemental').catch(() => [])).find(p => p.name.toLowerCase() === name.toLowerCase());
      if (same) throw new HttpError(409, `A supplemental policy named "${name}" is already in Intune. Choose another name, or merge into it.`);
    }
    const log = [];
    try { await deployAcPolicy(tid, { name, xml: built.xml, kind: 'supplemental', groupIds, allDevices: !!body.allDevices, intuneId, keepAssignments: kept, log: m => log.push(m) }); }
    catch (err) { if (err instanceof HttpError) throw err; throw err.status ? new HttpError(err.status, err.message) : graphError(err); }
    await audit(tid, user.email || user.userId, summary.mode === 'merge' ? 'merged rules into supplemental policy' : 'deployed supplemental policy',
      `${name}: ${summary.added} rule${summary.added === 1 ? '' : 's'} added, ${size.kb} KB, version ${summary.version}`);
    return { ...summary, deployed: true, log };
  }, 'admin') });
