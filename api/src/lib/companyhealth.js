// Company health for the Admin Center: one summary per customer organization, built from rows NexpatchOnline already
// stores (no calls to Microsoft here). Reuses the customer's own Service status checks (orgStatus) and adds what a
// platform administrator needs: install results, missing permissions per service, sync and backup errors, known
// exploited vulnerabilities and when the subscription ends. Statuses: ok, warn, fail, off (not used / not checked).
import { orgStatus, hoursAgo, STATUS_WORDS } from './orgstatus.js';
import { subscriptionEnd } from './plan.js';
import { orgView } from './orgname.js';

const H = 36e5, D = 24 * H;
const RANK = { off: 0, ok: 1, warn: 2, fail: 3 };
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const parse = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const ago = (iso, now) => (iso ? now - Date.parse(iso) : Infinity);

// Permission check results, saved on the tenant row as JSON by the platform route.
export function permissionItem(perm, now = Date.now()) {
  if (!perm || !Array.isArray(perm.bundles)) return { id: 'permissions', name: 'Permissions', status: 'off', detail: 'Not checked yet. Choose “Check permissions”.', missing: [] };
  const needed = perm.bundles.filter(b => b.needed);
  const missing = needed.filter(b => b.missing && b.missing.length).map(b => ({ service: b.label, id: b.id, permissions: b.missing }));
  const coreMissing = missing.some(m => m.id === 'core');
  const status = coreMissing ? 'fail' : missing.length ? 'warn' : 'ok';
  const when = perm.checkedAt ? ` Checked ${hoursAgo(perm.checkedAt, now)}.` : '';
  const detail = missing.length
    ? missing.map(m => `${m.service}: missing ${m.permissions.join(', ')}`).join(' · ') + '.' + when
    : `All ${plural(needed.length, 'service')} in use ${needed.length === 1 ? 'has' : 'have'} the permissions ${needed.length === 1 ? 'it needs' : 'they need'}.` + when;
  return { id: 'permissions', name: 'Permissions', status, detail, missing };
}

export function installItem(reports = []) {
  let ok = 0, bad = 0, pending = 0;
  const failing = {};
  for (const r of reports) {
    const f = Number(r.failed) || 0;
    ok += Number(r.installed) || 0; bad += f; pending += Number(r.pending) || 0;
    if (f) failing[r.app || 'Unknown app'] = (failing[r.app || 'Unknown app'] || 0) + f;
  }
  if (!ok && !bad && !pending) return { id: 'installs', name: 'App installs', status: 'off', detail: 'No install-status reports imported yet.', installed: 0, failed: 0, pending: 0, topFailing: [] };
  const done = ok + bad, rate = done ? bad / done : 0;
  const status = bad >= 3 && rate >= 0.5 ? 'fail' : bad >= 3 && rate >= 0.1 ? 'warn' : 'ok';
  const topFailing = Object.entries(failing).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([app, failed]) => ({ app, failed }));
  return { id: 'installs', name: 'App installs', status, installed: ok, failed: bad, pending, topFailing,
    detail: `${ok.toLocaleString('en-US')} installed, ${bad.toLocaleString('en-US')} failed, ${pending.toLocaleString('en-US')} pending` + (done ? ` (${Math.round(rate * 100)}% failed)` : '') + '.'
      + (topFailing.length ? ' Most failures: ' + topFailing.map(x => `${x.app} (${x.failed})`).join(', ') + '.' : '') };
}

