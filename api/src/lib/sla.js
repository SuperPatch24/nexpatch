// Fix deadlines for vulnerabilities: each vulnerable app version must be fixed within a number of days that depends
// on how bad it is. Known exploited flaws (CISA KEV) come first. Pure: functions/sla.js reads and saves.
import { createHash } from 'node:crypto';

const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export const TIERS = ['kev', 'critical', 'high', 'medium', 'low'];
export const TIER_LABEL = { kev: 'Known exploited', critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low' };
export const SLA_DEFAULTS = Object.freeze({ enabled: true, days: { kev: 7, critical: 14, high: 30, medium: 90, low: 0 }, warnDays: 2 });
export function cleanSla(b = {}) {
  const days = {};
  for (const t of TIERS) days[t] = clamp(b.days?.[t], 0, 365, SLA_DEFAULTS.days[t]);
  return { enabled: b.enabled === undefined ? true : b.enabled === true || b.enabled === 'true', days, warnDays: clamp(b.warnDays, 0, 30, SLA_DEFAULTS.warnDays) };
}
export const tierOf = e => (Number(e.knownExploited) > 0 ? 'kev' : String(e.maxSeverity || '').toLowerCase()).replace(/^(none|unknown)$/, 'low');
export const trackKey = e => createHash('sha1').update(`${e.appId || e.app}|${e.version}`).digest('hex');

// exposures: from the vulnerability report. rows: saved tracking rows (Map key -> row). Returns the rows to save:
// new exposures start their clock, escalations shorten the deadline, exposures no longer present are resolved.
export function trackExposures({ exposures = [], rows = new Map(), sla = SLA_DEFAULTS, now = Date.now() }) {
  const nowIso = new Date(now).toISOString(), out = [], seen = new Set();
  for (const e of exposures) {
    const key = trackKey(e), tier = TIERS.includes(tierOf(e)) ? tierOf(e) : 'low', days = sla.days[tier] || 0;
    seen.add(key);
    const prev = rows.get(key);
    const fields = { app: e.app, appId: e.appId || '', version: e.version, tier, devices: Number(e.devices) || 0, cveCount: Number(e.cveCount) || 0, kev: Number(e.knownExploited) || 0,
      maxScore: Number(e.maxScore) || 0, fixVersion: e.fix?.version || '' };
    if (!prev || prev.resolvedAt) {
      out.push({ key, ...fields, firstSeenAt: nowIso, resolvedAt: '', metSla: '', warnedAt: '', missedAt: '', dueAt: days ? new Date(now + days * 864e5).toISOString() : '' });
      continue;
    }
    let dueAt = prev.dueAt || '';
    if (days) { const escalated = new Date(Date.parse(prev.firstSeenAt) + days * 864e5).toISOString(); const floor = new Date(now + Math.min(days, 1) * 864e5).toISOString();
      const candidate = escalated < floor ? floor : escalated; if (!dueAt || candidate < dueAt) dueAt = candidate; }
    out.push({ key, ...fields, firstSeenAt: prev.firstSeenAt, resolvedAt: '', dueAt, warnedAt: prev.warnedAt || '', missedAt: prev.missedAt || '' });
  }
  for (const [key, prev] of rows) if (!seen.has(key) && !prev.resolvedAt) out.push({ key, ...prev, resolvedAt: nowIso, metSla: !prev.dueAt || nowIso <= prev.dueAt });
  return out;
}

export function slaState(row, now = Date.now(), warnDays = 2) {
  if (row.resolvedAt) return 'resolved';
  if (!row.dueAt) return 'none';
  const left = Date.parse(row.dueAt) - now;
  return left < 0 ? 'overdue' : left <= warnDays * 864e5 ? 'soon' : 'ok';
}

// Fix-time statistics for the compliance report: per tier, how many were fixed, the median days, and how many on time.
export function fixStats(rows = [], { from = 0, to = Date.now() } = {}) {
  const out = {};
  for (const t of TIERS) {
    const done = rows.filter(r => r.tier === t && r.resolvedAt && Date.parse(r.resolvedAt) >= from && Date.parse(r.resolvedAt) <= to);
    const d = done.map(r => (Date.parse(r.resolvedAt) - Date.parse(r.firstSeenAt)) / 864e5).sort((a, b) => a - b);
    const median = d.length ? Math.round((d.length % 2 ? d[(d.length - 1) / 2] : (d[d.length / 2 - 1] + d[d.length / 2]) / 2) * 10) / 10 : null;
    out[t] = { fixed: done.length, medianDays: median, onTime: done.filter(r => r.metSla === true || r.metSla === 'true').length };
  }
  return out;
}
