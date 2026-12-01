// Shared by agent/verify.mjs and agent/sign-release.mjs: read and write api/src/lib/agentrelease.js.
import { readFileSync, writeFileSync } from 'node:fs';

export function readRelease(path) {
  const m = /AGENT_RELEASE = Object\.freeze\((\{[\s\S]*?\})\);/.exec(readFileSync(path, 'utf8'));
  if (!m) throw new Error(`No AGENT_RELEASE in ${path}`);
  return Function(`return (${m[1]})`)();   // our own generated file: a plain object literal
}
export function writeRelease(path, r) {
  const q = v => typeof v === 'string' ? `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'` : String(v);
  const body = Object.entries(r).map(([k, v]) => `${k}: ${q(v)}`).join(', ');
  writeFileSync(path, `// Written by agent/build.sh (and agent/sign-release.mjs when signed). Do not edit by hand: rebuild the agent instead.\nexport const AGENT_RELEASE = Object.freeze({ ${body} });\n`);
}
