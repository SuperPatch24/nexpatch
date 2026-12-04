// Manual apps: business apps that aren't in the verified sources (WinGet / Microsoft Store), so they have to be
// packaged by hand. The list grows from three places: a starter list of well-known business apps (below), apps seen
// on customers' devices that match nothing in the catalog, and apps a platform admin adds. A daily job checks each
// one: is the vendor site reachable, is there a newer version (where the vendor publishes one), and has the app
// appeared in the verified sources since (then it is marked "now available" and can go into the catalog the normal way).
// Pure functions here; the job and routes are in functions/manualapps.js.
// Nothing here invents an ID or a download link: vendor sites in the starter list are the vendors' home pages, and
// download pages, version sources and IDs are only ever filled in from a check that just ran or by an admin.
import { safeFeedUrl } from './versionwatch.js';
import { norm, similarity } from './appfinder.js';

export const CATEGORIES = ['Security and VPN', 'Remote support', 'Engineering and design', 'Research and statistics',
  'Business and finance', 'Documents and PDF', 'Communication', 'Devices and drivers', 'Printing', 'Education', 'Other'];
export const LICENSES = { free: 'Free download', commercial: 'Commercial licence', portal: 'Vendor portal sign-in' };
export const STATUSES = { manual: 'Manual packaging', covered: 'Now in verified sources', ignored: 'Ignored' };
export const ORIGINS = { starter: 'Starter list', devices: 'Seen on customer devices', admin: 'Added by an admin' };

