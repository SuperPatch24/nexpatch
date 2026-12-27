// Safe rollouts, maintenance windows, alerts and the weekly report: pure helpers, unit-tested. The functions in
// functions/rollouts.js and functions/alerts.js do the reading, Intune calls and sending.

const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const yes = v => v === true || v === 'true';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

// ---- Safe rollouts ----------------------------------------------------------------------------------------------
// gate: when an app is published to rings, only the first ring gets it; the next ring is added at its start time only
// if the earlier rings installed it well. maxFailurePct: stop when more than this share of finished installs failed.
// minInstalled: successful installs needed before moving on. maxWaitHours: with no failures but too few results,
// move on after waiting this long past the ring's start (so a quiet pilot doesn't block everyone forever).
export const ROLLOUT_DEFAULTS = Object.freeze({ gate: true, maxFailurePct: 10, minInstalled: 1, maxWaitHours: 48 });
export function cleanRollout(b = {}) {
  return { gate: b.gate === undefined ? ROLLOUT_DEFAULTS.gate : yes(b.gate), maxFailurePct: clamp(b.maxFailurePct, 0, 100, ROLLOUT_DEFAULTS.maxFailurePct),
    minInstalled: clamp(b.minInstalled, 0, 1000, ROLLOUT_DEFAULTS.minInstalled), maxWaitHours: clamp(b.maxWaitHours, 0, 336, ROLLOUT_DEFAULTS.maxWaitHours) };
}

// counts: { installed, failed, pending } for the app so far. Returns { action: 'proceed' | 'pause' | 'wait', reason, pct }.
export function gateDecision(counts = {}, rules = ROLLOUT_DEFAULTS, { waitedMs = 0 } = {}) {
  const ok = Number(counts.installed) || 0, bad = Number(counts.failed) || 0, done = ok + bad;
  const pct = done ? Math.round((bad / done) * 1000) / 10 : 0;
  if (bad > 0 && pct > rules.maxFailurePct) return { action: 'pause', pct, reason: `${bad} of ${done} installs failed (${pct}%), more than the ${rules.maxFailurePct}% allowed.` };
  if (ok >= rules.minInstalled) return { action: 'proceed', pct, reason: `${ok} installed${bad ? `, ${bad} failed (${pct}%)` : ''}.` };
  if (waitedMs >= rules.maxWaitHours * 36e5 && !bad) return { action: 'proceed', pct, reason: `Only ${ok} install${ok === 1 ? '' : 's'} reported after ${rules.maxWaitHours} hours and none failed, so the rollout continues.` };
  return { action: 'wait', pct, reason: `Waiting for results: ${ok} installed${bad ? `, ${bad} failed` : ''}, ${Number(counts.pending) || 0} pending. Needs ${rules.minInstalled}.` };
}

// The next ring to add: the first one not added yet whose start time has come (and, with a window, is inside it).
export function nextRing(rings = [], now = Date.now(), window = null) {
  const r = rings.find(x => !x.added);
  if (!r || Date.parse(r.startAt) > now) return null;
  if (window?.enabled && !inWindow(now, window)) return null;
  return r;
}

