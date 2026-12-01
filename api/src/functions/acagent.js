// App Control: keep the NexpatchOnline agent allowed (see lib/agentallow.js).
import { app } from '@azure/functions';
import { withUser, HttpError, readJson } from '../lib/http.js';
import { getTenant, audit } from '../lib/store.js';
import { planStatus } from '../lib/plan.js';
import { featureOn, featureMessage } from '../lib/tenantsettings.js';
import { AGENT_RELEASE } from '../lib/agentrelease.js';
import { agentRules, agentAllowStatus, allowAgentEverywhere, AGENT_PATH } from '../lib/agentallow.js';

async function activeTenant(tid) {
  const t = await getTenant(tid);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
  return t;
}
const graphError = err => /\(40[13]\)/.test(String(err?.message)) ? new HttpError(403, 'NexpatchOnline can’t read App Control policies in Intune yet. Approve the App Control add-on on the Connect page.') : err;

// GET /api/appcontrol/agent-allow – does each base policy in Intune allow the agent?
app.http('acAgentAllowStatus', { methods: ['GET'], authLevel: 'anonymous', route: 'appcontrol/agent-allow',
  handler: withUser(async (_req, _c, user) => {
    await activeTenant(user.tenantId);
    const rules = await agentRules();
    let status; try { status = await agentAllowStatus(user.tenantId, { rules }); } catch (err) { throw graphError(err); }
    return { release: { version: AGENT_RELEASE.version }, rules: rules.map(r => r.kind === 'hash' ? { kind: 'hash', hash: r.sha256, label: r.label } : r.kind === 'publisher' ? { kind: 'publisher', publisher: r.publisher, issuer: r.issuer, label: r.label } : { kind: 'path', path: AGENT_PATH, label: r.label }),
      bases: status.map(b => ({ intuneId: b.intuneId, name: b.name, mode: b.mode, allowed: b.allowed, via: b.via, allowsSupplemental: b.allowsSupplemental, managedInstaller: b.managedInstaller, agentSupplemental: b.agentSupp?.name || '' })) };
  }, 'viewer') });

// POST /api/appcontrol/agent-allow { intuneIds? } – adds the agent rules where they are missing.
app.http('acAgentAllow', { methods: ['POST'], authLevel: 'anonymous', route: 'appcontrol/agent-allow',
  handler: withUser(async (req, _c, user) => {
    const t = await activeTenant(user.tenantId);
    if (!planStatus(t).active) throw new HttpError(402, 'Your free trial has ended. Subscribe to deploy App Control policies.');
    if (!featureOn(t, 'appControl')) throw new HttpError(403, featureMessage('appControl'));
    const body = await readJson(req);
    const log = [];
    let results; try { results = await allowAgentEverywhere(user.tenantId, { intuneIds: Array.isArray(body.intuneIds) ? body.intuneIds.map(String) : null, log: m => log.push(m) }); } catch (err) { throw graphError(err); }
    const changed = results.filter(r => r.done && !r.already);
    if (changed.length) await audit(user.tenantId, user.email || user.userId, 'allowed NexpatchOnline agent in App Control', `Agent ${AGENT_RELEASE.version}: ${changed.map(r => `${r.supplemental} (${r.created ? 'created' : 'updated'})`).join(', ')}`);
    return { version: AGENT_RELEASE.version, results, log };
  }, 'admin') });
