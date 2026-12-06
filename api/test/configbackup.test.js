import test from 'node:test';
import assert from 'node:assert/strict';
import { TYPES, cleanBody, cleanAssignment, itemHash, diffItems, compareSnapshots, targetLabel, createBody, rollbackBody, assignBody,
  definitionValuesAdded, canRecreate, dropMissingGroups, snapshotKey, snapshotTime, cleanSettings, alertable, actorsFrom, skipItem, restoredName } from '../src/lib/configbackup.js';
import { takeSnapshot, restoreItem } from '../src/lib/configbackup-run.js';

const G1 = '11111111-1111-1111-1111-111111111111', G2 = '22222222-2222-2222-2222-222222222222';
const grp = id => ({ id: 'a1', source: 'direct', target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: id, deviceAndAppManagementAssignmentFilterType: 'none' } });

test('cleaning drops Intune metadata and its own fields but keeps the type', () => {
  const b = cleanBody({ '@odata.context': 'x', '@odata.type': '#microsoft.graph.windows10GeneralConfiguration', id: '1', version: 3, lastModifiedDateTime: 'y', displayName: 'A',
    'settings@odata.context': 'z', nested: { '@odata.etag': 'e', ok: 1 } });
  assert.deepEqual(b, { '@odata.type': '#microsoft.graph.windows10GeneralConfiguration', displayName: 'A', nested: { ok: 1 } });
  assert.deepEqual(cleanAssignment(grp(G1)), { target: { '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: G1, deviceAndAppManagementAssignmentFilterType: 'none' } });
});

test('the hash ignores order of assignments and Intune timestamps, and sees real changes', () => {
  const a = [cleanAssignment(grp(G1)), cleanAssignment(grp(G2))];
  const h = itemHash({ displayName: 'A', x: 1 }, a);
  assert.equal(itemHash({ displayName: 'A', x: 1, lastModifiedDateTime: 'later' }, [...a].reverse()), h);
  assert.notEqual(itemHash({ displayName: 'A', x: 2 }, a), h);
  assert.notEqual(itemHash({ displayName: 'A', x: 1 }, a.slice(0, 1)), h);
});

test('field differences name the setting and the group, and hide script content', () => {
  const groups = { [G1]: 'Sales laptops', [G2]: 'Pilot' };
  const before = { type: 'settingsCatalog', body: { name: 'BitLocker', settings: [{ settingInstance: { settingDefinitionId: 'device_vendor_msft_bitlocker_requiredeviceencryption', choiceSettingValue: { value: '_1' } } }] }, assignments: [cleanAssignment(grp(G1))] };
  const after = { type: 'settingsCatalog', body: { name: 'BitLocker', settings: [{ settingInstance: { settingDefinitionId: 'device_vendor_msft_bitlocker_requiredeviceencryption', choiceSettingValue: { value: '_0' } } }] }, assignments: [cleanAssignment(grp(G2))] };
  const d = diffItems(before, after, { groups });
  assert.ok(d.fields.some(f => f.path.includes('requiredeviceencryption') && f.before === '_1' && f.after === '_0'));
  assert.ok(d.assignmentsChanged && d.fields.some(f => f.path.includes('Sales laptops')) && d.fields.some(f => f.path.includes('Pilot')));
  const s = diffItems({ type: 'scripts', body: { scriptContent: 'AAA' } }, { type: 'scripts', body: { scriptContent: 'BBB' } });
  assert.deepEqual(s.fields.map(f => [f.before, f.after]), [['(hidden)', '(hidden)']]);
});

test('snapshots compare into added, changed and deleted, and a failed type is never reported as deleted', () => {
  const it = (type, id, name, x) => ({ type, id, name, body: { displayName: name, x }, assignments: [], hash: itemHash({ displayName: name, x }, []) });
  const prev = { types: { deviceConfigurations: { count: 3 }, compliance: { count: 1 } }, items: [it('deviceConfigurations', '1', 'Wi-Fi', 1), it('deviceConfigurations', '2', 'VPN', 1), it('deviceConfigurations', '3', 'Edge', 1), it('compliance', 'c', 'Windows', 1)] };
  const cur = { types: { deviceConfigurations: { count: 3 }, compliance: { count: 0, error: 'Forbidden' } }, items: [it('deviceConfigurations', '1', 'Wi-Fi', 2), it('deviceConfigurations', '3', 'Edge', 1), it('deviceConfigurations', '4', 'Kiosk', 1)] };
  const c = compareSnapshots(prev, cur);
  assert.deepEqual(c.map(x => [x.kind, x.name]), [['deleted', 'VPN'], ['changed', 'Wi-Fi'], ['added', 'Kiosk']]);
  assert.ok(!c.some(x => x.type === 'compliance'));
});

test('target labels read like Intune', () => {
  assert.equal(targetLabel({ '@odata.type': '#microsoft.graph.allDevicesAssignmentTarget' }), 'All devices');
  assert.equal(targetLabel({ '@odata.type': '#microsoft.graph.exclusionGroupAssignmentTarget', groupId: G1 }, { [G1]: 'Kiosks' }), 'Excluded: Kiosks');
  assert.equal(targetLabel({ '@odata.type': '#microsoft.graph.groupAssignmentTarget', groupId: G1, deviceAndAppManagementAssignmentFilterId: 'f', deviceAndAppManagementAssignmentFilterType: 'include' }, { [G1]: 'Kiosks' }), 'Kiosks [filter include]');
});

test('restore bodies: settings catalog, compliance actions, scripts, apps and administrative templates', () => {
  const sc = { type: 'settingsCatalog', name: 'BitLocker', body: { name: 'BitLocker', platforms: 'windows10', technologies: 'mdm', settingCount: 1, templateReference: { templateId: 't1', templateFamily: 'x' }, settings: [{ id: '0', settingInstance: { settingDefinitionId: 'd' } }] } };
  assert.deepEqual(createBody(sc, 'BitLocker (restored)'), { name: 'BitLocker (restored)', platforms: 'windows10', technologies: 'mdm', settings: [{ '@odata.type': '#microsoft.graph.deviceManagementConfigurationSetting', settingInstance: { settingDefinitionId: 'd' } }], templateReference: { templateId: 't1' } });
  const cp = { type: 'compliance', name: 'Win', body: { '@odata.type': '#microsoft.graph.windows10CompliancePolicy', displayName: 'Win', bitLockerEnabled: true, scheduledActionsForRule: [{ id: 'r', ruleName: 'PasswordRequired', scheduledActionConfigurations: [{ id: 'x', actionType: 'block', gracePeriodHours: 24, notificationTemplateId: '', notificationMessageCCList: [] }] }] } };
  assert.equal(createBody(cp).scheduledActionsForRule[0].scheduledActionConfigurations[0].gracePeriodHours, 24);
  assert.equal(rollbackBody(cp).scheduledActionsForRule, undefined);
  assert.equal(rollbackBody(cp)['@odata.type'], '#microsoft.graph.windows10CompliancePolicy');
  assert.deepEqual(createBody({ type: 'scripts', name: 'S', body: { displayName: 'S', scriptContent: 'QQ==', runAsAccount: 'system', fileName: 's.ps1', deviceManagementScriptAssignments: [] } }), { displayName: 'S', scriptContent: 'QQ==', runAsAccount: 'system', fileName: 's.ps1' });
  assert.ok(canRecreate({ type: 'apps', odataType: '#microsoft.graph.winGetApp' }) && !canRecreate({ type: 'apps', odataType: '#microsoft.graph.win32LobApp' }));
  const dv = definitionValuesAdded([{ enabled: true, definition: { id: 'def1' }, presentationValues: [{ '@odata.type': '#microsoft.graph.groupPolicyPresentationValueText', id: 'pv', value: 'x', presentation: { id: 'p1' } }] }]);
  assert.equal(dv[0]['definition@odata.bind'], "https://graph.microsoft.com/beta/deviceManagement/groupPolicyDefinitions('def1')");
  assert.deepEqual(dv[0].presentationValues[0], { '@odata.type': '#microsoft.graph.groupPolicyPresentationValueText', value: 'x', 'presentation@odata.bind': "https://graph.microsoft.com/beta/deviceManagement/groupPolicyDefinitions('def1')/presentations('p1')" });
  assert.deepEqual(assignBody({ type: 'scripts', assignments: [cleanAssignment(grp(G1))] }), { deviceManagementScriptAssignments: [{ target: cleanAssignment(grp(G1)).target }] });
  assert.equal(assignBody({ type: 'apps', assignments: [{ ...cleanAssignment(grp(G1)), intent: 'required' }] }).mobileAppAssignments[0].intent, 'required');
  assert.equal(assignBody({ type: 'filters', assignments: [] }), null);
  const { item, missing } = dropMissingGroups({ assignments: [cleanAssignment(grp(G1)), cleanAssignment(grp(G2))] }, new Set([G1]));
  assert.equal(item.assignments.length, 1); assert.deepEqual(missing, [G2]);
  assert.equal(restoredName('Wi-Fi', '2026-12-06T03:00:00Z'), 'Wi-Fi (restored 2026-12-06)');
});

test('keys, settings, alerts, audit actors and skipped items', () => {
  const k1 = snapshotKey('2026-12-05T00:00:00Z'), k2 = snapshotKey('2026-12-06T00:00:00Z');
  assert.ok(k2 < k1, 'newer snapshots sort first'); assert.equal(snapshotTime(k1), '2026-12-05T00:00:00.000Z');
  assert.deepEqual(cleanSettings({ alert: 'deletions', alertEmails: 'A@x.com; b@y.org' }).value, { alert: 'deletions', alertAdmins: true, alertEmails: 'a@x.com,b@y.org', alertGroups: [] });
  assert.ok(cleanSettings({ alertEmails: 'nope' }).error);
  const ch = [{ kind: 'deleted' }, { kind: 'changed' }];
  assert.equal(alertable(ch, 'deletions').length, 1); assert.equal(alertable(ch, 'off').length, 0); assert.equal(alertable(ch, 'all').length, 2);
  const m = actorsFrom([{ activityDateTime: '2026-12-05T01:00:00Z', actor: { userPrincipalName: 'old@x.com' }, resources: [{ resourceId: 'ABC' }] }, { activityDateTime: '2026-12-05T02:00:00Z', actor: { userPrincipalName: 'jo@x.com' }, activity: 'Delete DeviceConfiguration', resources: [{ resourceId: 'abc' }] }]);
  assert.equal(m.get('abc').actor, 'jo@x.com');
  assert.ok(skipItem('remediations', { publisher: 'Microsoft' }) && !skipItem('remediations', { publisher: 'Contoso' }));
  assert.ok(skipItem('apps', { '@odata.type': '#microsoft.graph.managedIOSStoreApp', appAvailability: 'global' }));
});

// A small fake Intune.
function fakeGraph(state) {
  const calls = [];
  const notFound = () => { throw new Error('Microsoft Graph returned an error (404): Not found'); };
  const find = path => { for (const [k, t] of Object.entries(TYPES)) if (path.startsWith(t.base + '/')) return [k, path.slice(t.base.length + 1).split(/[/?]/)[0]]; return [null, null]; };
  return { calls,
    async all(path) {
      calls.push(['GET', path]);
      if (path.startsWith('/v1.0/groups')) return (state.groups || []).filter(g => path.includes(g.id));
      if (path.endsWith('/assignments')) { const [k, id] = find(path); return (state[k] || []).find(x => x.id === id)?.assignments || []; }
      if (path.includes('/settings')) { const [k, id] = find(path); return (state[k] || []).find(x => x.id === id)?.settings || []; }
      for (const [k, t] of Object.entries(TYPES)) if (path === t.base + (t.list || '')) { if (state.fail === k) throw new Error('Forbidden'); return (state[k] || []).map(({ assignments, settings, ...x }) => x); }
      return [];
    },
    async get(path) { calls.push(['GET', path]); const [k, id] = find(path); const x = (state[k] || []).find(y => y.id === id); if (!x) notFound(); return x; },
    async post(path, body) { calls.push(['POST', path, body]); return path.endsWith('/assign') || path.includes('updateDefinitionValues') || path.endsWith('/targetApps') ? null : { id: 'new-id', ...body }; },
    async patch(path, body) { calls.push(['PATCH', path, body]); return null; },
    async put(path, body) { calls.push(['PUT', path, body]); return null; } };
}

test('a snapshot reads every type, records failures and names groups', async () => {
  const g = fakeGraph({ fail: 'compliance', groups: [{ id: G1, displayName: 'Sales laptops' }],
    deviceConfigurations: [{ id: 'd1', '@odata.type': '#microsoft.graph.windows10GeneralConfiguration', displayName: 'Restrictions', assignments: [grp(G1)] }],
    settingsCatalog: [{ id: 's1', name: 'BitLocker', settings: [{ id: '0', settingInstance: { settingDefinitionId: 'd' } }], assignments: [] }],
    scripts: [{ id: 'p1', displayName: 'Map drives', scriptContent: 'QQ==' }],
    remediations: [{ id: 'r1', displayName: 'MS', publisher: 'Microsoft' }] });
  const s = await takeSnapshot(g, { tenantId: 't', previousGroups: { [G2]: 'Old group' } });
  assert.equal(s.types.compliance.error, 'Forbidden'); assert.ok(s.partial);
  assert.deepEqual(s.items.map(i => i.name).sort(), ['BitLocker', 'Map drives', 'Restrictions']);
  assert.equal(s.items.find(i => i.type === 'settingsCatalog').body.settings.length, 1);
  assert.equal(s.groups[G1], 'Sales laptops');
});

test('restore puts an existing item back, recreates a deleted one, and skips deleted groups', async () => {
  const state = { groups: [{ id: G1, displayName: 'Sales' }], deviceConfigurations: [{ id: 'd1', displayName: 'Restrictions' }] };
  const item = { type: 'deviceConfigurations', id: 'd1', name: 'Restrictions', odataType: '#microsoft.graph.windows10GeneralConfiguration',
    body: { '@odata.type': '#microsoft.graph.windows10GeneralConfiguration', displayName: 'Restrictions', cameraBlocked: true }, assignments: [cleanAssignment(grp(G1)), cleanAssignment(grp(G2))] };
  let g = fakeGraph(state);
  let r = await restoreItem(g, item);
  assert.equal(r.action, 'rolledBack'); assert.deepEqual(r.skippedGroups, [G2]); assert.equal(r.assignments, 1);
  assert.deepEqual(g.calls.find(c => c[0] === 'PATCH').slice(1), ['/beta/deviceManagement/deviceConfigurations/d1', { '@odata.type': '#microsoft.graph.windows10GeneralConfiguration', displayName: 'Restrictions', cameraBlocked: true }]);
  g = fakeGraph({ groups: [{ id: G1 }], deviceConfigurations: [] });
  r = await restoreItem(g, item);
  assert.equal(r.action, 'recreated'); assert.equal(r.id, 'new-id');
  assert.ok(g.calls.some(c => c[0] === 'POST' && c[1] === '/beta/deviceManagement/deviceConfigurations/new-id/assign'));
  g = fakeGraph(state);
  r = await restoreItem(g, item, { mode: 'copy', now: Date.parse('2026-12-06T00:00:00Z') });
  assert.equal(r.action, 'copied'); assert.equal(r.name, 'Restrictions (restored 2026-12-06)');
  await assert.rejects(restoreItem(fakeGraph({ apps: [] }), { type: 'apps', id: 'a', name: 'Zoom', odataType: '#microsoft.graph.win32LobApp', body: {}, assignments: [] }), /installer is stored in Intune/);
});

test('settings catalog paths and values read in words', async () => {
  const { readable } = await import('../src/lib/configbackup.js');
  const r = readable('device_vendor_msft_policy_config_defender_allowrealtimemonitoring.choiceSettingValue.value');
  assert.equal(r.label, 'defender › allowrealtimemonitoring');
  assert.equal(r.value('device_vendor_msft_policy_config_defender_allowrealtimemonitoring_1'), '1');
  assert.equal(readable('displayName').label, 'displayName');
});

test('alert settings take up to five Entra groups', () => {
  const g = (i) => ({ id: `0000000${i}-1111-2222-3333-444444444444`, name: `Group ${i}` });
  const v = cleanSettings({ alert: 'all', alertGroups: [g(1), { ...g(1), name: 'dup' }, g(2)] }).value;
  assert.deepEqual(v.alertGroups, [{ id: g(1).id, name: 'dup' }, g(2)]);
  assert.match(cleanSettings({ alertGroups: [{ id: 'nope' }] }).error, /from the list/);
  assert.match(cleanSettings({ alertGroups: [1, 2, 3, 4, 5, 6].map(g) }).error, /at most 5/);
});
