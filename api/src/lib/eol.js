// Unsupported (end-of-life) software: installed apps whose version no longer gets security fixes.
// Source: endoflife.date (https://endoflife.date), product names checked against its repository. A finding is made
// only when the installed version maps to a release cycle that endoflife.date lists, so nothing is guessed.
// Pure: functions/eol.js fetches the data and the inventory.

const majorMinor = v => { const m = String(v || '').match(/^(\d+)\.(\d+)/); return m ? `${Number(m[1])}.${Number(m[2])}` : ''; };
const major = v => { const m = String(v || '').match(/^(\d+)/); return m ? String(Number(m[1])) : ''; };

// product: endoflife.date product. match: the name in Installed apps. cycle(name, version): the release cycle.
export const RULES = [
  { product: 'python', label: 'Python', match: /^Python (\d+)\.(\d+)\.\d+/i, cycle: n => { const m = n.match(/^Python (\d+)\.(\d+)/i); return `${m[1]}.${m[2]}`; } },
  { product: 'nodejs', label: 'Node.js', match: /^Node\.js\b/i, cycle: (_n, v) => major(v) },
  { product: 'oracle-jdk', label: 'Oracle Java', match: /^Java(?:\(TM\))?(?: SE (?:Development Kit|Runtime Environment))? (\d+)/i, cycle: n => n.match(/^Java(?:\(TM\))?(?: SE (?:Development Kit|Runtime Environment))? (\d+)/i)[1] },
  { product: 'eclipse-temurin', label: 'Eclipse Temurin Java', match: /^Eclipse Temurin (?:JDK|JRE) with Hotspot (\d+)/i, cycle: n => n.match(/Hotspot (\d+)/i)[1] },
  { product: 'amazon-corretto', label: 'Amazon Corretto Java', match: /^Amazon Corretto (\d+)/i, cycle: n => n.match(/^Amazon Corretto (\d+)/i)[1] },
  { product: 'azul-zulu', label: 'Azul Zulu Java', match: /^(?:Azul )?Zulu\b/i, cycle: (_n, v) => major(v) },
  { product: 'microsoft-build-of-openjdk', label: 'Microsoft Build of OpenJDK', match: /^Microsoft Build of OpenJDK with Hotspot (\d+)/i, cycle: n => n.match(/Hotspot (\d+)/i)[1] },
  { product: 'dotnet', label: '.NET', match: /^Microsoft (?:\.NET(?: Core)? (?:Runtime|SDK)|Windows Desktop Runtime|ASP\.NET Core)[\s-]+(\d+)\.(\d+)/i,
    cycle: n => { const m = n.match(/[\s-](\d+)\.(\d+)/); return Number(m[1]) >= 5 ? m[1] : `${m[1]}.${m[2]}`; } },
  { product: 'powershell', label: 'PowerShell', match: /^PowerShell \d+(?:-x64|-x86|-arm64)?$/i, cycle: (_n, v) => majorMinor(v) },
  { product: 'office', label: 'Microsoft Office', match: /^Microsoft Office (?:Professional Plus|Professional|Standard|Home and Business|Home and Student) (2010|2013|2016|2019|2021|2024)\b/i,
    cycle: n => n.match(/(2010|2013|2016|2019|2021|2024)/)[1] },
  { product: 'visual-studio', label: 'Visual Studio', match: /^Visual Studio (?:Community|Professional|Enterprise|Build Tools) (2017|2019|2022|2026)\b/i, cycle: (_n, v) => majorMinor(v) },
  { product: 'mssqlserver', label: 'Microsoft SQL Server', match: /^Microsoft SQL Server (2012|2014|2016|2017|2019|2022)\b(?!.*(?:Management Studio|Setup|Native Client|ODBC|OLE DB|Compact|T-SQL|Policies|Shared Management|Language))/i,
    cycle: (_n, v) => (major(v) ? `${major(v)}.0` : ''), prefix: true },
  { product: 'postgresql', label: 'PostgreSQL', match: /^PostgreSQL (\d+)\b/i, cycle: n => n.match(/^PostgreSQL (\d+)/i)[1] },
  { product: 'mysql', label: 'MySQL Server', match: /^MySQL Server (\d+\.\d+)/i, cycle: n => n.match(/^MySQL Server (\d+\.\d+)/i)[1] },
  { product: 'libreoffice', label: 'LibreOffice', match: /^LibreOffice \d/i, cycle: (_n, v) => majorMinor(v) },
  { product: 'notepad-plus-plus', label: 'Notepad++', match: /^Notepad\+\+/i, cycle: (_n, v) => majorMinor(v) },
  { product: 'tomcat', label: 'Apache Tomcat', match: /^Apache Tomcat (\d+\.\d+)/i, cycle: n => n.match(/^Apache Tomcat (\d+\.\d+)/i)[1] },
  { product: 'git', label: 'Git', match: /^Git(?: version [\d.]+)?$/i, cycle: (_n, v) => majorMinor(v) }
];
export const PRODUCTS = [...new Set(RULES.map(r => r.product))];