export function companyHealth({ tenant = {}, features = {}, publishJobs = [], packagingJobs = [], agentDevices = [], installReports = [], lastSignInAt = null, now = Date.now() } = {}) {
  const t = tenant;
  const base = orgStatus({ tenant: t, features, publishJobs, packagingJobs, agentDevices, now }).items.filter(i => i.id !== 'service');
  const items = [...base];
  const on = k => features[k] !== false;

  // Sync errors the Intune connection check doesn't show.
  const errs = [t.lastSyncError && `App inventory: ${t.lastSyncError}`, t.lastDeviceSyncError && `Devices: ${t.lastDeviceSyncError}`].filter(Boolean);
  if (errs.length) {
    const intune = items.find(i => i.id === 'intune');
    if (intune) { intune.status = RANK[intune.status] < RANK.warn ? 'warn' : intune.status; intune.detail += ' Last error — ' + errs.map(e => String(e).slice(0, 160)).join(' · '); }
  }

  items.push(installItem(installReports));
  items.push(permissionItem(parse(t.permJson, null), now));

  if (on('appControl') && (t.acLastPollAt || t.acLastError)) {
    items.push({ id: 'appcontrol', name: 'App Control events', status: t.acLastError ? 'warn' : ago(t.acLastPollAt, now) > 2 * D ? 'warn' : 'ok',
      detail: t.acLastError ? `Reading events failed: ${String(t.acLastError).slice(0, 160)}` : `Events last read ${hoursAgo(t.acLastPollAt, now)}.` });
  }

  if (on('configBackup')) {
    const last = t.cbLastAt, st = t.cbLastStatus;
    const status = st === 'failed' ? 'fail' : st === 'partial' ? 'warn' : !last ? 'warn' : ago(last, now) > 2 * D ? 'warn' : 'ok';
    items.push({ id: 'backup', name: 'Configuration backup', status,
      detail: st === 'failed' ? `The last backup failed: ${String(t.cbLastError || 'unknown error').slice(0, 160)}` : !last ? 'No backup taken yet.' : `Last backup ${hoursAgo(last, now)}${st === 'partial' ? ', partly: ' + String(t.cbLastError || 'some items couldn’t be read').slice(0, 120) : ''}.`
        + (t.cbAlertError ? ` Change alerts failed: ${String(t.cbAlertError).slice(0, 120)}` : '') });
  }

  const vuln = parse(t.vulnSummary, null);
  if (vuln) {
    const kev = Number(vuln.knownExploited) || 0, crit = Number(vuln.cves?.CRITICAL) || 0;
    items.push({ id: 'vulnerabilities', name: 'Vulnerable apps', status: kev ? 'warn' : 'ok',
      detail: kev || crit ? `${plural(kev, 'known exploited flaw')} and ${plural(crit, 'critical flaw')} in installed apps.` : 'No known exploited or critical flaws in installed apps.' });
  }

  const ending = subscriptionEnd(t, now);
  if (ending && (ending.endingSoon || ending.ended)) {
    const what = ending.kind === 'trial' ? 'Free trial' : ending.kind === 'offer' ? 'Free Starter year' : 'Subscription';
    items.push({ id: 'subscription', name: 'Subscription', status: ending.ended ? 'fail' : 'warn',
      detail: ending.ended ? `${what} ended ${hoursAgo(ending.endsAt, now)}.` : `${what} ends in ${plural(ending.daysLeft, 'day')}${ending.cancelled ? ' (renewal cancelled)' : ''}.` });
  }

  const worst = items.reduce((w, i) => (RANK[i.status] > RANK[w] ? i.status : w), 'ok');
  const view = orgView(t);
  return {
    tenantId: t.rowKey, name: t.label || view.orgName || view.orgDomain || t.rowKey, domain: view.orgDomain || '',
    plan: t.plan || 'trial', tier: t.tier || '', connected: t.status === 'active', access: t.access || 'active',
    devices: Number(t.deviceEstimate) || null, lastSyncAt: t.lastSyncAt || null, lastSignInAt,
    agents: agentDevices.filter(d => d.status !== 'revoked').length,
    overall: worst, overallText: STATUS_WORDS[worst],
    attention: items.filter(i => i.status === 'warn' || i.status === 'fail').map(i => `${i.name}: ${i.detail}`),
    items: items.map(i => ({ ...i, label: STATUS_WORDS[i.status] })),
    ending
  };
}
