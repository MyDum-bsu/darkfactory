// Contract tests for ops/policy-migrate.mjs: prepare validation and canonical
// digests, attempt-liveness refusal, atomic backup/swap, CAS label migration
// with verification reads, rollback, and fail-closed edge cases. All board
// interaction runs against an in-memory vb double; no host effects beyond
// private tempdirs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { canonicalPolicyDigest, invariantPolicyDigest, policySkillPaths } from '../board_pipeline/config-compiler.mjs';
import { operatorReviewSetup } from '../board_pipeline/review-setup.mjs';
import { buildEnqueuePlan } from './factory-enqueue.mjs';
import { attemptStatus, diffPolicies, partitionTasks, runMigration } from './policy-migrate.mjs';

const execFileAsync = promisify(execFile);
const CLI = new URL('./policy-migrate.mjs', import.meta.url).pathname;
const NOW = Date.parse('2026-12-02T10:00:00Z');

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'policy-migrate-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'wt');
  const state = join(root, 'state');
  const handoffDir = join(root, 'inbox');
  const ops = join(root, 'ops');
  await mkdir(worktree);
  await mkdir(state);
  await chmod(state, 0o700);
  await mkdir(handoffDir);
  await mkdir(ops);
  for (const [name, body] of [['brief.md', 'brief'], ['review.md', 'review'], ['gate.json', '{}']]) {
    await writeFile(join(ops, name), body);
  }
  await writeFile(join(ops, 'routes.json'), '{}');
  const makePolicy = (overrides = {}) => ({
    version: 1,
    scope: 'pilot',
    channel: 'ops',
    boardUrl: 'https://board.example',
    owner: 'local:user:test',
    label: { key: 'queue', value: 'test-q' },
    handoffDir,
    brief: join(ops, 'brief.md'),
    reviewPrompt: join(ops, 'review.md'),
    reviewGate: join(ops, 'gate.json'),
    bb: { provider: 'acp-devin', model: 'swe-2-high', project: 'proj_x' },
    arbiter: { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'high' },
    route: { worktree, checkProfile: 'default', finish: 'verified', repoId: 'r', base: 'a'.repeat(40) },
    profiles: { default: { branch: 'b',
      review: { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' },
      proofTests: ['a.test.mjs'],
      checks: [{ image: `sha256:${'b'.repeat(64)}`, argv: ['node', '--test'], cwd: '.', timeoutMs: 5 }] } },
    ...overrides,
  });
  const policy = join(root, 'policy.json');
  const candidate = join(root, 'candidate.json');
  const writeJson = async (path, value) => writeFile(path, JSON.stringify(value, null, 2));
  await writeJson(policy, makePolicy());
  return { root, worktree, state, handoffDir, ops, policy, candidate, makePolicy, writeJson };
}

// Reference digest computed straight from the fixture inputs — the migration
// must reproduce exactly the controller/enqueue canonical rule digest.
async function referenceDigest(policy) {
  const reviewSetup = await operatorReviewSetup(policy, { env: {} });
  const routesPath = join(policy.reviewGate, '..', 'routes.json');
  const skillFiles = policySkillPaths(policy, reviewSetup);
  const [brief, reviewPrompt, reviewGate, routes, ...skills] = await Promise.all(
    [policy.brief, policy.reviewPrompt, policy.reviewGate, routesPath, ...skillFiles].map(p => readFile(p)));
  return canonicalPolicyDigest({ policy, reviewSetup, brief, reviewPrompt, reviewGate,
    routes: JSON.parse(routes.toString()), skills });
}

