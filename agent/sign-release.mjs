// After signing api/assets/agent/nexpatch-agent.exe in place: check the signature only added a certificate,
// then record the signed file in agentrelease.js.
//   node agent/sign-release.mjs "<who signed it, e.g. Trusted Signing: account/profile>"
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { authenticodeHash, peLayout } from '../api/src/lib/peauth.js';
import { readRelease, writeRelease } from './release.mjs';

const exePath = new URL('../api/assets/agent/nexpatch-agent.exe', import.meta.url);
const relPath = new URL('../api/src/lib/agentrelease.js', import.meta.url);
const exe = readFileSync(exePath), rel = readRelease(relPath);
if (!peLayout(exe).certSize) { console.error('The agent exe has no signature.'); process.exit(1); }
const unsigned = readFileSync(process.env.UNSIGNED_COPY || '/tmp/agent-unsigned.exe');
if (createHash('sha256').update(unsigned).digest('hex') !== rel.unsignedSha256) { console.error('The unsigned copy is not the build agentrelease.js describes.'); process.exit(1); }
if (authenticodeHash(exe) !== authenticodeHash(unsigned)) { console.error('Signing changed more than the signature.'); process.exit(1); }
writeRelease(relPath, { ...rel, sha256: createHash('sha256').update(exe).digest('hex'), size: exe.length, signed: true,
  signer: String(process.argv[2] || '').slice(0, 120), signedAt: new Date().toISOString().slice(0, 10) });
console.log('agentrelease.js updated for the signed agent.');
