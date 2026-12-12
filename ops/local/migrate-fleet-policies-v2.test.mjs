import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { policyFileDigests } from '../../board_pipeline/config-compiler.mjs';
import { operatorReviewSetup } from '../../board_pipeline/review-setup.mjs';
import { migrateFleet, runMigration } from './migrate-fleet-policies-v2.mjs';

const old = 'gpt-6.2-astra', current = 'gpt-6.3-astra';
async function fixture(t) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'policy-cutover-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(base, 'fleet'), registry = join(base, 'registry');
  const brief = join(base, 'brief'), reviewPrompt = join(base, 'review'), reviewGate = join(base, 'gate');
  await Promise.all([root, registry].map(dir => mkdir(dir, { mode: 0o700 })));
  for (const file of [brief, reviewPrompt, reviewGate, join(base, 'routes.json')]) await writeFile(file, '{}');
  const slots = [], originals = [];
  for (let i = 0; i < 9; i++) {
    const id = 'slot-' + i;
    const dir = join(root, id);
    const worktree = join(dir, 'wt'), state = join(dir, 'state'), handoffDir = join(dir, 'handoff');
    for (const d of [dir, worktree, state, handoffDir]) await mkdir(d, { mode: 0o700 });
    const path = join(dir, 'policy.json');
    const pi = i === 1;
    const policy = {
      scope: 'isolated', workerRuntime: 'hc', brief, reviewPrompt, reviewGate, handoffDir,
      ...(i === 2 ? { policyDigest: 'f'.repeat(64) } : i === 3 ? { policyDigestVersion: 2 } : {}),
      bb: { ...(pi ? { provider: 'pi', model: 'openai/' + old } : { provider: 'acp-devin', model: 'swe-2-1-high' }),
        project: 'proj_demo', permissionMode: 'full' },
      arbiter: { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' },
      route: { worktree, repoId: id, checkProfile: 'unit', base: 'b'.repeat(40), finish: 'verified' },
      profiles: { unit: { branch: 'feat', checks: [{ argv: ['echo', old] }],
        reviewPanel: { preferredSecondarySeats: [{ provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium' }] },
        review: pi ? { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' }
          : { provider: 'openai', model: old, reasoningLevel: 'medium' } } },
      routing: { allowlist: { worker: [{ provider: 'devin', model: 'gpt-6-2-astra-high' }] } },
      workerFallbacks: [{ provider: 'pi', model: 'openai/' + old }],
      teamlead: { provider: 'openai', model: i === 3 ? current : old },
    };
    const bytes = JSON.stringify(policy);
    await writeFile(path, bytes, { mode: 0o600 });
    originals.push(bytes);
    slots.push({ id, policy: path, state });
  }
  const all = () => Promise.all(slots.map(s => readFile(s.policy, 'utf8')));
  return { root, registry, brief, slots, originals, all, opts: { root, registry } };
}

test('nine slots dry run, digest-bound apply, idempotent replay and exact private rollback', async t => {
  const { root, registry, slots, originals, all, opts } = await fixture(t);
  const dry = await runMigration(['--root', root, '--registry', registry, '--dry-run']);
  assert.equal(dry.changed, 9);
  assert.equal(dry.slots[2].beforeDigest, 'f'.repeat(64));
  assert.equal(dry.slots[2].removedOverride, true);
  assert.equal(dry.slots[3].beforeDigest, dry.slots[3].afterDigest, 'v2 excludes role-only changes');
  assert.doesNotMatch(JSON.stringify(dry), /proj_demo|gpt-6|policy\.json/);
  assert.deepEqual(await all(), originals);
  assert.equal((await readdir(root)).length, 9);
  assert.deepEqual(await readdir(registry), []);
  const applied = await runMigration(['--root', root, '--registry', registry, '--apply', '--expect', dry.planSha256]);
  assert.deepEqual(applied.slots, dry.slots);
  for (const [i, text] of (await all()).entries()) {
    const policy = JSON.parse(text);
    assert.equal(policy.policyDigestVersion, 2);
    assert.equal(Object.hasOwn(policy, 'policyDigest'), false);
    assert.equal(policy.profiles.unit.checks[0].argv[1], old, 'literal check left intact');
    assert.equal(policy.teamlead.model, current);
    assert.equal(policy.workerFallbacks[0].model, 'openai/' + current);
    assert.equal(policy.routing.allowlist.worker[0].model, 'gpt-6-3-astra-high');
    assert.equal(i === 1 ? policy.bb.model : policy.profiles.unit.review.model, i === 1 ? 'openai/' + current : current);
    const digest = await policyFileDigests(policy, await operatorReviewSetup(policy));
    assert.equal(digest.primary, dry.slots[i].afterDigest);
    assert.equal((await stat(slots[i].policy)).mode & 0o777, 0o600);
  }
  assert.equal((await migrateFleet({ ...opts, apply: true })).changed, 0);
  const saved = join(root, '.df-v2-rollback.json');
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  const rollback = await migrateFleet({ ...opts, apply: true, rollback: true });
  assert.equal(rollback.restored, 9);
  assert.deepEqual(await all(), originals);
  assert.equal((await readdir(root)).length, 9);
});

test('a partial install is rolled back and a subsequent rollback refuses unrelated edits', async t => {
  const { opts, all, slots, originals } = await fixture(t);
  let calls = 0;
  await assert.rejects(migrateFleet({ ...opts, apply: true }, {
    install: async (path, bytes) => {
      if (++calls === 4) throw new Error('injected');
      await writeFile(path, bytes);
    },
  }), /injected/);
  assert.deepEqual(await all(), originals);
  await migrateFleet({ ...opts, apply: true });
  await writeFile(slots[8].policy, '{}');
  const edited = await all();
  await assert.rejects(migrateFleet({ ...opts, rollback: true, apply: true }), /rollback_drift/);
  assert.deepEqual(await all(), edited);
});

test('preflight rejects a bad ninth policy, changed digest inputs, active WAL and noncanonical targets', async t => {
  const { opts, all, slots, originals, brief, root } = await fixture(t);
  const apply = { ...opts, apply: true };
  const dry = await migrateFleet(opts);
  await writeFile(brief, 'different');
  await assert.rejects(migrateFleet({ ...apply, expect: dry.planSha256 }), /plan_changed/);
  assert.deepEqual(await all(), originals);
  const last = slots[8], wal = join(last.state, 'attempt.json');
  for (const phase of ['running', 'hold', 'uncertain']) {
    await writeFile(wal, JSON.stringify({ phase }), { mode: 0o600 });
    await assert.rejects(migrateFleet(opts), /slot_active/);
  }
  await assert.rejects(migrateFleet(apply), /slot_active/);
  assert.deepEqual(await all(), originals);
  await writeFile(wal, '{"phase":"done"}');
  const rejected = JSON.parse(originals[8]);
  rejected.profiles.unit.review.model = 'gemini-4-argon';
  await writeFile(last.policy, JSON.stringify(rejected));
  await assert.rejects(migrateFleet(apply), /retired_model/);
  assert.deepEqual((await all()).slice(0, 8), originals.slice(0, 8));
  await writeFile(last.policy, '{"bb":{},"bb":{}}');
  await assert.rejects(migrateFleet(opts), /duplicate/);
  await rename(last.policy, last.policy + '.saved');
  await assert.rejects(migrateFleet(opts), /requires_nine_slots/);
  await symlink(last.policy + '.saved', last.policy);
  await assert.rejects(migrateFleet(opts), /symlink/);
  assert.throws(() => runMigration(['--root', root, '--apply', '--dry-run']), /conflicting_modes/);
  await assert.rejects(migrateFleet({ root: '.' }), /absolute_root/);
  await assert.rejects(migrateFleet({ root, rollback: true }), /requires_apply/);
});

test('an explicit inventory maps other layouts and cannot alias the same controller', async t => {
  const { opts, slots, root } = await fixture(t);
  const manifest = join(root, 'slots.json');
  await writeFile(manifest, JSON.stringify([...slots].reverse()), { mode: 0o600 });
  assert.deepEqual(await migrateFleet({ ...opts, manifest }), await migrateFleet(opts));
  slots[2].state = slots[1].state;
  await writeFile(manifest, JSON.stringify(slots));
  await assert.rejects(migrateFleet({ ...opts, manifest }), /duplicate_slot/);
});

test('dispatcher YAML binds nonmatching policy and state names to the approved private registry', async t => {
  const { root, registry, slots, originals } = await fixture(t);
  const config = join(root, 'fleet.yaml');
  const switches = join(root, 'switches');
  await mkdir(switches, { mode: 0o700 });
  const projects = [];
  const policies = [];
  for (const [i, slot] of slots.entries()) {
    const dir = join(root, 'operator-' + i + '-op');
    const state = join(root, 'daemon-state-fleet-' + slot.id);
    const policy = join(dir, 'policy.json');
    const repo_dir = join(root, 'repos', slot.id);
    await mkdir(dir, { mode: 0o700 });
    await mkdir(repo_dir, { recursive: true, mode: 0o700 });
    await rename(slot.state, state);
    await rename(slot.policy, policy);
    const channel = 'project-' + i;
    const data = { ...JSON.parse(originals[i]), channel, scope: 'pilot',
      pilot: { enabled: true, killSwitch: join(switches, 'switch-' + i) } };
    policies.push(JSON.stringify(data));
    await writeFile(policy, policies[i]);
    projects.push({ repo_id: slot.id, repo_dir, herdr_space_name: 'Fixture ' + i, channel,
      worktree: data.route.worktree, state, policy });
  }
  const all = () => Promise.all(projects.map(p => readFile(p.policy, 'utf8')));
  const args = ['--root', root, '--fleet-config', config, '--registry', registry];
  const write = rows => writeFile(config, 'projects:\n' + rows.map(p => '  - ' + JSON.stringify(p)).join('\n') + '\n',
    { mode: 0o600 });
  await write(projects);
  const dry = await runMigration(args);
  assert.equal(dry.changed, 9);
  assert.deepEqual(dry.slots.map(s => s.id), projects.map(p => p.repo_id));
  const apply = [...args, '--apply', '--expect', dry.planSha256];
  const other = join(root, 'unused-registry');
  await mkdir(other, { mode: 0o700 });
  await assert.rejects(runMigration(apply.map(x => x === registry ? other : x)), /plan_changed/);
  await assert.rejects(runMigration([...args, '--state-root', root]), /conflicting_layout/);
  await write([{ ...projects[0], channel: 'wrong' }, ...projects.slice(1)]);
  await assert.rejects(runMigration(args), /registration_mismatch/);
  await write([{ ...projects[0], state: projects[1].worktree }, ...projects.slice(1)]);
  await assert.rejects(runMigration(args), /paths_overlap/);
  await write([...projects].reverse());
  await assert.rejects(runMigration(apply), /plan_changed/);
  assert.deepEqual(await all(), policies);
  await write(projects);
  assert.equal((await runMigration(apply)).changed, 9);
  assert.equal((await runMigration(args)).changed, 0);
  assert.equal((await runMigration([...args, '--rollback', '--apply'])).restored, 9);
  assert.deepEqual(await all(), policies);
  assert.deepEqual(await readdir(switches), [], 'admission remains stopped throughout');
});

test('HC panel preflight rejects an unenrolled ninth slot before installing any policy', async t => {
  const { opts, slots, originals, all } = await fixture(t);
  const last = JSON.parse(originals[8]);
  last.profiles.unit.reviewPanel.preferredSecondarySeats = [
    { provider: 'zcode', model: 'glm-5.3-flash', reasoningLevel: 'medium' },
  ];
  await writeFile(slots[8].policy, JSON.stringify(last));
  const before = await all();
  await assert.rejects(migrateFleet({ ...opts, apply: true }), { reason: 'hc_reader_not_enrolled' });
  assert.deepEqual(await all(), before);
});