// In-memory board double with honest CAS semantics: `vb label` evaluates the
// --if preconditions against live labels, mutates on success, and `vb read`
// reports the post-write state. Records every call.
function fakeBoard(seed) {
  const store = new Map(seed.map(task => [task.id, structuredClone(task)]));
  const calls = [];
  const json = value => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
  const error = reason => ({ code: 0, stdout: JSON.stringify({ status: 'error', reason }), stderr: '' });
  const message = task => ({ id: task.id, channel: task.channel, labels: { ...task.labels },
    task: { state: task.state, owner: task.owner } });
  const exec = async (file, args) => {
    calls.push([...args]);
    if (args[0] === 'tasks') {
      const labelArgs = args.flatMap((arg, i) => args[i - 1] === '--label' ? [arg] : []);
      if (store.pages) {
        const after = args.includes('--after') ? args[args.indexOf('--after') + 1] : null;
        const index = after === null ? 0 : Number(after);
        const page = store.pages[index];
        return json({ tasks: page.map(task => ({ message: message(task) })),
          cursor: index + 1 < store.pages.length ? String(index + 1) : '' });
      }
      const matched = [...store.values()].filter(task =>
        labelArgs.every(pair => {
          const eq = pair.indexOf('=');
          return task.labels[pair.slice(0, eq)] === pair.slice(eq + 1);
        }));
      return json({ tasks: matched.map(task => ({ message: message(task) })), cursor: '' });
    }
    if (args[0] === 'label') {
      const [id, ...rest] = args.slice(1);
      const task = store.get(id);
      if (!task) return error('message_not_found');
      const preconditions = rest.flatMap((arg, i) => rest[i - 1] === '--if' ? [arg] : []);
      for (const pair of preconditions) {
        const eq = pair.indexOf('=');
        if (task.labels[pair.slice(0, eq)] !== pair.slice(eq + 1)) return error('label_precondition_failed');
      }
      for (const arg of rest) {
        if (arg.startsWith('--') || preconditions.includes(arg)) continue;
        const eq = arg.indexOf('=');
        if (eq > 0) task.labels[arg.slice(0, eq)] = arg.slice(eq + 1);
      }
      return json({ id });
    }
    if (args[0] === 'read') {
      const task = store.get(args[1]);
      if (!task) return error('message_not_found');
      return json({ message: message(task) });
    }
    throw new Error(`unexpected vb invocation: ${args.join(' ')}`);
  };
  return { exec, calls, store };
}

const boardTask = (id, overrides = {}) => {
  const { beforeDigest, state, ...rest } = overrides;
  return {
    id, channel: 'ops', state: state ?? 'ready', owner: 'local:user:test',
    labels: { queue: 'test-q', finish: 'verified', profile_id: 'default', repo_id: 'r',
      policy_digest: beforeDigest ?? 'x'.repeat(64), 'board.task': state ?? 'ready' },
    ...rest,
  };
};

const applyArgs = f => ['--prepare', f.candidate, '--slot-policy', f.policy, '--apply', '--state', f.state];

test('prepare validates and computes the canonical before/after digests with a leaf diff', async t => {
  const f = await fixture(t);
  const activePolicy = JSON.parse(await readFile(f.policy, 'utf8'));
  const changed = f.makePolicy({ waitMs: 1234 });
  changed.profiles.default.checks = [{ image: `sha256:${'c'.repeat(64)}`, argv: ['node', '--test'], cwd: '.', timeoutMs: 5 }];
  await f.writeJson(f.candidate, changed);
  const result = await runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {}, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'prepare');
  assert.equal(result.before.digest, await referenceDigest(activePolicy));
  assert.match(result.before.digest, /^[0-9a-f]{64}$/);
  assert.notEqual(result.after.digest, result.before.digest);
  assert.equal(result.digestChanged, true);
  assert.equal(result.bytesIdentical, false);
  const paths = result.diff.map(entry => entry.path);
  assert.ok(paths.includes('waitMs'));
  assert.ok(paths.includes('profiles.default.checks[0].image'));
  assert.equal(result.diff.find(entry => entry.path === 'waitMs').after, '1234');
});

test('prepare is byte/digest-stable for an identical candidate', async t => {
  const f = await fixture(t);
  await writeFile(f.candidate, await readFile(f.policy));
  const result = await runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {}, now: NOW });
  assert.equal(result.digestChanged, false);
  assert.equal(result.bytesIdentical, true);
  assert.deepEqual(result.diff, []);
});

