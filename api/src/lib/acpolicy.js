// App Control policy XML: read a deployed policy, build a supplemental policy, merge rules into an existing one,
// and keep every policy within the size Intune accepts. Pure functions, no storage or network.
import { randomUUID } from 'node:crypto';

export const MAX_POLICY_BYTES = 799 * 1024;   // Intune's App Control setting must stay under 800 KB
export const policyBytes = xml => Buffer.byteLength(String(xml || ''), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const unesc = s => String(s ?? '').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const GUID = /^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i;
export const braceGuid = g => `{${String(g).replace(/[{}]/g, '').toUpperCase()}}`;
const tag = (xml, name) => { const m = new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`).exec(xml); return m ? unesc(m[1]) : ''; };
const attr = (el, name) => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(el); return m ? unesc(m[1]) : ''; };

// What a deployed policy is, read from its XML.
export function parsePolicy(xml) {
  const x = String(xml || '');
  const root = /<SiPolicy\b[^>]*>/.exec(x)?.[0] || '';
  const typeAttr = attr(root, 'PolicyType');
  const policyId = tag(x, 'PolicyID'), basePolicyId = tag(x, 'BasePolicyID');
  const type = /supplemental/i.test(typeAttr) || (basePolicyId && policyId && basePolicyId.toUpperCase() !== policyId.toUpperCase()) ? 'supplemental' : 'base';
  const nameSetting = /<Setting\b[^>]*ValueName="Name"[^>]*>\s*<Value>\s*<String>([^<]*)<\/String>/.exec(x);
  const options = [...x.matchAll(/<Option>([^<]+)<\/Option>/g)].map(m => m[1].trim());
  return {
    valid: !!root, type, policyId, basePolicyId, version: tag(x, 'VersionEx'), name: nameSetting ? unesc(nameSetting[1]) : '',
    mode: options.includes('Enabled:Audit Mode') ? 'audit' : 'enforce', options, bytes: policyBytes(x),
    counts: { allow: (x.match(/<Allow\b/g) || []).length, deny: (x.match(/<Deny\b/g) || []).length, signers: (x.match(/<Signer\b/g) || []).length }
  };
}

// Raises the last part of VersionEx (Windows only applies a policy whose version goes up).
export function bumpVersion(v) {
  const p = String(v || '10.0.0.0').split('.').map(n => Number(n) || 0);
  while (p.length < 4) p.push(0);
  p[3]++; if (p[3] > 65535) { p[3] = 0; p[2]++; }
  return p.slice(0, 4).join('.');
}

// Checks rules from the wizard. Kinds: publisher (signer from an App Control event), hash (one exact file), path (a folder).
export function cleanRules(list) {
  const out = [], errors = [];
  for (const [i, r] of (Array.isArray(list) ? list : []).entries()) {
    const n = i + 1;
    if (r?.kind === 'publisher') {
      const tbs = String(r.issuerTbs || '').toUpperCase();
      if (!/^[0-9A-F]{40,128}$/.test(tbs) || !String(r.publisher || '').trim()) { errors.push(`Rule ${n}: a publisher rule needs the publisher name and the issuer's TBS hash from an App Control event.`); continue; }
      out.push({ kind: 'publisher', publisher: String(r.publisher).trim().slice(0, 400), issuer: String(r.issuer || '').trim().slice(0, 400), issuerTbs: tbs, label: String(r.label || r.publisher).slice(0, 200) });
    } else if (r?.kind === 'hash') {
      const h = String(r.sha256 || '').toUpperCase();
      if (!/^(?:[0-9A-F]{64}|[0-9A-F]{40})$/.test(h)) { errors.push(`Rule ${n}: a file hash must be a SHA-256 hash (64 hexadecimal characters) or SHA-1 (40).`); continue; }
      out.push({ kind: 'hash', sha256: h, label: String(r.label || r.file || 'File').slice(0, 200) });
    } else if (r?.kind === 'path') {
      const p = String(r.path || '').trim();
      if (!/^[A-Za-z]:\\/.test(p) && !/^%[A-Za-z]+%\\/.test(p)) { errors.push(`Rule ${n}: "${p}" isn't an absolute folder path such as C:\\Program Files\\Contoso\\*.`); continue; }
      if (/\\(users|downloads|desktop|temp|appdata)(\\|$)|^%(temp|userprofile|appdata|localappdata)%/i.test(p)) { errors.push(`Rule ${n}: "${p}" is a folder people can write to. Allowing it would let anyone run anything they save there.`); continue; }
      out.push({ kind: 'path', path: p.slice(0, 260), label: String(r.label || p).slice(0, 200) });
    } else errors.push(`Rule ${n}: unknown rule type.`);
  }
  return { rules: out, errors };
}

