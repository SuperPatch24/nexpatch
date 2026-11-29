import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBasePolicy } from '../src/lib/basepolicy.js';
import { baseConfigFromXml, editBaseOptions, editBaseInPlace, parsePolicy } from '../src/lib/acpolicy.js';

const count = (x, re) => (x.match(re) || []).length;

test('settings are read back from a NexpatchOnline-built base policy', async () => {
  const { xml } = await buildBasePolicy({ base: 'AllowMicrosoft', mode: 'enforce', managedInstaller: true, isg: false, enforceScripts: false, name: 'Contoso', pathRules: ['%OSDRIVE%\\Program Files\\LOB\\*'] });
  const c = baseConfigFromXml(xml);
  assert.deepEqual([c.mode, c.managedInstaller, c.isg, c.enforceScripts, c.allowsSupplemental], ['enforce', true, false, false, true]);
  assert.deepEqual(c.existingPaths, ['%OSDRIVE%\\Program Files\\LOB\\*']);
});

test('editing in place keeps every rule and other option, changes the chosen options, and raises the version once', async () => {
  // A policy built outside NexpatchOnline: the Windows-only template, with its own options and an extra rule.
  let xml = readFileSync(new URL('../src/policy-templates/DefaultWindows_Audit.xml', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
  xml = xml.replace(/<VersionEx>[^<]*<\/VersionEx>/, '<VersionEx>10.0.0.7</VersionEx>');
  const before = parsePolicy(xml);
  assert.equal(before.type, 'base');
  const rulesBefore = count(xml, /<(Allow|Deny|FileAttrib|Signer)\b/g);
  const otherOptions = before.options.filter(o => !['Enabled:Audit Mode', 'Enabled:Managed Installer', 'Enabled:Intelligent Security Graph Authorization', 'Disabled:Script Enforcement'].includes(o));

  const r = editBaseInPlace(xml, { mode: 'enforce', managedInstaller: true, isg: false, enforceScripts: true, name: 'Vendor base (edited)', pathRules: ['C:\\Program Files\\Contoso\\*'] });
  const after = parsePolicy(r.xml);
  assert.equal(r.version, '10.0.0.8');
  assert.equal(after.policyId, before.policyId);
  assert.equal(after.mode, 'enforce');
  assert.ok(after.options.includes('Enabled:Managed Installer'));
  assert.ok(after.options.includes('Enabled:Allow Supplemental Policies'));
  for (const o of otherOptions) assert.ok(after.options.includes(o), `kept ${o}`);
  assert.equal(count(r.xml, /<(Allow|Deny|FileAttrib|Signer)\b/g), rulesBefore + 1, 'all rules kept, one folder rule added');
  assert.equal(r.added, 1);
  assert.match(r.xml, /FilePath="C:\\Program Files\\Contoso\\\*"/);
  const ruleId = /<Allow ID="([^"]+)"[^>]*FilePath="C:\\Program Files\\Contoso/.exec(r.xml)[1];
  const scenario12 = /<SigningScenario\b[^>]*Value="12"[\s\S]*?<\/SigningScenario>/.exec(r.xml)[0];
  assert.ok(scenario12.includes(`RuleID="${ruleId}"`), 'the folder rule is used for apps (scenario 12)');
  assert.match(r.xml, /ValueName="Name">\s*<Value>\s*<String>Vendor base \(edited\)<\/String>/);

  // A folder it already allows isn't added twice; no new rules still raises the version.
  const again = editBaseInPlace(r.xml, { mode: 'audit', managedInstaller: false, enforceScripts: false, pathRules: ['c:\\program files\\contoso\\*'] });
  assert.equal(again.added, 0); assert.equal(again.version, '10.0.0.9');
  const a2 = parsePolicy(again.xml);
  assert.equal(a2.mode, 'audit'); assert.ok(!a2.options.includes('Enabled:Managed Installer')); assert.ok(a2.options.includes('Disabled:Script Enforcement'));
});

test('unsafe folders and supplemental policies are refused', async () => {
  const { xml } = await buildBasePolicy({ base: 'AllowMicrosoft', mode: 'audit', name: 'x' });
  assert.throws(() => editBaseInPlace(xml, { mode: 'audit', pathRules: ['%USERPROFILE%\\Downloads\\*'] }), /folder|write|user/i);
  assert.throws(() => editBaseOptions('<SiPolicy PolicyType="Supplemental Policy"><BasePolicyID>{1}</BasePolicyID></SiPolicy>', { mode: 'audit' }), /isn’t a base policy/);
});
