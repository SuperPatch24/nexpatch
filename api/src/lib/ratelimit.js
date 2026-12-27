// Fixed-window rate limits shared by every instance of the Function App (Table Storage), for the routes people
// could abuse: sign-up, invitations, partner invites, checkout, the contact form and device enrolment.
// If storage can't be reached the request is allowed: a limiter problem must never lock customers out.
import { createHash } from 'node:crypto';
// store.js and http.js are loaded when first needed, so tests can pass their own store.
const defaultStore = async () => { const m = await import('./store.js'); return { getRow: m.getRow, putRowIf: m.putRowIf }; };
async function tooMany(message, retryAfter) {
  let e; try { const { HttpError } = await import('./http.js'); e = new HttpError(429, message); } catch { e = Object.assign(new Error(message), { status: 429 }); }
  e.retryAfter = retryAfter; return e;
}

const T = 'RateLimits';
export const LIMITS = {
  signup: { max: 10, windowSec: 3600, what: 'organization sign-ups' },
  signupIp: { max: 20, windowSec: 3600, what: 'sign-ups from this network' },
  invite: { max: 50, windowSec: 3600, what: 'invitations' },
  partnerInvite: { max: 20, windowSec: 3600, what: 'partner invitations' },
  checkout: { max: 20, windowSec: 3600, what: 'checkout attempts' },
  publicCheckoutIp: { max: 15, windowSec: 3600, what: 'checkout attempts from this network' },
  checkoutLookupIp: { max: 120, windowSec: 3600, what: 'payment checks from this network' },
  regInvite: { max: 60, windowSec: 3600, what: 'registration invitations' },
  cbRun: { max: 6, windowSec: 3600, what: 'backups started by hand' },
  cbRestore: { max: 40, windowSec: 3600, what: 'restores' },
  contact: { max: 5, windowSec: 3600, what: 'enquiries from this network' },
  contactAll: { max: 300, windowSec: 86400, what: 'enquiries today' },
  enrollIp: { max: 600, windowSec: 3600, what: 'device enrolments from this network' },
  alertTest: { max: 5, windowSec: 3600, what: 'test alerts' }
};

export const windowStart = (now, windowSec) => Math.floor(now / 1000 / windowSec) * windowSec;
export function retryMinutes(now, windowSec) { return Math.max(1, Math.ceil((windowStart(now, windowSec) + windowSec - now / 1000) / 60)); }
export const keyOf = (bucket, id) => `${bucket}-${createHash('sha256').update(String(id)).digest('hex').slice(0, 32)}`;   // no raw IPs or emails stored

export function clientIp(req) {
  const h = n => req.headers?.get?.(n) || '';
  return (h('x-forwarded-for').split(',')[0] || h('x-client-ip') || h('x-azure-clientip') || 'unknown').trim().replace(/:\d+$/, '');
}

// Counts one request against bucket+id. Throws HttpError 429 when over the limit.
export async function rateLimit(bucket, id, { now = Date.now(), store } = {}) {
  const spec = LIMITS[bucket]; if (!spec) throw new Error(`Unknown rate limit: ${bucket}`);
  const pk = keyOf(bucket, id), rk = String(windowStart(now, spec.windowSec));
  try {
    store = store || await defaultStore();
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt) await new Promise(r => setTimeout(r, 5 + Math.random() * 15 * attempt));   // another request won the write: back off and recount
      const row = await store.getRow(T, pk, rk);
      const count = (Number(row?.count) || 0) + 1;
      if (count > spec.max) {
        const m = retryMinutes(now, spec.windowSec);
        throw await tooMany(`Too many ${spec.what}. Try again in ${m} minute${m === 1 ? '' : 's'}.`, m * 60);
      }
      try { await store.putRowIf(T, pk, rk, { count, expires: new Date((Number(rk) + spec.windowSec) * 1000).toISOString() }, row?.etag); return count; }
      catch (err) { if (err.statusCode === 409 || err.statusCode === 412) continue; throw err; }
    }
    return 0;   // heavy contention: let it through
  } catch (err) {
    if (err.status === 429) throw err;
    return 0;   // storage problem: fail open
  }
}