const ruleKey = r => r.kind === 'publisher' ? `p|${r.issuerTbs}|${r.publisher.toLowerCase()}` : r.kind === 'hash' ? `h|${r.sha256}` : `f|${r.path.toLowerCase()}`;
export function dedupeRules(rules) { const seen = new Set(); return rules.filter(r => { const k = ruleKey(r); if (seen.has(k)) return false; seen.add(k); return true; }); }

// XML pieces for rules. ids() hands out IDs that are not used yet.
function fragments(rules, ids) {
  const fileRules = [], signers = [], allowedSigners = [], fileRefs = [];
  for (const r of rules) {
    if (r.kind === 'publisher') {
      const id = ids('ID_SIGNER_NXP');
      signers.push(`    <Signer ID="${id}" Name="${esc(r.issuer || r.publisher)}">\n      <CertRoot Type="TBS" Value="${r.issuerTbs}" />\n      <CertPublisher Value="${esc(r.publisher)}" />\n    </Signer>`);
      allowedSigners.push(`          <AllowedSigner SignerId="${id}" />`);
    } else {
      const id = ids('ID_ALLOW_NXP');
      fileRules.push(r.kind === 'hash' ? `    <Allow ID="${id}" FriendlyName="${esc(r.label)}" Hash="${r.sha256}" />` : `    <Allow ID="${id}" FriendlyName="${esc(r.label)}" FilePath="${esc(r.path)}" />`);
      fileRefs.push(`          <FileRuleRef RuleID="${id}" />`);
    }
  }
  return { fileRules, signers, allowedSigners, fileRefs };
}
const idMaker = used => prefix => { let n = 1; while (used.has(`${prefix}_${n}`)) n++; const id = `${prefix}_${n}`; used.add(id); return id; };