// ---- Maintenance windows (device local time, Intune applies times in each device's own time zone) -------------
// days: 0 = Sunday … 6 = Saturday. A window may cross midnight (22:00–05:00 belongs to the day it starts).
export const WINDOW_DEFAULTS = Object.freeze({ enabled: false, days: [1, 2, 3, 4, 5], start: '22:00', end: '05:00' });
export function cleanWindow(b = {}) {
  const days = [...new Set((Array.isArray(b.days) ? b.days : WINDOW_DEFAULTS.days).map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  return { enabled: yes(b.enabled), days: days.length ? days : [...WINDOW_DEFAULTS.days], start: HHMM.test(b.start) ? b.start : WINDOW_DEFAULTS.start, end: HHMM.test(b.end) ? b.end : WINDOW_DEFAULTS.end };
}
const mins = hhmm => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
export function inWindow(ms, w) {
  if (!w?.enabled) return true;
  const d = new Date(ms), day = d.getUTCDay(), t = d.getUTCHours() * 60 + d.getUTCMinutes(), s = mins(w.start), e = mins(w.end);
  if (s === e) return w.days.includes(day);
  if (s < e) return w.days.includes(day) && t >= s && t < e;
  return (w.days.includes(day) && t >= s) || (w.days.includes((day + 6) % 7) && t < e);
}
export function nextWindowStart(ms, w) {
  if (!w?.enabled || inWindow(ms, w)) return ms;
  const s = mins(w.start);
  for (let i = 0; i < 8; i++) {
    const d = new Date(ms); d.setUTCDate(d.getUTCDate() + i); d.setUTCHours(Math.floor(s / 60), s % 60, 0, 0);
    if (d.getTime() >= ms && w.days.includes(d.getUTCDay())) return d.getTime();
  }
  return ms;
}

// ---- Alerts -----------------------------------------------------------------------------------------------------
export const EVENTS = Object.freeze({
  publishFailed: 'A publish to Intune failed', rolloutPaused: 'A safe rollout was paused', autoUpdated: 'An automatic update started',
  approvalNeeded: 'An update is waiting for approval', kev: 'A known exploited vulnerability appeared in installed apps', planEnding: 'The plan ends within 7 days',
  slaSoon: 'A vulnerability fix deadline is close', slaMissed: 'A vulnerability missed its fix deadline', monthlyReport: 'The monthly compliance report is ready'
});
const HOSTS = [/^[a-z0-9-]+\.webhook\.office\.com$/i, /\.logic\.azure\.com$/i, /\.environment\.api\.powerplatform\.com$/i, /^hooks\.slack\.com$/i];
export function webhookProblem(url) {
  let u; try { u = new URL(String(url || '').trim()); } catch { return 'That isn’t a web address.'; }
  if (u.protocol !== 'https:') return 'The address must start with https://.';
  if (!HOSTS.some(h => h.test(u.hostname))) return 'Use a Microsoft Teams workflow or incoming webhook address, or a Slack incoming webhook (hooks.slack.com).';
  return '';
}
export const webhookType = url => (/hooks\.slack\.com$/i.test(new URL(url).hostname) ? 'slack' : 'teams');
export const ALERT_DEFAULTS = Object.freeze({ webhooks: [], events: Object.fromEntries(Object.keys(EVENTS).map(k => [k, true])), emailAdmins: true, extraEmails: '', weekly: { enabled: true }, monthly: { enabled: true } });
export function cleanAlerts(b = {}, { keepUrls = [] } = {}) {
  const webhooks = [], errors = [];
  for (const w of (Array.isArray(b.webhooks) ? b.webhooks : []).slice(0, 3)) {
    // A saved address comes back masked; keep the stored one.
    const url = w?.keep && keepUrls[w.keep - 1] ? keepUrls[w.keep - 1] : String(w?.url || '').trim();
    const why = webhookProblem(url);
    if (why) { errors.push(why); continue; }
    webhooks.push({ name: String(w.name || '').trim().slice(0, 60) || (webhookType(url) === 'slack' ? 'Slack' : 'Teams'), url, type: webhookType(url) });
  }
  const events = {};
  for (const k of Object.keys(EVENTS)) events[k] = b.events && k in b.events ? yes(b.events[k]) : true;
  const extra = String(b.extraEmails || '').split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(x => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(x)).slice(0, 20).join(',');
  return { settings: { webhooks, events, emailAdmins: b.emailAdmins === undefined ? true : yes(b.emailAdmins), extraEmails: extra, weekly: { enabled: b.weekly?.enabled === undefined ? true : yes(b.weekly.enabled) }, monthly: { enabled: b.monthly?.enabled === undefined ? true : yes(b.monthly.enabled) } }, errors };
}
// What the page may see: webhook addresses are secrets, so only their end is shown.
export const maskAlerts = s => ({ ...s, webhooks: s.webhooks.map((w, i) => ({ name: w.name, type: w.type, keep: i + 1, url: `…${w.url.slice(-6)}` })) });

export function chatBody(type, { title, text, link, facts = [] }) {
  if (type === 'slack') {
    return { text: `*${title}*\n${text}${link ? `\n<${link}|Open NexpatchOnline>` : ''}`,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `*${title}*\n${text}` } },
        ...(facts.length ? [{ type: 'section', fields: facts.slice(0, 10).map(([k, v]) => ({ type: 'mrkdwn', text: `*${k}*\n${v}` })) }] : []),
        ...(link ? [{ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open NexpatchOnline' }, url: link }] }] : [])] };
  }
  return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: {
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', type: 'AdaptiveCard', version: '1.4',
    body: [{ type: 'TextBlock', text: title, weight: 'Bolder', size: 'Medium', wrap: true }, { type: 'TextBlock', text, wrap: true },
      ...(facts.length ? [{ type: 'FactSet', facts: facts.slice(0, 10).map(([k, v]) => ({ title: k, value: String(v) })) }] : [])],
    actions: link ? [{ type: 'Action.OpenUrl', title: 'Open NexpatchOnline', url: link }] : [] } }] };
}

// ---- Weekly report ------------------------------------------------------------------------------------------------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function weeklyNumbers({ jobs = [], installReports = [], vuln = null, devices = null, rollouts = [], now = Date.now() }) {
  const since = now - 7 * 864e5, recent = jobs.filter(j => Date.parse(j.finishedAt || j.createdAt || 0) >= since);
  const ok = recent.filter(j => j.status === 'succeeded'), failed = recent.filter(j => j.status === 'failed');
  const installed = installReports.reduce((n, r) => n + (Number(r.installed) || 0), 0), instFailed = installReports.reduce((n, r) => n + (Number(r.failed) || 0), 0);
  return {
    published: ok.length, automatic: ok.filter(j => j.autoUpdate === true || j.autoUpdate === 'true').length, failed: failed.length,
    failedApps: [...new Set(failed.map(j => j.appName))].slice(0, 5), apps: [...new Set(ok.map(j => `${j.appName}${j.version ? ' ' + j.version : ''}`))].slice(0, 8),
    installed, instFailed, installRate: installed + instFailed ? Math.round((installed / (installed + instFailed)) * 1000) / 10 : null,
    knownExploited: Number(vuln?.knownExploited) || 0, critical: Number(vuln?.cves?.CRITICAL) || 0, devices: Number(devices) || null,
    paused: rollouts.filter(r => r.status === 'paused').length
  };
}
export function weeklyEmail(org, n, link) {
  const row = (k, v) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;color:#475467">${esc(k)}</td><td style="padding:8px 12px;border-bottom:1px solid #e5e7eb;font-weight:700;text-align:right">${esc(v)}</td></tr>`;
  const rows = [['Updates published', n.published + (n.automatic ? ` (${n.automatic} automatic)` : '')], ['Publishes that failed', n.failed],
    ['App installs succeeded', n.installRate == null ? 'No results imported' : `${n.installRate}%`], ['Known exploited flaws in installed apps', n.knownExploited],
    ['Critical flaws in installed apps', n.critical], ...(n.devices ? [['Computers', n.devices]] : []), ...(n.paused ? [['Rollouts paused', n.paused]] : [])];
  const subject = `${org}: your week in patching — ${n.published} update${n.published === 1 ? '' : 's'}${n.failed ? `, ${n.failed} failed` : ''}`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:620px;margin:auto;color:#101828"><h2 style="margin:0 0 4px">Your week in patching</h2><p style="color:#475467;margin:0 0 16px">${esc(org)} · last 7 days</p>
<table style="border-collapse:collapse;width:100%;font-size:14px">${rows.map(r => row(...r)).join('')}</table>
${n.apps.length ? `<p style="margin:16px 0 4px"><b>Updated:</b> ${n.apps.map(esc).join(', ')}</p>` : ''}${n.failedApps.length ? `<p style="margin:4px 0;color:#b42318"><b>Failed:</b> ${n.failedApps.map(esc).join(', ')}</p>` : ''}
<p style="margin:20px 0"><a href="${esc(link)}" style="display:inline-block;background:#3346E0;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Open NexpatchOnline</a></p>
<p style="color:#667085;font-size:12px">You get this weekly summary because you are an administrator of ${esc(org)} on NexpatchOnline. Turn it off under Deployments → Alerts and weekly report.</p></div>`;
  const text = `Your week in patching — ${org}\n` + rows.map(([k, v]) => `${k}: ${v}`).join('\n') + (n.apps.length ? `\nUpdated: ${n.apps.join(', ')}` : '') + (n.failedApps.length ? `\nFailed: ${n.failedApps.join(', ')}` : '') + `\n\n${link}`;
  return { subject, html, text };
}
