import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { computeCanonManifest, diffCanonManifests, manifestSha256, runCanonCheck, verifyFleetCanonParity } from './df-canon-check.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'canon-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['docs', 'skills/z', '.agents/skills/a/b']) mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['skills/z/SKILL.md', 'AGENTS.md', 'docs/thesaurus.md', '.agents/skills/a/b/SKILL.md']) writeFileSync(join(root, file), file);
  return root;
}
const cli = (root, ...args) => spawnSync(process.execPath, [join(import.meta.dirname, 'df-canon-check.mjs'), '--root', root, '--json', ...args], { encoding: 'utf8' });

test('both canon layouts contribute byte hashes in path order, without host metadata', t => {
  const root = fixture(t), second = fixture(t);
  writeFileSync(join(root, 'skills/z/notes.md'), 'not canon');
  const m = computeCanonManifest(root);
  assert.deepEqual(m, computeCanonManifest(second));
  assert.deepEqual(Object.keys(m.files), ['.agents/skills/a/b/SKILL.md', 'AGENTS.md', 'docs/thesaurus.md', 'skills/z/SKILL.md']);
  assert.equal(m.files['AGENTS.md'], createHash('sha256').update('AGENTS.md').digest('hex'));
  assert.deepEqual(JSON.parse(cli(root).stdout), m);
  writeFileSync(join(root, 'owner-taste.md'), 'rule');
  writeFileSync(join(root, 'AGENTS.md'), 'new');
  rmSync(join(root, 'skills/z/SKILL.md'));
  assert.deepEqual(diffCanonManifests(m, computeCanonManifest(root)), { added: ['owner-taste.md'], missing: ['skills/z/SKILL.md'], changed: ['AGENTS.md'] });
});

test('all supplied peers must agree; malformed inputs never become empty baselines', t => {
  const root = fixture(t), baseline = join(root, 'baseline'), remote = join(root, 'remote');
  const good = computeCanonManifest(root);
  writeFileSync(baseline, JSON.stringify(good));
  assert.equal(runCanonCheck({ root, baseline }).ok, true);
  writeFileSync(remote, JSON.stringify({ ...good, files: { ...good.files, 'AGENTS.md': '0'.repeat(64) } }));
  const drift = cli(root, '--baseline', baseline, '--remote-manifest', remote);
  assert.equal(drift.status, 1); assert.deepEqual(JSON.parse(drift.stdout).comparisons.remote.changed, ['AGENTS.md']);
  for (const contents of ['null', '{}', '{', JSON.stringify({ ...good, files: { ...good.files, 'AGENTS.md': 5 } })]) {
    writeFileSync(remote, contents); assert.equal(cli(root, '--remote-manifest', remote).status, 1);
  }
  rmSync(remote); symlinkSync(baseline, remote); assert.equal(cli(root, '--baseline', remote).status, 1);
});

test('missing required inputs, empty skill sets and symlinked ancestors or leaves fail closed', t => {
  for (const path of ['AGENTS.md', 'docs/thesaurus.md', 'docs', 'skills/z', '.agents', 'skills/z/SKILL.md']) {
    const root = fixture(t), src = join(root, path), dst = join(root, 'moved');
    renameSync(src, dst); symlinkSync(dst, src);
    assert.throws(() => computeCanonManifest(root));
  }
  const root = fixture(t); symlinkSync('absent', join(root, 'owner-taste.md'));
  assert.throws(() => computeCanonManifest(root)); rmSync(join(root, 'owner-taste.md'));
  rmSync(join(root, 'AGENTS.md')); assert.throws(() => computeCanonManifest(root));
  writeFileSync(join(root, 'AGENTS.md'), 'restored');
  for (const dir of ['skills', '.agents']) rmSync(join(root, dir), { recursive: true });
  assert.throws(() => computeCanonManifest(root));
});

test('fleet parity matches identical hosts and pins one order-independent digest', t => {
  const root = fixture(t);
  const reference = computeCanonManifest(root);
  const reordered = { schema: reference.schema, files: Object.fromEntries(Object.entries(reference.files).reverse()) };
  assert.equal(manifestSha256(reference), manifestSha256(reordered));
  const hosts = ['cloud-hub', 'cloud-worker', 'laptop'];
  const hostManifests = Object.fromEntries(hosts.map(host => [host, reordered]));
  const parity = verifyFleetCanonParity({ reference, expectedHosts: hosts, hostManifests });
  assert.equal(parity.schema, 'df-canon-parity.v1');
  assert.equal(parity.ok, true);
  assert.equal(parity.expectedDigest, manifestSha256(reference));
  assert.deepEqual(parity.matchedHosts, hosts);
  assert.deepEqual(parity.driftHosts, []);
  assert.deepEqual(parity.missingHosts, []);
  for (const host of hosts) assert.deepEqual(parity.perHostDiffs[host], { added: [], missing: [], changed: [] });
});

