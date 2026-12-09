// Admin Center → Invitations: who may register a new organization (lib/registration.js).
import { app } from '@azure/functions';
import { withUser, HttpError, readJson, json } from '../lib/http.js';
import { cardPaymentsOn, stripeMode } from '../lib/billing.js';
import { getRow, putRow, deleteRow, listRows, audit } from '../lib/store.js';
import { platformRole } from '../lib/platform.js';
import { rateLimit } from '../lib/ratelimit.js';
import { sendEmail, emailIsConfigured, escapeHtml } from '../lib/email.js';
import { TIERS, servicesLabel, normalizeServices, starterOfferOn } from '../lib/plans.js';
import { REG_TABLE, MODES, newRegCode, regHash, registrationLink, cleanInvite, registrationMode } from '../lib/registration.js';

const SITE = () => String(process.env.PUBLIC_APP_URL || process.env.WEBSITE_URL || 'https://nexpatchonline.com').replace(/\/$/, '');
const by = user => user.email || user.userId;
const allow = (user, roles = ['superadmin']) => { const r = platformRole(user); if (!r || !roles.includes(r)) throw new HttpError(403, 'Your platform administrator role does not allow this action.'); };
const shortId = rk => String(rk).slice(0, 16);
const planText = r => r.kind === 'free' ? 'Free' : r.kind === 'trial' ? `${r.trialDays || 15}-day trial` : r.kind === 'checkout' ? 'Paid by card' : `${TIERS[r.tier]?.label || r.tier}, ${r.billing || 'monthly'}, ${servicesLabel(normalizeServices(r.services || 'patching'))}${r.priceNote ? ' (' + r.priceNote + ')' : ''}`;
const view = r => ({ id: shortId(r.rowKey), company: r.company || '', email: r.email || '', kind: r.kind, plan: planText(r), note: r.note || '', lockDomain: r.lockDomain === true || r.lockDomain === 'true', domain: r.domain || '',
  createdBy: r.createdBy || '', createdAt: r.createdAt || null, expiresAt: r.expiresAt || null, usedAt: r.usedAt || null, usedBy: r.usedBy || '', usedByEmail: r.usedByEmail || '', cancelledAt: r.cancelledAt || null,
  emailedAt: r.emailedAt || null, state: r.cancelledAt ? 'cancelled' : r.usedAt ? 'used' : Date.parse(r.expiresAt) <= Date.now() ? 'expired' : 'open',
  link: r.kind === 'checkout' && r.code && !r.usedAt ? registrationLink(r.code, SITE()) : '' });
async function findById(id) {
  const r = (await listRows(REG_TABLE, 'inv', 5000)).find(x => shortId(x.rowKey) === String(id || '') && String(id || '').length === 16);
  if (!r) throw new HttpError(404, 'That invitation wasn’t found.');
  return r;
}

async function mailInvite(row, code, context) {
  if (!emailIsConfigured()) return false;
  const link = registrationLink(code, SITE());
  const r = await sendEmail({ to: [{ email: row.email }], subject: `${row.company}: your invitation to NexpatchOnline`,
    htmlContent: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto"><h2>You’re invited to NexpatchOnline</h2><p>${escapeHtml(row.company)} can now register on NexpatchOnline (${escapeHtml(planText(row))}).</p><p><a href="${link}" style="display:inline-block;background:#3346E0;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none">Register your organization</a></p><p>Sign in with a Global Administrator of your Microsoft 365 tenant${row.lockDomain ? ` using your @${escapeHtml(row.domain)} account` : ''}, then approve NexpatchOnline. The link works once and expires on ${new Date(row.expiresAt).toDateString()}.</p></div>`,
    textContent: `${row.company} can now register on NexpatchOnline (${planText(row)}): ${link}. The link works once and expires on ${new Date(row.expiresAt).toDateString()}.`, tags: ['nexpatchonline', 'registration'] }, context).catch(() => ({ sent: false }));
  return r?.sent !== false;
}
async function create(row, user, context) {
  const code = newRegCode(), now = Date.now();
  const full = { ...row, createdBy: by(user), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + row.expiresDays * 864e5).toISOString() };
  await putRow(REG_TABLE, 'inv', regHash(code), full, 'Replace');
  const emailed = await mailInvite(full, code, context);
  if (emailed) await putRow(REG_TABLE, 'inv', regHash(code), { emailedAt: new Date().toISOString() });
  return { code, link: registrationLink(code, SITE()), emailed, invite: view({ ...full, rowKey: regHash(code), emailedAt: emailed ? new Date().toISOString() : null }) };
}

