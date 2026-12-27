// Vulnerability fix deadlines and ServiceNow / Jira ticketing settings.
//   GET  /api/vulnerabilities/deadlines   open and recently fixed items with their deadlines (viewer)
//   PUT  /api/vulnerabilities/deadlines   change the deadline policy (admin)
//   GET  /api/tickets, PUT /api/tickets, POST /api/tickets/test   ticketing settings (secrets never returned)
//   timer daily                           tracks every exposure, warns before a deadline and when one is missed
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRow, listRows, listActiveTenants, getTenant, audit } from '../lib/store.js';
import { cleanSla, trackExposures, slaState, fixStats, TIER_LABEL } from '../lib/sla.js';
import { cleanTickets, maskTickets } from '../lib/tickets.js';
import { notifyOrg, openTickets, ticketSettings, SITE } from '../lib/notify.js';
import { tenantVulnerabilities } from './cve.js';
import { planStatus } from '../lib/plan.js';
import { accessOf } from '../lib/tenantsettings.js';
import { rateLimit } from '../lib/ratelimit.js';

const T = 'AutoUpdate', TRACK = 'VulnTrack', iso = () => new Date().toISOString();
export const slaSettings = async tid => { const r = await getRow(T, tid, 'sla').catch(() => null); try { return cleanSla(r?.slaJson ? JSON.parse(r.slaJson) : {}); } catch { return cleanSla({}); } };
export const trackRows = async tid => (await listRows(TRACK, tid, 5000).catch(() => [])).map(r => ({ ...r, key: r.rowKey }));

// Updates the tracking rows for one organization from its current vulnerability report.
export async function trackTenant(tid, { logger = console, alert = true } = {}) {
  const sla = await slaSettings(tid), rows = new Map((await trackRows(tid)).map(r => [r.key, r]));
  const report = await tenantVulnerabilities(tid);
  const next = trackExposures({ exposures: report.exposures, rows, sla });
  for (const r of next) { const { key, partitionKey, rowKey, etag, timestamp, ...fields } = r; await putRow(TRACK, tid, key, fields); }
  if (!alert || !sla.enabled) return { tracked: next.length };
  const now = Date.now();
  for (const r of next) {
    const state = slaState(r, now, sla.warnDays);
    if (state === 'soon' && !r.warnedAt) {
      await notifyOrg(tid, 'slaSoon', { title: `Fix deadline close: ${r.app} ${r.version}`, text: `${TIER_LABEL[r.tier]} vulnerabilities on ${r.devices} device${r.devices === 1 ? '' : 's'} must be fixed by ${new Date(r.dueAt).toUTCString()}.${r.fixVersion ? ` Update to ${r.fixVersion}.` : ''}`,
        link: `${SITE()}/#vulnerabilities`, facts: [['App', `${r.app} ${r.version}`], ['Severity', TIER_LABEL[r.tier]], ['Due', r.dueAt.slice(0, 10)], ['Devices', r.devices]] }, { once: `slaSoon|${r.key}|${r.dueAt}`, logger });
      await putRow(TRACK, tid, r.key, { warnedAt: iso() }, 'Merge');
    }
    if (state === 'overdue' && !r.missedAt) {
      await notifyOrg(tid, 'slaMissed', { title: `Fix deadline missed: ${r.app} ${r.version}`, text: `${TIER_LABEL[r.tier]} vulnerabilities on ${r.devices} device${r.devices === 1 ? '' : 's'} were due by ${new Date(r.dueAt).toUTCString()} and are still there.${r.fixVersion ? ` Update to ${r.fixVersion}.` : ''}`,
        link: `${SITE()}/#vulnerabilities`, facts: [['App', `${r.app} ${r.version}`], ['Severity', TIER_LABEL[r.tier]], ['Was due', r.dueAt.slice(0, 10)], ['Devices', r.devices]] }, { once: `slaMissed|${r.key}|${r.dueAt}`, logger });
      await putRow(TRACK, tid, r.key, { missedAt: iso() }, 'Merge');
    }
  }
  return { tracked: next.length };
}

app.timer('vulnSlaTick', { schedule: '0 40 10 * * *', handler: async (_t, context) => {
  for (const t of await listActiveTenants()) {
    if (!planStatus(t).active || accessOf(t) !== 'active') continue;
    try { const r = await trackTenant(t.rowKey, { logger: context }); context.log(`SLA ${t.rowKey}: ${r.tracked} tracked`); } catch (e) { context.warn?.(`SLA ${t.rowKey}: ${e.message}`); }
  }
} });

