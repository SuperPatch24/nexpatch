// Health checks (lib/health.js): timer, public status endpoint, Admin Center view and the status notice.
import { app } from '@azure/functions';
import { withUser, HttpError, readJson, json } from '../lib/http.js';
import { platformRole } from '../lib/platform.js';
import { getRow, putRow, listRows, listAllTenants, audit, getTenant } from '../lib/store.js';
import { runChecks, logLines, worst, COMPONENTS, PUBLIC_STATUS, publicStatusOf } from '../lib/health.js';
import { recentHealthEvents } from '../lib/healthevents.js';
import { backupContainer, PREFIX } from '../lib/backup.js';
import { orgStatus } from '../lib/orgstatus.js';
import { featureOn, PRODUCT_FEATURES } from '../lib/tenantsettings.js';

const T = 'HealthChecks', P = 'global';
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

const sources = {
  ping: () => getRow(T, P, 'latest'),
  async publishJobs() { const out = []; for (const t of (await listAllTenants()).slice(0, 500)) out.push(...await listRows('PublishJobs', t.rowKey, 300)); return out; },
  async packagingJobs() { const out = []; for (const t of (await listAllTenants()).slice(0, 500)) out.push(...await listRows('PackagingJobs', t.rowKey, 300)); return out; },
  async agentDevices() { const out = []; for (const t of (await listAllTenants()).slice(0, 500)) out.push(await listRows('AgentDevices', t.rowKey, 2000)); return out; },
  async latestBackup() { try { const b = (await backupContainer()).getBlockBlobClient(`${PREFIX}latest.json`); return JSON.parse((await b.downloadToBuffer()).toString('utf8')); } catch (e) { if (e.statusCode === 404) return null; throw e; } },
  billingEvents: () => recentHealthEvents('stripe-webhook', 100)
};

async function runAndStore(log) {
  const checks = await runChecks(sources);
  for (const line of logLines(checks)) (line.startsWith('NXHEALTH FAIL') ? log.error : line.startsWith('NXHEALTH WARN') ? log.warn : log.log)(line);
  const at = new Date().toISOString(), day = at.slice(0, 10);
  await putRow(T, P, 'latest', { at, checks: JSON.stringify(checks) }, 'Replace');
  // Worst status per component per day, for the 30-day bars on the status page.
  const prev = parse((await getRow(T, P, 'day-' + day))?.worst, {});
  const merged = Object.fromEntries(COMPONENTS.map(c => [c.id, worst([prev[c.id] || 'ok', publicStatusOf(checks.find(x => x.id === c.id))])]));
  await putRow(T, P, 'day-' + day, { worst: JSON.stringify(merged) }, 'Replace');
  return { at, checks };
}

app.timer('healthWatch', { schedule: '0 */15 * * * *', handler: async (_t, context) => {
  await runAndStore({ log: m => context.log(m), warn: m => context.warn(m), error: m => context.error(m) });
} });

// GET /api/org/status – service status for the signed-in user's company (Organization → Service status).
app.http('orgServiceStatus', { methods: ['GET'], authLevel: 'anonymous', route: 'org/status', handler: withUser(async (_r, _c, user) => {
  const tid = user.tenantId;
  const [tenant, latest, notice, publishJobs, packagingJobs, agentDevices] = await Promise.all([getTenant(tid), getRow(T, P, 'latest'), getRow(T, P, 'notice'),
    listRows('PublishJobs', tid, 500), listRows('PackagingJobs', tid, 500), listRows('AgentDevices', tid, 5000)]);
  const features = Object.fromEntries(PRODUCT_FEATURES.map(k => [k, featureOn(tenant, k)]));
  return orgStatus({ tenant: tenant || {}, features, publishJobs, packagingJobs, agentDevices, platform: parse(latest?.checks, []), notice });
}, 'viewer') });

// GET /api/status – signed-in users only (the status page moved into the portal). Platform components and history. Only public components, with plain wording, the notice and 30 days of history.
app.http('publicStatus', { methods: ['GET'], authLevel: 'anonymous', route: 'status', handler: withUser(async () => {
  const [latest, notice, days] = await Promise.all([getRow(T, P, 'latest'), getRow(T, P, 'notice'), listRows(T, P, 200)]);
  const checks = parse(latest?.checks, []).filter(c => c.public);
  const stale = !latest || Date.now() - new Date(latest.at).getTime() > 45 * 60e3;
  const components = COMPONENTS.filter(c => c.public).map(c => {
    const k = checks.find(x => x.id === c.id);
    return { id: c.id, name: c.name, status: k ? PUBLIC_STATUS[publicStatusOf(k)] : 'unknown' };
  });
  const history = days.filter(r => r.rowKey.startsWith('day-')).map(r => ({ day: r.rowKey.slice(4), worst: Object.fromEntries(Object.entries(parse(r.worst, {})).filter(([id]) => COMPONENTS.find(c => c.id === id)?.public).map(([id, s]) => [id, PUBLIC_STATUS[s]])) }))
    .sort((a, b) => a.day.localeCompare(b.day)).slice(-30);
  const n = notice && notice.text ? { text: notice.text, level: notice.level || 'info', updatedAt: notice.updatedAt } : null;
  const overall = n?.level === 'outage' ? 'outage' : components.some(c => c.status === 'outage') ? 'outage' : components.some(c => c.status === 'degraded') || n?.level === 'degraded' ? 'degraded' : stale ? 'unknown' : 'operational';
  return { overall, checkedAt: latest?.at || null, stale, components, history, notice: n };
}, 'viewer') });

const requireOps = user => { if (!['superadmin', 'support'].includes(platformRole(user))) throw new HttpError(403, 'Your platform administrator role does not allow this.'); };

// GET /api/platform/health – every check with details (Admin Center).
app.http('platformHealth', { methods: ['GET'], authLevel: 'anonymous', route: 'platform/health', handler: withUser(async (_r, _c, user) => {
  requireOps(user);
  const [latest, notice] = await Promise.all([getRow(T, P, 'latest'), getRow(T, P, 'notice')]);
  return { at: latest?.at || null, checks: parse(latest?.checks, []), notice: notice?.text ? { text: notice.text, level: notice.level || 'info', updatedAt: notice.updatedAt, updatedBy: notice.updatedBy } : null };
}, 'any') });

// POST /api/platform/health/run – run the checks now.
app.http('platformHealthRun', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/health/run', handler: withUser(async (_r, ctx, user) => {
  requireOps(user);
  return runAndStore({ log: m => ctx.log(m), warn: m => ctx.warn(m), error: m => ctx.error(m) });
}, 'any') });

// PUT /api/platform/status-notice { text, level: info|degraded|outage } – shown on the status page. Empty text removes it.
app.http('platformStatusNotice', { methods: ['PUT'], authLevel: 'anonymous', route: 'platform/status-notice', handler: withUser(async (req, _c, user) => {
  requireOps(user);
  const b = await readJson(req);
  const text = String(b.text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const level = ['info', 'degraded', 'outage'].includes(b.level) ? b.level : 'info';
  await putRow(T, P, 'notice', { text, level, updatedAt: new Date().toISOString(), updatedBy: user.email || user.userId }, 'Replace');
  await audit('global', user.email || user.userId, text ? 'status notice set' : 'status notice removed', text ? `${level}: ${text}` : '');
  return { text, level };
}, 'any') });