test('prepare fails closed on invalid input policies and paths', async t => {
  const f = await fixture(t);
  await writeFile(f.candidate, '{not json');
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
    /policy_json_invalid/);

  await f.writeJson(f.candidate, {});
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
    /policy_bb_missing/);

  const badReview = f.makePolicy();
  badReview.profiles.default.review = { provider: 'bogus', model: 'nope', reasoningLevel: 'medium' };
  await f.writeJson(f.candidate, badReview);
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
    /model_not_approved/);

  // Past the model matrix but not an approved review admission: fail-closed.
  const unapproved = f.makePolicy();
  unapproved.profiles.default.review = { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'high' };
  await f.writeJson(f.candidate, unapproved);
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
    /not approved|model_not_approved/);

  await assert.rejects(runMigration(['--prepare', join(f.root, 'missing.json'), '--slot-policy', f.policy], { env: {} }),
    /path_missing|non_canonical/);

  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 99 }));
  const link = join(f.root, 'linked.json');
  await symlink(f.candidate, link);
  await assert.rejects(runMigration(['--prepare', link, '--slot-policy', f.policy], { env: {} }),
    /non_canonical_or_symlink_path/);
});

test('prepare refuses a candidate that re-purposes the slot identity', async t => {
  const f = await fixture(t);
  for (const mutate of [
    p => { p.channel = 'other'; },
    p => { p.owner = 'local:user:other'; },
    p => { p.label.value = 'other-q'; },
    p => { p.route.repoId = 'other-repo'; },
    p => { p.route.finish = 'deployed'; },
    p => { p.route.checkProfile = 'other'; },
  ]) {
    const candidate = f.makePolicy({ waitMs: 42 });
    mutate(candidate);
    if (candidate.route.checkProfile === 'other') candidate.profiles.other = candidate.profiles.default;
    await f.writeJson(f.candidate, candidate);
    await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
      /slot_identity_changed/);
  }
  const moved = f.makePolicy({ waitMs: 42 });
  moved.route.worktree = f.ops;
  await f.writeJson(f.candidate, moved);
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
    /slot_identity_changed|path_inside_worktree/);
});

test('operator policyDigest override wins but invalid overrides fail closed', async t => {
  const f = await fixture(t);
  const pinned = 'f'.repeat(64);
  await f.writeJson(f.candidate, f.makePolicy({ policyDigest: pinned }));
  const result = await runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} });
  assert.equal(result.after.digest, pinned);
  assert.equal(result.after.source, 'override');
  await f.writeJson(f.candidate, f.makePolicy({ policyDigest: 'not-hex' }));
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {} }),
    /policy_digest_invalid/);
});

test('attemptStatus classifies WAL phases fail-closed', async t => {
  const f = await fixture(t);
  const wal = join(f.state, 'attempt.json');
  assert.deepEqual(await attemptStatus(f.state), { active: false, status: 'absent' });
  await writeFile(wal, 'null');
  assert.deepEqual(await attemptStatus(f.state), { active: false, status: 'idle' });
  for (const phase of ['done', 'lease_lost']) {
    await writeFile(wal, JSON.stringify({ phase }));
    assert.deepEqual(await attemptStatus(f.state), { active: false, status: phase });
  }
  for (const phase of ['claiming', 'launching', 'resuming', 'reclaiming', 'working', 'cooldown_wait',
    'checking', 'returning', 'blocking', 'hold', 'uncertain']) {
    await writeFile(wal, JSON.stringify({ phase }));
    assert.equal((await attemptStatus(f.state)).active, true, phase);
  }
  await writeFile(wal, '{broken');
  assert.equal((await attemptStatus(f.state)).status, 'unparseable');
  await writeFile(wal, '42');
  assert.equal((await attemptStatus(f.state)).status, 'malformed');
  await writeFile(wal, '{}');
  assert.equal((await attemptStatus(f.state)).status, 'unknown');
});

test('apply refuses while any live or resumable attempt exists, with zero effects', async t => {
  const f = await fixture(t);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 77 }));
  const before = await readFile(f.policy);
  for (const phase of ['working', 'hold', 'uncertain', 'claiming', 'checking']) {
    await writeFile(join(f.state, 'attempt.json'), JSON.stringify({ phase }));
    await assert.rejects(runMigration(applyArgs(f), { env: {}, exec: assert.fail, now: NOW }),
      new RegExp(`attempt_active:${phase}`));
    assert.deepEqual(await readFile(f.policy), before);
  }
  await writeFile(join(f.state, 'attempt.json'), '{broken');
  await assert.rejects(runMigration(applyArgs(f), { env: {}, exec: assert.fail, now: NOW }), /attempt_active/);
});

