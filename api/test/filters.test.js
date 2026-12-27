import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const pub = f => readFileSync(new URL('../../public/' + f, import.meta.url), 'utf8');

test('the app catalog can be filtered by type, vendor, category, status, auto-update and install status', () => {
  const s = pub('index.html');
  for (const id of ['cfType', 'cfVendor', 'cfCategory', 'cfStatus', 'cfAuto', 'cfInstall', 'cfClear']) assert.match(s, new RegExp(`id="${id}"`), id);
  assert.match(s, /rows=cfApply\(rows\)/);
});

test('deployments, reports and device tables get a search and column filters', () => {
  const s = pub('index.html');
  for (const id of ['jobsBody', 'auBody', 'repCompliance', 'repExposure', 'repResults', 'devTable', 'ptDevices']) assert.match(s, new RegExp(`${id}:\\{`), id);
  assert.match(s, /^initTableFilters\(\);$/m);
});

test('the Admin Center catalog can be filtered', () => {
  const s = pub('admin/index.html');
  for (const id of ['acfQ', 'acfSource', 'acfVendor', 'acfCategory', 'acfState', 'acfVersion', 'acfCve']) assert.match(s, new RegExp(`id="${id}"`), id);
  assert.match(s, /function drawCatalog\(\)/);
});
