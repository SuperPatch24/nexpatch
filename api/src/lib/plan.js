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
