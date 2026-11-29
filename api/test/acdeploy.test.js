import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// acdeploy.js imports the Graph client, which needs the Azure SDK; read the source instead for the template check.
const src = readFileSync(new URL('../src/lib/acdeploy.js', import.meta.url), 'utf8');
const { buildSupplementalXml, parsePolicy } = await import('../src/lib/acpolicy.js');

test('base and supplemental policies use the one App Control for Business template Graph knows', () => {
  assert.ok(!/SupplementalPolicy'/.test(src), 'no made-up supplemental template family');
  assert.match(src, /family: 'endpointSecurityApplicationControl'/);
  assert.match(src, /id: '4321b946-b76b-4450-8afd-769c08b16ffc_1'/);
});

test('the XML decides whether a policy is base or supplemental', () => {
  const kindOfXml = xml => (xml && parsePolicy(xml).type === 'supplemental') ? 'supplemental' : 'base';   // same rule as acdeploy.js
  assert.match(src, /export const kindOfXml = xml => \(xml && parsePolicy\(xml\)\.type === 'supplemental'\) \? 'supplemental' : 'base';/);
  const supp = buildSupplementalXml({ name: 'x', basePolicyId: '{11111111-2222-3333-4444-555555555555}', rules: [{ kind: 'path', path: 'C:\\Program Files\\X\\*', label: 'x' }] }).xml;
  const base = readFileSync(new URL('../src/policy-templates/AllowMicrosoft.xml', import.meta.url), 'utf8');
  assert.equal(kindOfXml(supp), 'supplemental');
  assert.equal(kindOfXml(base), 'base');
  assert.equal(kindOfXml(''), 'base', 'a built-in-controls policy has no XML and is a base policy');
});
