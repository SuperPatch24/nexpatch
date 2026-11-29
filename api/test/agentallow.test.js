import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { authenticodeHash, authenticodeHashes, peLayout } from '../src/lib/peauth.js';
import { rulesFor, allowsAgent, AGENT_PATH, suppName } from '../src/lib/agentrules.js';
import { buildSupplementalXml, mergeIntoPolicy, cleanRules, parsePolicy } from '../src/lib/acpolicy.js';
import { AGENT_RELEASE } from '../src/lib/agentrelease.js';

// A minimal PE32+ file: MZ header, PE header, optional header with 16 data directories, then some "section" bytes.
function fakePe({ certSize = 0 } = {}) {
  const peOff = 0x80, opt = peOff + 24, body = 512, buf = Buffer.alloc(opt + 240 + body + certSize, 0x11);
  buf.writeUInt16LE(0x5A4D, 0); buf.writeUInt32LE(peOff, 0x3C); buf.writeUInt32LE(0x00004550, peOff);
  buf.writeUInt16LE(0x20B, opt); buf.writeUInt32LE(0xAABBCCDD, opt + 64); buf.writeUInt32LE(16, opt + 108);
  for (let i = 0; i < 16; i++) { buf.writeUInt32LE(0, opt + 112 + i * 8); buf.writeUInt32LE(0, opt + 116 + i * 8); }
  if (certSize) { buf.writeUInt32LE(buf.length - certSize, opt + 112 + 32); buf.writeUInt32LE(certSize, opt + 116 + 32); buf.fill(0x77, buf.length - certSize); }
  return buf;
}

test('Authenticode hash skips the checksum, the certificate entry and the signature, and nothing else', () => {
  const a = fakePe(), l = peLayout(a);
  assert.equal(l.checksum, 0x80 + 24 + 64); assert.equal(l.certEntry, 0x80 + 24 + 112 + 32);
  const base = authenticodeHash(a);
  const expected = createHash('sha256').update(Buffer.concat([a.subarray(0, l.checksum), a.subarray(l.checksum + 4, l.certEntry), a.subarray(l.certEntry + 8)])).digest('hex').toUpperCase();
  assert.equal(base, expected);
  const b = Buffer.from(a); b.writeUInt32LE(0x12345678, l.checksum); assert.equal(authenticodeHash(b), base, 'checksum ignored');
  const c = Buffer.from(a); c[a.length - 1] ^= 1; assert.notEqual(authenticodeHash(c), base, 'content counts');
  // Signing appends a certificate table and fills in the entry: the hash stays the same.
  const signed = fakePe({ certSize: 64 }); assert.equal(authenticodeHash(signed), base);
  assert.match(authenticodeHashes(a).sha1, /^[0-9A-F]{40}$/);
  assert.throws(() => authenticodeHash(Buffer.from('not a program')), /Not a Windows program/);
});

const exe = readFileSync(new URL('../assets/agent/nexpatch-agent.exe', import.meta.url));
const rules = rulesFor(exe, AGENT_RELEASE.version);

test('agent rules: Authenticode SHA-256 and SHA-1 of the shipped agent, plus its Program Files folder', () => {
  assert.equal(rules.length, 3);
  assert.equal(rules[0].sha256.length, 64); assert.equal(rules[1].sha256.length, 40);
  assert.notEqual(rules[0].sha256, AGENT_RELEASE.sha256.toUpperCase(), 'not the plain file hash');
  assert.equal(rules[2].path, AGENT_PATH);
  assert.deepEqual(cleanRules(rules).errors, [], 'the rule checker accepts them');
  assert.equal(suppName('Contoso base'), 'NexpatchOnline Agent allow (Contoso base)');
});

test('agent allow policy XML, coverage check, and a new agent version merged in', () => {
  const s = buildSupplementalXml({ name: suppName('Contoso base'), basePolicyId: '{11111111-2222-3333-4444-555555555555}', rules });
  assert.ok(allowsAgent(s.xml, rules));
  assert.ok(s.xml.includes(`Hash="${rules[0].sha256}"`) && s.xml.includes(`Hash="${rules[1].sha256}"`));
  assert.ok(s.xml.includes('FilePath="%OSDRIVE%\\Program Files\\NexpatchOnline\\Agent\\*"'));
  assert.equal((s.xml.match(/<FileRuleRef /g) || []).length, 3);
  assert.equal(parsePolicy(s.xml).type, 'supplemental');
  assert.equal(allowsAgent('<SiPolicy></SiPolicy>', rules), false);
  // Next release: different bytes -> different hashes; merging adds the two hashes and keeps the folder rule once.
  const next = Buffer.from(exe); next[next.length - 1] ^= 0xFF;
  const rules2 = rulesFor(next, '9.9.9');
  assert.equal(allowsAgent(s.xml, rules2), false);
  const m = mergeIntoPolicy(s.xml, rules2);
  assert.equal(m.added, 2); assert.equal(m.skipped, 1);
  assert.ok(allowsAgent(m.xml, rules2) && allowsAgent(m.xml, rules));
  assert.equal(parsePolicy(m.xml).version, '10.0.0.2');
});
