// Plans, prices and limits: the single source of truth. The public pricing page mirrors these numbers
// (a test fails if the two drift apart). PROPOSED launch prices in USD; billing/metering is not active yet.
export const TRIAL_DAYS = 15;
export const ANNUAL_DISCOUNT = 0.15;          // applies to the platform license only
export const APP_CONTROL_PER_DEVICE = 0.15;   // per device per month, App Control service
export const CONFIG_BACKUP_PER_DEVICE = 0.10; // per device per month, Configuration backup add-on (PROPOSED price)
// App packaging service: flat per month by plan size (packaging is not per device). Billed monthly or with the annual plan.
// App packaging (and a dedicated packaging engineer) is priced on request: no list price, never in a card checkout.
export const PACKAGING_QUOTED = true;
export const PACKAGING_QUOTE_MESSAGE = 'App packaging is priced on request. Send the plan request and NexpatchOnline will confirm the price with you.';

// The services a company can choose, any combination (at least one). Each one switches on the matching feature.
export const SERVICES = {
  patching:   { label: 'Patching', feature: 'apps', text: 'App catalog, automatic updates in rings, vulnerabilities and patch reports.' },
  packaging:  { label: 'App packaging', feature: 'packaging', text: 'Package your own apps and browser extensions and publish them to Intune.' },
  appControl: { label: 'App Control', feature: 'appControl', text: 'App Control for Business policies, activity and allow rules.' },
  backup:     { label: 'Configuration backup', feature: 'configBackup', text: 'Nightly snapshots of Intune policies, apps and compliance settings, change alerts and one-click restore.' }
};
export const SERVICE_KEYS = Object.keys(SERVICES);
// { patching, packaging, appControl } from a request or a stored value. Organizations from before services existed
// have patching and packaging, plus App Control when they bought the add-on.
export function normalizeServices(input, legacyAppControl = false) {
  if (typeof input === 'string' && input) { const set = new Set(input.split(',')); return Object.fromEntries(SERVICE_KEYS.map(k => [k, set.has(k)])); }
  if (input && typeof input === 'object') return Object.fromEntries(SERVICE_KEYS.map(k => [k, input[k] === true]));
  // Plans from before services were chosen: Patching, plus App Control if it was bought.
  return { patching: true, packaging: false, appControl: legacyAppControl === true, backup: false };
}
export const servicesOf = t => normalizeServices(t?.services, t?.appControl === true);
export const servicesString = s => SERVICE_KEYS.filter(k => s[k]).join(',');
export const servicesLabel = s => SERVICE_KEYS.filter(k => s[k]).map(k => SERVICES[k].label).join(', ') || 'none';
export const hasAnyService = s => SERVICE_KEYS.some(k => s?.[k]);
// The feature switches a set of services means (the operator can still change them in the Admin Center).
export const serviceFeatureFields = s => Object.fromEntries(SERVICE_KEYS.map(k => ['feat_' + SERVICES[k].feature, s[k] ? 'on' : 'off']));

// Plans by number of computers. Free: up to 25 computers, Patching only (no packaging, App Control, Automation,
// browser extensions, custom apps, device agent or IT partner access), open to anyone without an invitation.
export const TIERS = {
  free:       { label: 'Free',     flat: 0,   perDevice: 0,    minDevices: 0,   maxDevices: 25,  annual: false, customApps: 0,  packageRequests: 0, free: true },
  starter:    { label: 'Starter',  flat: 49,  perDevice: 0,    minDevices: 26,  maxDevices: 100, annual: false, customApps: 2,  packageRequests: 2 },
  pro:        { label: 'Pro',      flat: 49,  perDevice: 0.75, minDevices: 101, maxDevices: 300, annual: true,  customApps: 10, packageRequests: 10 },
  proplus:    { label: 'Pro Plus', flat: 129, perDevice: 0.60, minDevices: 301, maxDevices: 500, annual: true,  customApps: 40, packageRequests: 40 },
  enterprise: { label: 'Enterprise', custom: true, minDevices: 501 }
};
export const FREE_GRACE_DAYS = 14;
// The plan for a number of computers.
export const tierFor = devices => { const n = Math.max(0, Math.floor(Number(devices) || 0)); return ['free', 'starter', 'pro', 'proplus'].find(k => n <= TIERS[k].maxDevices) || 'enterprise'; };
export const isFreePlan = t => (t?.plan === 'active' || !t?.plan) && t?.tier === 'free';
export const FREE_NOT_INCLUDED = what => `${what} isn’t included in the Free plan. Choose Starter or a larger plan under Organization → Billing.`;
// What a company on Free gets: Patching only.
export const FREE_FIELDS = { plan: 'active', tier: 'free', billing: 'monthly', services: 'patching', appControl: false,
  feat_apps: 'on', feat_packaging: 'off', feat_appControl: 'off', feat_automation: 'off', feat_deviceReports: 'off', feat_configBackup: 'off' };
