// CI check: the shipped agent was built from this source.
//   node agent/verify.mjs <rebuilt.exe> <rebuilt-release.js>
// Unsigned: the shipped exe must be byte-for-byte the rebuilt one.
// Signed: the shipped exe's Authenticode hash (which leaves out the signature) must equal the rebuilt one's,
// and agentrelease.js must describe both files.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { authenticodeHash, peLayout } from '../api/src/lib/peauth.js';
import { readRelease } from './release.mjs';

const [rebuiltExe, rebuiltReleasePath] = process.argv.slice(2);
const shippedPath = new URL('../api/assets/agent/nexpatch-agent.exe', import.meta.url);
const shipped = readFileSync(shippedPath), rebuilt = readFileSync(rebuiltExe);
const rel = readRelease(new URL('../api/src/lib/agentrelease.js', import.meta.url));
const fresh = readRelease(rebuiltReleasePath);
const sha = b => createHash('sha256').update(b).digest('hex');
const fail = m => { console.error(m); process.exit(1); };

for (const k of ['version', 'goVersion', 'file']) if (rel[k] !== fresh[k]) fail(`agentrelease.js ${k} is ${rel[k]}, but this source builds ${fresh[k]}. Run agent/build.sh.`);
if (rel.unsignedSha256 !== fresh.sha256) fail('The shipped agent does not match the source (unsigned build hash differs). Run agent/build.sh and commit both files.');
if (sha(shipped) !== rel.sha256 || shipped.length !== rel.size) fail('agentrelease.js sha256/size do not describe the shipped exe.');
const signedFile = peLayout(shipped).certSize > 0;
if (signedFile !== !!rel.signed) fail(`agentrelease.js says signed: ${!!rel.signed}, but the shipped exe is ${signedFile ? '' : 'not '}signed.`);
if (!signedFile) {
  if (!shipped.equals(rebuilt)) fail('The shipped agent does not match the source. Run agent/build.sh and commit both files.');
  console.log(`OK: unsigned agent ${rel.version} matches the source (${rel.sha256}).`);
} else {
  if (authenticodeHash(shipped) !== authenticodeHash(rebuilt)) fail('The signed agent was not built from this source: its Authenticode hash differs from the rebuilt exe.');
  console.log(`OK: signed agent ${rel.version} matches the source (Authenticode ${authenticodeHash(rebuilt)}); signed by ${rel.signer || 'unknown'}.`);
}
