import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { signatureCertificates, publisherRule, tbsHash } from '../src/lib/pesig.js';
import { rulesFor } from '../src/lib/agentrules.js';
import { authenticodeHash } from '../src/lib/peauth.js';
import { buildSupplementalXml, cleanRules } from '../src/lib/acpolicy.js';

// A real PKCS#7 signature made with openssl (root CA -> "Contoso Test Code Signing CA 01" (sha384) -> code-signing
// leaf "NexpatchOnline Test"), placed in the certificate table of a small PE file like a signing tool would.
const p7 = readFileSync(new URL('./fixtures/sig/signature.p7', import.meta.url));
const expectedTbs = readFileSync(new URL('./fixtures/sig/issuer-tbs-sha384.txt', import.meta.url), 'utf8').trim();
function signedPe() {
  const peOff = 0x80, opt = peOff + 24, body = 1024, pe = Buffer.alloc(opt + 240 + body, 0x22);
  pe.writeUInt16LE(0x5A4D, 0); pe.writeUInt32LE(peOff, 0x3C); pe.writeUInt32LE(0x00004550, peOff); pe.writeUInt16LE(0x20B, opt); pe.writeUInt32LE(16, opt + 108); pe.fill(0, opt + 112, opt + 112 + 128);
  const len = 8 + p7.length, padded = len + ((8 - (len % 8)) % 8), win = Buffer.alloc(padded);
  win.writeUInt32LE(len, 0); win.writeUInt16LE(0x0200, 4); win.writeUInt16LE(0x0002, 6); p7.copy(win, 8);
  const out = Buffer.concat([pe, win]); out.writeUInt32LE(pe.length, opt + 112 + 32); out.writeUInt32LE(padded, opt + 116 + 32);
  return { unsigned: pe, signed: out };
}

test('certificates come out of the PE signature, and the publisher rule matches openssl', () => {
  const { signed, unsigned } = signedPe();
  assert.equal(signatureCertificates(unsigned).length, 0);
  assert.equal(signatureCertificates(signed).length, 3);
  const r = publisherRule(signed);
  assert.equal(r.publisher, 'NexpatchOnline Test');
  assert.equal(r.issuer, 'Contoso Test Code Signing CA 01');
  assert.equal(r.issuerTbs, expectedTbs, 'TBS hash uses the issuer certificate’s own signature algorithm (SHA-384 here)');
  assert.equal(r.issuerTbs.length, 96);
  assert.equal(publisherRule(unsigned), null);
  assert.equal(authenticodeHash(signed), authenticodeHash(unsigned), 'signing doesn’t change the Authenticode hash');
});

test('a signed agent also gets a publisher rule; an unsigned one keeps hash and folder rules only', () => {
  const { signed, unsigned } = signedPe();
  assert.deepEqual(rulesFor(unsigned, '1.0.0').map(r => r.kind), ['hash', 'hash', 'path']);
  const rules = rulesFor(signed, '1.3.0');
  assert.deepEqual(rules.map(r => r.kind), ['hash', 'hash', 'path', 'publisher']);
  assert.deepEqual(cleanRules(rules).errors, []);
  const xml = buildSupplementalXml({ name: 'x', basePolicyId: '{11111111-2222-3333-4444-555555555555}', rules }).xml;
  assert.match(xml, new RegExp(`<CertRoot Type="TBS" Value="${expectedTbs}" />`));
  assert.match(xml, /<CertPublisher Value="NexpatchOnline Test" \/>/);
  assert.match(xml, /<AllowedSigner SignerId="ID_SIGNER_/);
});

test('TBS hash of a certificate', () => {
  assert.throws(() => tbsHash(Buffer.from([0x30, 0x03, 0x02, 0x01, 0x00])), /./);
});
