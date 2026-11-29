import { app } from '@azure/functions';
import { withUser, HttpError } from '../lib/http.js';
import { getTenant, getInventory, audit } from '../lib/store.js';
import { syncInventory } from '../lib/inventory.js';
import { planStatus } from '../lib/plan.js';
import { featureOn, featureMessage } from '../lib/tenantsettings.js';
import { listRows } from '../lib/store.js';
import { agentInventory, mergeInventory, fromChunks } from '../lib/deviceagent.js';

// Intune's discovered apps plus what the device agent reported in the last 7 days.
async function combinedInventory(tenantId) {
  const intune = await getInventory(tenantId);
  let agent = { apps: [], devices: 0 };
  try { agent = agentInventory((await listRows('AgentDevices', tenantId, 5000)).map(r => ({ status: r.status, lastFullAt: r.lastFullAt, apps: fromChunks(r, 'apps') || [] }))); } catch { /* agent data is optional */ }
  return { apps: mergeInventory(intune, agent.apps), agentDevices: agent.devices };
}

async function requireActive(tenantId) {
  const t = await getTenant(tenantId);
  if (!t || t.status !== 'active') throw new HttpError(409, 'Your organization isn\u2019t connected yet. Approve NexpatchOnline on the Connect page first.');
  return t;
}

// GET /api/inventory – the last stored inventory for the signed-in user's organization.
app.http('inventoryGet', {
  methods: ['GET'],
  authLevel: 'anonymous',
  route: 'inventory',
  handler: withUser(async (_req, _ctx, user) => {
    const t = await requireActive(user.tenantId);
    return { syncedAt: t.lastSyncAt || null, ...(await combinedInventory(user.tenantId)) };
  }, 'viewer')
});

// POST /api/inventory/sync – pull fresh inventory from Intune now.
app.http('inventorySync', {
  methods: ['POST'],
  authLevel: 'anonymous',
  route: 'inventory/sync',
  handler: withUser(async (_req, _ctx, user) => {
    const t = await requireActive(user.tenantId);
    if (!featureOn(t, 'apps')) throw new HttpError(403, featureMessage('apps'));
    if (!planStatus(t).active) throw new HttpError(402, 'Your free trial has ended. Subscribe to keep syncing inventory.');
    if (t.lastSyncAt && Date.now() - Date.parse(t.lastSyncAt) < 5 * 60 * 1000) {
      throw new HttpError(429, 'Inventory was synced in the last 5 minutes. Please try again shortly.');
    }
    const result = await syncInventory(user.tenantId, 'manual');
    await audit(user.tenantId, user.email || user.userId, 'synced inventory', `${result.count} app versions`);
    return { ...result, ...(await combinedInventory(user.tenantId)) };
  }, 'admin')
});