// Starter list: [name, vendor, vendor home page, category, licence]. Home pages only; the daily check confirms each loads.
const S = (name, vendor, homepage, category, license) => ({ name, vendor, homepage, category, license });
export const STARTER = [
  S('Cisco Secure Client', 'Cisco', 'https://www.cisco.com/', 'Security and VPN', 'portal'),
  S('GlobalProtect', 'Palo Alto Networks', 'https://www.paloaltonetworks.com/', 'Security and VPN', 'portal'),
  S('FortiClient', 'Fortinet', 'https://www.fortinet.com/', 'Security and VPN', 'free'),
  S('Zscaler Client Connector', 'Zscaler', 'https://www.zscaler.com/', 'Security and VPN', 'portal'),
  S('Netskope Client', 'Netskope', 'https://www.netskope.com/', 'Security and VPN', 'portal'),
  S('Ivanti Secure Access Client', 'Ivanti', 'https://www.ivanti.com/', 'Security and VPN', 'portal'),
  S('Check Point Endpoint Security', 'Check Point', 'https://www.checkpoint.com/', 'Security and VPN', 'portal'),
  S('SonicWall NetExtender', 'SonicWall', 'https://www.sonicwall.com/', 'Security and VPN', 'free'),
  S('WatchGuard Mobile VPN with SSL', 'WatchGuard', 'https://www.watchguard.com/', 'Security and VPN', 'free'),
  S('CrowdStrike Falcon Sensor', 'CrowdStrike', 'https://www.crowdstrike.com/', 'Security and VPN', 'portal'),
  S('SentinelOne Agent', 'SentinelOne', 'https://www.sentinelone.com/', 'Security and VPN', 'portal'),
  S('Sophos Endpoint Agent', 'Sophos', 'https://www.sophos.com/', 'Security and VPN', 'portal'),
  S('Trend Micro Apex One Security Agent', 'Trend Micro', 'https://www.trendmicro.com/', 'Security and VPN', 'portal'),
  S('ESET Endpoint Security', 'ESET', 'https://www.eset.com/', 'Security and VPN', 'commercial'),
  S('Bitdefender Endpoint Security Tools', 'Bitdefender', 'https://www.bitdefender.com/', 'Security and VPN', 'portal'),
  S('Duo Device Health', 'Cisco Duo', 'https://duo.com/', 'Security and VPN', 'free'),
  S('Okta Verify', 'Okta', 'https://www.okta.com/', 'Security and VPN', 'free'),
  S('BeyondTrust Remote Support', 'BeyondTrust', 'https://www.beyondtrust.com/', 'Remote support', 'portal'),
  S('ScreenConnect Client', 'ConnectWise', 'https://www.screenconnect.com/', 'Remote support', 'portal'),
  S('Splashtop Business', 'Splashtop', 'https://www.splashtop.com/', 'Remote support', 'commercial'),
  S('Citrix Workspace', 'Citrix', 'https://www.citrix.com/', 'Remote support', 'free'),
  S('Omnissa Horizon Client', 'Omnissa', 'https://www.omnissa.com/', 'Remote support', 'free'),
  S('SAP GUI for Windows', 'SAP', 'https://www.sap.com/', 'Business and finance', 'portal'),
  S('Java SE Development Kit', 'Oracle', 'https://www.oracle.com/java/', 'Engineering and design', 'commercial'),
  S('AutoCAD', 'Autodesk', 'https://www.autodesk.com/', 'Engineering and design', 'commercial'),
  S('Revit', 'Autodesk', 'https://www.autodesk.com/', 'Engineering and design', 'commercial'),
  S('DWG TrueView', 'Autodesk', 'https://www.autodesk.com/', 'Engineering and design', 'free'),
  S('MicroStation', 'Bentley Systems', 'https://www.bentley.com/', 'Engineering and design', 'commercial'),
  S('ArcGIS Pro', 'Esri', 'https://www.esri.com/', 'Engineering and design', 'commercial'),
  S('eDrawings Viewer', 'Dassault Systèmes SOLIDWORKS', 'https://www.solidworks.com/', 'Engineering and design', 'free'),
  S('Creo View', 'PTC', 'https://www.ptc.com/', 'Engineering and design', 'free'),
  S('SketchUp', 'Trimble', 'https://www.sketchup.com/', 'Engineering and design', 'commercial'),
  S('MATLAB', 'MathWorks', 'https://www.mathworks.com/', 'Research and statistics', 'commercial'),
  S('SPSS Statistics', 'IBM', 'https://www.ibm.com/', 'Research and statistics', 'commercial'),
  S('Stata', 'StataCorp', 'https://www.stata.com/', 'Research and statistics', 'commercial'),
  S('Minitab Statistical Software', 'Minitab', 'https://www.minitab.com/', 'Research and statistics', 'commercial'),
  S('NVivo', 'Lumivero', 'https://lumivero.com/', 'Research and statistics', 'commercial'),
  S('ATLAS.ti', 'ATLAS.ti', 'https://atlasti.com/', 'Research and statistics', 'commercial'),
  S('EndNote', 'Clarivate', 'https://endnote.com/', 'Research and statistics', 'commercial'),
  S('Mendeley Reference Manager', 'Elsevier', 'https://www.mendeley.com/', 'Research and statistics', 'free'),
  S('Tableau Desktop', 'Tableau', 'https://www.tableau.com/', 'Business and finance', 'commercial'),
  S('QuickBooks Desktop', 'Intuit', 'https://quickbooks.intuit.com/', 'Business and finance', 'commercial'),
  S('Sage 50 Accounting', 'Sage', 'https://www.sage.com/', 'Business and finance', 'commercial'),
  S('FileMaker Pro', 'Claris', 'https://www.claris.com/', 'Business and finance', 'commercial'),
  S('Bluebeam Revu', 'Bluebeam', 'https://www.bluebeam.com/', 'Documents and PDF', 'commercial'),
  S('Foxit PDF Editor', 'Foxit', 'https://www.foxit.com/', 'Documents and PDF', 'commercial'),
  S('Nitro PDF Pro', 'Nitro', 'https://www.gonitro.com/', 'Documents and PDF', 'commercial'),
  S('Snagit', 'TechSmith', 'https://www.techsmith.com/', 'Documents and PDF', 'commercial'),
  S('Camtasia', 'TechSmith', 'https://www.techsmith.com/', 'Documents and PDF', 'commercial'),
  S('Dragon Professional', 'Nuance', 'https://www.nuance.com/', 'Documents and PDF', 'commercial'),
  S('CorelDRAW Graphics Suite', 'Corel', 'https://www.coreldraw.com/', 'Engineering and design', 'commercial'),
  S('Affinity', 'Serif', 'https://affinity.serif.com/', 'Engineering and design', 'commercial'),
  S('Egnyte Desktop App', 'Egnyte', 'https://www.egnyte.com/', 'Business and finance', 'free'),
  S('Box Drive', 'Box', 'https://www.box.com/', 'Business and finance', 'free'),
  S('Avaya Workplace', 'Avaya', 'https://www.avaya.com/', 'Communication', 'portal'),
  S('RingCentral', 'RingCentral', 'https://www.ringcentral.com/', 'Communication', 'free'),
  S('8x8 Work', '8x8', 'https://www.8x8.com/', 'Communication', 'free'),
  S('Genesys Cloud', 'Genesys', 'https://www.genesys.com/', 'Communication', 'portal'),
  S('GoTo', 'GoTo', 'https://www.goto.com/', 'Communication', 'free'),
  S('ClickShare', 'Barco', 'https://www.barco.com/', 'Communication', 'free'),
  S('Jabra Direct', 'Jabra', 'https://www.jabra.com/', 'Devices and drivers', 'free'),
  S('Logi Options+', 'Logitech', 'https://www.logitech.com/', 'Devices and drivers', 'free'),
  S('Yealink USB Connect', 'Yealink', 'https://www.yealink.com/', 'Devices and drivers', 'free'),
  S('Wacom Tablet Driver', 'Wacom', 'https://www.wacom.com/', 'Devices and drivers', 'free'),
  S('Dell Command | Update', 'Dell', 'https://www.dell.com/', 'Devices and drivers', 'free'),
  S('HP Support Assistant', 'HP', 'https://www.hp.com/', 'Devices and drivers', 'free'),
  S('Lenovo Commercial Vantage', 'Lenovo', 'https://www.lenovo.com/', 'Devices and drivers', 'free'),
  S('Intel Driver & Support Assistant', 'Intel', 'https://www.intel.com/', 'Devices and drivers', 'free'),
  S('Xerox Global Print Driver', 'Xerox', 'https://www.xerox.com/', 'Printing', 'free'),
  S('PaperCut MF Client', 'PaperCut', 'https://www.papercut.com/', 'Printing', 'commercial'),
  S('SMART Notebook', 'SMART Technologies', 'https://www.smarttech.com/', 'Education', 'commercial'),
  S('ActivInspire', 'Promethean', 'https://www.prometheanworld.com/', 'Education', 'free'),
  S('Safe Exam Browser', 'Safe Exam Browser', 'https://safeexambrowser.org/', 'Education', 'free')
];

