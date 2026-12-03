import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { computeCanonManifest, diffCanonManifests, runCanonCheck } from './df-canon-check.mjs';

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