app.http('slaGet', { methods: ['GET'], authLevel: 'anonymous', route: 'vulnerabilities/deadlines', handler: withUser(async (req, _c, user) => {
  const tid = user.tenantId, sla = await slaSettings(tid);
  let rows = await trackRows(tid);
  if (!rows.length || req.query.get('refresh') === '1') { await trackTenant(tid, { alert: false }).catch(() => {}); rows = await trackRows(tid); }
  const now = Date.now();
  const open = rows.filter(r => !r.resolvedAt).map(r => ({ id: r.key, app: r.app, version: r.version, tier: r.tier, label: TIER_LABEL[r.tier] || r.tier, devices: Number(r.devices) || 0, cveCount: Number(r.cveCount) || 0,
    firstSeenAt: r.firstSeenAt, dueAt: r.dueAt || '', state: slaState(r, now, sla.warnDays), fixVersion: r.fixVersion || '' }))
    .sort((a, b) => ({ overdue: 0, soon: 1, ok: 2, none: 3 }[a.state] - { overdue: 0, soon: 1, ok: 2, none: 3 }[b.state]) || String(a.dueAt || '9').localeCompare(String(b.dueAt || '9')));
  const fixed = rows.filter(r => r.resolvedAt).sort((a, b) => String(b.resolvedAt).localeCompare(String(a.resolvedAt))).slice(0, 30)
    .map(r => ({ app: r.app, version: r.version, label: TIER_LABEL[r.tier] || r.tier, firstSeenAt: r.firstSeenAt, resolvedAt: r.resolvedAt, days: Math.round((Date.parse(r.resolvedAt) - Date.parse(r.firstSeenAt)) / 864e5 * 10) / 10, onTime: r.metSla === true || r.metSla === 'true' }));
  return { sla, open, fixed, stats90: fixStats(rows, { from: now - 90 * 864e5, to: now }), counts: { overdue: open.filter(o => o.state === 'overdue').length, soon: open.filter(o => o.state === 'soon').length, open: open.length } };
}, 'viewer') });

app.http('slaPut', { methods: ['PUT'], authLevel: 'anonymous', route: 'vulnerabilities/deadlines', handler: withUser(async (req, _c, user) => {
  const sla = cleanSla(await readJson(req));
  await putRow(T, user.tenantId, 'sla', { slaJson: JSON.stringify(sla), updatedAt: iso(), updatedBy: user.email || user.userId }, 'Merge');
  await audit(user.tenantId, user.email || user.userId, 'changed fix deadlines', `${sla.enabled ? 'on' : 'off'}: ` + Object.entries(sla.days).map(([k, v]) => `${k} ${v || 'none'}`).join(', '));
  return { sla };
}, 'admin') });

app.http('ticketsGet', { methods: ['GET'], authLevel: 'anonymous', route: 'tickets', handler: withUser(async (_r, _c, user) => ({ settings: maskTickets(await ticketSettings(user.tenantId)) }), 'admin') });
app.http('ticketsPut', { methods: ['PUT'], authLevel: 'anonymous', route: 'tickets', handler: withUser(async (req, _c, user) => {
  const prev = await ticketSettings(user.tenantId);
  const { settings, errors } = cleanTickets(await readJson(req), prev);
  if (errors.length) throw new HttpError(400, errors[0]);
  await putRow(T, user.tenantId, 'tickets', { ticketsJson: JSON.stringify(settings), updatedAt: iso(), updatedBy: user.email || user.userId }, 'Merge');
  await audit(user.tenantId, user.email || user.userId, 'changed ticketing', [settings.servicenow.enabled && `ServiceNow ${settings.servicenow.instance}`, settings.jira.enabled && `Jira ${settings.jira.site} ${settings.jira.project}`].filter(Boolean).join(', ') || 'off');
  return { settings: maskTickets(settings) };
}, 'admin') });
app.http('ticketsTest', { methods: ['POST'], authLevel: 'anonymous', route: 'tickets/test', handler: withUser(async (_r, _c, user) => {
  await rateLimit('alertTest', `t:${user.tenantId}`);
  const s = await ticketSettings(user.tenantId);
  if (!s.servicenow.enabled && !s.jira.enabled) throw new HttpError(409, 'Connect ServiceNow or Jira first, then save.');
  const t = await getTenant(user.tenantId);
  return { results: await openTickets(user.tenantId, { title: 'Test ticket', text: `${user.email || 'An admin'} created this test from NexpatchOnline. You can close it.`, link: `${SITE()}/#deployments`, facts: [['Created', new Date().toUTCString()]] }, { settings: s, org: t?.label || '' }) };
}, 'admin') });
