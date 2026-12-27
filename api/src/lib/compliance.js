// The monthly compliance report for auditors (ISO 27001, SOC 2, cyber insurance): patch level, how fast
// vulnerabilities were fixed, unsupported software and every change made through NexpatchOnline. Pure.
import { fixStats, slaState, TIERS, TIER_LABEL } from './sla.js';
import { compareVersions } from './winget.js';
import { belongsTo } from './cve.js';

export function monthRange(month, now = Date.now()) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(month || '')) || null;
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, 1)) : new Date(Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1));
  const from = d.getTime(), to = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 1;
  return { month: `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`, from, to: Math.min(to, now) };
}

// Patch level now: installs of catalog apps on the newest version, per app.
export function patchLevel(catalog = [], inventory = []) {
  const apps = [];
  let current = 0, total = 0;
  for (const a of catalog) {
    if (!a.latestVersion) continue;
    const rows = inventory.filter(r => belongsTo(r, a) && r.version);
    if (!rows.length) continue;
    const t = rows.reduce((n, r) => n + (Number(r.deviceCount) || 0), 0);
    const c = rows.filter(r => compareVersions(r.version, a.latestVersion) >= 0).reduce((n, r) => n + (Number(r.deviceCount) || 0), 0);
    current += c; total += t;
    apps.push({ app: a.name, latest: a.latestVersion, installs: t, current: c, pct: t ? Math.round((c / t) * 1000) / 10 : null });
  }
  apps.sort((x, y) => (x.pct ?? 101) - (y.pct ?? 101) || y.installs - x.installs);
  return { pct: total ? Math.round((current / total) * 1000) / 10 : null, installs: total, current, apps };
}

export function complianceReport({ org, month, now = Date.now(), catalog = [], inventory = [], jobs = [], audit = [], vulnTrack = [], sla, eol = [], rollouts = [], vulnSummary = null, configChanges = 0 }) {
  const r = monthRange(month, now), inMonth = iso => { const t = Date.parse(iso || ''); return t >= r.from && t <= r.to; };
  const monthJobs = jobs.filter(j => inMonth(j.finishedAt || j.createdAt));
  const open = vulnTrack.filter(v => !v.resolvedAt);
  const stats = fixStats(vulnTrack, { from: r.from, to: r.to });
  const changes = audit.filter(a => inMonth(a.at)).sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return {
    org, month: r.month, from: new Date(r.from).toISOString(), to: new Date(r.to).toISOString(), generatedAt: new Date(now).toISOString(),
    patch: patchLevel(catalog, inventory),
    publishing: { succeeded: monthJobs.filter(j => j.status === 'succeeded').length, failed: monthJobs.filter(j => j.status === 'failed').length,
      automatic: monthJobs.filter(j => j.status === 'succeeded' && (j.autoUpdate === true || j.autoUpdate === 'true')).length,
      removals: monthJobs.filter(j => j.status === 'succeeded' && j.source === 'removal').length,
      rolloutsPaused: rollouts.filter(x => inMonth(x.pausedAt)).length },
    vulnerabilities: {
      now: { knownExploited: Number(vulnSummary?.knownExploited) || 0, critical: Number(vulnSummary?.cves?.CRITICAL) || 0, high: Number(vulnSummary?.cves?.HIGH) || 0, exposedInstalls: Number(vulnSummary?.deviceInstallsExposed) || 0 },
      sla: sla ? { enabled: sla.enabled, days: sla.days } : null,
      fixed: TIERS.map(t => ({ tier: t, label: TIER_LABEL[t], deadlineDays: sla?.days?.[t] || 0, ...stats[t] })),
      open: open.map(v => ({ app: v.app, version: v.version, tier: v.tier, label: TIER_LABEL[v.tier] || v.tier, firstSeenAt: v.firstSeenAt, dueAt: v.dueAt || '', state: slaState(v, now, sla?.warnDays ?? 2), devices: Number(v.devices) || 0 }))
        .sort((a, b) => (a.state === 'overdue' ? 0 : 1) - (b.state === 'overdue' ? 0 : 1) || String(a.dueAt || '9').localeCompare(String(b.dueAt || '9'))),
      overdue: open.filter(v => slaState(v, now) === 'overdue').length
    },
    unsupported: eol.map(e => ({ label: e.label, cycle: e.cycle, eol: e.eol, status: e.status, devices: e.devices, apps: e.apps })),
    configChanges,
    changes: changes.slice(-1000).map(a => ({ at: a.at, actor: a.actor, action: a.action, detail: a.detail })), changesTotal: changes.length
  };
}