// Free covers 25 computers; over that there is a grace period, then new publishes pause until the company upgrades.
// Website offer: Starter free for one year, up to 50 computers, anyone can sign up (STARTER_OFFER=off turns it off).
export const STARTER_OFFER = { tier: 'starter', days: 365, maxDevices: 50 };
export const isStarterOffer = t => t?.offer === 'starter-free';
export const starterOfferOn = (env = process.env) => String(env.STARTER_OFFER || 'on').toLowerCase() !== 'off';
export function starterOfferFields(now = Date.now()) {
  return { plan: 'active', tier: 'starter', billing: 'monthly', services: 'patching', appControl: false, offer: 'starter-free',
    offerStartedAt: new Date(now).toISOString(), offerEndsAt: new Date(now + STARTER_OFFER.days * 864e5).toISOString(),
    planNote: `Starter free for 1 year, up to ${STARTER_OFFER.maxDevices} computers (website offer)`, activatedPlanAt: new Date(now).toISOString(),
    feat_apps: 'on', feat_packaging: 'off', feat_appControl: 'off', feat_configBackup: 'off' };
}
// The most computers a plan covers before the grace period starts (null: no cap).
export const deviceCapOf = t => isFreePlan(t) ? TIERS.free.maxDevices : isStarterOffer(t) && t.plan === 'active' ? STARTER_OFFER.maxDevices : null;
export const capPlanName = t => isFreePlan(t) ? 'the Free plan' : 'the free Starter year';

export function freeOverLimit(t, now = Date.now()) {
  const cap = deviceCapOf(t);
  if (!cap) return null;
  const n = Number(t.deviceEstimate) || 0;
  if (n <= cap) return null;
  const since = t.overLimitSince ? Date.parse(t.overLimitSince) : now;
  const ends = since + FREE_GRACE_DAYS * 864e5;
  return { devices: n, since: new Date(since).toISOString(), graceEndsAt: new Date(ends).toISOString(), blocked: now >= ends, suggest: tierFor(Math.max(n, TIERS.free.maxDevices + 1)), cap, planName: capPlanName(t) };
}
export const isTier = t => Object.prototype.hasOwnProperty.call(TIERS, t);

const r2 = n => Math.round(n * 100) / 100;

// Monthly-equivalent cost estimate. Starter has no per-device charge and no annual option.
// services: { patching, packaging, appControl }; without it, the older shape (patching, plus appControl if true).
export function estimate({ tier, devices = 0, billing = 'monthly', appControl = false, services } = {}) {
  if (!isTier(tier)) return { error: 'Unknown plan.' };
  const t = TIERS[tier];
  if (t.custom) return { contact: true };
  const sv = services ? normalizeServices(services) : { patching: true, packaging: false, appControl: appControl === true, backup: false };
  if (t.free && (sv.packaging || sv.appControl || sv.backup)) return { error: 'Free includes Patching only. Choose Starter or a larger plan for App packaging, App Control or Configuration backup.' };
  const n = Math.max(0, Math.floor(Number(devices) || 0));
  const annual = billing === 'annual';
  if (annual && !t.annual) return { error: `${t.label} is billed monthly only.` };
  const platform = r2(t.flat * (annual ? 1 - ANNUAL_DISCOUNT : 1));
  const usage = sv.patching ? r2(t.perDevice * n) : 0, appc = sv.appControl ? r2(APP_CONTROL_PER_DEVICE * n) : 0, backup = sv.backup ? r2(CONFIG_BACKUP_PER_DEVICE * n) : 0;
  const monthly = r2(platform + usage + appc + backup);   // App packaging is quoted separately
  return { tier, devices: n, billing: annual ? 'annual' : 'monthly', services: sv, platform, usage, packaging: null, packagingQuoted: sv.packaging, appControl: appc, backup, monthly, overLimit: n > t.maxDevices,
    suggest: n > t.maxDevices ? tierFor(n) : null,
    annualLicenseTotal: annual ? r2(t.flat * 12 * (1 - ANNUAL_DISCOUNT)) : null };
}

