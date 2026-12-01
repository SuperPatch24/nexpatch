// Reads the Authenticode signature of a Windows program and works out the App Control publisher rule for it:
// the signing certificate's common name (CertPublisher) and the TBS hash of the certificate that issued it
// (CertRoot Type="TBS"), as New-CIPolicyRule -Level Publisher does.
import { createHash, X509Certificate } from 'node:crypto';
import { peLayout } from './peauth.js';

// Minimal DER reader: { tag, start (of header), body (start of value), end }.
function tlv(buf, pos) {
  const tag = buf[pos]; let len = buf[pos + 1], p = pos + 2;
  if (len & 0x80) { const n = len & 0x7f; if (n < 1 || n > 4) throw new Error('Bad DER length.'); len = 0; for (let i = 0; i < n; i++) len = len * 256 + buf[p++]; }
  if (p + len > buf.length) throw new Error('DER runs past the end.');
  return { tag, start: pos, body: p, end: p + len };
}
function children(buf, t) { const out = []; for (let p = t.body; p < t.end;) { const c = tlv(buf, p); out.push(c); p = c.end; } return out; }
function oid(buf, t) {
  const b = buf.subarray(t.body, t.end), parts = [Math.floor(b[0] / 40), b[0] % 40]; let v = 0;
  for (let i = 1; i < b.length; i++) { v = v * 128 + (b[i] & 0x7f); if (!(b[i] & 0x80)) { parts.push(v); v = 0; } }
  return parts.join('.');
}

// The certificates in the PKCS#7 SignedData of the PE's certificate table (DER buffers).
export function signatureCertificates(exe) {
  const l = peLayout(exe);
  if (!l.certSize) return [];
  if (l.certSize < 8 || l.certOffset + l.certSize > exe.length) throw new Error('The signature table is damaged.');
  const win = exe.subarray(l.certOffset, l.certOffset + l.certSize);
  const type = win.readUInt16LE(6);
  if (type !== 0x0002) throw new Error('The signature isn’t a PKCS#7 Authenticode signature.');
  const p7 = win.subarray(8, win.readUInt32LE(0));
  const ci = tlv(p7, 0), [ctype, ctx0] = children(p7, ci);
  if (oid(p7, ctype) !== '1.2.840.113549.1.7.2') throw new Error('The signature isn’t PKCS#7 signed data.');
  const sd = tlv(p7, ctx0.body), parts = children(p7, sd);
  const certSet = parts.find(c => c.tag === 0xA0);     // [0] IMPLICIT certificates
  return certSet ? children(p7, certSet).map(c => Buffer.from(p7.subarray(c.start, c.end))) : [];
}

const SIG_HASH = { '1.2.840.113549.1.1.5': 'sha1', '1.2.840.113549.1.1.11': 'sha256', '1.2.840.113549.1.1.12': 'sha384', '1.2.840.113549.1.1.13': 'sha512',
  '1.2.840.10045.4.3.2': 'sha256', '1.2.840.10045.4.3.3': 'sha384', '1.2.840.10045.4.3.4': 'sha512', '1.2.840.10045.4.1': 'sha1' };
// TBS hash of a certificate: its TBSCertificate hashed with the algorithm of its own signature.
export function tbsHash(der) {
  const cert = tlv(der, 0), [tbs, sigAlg] = children(der, cert);
  const alg = SIG_HASH[oid(der, children(der, sigAlg)[0])];
  if (!alg) throw new Error('Unsupported certificate signature algorithm.');
  return createHash(alg).update(der.subarray(tbs.start, tbs.end)).digest('hex').toUpperCase();
}
const cn = name => (/(?:^|\n)CN=([^\n]*)/.exec(String(name || '')) || [])[1] || '';
const CODE_SIGNING = '1.3.6.1.5.5.7.3.3';

// { publisher, issuer, issuerTbs, signer } for the code-signing certificate, or null when the file isn't signed.
export function publisherRule(exe) {
  const ders = signatureCertificates(exe);
  if (!ders.length) return null;
  const certs = ders.map(der => ({ der, x: new X509Certificate(der) }));
  const isIssuerOfAnother = c => certs.some(o => o !== c && o.x.checkIssued(c.x) && o.x.subject !== c.x.subject);
  const leaf = certs.find(c => (c.x.keyUsage || []).includes(CODE_SIGNING) && !c.x.ca && !isIssuerOfAnother(c))
    || certs.find(c => !c.x.ca && !isIssuerOfAnother(c));
  if (!leaf) throw new Error('No code-signing certificate in the signature.');
  const issuer = certs.find(c => c !== leaf && leaf.x.checkIssued(c.x));
  if (!issuer) throw new Error('The signature doesn’t include the certificate that issued the signing certificate.');
  return { publisher: cn(leaf.x.subject), issuer: cn(issuer.x.subject), issuerTbs: tbsHash(issuer.der), signer: leaf.x.subject.replace(/\n/g, ', '), validTo: leaf.x.validTo };
}
