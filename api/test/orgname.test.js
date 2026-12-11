import test from 'node:test';
import assert from 'node:assert/strict';
import { domainOf, needsLookup, lookupFields, orgView, tenantInfoPath } from '../src/lib/orgname.js';

test('organization names: Microsoft directory first, then registration company, then sign-in domain', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  assert.equal(tenantInfoPath('abc'), "/v1.0/tenantRelationships/findTenantInformationByTenantId(tenantId='abc')");
  assert.equal(needsLookup({}, now), true);
  assert.equal(needsLookup({ orgName: 'Contoso' }, now), false);
  assert.equal(needsLookup({ orgNameCheckedAt: '2026-12-10T12:00:00Z' }, now), false, 'retried after a day');
  assert.equal(needsLookup({ orgNameCheckedAt: '2026-12-09T00:00:00Z' }, now), true);
  assert.deepEqual(lookupFields({ displayName: 'Contoso Ltd', defaultDomainName: 'Contoso.com' }, null, now), { orgName: 'Contoso Ltd', orgDomain: 'contoso.com', orgNameCheckedAt: '2026-12-11T00:00:00.000Z', orgNameError: '' });
  assert.match(lookupFields(null, new Error('Forbidden'), now).orgNameError, /Forbidden/);
  assert.deepEqual(orgView({ orgName: 'Contoso Ltd', orgDomain: 'contoso.com' }), { orgName: 'Contoso Ltd', orgDomain: 'contoso.com', orgNameSource: 'microsoft' });
  assert.deepEqual(orgView({ company: 'Fabrikam', activatedBy: 'it@Fabrikam.com' }), { orgName: 'Fabrikam', orgDomain: 'fabrikam.com', orgNameSource: 'registration' });
  assert.deepEqual(orgView({ activatedBy: 'mo@nexpatch.onmicrosoft.com' }), { orgName: '', orgDomain: 'nexpatch.onmicrosoft.com', orgNameSource: 'domain' });
  assert.equal(domainOf('x'), '');
});
