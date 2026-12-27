import { app } from '@azure/functions';
import { withUser, HttpError } from '../lib/http.js';
import { graph } from '../lib/graph.js';
import { getTenant, saveTenant, listMemberRows, saveMemberRow, memberKey, audit, getRow, putRow } from '../lib/store.js';
import { isEntraAdmin } from '../lib/access.js';
import { trialFields, TRIAL_DAYS } from '../lib/plan.js';
import { isTier, normalizeServices, hasAnyService, servicesString } from '../lib/plans.js';
import { rateLimit, clientIp } from '../lib/ratelimit.js';
import { REG_TABLE, regHash, looksLikeReg, inviteProblem, registrationDecision, registrationMode, isRegistered } from '../lib/registration.js';
import { linkCheckoutSubscription } from './billing.js';
import { notifyPlatformAdmins, escapeHtml } from '../lib/email.js';

// POST /api/tenant/activate – called after an administrator approves NexpatchOnline.
// Allowed for Entra Global/Intune administrators, existing owners, or the very first activation of an organization.
app.http('tenantActivate', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'tenant/activate',
  handler: withUser(async (req, context, user) => {
    const tid = user.tenantId;
    await rateLimit('signupIp', clientIp(req));
    await rateLimit('signup', tid);
    const body = await req.json().catch(() => ({}));
    const iv = body?.interestServices ? normalizeServices(body.interestServices) : null;
    const interest = isTier(body?.interestTier) ? { interestTier: body.interestTier, interestAppControl: iv ? iv.appControl : body.interestAppControl === true,
      ...(iv && hasAnyService(iv) ? { interestServices: servicesString(iv) } : {}) } : {};
    const existing = await getTenant(tid);
    const members = await listMemberRows(tid);
    const firstTime = !existing && members.length === 0;
    if (!(isEntraAdmin(user) || user.role === 'owner' || firstTime)) {
      throw new HttpError(403, 'Only an owner or an Entra administrator can connect this organization.');
    }

    // New organizations need a registration link (from a card payment or a platform admin), or choose Free.
    let invite = null, inviteError = '';
    if (!isRegistered(existing) && body?.registration) {
      if (!looksLikeReg(body.registration)) inviteError = 'That registration link isn’t valid. Ask NexpatchOnline for a new one.';
      else { invite = await getRow(REG_TABLE, 'inv', regHash(body.registration)); inviteError = inviteProblem(invite, { email: user.email }); }
    }
    const decision = registrationDecision({ existing, mode: await registrationMode(), invite, inviteError, wantsFree: body?.plan === 'free', wantsStarter: body?.plan === 'starter-free' });
    if (!decision.allowed) throw new HttpError(403, decision.message, decision.code || 'REGISTRATION_INVALID');

    await graph(tid, '/beta/deviceManagement/detectedApps?$top=1'); // proves the approval works
    const planFields = decision.fields || trialFields(existing);
    const t = await saveTenant(tid, { status: 'active', activatedAt: new Date().toISOString(), activatedBy: user.email || user.userId, ...planFields, ...(existing?.interestTier ? {} : interest),
      ...(decision.invite ? { registeredWith: decision.invite.kind, registeredAt: new Date().toISOString(), ...(decision.invite.company && !existing?.company ? { company: String(decision.invite.company).slice(0, 120) } : {}) } : {}) });
    if (decision.invite) {
      await putRow(REG_TABLE, 'inv', decision.invite.rowKey, { usedAt: new Date().toISOString(), usedBy: tid, usedByEmail: user.email || '' });
      await audit(tid, user.email || user.userId, 'registered', `With an invitation (${decision.invite.kind}${decision.invite.tier ? ', ' + decision.invite.tier : ''})`);
      if (decision.invite.kind === 'checkout') await linkCheckoutSubscription(tid, decision.invite).catch(e => context.warn?.(`Linking the subscription failed: ${e.message}`));
    } else if (!isRegistered(existing) && body?.plan === 'free') await audit(tid, user.email || user.userId, 'registered', 'On the Free plan');
    else if (!isRegistered(existing) && body?.plan === 'starter-free' && decision.fields?.offer) await audit(tid, user.email || user.userId, 'registered', 'Starter free for 1 year (website offer)');

    // Tell the platform admins about every new organization (trial, free Starter year, invitation or Free).
    if (!isRegistered(existing)) {
      const who = user.email || user.userId, org = t?.displayName || t?.name || tid;
      const what = decision.invite ? ({ trial: `a ${decision.invite.trialDays || 15}-day trial (invitation)`, paid: `the ${decision.invite.tier || ''} plan you arranged (invitation)`, free: 'the Free plan (invitation)', checkout: 'a plan paid by card' }[decision.invite.kind] || 'an invitation')
        : planFields.offer === 'starter-free' ? 'Starter, free for 1 year (website)' : planFields.tier === 'free' ? 'the Free plan' : planFields.plan === 'trial' ? `the ${TRIAL_DAYS}-day free trial` : 'NexpatchOnline';
      await notifyPlatformAdmins({ subject: `New sign-up: ${org}`, tags: ['registration'],
        htmlContent: `<p><b>${escapeHtml(org)}</b> just registered on ${escapeHtml(what)}.</p><p>Connected by ${escapeHtml(who)} (tenant ${escapeHtml(tid)}).</p><p>See it in NexpatchOnline under Platform → Organizations.</p>`,
        textContent: `${org} just registered on ${what}. Connected by ${who} (tenant ${tid}).` }, context).catch(() => {});
    }

    // The person who connects the organization becomes its first owner.
    if (!members.some(m => m.kind === 'member' && m.role === 'owner')) {
      await saveMemberRow(tid, memberKey(user.userId), {
        kind: 'member', role: 'owner', name: user.name, email: user.email,
        addedBy: 'Connected the organization', addedAt: new Date().toISOString(), joinedAt: new Date().toISOString(), lastSeenAt: new Date().toISOString()
      });
    }
    await audit(tid, user.email || user.userId, 'connected', 'Connected the organization to NexpatchOnline');
    return { tenantId: t.rowKey, status: t.status, activatedAt: t.activatedAt };
  }, 'any', { partner: false })
});
