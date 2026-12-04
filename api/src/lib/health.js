// Platform health checks. Run every 15 minutes by the healthWatch timer; the results drive the public status page
// (/status) and Azure Monitor alerts (docs/MONITORING.md). Each check returns ok, warn or fail with a reason.
// Every run writes "NXHEALTH RUN" to the log, and "NXHEALTH FAIL <id>: ..." / "NXHEALTH WARN <id>: ..." lines that
// the alert rules match.

export const COMPONENTS = [
  { id: 'api', name: 'Portal and API', public: true },
  { id: 'publishing', name: 'Publishing to Intune', public: true },
  { id: 'packaging', name: 'App packaging', public: true },
  { id: 'agent', name: 'Device agent reports', public: true },
  { id: 'backups', name: 'Backups', public: false },
  { id: 'billing', name: 'Billing webhooks', public: false }
];
const H = 36e5;
const ago = (iso, now) => iso ? now - new Date(iso).getTime() : Infinity;
const when = r => r.updatedAt || r.finishedAt || r.timestamp || r.createdAt || '';

// Publishing: jobs that finished in the last 3 hours, and jobs still running after 2 hours.
export function checkPublishing(jobs, now = Date.now()) {
  const recent = jobs.filter(j => ago(when(j), now) <= 3 * H);
  const done = recent.filter(j => ['succeeded', 'failed'].includes(j.status));
  const failed = done.filter(j => j.status === 'failed').length;
  const stuck = jobs.filter(j => j.status === 'running' && ago(when(j), now) > 2 * H).length;
  if (done.length >= 3 && failed / done.length >= 0.5) return { status: 'warn', detail: `${failed} of ${done.length} publishes in the last 3 hours failed` };
  if (stuck) return { status: 'warn', detail: `${stuck} publish${stuck === 1 ? '' : 'es'} running for more than 2 hours` };
  return { status: 'ok', detail: done.length ? `${done.length - failed} of ${done.length} publishes in the last 3 hours succeeded` : 'No publishes in the last 3 hours' };
}

// Packaging: jobs waiting in the queue for over an hour, or flagged for retry in the last day.
export function checkPackaging(jobs, now = Date.now()) {
  const waiting = jobs.filter(j => ['queued', 'validating'].includes(j.status) && ago(when(j), now) > H).length;
  const retry = jobs.filter(j => j.status === 'retry-required' && ago(when(j), now) <= 24 * H).length;
  if (waiting) return { status: 'warn', detail: `${waiting} packaging job${waiting === 1 ? '' : 's'} waiting for more than an hour` };
  if (retry) return { status: 'warn', detail: `${retry} packaging job${retry === 1 ? '' : 's'} needed a retry in the last day` };
  return { status: 'ok', detail: 'No packaging jobs waiting' };
}

// Agent reports. Devices that are switched off, asleep or offline stop reporting, and that is not a NexpatchOnline
// problem, so the check only counts organizations whose agents reported in the last 7 days, and only calls it an
// outage when at least AGENT_MIN_ORGS of them all went quiet together. With fewer organizations it can't tell a
// service problem from devices that are off: it warns in the Admin Center and the status page stays Operational.
export const AGENT_MIN_ORGS = 3;
export function checkAgent(devicesByTenant, now = Date.now()) {
  const withAgents = devicesByTenant.filter(list => list.some(d => d.status !== 'revoked'));
  if (!withAgents.length) return { status: 'ok', detail: 'No device agents installed yet' };
  const live = list => list.filter(d => d.status !== 'revoked');
  const active = withAgents.filter(list => live(list).some(d => ago(d.lastSeenAt, now) <= 7 * 24 * H));
  if (!active.length) return { status: 'ok', detail: 'No device agent has reported in the last 7 days (devices may be off)' };
  const silent = active.filter(list => !live(list).some(d => ago(d.lastSeenAt, now) <= 6 * H)).length;
  const n = active.length, orgs = k => `${k} organization${k === 1 ? '' : 's'}`;
  if (!silent) return { status: 'ok', detail: `Device agents are reporting (${orgs(n)})` };
  const detail = `${silent} of ${orgs(n)} with recently active agents had no report in 6 hours`;
  if (n < AGENT_MIN_ORGS) return { status: 'warn', pub: 'ok', detail: `${detail}. Too few organizations to tell a service problem from devices that are switched off; the status page stays Operational.` };
  if (silent === n) return { status: 'fail', detail: `No device agent has reported in the last 6 hours (${orgs(n)})` };
  if (silent / n >= 0.5) return { status: 'warn', detail };
  return { status: 'warn', pub: 'ok', detail: `${detail}; most are reporting, so the status page stays Operational.` };
}
// The status the public page shows for a check: a check may stay Operational publicly while warning operators.
export const publicStatusOf = c => (c && (c.pub || c.status)) || 'ok';

export function checkBackups(latest, now = Date.now()) {
  if (!latest) return { status: 'warn', detail: 'No complete backup yet' };
  const age = ago(latest.finishedAt || `${latest.day}T23:59:00Z`, now);
  if (age > 30 * H) return { status: 'fail', detail: `Last complete backup is ${Math.round(age / H)} hours old (${latest.day})` };
  return { status: 'ok', detail: `Last backup ${latest.day}: ${latest.rows || 0} rows` };
}

export function checkBilling(events, now = Date.now()) {
  const fails = events.filter(e => e.ok === false && ago(e.at, now) <= 24 * H);
  if (fails.length > 5) return { status: 'fail', detail: `${fails.length} Stripe webhook failures in the last day (last: ${fails[0].detail || 'no detail'})` };
  if (fails.length) return { status: 'warn', detail: `${fails.length} Stripe webhook failure${fails.length === 1 ? '' : 's'} in the last day (Stripe retries them)` };
  return { status: 'ok', detail: 'No Stripe webhook failures in the last day' };
}

const RANK = { ok: 0, warn: 1, fail: 2 };
export const worst = list => list.reduce((w, s) => RANK[s] > RANK[w] ? s : w, 'ok');
// Status page wording: ok -> operational, warn -> degraded, fail -> outage.
export const PUBLIC_STATUS = { ok: 'operational', warn: 'degraded', fail: 'outage' };

// Runs every check with the data sources passed in (so tests don't need Azure). A source that throws makes
// its own check fail; the "api" check fails only when storage itself can't be read.
export async function runChecks(src, now = Date.now()) {
  const out = {};
  const guard = async (id, fn) => { try { out[id] = await fn(); } catch (e) { out[id] = { status: 'fail', detail: `Check failed: ${String(e.message || e).slice(0, 200)}` }; } };
  await guard('api', async () => { await src.ping(); return { status: 'ok', detail: 'Storage and API are answering' }; });
  await guard('publishing', async () => checkPublishing(await src.publishJobs(), now));
  await guard('packaging', async () => checkPackaging(await src.packagingJobs(), now));
  await guard('agent', async () => checkAgent(await src.agentDevices(), now));
  await guard('backups', async () => checkBackups(await src.latestBackup(), now));
  await guard('billing', async () => checkBilling(await src.billingEvents(), now));
  return COMPONENTS.map(c => ({ ...c, ...out[c.id] }));
}

export function logLines(checks) {
  return ['NXHEALTH RUN ' + checks.map(c => `${c.id}=${c.status}`).join(' '),
    ...checks.filter(c => c.status !== 'ok').map(c => `NXHEALTH ${c.status.toUpperCase()} ${c.id}: ${c.detail}`)];
}