export const manualId = name => 'm-' + norm(baseName(name)).replace(/ /g, '-').slice(0, 80);

// "Cisco Secure Client - AnyConnect VPN 5.1.2.42 (x64)" -> "Cisco Secure Client - AnyConnect VPN": versions, architectures
// and edition years are dropped, so every version of an app lands on one row.
export function baseName(name) {
  return String(name || '')
    .replace(/\((x64|x86|64-bit|32-bit|amd64|arm64)\)/gi, ' ')
    .replace(/\b(x64|x86|64-bit|32-bit|amd64|arm64)\b/gi, ' ')
    .replace(/\bv?\d+(\.\d+)+\b/g, ' ')
    .replace(/\s[-–]\s*$/, '')
    .replace(/\s+/g, ' ').trim();
}

// Inventory lines that are never apps worth packaging: Windows parts, runtimes, updates, drivers bundled by Windows.
const NOISE = [
  /^microsoft (visual c\+\+|\.net|windows|edge|update health|office|365|teams|onedrive|intune|defender|gameinput|web ?view|asp\.net|odbc|ole db|sql server .*(native|odbc|setup|compact|t-sql|lang)|policy platform)/i,
  /^(update for|security update|hotfix|service pack)\b/i, /\bkb\d{6,}\b/i, /^windows (sdk|driver|app certification|pc health|subsystem)/i,
  /^(intel\(r\)|realtek|nvidia (graphics|hd audio|physx|frameview|usbc)|amd (chipset|software|ryzen master))/i,
  /language pack|^vs_|^icecap|^vcpp|redistributable|runtime\b.*\d|^python launcher$/i, /^nexpatchonline/i
];
export const isNoise = (name, publisher = '') => !String(name || '').trim() || NOISE.some(r => r.test(String(name))) || /^CN=/.test(String(publisher));

// Does an inventory line belong to an entry? The entry's name (or match text) must start the line's base name.
export const matchesName = (line, entryName) => { const a = norm(baseName(line)), b = norm(entryName); return !!b && (a === b || a.startsWith(b + ' ')); };
export const inCatalog = (line, catalog) => catalog.some(c => matchesName(line, c.reg || c.name) || matchesName(line, c.name));

// Collects what customers have installed that the catalog doesn't cover.
// inventories: [{ tenantId, rows: [{displayName, publisher, version, deviceCount}] }]
// Returns { updates: {id -> {orgCount, deviceCount, seenVersion}}, fresh: [{id, name, vendor, ...}] }.
export function harvest(inventories, catalog, existing, { maxNew = 150 } = {}) {
  const agg = new Map();
  for (const { tenantId, rows } of inventories) {
    for (const r of rows || []) {
      const name = String(r.displayName || '');
      if ((Number(r.deviceCount) || 0) < 1 || isNoise(name, r.publisher) || inCatalog(name, catalog)) continue;
      const known = existing.find(e => matchesName(name, e.match || e.name));
      const id = known ? known.rowKey : manualId(name);
      if (id.length < 5) continue;
      const a = agg.get(id) || { id, name: known ? known.name : baseName(name), vendor: known ? known.vendor : String(r.publisher || '').slice(0, 120), orgs: new Set(), devices: 0, versions: [], known: !!known };
      a.orgs.add(tenantId); a.devices += Number(r.deviceCount) || 0; if (r.version) a.versions.push(String(r.version));
      agg.set(id, a);
    }
  }
  const updates = {}, fresh = [];
  for (const a of agg.values()) {
    const seenVersion = a.versions.sort((x, y) => cmp(y, x))[0] || '';
    updates[a.id] = { orgCount: a.orgs.size, deviceCount: a.devices, seenVersion };
    if (!a.known) fresh.push({ id: a.id, name: a.name.slice(0, 160), vendor: a.vendor, orgCount: a.orgs.size, deviceCount: a.devices, seenVersion });
  }
  fresh.sort((x, y) => y.orgCount - x.orgCount || y.deviceCount - x.deviceCount);
  return { updates, fresh: fresh.slice(0, maxNew) };
}
function cmp(a, b) {
  const pa = String(a).split(/[.\-+]/).map(n => parseInt(n, 10) || 0), pb = String(b).split(/[.\-+]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d; }
  return 0;
}