// A new supplemental policy for the given base policy.
export function buildSupplementalXml({ name, basePolicyId, policyId = null, version = '10.0.0.1', rules }) {
  if (!GUID.test(String(basePolicyId || ''))) throw new Error('Choose the base policy this supplemental policy extends.');
  const list = dedupeRules(rules || []);
  if (!list.length) throw new Error('Add at least one rule: an app you allowed, a file hash or a folder.');
  const f = fragments(list, idMaker(new Set()));
  const pid = braceGuid(policyId || randomUUID());
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<SiPolicy xmlns="urn:schemas-microsoft-com:sipolicy" PolicyType="Supplemental Policy">
  <VersionEx>${version}</VersionEx>
  <PlatformID>{2E07F7E4-194C-4D20-B7C9-6F44A6C5A234}</PlatformID>
  <PolicyID>${pid}</PolicyID>
  <BasePolicyID>${braceGuid(basePolicyId)}</BasePolicyID>
  <Rules>
    <Rule><Option>Enabled:Unsigned System Integrity Policy</Option></Rule>
  </Rules>
  <EKUs />
  <FileRules>
${f.fileRules.join('\n')}
  </FileRules>
  <Signers>
${f.signers.join('\n')}
  </Signers>
  <SigningScenarios>
    <SigningScenario Value="131" ID="ID_SIGNINGSCENARIO_NXP_DRIVERS" FriendlyName="Drivers">
      <ProductSigners />
    </SigningScenario>
    <SigningScenario Value="12" ID="ID_SIGNINGSCENARIO_NXP_WINDOWS" FriendlyName="${esc(name || 'Allowed apps')}">
      <ProductSigners>
${f.allowedSigners.length ? `        <AllowedSigners>\n${f.allowedSigners.join('\n')}\n        </AllowedSigners>\n` : ''}${f.fileRefs.length ? `        <FileRulesRef>\n${f.fileRefs.join('\n')}\n        </FileRulesRef>\n` : ''}      </ProductSigners>
    </SigningScenario>
  </SigningScenarios>
  <UpdatePolicySigners />
  <CiSigners />
  <HvciOptions>0</HvciOptions>
  <Settings>
    <Setting Provider="PolicyInfo" Key="Information" ValueName="Name">
      <Value><String>${esc(name || 'NexpatchOnline supplemental policy')}</String></Value>
    </Setting>
    <Setting Provider="PolicyInfo" Key="Information" ValueName="Id">
      <Value><String>${new Date().toISOString().slice(0, 10)}</String></Value>
    </Setting>
  </Settings>
</SiPolicy>
`;
  return { xml, policyId: pid, bytes: policyBytes(xml), added: list.length };
}

// Adds rules to an existing supplemental policy without touching its other content. Rules it already has are
// skipped. Returns the new XML with a higher version, so Windows replaces the old one.
export function mergeIntoPolicy(existingXml, rules) {
  let x = String(existingXml || '');
  const info = parsePolicy(x);
  if (!info.valid) throw new Error('The existing policy\u2019s XML couldn\u2019t be read.');
  if (info.type !== 'supplemental') throw new Error('You can only merge into a supplemental policy. This one is a base policy.');
  const hashes = new Set([...x.matchAll(/\sHash="([0-9A-Fa-f]+)"/g)].map(m => m[1].toUpperCase()));
  const paths = new Set([...x.matchAll(/\sFilePath="([^"]*)"/g)].map(m => unesc(m[1]).toLowerCase()));
  const signers = new Set([...x.matchAll(/<Signer\b[\s\S]*?<\/Signer>/g)].map(m => `${attr(/<CertRoot\b[^>]*>/.exec(m[0])?.[0] || '', 'Value').toUpperCase()}|${attr(/<CertPublisher\b[^>]*>/.exec(m[0])?.[0] || '', 'Value').toLowerCase()}`));
  const todo = [], skipped = [];
  for (const r of dedupeRules(rules || [])) {
    const have = r.kind === 'hash' ? hashes.has(r.sha256) : r.kind === 'path' ? paths.has(r.path.toLowerCase()) : signers.has(`${r.issuerTbs}|${r.publisher.toLowerCase()}`);
    (have ? skipped : todo).push(r);
  }
  if (!todo.length) return { xml: x, added: 0, skipped: skipped.length, bytes: policyBytes(x), version: info.version, unchanged: true };
  const f = fragments(todo, idMaker(new Set([...x.matchAll(/\sID="([^"]+)"/g)].map(m => m[1]))));
  const insert = (section, items, before) => {
    if (!items.length) return;
    const block = items.join('\n');
    if (new RegExp(`<${section}\\s*/>`).test(x)) x = x.replace(new RegExp(`<${section}\\s*/>`), `<${section}>\n${block}\n  </${section}>`);
    else if (x.includes(`</${section}>`)) x = x.replace(`</${section}>`, `${block}\n  </${section}>`);
    else { const at = before.map(b => x.indexOf(b)).find(i => i >= 0); if (at === undefined) throw new Error(`The existing policy has no <${section}> section.`); x = `${x.slice(0, at)}<${section}>\n${block}\n  </${section}>\n  ${x.slice(at)}`; }
  };
  insert('FileRules', f.fileRules, ['<Signers', '<SigningScenarios']);
  insert('Signers', f.signers, ['<SigningScenarios']);
  // References go into the user-mode scenario (Value 12).
  const scen = /<SigningScenario\b(?=[^>]*\sValue="12")[^>]*?(\/>|>[\s\S]*?<\/SigningScenario>)/.exec(x);
  if (!scen) throw new Error('The existing policy has no user-mode signing scenario, so apps can\u2019t be added to it.');
  let s = scen[0];
  if (s.endsWith('/>')) s = s.replace(/\s*\/>$/, '>\n      <ProductSigners />\n    </SigningScenario>');
  if (/<ProductSigners\s*\/>/.test(s)) s = s.replace(/<ProductSigners\s*\/>/, '<ProductSigners>\n      </ProductSigners>');
  if (!/<ProductSigners>/.test(s)) s = s.replace('</SigningScenario>', '  <ProductSigners>\n      </ProductSigners>\n    </SigningScenario>');
  const addList = (outer, items) => {
    if (!items.length) return;
    const block = items.join('\n');
    if (new RegExp(`<${outer}\\s*/>`).test(s)) s = s.replace(new RegExp(`<${outer}\\s*/>`), `<${outer}>\n${block}\n        </${outer}>`);
    else if (s.includes(`</${outer}>`)) s = s.replace(`</${outer}>`, `${block}\n        </${outer}>`);
    else s = s.replace('</ProductSigners>', `  <${outer}>\n${block}\n        </${outer}>\n      </ProductSigners>`);
  };
  addList('AllowedSigners', f.allowedSigners);
  addList('FileRulesRef', f.fileRefs);
  x = x.slice(0, scen.index) + s + x.slice(scen.index + scen[0].length);
  const version = bumpVersion(info.version);
  x = x.replace(/<VersionEx>[^<]*<\/VersionEx>/, `<VersionEx>${version}</VersionEx>`);
  return { xml: x, added: todo.length, skipped: skipped.length, bytes: policyBytes(x), version };
}

// The friendly size message used by the wizard and the server.
export function sizeCheck(bytes) {
  const kb = Math.ceil(bytes / 1024);
  return { bytes, kb, limitKb: 799, ok: bytes <= MAX_POLICY_BYTES,
    message: bytes <= MAX_POLICY_BYTES ? `${kb} KB of 799 KB` : `The policy would be ${kb} KB. Intune accepts up to 799 KB, so remove some rules or put them in a second supplemental policy.` };
}
