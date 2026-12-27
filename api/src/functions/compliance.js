// Monthly compliance report for auditors.
//   GET /api/reports/compliance?month=YYYY-MM   the report data; the page turns it into a printable PDF (viewer)
//   timer on the 1st of each month               emails owners and admins that last month's report is ready
import { app } from '@azure/functions';
import { withUser, HttpError } from '../lib/http.js';
import { getTenant, listRows, listJobs, listAudit, getInventory, listActiveTenants } from '../lib/store.js';
import { complianceReport, monthRange } from '../lib/compliance.js';
import { slaSettings, trackRows } from './sla.js';
import { tenantEol } from './eol.js';
import { listRollouts } from './rollouts.js';
import { alertSettings, adminEmails, SITE } from '../lib/notify.js';
import { sendEmail, emailIsConfigured, escapeHtml } from '../lib/email.js';
import { planStatus } from '../lib/plan.js';
import { accessOf } from '../lib/tenantsettings.js';

const orgName = t => t?.label || t?.orgName || t?.company || 'your organization';
export async function buildCompliance(tid, month) {
  const t = await getTenant(tid);
  const r = monthRange(month);
  const [catalogRows, inventory, jobs, audit, vulnTrack, sla, eol, rollouts, changes] = await Promise.all([
    listRows('Catalog', 'global', 5000), getInventory(tid), listJobs(tid, 5000), listAudit(tid, 5000), trackRows(tid), slaSettings(tid),
    tenantEol(tid).catch(() => ({ findings: [] })), listRollouts(tid, 200).catch(() => []), listRows('ConfigChanges', tid, 5000).catch(() => [])]);
  const catalog = catalogRows.filter(c => c.enabled !== false).map(c => ({ name: c.name, reg: c.reg || c.name, latestVersion: c.latestVersion || c.packageVersion || '' }));
  let vulnSummary = null; try { vulnSummary = t?.vulnSummary ? JSON.parse(t.vulnSummary) : null; } catch {}
  const configChanges = changes.filter(c => { const x = Date.parse(c.at || ''); return x >= r.from && x <= r.to; }).length;
  return complianceReport({ org: orgName(t), month: r.month, catalog, inventory, jobs, audit, vulnTrack, sla, eol: eol.findings || [], rollouts, vulnSummary, configChanges });
}

app.http('complianceReport', { methods: ['GET'], authLevel: 'anonymous', route: 'reports/compliance', handler: withUser(async (req, _c, user) => {
  const t = await getTenant(user.tenantId); if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  const month = String(req.query.get('month') || '');
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new HttpError(400, 'Choose a month like 2026-12.');
  return buildCompliance(user.tenantId, month);
}, 'viewer') });

// 1st of the month, 13:05 UTC: last month's report.
app.timer('monthlyCompliance', { schedule: '0 5 13 1 * *', handler: async (_t, context) => {
  if (!emailIsConfigured()) return;
  const d = new Date(); d.setUTCMonth(d.getUTCMonth() - 1);
  const month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  for (const t of await listActiveTenants()) {
    try {
      if (!planStatus(t).active || accessOf(t) !== 'active') continue;
      const s = await alertSettings(t.rowKey); if (!s.monthly?.enabled) continue;
      const to = await adminEmails(t.rowKey, s); if (!to.length) continue;
      const r = await buildCompliance(t.rowKey, month);
      const link = `${SITE()}/#reports`;
      const lines = [['Installs on the newest version', r.patch.pct == null ? 'No data' : `${r.patch.pct}%`], ['Updates published', r.publishing.succeeded], ['Vulnerabilities fixed', r.vulnerabilities.fixed.reduce((n, x) => n + x.fixed, 0)],
        ['Fix deadlines missed (open now)', r.vulnerabilities.overdue], ['Unsupported software found', r.unsupported.length], ['Changes recorded', r.changesTotal]];
      await sendEmail({ to: to.map(email => ({ email })), subject: `${r.org}: compliance report for ${month}`, tags: ['nexpatchonline', 'compliance-report'],
        htmlContent: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto"><h2>Compliance report for ${escapeHtml(month)}</h2><p>${escapeHtml(r.org)}</p><table style="border-collapse:collapse;width:100%">${lines.map(([k, v]) => `<tr><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb">${escapeHtml(k)}</td><td style="padding:6px 10px;border-bottom:1px solid #e5e7eb;text-align:right"><b>${escapeHtml(String(v))}</b></td></tr>`).join('')}</table><p><a href="${escapeHtml(link)}" style="display:inline-block;background:#3346E0;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open the report and download the PDF</a></p><p style="color:#667085;font-size:12px">Turn this email off under Deployments → Alerts and weekly report.</p></div>`,
        textContent: `Compliance report for ${month} — ${r.org}\n` + lines.map(([k, v]) => `${k}: ${v}`).join('\n') + `\n\n${link}` }, context);
    } catch (e) { context.warn?.(`Monthly compliance ${t.rowKey}: ${e.message}`); }
  }
} });
