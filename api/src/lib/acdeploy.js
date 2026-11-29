// Deploys App Control policies to Intune as configuration (settings catalog) policies via Microsoft Graph.
// Intune has one App Control for Business policy type: a supplemental policy is the same type with supplemental
// XML uploaded (Microsoft Learn, "Manage approved apps for Windows devices with App Control for Business policy").
// So base and supplemental policies share the template, and the XML says which one a policy is.
import { graphAs } from './graph.js';
import { checkAssignments } from './acgroups.js';
import { parsePolicy } from './acpolicy.js';
const graph = graphAs('appcontrol');

const CP = '/beta/deviceManagement/configurationPolicies';
const TEMPLATE = { id: '4321b946-b76b-4450-8afd-769c08b16ffc_1', family: 'endpointSecurityApplicationControl', display: 'App Control for Business' };
// 'supplemental' when the XML is a supplemental policy; anything else (including built-in-controls policies with no XML) is a base policy.
export const kindOfXml = xml => (xml && parsePolicy(xml).type === 'supplemental') ? 'supplemental' : 'base';

function settingsPayload(xml) {
  return [{
    '@odata.type': '#microsoft.graph.deviceManagementConfigurationSetting',
    settingInstance: {
      '@odata.type': '#microsoft.graph.deviceManagementConfigurationChoiceSettingInstance',
      settingDefinitionId: 'device_vendor_msft_policy_config_applicationcontrol_policies_{policyguid}_policiesoptions',
      choiceSettingValue: {
        '@odata.type': '#microsoft.graph.deviceManagementConfigurationChoiceSettingValue',
        value: 'device_vendor_msft_policy_config_applicationcontrol_configure_xml_selected',
        children: [{
          '@odata.type': '#microsoft.graph.deviceManagementConfigurationSimpleSettingInstance',
          settingDefinitionId: 'device_vendor_msft_policy_config_applicationcontrol_policies_{policyguid}_xml',
          simpleSettingValue: {
            '@odata.type': '#microsoft.graph.deviceManagementConfigurationStringSettingValue',
            value: xml,
            settingValueTemplateReference: { settingValueTemplateId: '88f6f096-dedb-4cf1-ac2f-4b41e303adb5' }
          },
          settingInstanceTemplateReference: { settingInstanceTemplateId: '4d709667-63d7-42f2-8e1b-b780f6c3c9c7' }
        }],
        settingValueTemplateReference: { settingValueTemplateId: 'b28c7dc4-c7b2-4ce2-8f51-6ebfd3ea69d3' }
      },
      settingInstanceTemplateReference: { settingInstanceTemplateId: '1de98212-6949-42dc-a89c-e0ff6e5da04b' }
    }
  }];
}

function policyBody(name, xml) {
  const t = TEMPLATE;
  return {
    name, description: `Managed by NexpatchOnline (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`,
    platforms: 'windows10', technologies: 'mdm', roleScopeTagIds: ['0'],
    templateReference: { '@odata.type': 'microsoft.graph.deviceManagementConfigurationPolicyTemplateReference', templateId: t.id, templateFamily: t.family, templateDisplayName: t.display, templateDisplayVersion: 'Version 1' },
    settings: settingsPayload(xml)
  };
}

async function findPolicy(tid, name, kind) {
  const f = encodeURIComponent(`templateReference/TemplateFamily eq '${TEMPLATE.family}' and name eq '${name.replace(/'/g, "''")}'`);
  for (const p of (await graph(tid, `${CP}?$filter=${f}`)).value || []) {
    const settings = (await graph(tid, `${CP}('${p.id}')/settings`).catch(() => ({ value: [] }))).value || [];
    if (kindOfXml(findXml(settings)) === kind) return p;
  }
  return null;
}

