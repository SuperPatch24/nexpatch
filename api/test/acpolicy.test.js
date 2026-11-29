import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePolicy, bumpVersion, cleanRules, buildSupplementalXml, mergeIntoPolicy, sizeCheck, MAX_POLICY_BYTES, policyBytes } from '../src/lib/acpolicy.js';

const BASE = '{11111111-2222-3333-4444-555555555555}';
const pub = { kind: 'publisher', publisher: 'Contoso Ltd', issuer: 'Contoso Code Signing CA', issuerTbs: 'A'.repeat(64) };
const hash = { kind: 'hash', sha256: 'b'.repeat(64), label: 'tool.exe' };
const folder = { kind: 'path', path: 'C:\\Program Files\\Contoso\\*' };

// A supplemental policy as Microsoft's tools write it (different layout, self-closing sections, other rule types).
const EXTERNAL = `<?xml version="1.0" encoding="utf-8"?>
<SiPolicy xmlns="urn:schemas-microsoft-com:sipolicy" PolicyType="Supplemental Policy">
  <VersionEx>10.0.0.65535</VersionEx>
  <PolicyID>{AAAAAAAA-0000-0000-0000-000000000001}</PolicyID>
  <BasePolicyID>${BASE}</BasePolicyID>
  <PlatformID>{2E07F7E4-194C-4D20-B7C9-6F44A6C5A234}</PlatformID>
  <Rules><Rule><Option>Enabled:Unsigned System Integrity Policy</Option></Rule></Rules>
  <EKUs />
  <FileRules>
    <FileAttrib ID="ID_FILEATTRIB_F_1" FriendlyName="app.exe" FileName="app.exe" MinimumFileVersion="1.0.0.0" />
    <Allow ID="ID_ALLOW_A_1" FriendlyName="old" Hash="${'B'.repeat(64)}" />
    <Allow ID="ID_ALLOW_NXP_1" FriendlyName="taken id" Hash="${'C'.repeat(64)}" />
  </FileRules>
  <Signers />
  <SigningScenarios>
    <SigningScenario Value="12" ID="ID_SIGNINGSCENARIO_WINDOWS" FriendlyName="Auto generated">
      <ProductSigners>
        <FileRulesRef>
          <FileRuleRef RuleID="ID_ALLOW_A_1" />
          <FileRuleRef RuleID="ID_ALLOW_NXP_1" />
        </FileRulesRef>
      </ProductSigners>
    </SigningScenario>
  </SigningScenarios>
  <UpdatePolicySigners />
  <CiSigners />
  <Settings><Setting Provider="PolicyInfo" Key="Information" ValueName="Name"><Value><String>Finance &amp; HR apps</String></Value></Setting></Settings>
</SiPolicy>`;

test('rules are checked: publisher, SHA-256 hash, and folders people cannot write to', () => {
  const { rules, errors } = cleanRules([pub, hash, folder, { kind: 'hash', sha256: 'xyz' }, { kind: 'path', path: 'C:\\Users\\ana\\Downloads\\*' }, { kind: 'path', path: 'relative\\x' }, { kind: 'publisher', publisher: 'x' }, { kind: 'zip' }]);
  assert.equal(rules.length, 3); assert.equal(rules[1].sha256, 'B'.repeat(64));
  assert.equal(errors.length, 5); assert.match(errors[1], /people can write to/);
});