// The website asks before sign-in: is registration by invitation, and can visitors pay by card?
app.http('publicRegistration', { methods: ['GET'], authLevel: 'anonymous', route: 'public/registration',
  handler: async () => {
    try { return json(200, { mode: await registrationMode(), cardCheckout: cardPaymentsOn() && stripeMode() === 'live', cardTest: cardPaymentsOn() && stripeMode() === 'test', starterOffer: starterOfferOn() }, { headers: { 'Cache-Control': 'public, max-age=60' } }); }
    catch { return json(200, { mode: 'invite', cardCheckout: false, cardTest: false }); }
  } });

app.http('platformRegistrations', { methods: ['GET'], authLevel: 'anonymous', route: 'platform/registrations',
  handler: withUser(async (_r, _c, user) => {
    allow(user, ['superadmin', 'support']);
    const rows = await listRows(REG_TABLE, 'inv', 5000);
    return { mode: await registrationMode(), modes: MODES, emailConfigured: emailIsConfigured(),
      invites: rows.map(view).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
      tiers: Object.fromEntries(Object.entries(TIERS).filter(([, t]) => !t.free).map(([k, t]) => [k, { label: t.label, annual: !!t.annual || !!t.custom }])) };
  }, 'any') });

app.http('platformRegistrationMode', { methods: ['PUT'], authLevel: 'anonymous', route: 'platform/registrations/mode',
  handler: withUser(async (req, _c, user) => {
    allow(user);
    const { mode } = await readJson(req);
    if (!Object.hasOwn(MODES, mode)) throw new HttpError(400, 'Choose invitation only or open.');
    await putRow(REG_TABLE, 'settings', 'mode', { mode, changedBy: by(user), changedAt: new Date().toISOString() }, 'Replace');
    await audit('global', by(user), 'registration.mode', MODES[mode]);
    return { mode };
  }, 'any') });

app.http('platformRegistrationCreate', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/registrations',
  handler: withUser(async (req, context, user) => {
    allow(user);
    await rateLimit('regInvite', user.userId);
    const body = await readJson(req);
    const c = cleanInvite(body);
    if (c.error) throw new HttpError(400, c.error);
    const r = await create(c.value, user, context);
    await audit('global', by(user), 'registration.invited', `${c.value.company} <${c.value.email}>: ${planText(c.value)}`);
    // Approving a free-trial request from the website: mark the enquiry so the list shows it was handled.
    const leadId = String(body.leadId || '');
    if (/^[0-9a-f-]{36}$/i.test(leadId)) await putRow('SalesLeads', 'sales', leadId, { status: 'invited', invitedAt: new Date().toISOString(), invitedBy: by(user) }).catch(() => {});
    return r;
  }, 'any') });

// A new link for the same invitation (the old one stops working).
app.http('platformRegistrationResend', { methods: ['POST'], authLevel: 'anonymous', route: 'platform/registrations/{id}/resend',
  handler: withUser(async (req, context, user) => {
    allow(user);
    const old = await findById(req.params.id);
    if (old.usedAt) throw new HttpError(409, 'That invitation was already used.');
    if (old.kind === 'checkout') throw new HttpError(400, 'Paid sign-ups keep their link; copy it from the list.');
    const keep = ['company', 'email', 'domain', 'kind', 'lockDomain', 'note', 'expiresDays', 'trialDays', 'tier', 'billing', 'services', 'priceNote'];
    const row = Object.fromEntries(keep.filter(k => old[k] !== undefined && old[k] !== null).map(k => [k, old[k]]));
    row.expiresDays = Number(row.expiresDays) || 14; row.lockDomain = old.lockDomain === true || old.lockDomain === 'true';
    await deleteRow(REG_TABLE, 'inv', old.rowKey);
    const r = await create(row, user, context);
    await audit('global', by(user), 'registration.resent', `${old.company} <${old.email}>`);
    return r;
  }, 'any') });

app.http('platformRegistrationCancel', { methods: ['DELETE'], authLevel: 'anonymous', route: 'platform/registrations/{id}',
  handler: withUser(async (req, _c, user) => {
    allow(user);
    const r = await findById(req.params.id);
    if (r.usedAt) throw new HttpError(409, 'That invitation was already used.');
    await putRow(REG_TABLE, 'inv', r.rowKey, { cancelledAt: new Date().toISOString(), cancelledBy: by(user) });
    await audit('global', by(user), 'registration.cancelled', `${r.company} <${r.email}>`);
    return { ok: true };
  }, 'any') });
