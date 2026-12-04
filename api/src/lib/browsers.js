// Browser report: how current Microsoft Edge and Google Chrome are across a company's devices.
// Edge isn't published through NexpatchOnline (it updates itself, or through the Intune Edge update policy), so this
// only reports. Latest versions come from the vendors' public release feeds:
//   Edge:   https://edgeupdates.microsoft.com/api/products   ([{ Product, Releases: [{ Platform, Architecture, ProductVersion, PublishedTime }] }])
//   Chrome: https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/{stable|extended}/versions ({ versions: [{ version }] })
// Known vulnerabilities come from the NVD cache the Vulnerabilities report already keeps (microsoft:edge_chromium, google:chrome).
// Pure functions; fetching is in functions/browsers.js.
import { cmpVersion, affects } from './cve.js';

export const EDGE_FEED = 'https://edgeupdates.microsoft.com/api/products';
export const CHROME_FEED = ch => `https://versionhistory.googleapis.com/v1/chrome/platforms/win64/channels/${ch}/versions`;
export const EDGE_CPE = 'microsoft:edge_chromium';
export const CHROME_CPE = 'google:chrome';

export const BROWSERS = {
  edge: { name: 'Microsoft Edge', match: /^microsoft edge$/i, cpe: EDGE_CPE, updates: 'Edge updates itself through Microsoft Edge Update, or through your Intune Edge update policy.' },
  chrome: { name: 'Google Chrome', match: /^google chrome$/i, cpe: CHROME_CPE, updates: 'Chrome is in the catalog: publish or auto-publish it from NexpatchOnline, or let Google Update keep it current.' }
};

const isVersion = v => /^\d+(\.\d+){1,3}$/.test(String(v || ''));
const newest = list => list.filter(isVersion).sort((a, b) => cmpVersion(b, a))[0] || '';
export const major = v => parseInt(String(v || ''), 10) || 0;

// Edge feed -> { stable, extended }: newest Windows x64 version of each channel ('Extended Stable' only if Microsoft lists it).
export function edgeReleases(products) {
  const pick = re => {
    const p = (Array.isArray(products) ? products : []).find(x => re.test(String(x?.Product || '')));
    const rel = (p?.Releases || []).filter(r => /^windows$/i.test(r.Platform) && /^x64$/i.test(r.Architecture) && isVersion(r.ProductVersion));
    const v = newest(rel.map(r => r.ProductVersion));
    if (!v) return null;
    const r = rel.find(x => x.ProductVersion === v);
    return { version: v, publishedAt: r?.PublishedTime || null };
  };
  return { stable: pick(/^stable$/i), extended: pick(/^extended ?stable$/i) };
}
// Chrome feed -> newest version (the feed can contain duplicates and "unknown_version").
export const chromeLatest = json => { const v = newest((json?.versions || []).map(x => x?.version)); return v ? { version: v, publishedAt: null } : null; };

// Where an installed version stands against the channel's newest release.
export function classify(version, rel) {
  const s = rel?.stable?.version, e = rel?.extended?.version;
  if (!isVersion(version) || !s) return { status: 'unknown', label: 'Can’t tell', behindMajors: null };
  if (cmpVersion(version, s) >= 0) return { status: 'current', label: 'Current', behindMajors: 0 };
  if (e && major(version) === major(e) && cmpVersion(version, e) >= 0) return { status: 'current', label: 'Current (Extended Stable)', behindMajors: 0 };
  const behind = major(s) - major(version);
  if (behind <= 0 || (e && major(version) === major(e))) return { status: 'update', label: 'Security update missing', behindMajors: 0 };
  if (behind === 1) return { status: 'behind', label: '1 version behind', behindMajors: 1 };
  return { status: 'outdated', label: `${behind} versions behind`, behindMajors: behind };
}

// The report for one company. inventory: [{displayName, version, deviceCount}]; releases: {edge:{stable,extended}, chrome:{stable,extended}};
// caches: Map(cpe -> {cves, fetchedAt}) from the NVD cache.
export function browserReport({ inventory, releases, caches = new Map() }) {
  const out = {};
  for (const [key, b] of Object.entries(BROWSERS)) {
    const byVersion = new Map();
    for (const r of inventory || []) {
      if (!b.match.test(String(r.displayName || '').trim())) continue;
      const v = String(r.version || '').trim() || '(unknown)';
      byVersion.set(v, (byVersion.get(v) || 0) + (Number(r.deviceCount) || 0));
    }
    const rel = releases?.[key] || {};
    const cache = caches.get(b.cpe);
    const versions = [...byVersion.entries()].map(([version, devices]) => {
      const c = classify(version, rel);
      const hits = cache && isVersion(version) ? cache.cves.filter(x => affects(x, version)) : null;
      return { version, devices, ...c, cves: hits ? hits.length : null, knownExploited: hits ? hits.filter(x => x.kev).length : null,
        critical: hits ? hits.filter(x => x.sev === 'CRITICAL').length : null,
        topCves: hits ? hits.sort((x, y) => (y.kev ? 1 : 0) - (x.kev ? 1 : 0) || (y.score ?? 0) - (x.score ?? 0)).slice(0, 5).map(x => ({ id: x.id, sev: x.sev, kev: !!x.kev })) : [] };
    }).sort((x, y) => cmpVersion(y.version, x.version));
    const devices = versions.reduce((n, v) => n + v.devices, 0);
    const current = versions.filter(v => v.status === 'current').reduce((n, v) => n + v.devices, 0);
    const exposed = versions.filter(v => v.cves).reduce((n, v) => n + v.devices, 0);
    out[key] = {
      name: b.name, updates: b.updates, latest: rel.stable || null, extended: rel.extended || null,
      devices, current, percentCurrent: devices ? Math.round(100 * current / devices) : null,
      behind: devices - current, exposedDevices: cache ? exposed : null,
      knownExploitedDevices: cache ? versions.filter(v => v.knownExploited).reduce((n, v) => n + v.devices, 0) : null,
      cveDataAsOf: cache?.fetchedAt || null, versions
    };
  }
  return out;
}