test('apply backs up, atomically swaps, migrates only migratable labels and writes a receipt', async t => {
  const f = await fixture(t);
  const activePolicy = JSON.parse(await readFile(f.policy, 'utf8'));
  const beforeDigest = await referenceDigest(activePolicy);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 4321 }));
  const candidateBytes = await readFile(f.candidate);
  const activeBytes = await readFile(f.policy);
  const foreign = boardTask('14', { beforeDigest });
  foreign.owner = 'local:user:someone-else';
  const board = fakeBoard([
    boardTask('11', { beforeDigest }),
    boardTask('12', { beforeDigest, state: 'waiting' }),
    boardTask('13', { beforeDigest, state: 'claimed' }),
    foreign,
    boardTask('15', { beforeDigest, state: 'blocked' }),
  ]);
  const result = await runMigration(applyArgs(f), { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'apply');
  // Exact-byte install and byte-faithful backup.
  assert.deepEqual(await readFile(f.policy), candidateBytes);
  assert.deepEqual(await readFile(result.backup), activeBytes);
  assert.ok(result.backup.startsWith(`${f.policy}.backup-20261202100000-${beforeDigest.slice(0, 8)}`));
  // Only ready/waiting/blocked cards of this slot moved; claimed and foreign cards untouched.
  assert.deepEqual(result.labelMigration.migrated.map(entry => entry.id).sort(), ['11', '12', '15']);
  assert.equal(result.labelMigration.failed.length, 0);
  const labelCalls = board.calls.filter(args => args[0] === 'label');
  assert.equal(labelCalls.length, 3);
  for (const call of labelCalls) {
    assert.ok(call.includes(`policy_digest=${result.after.digest}`));
    assert.ok(call.includes('--if'));
    assert.ok(call.includes(`policy_digest=${beforeDigest}`));
    assert.ok(call.includes('--url'));
  }
  for (const id of ['11', '12', '15']) {
    assert.equal(board.store.get(id).labels.policy_digest, result.after.digest);
  }
  assert.equal(board.store.get('13').labels.policy_digest, beforeDigest, 'claimed card never moves');
  assert.equal(board.store.get('14').labels.policy_digest, beforeDigest, 'foreign card never moves');
  assert.deepEqual(result.labels.skipped.map(entry => entry.id), ['13']);
  // Receipt: honest typed record, no secret material.
  const receipt = JSON.parse(await readFile(result.receipt, 'utf8'));
  assert.equal(receipt.kind, 'policy_migration');
  assert.equal(receipt.mode, 'apply');
  assert.equal(receipt.before.digest, beforeDigest);
  assert.equal(receipt.after.digest, result.after.digest);
  assert.equal(receipt.labels.migrated.length, 3);
  assert.equal(receipt.labels.channel, 'ops');
  assert.equal(receipt.backup, result.backup);
});