test('per-host drift is attributed exactly and never passes as parity', t => {
  const root = fixture(t);
  const reference = computeCanonManifest(root);
  const hosts = ['cloud-hub', 'cloud-worker', 'laptop'];
  const drifted = JSON.parse(JSON.stringify(reference));
  drifted.files['AGENTS.md'] = '0'.repeat(64);
  drifted.files['owner-taste.md'] = '1'.repeat(64);
  delete drifted.files['docs/thesaurus.md'];
  const parity = verifyFleetCanonParity({ reference, expectedHosts: hosts,
    hostManifests: { 'cloud-hub': reference, laptop: reference, 'cloud-worker': drifted } });
  assert.equal(parity.ok, false);
  assert.deepEqual(parity.matchedHosts, ['cloud-hub', 'laptop']);
  assert.deepEqual(parity.driftHosts, ['cloud-worker']);
  assert.deepEqual(parity.perHostDiffs['cloud-worker'], { added: ['owner-taste.md'], missing: ['docs/thesaurus.md'], changed: ['AGENTS.md'] });
  const missing = verifyFleetCanonParity({ reference, expectedHosts: hosts, hostManifests: { 'cloud-hub': reference } });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingHosts, ['cloud-worker', 'laptop']);
  assert.deepEqual(missing.matchedHosts, ['cloud-hub']);
  assert.deepEqual(Object.keys(missing.perHostDiffs), ['cloud-hub']);
});

test('parity fails closed on malformed manifests, duplicate or unexpected hosts', t => {
  const root = fixture(t);
  const reference = computeCanonManifest(root);
  const hosts = ['cloud-hub', 'cloud-worker'];
  const base = { reference, expectedHosts: hosts, hostManifests: { 'cloud-hub': reference, 'cloud-worker': reference } };
  for (const bad of [null, {}, { schema: 'v0', files: reference.files },
    { schema: reference.schema, files: { 'AGENTS.md': 'xyz' } },
    { schema: reference.schema, files: { '../../etc/passwd': 'a'.repeat(64) } }]) {
    assert.throws(() => verifyFleetCanonParity({ ...base, hostManifests: { 'cloud-hub': reference, 'cloud-worker': bad } }), /invalid_manifest/);
  }
  assert.throws(() => verifyFleetCanonParity({ ...base, reference: null }), /invalid_manifest/);
  assert.throws(() => verifyFleetCanonParity({ ...base, expectedHosts: ['cloud-hub', 'cloud-hub'] }), /duplicate_host/);
  assert.throws(() => verifyFleetCanonParity({ ...base, hostManifests: { ...base.hostManifests, rogue: reference } }), /unexpected_host/);
  assert.throws(() => verifyFleetCanonParity({ ...base, expectedHosts: [] }), /invalid_expected_hosts/);
  assert.throws(() => verifyFleetCanonParity({ ...base, expectedHosts: ['bad host!'] }), /invalid_expected_hosts/);
});

test('parity CLI compares the local root with per-host manifest files, fail closed', t => {
  const root = fixture(t), dir = mkdtempSync(join(tmpdir(), 'canon-parity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reference = computeCanonManifest(root);
  const hosts = ['cloud-hub', 'cloud-worker', 'laptop'];
  const args = [];
  for (const host of hosts) {
    const file = join(dir, `${host}.json`);
    writeFileSync(file, JSON.stringify(reference));
    args.push('--expected-host', host, '--host-manifest', `${host}=${file}`);
  }
  const good = cli(root, ...args);
  assert.equal(good.status, 0, good.stdout);
  const out = JSON.parse(good.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.expectedDigest, manifestSha256(reference));
  // Drift on one host exits nonzero and names the host.
  const drifted = { ...reference, files: { ...reference.files, 'AGENTS.md': '0'.repeat(64) } };
  writeFileSync(join(dir, 'laptop.json'), JSON.stringify(drifted));
  const drift = cli(root, ...args);
  assert.equal(drift.status, 1);
  assert.deepEqual(JSON.parse(drift.stdout).driftHosts, ['laptop']);
  // Dropping one host manifest is partial coverage, never a pass.
  const partial = cli(root, '--expected-host', 'cloud-hub', ...args.slice(4));
  assert.equal(partial.status, 1);
  assert.deepEqual(JSON.parse(partial.stdout).missingHosts, ['cloud-hub']);
  // Malformed JSON, symlinked manifests, duplicates and unexpected hosts all fail closed.
  writeFileSync(join(dir, 'cloud-worker.json'), '{bad');
  assert.equal(cli(root, ...args).status, 1);
  writeFileSync(join(dir, 'cloud-worker.json'), JSON.stringify(reference));
  const link = join(dir, 'link.json');
  symlinkSync(join(dir, 'laptop.json'), link);
  const linked = cli(root, ...args.slice(0, 8), '--expected-host', 'laptop', '--host-manifest', `laptop=${link}`);
  assert.equal(linked.status, 1);
  assert.equal(cli(root, ...args, '--host-manifest', `cloud-hub=${join(dir, 'cloud-hub.json')}`).status, 1);
  const rogue = join(dir, 'rogue.json');
  writeFileSync(rogue, JSON.stringify(reference));
  assert.equal(cli(root, ...args, '--host-manifest', `rogue=${rogue}`).status, 1);
  assert.equal(cli(root, ...args, '--baseline', join(dir, 'cloud-hub.json')).status, 1);
  assert.equal(cli(root, ...args.slice(0, 2), '--host-manifest', 'notahost').status, 1);
});
