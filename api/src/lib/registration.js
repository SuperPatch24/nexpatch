// Who may register a new organization. By default NexpatchOnline is by invitation: a company gets a registration
// link when it pays on the website or when a platform admin invites it (after a quote, or for a trial). The Free plan
// (up to 25 computers, Patching only) is open to anyone. A platform admin can switch registration to "open"
// (anyone may start the 15-day trial) in the Admin Center.
// Invitations are single-use, expire, and by default only work for someone signing in with the invited email domain.
import { randomInt, createHash } from 'node:crypto';
import { TIERS, isTier, normalizeServices, hasAnyService, servicesString, serviceFeatureFields, FREE_FIELDS, TRIAL_DAYS, starterOfferFields, starterOfferOn } from './plans.js';

export const REG_TABLE = 'Registrations';
export const MODES = { invite: 'Invitation only: companies request a free trial and you approve it', open: 'Open: anyone can start the free trial' };
export const INVITE_DAYS_DEFAULT = 14;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newRegCode() {
  const block = () => Array.from({ length: 4 }, () => ALPHA[randomInt(ALPHA.length)]).join('');
  return `REG-${block()}-${block()}-${block()}`;
}
export const normalizeReg = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^REG/, '');
export const looksLikeReg = v => normalizeReg(v).length === 12;
export const regHash = v => createHash('sha256').update('nexpatch-registration:' + normalizeReg(v)).digest('hex');
export const registrationLink = (code, site = 'https://nexpatchonline.com') => `${String(site).replace(/\/$/, '')}/#register=${encodeURIComponent(code)}`;
export const domainOf = email => (/@([^@\s]+)$/.exec(String(email || '').trim().toLowerCase()) || [])[1] || '';

// A platform admin's invitation. kind: trial (days), paid (a plan billed outside card checkout, after a quote) or free.
export function cleanInvite(b = {}) {
  const company = String(b.company || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase().slice(0, 200);
  if (company.length < 2) return { error: 'Enter the company name.' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'Enter the contact’s work email address.' };
  const kind = ['trial', 'paid', 'free'].includes(b.kind) ? b.kind : 'trial';
  const v = { company, email, domain: domainOf(email), kind, lockDomain: b.lockDomain !== false, note: String(b.note || '').trim().slice(0, 300),
    expiresDays: Math.min(60, Math.max(1, Math.floor(Number(b.expiresDays) || INVITE_DAYS_DEFAULT))) };
  if (kind === 'trial') v.trialDays = Math.min(90, Math.max(1, Math.floor(Number(b.trialDays) || TRIAL_DAYS)));
  if (kind === 'paid') {
    if (!isTier(b.tier) || TIERS[b.tier].free) return { error: 'Choose the plan they are buying.' };
    v.tier = b.tier;
    v.billing = b.billing === 'annual' && (TIERS[b.tier].annual || TIERS[b.tier].custom) ? 'annual' : 'monthly';
    const sv = normalizeServices(b.services && typeof b.services === 'object' ? b.services : { patching: true });
    if (!hasAnyService(sv)) return { error: 'Choose at least one service.' };
    v.services = servicesString(sv);
    v.priceNote = String(b.priceNote || '').trim().slice(0, 200);
  }
  return { value: v };
}

// The organization's plan when it registers with this invitation.
export function planFieldsFor(inv, now = Date.now()) {
  const at = new Date(now).toISOString();
  if (inv.kind === 'free') return { ...FREE_FIELDS };
  if (inv.kind === 'trial') {
    const days = Number(inv.trialDays) || TRIAL_DAYS;
    return { plan: 'trial', trialStartedAt: at, trialEndsAt: new Date(now + days * 864e5).toISOString() };
  }
  if (inv.kind === 'checkout') { let f = {}; try { f = JSON.parse(inv.planFields || '{}'); } catch { /* none */ } return { ...f }; }
  const sv = normalizeServices(inv.services || 'patching');
  return { plan: 'active', tier: inv.tier, billing: inv.billing || 'monthly', services: servicesString(sv), appControl: sv.appControl,
    planNote: inv.priceNote ? `Quoted: ${inv.priceNote}` : '', activatedPlanAt: at, ...serviceFeatureFields(sv) };
}

// Can this person use the invitation? Returns '' or the reason in plain words.
export function inviteProblem(inv, { email = '', now = Date.now() } = {}) {
  if (!inv || inv.cancelledAt) return 'That registration link isn’t valid. Ask NexpatchOnline for a new one.';
  if (inv.usedAt) return 'That registration link has already been used. Ask NexpatchOnline for a new one.';
  if (Date.parse(inv.expiresAt) <= now) return 'That registration link has expired. Ask NexpatchOnline for a new one.';
  const lock = inv.lockDomain === true || inv.lockDomain === 'true';
  if (lock && inv.domain && domainOf(email) !== inv.domain) return `That registration link is for @${inv.domain} accounts. Sign in with your ${inv.domain} work account.`;
  return '';
}

// Has this organization already registered (connected before, or has a plan)?
export const isRegistered = t => !!(t && (t.plan || t.trialEndsAt || t.activatedAt));

// What a new organization may do without an invitation.
export function registrationDecision({ existing, mode = 'invite', invite = null, inviteError = '', wantsFree = false, wantsStarter = false, freeSelfServe = process.env.FREE_SELF_SERVE === 'on', starterOffer = starterOfferOn() }) {
  if (isRegistered(existing)) return { allowed: true, fields: null };              // reconnecting: nothing changes
  if (invite && !inviteError) return { allowed: true, fields: planFieldsFor(invite), invite };
  if (inviteError) return { allowed: false, message: inviteError };
  if (wantsStarter && starterOffer) return { allowed: true, fields: starterOfferFields() };   // Starter free for 1 year, anyone
  if (wantsFree && freeSelfServe) return { allowed: true, fields: { ...FREE_FIELDS } };   // Free is by invitation unless FREE_SELF_SERVE=on
  if (mode === 'open') return { allowed: true, fields: null };                     // the 15-day trial, as before
  return { allowed: false, code: 'REGISTRATION_REQUIRED',
    message: 'NexpatchOnline is by invitation. Start the free Starter year (up to 50 computers), request a free trial on nexpatchonline.com, or enter the registration code you received.' };
}

export async function registrationMode() {
  const { getRow } = await import('./store.js');
  const r = await getRow(REG_TABLE, 'settings', 'mode').catch(() => null);
  return r?.mode === 'open' ? 'open' : 'invite';
}
export async function registrationInfo() { return { mode: await registrationMode() }; }

// A registration link after a card payment on the website (no account yet). The plain code is kept for this kind so
// the payment confirmation page can show it again; admin invitations keep only the hash.
export function checkoutInvite({ code, email, company, planFields, stripeCustomerId, stripeSubscriptionId, sessionId, now = Date.now() }) {
  return { kind: 'checkout', company: String(company || '').slice(0, 120), email: String(email || '').toLowerCase(), domain: domainOf(email), lockDomain: false,
    planFields: JSON.stringify(planFields || {}), stripeCustomerId: stripeCustomerId || '', stripeSubscriptionId: stripeSubscriptionId || '', sessionId: sessionId || '',
    code, createdBy: 'Card payment', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 864e5).toISOString() };
}
