import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getTenant, saveTenant, listRows, audit } from '../lib/store.js';
import { TIERS, validatePlanRequest, planRequestOf, CLEAR_PLAN_REQUEST as CLEAR, servicesString, servicesLabel } from '../lib/plans.js';
import { notifyPlatformAdmins, escapeHtml } from '../lib/email.js';


// A company admin asks for a different plan. The operator confirms it (no payment is taken here).
app.http('orgPlanRequest', { methods: ['POST'], authLevel: 'anonymous', route: 'org/plan-request',
  handler: withUser(async (req, ctx, user) => {
    const t = await getTenant(user.tenantId);
    if (!t) throw new HttpError(404, 'Your organization isn’t connected yet.');
    const inv = await listRows('Inventory', user.tenantId, 20000);
    const devices = inv.reduce((m, x) => Math.max(m, Number(x.deviceCount) || 0), 0);
    const v = validatePlanRequest(await readJson(req), { devices, current: t });
    if (v.error) throw new HttpError(400, v.error);
    const r = v.request, who = user.email || user.userId;
    await saveTenant(user.tenantId, { reqTier: r.tier, reqBilling: r.billing, reqAppControl: r.appControl, reqServices: servicesString(r.services), reqNote: r.note, reqAt: new Date().toISOString(), reqBy: who });
    await audit(user.tenantId, who, 'asked to change plan', `${TIERS[r.tier].label}, ${r.billing}, ${servicesLabel(r.services)}`);
    try {
      await notifyPlatformAdmins({ subject: `Plan change request: ${TIERS[r.tier].label}`, tags: ['plan-request'],
        htmlContent: `<p><b>${escapeHtml(who)}</b> (organization ${escapeHtml(user.tenantId)}) asked for <b>${escapeHtml(TIERS[r.tier].label)}</b>, ${escapeHtml(r.billing)}, with ${escapeHtml(servicesLabel(r.services))}.</p>${r.note ? `<p>${escapeHtml(r.note)}</p>` : ''}<p>Open the Admin Center, then Organizations, and activate the plan.</p>`,
        textContent: `${who} (${user.tenantId}) asked for ${TIERS[r.tier].label}, ${r.billing}, with ${servicesLabel(r.services)}. ${r.note}` }, ctx);
    } catch { /* the request is saved either way; the operator also sees it in the Admin Center */ }
    return { request: planRequestOf(await getTenant(user.tenantId)) };
  }, 'admin', { partner: false }) });

app.http('orgPlanRequestCancel', { methods: ['DELETE'], authLevel: 'anonymous', route: 'org/plan-request',
  handler: withUser(async (_req, _c, user) => {
    await saveTenant(user.tenantId, CLEAR);
    await audit(user.tenantId, user.email || user.userId, 'cancelled plan change request', '');
    return { ok: true };
  }, 'admin', { partner: false }) });

// A company asks NexpatchOnline for more trial time (or to talk about a paid plan) once the trial is ending or over.
// The operator answers it in the Organizations list with Extend trial or Activate plan, which clears the request.
app.http('orgTrialExtension', { methods: ['POST', 'DELETE'], authLevel: 'anonymous', route: 'org/trial-extension',
  handler: withUser(async (req, ctx, user) => {
    const t = await getTenant(user.tenantId);
    if (!t) throw new HttpError(404, 'Your organization isn’t connected yet.');
    const who = user.email || user.userId;
    if (req.method === 'DELETE') { await saveTenant(user.tenantId, { extReqAt: '', extReqBy: '', extReqNote: '' }); await audit(user.tenantId, who, 'cancelled trial extension request', ''); return { ok: true }; }
    if (t.plan === 'active' && t.offer !== 'starter-free') throw new HttpError(409, 'Your organization already has a plan.');
    const note = String((await readJson(req)).note || '').trim().slice(0, 500);
    const at = new Date().toISOString();
    await saveTenant(user.tenantId, { extReqAt: at, extReqBy: who, extReqNote: note });
    await audit(user.tenantId, who, 'asked for a trial extension', note);
    try {
      await notifyPlatformAdmins({ subject: `Trial extension request: ${t.displayName || t.name || user.tenantId}`, tags: ['trial-extension'],
        htmlContent: `<p><b>${escapeHtml(who)}</b> (organization ${escapeHtml(t.displayName || t.name || user.tenantId)}) asked for more trial time or to start a plan.</p>${note ? `<p>${escapeHtml(note)}</p>` : ''}<p>Answer it in NexpatchOnline under Platform → Organizations: Extend trial or Activate plan.</p>`,
        textContent: `${who} (${t.displayName || t.name || user.tenantId}) asked for more trial time or to start a plan. ${note}` }, ctx);
    } catch { /* saved either way; it shows in the Organizations list */ }
    return { extensionRequest: { at, by: who, note } };
  }, 'admin', { partner: false }) });
