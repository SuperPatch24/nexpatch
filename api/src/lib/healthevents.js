// Small event log the health checks read (for now: Stripe webhook failures). Newest first.
import { putRow, listRows } from './store.js';
const T = 'HealthEvents';
const newestFirst = () => String(9999999999999 - Date.now()).padStart(13, '0') + Math.random().toString(36).slice(2, 6);
export async function noteHealthEvent(kind, ok, detail = '') {
  try { await putRow(T, kind, newestFirst(), { ok, detail: String(detail).slice(0, 300), at: new Date().toISOString() }); } catch { /* never break the caller */ }
}
export const recentHealthEvents = (kind, limit = 200) => listRows(T, kind, limit);