// What a connected organization may do each month. Trials get Pro limits. A paid organization with no tier recorded
// (marked paid before tiers existed) is not limited. Expired trials fall back to Starter limits.
function baseLimitsFor(t) {
  const plan = t?.plan || (t?.trialEndsAt ? 'trial' : 'legacy');
  if (plan === 'active') {
    if (!t.tier) return { tier: null, devices: Infinity, customApps: Infinity, packageRequests: Infinity };
    const x = TIERS[t.tier];
    return x?.custom || !x ? { tier: t.tier, devices: Infinity, customApps: Infinity, packageRequests: Infinity } : { tier: t.tier, devices: x.maxDevices, customApps: x.customApps, packageRequests: x.packageRequests };
  }
  const x = plan === 'expired' ? TIERS.starter : TIERS.pro;
  return { tier: plan === 'expired' ? 'starter' : 'pro', devices: x.maxDevices, customApps: x.customApps, packageRequests: x.packageRequests };
}

// The operator can override a limit for one organization (blank = the plan's limit).
const ovr = v => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
export function limitsFor(t) {
  const l = { ...baseLimitsFor(t) };
  const d = ovr(t?.limitDevices), c = ovr(t?.limitCustomApps), p = ovr(t?.limitPackageRequests);
  if (d != null) l.devices = d; if (c != null) l.customApps = c; if (p != null) l.packageRequests = p;
  return l;
}

export const monthStart = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
export const countThisMonth = (rows, field = 'createdAt', now = new Date()) => rows.filter(r => String(r[field] || '') >= monthStart(now)).length;

const NOUN = { customApps: 'custom app builds', packageRequests: 'app package requests' };
// Returns an upgrade message when the monthly limit is used up, otherwise ''.
export function limitMessage(kind, limits, used) {
  const max = limits[kind];
  if (!Number.isFinite(max) || used < max) return '';
  return `Your plan includes ${max} ${NOUN[kind]} per month and you have used them all. They reset on the 1st (UTC). Contact NexpatchOnline to upgrade your plan.`;
}

// A company asking to change its plan (nothing is charged here; the operator confirms and activates it).
export function validatePlanRequest(b = {}, { devices = 0, current = {} } = {}) {
  const tier = String(b.tier || '');
  if (!isTier(tier)) return { error: 'Choose a plan.' };
  const t = TIERS[tier];
  const billing = b.billing === 'annual' ? 'annual' : 'monthly';
  if (billing === 'annual' && !t.annual) return { error: `${t.label} is billed monthly only.` };
  if (!t.custom && devices > t.maxDevices) return { error: `You have about ${devices.toLocaleString()} devices and ${t.label} covers up to ${t.maxDevices.toLocaleString()}. Choose a larger plan.` };
  const services = b.services && typeof b.services === 'object' ? normalizeServices(b.services) : { patching: true, packaging: false, appControl: b.appControl === true, backup: false };
  if (!hasAnyService(services)) return { error: 'Choose at least one service: Patching, App packaging or App Control.' };
  if (t.free && (services.packaging || services.appControl || services.backup || !services.patching)) return { error: 'Free includes Patching only.' };
  const now = servicesOf(current);
  const same = current.plan === 'active' && current.tier === tier && (current.billing || 'monthly') === billing && SERVICE_KEYS.every(k => now[k] === services[k]);
  if (same) return { error: 'That is already your plan.' };
  return { request: { tier, billing, services, appControl: services.appControl, note: String(b.note || '').trim().slice(0, 300) } };
}

export const CLEAR_PLAN_REQUEST = { reqTier: '', reqBilling: '', reqAppControl: false, reqServices: '', reqNote: '', reqAt: '', reqBy: '' };
export const planRequestOf = t => (t?.reqTier ? { tier: t.reqTier, tierLabel: TIERS[t.reqTier]?.label || t.reqTier, billing: t.reqBilling || 'monthly', appControl: t.reqAppControl === true, services: normalizeServices(t.reqServices, t.reqAppControl === true), servicesLabel: servicesLabel(normalizeServices(t.reqServices, t.reqAppControl === true)), note: t.reqNote || '', at: t.reqAt || null, by: t.reqBy || '' } : null);