test('apply is a no-op for a byte-identical candidate', async t => {
  const f = await fixture(t);
  await writeFile(f.candidate, await readFile(f.policy));
  const board = fakeBoard([]);
  const result = await runMigration(applyArgs(f), { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.noop, true);
  assert.equal(result.backup, undefined);
  assert.equal(board.calls.length, 0);
});

test('apply with unchanged digest swaps bytes without touching the board', async t => {
  const f = await fixture(t);
  const activeText = await readFile(f.policy, 'utf8');
  const active = JSON.parse(activeText);
  const text = `${JSON.stringify(active, null, 4)}\n`;
  assert.notEqual(text, activeText);
  await writeFile(f.candidate, text);
  const board = fakeBoard([]);
  const result = await runMigration(applyArgs(f), { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.digestChanged, false);
  assert.equal((await readFile(f.policy)).toString(), text);
  assert.equal(board.calls.filter(args => args[0] === 'label').length, 0);
  assert.ok(result.receipt);
});

test('partial label migration failure is receipted and fails the run honestly', async t => {
  const f = await fixture(t);
  const activePolicy = JSON.parse(await readFile(f.policy, 'utf8'));
  const beforeDigest = await referenceDigest(activePolicy);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 5 }));
  const board = fakeBoard([boardTask('21', { beforeDigest }), boardTask('22', { beforeDigest })]);
  const inner = board.exec;
  board.exec = async (file, args) => {
    if (args[0] === 'label' && args[1] === '21') {
      return { code: 0, stdout: JSON.stringify({ status: 'error', reason: 'label_precondition_failed' }), stderr: '' };
    }
    return inner(file, args);
  };
  const result = await runMigration(applyArgs(f), { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.ok, false);
  assert.deepEqual(result.labelMigration.failed, [{ id: '21', error: 'label_label_precondition_failed' }]);
  assert.deepEqual(result.labelMigration.migrated, [{ id: '22' }]);
  const receipt = JSON.parse(await readFile(result.receipt, 'utf8'));
  assert.equal(receipt.labels.failed.length, 1);
  assert.equal(receipt.labels.migrated.length, 1);
  // The policy file itself was still swapped: the receipt is the exact partial state.
  assert.deepEqual(await readFile(f.policy), await readFile(f.candidate));
});

test('apply dry-run scans the board read-only and writes nothing', async t => {
  const f = await fixture(t);
  const activePolicy = JSON.parse(await readFile(f.policy, 'utf8'));
  const beforeDigest = await referenceDigest(activePolicy);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 6 }));
  const before = await readFile(f.policy);
  const board = fakeBoard([boardTask('31', { beforeDigest })]);
  const result = await runMigration([...applyArgs(f), '--dry-run'], { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.dryRun, true);
  assert.deepEqual(result.labels.migrate.map(task => task.id), ['31']);
  assert.equal(result.backup, undefined);
  assert.equal(result.receipt, undefined);
  assert.deepEqual(await readFile(f.policy), before);
  assert.equal(board.calls.filter(args => args[0] === 'label').length, 0);
});

test('board scan paginates until the cursor stops', async t => {
  const f = await fixture(t);
  const activePolicy = JSON.parse(await readFile(f.policy, 'utf8'));
  const beforeDigest = await referenceDigest(activePolicy);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 7 }));
  const first = boardTask('41', { beforeDigest });
  const second = boardTask('42', { beforeDigest });
  const board = fakeBoard([first, second]);
  board.store.pages = [[first], [second]];
  const result = await runMigration(applyArgs(f), { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.ok, true);
  assert.deepEqual(result.labelMigration.migrated.map(entry => entry.id).sort(), ['41', '42']);
  const scans = board.calls.filter(args => args[0] === 'tasks');
  assert.equal(scans.length, 2);
  assert.ok(scans[1].includes('--after'));
});

