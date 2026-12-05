// Service status for one company (Organization → Service status). Shown only after sign-in, and made from that
// company's own data: its Intune connection, its publishes, its packaging jobs and its devices, plus the platform-wide
// check and any notice from NexpatchOnline. Statuses: ok, warn, fail, off (a part the company doesn't use).
import { publicStatusOf } from './health.js';

const H = 36e5, D = 24 * H;
const ago = (iso, now) => iso ? now - Date.parse(iso) : Infinity;
const when = r => r.finishedAt || r.updatedAt || r.startedAt || r.createdAt || r.timestamp || '';
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : /(s|sh|ch|x)$/.test(w) ? 'es' : 's'}`;
export const STATUS_WORDS = { ok: 'Working', warn: 'Needs attention', fail: 'Problem', off: 'Not in use' };
const RANK = { off: 0, ok: 1, warn: 2, fail: 3 };

export function hoursAgo(iso, now = Date.now()) {
  const ms = ago(iso, now); if (!Number.isFinite(ms)) return 'never';
  if (ms < H) return `${Math.max(1, Math.round(ms / 60e3))} min ago`;
  if (ms < 2 * D) return plural(Math.round(ms / H), 'hour') + ' ago';
  return plural(Math.round(ms / D), 'day') + ' ago';
}

export function orgStatus({ tenant = {}, features = {}, publishJobs = [], packagingJobs = [], agentDevices = [], platform = [], notice = null, now = Date.now() } = {}) {
  const on = k => features[k] !== false;
  const items = [];
  const platformOf = id => publicStatusOf(platform.find(c => c.id === id));
  const plat = id => ({ ok: 'ok', warn: 'warn', fail: 'fail' })[platformOf(id)] || 'ok';

  // NexpatchOnline itself
  const svc = plat('api');
  items.push({ id: 'service', name: 'NexpatchOnline service', status: svc,
    detail: svc === 'ok' ? 'The portal and API are working.' : svc === 'warn' ? 'Some requests are slower or failing more than usual.' : 'The portal or API is having problems. We’re working on it.' });

  // Intune connection
  if (tenant.status !== 'active') items.push({ id: 'intune', name: 'Connection to your Intune tenant', status: 'fail', detail: 'Not connected. An administrator can connect on the Connect page.', action: 'connect' });
  else {
    const last = tenant.lastSyncAt, age = ago(last, now);
    const status = age <= 30 * H ? 'ok' : age <= 4 * D ? 'warn' : 'fail';
    items.push({ id: 'intune', name: 'Connection to your Intune tenant', status,
      detail: last ? `Connected. Inventory last synced ${hoursAgo(last, now)}.` + (status === 'ok' ? '' : ' Sync it again on the Connect page; if it fails, the approval may need renewing.') : 'Connected, but the inventory hasn’t synced yet.',
      action: status === 'ok' ? '' : 'connect' });
  }

  // Publishing (this company's jobs, last 7 days)
  if (!on('apps') && !on('packaging')) items.push({ id: 'publishing', name: 'Publishing to Intune', status: 'off', detail: 'Not part of your plan.' });
  else {
    const week = publishJobs.filter(j => ago(when(j), now) <= 7 * D);
    const done = week.filter(j => ['succeeded', 'failed'].includes(j.status)), failed = done.filter(j => j.status === 'failed');
    const stuck = publishJobs.filter(j => ['running', 'queued'].includes(j.status) && ago(j.startedAt || j.createdAt, now) > 2 * H);
    const last = [...done].sort((a, b) => String(when(b)).localeCompare(String(when(a))))[0];
    let status = plat('publishing');
    if (stuck.length || (done.length >= 3 && failed.length / done.length >= 0.5)) status = 'warn';
    if (status === 'ok' && last?.status === 'failed') status = 'warn';
    items.push({ id: 'publishing', name: 'Publishing to Intune', status,
      detail: (done.length ? `${done.length - failed.length} of ${plural(done.length, 'publish')} succeeded in the last 7 days.` : 'No publishes in the last 7 days.')
        + (stuck.length ? ` ${plural(stuck.length, 'publish')} still running after 2 hours.` : '')
        + (last?.status === 'failed' ? ` The latest (${last.appName || 'an app'}) failed: ${String(last.error || 'see Deployments').slice(0, 140)}` : ''),
      action: status === 'ok' ? '' : 'deployments' });
  }

  // App packaging
  if (!on('packaging')) items.push({ id: 'packaging', name: 'App packaging', status: 'off', detail: 'Not part of your plan.' });
  else {
    const waiting = packagingJobs.filter(j => ['queued', 'validating'].includes(j.status) && ago(when(j), now) > H);
    const retry = packagingJobs.filter(j => j.status === 'retry-required' && ago(when(j), now) <= 7 * D);
    const week = packagingJobs.filter(j => ago(when(j), now) <= 7 * D);
    let status = plat('packaging'); if (waiting.length || retry.length) status = 'warn';
    items.push({ id: 'packaging', name: 'App packaging', status,
      detail: waiting.length ? `${plural(waiting.length, 'packaging job')} waiting for more than an hour.` : retry.length ? `${plural(retry.length, 'packaging job')} need a retry. Open App packaging to start ${retry.length === 1 ? 'it' : 'them'} again.` : week.length ? `${plural(week.length, 'packaging job')} in the last 7 days, none waiting.` : 'No packaging jobs waiting.',
      action: status === 'ok' ? '' : 'packaging' });
  }

  // Device agent (this company's devices)
  const live = agentDevices.filter(d => d.status !== 'revoked');
  if (!live.length) items.push({ id: 'agent', name: 'Device agent reports', status: 'off', detail: 'No device agents installed. The agent is optional; it adds per-device results.' });
  else {
    const active = live.filter(d => ago(d.lastSeenAt, now) <= 7 * D), recent = live.filter(d => ago(d.lastSeenAt, now) <= D);
    const status = !active.length ? 'warn' : recent.length ? 'ok' : 'warn';
    items.push({ id: 'agent', name: 'Device agent reports', status,
      detail: `${recent.length} of ${plural(live.length, 'device')} reported in the last 24 hours.` + (status === 'ok' ? '' : ' Devices that are switched off or offline don’t report; check one that is on.'),
      action: status === 'ok' ? '' : 'agent' });
  }

  const worst = items.reduce((w, i) => RANK[i.status] > RANK[w] ? i.status : w, 'ok');
  const n = notice?.text ? { text: notice.text, level: notice.level || 'info', updatedAt: notice.updatedAt || null } : null;
  const overall = n?.level === 'outage' ? 'fail' : n?.level === 'degraded' && worst === 'ok' ? 'warn' : worst;
  return { overall, overallText: overall === 'ok' ? 'Everything is working for your organization.' : overall === 'warn' ? 'Something needs your attention.' : 'There is a problem affecting your organization.',
    items: items.map(i => ({ ...i, label: STATUS_WORDS[i.status] })), notice: n, checkedAt: new Date(now).toISOString() };
}
