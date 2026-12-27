// Unsupported software and removing unwanted software.
//   GET  /api/reports/eol   installed apps past (or near) their end of life (viewer)
//   GET  /api/removals      removal deployments and how they went (viewer)
//   POST /api/removals      remove an installed app from devices (admin)
//   timer daily             refreshes the end-of-life data from endoflife.date
import { app, output } from '@azure/functions';
import { randomUUID } from 'node:crypto';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRow, listRows, getTenant, saveJob, listJobs, audit, getInventory } from '../lib/store.js';
import { eolFindings, PRODUCTS } from '../lib/eol.js';
import { planStatus } from '../lib/plan.js';
import { featureOn, featureMessage } from '../lib/tenantsettings.js';
import { installCounts } from './rollouts.js';

const queue = output.storageQueue({ queueName: 'publish-jobs', connection: 'AzureWebJobsStorage' });
const iso = () => new Date().toISOString();
const SOURCE = 'endoflife.date';

async function fetchProduct(p) {
  const res = await fetch(`https://endoflife.date/api/${encodeURIComponent(p)}.json`, { headers: { Accept: 'application/json', 'User-Agent': 'NexpatchOnline' }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`endoflife.date answered ${res.status} for ${p}`);
  const list = await res.json();
  if (!Array.isArray(list)) throw new Error(`Unexpected answer for ${p}`);
  return list.map(c => ({ cycle: String(c.cycle), eol: c.eol, latest: c.latest || '', releaseDate: c.releaseDate || '', lts: c.lts || false }));
}
export async function refreshEol(context = console, { maxAgeHours = 20 } = {}) {
  let ok = 0, failed = 0;
  for (const p of PRODUCTS) {
    const row = await getRow('EolCache', 'global', p).catch(() => null);
    if (row?.fetchedAt && Date.now() - Date.parse(row.fetchedAt) < maxAgeHours * 36e5) continue;
    try { await putRow('EolCache', 'global', p, { json: JSON.stringify(await fetchProduct(p)), fetchedAt: iso(), error: '' }, 'Merge'); ok++; }
    catch (e) { failed++; await putRow('EolCache', 'global', p, { error: String(e.message).slice(0, 200), errorAt: iso() }, 'Merge').catch(() => {}); context.warn?.(`EOL ${p}: ${e.message}`); }
  }
  return { ok, failed };
}
async function cycles() {
  let rows = await listRows('EolCache', 'global', 500).catch(() => []);
  if (!rows.some(r => r.json)) { await refreshEol(); rows = await listRows('EolCache', 'global', 500).catch(() => []); }
  const m = new Map(); let oldest = '';
  for (const r of rows) { if (!r.json) continue; try { m.set(r.rowKey, JSON.parse(r.json)); if (!oldest || r.fetchedAt < oldest) oldest = r.fetchedAt; } catch {} }
  return { map: m, asOf: oldest || null };
}
export async function tenantEol(tid) {
  const [inv, c] = await Promise.all([getInventory(tid), cycles()]);
  return { findings: eolFindings({ inventory: inv, cycles: c.map }), dataAsOf: c.asOf, source: SOURCE };
}

app.timer('eolRefresh', { schedule: '0 50 3 * * *', handler: async (_t, context) => { const r = await refreshEol(context); context.log(`EOL refresh: ${r.ok} updated, ${r.failed} failed`); } });

app.http('eolReport', { methods: ['GET'], authLevel: 'anonymous', route: 'reports/eol', handler: withUser(async (_r, _c, user) => {
  const t = await getTenant(user.tenantId); if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  return { ...(await tenantEol(user.tenantId)), inventorySyncedAt: t.lastSyncAt || null };
}, 'viewer') });

// POST /api/removals { name, match: 'exact' | 'startsWith', label, switches, reason, options }
// options: the same deployment options as publishing (rings or groups); the intent is always "required".
app.http('removalStart', { methods: ['POST'], authLevel: 'anonymous', route: 'removals', extraOutputs: [queue], handler: withUser(async (req, context, user) => {
  const t = await getTenant(user.tenantId);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  if (!planStatus(t).active) throw new HttpError(402, 'Your plan has ended. Renew to remove software.');
  if (!featureOn(t, 'apps')) throw new HttpError(403, featureMessage('apps'));
  const b = await readJson(req);
  const name = String(b.name || '').trim().slice(0, 200), match = b.match === 'startsWith' ? 'startsWith' : 'exact';
  if (name.length < 3) throw new HttpError(400, 'Choose the app to remove.');
  if (match === 'startsWith' && name.length < 4) throw new HttpError(400, 'Use at least 4 characters when removing everything that starts with a name.');
  if (/^(microsoft|windows|intel|nvidia|amd|realtek|nexpatch)/i.test(name) && b.confirmSystem !== true) throw new HttpError(409, `“${name}” looks like part of Windows, a driver or NexpatchOnline itself. Removing it could break devices. Confirm to go ahead.`);
  const o = b.options && typeof b.options === 'object' ? b.options : { method: 'groups', assignments: [{ intent: 'required', target: 'allDevices', mode: 'include' }] };
  o.ringIntent = 'required';
  if (Array.isArray(o.assignments)) o.assignments = o.assignments.map(a => ({ ...a, intent: 'required' }));
  o.summary = `Remove ${name}`;
  const label = String(b.label || name).trim().slice(0, 120);
  const jobId = randomUUID();
  await saveJob(user.tenantId, jobId, { status: 'queued', appName: `Remove ${label}`, wingetId: '', source: 'removal', operationType: 'deployment', summary: o.summary,
    createdBy: user.email || user.userId, createdAt: iso(), log: JSON.stringify([]),
    request: JSON.stringify({ app: { name: `Remove ${label}`, source: 'removal', removal: { name, match, label, switches: String(b.switches || '').slice(0, 200), reason: String(b.reason || '').slice(0, 300) } }, options: o }) });
  context.extraOutputs.set(queue, { tenantId: user.tenantId, jobId });
  await audit(user.tenantId, user.email || user.userId, 'started removal', `${name}${match === 'startsWith' ? '*' : ''}`);
  return { jobId };
}, 'admin') });

app.http('removalList', { methods: ['GET'], authLevel: 'anonymous', route: 'removals', handler: withUser(async (req, _c, user) => {
  const jobs = (await listJobs(user.tenantId, 2000)).filter(j => j.source === 'removal' && !j.removedAt).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30);
  const withCounts = req.query.get('counts') === '1';
  const out = [];
  for (const j of jobs) {
    let counts = null;
    if (withCounts && j.status === 'succeeded' && j.appId) counts = await installCounts(user.tenantId, j.appId).catch(() => null);
    out.push({ id: j.rowKey, name: j.appName, status: j.status, createdAt: j.createdAt, createdBy: j.createdBy, error: j.error || '', appId: j.appId || '',
      counts: counts ? { removed: counts.installed, failed: counts.failed, pending: counts.pending, errors: counts.topErrors } : null });
  }
  return { removals: out };
}, 'viewer') });
