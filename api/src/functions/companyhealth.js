// Admin Center → Company health: how every customer organization is doing, and the permissions each one is missing.
import { app } from '@azure/functions';
import { withUser, HttpError } from '../lib/http.js';
import { listRows, listAllTenants, getTenant, saveTenant, audit } from '../lib/store.js';
import { platformRole } from '../lib/platform.js';
import { featureOn, PRODUCT_FEATURES } from '../lib/tenantsettings.js';
import { configBackupOn } from '../lib/configbackup.js';
import { companyHealth } from '../lib/companyhealth.js';
import { grantedRoles } from '../lib/graph.js';
import { BUNDLE_IDS, bundleStatus } from '../lib/bundles.js';
import { signInsForDays } from '../lib/sessions.js';

const requireOps = user => { if (!['superadmin', 'support'].includes(platformRole(user))) throw new HttpError(403, 'Your platform administrator role does not allow this.'); };
const PERM_MAX_AGE = 12 * 36e5;

// Ask Microsoft which permissions this organization approved, for every service it uses. Saved on the tenant row.
async function checkPermissions(t) {
  const automationRules = await listRows('AutomationRules', t.rowKey, 5).catch(() => []);
  const bundles = [];
  for (const id of BUNDLE_IDS) {
    const needed0 = bundleStatus(id, [], t).needed || (id === 'automation' && automationRules.length > 0);
    if (!needed0) { bundles.push({ id, label: bundleStatus(id, [], t).label, needed: false, missing: [] }); continue; }
    const s = bundleStatus(id, await grantedRoles(t.rowKey, id), t);
    bundles.push({ id, label: s.label, needed: true, missing: s.missing, optionalMissing: s.optionalMissing });
  }
  const perm = { checkedAt: new Date().toISOString(), bundles };
  await saveTenant(t.rowKey, { permJson: JSON.stringify(perm), permCheckAt: perm.checkedAt });
  return perm;
}

async function healthOf(t, lastSignIn) {
  const [publishJobs, packagingJobs, agentDevices, installReports] = await Promise.all([
    listRows('PublishJobs', t.rowKey, 500), listRows('PackagingJobs', t.rowKey, 500), listRows('AgentDevices', t.rowKey, 5000), listRows('InstallReports', t.rowKey, 5000)]);
  const features = Object.fromEntries(PRODUCT_FEATURES.map(k => [k, featureOn(t, k)]));
  features.configBackup = features.configBackup && configBackupOn(t);
  return companyHealth({ tenant: t, features, publishJobs, packagingJobs, agentDevices, installReports, lastSignInAt: lastSignIn[t.rowKey] || null });
}

let cache = { at: 0, v: null };
// GET /api/platform/company-health[?refresh=1]
app.http('platformCompanyHealth', { methods: ['GET'], authLevel: 'anonymous', route: 'platform/company-health', handler: withUser(async (req, _c, user) => {
  requireOps(user);
  if (req.query.get('refresh') !== '1' && cache.v && Date.now() - cache.at < 2 * 60e3) return cache.v;
  const tenants = (await listAllTenants()).filter(t => t.status !== 'revoked');
  const lastSignIn = {};
  for (const s of await signInsForDays(30).catch(() => [])) if (!lastSignIn[s.tenantId] || s.at > lastSignIn[s.tenantId]) lastSignIn[s.tenantId] = s.at;
  const companies = [];
  for (let i = 0; i < tenants.length; i += 8) companies.push(...await Promise.all(tenants.slice(i, i + 8).map(t => healthOf(t, lastSignIn))));
  const RANK = { fail: 0, warn: 1, ok: 2, off: 3 };
  companies.sort((a, b) => RANK[a.overall] - RANK[b.overall] || a.name.localeCompare(b.name));
  const count = s => companies.filter(c => c.overall === s).length;
  cache = { at: Date.now(), v: { checkedAt: new Date().toISOString(), totals: { companies: companies.length, ok: count('ok'), warn: count('warn'), fail: count('fail') }, companies } };
  return cache.v;
}, 'any') });

// POST /api/platform/company-health/permissions[?tenant=<id>] – check permissions with Microsoft now (one company, or
// every connected company whose last check is older than 12 hours).
app.http('platformCompanyPermissions', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/company-health/permissions', handler: withUser(async (req, _c, user) => {
  requireOps(user);
  const one = String(req.query.get('tenant') || '').toLowerCase();
  let list;
  if (one) {
    if (!/^[0-9a-f-]{36}$/.test(one)) throw new HttpError(400, 'That isn’t a tenant ID.');
    const t = await getTenant(one); if (!t) throw new HttpError(404, 'That organization wasn’t found.');
    list = [t];
  } else list = (await listAllTenants()).filter(t => t.status === 'active' && (!t.permCheckAt || Date.now() - Date.parse(t.permCheckAt) > PERM_MAX_AGE)).slice(0, 25);
  const results = [];
  for (const t of list) {
    try { results.push({ tenantId: t.rowKey, ok: true, permissions: await checkPermissions(t) }); }
    catch (e) { results.push({ tenantId: t.rowKey, ok: false, error: String(e?.message || e).slice(0, 200) }); }
  }
  cache = { at: 0, v: null };
  await audit('global', user.email || user.userId, 'platform.permissions.checked', `${results.length} organization(s)`).catch(() => {});
  return { checked: results.length, results };
}, 'any') });
