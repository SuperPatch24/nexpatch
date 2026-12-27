// Alerts to Teams / Slack / email and the weekly report (Deployments → Alerts and weekly report).
//   GET  /api/alerts         settings, webhook addresses masked (viewer)
//   PUT  /api/alerts         save (admin)
//   POST /api/alerts/test    send a test alert to every channel (admin)
//   timer daily              plan ending within 7 days, new known exploited flaws
//   timer weekly (Monday)    the weekly report email
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getRow, putRow, listRows, listActiveTenants, listJobs, audit } from '../lib/store.js';
import { cleanAlerts, maskAlerts, weeklyNumbers, weeklyEmail } from '../lib/rollouts.js';
import { alertSettings, adminEmails, postWebhook, notifyOrg, SITE } from '../lib/notify.js';
import { sendEmail, emailIsConfigured } from '../lib/email.js';
import { subscriptionEnd, planStatus } from '../lib/plan.js';
import { accessOf } from '../lib/tenantsettings.js';
import { rateLimit } from '../lib/ratelimit.js';

const TABLE = 'AutoUpdate', iso = () => new Date().toISOString();
const orgName = t => t.label || t.orgName || t.company || t.displayName || 'your organization';

app.http('alertsGet', { methods: ['GET'], authLevel: 'anonymous', route: 'alerts', handler: withUser(async (_r, _c, user) => {
  const s = await alertSettings(user.tenantId);
  return { settings: maskAlerts(s), emailReady: emailIsConfigured(), recipients: (await adminEmails(user.tenantId, s)).length };
}, 'viewer') });

app.http('alertsPut', { methods: ['PUT'], authLevel: 'anonymous', route: 'alerts', handler: withUser(async (req, _c, user) => {
  const cur = await alertSettings(user.tenantId);
  const { settings, errors } = cleanAlerts(await readJson(req), { keepUrls: cur.webhooks.map(w => w.url) });
  if (errors.length) throw new HttpError(400, errors[0]);
  await putRow(TABLE, user.tenantId, 'alerts', { alertsJson: JSON.stringify(settings), updatedAt: iso(), updatedBy: user.email || user.userId }, 'Merge');
  await audit(user.tenantId, user.email || user.userId, 'changed alerts', `${settings.webhooks.length} channel(s), weekly report ${settings.weekly.enabled ? 'on' : 'off'}`);
  return { settings: maskAlerts(settings) };
}, 'admin') });

app.http('alertsTest', { methods: ['POST'], authLevel: 'anonymous', route: 'alerts/test', handler: withUser(async (_req, context, user) => {
  await rateLimit('alertTest', user.tenantId);
  const s = await alertSettings(user.tenantId), results = [];
  const msg = { title: 'Test alert from NexpatchOnline', text: `${user.email || 'An admin'} sent this test. Alerts about failed publishes, paused rollouts and new vulnerabilities will look like this.`, link: `${SITE()}/#deployments`, facts: [['Sent', new Date().toUTCString()]] };
  for (const w of s.webhooks) { try { await postWebhook(w, msg); results.push({ channel: w.name, ok: true }); } catch (e) { results.push({ channel: w.name, ok: false, error: e.message }); } }
  if (emailIsConfigured()) {
    const to = await adminEmails(user.tenantId, s);
    if (to.length) { const r = await sendEmail({ to: to.map(email => ({ email })), subject: msg.title, htmlContent: `<p>${msg.text}</p>`, textContent: msg.text, tags: ['nexpatchonline', 'alert-test'] }, context).catch(e => ({ sent: false, error: e.message }));
      results.push({ channel: `Email to ${to.length} admin${to.length === 1 ? '' : 's'}`, ok: r?.sent !== false, error: r?.error || '' }); }
  }
  if (!results.length) throw new HttpError(409, 'Add a Teams or Slack address, or turn on email to admins, first.');
  return { results };
}, 'admin') });

// Daily: the plan ends within 7 days (once per end date and kind), and new known exploited flaws in installed apps.
app.timer('orgDailyAlerts', { schedule: '0 20 11 * * *', handler: async (_t, context) => {
  for (const t of await listActiveTenants()) {
    try {
      const end = subscriptionEnd(t);
      if (end?.endingSoon) {
        const what = end.kind === 'trial' ? 'free trial' : end.kind === 'offer' ? 'free Starter year' : 'subscription';
        await notifyOrg(t.rowKey, 'planEnding', { title: `Your NexpatchOnline ${what} ends in ${end.daysLeft} day${end.daysLeft === 1 ? '' : 's'}`,
          text: end.cancelled ? 'Renewal is turned off. Turn it back on to keep publishing and syncing.' : 'Contact NexpatchOnline or renew to keep publishing and syncing.', link: `${SITE()}/#organization`,
          facts: [['Ends', new Date(end.endsAt).toUTCString()]] }, { once: `planEnding|${end.kind}|${end.endsAt.slice(0, 10)}|${end.daysLeft <= 1 ? 1 : end.daysLeft <= 3 ? 3 : 7}`, logger: context });
      }
      if (!planStatus(t).active || accessOf(t) !== 'active') continue;
      let vuln = null; try { vuln = t.vulnSummary ? JSON.parse(t.vulnSummary) : null; } catch {}
      const kev = Number(vuln?.knownExploited) || 0, state = await getRow(TABLE, t.rowKey, 'kev-state').catch(() => null), before = Number(state?.count) || 0;
      if (kev > before) await notifyOrg(t.rowKey, 'kev', { title: `${kev - before} new known exploited flaw${kev - before === 1 ? '' : 's'} in your installed apps`,
        text: 'Attackers are already using these flaws. Update the affected apps now.', link: `${SITE()}/#vulnerabilities`, facts: [['Known exploited now', kev]] }, { logger: context });
      if (kev !== before) await putRow(TABLE, t.rowKey, 'kev-state', { count: kev, at: iso() });
    } catch (e) { context.warn?.(`Daily alerts ${t.rowKey}: ${e.message}`); }
  }
} });

// Monday 12:15 UTC (morning in the Americas, afternoon in Europe).
app.timer('weeklyReport', { schedule: '0 15 12 * * 1', handler: async (_t, context) => {
  if (!emailIsConfigured()) return;
  for (const t of await listActiveTenants()) {
    try {
      if (!planStatus(t).active || accessOf(t) !== 'active') continue;
      const s = await alertSettings(t.rowKey);
      if (!s.weekly.enabled) continue;
      const to = await adminEmails(t.rowKey, s);
      if (!to.length) continue;
      const [jobs, installReports, rollouts] = await Promise.all([listJobs(t.rowKey, 2000), listRows('InstallReports', t.rowKey, 5000), listRows(TABLE, t.rowKey, 500)]);
      let vuln = null; try { vuln = t.vulnSummary ? JSON.parse(t.vulnSummary) : null; } catch {}
      const n = weeklyNumbers({ jobs, installReports, vuln, devices: t.deviceEstimate, rollouts: rollouts.filter(r => r.rowKey.startsWith('rollout-')) });
      const mail = weeklyEmail(orgName(t), n, `${SITE()}/#reports`);
      await sendEmail({ to: to.map(email => ({ email })), subject: mail.subject, htmlContent: mail.html, textContent: mail.text, tags: ['nexpatchonline', 'weekly-report'] }, context);
    } catch (e) { context.warn?.(`Weekly report ${t.rowKey}: ${e.message}`); }
  }
} });