test('rollback restores the backup bytes and migrates labels back', async t => {
  const f = await fixture(t);
  // Simulate an applied migration: active carries waitMs 999, backup is the original.
  const original = JSON.parse(await readFile(f.policy, 'utf8'));
  const backupPath = join(f.root, 'policy.json.backup-x');
  await writeFile(backupPath, await readFile(f.policy));
  const rolled = f.makePolicy({ waitMs: 999 });
  await f.writeJson(f.policy, rolled);
  const rolledDigest = await referenceDigest(rolled);
  const originalDigest = await referenceDigest(original);
  const board = fakeBoard([boardTask('51', { beforeDigest: rolledDigest })]);
  const result = await runMigration(
    ['--rollback', backupPath, '--slot-policy', f.policy, '--state', f.state], { env: {}, exec: board.exec, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'rollback');
  assert.equal(result.before.digest, rolledDigest);
  assert.equal(result.after.digest, originalDigest);
  assert.deepEqual(await readFile(f.policy), await readFile(backupPath));
  assert.equal(board.store.get('51').labels.policy_digest, originalDigest);
  const receipt = JSON.parse(await readFile(result.receipt, 'utf8'));
  assert.equal(receipt.mode, 'rollback');
  assert.equal(receipt.labels.migrated.length, 1);
});

test('rollback fails closed on an invalid backup and touches nothing', async t => {
  const f = await fixture(t);
  const backupPath = join(f.root, 'broken-backup.json');
  await writeFile(backupPath, '{"bb":');
  const before = await readFile(f.policy);
  await assert.rejects(runMigration(['--rollback', backupPath, '--slot-policy', f.policy, '--state', f.state],
    { env: {}, exec: assert.fail }), /policy_json_invalid/);
  await writeFile(backupPath, '{}');
  await assert.rejects(runMigration(['--rollback', backupPath, '--slot-policy', f.policy, '--state', f.state],
    { env: {}, exec: assert.fail }), /policy_bb_missing/);
  assert.deepEqual(await readFile(f.policy), before);
});

test('rollback recovers even when the active file is corrupted', async t => {
  const f = await fixture(t);
  const backupPath = join(f.root, 'good-backup.json');
  await writeFile(backupPath, await readFile(f.policy));
  await writeFile(f.policy, '{{{corrupted');
  const result = await runMigration(['--rollback', backupPath, '--slot-policy', f.policy, '--state', f.state],
    { env: {}, exec: assert.fail, now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.before.digest, null);
  assert.equal(result.labelsNote, 'active policy unreadable — label migration skipped');
  assert.deepEqual(await readFile(f.policy), await readFile(backupPath));
  const receipt = JSON.parse(await readFile(result.receipt, 'utf8'));
  assert.equal(receipt.before.digest, null);
});

test('no secret material enters the receipt even when the environment carries it', async t => {
  const f = await fixture(t);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 8 }));
  const secret = 'super-secret-token-value';
  const board = fakeBoard([]);
  const result = await runMigration(applyArgs(f),
    { env: { DF_SECRET_TOKEN: secret }, exec: board.exec, now: NOW });
  assert.equal(result.ok, true);
  const receiptText = await readFile(result.receipt, 'utf8');
  assert.ok(!receiptText.includes(secret));
  assert.ok(!JSON.stringify(result).includes(secret));
});

test('usage errors and missing state are typed', async t => {
  const f = await fixture(t);
  await assert.rejects(runMigration([], { env: {} }), /usage_error/);
  await assert.rejects(runMigration(['--slot-policy', f.policy], { env: {} }), /usage_error/);
  await assert.rejects(runMigration(['--prepare', f.candidate, '--slot-policy', f.policy, '--apply'], { env: {} }),
    /state_required/);
  await assert.rejects(runMigration(['stray'], { env: {} }), /usage_error/);
});

test('diffPolicies handles nesting, arrays, additions and removals deterministically', () => {
  const diff = diffPolicies({ a: { b: [1, 2], c: 'x' }, d: 1 }, { a: { b: [1, 3, 4], c: 'x' }, e: 2 });
  assert.deepEqual(diff.map(entry => entry.path), ['a.b[1]', 'a.b[2]', 'd', 'e']);
  assert.deepEqual(diff.find(entry => entry.path === 'd'), { path: 'd', before: '1' });
  assert.deepEqual(diff.find(entry => entry.path === 'e'), { path: 'e', after: '2' });
  assert.deepEqual(diffPolicies({ a: 1 }, { a: 1 }), []);
});

test('partitionTasks scopes strictly and tolerates malformed entries', () => {
  const scope = { channel: 'ops', owner: 'o', labelKey: 'queue', labelValue: 'q',
    finish: 'verified', profile: 'p', repoId: 'r' };
  const before = 'a'.repeat(64);
  const base = { queue: 'q', finish: 'verified', profile_id: 'p', repo_id: 'r', policy_digest: before };
  const entry = (id, state, labels = base, owner = 'o', channel = 'ops') =>
    ({ message: { id, channel, labels, task: { state, owner } } });
  const { migrate, skipped } = partitionTasks([
    entry('1', 'ready'), entry('2', 'waiting'), entry('3', 'blocked'),
    entry('4', 'claimed'), entry('5', 'ready', { ...base, queue: 'other' }),
    entry('6', 'ready', { ...base, policy_digest: 'b'.repeat(64) }),
    entry('7', 'ready', base, 'other-owner'),
    entry('bad', 'ready'),
    { message: null }, {},
  ], scope, before);
  assert.deepEqual(migrate.map(task => task.id), ['1', '2', '3']);
  assert.deepEqual(skipped.map(item => item.id), ['4', 'bad', null, null]);
  assert.equal(skipped[0].reason, 'state_claimed');
});

