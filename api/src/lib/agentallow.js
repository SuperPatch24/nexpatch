// Keeps the NexpatchOnline agent allowed by App Control.
// The agent is an unsigned program, so a base policy that trusts only Microsoft-signed code blocks it unless Intune's
// managed installer is set up. For each base policy in Intune this adds a small supplemental policy,
// "NexpatchOnline Agent allow (<base name>)", with:
//   - Authenticode SHA-256 and SHA-1 hash rules for the agent release (covers the installer Intune runs from its cache)
//   - a folder rule for %OSDRIVE%\Program Files\NexpatchOnline\Agent\* (only administrators can write there)
// When a new agent version is published, its hashes are merged into these supplemental policies.
import { readFile } from 'node:fs/promises';
import { AGENT_RELEASE } from './agentrelease.js';
import { parsePolicy, buildSupplementalXml, mergeIntoPolicy, sizeCheck, braceGuid } from './acpolicy.js';
import { listAcPolicies, deployAcPolicy } from './acdeploy.js';
import { AGENT_SUPP_PREFIX, AGENT_PATH, suppName, rulesFor, allowsAgent } from './agentrules.js';
export { AGENT_SUPP_PREFIX, AGENT_PATH, suppName, rulesFor, allowsAgent };

let cached = null;
export async function agentRules() {
  if (!cached) cached = rulesFor(await readFile(new URL('../../assets/agent/nexpatch-agent.exe', import.meta.url)), AGENT_RELEASE.version);
  return cached;
}

const includes = assignments => ({
  allDevices: assignments.some(a => /allDevices/i.test(String(a.target?.['@odata.type'] || ''))),
  groupIds: assignments.filter(a => a.target?.groupId && !/exclusion/i.test(String(a.target['@odata.type'] || ''))).map(a => a.target.groupId)
});

// Every base policy in Intune and whether the agent is allowed on it.
export async function agentAllowStatus(tid, { rules, bases, supps } = {}) {
  rules = rules || await agentRules();
  bases = bases || await listAcPolicies(tid, 'base');
  supps = supps || await listAcPolicies(tid, 'supplemental');
  return bases.map(b => {
    const x = parsePolicy(b.xml);
    const mine = supps.filter(s => { const sx = parsePolicy(s.xml); return x.policyId && sx.basePolicyId && braceGuid(sx.basePolicyId) === braceGuid(x.policyId); });
    const viaBase = allowsAgent(b.xml, rules);
    const viaSupp = mine.find(s => allowsAgent(s.xml, rules));
    const agentSupp = mine.find(s => s.name.startsWith(AGENT_SUPP_PREFIX)) || null;
    return { intuneId: b.intuneId, name: b.name, policyId: x.policyId, mode: x.mode, readable: x.valid,
      allowsSupplemental: x.options.includes('Enabled:Allow Supplemental Policies'), managedInstaller: x.options.includes('Enabled:Managed Installer'),
      allowed: viaBase || !!viaSupp, via: viaBase ? 'base' : viaSupp ? viaSupp.name : '',
      agentSupp: agentSupp ? { intuneId: agentSupp.intuneId, name: agentSupp.name, xml: agentSupp.xml } : null, assignments: b.assignments };
  });
}

// Adds the agent rules for one base policy: merges into its agent supplemental policy, or creates one assigned like the base.
export async function allowAgentOn(tid, base, rules, log = () => {}) {
  if (!base.readable || !base.policyId) return { name: base.name, done: false, reason: 'Its XML couldn’t be read from Intune.' };
  if (!base.allowsSupplemental) return { name: base.name, done: false, reason: 'It doesn’t allow supplemental policies. Edit it and turn on “Allow supplemental policies”, or turn on Managed installer in Intune.' };
  if (base.agentSupp?.xml) {
    const m = mergeIntoPolicy(base.agentSupp.xml, rules);
    if (m.unchanged) return { name: base.name, done: true, supplemental: base.agentSupp.name, added: 0 };
    const size = sizeCheck(m.bytes); if (!size.ok) return { name: base.name, done: false, reason: size.message };
    await deployAcPolicy(tid, { name: base.agentSupp.name, xml: m.xml, kind: 'supplemental', intuneId: base.agentSupp.intuneId, keepAssignments: true, log });
    return { name: base.name, done: true, supplemental: base.agentSupp.name, added: m.added };
  }
  const a = includes(base.assignments || []);
  const name = suppName(base.name);
  const built = buildSupplementalXml({ name, basePolicyId: base.policyId, rules });
  await deployAcPolicy(tid, { name, xml: built.xml, kind: 'supplemental', groupIds: a.groupIds, allDevices: a.allDevices, log });
  return { name: base.name, done: true, supplemental: name, added: built.added, created: true, assigned: a.groupIds.length + (a.allDevices ? 1 : 0) };
}

// For every base policy that doesn't allow the agent yet (or only the ones listed). onlyExisting: just refresh
// agent supplemental policies that already exist (used after publishing a new agent version).
export async function allowAgentEverywhere(tid, { intuneIds = null, onlyExisting = false, log = () => {} } = {}) {
  const rules = await agentRules();
  const status = await agentAllowStatus(tid, { rules });
  const results = [];
  for (const b of status) {
    if (intuneIds && !intuneIds.includes(b.intuneId)) continue;
    if (onlyExisting && !b.agentSupp) continue;
    if (b.allowed && !(onlyExisting && b.agentSupp && !allowsAgent(b.agentSupp.xml, rules))) { results.push({ name: b.name, done: true, already: true, via: b.via }); continue; }
    try { results.push(await allowAgentOn(tid, b, rules, log)); }
    catch (err) { results.push({ name: b.name, done: false, reason: String(err.message || err).slice(0, 300) }); }
  }
  return results;
}

// Right after a base policy is deployed from NexpatchOnline: use the XML and assignments we just sent, since
// Intune's policy list can take a moment to show a new policy.
export async function allowAgentForBase(tid, { name, xml, groupIds = [], allDevices = false }, log = () => {}) {
  const rules = await agentRules();
  const x = parsePolicy(xml);
  if (allowsAgent(xml, rules)) return { name, done: true, already: true };
  const supps = await listAcPolicies(tid, 'supplemental').catch(() => []);
  const agentSupp = supps.find(s => s.name.startsWith(AGENT_SUPP_PREFIX) && braceGuid(parsePolicy(s.xml).basePolicyId || '') === braceGuid(x.policyId || ''));
  const assignments = [...(allDevices ? [{ target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } }] : []), ...groupIds.map(groupId => ({ target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId } }))];
  return allowAgentOn(tid, { name, policyId: x.policyId, readable: x.valid, allowsSupplemental: x.options.includes('Enabled:Allow Supplemental Policies'),
    agentSupp: agentSupp ? { intuneId: agentSupp.intuneId, name: agentSupp.name, xml: agentSupp.xml } : null, assignments }, rules, log);
}