// Creates or updates an App Control policy in Intune, then assigns it to the given groups.
// intuneId updates that exact policy; keepAssignments leaves its current assignments as they are.
export async function deployAcPolicy(tid, { name, xml, kind, groupIds = [], allDevices = false, intuneId = null, keepAssignments = false, log = () => {} }) {
  const existing = intuneId ? { id: intuneId } : await findPolicy(tid, name, kind);
  const body = policyBody(name, xml);
  let policyId;
  if (existing) {
    policyId = existing.id;
    await graph(tid, `${CP}('${policyId}')`, { method: 'PUT', body: JSON.stringify(body) });
    log(`Updated the ${kind} policy in Intune`);
  } else {
    const created = await graph(tid, CP, { method: 'POST', body: JSON.stringify(body) });
    policyId = created.id;
    log(`Created the ${kind} policy in Intune`);
  }

  if (keepAssignments && existing) { log('Kept the policy\u2019s current assignments'); return { policyId, created: false }; }
  // Assignments (replace the whole set), then read them back so a dropped group is never reported as deployed.
  const assignments = [];
  if (allDevices) assignments.push({ target: { '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' } });
  for (const g of groupIds) assignments.push({ target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: g } });
  await graph(tid, `${CP}('${policyId}')/assign`, { method: 'POST', body: JSON.stringify({ assignments }) });
  const saved = (await graph(tid, `${CP}('${policyId}')/assignments`).catch(() => ({ value: null })))?.value;
  if (Array.isArray(saved)) {
    const c = checkAssignments({ groupIds, allDevices }, saved);
    if (!c.ok) {
      const e = new Error(`Intune saved the policy, but ${c.missing.length ? `${c.missing.length} group${c.missing.length > 1 ? 's were' : ' was'} not assigned` : 'the All devices assignment was not saved'}. Try Deploy again; if it repeats, check the group still exists.`);
      e.status = 502; throw e;
    }
    log(c.count ? `Intune confirms ${c.count} assignment${c.count > 1 ? 's' : ''}${allDevices ? ' (including All devices)' : ''}` : 'Saved with no assignment');
  } else log(assignments.length ? `Assigned to ${assignments.length} target${assignments.length > 1 ? 's' : ''}` : 'Saved with no assignment yet');
  return { policyId, created: !existing };
}

// Every App Control policy of one kind in Intune, with its XML and assignments.
export async function listAcPolicies(tid, kind) {
  const f = encodeURIComponent(`templateReference/TemplateFamily eq '${TEMPLATE.family}'`);
  const list = [];
  let url = `${CP}?$filter=${f}&$top=100`;
  for (let page = 0; url && page < 5; page++) {
    const res = await graph(tid, url);
    list.push(...(res.value || []));
    url = res['@odata.nextLink'] ? res['@odata.nextLink'].replace(/^https:\/\/graph\.microsoft\.com/, '') : null;
  }
  const out = [];
  for (const p of list.slice(0, 120)) {
    const [settings, assignments] = await Promise.all([
      graph(tid, `${CP}('${p.id}')/settings`).then(r => r.value || []).catch(() => []),
      graph(tid, `${CP}('${p.id}')/assignments`).then(r => r.value || []).catch(() => [])]);
    const xml = findXml(settings);
    if (kind && kindOfXml(xml) !== kind) continue;
    out.push({ intuneId: p.id, name: p.name || '', description: p.description || '', lastModified: p.lastModifiedDateTime || p.createdDateTime || null, xml, assignments });
  }
  return out;
}

// The policy XML is a string setting whose ID ends in _xml, nested inside the options choice.
export function findXml(node) {
  if (!node || typeof node !== 'object') return '';
  if (Array.isArray(node)) { for (const n of node) { const x = findXml(n); if (x) return x; } return ''; }
  if (/_xml$/i.test(String(node.settingDefinitionId || '')) && typeof node.simpleSettingValue?.value === 'string') return node.simpleSettingValue.value;
  for (const v of Object.values(node)) { const x = findXml(v); if (x) return x; }
  return '';
}

export async function getAcPolicy(tid, intuneId, { assignments = false } = {}) {
  const p = await graph(tid, `${CP}('${encodeURIComponent(intuneId)}')`);
  const settings = (await graph(tid, `${CP}('${encodeURIComponent(intuneId)}')/settings`)).value || [];
  const fam = String(p.templateReference?.templateFamily || ''), xml = findXml(settings);
  const out = { intuneId: p.id, name: p.name || '', description: p.description || '', kind: fam === TEMPLATE.family ? kindOfXml(xml) : '', xml };
  if (assignments) out.assignments = (await graph(tid, `${CP}('${encodeURIComponent(intuneId)}')/assignments`).catch(() => ({ value: [] }))).value || [];
  return out;
}