test('migration digest is exactly the digest factory-enqueue pins on cards', async t => {
  const f = await fixture(t);
  const enqueue = await buildEnqueuePlan({
    'board-url': 'https://board.example', channel: 'ops', text: 'T',
    'repo-id': 'r', profile: 'default', finish: 'verified',
    label: ['queue=test-q', 'allowed_paths=src/'], policy: f.policy, worktree: f.worktree }, {});
  const result = await runMigration(['--prepare', f.policy, '--slot-policy', f.policy], { env: {}, now: NOW });
  assert.equal(result.before.digest, enqueue.labels.policy_digest);
  assert.match(result.before.digest, /^[0-9a-f]{64}$/);
});

test('CLI prepare prints JSON and usage failure exits typed', async t => {
  const f = await fixture(t);
  await f.writeJson(f.candidate, f.makePolicy({ waitMs: 10 }));
  const prepare = await execFileAsync(process.execPath,
    [CLI, '--prepare', f.candidate, '--slot-policy', f.policy, '--json'], { encoding: 'utf8' });
  const report = JSON.parse(prepare.stdout);
  assert.equal(report.mode, 'prepare');
  assert.match(report.before.digest, /^[0-9a-f]{64}$/);
  let failure;
  try {
    await execFileAsync(process.execPath, [CLI], { encoding: 'utf8' });
  } catch (error) {
    failure = error;
  }
  assert.ok(failure, 'usage failure must exit non-zero');
  assert.equal(failure.code, 2);
  assert.match(failure.stderr, /policy-migrate: usage_error/);
});

test('prepare reports the actual v2 label used for admission instead of the v1 compatibility value', async t => {
  const f = await fixture(t);
  const policy = f.makePolicy({ policyDigestVersion: 'v2' });
  await f.writeJson(f.candidate, policy);
  const result = await runMigration(['--prepare', f.candidate, '--slot-policy', f.policy], { env: {}, now: NOW });
  const routes = JSON.parse(await readFile(join(f.ops, 'routes.json'), 'utf8'));
  const expected = invariantPolicyDigest({ policy, brief: await readFile(policy.brief),
    reviewPrompt: await readFile(policy.reviewPrompt), reviewGate: await readFile(policy.reviewGate), routes });
  assert.notEqual(expected, await referenceDigest(policy));
  assert.equal(result.after.digest, expected);
});

test('manual HC enqueue refuses unclaimable or misbound cards before invoking Board', async t => {
  const f = await fixture(t);
  const labels = ['queue=test-q', 'allowed_paths=src/'];
  const request = { 'board-url': 'https://board.example', channel: 'ops', text: 'Check this request',
    'repo-id': 'r', profile: 'default', finish: 'verified', label: labels, policy: f.policy, worktree: f.worktree };
  for (const [patch, code] of [
    [{ label: [labels[0]] }, 'allowed_paths_required'],
    [{ label: [...labels, 'allowed_paths=other/'] }, 'allowed_paths_duplicate'],
    [{ 'spec-digest': 'b'.repeat(64) }, 'spec_digest_mismatch'],
    [{ channel: 'other' }, 'card_route_mismatch'],
    [{ 'repo-id': 'other' }, 'card_route_mismatch'],
    [{ label: [labels[1], 'queue=other'] }, 'card_route_mismatch'],
  ]) await assert.rejects(buildEnqueuePlan({ ...request, ...patch }), new RegExp(code));
  const policy = f.makePolicy();
  policy.route.required = ['release_train'];
  await f.writeJson(f.policy, policy);
  await assert.rejects(buildEnqueuePlan(request), /card_route_mismatch/);
  let touched;
  const result = await buildEnqueuePlan({ ...request, touch: ['docs/'], label: [...labels, 'release_train=unit'] }, {
    checkBranchDrift: async ({ touchPaths }) => { touched = touchPaths; return { driftDetected: false }; },
  });
  assert.equal(result.labels.release_train, 'unit');
  assert.deepEqual(touched, ['docs/', 'src/']);
});
