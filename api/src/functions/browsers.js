// Browser report (lib/browsers.js): Edge and Chrome versions across a company's devices against the vendors' latest.
import { app } from '@azure/functions';
import { withUser, HttpError } from '../lib/http.js';
import { listRows, getTenant } from '../lib/store.js';
import { container, blobClient } from '../lib/blobs.js';
import { CVE_CONTAINER, blobNameFor } from '../lib/cve.js';
import { EDGE_FEED, CHROME_FEED, edgeReleases, chromeLatest, browserReport, BROWSERS } from '../lib/browsers.js';

const RELEASES_BLOB = 'browser-releases.json', MAX_AGE = 3 * 3600e3;
let memo = null;
const getJson = async url => { const r = await fetch(url, { headers: { 'User-Agent': 'NexpatchOnline', Accept: 'application/json' }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); };
async function readBlob(name) { try { return JSON.parse((await blobClient(CVE_CONTAINER, name).downloadToBuffer()).toString('utf8')); } catch (e) { if (e.statusCode === 404) return null; throw e; } }

// Latest releases, refreshed at most every 3 hours; the last good copy is kept so a vendor outage doesn't empty the report.
export async function browserReleases(context) {
  if (memo && Date.now() - Date.parse(memo.fetchedAt) < MAX_AGE) return memo;
  const saved = memo || await readBlob(RELEASES_BLOB).catch(() => null);
  if (saved && Date.now() - Date.parse(saved.fetchedAt) < MAX_AGE) return (memo = saved);
  const fresh = { fetchedAt: new Date().toISOString(), edge: saved?.edge || {}, chrome: saved?.chrome || {}, errors: [] };
  try { const e = edgeReleases(await getJson(EDGE_FEED)); if (e.stable) fresh.edge = e; else fresh.errors.push('Microsoft’s Edge release list had no Windows Stable release.'); }
  catch (err) { fresh.errors.push(`Microsoft’s Edge release list couldn’t be read (${err.message}).`); context?.warn?.(`Edge releases: ${err.message}`); }
  try {
    const [s, x] = await Promise.all([getJson(CHROME_FEED('stable')), getJson(CHROME_FEED('extended')).catch(() => null)]);
    const st = chromeLatest(s); if (st) fresh.chrome = { stable: st, extended: chromeLatest(x) }; else fresh.errors.push('Google’s Chrome release list was empty.');
  } catch (err) { fresh.errors.push(`Google’s Chrome release list couldn’t be read (${err.message}).`); context?.warn?.(`Chrome releases: ${err.message}`); }
  if (!fresh.errors.length || !saved) {
    const body = Buffer.from(JSON.stringify(fresh));
    await (await container(CVE_CONTAINER)).getBlockBlobClient(RELEASES_BLOB).uploadData(body, { blobHTTPHeaders: { blobContentType: 'application/json' } }).catch(() => {});
  }
  return (memo = fresh.errors.length && saved ? { ...saved, errors: fresh.errors } : fresh);
}

app.http('browserReport', { methods: ['GET'], authLevel: 'anonymous', route: 'reports/browsers',
  handler: withUser(async (_r, context, user) => {
    const t = await getTenant(user.tenantId);
    if (!t || t.status !== 'active') throw new HttpError(409, 'Connect your organization first.');
    const [inventory, releases] = await Promise.all([listRows('Inventory', user.tenantId, 20000), browserReleases(context)]);
    const caches = new Map();
    for (const b of Object.values(BROWSERS)) { const c = await readBlob(blobNameFor(b.cpe)).catch(() => null); if (c) caches.set(b.cpe, c); }
    return { browsers: browserReport({ inventory, releases, caches }), releasesCheckedAt: releases.fetchedAt, notes: releases.errors || [],
      inventorySyncedAt: t.lastSyncAt || null, source: 'Microsoft Edge and Google Chrome public release lists; vulnerabilities from the National Vulnerability Database (NVD)' };
  }, 'viewer') });
