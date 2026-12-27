// Sends a company's alerts: to its Teams or Slack channels and, if chosen, by email to its owners and admins.
// Settings live in the AutoUpdate table, row "alerts". Never throws: an alert that can't be sent is logged.
import { getRow, putRow, listMemberRows } from './store.js';
import { sendEmail, emailIsConfigured, escapeHtml } from './email.js';
import { ALERT_DEFAULTS, cleanAlerts, chatBody, EVENTS } from './rollouts.js';
import { cleanTickets, serviceNowRequest, jiraRequest, ticketRef, TICKET_EVENTS } from './tickets.js';
import { getTenant } from './store.js';

export const SITE = () => String(process.env.PUBLIC_APP_URL || process.env.WEBSITE_URL || 'https://nexpatchonline.com').replace(/\/$/, '');
export async function alertSettings(tid) {
  const row = await getRow('AutoUpdate', tid, 'alerts').catch(() => null);
  if (!row?.alertsJson) return { ...ALERT_DEFAULTS, events: { ...ALERT_DEFAULTS.events } };
  try { return cleanAlerts(JSON.parse(row.alertsJson)).settings; } catch { return { ...ALERT_DEFAULTS, events: { ...ALERT_DEFAULTS.events } }; }
}
export async function adminEmails(tid, settings) {
  const out = new Set(String(settings.extraEmails || '').split(',').filter(Boolean));
  if (settings.emailAdmins) for (const m of await listMemberRows(tid).catch(() => [])) if (m.kind === 'member' && ['owner', 'admin'].includes(m.role) && m.email) out.add(String(m.email).toLowerCase());
  return [...out].slice(0, 50);
}

export async function ticketSettings(tid) {
  const row = await getRow('AutoUpdate', tid, 'tickets').catch(() => null);
  if (!row?.ticketsJson) return cleanTickets({}).settings;
  try { const raw = JSON.parse(row.ticketsJson); return cleanTickets(raw, raw).settings; } catch { return cleanTickets({}).settings; }
}
// Opens a ticket in every connected system. Returns [{ system, ok, ref, error }].
export async function openTickets(tid, msg, { settings = null, org = '' } = {}) {
  const s = settings || await ticketSettings(tid), out = [];
  const name = org || (await getTenant(tid).catch(() => null))?.label || 'NexpatchOnline organization';
  for (const [kind, req] of [['servicenow', s.servicenow?.enabled && serviceNowRequest(s.servicenow, msg, name)], ['jira', s.jira?.enabled && jiraRequest(s.jira, msg, name)]]) {
    if (!req) continue;
    try {
      const res = await fetch(req.url, { ...req.init, signal: AbortSignal.timeout(15000) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(`${kind === 'jira' ? 'Jira' : 'ServiceNow'} answered ${res.status}${body?.errorMessages?.[0] ? ': ' + body.errorMessages[0] : body?.error?.message ? ': ' + body.error.message : ''}`);
      out.push({ system: kind, ok: true, ref: ticketRef(kind, body) });
    } catch (e) { out.push({ system: kind, ok: false, error: String(e.message).slice(0, 200) }); }
  }
  return out;
}

export async function postWebhook(w, msg) {
  const res = await fetch(w.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(chatBody(w.type, msg)), signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${w.name} answered ${res.status}`);
}

// event: a key of EVENTS. msg: { title, text, link, facts: [[label, value]] }. once: a key so the same alert is sent
// only once (for example `planEnding|2026-12-31`).
export async function notifyOrg(tid, event, msg, { once = '', email = true, logger = console } = {}) {
  try {
    const s = await alertSettings(tid);
    if (!s.events[event]) return { sent: 0 };
    if (once) {
      const key = `sent-${Buffer.from(once).toString('base64url').slice(0, 200)}`;
      if (await getRow('AutoUpdate', tid, key).catch(() => null)) return { sent: 0, duplicate: true };
      await putRow('AutoUpdate', tid, key, { at: new Date().toISOString(), event });
    }
    const full = { ...msg, link: msg.link || `${SITE()}/#deployments` };
    let sent = 0;
    for (const w of s.webhooks) { try { await postWebhook(w, full); sent++; } catch (e) { logger.warn?.(`Alert to ${w.name} failed: ${e.message}`); } }
    if (email && emailIsConfigured()) {
      const to = await adminEmails(tid, s);
      if (to.length) {
        const facts = (full.facts || []).map(([k, v]) => `<tr><td style="padding:4px 10px;color:#475467">${escapeHtml(k)}</td><td style="padding:4px 10px"><b>${escapeHtml(String(v))}</b></td></tr>`).join('');
        const r = await sendEmail({ to: to.map(email => ({ email })), subject: full.title, tags: ['nexpatchonline', `alert-${event}`],
          htmlContent: `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto"><h2>${escapeHtml(full.title)}</h2><p>${escapeHtml(full.text)}</p>${facts ? `<table>${facts}</table>` : ''}<p><a href="${escapeHtml(full.link)}" style="display:inline-block;background:#3346E0;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open NexpatchOnline</a></p><p style="color:#667085;font-size:12px">${escapeHtml(EVENTS[event])}. Choose which alerts you get under Deployments → Alerts and weekly report.</p></div>`,
          textContent: `${full.title}\n\n${full.text}\n${(full.facts || []).map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${full.link}` }, logger).catch(() => ({ sent: false }));
        if (r?.sent !== false) sent += to.length;
      }
    }
    let tickets = [];
    if (TICKET_EVENTS[event]) {
      const ts = await ticketSettings(tid);
      if (ts.events[event] && (ts.servicenow.enabled || ts.jira.enabled)) tickets = await openTickets(tid, full, { settings: ts });
      for (const t of tickets) if (!t.ok) logger.warn?.(`Ticket in ${t.system} for ${tid} failed: ${t.error}`);
    }
    return { sent, tickets };
  } catch (e) { logger.warn?.(`Alert ${event} for ${tid} failed: ${e.message}`); return { sent: 0, error: e.message }; }
}
