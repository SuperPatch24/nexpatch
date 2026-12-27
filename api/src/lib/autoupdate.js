// Automatic updates and cleanup of old versions. Pure planning logic (no storage, no Microsoft calls), so it is
// unit-tested; functions/autoupdate.js does the reading, publishing and deleting.
//
// Automatic updates: for every app the company published from NexpatchOnline and left switched on, compare the
// version of its last successful publish with the newest version known. When a newer one exists, publish it again
// with the same groups or rings the admin chose last time, superseding the previous version, so Intune upgrades the
// devices that have it. Ring deferrals restart from the moment of the automatic publish.
//
// Cleanup: keep the newest few versions NexpatchOnline created in Intune and delete older ones, but only once the
// version that replaced each one has been out for the grace period. Apps NexpatchOnline didn't create are never touched.
import { compareVersions } from './winget.js';

export const DEFAULTS = Object.freeze({ enabled: false, defaultOn: true, deadlineHours: 72, apps: {}, cleanup: { enabled: false, keep: 2, graceDays: 14 } });
export const MAX_PER_RUN = 10, MAX_TRIES = 3, RETRY_HOURS = 6, MAX_APPS = 500;
export const AUTO_BY = 'Automatic update';
const clamp = (v, lo, hi, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
const yes = v => v === true || v === 'true';

export function cleanSettings(b = {}) {
  const apps = {};
  for (const [k, v] of Object.entries(b.apps && typeof b.apps === 'object' ? b.apps : {}).slice(0, MAX_APPS)) {
    const name = String(k).trim().slice(0, 200);
    if (name) apps[name] = yes(v);
  }
  const c = b.cleanup || {};
  return {
    enabled: yes(b.enabled), defaultOn: b.defaultOn === undefined ? DEFAULTS.defaultOn : yes(b.defaultOn),
    deadlineHours: clamp(b.deadlineHours, 1, 336, DEFAULTS.deadlineHours), apps,
    cleanup: { enabled: yes(c.enabled), keep: clamp(c.keep, 1, 5, DEFAULTS.cleanup.keep), graceDays: clamp(c.graceDays, 0, 90, DEFAULTS.cleanup.graceDays) }
  };
}
export const readSettings = row => { try { return cleanSettings(row?.settingsJson ? JSON.parse(row.settingsJson) : {}); } catch { return cleanSettings({}); } };
export const appOn = (settings, name) => (Object.prototype.hasOwnProperty.call(settings.apps, name) ? settings.apps[name] : settings.defaultOn);

const at = j => String(j.finishedAt || j.createdAt || '');
const busy = j => j.status === 'queued' || j.status === 'running';

// The app's current state, from its publishing jobs: the last successful publish (the one to repeat), whether one is
// running, and how automatic tries for a version went.
export function appStates(jobs = []) {
  const by = new Map();
  for (const j of jobs) {
    if (!j.appName || j.removedAt) continue;
    if ((j.operationType || 'deployment') !== 'deployment' || j.source === 'msstore') continue;
    const s = by.get(j.appName) || { name: j.appName, last: null, busy: false, auto: [] };
    if (busy(j)) s.busy = true;
    if (j.status === 'succeeded' && (!s.last || at(j) > at(s.last))) s.last = j;
    if (yes(j.autoUpdate)) s.auto.push(j);
    by.set(j.appName, s);
  }
  return [...by.values()].filter(s => s.last);
}

// Deadlines and start times the admin typed last time are in the past now: start immediately and give required
// installs a fresh deadline. Rings are recalculated from "now" by the publisher itself.
export function rebaseOptions(options = {}, { now = Date.now(), deadlineHours = DEFAULTS.deadlineHours } = {}) {
  const o = JSON.parse(JSON.stringify(options || {}));
  o.updateOnly = false; o.supersede = true; o.superType = o.superType === 'Replace' ? 'Replace' : 'Update';
  if (o.method !== 'rings' && Array.isArray(o.assignments)) {
    const stamp = new Date(now + deadlineHours * 36e5).toISOString().slice(0, 16);
    o.assignments = o.assignments.map(a => ({ ...a, start: '', deadline: a.intent === 'required' && a.mode !== 'exclude' && a.deadline ? stamp : '' }));
  }
  o.summary = 'Automatic update';
  return o;
}

// What to publish now. latest(state) returns the newest known version for that app, or null when unknown.
// Returns { updates: [{ name, from, to, job }], skipped: [{ name, reason }], upToDate: [names] }.
export function planUpdates({ states = [], settings, latest, now = Date.now() }) {
  const updates = [], skipped = [], upToDate = [];
  for (const s of states) {
    if (!appOn(settings, s.name)) { skipped.push({ name: s.name, reason: 'off' }); continue; }
    const to = latest(s);
    const from = s.last.version || '';
    if (!to) { skipped.push({ name: s.name, reason: 'unknown-latest' }); continue; }
    if (from && compareVersions(to, from) <= 0) { upToDate.push(s.name); continue; }
    if (s.busy) { skipped.push({ name: s.name, reason: 'busy', to }); continue; }
    // Already tried and the publish worked, but the source still served an older build: don't loop.
    if (s.auto.some(j => j.autoTarget === to && j.status === 'succeeded')) { upToDate.push(s.name); continue; }
    const tries = s.auto.filter(j => j.autoTarget === to && j.status === 'failed');
    if (tries.length >= MAX_TRIES) { skipped.push({ name: s.name, reason: 'gave-up', to }); continue; }
    const lastTry = tries.map(at).sort().at(-1);
    if (lastTry && now - Date.parse(lastTry) < RETRY_HOURS * 36e5) { skipped.push({ name: s.name, reason: 'waiting-retry', to }); continue; }
    if (updates.length >= MAX_PER_RUN) { skipped.push({ name: s.name, reason: 'next-run', to }); continue; }
    updates.push({ name: s.name, from, to, job: s.last });
  }
  return { updates, skipped, upToDate };
}

export const SKIP_TEXT = {
  off: 'Automatic updates are off for this app.',
  'unknown-latest': 'NexpatchOnline doesn’t know the newest version yet.',
  busy: 'A publish for this app is already running.',
  'gave-up': `Stopped after ${MAX_TRIES} failed tries for this version. Publish it by hand to see the error.`,
  'waiting-retry': `The last try failed; trying again within ${RETRY_HOURS} hours.`,
  'next-run': 'Waiting for the next run (at most 10 updates per run).'
};

// Which old versions to delete. apps: Intune apps of this family ({ id, displayName, displayVersion, createdDateTime,
// description }). isOurs(app) says NexpatchOnline created it. Only the main app (displayName === name) is cleaned;
// separate "Update for …" apps follow the same rule among themselves.
export function planCleanup({ name, apps = [], isOurs, keep = 2, graceDays = 14, now = Date.now() }) {
  const remove = [];
  const groups = [apps.filter(a => a.displayName === name), apps.filter(a => a.displayName !== name)];
  for (const list of groups) {
    const ours = list.filter(isOurs).sort((a, b) => Date.parse(b.createdDateTime) - Date.parse(a.createdDateTime));
    for (let i = keep; i < ours.length; i++) {
      const replacedBy = ours[i - 1];
      const age = now - Date.parse(replacedBy.createdDateTime);
      if (age >= graceDays * 864e5) remove.push({ app: ours[i], replacedBy });
    }
  }
  return remove;
}

// Supersedence and dependency links an app keeps after `oldId` is removed (Intune won't delete an app another app
// still points at). Only links where the app is the source ("child" targets) can be rewritten.
export function remainingRelationships(rels = [], oldId) {
  return rels.filter(r => r.targetType === 'child' && r.targetId !== oldId).map(r => {
    const isSup = /Supersedence/i.test(r['@odata.type'] || '');
    return isSup
      ? { '@odata.type': '#microsoft.graph.mobileAppSupersedence', supersedenceType: r.supersedenceType || 'update', targetId: r.targetId }
      : { '@odata.type': '#microsoft.graph.mobileAppDependency', dependencyType: r.dependencyType || 'autoInstall', targetId: r.targetId };
  });
}
