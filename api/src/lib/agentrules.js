// Pure helpers for the agent's App Control allow rules (no Microsoft Graph), so they are easy to test.
import { authenticodeHashes } from './peauth.js';
import { publisherRule } from './pesig.js';

export const AGENT_SUPP_PREFIX = 'NexpatchOnline Agent allow';
export const AGENT_PATH = '%OSDRIVE%\\Program Files\\NexpatchOnline\\Agent\\*';
export const suppName = baseName => `${AGENT_SUPP_PREFIX} (${String(baseName || 'base policy').slice(0, 80)})`;

export function rulesFor(exe, version) {
  const h = authenticodeHashes(exe);
  return [
    { kind: 'hash', sha256: h.sha256, label: `NexpatchOnline Agent ${version}` },
    { kind: 'hash', sha256: h.sha1, label: `NexpatchOnline Agent ${version} (SHA-1)` },
    { kind: 'path', path: AGENT_PATH, label: 'NexpatchOnline Agent folder' },
    // When the agent is signed: allow its publisher, which keeps working for every future version signed the same way.
    ...signerRule(exe)
  ];
}
function signerRule(exe) {
  let p; try { p = publisherRule(exe); } catch { return []; }   // unsigned or unreadable: hash and folder rules still apply
  return p && p.publisher ? [{ kind: 'publisher', publisher: p.publisher, issuer: p.issuer, issuerTbs: p.issuerTbs, label: `NexpatchOnline Agent publisher (${p.publisher})` }] : [];
}
// True when the XML already allows this agent release: its SHA-256 hash rule is there (the folder rule alone
// doesn't cover the installer Intune runs from its cache).
export function allowsAgent(xml, rules) {
  const hashes = new Set([...String(xml || '').matchAll(/\sHash="([0-9A-Fa-f]+)"/g)].map(m => m[1].toUpperCase()));
  return rules.filter(r => r.kind === 'hash').every(r => hashes.has(r.sha256));
}