test('a new supplemental policy points at its base, lists each rule once and stays readable', () => {
  const { rules } = cleanRules([pub, hash, folder, hash]);
  const b = buildSupplementalXml({ name: 'Finance <apps>', basePolicyId: BASE.slice(1, -1).toLowerCase(), rules });
  const p = parsePolicy(b.xml);
  assert.equal(p.type, 'supplemental'); assert.equal(p.basePolicyId, BASE); assert.equal(p.name, 'Finance <apps>');
  assert.deepEqual(p.counts, { allow: 2, deny: 0, signers: 1 }); assert.equal(b.added, 3); assert.match(b.policyId, /^\{[0-9A-F-]{36}\}$/);
  assert.match(b.xml, /<AllowedSigner SignerId="ID_SIGNER_NXP_1" \/>/); assert.match(b.xml, /<FileRuleRef RuleID="ID_ALLOW_NXP_2" \/>/);
  assert.match(b.xml, /FilePath="C:\\Program Files\\Contoso\\\*"/);
  assert.throws(() => buildSupplementalXml({ basePolicyId: 'nope', rules }), /base policy/);
  assert.throws(() => buildSupplementalXml({ basePolicyId: BASE, rules: [] }), /at least one rule/);
});

test('merging into an existing policy keeps everything, skips rules it has, uses free IDs and raises the version', () => {
  const { rules } = cleanRules([pub, hash, folder]);
  const m = mergeIntoPolicy(EXTERNAL, rules);
  assert.equal(m.added, 2); assert.equal(m.skipped, 1);            // the hash was already there (different case)
  assert.equal(m.version, '10.0.1.0');                              // 65535 rolls over
  const p = parsePolicy(m.xml);
  assert.equal(p.policyId, '{AAAAAAAA-0000-0000-0000-000000000001}'); assert.equal(p.name, 'Finance & HR apps');
  assert.deepEqual(p.counts, { allow: 3, deny: 0, signers: 1 });
  assert.match(m.xml, /<FileAttrib ID="ID_FILEATTRIB_F_1"/);       // unknown rule types untouched
  assert.match(m.xml, /<Allow ID="ID_ALLOW_NXP_2" FriendlyName="C:\\Program Files\\Contoso\\\*" FilePath=/);   // ID_ALLOW_NXP_1 was taken
  assert.match(m.xml, /<Signers>\s*<Signer ID="ID_SIGNER_NXP_1"/);   // self-closing <Signers /> expanded
  assert.match(m.xml, /<ProductSigners>[\s\S]*<FileRuleRef RuleID="ID_ALLOW_NXP_2" \/>[\s\S]*<AllowedSigners>\s*<AllowedSigner SignerId="ID_SIGNER_NXP_1" \/>/);
  const again = mergeIntoPolicy(m.xml, rules);
  assert.equal(again.added, 0); assert.equal(again.unchanged, true);
  // our own policy merges too
  const own = buildSupplementalXml({ name: 'A', basePolicyId: BASE, rules: [rules[0]] });
  const m2 = mergeIntoPolicy(own.xml, rules);
  assert.equal(m2.added, 2); assert.deepEqual(parsePolicy(m2.xml).counts, { allow: 2, deny: 0, signers: 1 }); assert.equal(parsePolicy(m2.xml).version, '10.0.0.2');
  const base = own.xml.replace('PolicyType="Supplemental Policy"', 'PolicyType="Base Policy"').replace(/<BasePolicyID>[^<]+/, `<BasePolicyID>${own.policyId}`);
  assert.throws(() => mergeIntoPolicy(base, rules), /only merge into a supplemental/);
});

test('size limit is 799 KB, measured in bytes', () => {
  assert.equal(MAX_POLICY_BYTES, 818176);
  assert.equal(sizeCheck(818176).ok, true); assert.equal(sizeCheck(818177).ok, false); assert.match(sizeCheck(900000).message, /879 KB.*799 KB/);
  const many = Array.from({ length: 5000 }, (_, i) => ({ kind: 'hash', sha256: i.toString(16).padStart(64, '0'), label: 'file' + i }));
  const big = buildSupplementalXml({ basePolicyId: BASE, rules: cleanRules(many).rules });
  assert.equal(big.bytes, policyBytes(big.xml)); assert.ok(big.bytes > 500000);
  assert.equal(bumpVersion('10.0.0.9'), '10.0.0.10'); assert.equal(bumpVersion(''), '10.0.0.1');
});