// Software that is past its end of life and not tracked by endoflife.date. Dates are the vendors' own announcements.
export const LEGACY = [
  { match: /^Adobe Flash Player\b/i, label: 'Adobe Flash Player', eol: '2020-12-31', note: 'Adobe ended Flash Player on 31 December 2020 and blocks it from running.' },
  { match: /^Microsoft Silverlight\b/i, label: 'Microsoft Silverlight', eol: '2021-10-12', note: 'Microsoft ended Silverlight support on 12 October 2021.' }
];

// endoflife.date's eol value: a date, true (ended, date unknown) or false (still supported).
const eolDate = c => (typeof c.eol === 'string' && /^\d{4}-\d{2}-\d{2}/.test(c.eol) ? c.eol.slice(0, 10) : null);
const ended = (c, now) => c.eol === true || (eolDate(c) && Date.parse(eolDate(c)) <= now);

// inventory: [{ displayName, version, deviceCount }]. cycles: Map(product -> [{ cycle, eol, latest }]).
// Returns findings grouped by product and release, with the most devices any one matching row reported.
export function eolFindings({ inventory = [], cycles = new Map(), now = Date.now(), soonDays = 90 }) {
  const groups = new Map();
  const add = (key, base, row) => {
    const g = groups.get(key) || { ...base, apps: new Set(), versions: new Set(), devices: 0 };
    g.apps.add(row.displayName); if (row.version) g.versions.add(row.version);
    g.devices = Math.max(g.devices, Number(row.deviceCount) || 0);
    groups.set(key, g);
  };
  for (const row of inventory) {
    const name = String(row.displayName || '').trim();
    if (!name) continue;
    const legacy = LEGACY.find(l => l.match.test(name));
    if (legacy) { add(`legacy|${legacy.label}`, { product: '', label: legacy.label, cycle: '', eol: legacy.eol, status: 'eol', note: legacy.note, supported: null }, row); continue; }
    const rule = RULES.find(r => r.match.test(name));
    if (!rule) continue;
    const list = cycles.get(rule.product);
    if (!Array.isArray(list) || !list.length) continue;
    let want; try { want = rule.cycle(name, String(row.version || '')); } catch { want = ''; }
    if (!want) continue;
    // SQL Server has several cycles per version (service packs): use the one supported longest.
    const hits = rule.prefix ? list.filter(c => String(c.cycle) === want || String(c.cycle).startsWith(want + '-')) : list.filter(c => String(c.cycle) === want);
    if (!hits.length) continue;
    const until = c => (c.eol === false ? Infinity : eolDate(c) ? Date.parse(eolDate(c)) : 0);
    const best = hits.reduce((a, b) => (until(b) > until(a) ? b : a));
    const isEnded = ended(best, now);
    const soon = !isEnded && eolDate(best) && Date.parse(eolDate(best)) - now <= soonDays * 864e5;
    if (!isEnded && !soon) continue;
    const newest = list.filter(c => !ended(c, now)).sort((a, b) => String(b.releaseDate || '').localeCompare(String(a.releaseDate || '')))[0];
    add(`${rule.product}|${best.cycle}`, { product: rule.product, label: rule.label, cycle: String(best.cycle), eol: eolDate(best), status: isEnded ? 'eol' : 'soon',
      note: '', supported: newest ? String(newest.cycle) : null }, row);
  }
  const out = [...groups.values()].map(g => ({ ...g, apps: [...g.apps].sort(), versions: [...g.versions].sort() }));
  return out.sort((a, b) => (a.status === b.status ? 0 : a.status === 'eol' ? -1 : 1) || b.devices - a.devices || a.label.localeCompare(b.label));
}
