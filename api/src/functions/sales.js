import { app } from '@azure/functions';
import { randomUUID } from 'node:crypto';
import { TableClient } from '@azure/data-tables';
import { DefaultAzureCredential } from '@azure/identity';
import { escapeHtml, notifyPlatformAdmins } from '../lib/email.js';
import { rateLimit, clientIp } from '../lib/ratelimit.js';

let table;
function leadsTable() {
  if (!table) {
    table = process.env.TABLES_CONNECTION
      ? TableClient.fromConnectionString(process.env.TABLES_CONNECTION, 'SalesLeads', { allowInsecureConnection: true })
      : new TableClient(process.env.TABLES_URL, 'SalesLeads', new DefaultAzureCredential());
  }
  return table;
}
const recent = new Map();
app.http('salesContact', { methods: ['POST'], authLevel: 'anonymous', route: 'sales/contact', handler: async (req, context) => {
  try {
    const size = Number(req.headers.get('content-length') || 0);
    if (size > 8192) return { status: 413, jsonBody: { error: 'The enquiry is too large.' } };
    const ip = clientIp(req);
    const now = Date.now();
    if (now - (recent.get(ip) || 0) < 30_000) return { status: 429, jsonBody: { error: 'Please wait before sending another enquiry.' } };
    try { await rateLimit('contact', ip); await rateLimit('contactAll', 'all'); }
    catch (e) { return { status: 429, headers: { 'Retry-After': String(e.retryAfter || 600) }, jsonBody: { error: e.message } }; }
    const body = await req.json();
    if (body.website) return { status: 200, jsonBody: { ok: true } }; // honeypot
    const name = String(body.name || '').trim().slice(0, 120);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 254);
    const company = String(body.company || '').trim().slice(0, 160);
    const country = String(body.country || '').trim().slice(0, 80);
    const devices = String(body.devices || '').trim().slice(0, 40);
    const message = String(body.message || '').trim().slice(0, 3000);
    const TOPICS = { trial: 'Free trial request', invite: 'Quote and invitation', legal: 'Privacy, legal or security', enterprise: 'Enterprise plan', packaging: 'Dedicated packaging engineer', demo: 'Product demo', other: 'Something else' };
    const topic = Object.hasOwn(TOPICS, body.topic) ? body.topic : 'enterprise';
    if (!name || !company || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { status: 400, jsonBody: { error: 'Enter your name, company and a valid business email.' } };
    if (!body.consent) return { status: 400, jsonBody: { error: 'Please confirm that we may contact you about this enquiry.' } };
    const client = leadsTable();
    await client.createTable().catch(e => { if (e.statusCode !== 409) throw e; });
    const id = randomUUID();
    await client.createEntity({ partitionKey: 'sales', rowKey: id, name, email, company, country, devices, message, topic,
      source: 'public-website', createdAt: new Date().toISOString(), status: 'new' });
    recent.set(ip, now);
    // Record whether the platform admins were emailed, so a missing notification shows up in the enquiries list.
    const mail = await notifyPlatformAdmins({ subject: `New NexpatchOnline enquiry (${TOPICS[topic]}): ${company}`, htmlContent: `<p>A new enquiry was submitted.</p><p><strong>About:</strong> ${escapeHtml(TOPICS[topic])}</p><p><strong>Name:</strong> ${escapeHtml(name)}</p><p><strong>Company:</strong> ${escapeHtml(company)}</p><p><strong>Email:</strong> ${escapeHtml(email)}</p><p><strong>Country:</strong> ${escapeHtml(country)}</p><p><strong>Devices:</strong> ${escapeHtml(devices)}</p><p><strong>Message:</strong><br>${escapeHtml(message).replaceAll('\n','<br>')}</p>`, textContent: `New enterprise enquiry from ${name} at ${company}. Email: ${email}. Country: ${country}. Devices: ${devices}. Message: ${message}`, tags: ['enterprise-enquiry'] }, context).catch(e => ({ sent: false, reason: 'error: ' + String(e?.message || e).slice(0, 120) }));
    const why = { 'no-admin-recipients': 'No admin recipients are set (Admin Center → Communications)', 'not-configured': 'Email sending isn’t set up on the Function App', 'provider-error': `The email provider refused it${mail.status ? ' (' + mail.status + ')' : ''}`, 'network-error': 'The email provider couldn’t be reached', 'rate-limited': 'The email provider’s sending limit was reached' };
    await client.updateEntity({ partitionKey: 'sales', rowKey: id, notifiedAt: mail.sent ? new Date().toISOString() : '', notifyError: mail.sent ? '' : (why[mail.reason] || mail.reason || 'Not sent') }, 'Merge').catch(() => {});
    if (!mail.sent) context.warn(`Enquiry ${id}: admin notification not sent (${mail.reason || 'unknown'})`);
    return { status: 200, jsonBody: { ok: true, id } };
  } catch (err) {
    context.error('Sales enquiry failed', err);
    return { status: 500, jsonBody: { error: 'We could not submit your enquiry. Please try again later.' } };
  }
} });
