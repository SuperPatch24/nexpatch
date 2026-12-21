// Free trial and subscription status per organization.
import { TRIAL_DAYS } from './plans.js';
export { TRIAL_DAYS };

export function planStatus(t) {
  if (!t) return { plan: 'none', active: false, daysLeft: 0, trialEndsAt: null };
  const plan = t.plan || (t.trialEndsAt ? 'trial' : 'legacy');
  if (plan === 'active' && t.offer === 'starter-free' && t.offerEndsAt) {   // Starter free for one year (website offer)
    const left = Math.ceil((Date.parse(t.offerEndsAt) - Date.now()) / 864e5);
    return left > 0 ? { plan, active: true, daysLeft: left, trialEndsAt: null, offer: 'starter-free', offerEndsAt: t.offerEndsAt }
      : { plan: 'expired', active: false, daysLeft: 0, trialEndsAt: null, offer: 'starter-free', offerEndsAt: t.offerEndsAt, offerEnded: true };
  }
  if (plan === 'active') return { plan, active: true, daysLeft: null, trialEndsAt: t.trialEndsAt || null };
  if (plan === 'expired') return { plan, active: false, daysLeft: 0, trialEndsAt: t.trialEndsAt || null };
  if (plan === 'legacy') return { plan: 'trial', active: true, daysLeft: TRIAL_DAYS, trialEndsAt: null }; // connected before trials existed
  const left = Math.ceil((Date.parse(t.trialEndsAt) - Date.now()) / 864e5);
  return { plan: left > 0 ? 'trial' : 'expired', active: left > 0, daysLeft: Math.max(0, left), trialEndsAt: t.trialEndsAt };
}

export function trialFields(existing) {
  if (existing && (existing.trialEndsAt || existing.plan)) return {};
  return { plan: 'trial', trialStartedAt: new Date().toISOString(), trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 864e5).toISOString() };
}

// When an organization's access ends, for the 7-day warning and countdown (Admin Center and the customer's banner).
// kind: 'trial' | 'offer' (Starter free year) | 'paid'. renews: a card subscription that will charge again by itself,
// so nothing needs doing. cancelled: the company turned off renewal. endingSoon: ends within 7 days and won't renew.
export const ENDING_SOON_MS = 7 * 864e5;
export function subscriptionEnd(t, now = Date.now()) {
  if (!t || t.status === 'revoked') return null;
  const yes = v => v === true || v === 'true';
  const ps = planStatus(t);
  let kind = '', endsAt = '';
  if (ps.offer === 'starter-free') { kind = 'offer'; endsAt = t.offerEndsAt; }
  else if (ps.plan === 'trial' || (ps.plan === 'expired' && !t.paidUntil && t.trialEndsAt)) { kind = 'trial'; endsAt = t.trialEndsAt; }
  else if (t.paidUntil) { kind = 'paid'; endsAt = t.paidUntil; }
  const at = Date.parse(endsAt);
  if (!kind || !Number.isFinite(at)) return null;
  // A paid-until date (YYYY-MM-DD) covers that whole day.
  const end = /^\d{4}-\d{2}-\d{2}$/.test(String(endsAt)) ? at + 864e5 - 1 : at;
  const cancelled = kind === 'paid' && yes(t.cancelAtPeriodEnd);
  const renews = kind === 'paid' && !cancelled && ['active', 'trialing'].includes(String(t.stripeStatus || ''));
  const msLeft = end - now;
  return { kind, endsAt: new Date(end).toISOString(), msLeft, daysLeft: Math.max(0, Math.ceil(msLeft / 864e5)), ended: msLeft <= 0,
    renews, cancelled, endingSoon: !renews && msLeft > 0 && msLeft <= ENDING_SOON_MS };
}