// An admin's edit. Only https home/download pages; version sources are GitHub releases, an RSS/Atom feed, or a web page
// plus a pattern that finds the version on it.
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export function cleanManualApp(b = {}) {
  const name = String(b.name || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  if (name.length < 2) return { error: 'Enter the application name.' };
  const url = (v, label) => { if (!v) return ''; const s = safeFeedUrl(v); if (!s) throw new Error(`${label} must be a public https:// address.`); return s; };
  try {
    const v = {
      name, vendor: String(b.vendor || '').trim().slice(0, 120),
      homepage: url(b.homepage, 'The vendor website'), downloadPage: url(b.downloadPage, 'The download page'),
      category: CATEGORIES.includes(b.category) ? b.category : 'Other',
      license: Object.hasOwn(LICENSES, b.license) ? b.license : 'commercial',
      match: String(b.match || '').trim().slice(0, 120),
      notes: String(b.notes || '').trim().slice(0, 1000),
      versionSource: ['github', 'rss', 'page'].includes(b.versionSource) ? b.versionSource : 'none',
      versionRepo: '', versionUrl: '', versionPattern: ''
    };
    if (v.versionSource === 'github') { v.versionRepo = String(b.versionRepo || '').trim(); if (!REPO_RE.test(v.versionRepo)) return { error: 'Enter the GitHub repository as owner/name.' }; }
    if (v.versionSource === 'rss' || v.versionSource === 'page') { v.versionUrl = url(b.versionUrl, 'The version address'); if (!v.versionUrl) return { error: 'Enter the address to check for the version.' }; }
    if (v.versionSource !== 'none' && b.versionPattern) {
      const p = String(b.versionPattern).trim();
      if (p.length > 120 || /\([^)]*[+*][^)]*\)[+*{]/.test(p)) return { error: 'That version pattern is too complex. Keep it short, for example Version (\\d+\\.\\d+\\.\\d+).' };
      try { new RegExp(p); } catch { return { error: 'The version pattern isn’t a valid regular expression.' }; }
      v.versionPattern = p;
    }
    if (v.versionSource === 'page' && !v.versionPattern) return { error: 'A web page needs a version pattern, for example Version (\\d+\\.\\d+(?:\\.\\d+)?).' };
    return { id: manualId(name), value: v };
  } catch (e) { return { error: e.message }; }
}

// Version on a vendor web page: tags removed, first match of the pattern.
export function pageLatest(html, pattern) {
  const text = String(html || '').slice(0, 1_500_000).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ');
  const m = new RegExp(pattern).exec(text);
  if (!m) throw new Error('The version pattern found nothing on that page.');
  return (m[1] || m[0]).replace(/^v/i, '').slice(0, 40);
}

// Has the app appeared in the verified sources? A verified result whose name is a near-exact match and whose
// publisher looks like the vendor. Returns {source, id, name} or null.
export function coveredBy(entry, results) {
  const vend = norm(entry.vendor).split(' ').filter(w => w.length > 2);
  for (const r of results || []) {
    if (r.status !== 'verified') continue;
    if (similarity(entry.match || entry.name, r.name) < 0.9) continue;
    const pub = norm(r.publisher);
    if (vend.length && !vend.some(w => pub.includes(w))) continue;
    return { source: r.source, id: r.id, name: r.name };
  }
  return null;
}

// What the daily job should check next: oldest first, ignored apps skipped.
export function due(rows, { now = Date.now(), limit = 20, field = 'checkedAt', days = 6 } = {}) {
  return rows.filter(r => r.status !== 'ignored' && (!r[field] || now - Date.parse(r[field]) > days * 864e5))
    .sort((a, b) => String(a[field] || '').localeCompare(String(b[field] || ''))).slice(0, limit);
}

export function stats(rows) {
  const live = rows.filter(r => r.status !== 'ignored');
  return {
    total: live.length, manual: live.filter(r => r.status === 'manual').length, covered: live.filter(r => r.status === 'covered').length,
    onDevices: live.filter(r => Number(r.orgCount) > 0).length, packaged: live.filter(r => r.catalogId).length,
    siteProblems: live.filter(r => r.homepageStatus === 'broken').length, ignored: rows.length - live.length
  };
}
