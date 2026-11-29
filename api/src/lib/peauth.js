// Authenticode hashes of a Windows program (PE file), the hash App Control uses in its file hash rules.
// It is the hash of the whole file except the header checksum, the certificate table entry and the
// certificate table itself (the signature), so it doesn't change when a file is signed.
import { createHash } from 'node:crypto';

export function peLayout(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5A4D) throw new Error('Not a Windows program (no MZ header).');
  const pe = buf.readUInt32LE(0x3C);
  if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x00004550) throw new Error('Not a Windows program (no PE header).');
  const opt = pe + 24, magic = buf.readUInt16LE(opt);
  if (magic !== 0x10B && magic !== 0x20B) throw new Error('Unknown PE optional header.');
  const checksum = opt + 64;
  const dirs = opt + (magic === 0x20B ? 112 : 96);
  const numDirs = buf.readUInt32LE(opt + (magic === 0x20B ? 108 : 92));
  const certEntry = dirs + 4 * 8;                       // data directory 4 = certificate table
  const hasCertEntry = numDirs > 4 && certEntry + 8 <= buf.length;
  const certOffset = hasCertEntry ? buf.readUInt32LE(certEntry) : 0, certSize = hasCertEntry ? buf.readUInt32LE(certEntry + 4) : 0;
  return { checksum, certEntry: hasCertEntry ? certEntry : -1, certOffset, certSize };
}

export function authenticodeHash(buf, algorithm = 'sha256') {
  const l = peLayout(buf), h = createHash(algorithm);
  const end = l.certSize && l.certOffset + l.certSize <= buf.length ? l.certOffset : buf.length;
  h.update(buf.subarray(0, l.checksum));
  if (l.certEntry < 0) h.update(buf.subarray(l.checksum + 4, end));
  else { h.update(buf.subarray(l.checksum + 4, l.certEntry)); h.update(buf.subarray(l.certEntry + 8, end)); }
  if (end < buf.length && l.certOffset + l.certSize < buf.length) h.update(buf.subarray(l.certOffset + l.certSize));
  return h.digest('hex').toUpperCase();
}
export const authenticodeHashes = buf => ({ sha1: authenticodeHash(buf, 'sha1'), sha256: authenticodeHash(buf, 'sha256') });
