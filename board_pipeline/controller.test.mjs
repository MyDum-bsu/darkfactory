import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { advance, classifyFailureAction, MAX_TRANSIENT_LEASE_FAILURES } from './controller.mjs';
import { answerBytes, signedAnswerVerifier } from './question-gate.mjs';
import { scopeLockedBoard } from './daemon.mjs';
import { hcCardAdmission, createScopeFenceReader } from './run-transport.mjs';
import { l1ScopeCandidates } from './run-isolated.mjs';
import { nativeBoardPort } from './native-board.mjs';
import { loadSdk } from './sdk.mjs';
import { memoryBoardSdk } from './board-test-fixture.mjs';
import * as ws from './worker-selector.mjs';

const workerSelector = (over = {}) => ({ ...ws, ...over });

test('checkpoint is a phase-bound observation, never a handoff or a gate receipt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  const inbox = await mkdtemp(join(tmpdir(), 'checkpoint-'));
  t.after(() => rm(inbox, { recursive: true, force: true }));
  x.cfg.checkpointInbox = inbox;
  const events = [];
  x.cfg.eventBus = { emit: event => events.push(event) };
  const checkpoints = () => events.filter(e => e.kind === 'checkpoint').map(e => e.checkpoint);
  const { attemptId } = await x.tick();
  const cp = async () => (await x.cfg.state.load()).checkpoint;
  assert.deepEqual(checkpoints().map(c => c.phase), ['claiming', 'launching', 'working']);
  assert.deepEqual(await cp(), checkpoints().at(-1));
  assert.match((await cp()).text, /working.*round 1/i);

  const dir = join(inbox, attemptId);
  await mkdir(dir);
  const path = join(dir, 'checkpoint.json');
  const put = async text => {
    await writeFile(join(dir, 'next'), JSON.stringify({ text, source: 'controller', phase: 'done',
      updatedAt: 'spoofed', candidate_sha: 'a'.repeat(40) }));
    await rename(join(dir, 'next'), path);
  };
  const old = await cp();
  for (const invalid of [null, false, {}, '', '\0 \0', '\x1b[32m\n\x07']) {
    await put(invalid);
    await x.tick();
    assert.deepEqual(await cp(), old);
  }
  const foreign = join(inbox, 'foreign');
  await writeFile(foreign, JSON.stringify({ text: 'wrong file' }));
  await symlink(foreign, join(dir, 'next'));
  await rename(join(dir, 'next'), path);
  await x.tick();
  assert.deepEqual(await cp(), old);
  for (const n of [1, 137, 138, 139, 140, 141]) {
    t.mock.timers.tick(5_000);
    await put('\x1b[31mA\x1b[0m\r\n' + '\u{1f527}'.repeat(n));
    assert.equal((await x.tick()).phase, 'working');
    const text = 'A ' + '\u{1f527}'.repeat(Math.min(n, 138));
    assert.deepEqual(await cp(), { text, phase: 'working', source: 'worker', updatedAt: new Date().toISOString() });
    assert.deepEqual(checkpoints().at(-1), await cp());
    assert.equal(x.effects.verify, 0);
  }
  const count = checkpoints().length;
  t.mock.timers.tick(4_999);
  await put((await cp()).text);
  await x.tick();
  assert.equal(checkpoints().length, count);
  assert.notEqual((await cp()).updatedAt, new Date().toISOString());
  t.mock.timers.tick(1);
  await put((await cp()).text);
  await x.tick();
  assert.equal(checkpoints().length, count + 1);
  assert.equal((await cp()).updatedAt, new Date().toISOString());

  const verify = x.cfg.verify;
  x.cfg.verify = async (a, s, options, stage) => {
    assert.equal((await cp()).phase, 'checking');
    assert.equal((await cp()).source, 'controller');
    for (const [id, label] of [['scope', /scope fence/i], ['tamper', /tamper/i], ['l1', /L1/], ['l2', /L2/]]) {
      await stage(id);
      assert.match((await cp()).text, label);
      assert.deepEqual(checkpoints().at(-1), await cp());
    }
    return verify(a, s, options);
  };
  x.submit('b');
  assert.equal((await x.tick()).phase, 'working');
  assert.match((await cp()).text, /working.*round 2/i);
  await x.tick();
  assert.equal((await cp()).source, 'controller', 'old inbox file is not progress on the next round');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal((await cp()).phase, 'done');
  assert.deepEqual(checkpoints().at(-1), await cp());
  assert.equal(events.at(-1).kind, 'completed');
});

test('checkpoint CLI atomically replaces only the advisory file in an explicit attempt inbox', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'checkpoint-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../ops/df-checkpoint.mjs', import.meta.url));
  assert.ok(existsSync(cli), 'missing worker checkpoint command');
  for (const text of ['First pass', 'Second pass']) {
    execFileSync(process.execPath, [cli, '--inbox', dir, '--text', text]);
    assert.deepEqual(JSON.parse(await readFile(join(dir, 'checkpoint.json'))), { text });
    assert.deepEqual(await readdir(dir), ['checkpoint.json']);
  }
});

// Детерминированный check-контейнер (rootless Docker, --network=none) не
// содержит приватного host-SDK: там тесты идут на in-memory Board той же
// формы. На хосте с установленным SDK — как и раньше через loadSdk.
function sdk() {
  try {
    return loadSdk();
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return memoryBoardSdk();
  }
}

async function lab(t, finish = 'verified') {
  const { board, local } = sdk();
  const backend = local({ memory: true });
  t.after(() => backend.close());
  const handle = board({ backend });
  await handle.createChannel('pilot');
  const { task } = await handle.tasks.create('pilot', { text: 'Synthetic work', noSync: true });
  const route = { taskId: task.id, base: 'a'.repeat(40), policyVersion: 'lab-1', checkProfile: 'fixture',
    worktree: '/synthetic', finish };
  let stored;
  let candidate;
  let wireTaskId;
  let turnSeq = 0;
  const effects = { spawn: 0, feedback: [], verify: 0, attempts: [] };
  const cfg = {
    route, authorize: async () => true, state: { load: async () => structuredClone(stored), save: async value => { stored = structuredClone(value); } },
    board: nativeBoardPort(handle, { channel: 'pilot', lease: 30 }),
    bb: { async spawn() { effects.spawn++; return { threadId: 'thr_fixture' }; },
      async freshRework(packet) { effects.feedback.push(packet); return { threadId: `thr_fresh${effects.feedback.length}` }; },
      async feedback(packet) { effects.feedback.push(packet); return { confirmed: true }; } },
    submissions: { async read(attempt, after) {
      if (turnSeq <= after) return;
      return { turnSeq, submission: candidate && {
        task_id: wireTaskId ?? task.id, epoch: attempt.epoch, attempt_id: attempt.attempt_id,
        worker_thread_id: attempt.bb_thread_id, candidate_sha: candidate,
      } };
    } },
    async verify(attempt, submission) {
      effects.verify++;
      effects.attempts.push(structuredClone(attempt));
      if (submission.candidate_sha.startsWith('b')) return { outcome: 'rework', reason: 'real_test_failed' };
      if (finish === 'deployed') return { outcome: 'verified', receipt: { settle: 'deferred' } };
      await cfg.board.complete(attempt.task_id, attempt.epoch,
        { sha: submission.candidate_sha, subject_digest: 'a'.repeat(64) });
      return { outcome: 'verified', receipt: { settle: 'completed' } };
    },
  };
  const shaOf = ch => typeof ch === 'string' && /^[0-9a-f]{40}$/.test(ch) ? ch : ch?.repeat(40);
  return { cfg, handle, effects, submit: (ch, id) => { candidate = shaOf(ch); wireTaskId = id; turnSeq++; },
    tick: () => advance(cfg), inspect: () => cfg.board.lookup(task.id) };
}

// Очередный (queue-driven) слот: маршрут без taskId, допуск по allowlist, две связанные карточки.
async function queueLab(t, { finish = 'verified', owner = 'board:client', labels = CONTRACT, extra } = {}) {
  const { board, local } = sdk();
  const backend = local({ memory: true });
  t.after(() => backend.close());
  const handle = board({ backend });
  await handle.createChannel('pilot');
  const seen = { claim: 0 };
  const ported = {
    ...handle,
    tasks: {
      ...handle.tasks,
      claim: async (...args) => { seen.claim++; return handle.tasks.claim(...args); },
    },
  };
  const created = [];
  if (labels !== null || extra === 'held') {
    const { task } = await handle.tasks.create('pilot', { text: 'Head card', noSync: true,
      labels: { ...(labels ?? CONTRACT), queue: 'vs1', finish } });
    created.push(task);
  }
  if (extra === 'dependent' || extra === 'held') {
    const { task } = await handle.tasks.create('pilot', { text: 'Dependent card',
      needs: created.length ? [created[0].id] : [], noSync: true,
      labels: { ...CONTRACT, queue: 'vs1', finish } });
    created.push(task);
  }
  if (extra === 'held') {
    // Чужой писатель держит голову: ready в очереди нет, зависимая остаётся waiting.
    await handle.tasks.claim(created[0].id);
  }
  const route = { allowlist: { owner, label: { key: 'queue', value: 'vs1' } }, base: 'a'.repeat(40),
    policyVersion: 'lab-1', checkProfile: 'pilot', worktree: '/synthetic', finish };
  let stored;
  let candidate;
  let wireTaskId;
  let turnSeq = 0;
  const effects = { spawn: 0, feedback: [], verify: 0, attempts: [] };
  const cfg = {
    route, authorize: async () => true,
    state: { load: async () => structuredClone(stored), save: async value => { stored = structuredClone(value); } },
    board: nativeBoardPort(ported, { channel: 'pilot', lease: 30 }),
    bb: { async spawn() { effects.spawn++; return { threadId: `thr_queue${effects.spawn}` }; },
      async feedback(packet) { effects.feedback.push(packet); return { confirmed: true }; } },
    submissions: { async read(attempt, after) {
      if (turnSeq <= after) return;
      return { turnSeq, submission: candidate && {
        task_id: wireTaskId ?? attempt.task_id, epoch: attempt.epoch, attempt_id: attempt.attempt_id,
        worker_thread_id: attempt.bb_thread_id, candidate_sha: candidate,
      } };
    } },
    async verify(attempt, submission) {
      effects.verify++;
      effects.attempts.push(structuredClone(attempt));
      if (submission.candidate_sha.startsWith('b')) return { outcome: 'rework', reason: 'real_test_failed' };
      await cfg.board.complete(attempt.task_id, attempt.epoch,
        { sha: submission.candidate_sha, subject_digest: 'a'.repeat(64) });
      return { outcome: 'verified', receipt: { settle: 'completed' } };
    },
  };
  const card = index => handle.thread(created[index].id, { limit: 1 }).then(({ message }) => message.task);
  return { cfg, handle, effects, seen, route, card, headId: () => created[0]?.id,
    submit: (ch, id) => { candidate = typeof ch === 'string' && /^[0-9a-f]{40}$/.test(ch)
      ? ch : ch?.repeat(40);
      wireTaskId = id; turnSeq++; },
    tick: () => advance(cfg), reset: () => { stored = undefined; } };
}

for (const [path, automatic, ruling] of [['docs/MVP_EVAL_REPORT.md', true], ['docs/config/settings.md', false],
  ['snapshots/migrations/version.json', false], ['docs/not-cited.md', false], ['docs/denied.md', false, 'deny'],
  ['docs/advisory.md', false, 'shadow']]) {
  test(`scope expansion: first L1 failure, classified approval and durable scope (${path})`, async t => {
    const x = await queueLab(t, { labels: { ...CONTRACT, allowed_paths: 'data/' } });
    const cited = path === 'docs/not-cited.md' ? 'docs/other.md' : path;
    const sha = 'b'.repeat(40);
    x.cfg.verify = async () => ({ outcome: 'rework', reason: 'local_checks_failed', feedback: { scopeCandidates: [cited] } });
    const principal = 'board:client';
    x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot', isolatedQuestionOwner: true });
    x.cfg.questionGate = { principal, ttlMs: 10000, now: () => 1000, capture: async () => sha };
    let judged = 0;
    x.cfg.scopeJudge = async ({ prompt }) => { judged++; return { outcome: 'RESOLVED', mode: ruling === 'shadow' ? 'shadow' : 'live',
      citation: { verbatim_quote: ruling === 'deny' ? 'Decline' : prompt, source_id: 'verified-test-decision' } }; };
    const journal = [];
    x.cfg.auditScopeGrant = async receipt => journal.push(structuredClone(receipt));
    const initial = await x.tick();
    x.submit('b');
    await x.tick();
    assert.match(x.effects.feedback[0].evidence.directive, /scope_expansion_request/);
    const read = x.cfg.submissions.read;
    x.cfg.submissions.read = async (...args) => { const packet = await read(...args);
      packet.submission.scope_expansion_request = { paths: [path], reason: 'Required output', evidence: `L1 cites ${path}` };
      return packet; };
    x.submit('b');
    const after = await x.tick();
    const wal = await x.cfg.state.load();
    assert.equal(judged, automatic || ruling ? 1 : 0);
    if (!automatic) {
      assert.equal(after.phase, 'awaiting_answer');
      assert.equal((await x.card(0)).blocked.kind, 'needs_input');
      const [action] = wal.question.options;
      assert.equal(action, `Approve +${path} & resume`);
      assert.equal(wal.scopeAdditions, undefined);
      if (path === 'docs/config/settings.md') {
        const keys = generateKeyPairSync('ed25519');
        const reply = { decision: action, answer: '' };
        reply.signature = sign(null, answerBytes(wal.question, reply), keys.privateKey).toString('base64url');
        Object.assign(x.cfg.questionGate, { canResume: async () => true, read: async () => reply,
          verify: signedAnswerVerifier({ principal, publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }) }) });
        assert.equal((await x.tick()).phase, 'resume_pending');
        assert.equal((await x.tick()).phase, 'expanding_scope');
        assert.equal((await x.tick()).phase, 'working');
        assert.deepEqual((await x.cfg.state.load()).scopeAdditions, [path]);
        assert.equal(x.effects.spawn, 1);
      }
    } else {
      assert.equal(after.phase, 'working');
      assert.equal(after.epoch, initial.epoch);
      assert.deepEqual(wal.scopeAdditions, [path]);
      assert.deepEqual(journal.map(({ sha, epoch, paths }) => ({ sha, epoch, paths })), [{ sha, epoch: initial.epoch, paths: [path] }]);
      assert.equal((await x.cfg.board.labels(x.headId())).allowed_paths, 'data/');
      assert.match((await x.cfg.board.labels(x.headId()))['factory.scope_expansion'], /docs\/MVP_EVAL_REPORT.md/);
      x.cfg.submissions.read = read;
      x.cfg.verify = async attempt => { assert.deepEqual(attempt.scopeAdditions, [path]); return { outcome: 'hold', reason: 'test_stop' }; };
      x.submit('c'); await x.tick();
      assert.equal((await x.cfg.state.load()).reason, 'test_stop');
    }
  });
}

test('an approval without a confirmed audit receipt cannot extend the WAL fence or notify the worker', async t => {
  const x = await queueLab(t, { labels: { ...CONTRACT, allowed_paths: 'src/' } });
  await x.tick();
  const wal = await x.cfg.state.load();
  await x.cfg.state.save({ ...wal, phase: 'expanding_scope', turnSeq: 1, scopeGrant: {
    sha: 'b'.repeat(40), request: { paths: ['docs/a.md'], reason: 'update', evidence: 'failed assertion' },
    approval: { citation: { source_id: 'test-decision' } } } });
  x.cfg.auditScopeGrant = async () => { throw new Error('journal unavailable'); };
  assert.equal((await x.tick()).reason, 'scope_receipt_unconfirmed');
  assert.equal((await x.cfg.state.load()).scopeAdditions, undefined);
  assert.equal((await x.cfg.board.labels(x.headId()))['factory.scope_expansion'], undefined);
  assert.deepEqual(x.effects.feedback, []);
});

test('derived and approved scope reservations survive a controller restart without overlapping another slot', async t => {
  const registry = await mkdtemp(join(tmpdir(), 'scope-grant-lock-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  const slot = (id, derivedPaths = []) => scopeLockedBoard({}, { registry, slot: id, repoId: 'repo', derivedPaths });
  const original = { taskId: '1', contract: { allowed_paths: 'src/' } };
  const other = allowed_paths => ({ taskId: '2', contract: { allowed_paths } });
  await slot('a', ['docs/report.md']).resume(original);
  await assert.rejects(slot('b').resume(other('docs/')), /scope_claim_conflict/);
  await slot('b').resume(other('snapshots/x'));
  const grant = { ...original, scopeAdditions: ['snapshots/x'] };
  await assert.rejects(slot('a', ['docs/report.md']).resume(grant), /scope_claim_conflict/);
  await slot('b').release({ taskId: '2' });
  await slot('a', ['docs/report.md']).resume(grant);
  await slot('a', ['docs/report.md']).resume(original);
  await assert.rejects(slot('b').resume(other('snapshots/x')), /scope_claim_conflict/);
});

test('catch-22 detector reads only failed SHA-bound evidence and exact committed regular artifacts', async t => {
  const tree = await mkdtemp(join(tmpdir(), 'scope-detect-'));
  t.after(() => rm(tree, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: tree, encoding: 'utf8' });
  git('init', '-q');
  await mkdir(join(tree, 'docs'));
  for (const path of ['report.md', 'allowed.md', 'derived.md']) await writeFile(join(tree, 'docs', path), 'committed');
  await symlink('report.md', join(tree, 'docs/link.md'));
  git('add', '.'); git('-c', 'user.email=test@example.org', '-c', 'user.name=Test', 'commit', '-qm', 'fixtures');
  const binding = { task_id: '12', candidate_sha: git('rev-parse', 'HEAD').trim() };
  const file = `checks-12-${binding.candidate_sha}-test.log`;
  const log = 'setting up docs/report.md\n\x1b[31mAssertionError: expected docs/report.md vs docs/missing.md, docs/link.md, docs/derived.md, docs/allowed.md\x1b[0m';
  await writeFile(join(tree, file), log);
  const evidence = { file, sha256: createHash('sha256').update(log).digest('hex'), exit: 1 };
  const check = () => l1ScopeCandidates({ binding, loc: { evidence: [evidence] }, git, root: tree,
    allowedPaths: ['docs/allowed.md'], derivedPaths: ['docs/derived.md'] });
  assert.deepEqual(await check(), ['docs/report.md']);
  evidence.exit = 0; assert.deepEqual(await check(), []);
  evidence.exit = 1; await writeFile(join(tree, file), log + 'more'); assert.deepEqual(await check(), []);
});

const CONTRACT = { spec_digest: 'a'.repeat(64), policy_digest: 'b'.repeat(64), repo_id: 'fixture-repo',
  profile_id: 'pilot' };

test('ready launches once, restart adopts the lease, red returns once and new SHA completes', async t => {
  const x = await lab(t);
  assert.equal((await x.tick()).phase, 'working');
  x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot' }); // empty adapter after restart
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.spawn, 1);
  x.submit('b');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.feedback.length, 1);
  assert.equal(x.effects.feedback[0].attempt.bb_thread_id, 'thr_fixture');
  assert.equal((await x.inspect()).state, 'claimed');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal((await x.inspect()).result.sha, 'c'.repeat(40));
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.effects.verify, 2);
});

for (const ports of ['worker', 'bb', 'both']) {
  test(`advance uses the runtime port (${ports}) without changing the thread envelope`, async t => {
    const x = await lab(t);
    if (ports !== 'bb') {
      x.cfg.worker = x.cfg.bb;
      if (ports === 'both') x.cfg.bb = { spawn: assert.fail, feedback: assert.fail };
      else delete x.cfg.bb;
    }
    assert.equal((await x.tick()).phase, 'working');
    x.submit('b');
    assert.equal((await x.tick()).phase, 'working');
    assert.equal(x.effects.spawn, 1);
    assert.equal(x.effects.feedback.length, 1);
    assert.equal(x.effects.feedback[0].attempt.bb_thread_id, 'thr_fixture');
  });
}

test('a completed first turn without a handoff blocks the card, not another spawn', async t => {
  const x = await lab(t);
  await x.tick();
  assert.equal((await x.tick()).phase, 'working');
  x.submit();
  assert.equal((await x.tick()).reason, 'worker_turn_finished_without_handoff');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal((await x.tick()).phase, 'hold');
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.effects.verify, 0);
});

test('after feedback an old completed turn is not treated as a missing new handoff', async t => {
  const x = await lab(t);
  await x.tick();
  x.submit('b');
  await x.tick();
  assert.equal((await x.tick()).phase, 'working');
  x.submit('b');
  assert.equal((await x.tick()).reason, 'worker_turn_finished_without_new_handoff');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(x.effects.feedback.length, 1);
  assert.equal(x.effects.verify, 1);
});

test('a safe integer Board id normalizes to the enrolled string, without weakening the binding', async t => {
  const x = await lab(t);
  await x.tick();
  x.submit('c', Number(x.cfg.route.taskId));
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.effects.verify, 1);
});

test('operator can recheck a previously rejected first envelope on the same held attempt', async t => {
  const x = await lab(t);
  const started = await x.tick();
  const record = await x.cfg.state.load();
  await x.cfg.state.save({ ...record, phase: 'hold', reason: 'invalid_or_stale_submission' });
  x.submit('c', Number(x.cfg.route.taskId));
  assert.equal((await x.tick()).phase, 'hold');
  x.cfg.recheckRejectedHandoff = true;
  const result = await x.tick();
  assert.equal(result.phase, 'done');
  assert.equal(result.epoch, started.epoch);
  assert.equal(result.threadId, started.threadId);
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.effects.verify, 1);
});

test('a recheck without a recorded attempt cannot claim or create a worker', async t => {
  const x = await lab(t);
  x.cfg.recheckRejectedHandoff = true;
  assert.equal((await x.tick()).reason, 'no_rejected_handoff_to_recheck');
  assert.equal(x.effects.spawn, 0);
  assert.equal((await x.inspect()).state, 'ready');
});

test('a legacy record without a turn watermark cannot mistake the old handoff for a new turn', async t => {
  const x = await lab(t);
  await x.tick();
  x.submit('b');
  await x.tick();
  const { turnSeq: _old, ...legacy } = await x.cfg.state.load();
  await x.cfg.state.save(legacy);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.inspect()).state, 'claimed');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
});

test('lost lease with a still-bound worker neither verifies nor launches a second writer', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  await x.tick();
  t.mock.timers.tick(31_000);
  x.submit('c');
  assert.equal((await x.tick()).phase, 'lease_lost');
  assert.equal((await x.tick()).phase, 'lease_lost');
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.effects.verify, 0);
});

test('an unapproved route does not take a claim or spawn', async t => {
  const x = await lab(t);
  x.cfg.authorize = async () => false;
  assert.equal((await x.tick()).reason, 'route_not_authorized');
  assert.equal((await x.inspect()).state, 'ready');
  assert.equal(x.effects.spawn, 0);
});

test('owner and label still match after another actor took the claim, but no worker is spawned', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  x.cfg.authorize = async state => {
    if (state === 'claimed') {
      t.mock.timers.tick(31_000);
      await x.handle.tasks.claim(x.cfg.route.taskId);
    }
    return true;
  };
  assert.equal((await x.tick()).reason, 'lease_lost_before_spawn');
  assert.equal(x.effects.spawn, 0);
});

test('an ambiguous spawn response does not retry after restart', async t => {
  const x = await lab(t);
  x.cfg.bb.spawn = async () => { x.effects.spawn++; throw new Error('lost transport response'); };
  assert.equal((await x.tick()).phase, 'uncertain');
  assert.equal((await x.tick()).phase, 'uncertain');
  assert.equal(x.effects.spawn, 1);
});

test('verified code is not a deployed result', async t => {
  const x = await lab(t, 'deployed');
  await x.tick();
  x.submit('c');
  const outcome = await x.tick();
  assert.equal(outcome.phase, 'hold');
  assert.equal(outcome.reason, 'release_not_authorized');
  assert.equal((await x.inspect()).state, 'blocked');
});

test('queue mode claims only the admitted card, unlocks the dependent and stops when empty', async t => {
  const x = await queueLab(t, { extra: 'dependent' });
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.seen.claim, 1);
  assert.equal((await x.card(0)).state, 'claimed');
  assert.equal((await x.card(1)).state, 'waiting', 'зависимая карточка ещё waiting');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  const head = (await x.card(0));
  const receipt = typeof head.result === 'string' ? JSON.parse(head.result) : head.result;
  assert.equal(head.state, 'completed');
  assert.equal(receipt.sha, 'c'.repeat(40));
  assert.equal(receipt.subject_digest, 'a'.repeat(64), 'компактная квитанция несёт subject_digest');
  assert.equal((await x.card(1)).state, 'ready', 'нативная разблокировка needs');
  // Следующий слот подхватывает освободившуюся карточку, пустой тик ничего не делает.
  x.reset();
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.spawn, 2);
  assert.equal(x.seen.claim, 2);
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  x.reset();
  assert.equal((await x.tick()).phase, 'idle');
  assert.equal(x.effects.spawn, 2);
  assert.equal(x.seen.claim, 2);
});

test('matching expected_base_sha pins the claim and allows a worker to start', async t => {
  const expected = 'a'.repeat(40);
  const x = await queueLab(t, { labels: { ...CONTRACT, expected_base_sha: expected } });
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.spawn, 1);
  assert.equal((await x.cfg.state.load()).contract.expected_base_sha, expected);
});

for (const [kind, expected] of [
  ['stale', 'b'.repeat(40)], ['abbreviated', 'a'.repeat(39)], ['uppercase', 'A'.repeat(40)],
  ['empty', ''], ['null', null], ['non-string', ['a'.repeat(40)]],
]) {
  test(`${kind} expected_base_sha blocks the claimed card without spawning`, async t => {
    const labels = typeof expected === 'string' ? { ...CONTRACT, expected_base_sha: expected } : CONTRACT;
    const x = await queueLab(t, { labels });
    if (typeof expected !== 'string') {
      // The SDK only writes string labels; exercise malformed input at the controller's claim boundary.
      const claimReady = x.cfg.board.claimReady;
      t.mock.method(x.cfg.board, 'claimReady', async (...args) => {
        const claim = await claimReady(...args);
        return { ...claim, labels: { ...claim.labels, expected_base_sha: expected } };
      });
    }
    const result = await x.tick();
    assert.equal(result.reason, 'expected_base_sha_mismatch');
    assert.equal(result.phase, 'hold');
    assert.equal(x.effects.spawn, 0);
    assert.equal((await x.card(0)).state, 'blocked');
  });
}

test('queue mode pins the card contract into the attempt for the subject manifest', async t => {
  const x = await queueLab(t);
  await x.tick();
  x.submit('c');
  await x.tick();
  const attempt = x.effects.attempts.at(-1);
  assert.equal(attempt.task_id, x.headId());
  assert.equal(attempt.repo_id, 'fixture-repo');
  assert.equal(attempt.spec_digest, CONTRACT.spec_digest);
  assert.equal(attempt.policy_digest, CONTRACT.policy_digest);
  assert.equal(attempt.fixtures_digest, null);
  assert.equal(x.effects.spawn, 1);
});

test('queue mode pins the card l1_profile label into the attempt', async t => {
  // Явный L1-выбор оператора при постановке — контрактная метка:
  // попытка несёт её в verify, а не дефолт repo_id контроллера.
  const x = await queueLab(t, { labels: { ...CONTRACT, l1_profile: 'python-node' } });
  await x.tick();
  x.submit('c');
  await x.tick();
  assert.equal(x.effects.attempts.at(-1).l1_profile, 'python-node');
  // Без метки попытка не несёт явного выбора — действует дефолт.
  const plain = await queueLab(t);
  await plain.tick();
  plain.submit('c');
  await plain.tick();
  assert.equal(plain.effects.attempts.at(-1).l1_profile, undefined);
});

test('queue mode does not claim foreign, unauthorized, incomplete-contract or held cards', async t => {
  for (const [opts, phase, reason] of [
    [{ owner: 'board:other' }, 'idle', undefined],
    [{ labels: null, extra: 'held' }, 'idle', undefined],
    [{ labels: { spec_digest: CONTRACT.spec_digest, profile_id: CONTRACT.profile_id } }, 'idle', undefined],
  ]) {
    const x = await queueLab(t, opts);
    const result = await x.tick();
    assert.equal(result.phase, phase);
    assert.equal(result.reason, reason);
    assert.equal(x.effects.spawn, 0, `0 spawn: ${JSON.stringify(opts)}`);
    assert.equal(x.seen.claim, 0, `0 claim: ${JSON.stringify(opts)}`);
  }
  const x = await queueLab(t);
  x.cfg.authorize = async () => false;
  const result = await x.tick();
  assert.equal(result.phase, 'hold');
  assert.equal(result.reason, 'route_not_authorized');
  assert.equal(x.effects.spawn, 0);
  assert.equal(x.seen.claim, 0);
  assert.equal((await x.card(0)).state, 'ready');
});

test('queue mode never claims a card of a foreign repo_id', async t => {
  const x = await queueLab(t); // карточка с repo_id = fixture-repo
  x.route.allowlist.repoId = 'other-repo';
  const result = await x.tick();
  assert.equal(result.phase, 'idle');
  assert.equal(x.seen.claim, 0, '0 claim на чужом repo_id');
  assert.equal((await x.card(0)).state, 'ready');
  x.route.allowlist.repoId = 'fixture-repo';
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.seen.claim, 1);
});

test('queue mode returns rework feedback to the same worker under the same lease', async t => {
  const x = await queueLab(t);
  await x.tick();
  x.submit('b');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.feedback.length, 1);
  assert.equal(x.effects.feedback[0].attempt.task_id, x.effects.attempts[0].task_id);
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.seen.claim, 1);
});

test('queue mode authorizes without a hardcoded card and binds the claimed card', async t => {
  const x = await queueLab(t);
  const calls = [];
  x.cfg.authorize = async (state, taskId) => {
    calls.push([state, taskId]);
    return true;
  };
  await x.tick();
  x.submit('c');
  await x.tick();
  // authorize('ready') без карточки (allowlist-допуск делает claimReady), затем
  // authorize('claimed') с фактическим taskId захваченной карточки.
  assert.deepEqual(calls, [['ready', undefined], ['claimed', x.headId()]]);
  assert.equal(x.effects.spawn, 1);
  assert.equal((await x.card(0)).state, 'completed');
});

test('queue mode does not admit a card whose profile_id differs from the route profile', async t => {
  const x = await queueLab(t, {
    labels: { spec_digest: CONTRACT.spec_digest, policy_digest: CONTRACT.policy_digest,
      repo_id: CONTRACT.repo_id, profile_id: 'other-profile' },
  });
  const result = await x.tick();
  assert.equal(result.phase, 'idle');
  assert.equal(x.seen.claim, 0);
  assert.equal(x.effects.spawn, 0);
  assert.equal((await x.card(0)).state, 'ready');
});

test('worker selector spawns the agreed fallback only on a confirmed refusal and records the trail', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector();
  x.cfg.bb.probeAvailability = async w => w.provider === 'acp-devin'
    ? { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }
    : { status: 'available', activeBackgroundAgentCount: 0 };
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: 'a'.repeat(40) });
  x.cfg.bb.spawn = async env => {
    x.effects.spawn++;
    assert.equal(env.executor.provider, 'pi');
    assert.equal(env.executor.model, 'opencode-go/deepseek-v4.1-flash');
    return { threadId: 'thr_ds1' };
  };
  assert.equal((await x.tick()).phase, 'working');
  const record = await x.cfg.state.load();
  assert.equal(record.executor.provider, 'pi');
  assert.equal(record.fallbackReason, 'confirmed_refusal:acp-devin');
  // google-критик по умолчанию исключает antigravity/gemini — он записан
  // пропущенным до подтверждённого отказа первичного и spawn резерва.
  assert.equal(record.attemptedWorkers.length, 3);
  assert.equal(record.attemptedWorkers[0].verdict, 'skipped');
  assert.equal(x.effects.spawn, 1, 'первичный не спаунился после probe confirmed_refusal');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  const attempt = x.effects.attempts.at(-1);
  assert.equal(attempt.executor.provider, 'pi',
    'доверенная попытка несёт фактического исполнителя');
});

test('worker selector quarantines an unknown launch outcome without a second writer', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector();
  x.cfg.bb.probeAvailability = async () => 'unknown_outcome';
  x.cfg.bb.spawn = async () => { x.effects.spawn++; return { threadId: 'thr_never' }; };
  assert.equal((await x.tick()).phase, 'uncertain');
  assert.equal((await x.tick()).reason, 'worker_launch_outcome_unknown');
  assert.equal(x.effects.spawn, 0);
  const record = await x.cfg.state.load();
  assert.equal(record.attemptedWorkers.find(w => w.provider === 'acp-devin').verdict, 'unknown_outcome');
});

// Пункт 3: отказ первичного при грязном worktree — карантин без второго писателя.
test('worker selector quarantines a confirmed refusal on a dirty worktree', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector();
  x.cfg.bb.probeAvailability = async () =>
    ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 0 });
  x.cfg.bb.inspectWorktree = async () => ({ clean: false, head: 'a'.repeat(40) });
  x.cfg.bb.spawn = async () => { x.effects.spawn++; return { threadId: 'thr_never' }; };
  assert.equal((await x.tick()).phase, 'uncertain');
  assert.equal((await x.tick()).reason, 'worker_launch_outcome_unknown');
  assert.equal(x.effects.spawn, 0);
});

test('a triad violation rejects the route before any claim or spawn', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector();
  x.cfg.route.critic = { provider: 'acp-devin', model: 'swe-2-medium' };
  assert.equal((await x.tick()).reason, 'route_triad_violation:review_same_family');
  assert.equal((await x.inspect()).state, 'ready');
  assert.equal(x.effects.spawn, 0);
});

test('pre-claim triad validation uses configured baseWorker over selectWorker fallback', async t => {
  const x = await lab(t);
  const configured = { provider: 'acp-devin', model: 'swe-2-1-max' };
  x.cfg.route.critic = { provider: 'acp-devin', model: 'swe-2-medium' };
  x.cfg.workerSelector = workerSelector({
    baseWorker: configured,
    selectWorker: () => [{ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' }],
  });
  assert.equal((await x.tick()).reason, 'route_triad_violation:review_same_family');
  assert.equal((await x.inspect()).state, 'ready');
  assert.equal(x.effects.spawn, 0);
});

test('pre-claim triad validation accepts an independent configured baseWorker', async t => {
  const x = await lab(t);
  const configured = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' };
  const critic = { provider: 'acp-devin', model: 'swe-2-medium' };
  x.cfg.route.critic = critic;
  x.cfg.workerSelector = workerSelector({
    critic,
    baseWorker: configured,
    selectWorker: () => [ws.PRIMARY_WORKER],
    pinTriad: async () => ({ plan: [configured], critic, arbiter: ws.DEFAULT_ARBITER }),
  });
  x.cfg.bb.probeAvailability = async () => ({ status: 'available', activeBackgroundAgentCount: 0 });
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: 'a'.repeat(40) });
  x.cfg.bb.spawn = async envelope => {
    x.effects.spawn++;
    assert.deepEqual(envelope.executor, configured);
    return { threadId: 'thr_configured' };
  };
  assert.equal((await x.tick()).phase, 'working');
  const record = await x.cfg.state.load();
  assert.deepEqual(record.executor, configured);
  assert.equal(x.effects.spawn, 1);
});

test('pre-claim triad validation keeps the selectWorker fallback when baseWorker is undefined', async t => {
  const x = await lab(t);
  let selected = 0;
  x.cfg.route.critic = { provider: 'acp-devin', model: 'swe-2-medium' };
  x.cfg.workerSelector = workerSelector({
    selectWorker: () => {
      selected++;
      return [ws.PRIMARY_WORKER];
    },
  });
  assert.equal((await x.tick()).reason, 'route_triad_violation:review_same_family');
  assert.equal(selected, 1);
  assert.equal((await x.inspect()).state, 'ready');
  assert.equal(x.effects.spawn, 0);
});

// Пункт 4: нарушение триады первичным отклоняет маршрут до claim; нарушение
// резервом — пропуск резерва, маршрут продолжается со следующим кандидатом.
test('a fallback violating the triad is skipped, the route continues', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector();
  // Критик deepseek: резерв pi/deepseek ломает триаду и пропускается,
  // antigravity/gemini остаётся допустимым резервом.
  x.cfg.route.critic = { provider: 'opencode-go', model: 'deepseek-v4' };
  x.cfg.bb.probeAvailability = async w => w.provider === 'acp-devin'
    ? { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }
    : { status: 'available', activeBackgroundAgentCount: 0 };
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: 'a'.repeat(40) });
  x.cfg.bb.spawn = async env => {
    x.effects.spawn++;
    assert.equal(env.executor.provider, 'acp-antigravity-acp');
    return { threadId: 'thr_neon1' };
  };
  assert.equal((await x.tick()).phase, 'working');
  const record = await x.cfg.state.load();
  assert.equal(record.executor.provider, 'acp-antigravity-acp');
  const skipped = record.attemptedWorkers.find(w => w.provider === 'pi');
  assert.equal(skipped.verdict, 'skipped');
  assert.match(skipped.reason, /^triad_violation:/);
  assert.equal(x.effects.spawn, 1);
});

test('repeated REVIEW_BLOCKED dispatches structured feedback to a fresh writer', async t => {
  const x = await lab(t);
  const replacements = [];
  x.cfg.bb.freshRework = async packet => { replacements.push(packet); return { threadId: 'thr_fresh' }; };
  await x.tick();
  x.cfg.verify = async (_, submission) => ({ outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
    feedback: { findings: [{ file: submission.candidate_sha.slice(-1), actual: 'missing', expected: 'present' }] } });
  for (const sha of [BAD1, BAD2]) { x.submit(sha); assert.equal((await x.tick()).phase, 'working'); }
  assert.equal(replacements.length, 1);
  assert.equal(x.effects.feedback.length, 1);
  assert.equal(replacements[0].evidence.findings[0].file, BAD2.slice(-1));
  assert.equal((await x.cfg.state.load()).threadId, 'thr_fresh');
});

test('fresh rework observes a restarted watermark for completion, stale SHA and crash recovery', async t => {
  for (const mode of ['done', 'hc-done', 'stale', 'crash']) {
    const x = await lab(t);
    await x.tick();
    x.cfg.verify = async () => ({ outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED', feedback: { findings: [{ actual: 'absent', expected: 'present' }] } });
    for (const sha of [BAD1, BAD2]) { x.submit(sha); assert.equal((await x.tick()).phase, 'working'); }
    x.cfg.submissions.read = async attempt => ({ state: mode === 'crash' ? 'exited' : 'done', turnSeq: 1,
      ...(mode === 'crash' ? { exitCode: 1 } : {}), ...(mode === 'hc-done' ? { workerStoppedEvidence: true } : {}),
      ...(mode === 'stale' ? { submission: { task_id: attempt.task_id, attempt_id: attempt.attempt_id, epoch: attempt.epoch, worker_thread_id: attempt.bb_thread_id, candidate_sha: BAD2 } } : {}) });
    let resumes = 0;
    x.cfg.bb.resume = async () => { resumes++; return { resumed: true }; };
    const result = await x.tick();
    assert.equal(resumes, mode === 'crash' ? 1 : 0, mode);
    assert.equal(result.phase, mode === 'crash' ? 'working' : 'hold', mode);
    if (mode !== 'crash') assert.equal(result.reason, 'worker_turn_finished_without_new_handoff');
  }
});

test('runaway worker stop reasons reach the Board without crash resume', async t => {
  for (const reason of ['worker_compaction_limit', 'worker_runaway_loop']) {
    const x = await lab(t);
    await x.tick();
    x.cfg.submissions.read = async () => ({ state: 'exited', turnSeq: 1, exitCode: 78, reason });
    const res = await x.tick();
    assert.equal(res.reason, reason);
    assert.equal(res.phase, 'hold');
  }
});

test('three converging rework rounds complete without a round cap', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => { arbitrations++; } });
  await x.tick();
  const bad = {
    ['b' + '1'.repeat(39)]: { outcome: 'rework', reason: 'local_checks_failed',
      feedback: { reason: 'local_checks_failed', evidence: [
        { file: 'checks-a.log', exit: 1, sha256: 'a'.repeat(64) }] } },
    ['b' + '2'.repeat(39)]: { outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
      feedback: { reason: 'review_verdict:REVIEW_BLOCKED',
        findings: [{ file: 'a.js', expected: 'e1', actual: 'x1' },
          { file: 'a2.js', expected: 'e2', actual: 'x2' }] } },
    ['b' + '3'.repeat(39)]: { outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
      feedback: { reason: 'review_verdict:REVIEW_BLOCKED',
        findings: [{ file: 'b.js', expected: 'e3', actual: 'x3' }] } },
  };
  x.cfg.verify = async (attempt, submission) => {
    x.effects.verify++;
    const scripted = bad[submission.candidate_sha];
    if (scripted) return scripted;
    await x.cfg.board.complete(attempt.task_id, attempt.epoch, { sha: submission.candidate_sha });
    return { outcome: 'verified', receipt: { settle: 'completed' } };
  };
  for (const sha of Object.keys(bad)) {
    x.submit(sha);
    assert.equal((await x.tick()).phase, 'working', `раунд ${sha.slice(-2)} сходится`);
  }
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.effects.feedback.length, 3, 'три сходящихся раунда — три возврата воркеру');
  assert.equal(arbitrations, 0, 'арбитр не вызывался при нормальной сходимости');
  const record = await x.cfg.state.load();
  assert.equal(record.roundsHistory.length, 3);
});

// Board #1666: circuit breaker L2 REWORK — четвёртый L2-раунд останавливает
// попытку без пятого круга; даже триггер no_progress не доходит до арбитража.
test('the fourth L2 rework round stops with l2_rework_limit_exceeded and no fifth round', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => { arbitrations++; } });
  await x.tick();
  const rework = (finding, extra = {}) => ({ outcome: 'rework',
    reason: 'review_verdict:REVIEW_BLOCKED',
    feedback: { reason: 'review_verdict:REVIEW_BLOCKED', findings: [finding] }, ...extra });
  const bad = {
    [BAD1]: rework({ file: 'a.js', expected: 'e1', actual: 'x1' }),
    [BAD2]: rework({ file: 'b.js', expected: 'e2', actual: 'x2' }),
    [BAD3]: rework({ file: 'c.js', expected: 'e3', actual: 'x3' }),
    // Четвёртый раунд повторяет находку третьего: без потолка здесь был бы
    // триггер repeated_l2_finding и арбитраж; потолок срабатывает раньше.
    ['b' + '4'.repeat(39)]: rework({ file: 'c.js', expected: 'e3', actual: 'x3' }),
  };
  x.cfg.verify = async (attempt, submission) => {
    x.effects.verify++;
    const scripted = bad[submission.candidate_sha];
    if (scripted) return scripted;
    await x.cfg.board.complete(attempt.task_id, attempt.epoch, { sha: submission.candidate_sha });
    return { outcome: 'verified', receipt: { settle: 'completed' } };
  };
  for (const sha of Object.keys(bad).slice(0, 3)) {
    x.submit(sha);
    assert.equal((await x.tick()).phase, 'working', `раунд ${sha.slice(-2)} — обычный возврат`);
  }
  x.submit('b' + '4'.repeat(39));
  const stopped = await x.tick();
  assert.equal(stopped.phase, 'hold');
  assert.equal(stopped.reason, 'l2_rework_limit_exceeded');
  assert.equal(x.effects.feedback.length, 3, 'четвёртый REWORK не вернулся воркеру — пятого круга нет');
  assert.equal(arbitrations, 0, 'арбитраж после лимитного раунда не запускается');
  const record = await x.cfg.state.load();
  assert.equal(record.roundsHistory.length, 4);
  assert.match((await x.inspect()).blocked.reason, /l2_rework_limit_exceeded/);
  // Пятый раунд невозможен: новый handoff по той же попытке не возобновляет проверку.
  const verifies = x.effects.verify;
  x.submit('c');
  const after = await x.tick();
  assert.equal(after.phase, 'hold');
  assert.equal(x.effects.verify, verifies, 'verify на пятый раунд не вызывался');
});

// Board #1666 r5: circuit breaker не зависит от селектора — без workerSelector
// четвёртый L2 REWORK так же останавливает попытку hold'ом и не возвращается
// воркеру четвёртым feedback; пятый кандидат не проверяется.
test('the fourth L2 rework stops with l2_rework_limit_exceeded without workerSelector', async t => {
  const x = await lab(t);
  await x.tick();
  const rework = finding => ({ outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
    feedback: { reason: 'review_verdict:REVIEW_BLOCKED', findings: [finding] } });
  const bad = {
    [BAD1]: rework({ file: 'a.js', expected: 'e1', actual: 'x1' }),
    [BAD2]: rework({ file: 'b.js', expected: 'e2', actual: 'x2' }),
    [BAD3]: rework({ file: 'c.js', expected: 'e3', actual: 'x3' }),
    ['b' + '4'.repeat(39)]: rework({ file: 'd.js', expected: 'e4', actual: 'x4' }),
  };
  x.cfg.verify = async (attempt, submission) => {
    x.effects.verify++;
    const scripted = bad[submission.candidate_sha];
    if (scripted) return scripted;
    await x.cfg.board.complete(attempt.task_id, attempt.epoch, { sha: submission.candidate_sha });
    return { outcome: 'verified', receipt: { settle: 'completed' } };
  };
  for (const sha of [BAD1, BAD2, BAD3]) {
    x.submit(sha);
    assert.equal((await x.tick()).phase, 'working', `раунд ${sha.slice(-2)} — обычный возврат`);
  }
  x.submit('b' + '4'.repeat(39));
  const stopped = await x.tick();
  assert.equal(stopped.phase, 'hold');
  assert.equal(stopped.reason, 'l2_rework_limit_exceeded');
  assert.equal(x.effects.feedback.length, 3, 'четвёртый REWORK не вернулся воркеру');
  const record = await x.cfg.state.load();
  assert.equal(record.roundsHistory.length, 4);
  assert.match((await x.inspect()).blocked.reason, /l2_rework_limit_exceeded/);
  const verifies = x.effects.verify;
  x.submit('c');
  const after = await x.tick();
  assert.equal(after.phase, 'hold');
  assert.equal(x.effects.verify, verifies, 'verify на пятый раунд не вызывался');
});

test('route.maxL2ReworkRounds настраивает потолок L2-раундов', async t => {
  const x = await lab(t);
  x.cfg.route.maxL2ReworkRounds = 2;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => ({ decision: 'directed_rework' }) });
  await x.tick();
  const rework = finding => ({ outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
    feedback: { reason: 'review_verdict:REVIEW_BLOCKED', findings: [finding] } });
  x.cfg.verify = async (attempt, submission) => submission.candidate_sha === BAD1
    ? rework({ file: 'a.js', expected: 'e1', actual: 'x1' })
    : rework({ file: 'b.js', expected: 'e2', actual: 'x2' });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  const stopped = await x.tick();
  assert.equal(stopped.phase, 'hold');
  assert.equal(stopped.reason, 'l2_rework_limit_exceeded');
  assert.equal(x.effects.feedback.length, 1);
});

// Лимит маршрута только ужесточает потолок: значение выше дефолтного не
// ослабляет circuit breaker — четвёртый L2 REWORK всё равно лимитный.
test('route.maxL2ReworkRounds выше дефолта не отменяет остановку на четвёртом REWORK', async t => {
  const x = await lab(t);
  x.cfg.route.maxL2ReworkRounds = 5;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => { throw new Error('no arbitration'); } });
  await x.tick();
  const rework = finding => ({ outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
    feedback: { reason: 'review_verdict:REVIEW_BLOCKED', findings: [finding] } });
  x.cfg.verify = async (attempt, submission) =>
    rework({ file: 'a.js', expected: 'e', actual: `x-${submission.candidate_sha.slice(0, 4)}` });
  for (const sha of [BAD1, BAD2, BAD3]) {
    x.submit(sha);
    assert.equal((await x.tick()).phase, 'working');
  }
  x.submit('b' + '4'.repeat(39));
  const stopped = await x.tick();
  assert.equal(stopped.phase, 'hold');
  assert.equal(stopped.reason, 'l2_rework_limit_exceeded');
  assert.equal(x.effects.feedback.length, 3);
  // Причина владельцу сообщает фактически применённый лимит, а не сырое
  // значение маршрута выше потолка (#1666 r4).
  assert.match((await x.inspect()).blocked?.reason ?? '', /\{"limit":4\}/);
});

// Пункт 6: L1 починил тест A, упал тест B — разные сигнатуры, починка сходится.
test('different failing checks in L1 converge instead of stalling', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => { arbitrations++; } });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: { outcome: 'rework', reason: 'local_checks_failed',
      feedback: { reason: 'local_checks_failed', evidence: [
        { file: 'checks-a.log', exit: 1, sha256: 'a'.repeat(64) },
        { file: 'checks-b.log', exit: 0, sha256: 'b'.repeat(64) }] } },
    [BAD2]: { outcome: 'rework', reason: 'local_checks_failed',
      feedback: { reason: 'local_checks_failed', evidence: [
        { file: 'checks-a.log', exit: 0, sha256: 'c'.repeat(64) },
        { file: 'checks-b.log', exit: 1, sha256: 'd'.repeat(64) }] } },
  });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(GOOD);
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(arbitrations, 0);
});

// Сдача со структурированным спором: dispute привязывается к конкретной сдаче
// и ссылке на реальное замечание прошлого L2.
function withDispute(x, sha, findingRef) {
  const inner = x.cfg.submissions.read;
  x.cfg.submissions.read = async (attempt, after) => {
    const obs = await inner(attempt, after);
    if (obs?.submission && obs.submission.candidate_sha === sha) {
      obs.submission = { ...obs.submission, dispute: {
        finding_ref: findingRef, justification: 'по спеке это корректно',
        spec_evidence: 'spec.md §2' } };
    }
    return obs;
  };
}

const DIGEST = 'd'.repeat(64);
const L2_REWORK = (findings, extra = {}) => ({
  outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED', subject_digest: DIGEST,
  feedback: { reason: 'review_verdict:REVIEW_BLOCKED', findings }, ...extra });

const BAD1 = 'b' + '1'.repeat(39);
const BAD2 = 'b' + '2'.repeat(39);
const BAD3 = 'b' + '3'.repeat(39);
const GOOD = 'c'.repeat(40);
const FINDING = { file: 'a.js', expected: 'spec behaviour', actual: 'other behaviour' };

// Верификатор со сценарием: заскриптованные sha возвращают rework, остальные
// завершают карточку через реальный порт Board.
function scriptedVerify(x, bad) {
  x.cfg.verify = async (attempt, submission) => {
    x.effects.verify++;
    const scripted = bad[submission.candidate_sha];
    if (scripted) return typeof scripted === 'function' ? scripted(attempt, submission) : scripted;
    await x.cfg.board.complete(attempt.task_id, attempt.epoch, { sha: submission.candidate_sha });
    return { outcome: 'verified', receipt: { settle: 'completed' } };
  };
}

// Заглушка полного seal на стороне приёмки: для 'completed' проходит seal и
// вызывает реальный board.complete — для регрессий seal возвращает исход.
function sealStub(x, outcome) {
  return (attempt, submission) => ({
    ...L2_REWORK([{ file: 'b.js' }]),
    sealAndComplete: async arbitrationReceipt => {
      if (outcome !== 'completed') return outcome;
      await x.cfg.board.complete(attempt.task_id, attempt.epoch,
        { sha: submission.candidate_sha, arbitration: arbitrationReceipt });
      return { outcome: 'verified', receipt: { settle: 'completed' } };
    },
  });
}

test('a substantive dispute triggers a third-family arbiter and one directed rework round', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async req => {
    arbitrations++;
    assert.deepEqual(req.arbiter, { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'high' });
    assert.equal(req.subject_digest, DIGEST);
    assert.match((await x.cfg.state.load()).checkpoint.text, /Reviewing Arbiter/);
    return { decision: 'directed_rework', directive: 'исправь только оспариваемую находку',
      subject_digest: DIGEST };
  } });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: L2_REWORK([{ file: 'b.js', expected: 'e2', actual: 'x2' }]),
  });
  withDispute(x, BAD2, 'a.js');
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(arbitrations, 1);
  const last = x.effects.feedback.at(-1);
  assert.equal(last.reason, 'arbiter_directed_rework');
  assert.equal(last.evidence.directive, 'исправь только оспариваемую находку');
  assert.ok(last.feedbackId.endsWith(':arb'));
  let record = await x.cfg.state.load();
  assert.equal(record.arbitrationUsed, 1);
  x.submit(GOOD);
  assert.equal((await x.tick()).phase, 'done');
});

// Пункт 7: спор по несуществующей ссылке арбитраж не запускает.
test('a dispute against a nonexistent finding ref is not arbitrated', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => { arbitrations++; } });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: L2_REWORK([{ file: 'b.js', expected: 'e2', actual: 'x2' }]),
  });
  withDispute(x, BAD2, 'ghost.js');
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(arbitrations, 0, 'фейковый dispute не запускает арбитраж');
  assert.equal(x.effects.feedback.length, 2);
});

// Пункт 7: одинаковый tree_sha разных коммитов — отсутствие прогресса.
test('a new commit with a repeated tree_sha triggers no_progress arbitration', async t => {
  const x = await lab(t);
  const seen = [];
  x.cfg.workerSelector = workerSelector({ arbitrate: async req => {
    seen.push(req);
    return { decision: 'directed_rework', directive: 'change the tree',
      subject_digest: DIGEST };
  } });
  await x.tick();
  const TREE = 'f'.repeat(40);
  scriptedVerify(x, {
    [BAD1]: { ...L2_REWORK([FINDING]), tree_sha: TREE },
    [BAD2]: { ...L2_REWORK([{ file: 'b.js' }]), tree_sha: TREE },
  });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].trigger.kind, 'duplicate_tree_sha');
});

// Пункт 7: взаимоисключающие требования L2 по одному месту — substantive_dispute.
test('contradictory L2 requirements on the same spot trigger arbitration', async t => {
  const x = await lab(t);
  const seen = [];
  x.cfg.workerSelector = workerSelector({ arbitrate: async req => {
    seen.push(req);
    return { decision: 'directed_rework', directive: 'resolve the contradiction',
      subject_digest: DIGEST };
  } });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([{ file: 'x.js', line: 5, expected: 'A', actual: 'B' }]),
    [BAD2]: L2_REWORK([{ file: 'x.js', line: 5, expected: 'B', actual: 'A' }]),
  });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].trigger.kind, 'contradictory_l2_findings');
  x.submit(GOOD);
  assert.equal((await x.tick()).phase, 'done');
});

test('arbiter accept_with_notes completes the card only through a full seal', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => ({
    decision: 'accept_with_notes', notes: 'cosmetic finding only', subject_digest: DIGEST }) });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: sealStub(x, 'completed'),
  });
  withDispute(x, BAD2, 'a.js');
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'done');
  const head = await x.inspect();
  assert.equal(head.state, 'completed');
  assert.equal(head.result.sha, BAD2);
  const record = await x.cfg.state.load();
  assert.equal(record.arbitration.decision, 'accept_with_notes');
  assert.deepEqual(record.arbitration.arbiter, { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'high' });
});

// Пункт 1: арбитрованное принятие никогда не обходит seal — грязный worktree,
// дрейф живой метки finish/spec_digest или потеря аренды на seal отменяют complete.
test('accept_with_notes never bypasses the seal: drift or lost lease blocks complete', async t => {
  for (const [sealed, phase, reason] of [
    [{ outcome: 'hold', reason: 'dirty_worktree' }, 'hold', 'dirty_worktree'],
    [{ outcome: 'hold', reason: 'finish_drift' }, 'hold', 'finish_drift'],
    [{ outcome: 'hold', reason: 'spec_digest_drift' }, 'hold', 'spec_digest_drift'],
    [{ outcome: 'denied', reason: 'claim_not_held:409' }, 'lease_lost', 'claim_not_held:409'],
    [{ outcome: 'uncertain', reason: 'complete_failed:lost' }, 'uncertain', 'complete_failed:lost'],
  ]) {
    const x = await lab(t);
    let completes = 0;
    const origComplete = x.cfg.board.complete.bind(x.cfg.board);
    x.cfg.board.complete = async (...args) => { completes++; return origComplete(...args); };
    x.cfg.workerSelector = workerSelector({ arbitrate: async () => ({
      decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST }) });
    await x.tick();
    scriptedVerify(x, {
      [BAD1]: L2_REWORK([FINDING]),
      [BAD2]: sealStub(x, sealed),
    });
    withDispute(x, BAD2, 'a.js');
    x.submit(BAD1);
    assert.equal((await x.tick()).phase, 'working');
    x.submit(BAD2);
    const out = await x.tick();
    assert.equal(out.phase, phase, sealed.reason);
    assert.equal(out.reason, reason, sealed.reason);
    assert.equal(completes, 0, `complete не вызван при ${sealed.reason}`);
  }
});

// Пункт 2: accept_with_notes с чужим subject_digest отклоняется до seal.
test('accept_with_notes with a foreign subject_digest never reaches the seal', async t => {
  const x = await lab(t);
  let sealCalls = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => ({
    decision: 'accept_with_notes', notes: 'n', subject_digest: 'f'.repeat(64) }) });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: () => ({ ...L2_REWORK([{ file: 'b.js' }]),
      sealAndComplete: async () => { sealCalls++; } }),
  });
  // Заглушка верификатора несёт манифест; чужой digest арбитра — mismatch.
  withDispute(x, BAD2, 'a.js');
  x.submit(BAD1);
  await x.tick();
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'arbiter_subject_mismatch');
  assert.equal(sealCalls, 0);
});

test('arbiter escalate_owner puts one concrete needs_input question on the card', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => ({
    decision: 'escalate_owner', question: 'Какое поведение верно по spec §3?',
    subject_digest: DIGEST }) });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: L2_REWORK([{ file: 'b.js' }]),
  });
  withDispute(x, BAD2, 'a.js');
  let blockedMessage = '';
  const origBlock = x.cfg.board.block.bind(x.cfg.board);
  x.cfg.board.block = async (id, epoch, message) => {
    blockedMessage = message;
    return origBlock(id, epoch, message);
  };
  x.submit(BAD1);
  await x.tick();
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'arbiter_escalated_to_owner');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.match(blockedMessage, /Какое поведение верно по spec §3\?/);
});

test('a second dispute after a directed rework exhausts arbitration into needs_input', async t => {
  const x = await lab(t);
  let calls = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => {
    calls++;
    return { decision: 'directed_rework', directive: `fix ${calls}`, subject_digest: DIGEST };
  } });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: L2_REWORK([{ file: 'b.js', expected: 'e2', actual: 'x2' }]),
    [BAD3]: L2_REWORK([{ file: 'c.js', expected: 'e3', actual: 'x3' }]),
  });
  // Спор второго раунда ссылается на находку первого (a.js), третьего — второго (b.js).
  const inner = x.cfg.submissions.read;
  x.cfg.submissions.read = async (attempt, after) => {
    const obs = await inner(attempt, after);
    const refs = { [BAD2]: 'a.js', [BAD3]: 'b.js' };
    if (obs?.submission && refs[obs.submission.candidate_sha]) {
      obs.submission = { ...obs.submission, dispute: {
        finding_ref: refs[obs.submission.candidate_sha],
        justification: 'j', spec_evidence: 's' } };
    }
    return obs;
  };
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(calls, 1);
  x.submit(BAD3);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'arbitration_exhausted');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(calls, 1, 'арбитр вызывается не более одного раза на попытку');
});

test('a harm=10 finding goes straight to the owner, never to arbiter acceptance', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => {
    arbitrations++;
    return { decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST };
  } });
  await x.tick();
  scriptedVerify(x, {
    [BAD1]: L2_REWORK([FINDING]),
    // Тот же finding повторяется с harm=10: триггер repeated_l2_finding.
    [BAD2]: L2_REWORK([{ ...FINDING, harm: 10 }]),
  });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'harm10_requires_owner');
  assert.equal(arbitrations, 0);
  assert.equal((await x.inspect()).state, 'blocked');
});

test('two identical deterministic tamper failures hold without calling the arbiter', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => { arbitrations++; } });
  await x.tick();
  const l1 = { outcome: 'rework', reason: 'tamper_gate_failed',
    feedback: { reason: 'tamper_gate_failed', evidence: [
      { file: 'checks-a.log', exit: 1, sha256: 'a'.repeat(64) }] } };
  scriptedVerify(x, { [BAD1]: l1, [BAD2]: l1 });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  const checkpoint = (await x.cfg.state.load()).checkpoint;
  assert.equal(checkpoint.phase, 'hold');
  assert.equal(checkpoint.source, 'controller');
  assert.equal(out.reason, 'no_progress_deterministic_gate');
  assert.equal(arbitrations, 0, 'красный детерминированный гейт не арбитрируется');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(x.effects.feedback.length, 1);
});

// Пункт 8: расхождение route.critic с фактическим критиком селектора —
// отказ маршрута до claim (review_profile_mismatch).
test('a route critic conflicting with the selector critic is rejected before claim', async t => {
  const x = await lab(t);
  x.cfg.route.critic = { provider: 'openai', model: 'gpt-6.1-sol' };
  x.cfg.workerSelector = workerSelector({
    critic: { provider: 'openai', model: 'gpt-6.2-sol' },
    arbitrate: async () => { throw new Error('unreachable'); } });
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'review_profile_mismatch');
  assert.equal((await x.inspect()).state, 'ready', 'карточка не заявлена');
  assert.equal(x.effects.spawn, 0);
  // Совпадающий критик маршрута и селектора — маршрут допускается.
  const y = await lab(t);
  y.cfg.route.critic = { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium' };
  y.cfg.workerSelector = workerSelector({ critic: { ...y.cfg.route.critic } });
  assert.equal((await y.tick()).phase, 'working');
});

// Пункт 13: harm=10 или DoD-нарушение в ПРОШЛОМ L2-раунде учитывается при
// арбитраже спора текущего раунда — accept_with_notes невозможен.
test('a dispute is judged by combined findings: prior-round harm10 blocks acceptance', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => {
    arbitrations++;
    return { decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST };
  } });
  await x.tick();
  scriptedVerify(x, {
    // Первый раунд: находка с harm=10.
    [BAD1]: L2_REWORK([{ ...FINDING, harm: 10 }]),
    // Второй: новая находка + спор по находке первого раунда.
    [BAD2]: L2_REWORK([{ file: 'b.js', expected: 'e2', actual: 'x2' }]),
  });
  withDispute(x, BAD2, 'a.js');
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'harm10_requires_owner');
  assert.equal(arbitrations, 0, 'арбитр не вызывается при harm=10 в истории');
  assert.equal((await x.inspect()).state, 'blocked');
});

test('a dispute is judged by combined findings: prior-round DoD violation blocks acceptance', async t => {
  const x = await lab(t);
  let arbitrations = 0;
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => {
    arbitrations++;
    return { decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST };
  } });
  await x.tick();
  scriptedVerify(x, {
    // Первый раунд: DoD-нарушение без harm.
    [BAD1]: L2_REWORK([{ ...FINDING, dod_violation: true }]),
    // Второй: спор по той находке.
    [BAD2]: L2_REWORK([{ file: 'b.js', expected: 'e2', actual: 'x2' }]),
  });
  withDispute(x, BAD2, 'a.js');
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  // DoD-флаг в прошлом раунде — fail-closed harm 10: стоп до вызова арбитра.
  assert.equal(out.reason, 'harm10_requires_owner');
  assert.equal(arbitrations, 0);
  assert.equal((await x.inspect()).state, 'blocked');
});

test('allowlist rejects empty or null repoId instead of silently dropping filter', async t => {
  for (const badRepoId of ['', null]) {
    const x = await lab(t);
    delete x.cfg.route.taskId;
    x.cfg.route.allowlist = {
      owner: 'owner-1',
      label: { key: 'automation', value: 'vs1' },
      repoId: badRepoId,
    };
    await assert.rejects(() => x.tick(), /A trusted, enrolled route is required/);
  }
});

// ── Board #1263: закреплённая триада попытки ───────────────────────────────
test('pinned triad: одна триада для spawn, L2, арбитража — резолвится один раз', async t => {
  const x = await lab(t);
  const PINNED_CRITIC = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' };
  const PINNED_ARBITER = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' };
  let pins = 0;
  let arbiterSeen = null;
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () => {
      pins++;
      return { plan: [ws.PRIMARY_WORKER], critic: PINNED_CRITIC, arbiter: PINNED_ARBITER };
    },
    arbitrate: async req => {
      arbiterSeen = req.arbiter;
      return { decision: 'escalate_owner', question: 'Развилка?', subject_digest: DIGEST };
    },
  });
  const seen = [];
  x.cfg.verify = async attempt => {
    seen.push(structuredClone(attempt.triad));
    return L2_REWORK([FINDING]);
  };
  // Claim + spawn: триада закреплена в записи попытки.
  assert.equal((await x.tick()).phase, 'working');
  const spawned = await x.cfg.state.load();
  assert.deepEqual(spawned.triad, {
    worker: ws.PRIMARY_WORKER, critic: PINNED_CRITIC, arbiter: PINNED_ARBITER });
  // Two identical L2 REWORK rounds → repeated_l2_finding → arbitration on the
  // pinned arbiter, not the default one.
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'arbiter_escalated_to_owner');
  assert.deepEqual(arbiterSeen, PINNED_ARBITER);
  // Скоркард резолвится один раз на попытку — не на каждый тик.
  assert.equal(pins, 1);
  // Оба раунда L2 видели ту же закреплённую триаду.
  assert.equal(seen.length, 2);
  for (const triad of seen) assert.deepEqual(triad, spawned.triad);
  // «Рестарт»: следующий тик читает triad из записи, pinTriad не вызывается.
  assert.equal((await x.tick()).phase, 'hold');
  assert.equal(pins, 1);
});

test('rejected pinTriad — явный hold без spawn', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () => ({ outcome: 'rejected', reason: 'route_base_triad_violation:x' }),
  });
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'route_base_triad_violation:x');
  assert.equal(x.effects.spawn, 0);
  // Отказ после claim: карточка заблокирована с причиной, а не оставлена
  // захваченной до истечения аренды (#1666 r3).
  const card = await x.inspect();
  assert.equal(card.state, 'blocked');
  assert.match(card.blocked?.reason ?? '', /route_base_triad_violation/);
});

test('исключение pinTriad — fail-closed hold, дефолтный воркер не запускается', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () => { throw new Error('scorecard exploded'); },
  });
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'route_pin_failed');
  assert.equal(x.effects.spawn, 0);
});

test('reconcileSpawn после lost spawn восстанавливает закреплённую триаду', async t => {
  const x = await lab(t);
  const PINNED_CRITIC = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' };
  const PINNED_ARBITER = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' };
  let pins = 0;
  let seenAtReconcile = null;
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () => {
      pins++;
      return { plan: [ws.PRIMARY_WORKER], critic: PINNED_CRITIC, arbiter: PINNED_ARBITER };
    },
  });
  // Ответ spawn теряется: запись 'launching' + intent остаётся, триада уже
  // закреплена в ней ДО внешнего вызова.
  x.cfg.bb.spawn = async () => { x.effects.spawn++; throw new Error('lost transport response'); };
  assert.equal((await x.tick()).phase, 'uncertain');
  assert.equal(x.effects.spawn, 1);
  const inflight = await x.cfg.state.load();
  assert.deepEqual(inflight.triad,
    { worker: ws.PRIMARY_WORKER, critic: PINNED_CRITIC, arbiter: PINNED_ARBITER });
  // Симулируем обрыв процесса с незакрытым intent(spawn): рестарт видит
  // 'launching' — сверка идёт через reconcileSpawn с записью триады.
  await x.cfg.state.save({ ...inflight, phase: 'launching', reason: undefined, receipt: undefined });
  x.cfg.bb.reconcileSpawn = async attempt => {
    seenAtReconcile = structuredClone(attempt);
    return { status: 'matched', threadId: 'thr_found' };
  };
  assert.equal((await x.tick()).phase, 'working');
  const record = await x.cfg.state.load();
  assert.equal(record.threadId, 'thr_found');
  assert.deepEqual(record.triad,
    { worker: ws.PRIMARY_WORKER, critic: PINNED_CRITIC, arbiter: PINNED_ARBITER });
  // reconcileSpawn получил попытку уже с триадой и известным исполнителем.
  assert.deepEqual(seenAtReconcile.triad, record.triad);
  assert.deepEqual(seenAtReconcile.executor, ws.PRIMARY_WORKER);
  // Повторный pin не требуется — триада читается из записи.
  assert.equal(pins, 1);
  // Сдача: попытка в verify несёт ту же закреплённую триаду и исполнителя.
  x.submit('b'.repeat(40));
  await x.tick();
  assert.deepEqual(x.effects.attempts[0].triad, record.triad);
  assert.deepEqual(x.effects.attempts[0].executor, ws.PRIMARY_WORKER);
});

test('reconcileSpawn после потери ответа резервного кандидата восстанавливает его, а не первичного', async t => {
  const x = await lab(t);
  const PINNED_CRITIC = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' };
  const PINNED_ARBITER = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' };
  // The reserve is a third independent family (critic deepseek, arbiter anthropic).
  const RESERVE = ws.FALLBACK_ANTIGRAVITY_NEON;
  let seenAtReconcile = null;
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () =>
      ({ plan: [ws.PRIMARY_WORKER, RESERVE], critic: PINNED_CRITIC, arbiter: PINNED_ARBITER }),
  });
  // Первичный — подтверждённый отказ; у резервного ответ spawn теряется.
  x.cfg.bb.probeAvailability = async w => w.provider === 'acp-devin'
    ? { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }
    : { status: 'available', activeBackgroundAgentCount: 0 };
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: 'a'.repeat(40) });
  x.cfg.bb.spawn = async env => {
    x.effects.spawn++;
    assert.deepEqual(env.executor, RESERVE);
    throw new Error('lost transport response');
  };
  assert.equal((await x.tick()).phase, 'uncertain');
  assert.equal(x.effects.spawn, 1);
  const inflight = await x.cfg.state.load();
  // До внешнего spawn запись уже несёт РЕЗЕРВНОГО кандидата как
  // worker триады и executor — reconcile не «откатит» её к первичному.
  assert.deepEqual(inflight.triad,
    { worker: RESERVE, critic: PINNED_CRITIC, arbiter: PINNED_ARBITER });
  assert.deepEqual(inflight.executor, RESERVE);
  await x.cfg.state.save({ ...inflight, phase: 'launching', reason: undefined, receipt: undefined });
  x.cfg.bb.reconcileSpawn = async attempt => {
    seenAtReconcile = structuredClone(attempt);
    return { status: 'matched', threadId: 'thr_reserve' };
  };
  assert.equal((await x.tick()).phase, 'working');
  const record = await x.cfg.state.load();
  assert.equal(record.threadId, 'thr_reserve');
  assert.deepEqual(record.triad.worker, RESERVE);
  assert.deepEqual(record.executor, RESERVE);
  assert.deepEqual(seenAtReconcile.triad, record.triad);
  assert.deepEqual(seenAtReconcile.executor, RESERVE);
  x.submit('b'.repeat(40));
  await x.tick();
  assert.deepEqual(x.effects.attempts[0].executor, RESERVE);
  assert.deepEqual(x.effects.attempts[0].triad, record.triad);
});

// Board #1670: находки критика с произвольными ключами/значениями проецируются
// на whitelist validateAttempt до передачи в verification.prior_findings —
// раунд 2+ не падает с invalid_prior_findings на грязной находке раунда 1.
test('prior_findings are projected onto the acceptance whitelist before verify', async t => {
  const x = await lab(t);
  await x.tick();
  const messy = {
    file: 'a.js', line: 12, expected: 'e1', actual: 'x'.repeat(2500),
    severity: 'P1', title: 'stray critic key', violates_dod: true,
    harm: ['arrays', 'dropped'], input: { nested: 'object' }, freq: 3,
  };
  const bad = {
    [BAD1]: { outcome: 'rework', reason: 'review_verdict:REVIEW_BLOCKED',
      feedback: { reason: 'review_verdict:REVIEW_BLOCKED', findings: [messy] } },
  };
  const seen = [];
  x.cfg.verify = async (attempt, submission) => {
    seen.push(attempt.prior_findings);
    const scripted = bad[submission.candidate_sha];
    if (scripted) return scripted;
    await x.cfg.board.complete(attempt.task_id, attempt.epoch, { sha: submission.candidate_sha });
    return { outcome: 'verified', receipt: { settle: 'completed' } };
  };
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.deepEqual(seen[1], [{ file: 'a.js', line: 12, expected: 'e1',
    actual: 'x'.repeat(2000), freq: 3, severity: 'P1', dod_violation: true }]);
});

test('HC preflight blocks unpinned scope, stale input and scope drift before any writer effect', async t => {
  const labels = { ...CONTRACT, allowed_paths: 'src/', spec_digest: createHash('sha256').update('Head card').digest('hex') };
  for (const [original, patch, reason] of [
    [{}, {}, null],
    [{ allowed_paths: undefined }, {}, 'allowed_paths_required'],
    [{ allowed_paths: '' }, {}, 'allowed_paths_required'],
    [{ allowed_paths: 'src/../other' }, {}, 'allowed_paths_invalid'],
    [{ spec_digest: CONTRACT.spec_digest }, {}, 'card_spec_digest_mismatch'],
    [{}, { allowed_paths: 'src/,other/' }, 'allowed_paths_drift'],
    [{}, { policy_digest: 'c'.repeat(64) }, 'policy_digest_drift'],
    [{}, { has_ui: 'true' }, 'card_contract_drift'],
  ]) {
    const pinned = { ...labels, ...original };
    if (pinned.allowed_paths === undefined) delete pinned.allowed_paths;
    const x = await queueLab(t, { labels: pinned });
    x.cfg.preflight = async ({ route, attempt }) => hcCardAdmission({ route, attempt,
      labels: { ...await x.cfg.board.labels(attempt.task_id), ...patch } });
    const result = await x.tick();
    assert.equal(x.effects.spawn, Number(!reason));
    if (reason) {
      assert.equal(result.phase, 'hold');
      assert.equal(result.reason, reason);
      assert.equal((await x.card(0)).state, 'blocked');
    }
  }
});

test('HC recovery cannot replace a missing scope pin with a live label', async () => {
  const reader = createScopeFenceReader({ labels: assert.fail }, { requirePinned: true });
  await assert.rejects(reader({}), /allowed_paths_required/);
  assert.deepEqual(await reader({ allowed_paths: 'src/', scopeAdditions: ['docs/x.md'] }), ['src/', 'docs/x.md']);
  assert.deepEqual(await reader({ allowed_paths: 'src/' }), ['src/']);
});

test('queue mode pins allowed_paths into the contract and verification attempt', async t => {
  const scoped = 'board_pipeline/,ops/control-room/';
  const x = await queueLab(t, { labels: { ...CONTRACT, allowed_paths: scoped } });
  await x.tick();
  const record = await x.cfg.state.load();
  assert.equal(record.contract.allowed_paths, scoped);
  assert.equal(record.contract.labels.allowed_paths, scoped);
  x.submit('c');
  await x.tick();
  const attempt = x.effects.attempts.at(-1);
  assert.equal(attempt.allowed_paths, scoped);
  assert.equal(attempt.labels.allowed_paths, undefined);
  assert.deepEqual(attempt.labels, {});

  const empty = await queueLab(t, { labels: { ...CONTRACT, allowed_paths: '' } });
  await empty.tick();
  const emptyRecord = await empty.cfg.state.load();
  assert.equal(emptyRecord.contract.allowed_paths, undefined);
  assert.equal(emptyRecord.contract.labels.allowed_paths, undefined);
});

test('claim_not_held verification outcomes and lease-loss throws become lease_lost', async t => {
  for (const verify of [
    async () => ({ outcome: 'denied', reason: 'claim_not_held:409' }),
    async () => { throw new Error('Lease lost'); },
  ]) {
    const x = await lab(t);
    await x.tick();
    x.cfg.verify = verify;
    x.submit('c');
    const out = await x.tick();
    assert.equal(out.phase, 'lease_lost');
    const record = await x.cfg.state.load();
    assert.equal(record.phase, 'lease_lost');
    assert.equal(x.effects.feedback.length, 0);
  }
});

test('an interrupted queue claiming attempt without a task is cleared and retried cleanly', async t => {
  const x = await queueLab(t);
  const claimReady = x.cfg.board.claimReady.bind(x.cfg.board);
  x.cfg.board.claimReady = async () => { throw new Error('transient board read'); };
  assert.equal((await x.tick()).phase, 'idle');
  assert.equal(await x.cfg.state.load(), null);
  assert.equal(x.effects.spawn, 0);
  x.cfg.board.claimReady = claimReady;
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.spawn, 1);
});

test('queue claim WAL binds the card before the write and never repeats a lost acknowledgement', async t => {
  const x = await queueLab(t);
  const claimReady = x.cfg.board.claimReady;
  let intent;
  x.cfg.board.claimReady = async (...args) => {
    await claimReady(...args);
    intent = await x.cfg.state.load();
    throw new Error('lost SDK reply');
  };
  const stopped = await x.tick();
  assert.equal(stopped.phase, 'uncertain');
  assert.equal(stopped.reason, 'claim_outcome_unconfirmed');
  assert.equal(intent.taskId, x.headId());
  assert.equal(intent.phase, 'claiming');
  assert.equal(intent.intent.kind, 'claim');
  assert.equal((await x.card(0)).state, 'claimed');
  await x.cfg.state.save(intent); // crash at the same cut point
  assert.deepEqual(await x.tick(), stopped);
  assert.deepEqual(await x.tick(), stopped);
  assert.equal(x.seen.claim, 1);
  assert.equal(x.effects.spawn, 0);
  await x.cfg.state.save({ ...intent, taskId: undefined, intent: undefined });
  assert.equal((await x.tick()).reason, 'claim_target_unknown', 'old ambiguous WAL is quarantined');
  assert.equal(x.seen.claim, 1);
});

test('queue claim WAL must be durable before SDK writes, ready observation allows a later tick', async t => {
  const x = await queueLab(t);
  const save = x.cfg.state.save;
  x.cfg.state.save = async value => {
    if (value?.intent?.kind === 'claim') throw Object.assign(new Error('WAL unavailable'), { status: 409 });
    await save(value);
  };
  assert.equal((await x.tick()).phase, 'idle');
  assert.equal(x.seen.claim, 0);
  assert.equal((await x.card(0)).state, 'ready');
  x.cfg.state.save = save;
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.seen.claim, 1);
});

test('route change before spawn blocks the claimed card instead of orphaning the lease', async t => {
  const x = await lab(t);
  x.cfg.authorize = async state => state !== 'claimed';
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'route_changed_before_spawn');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(x.effects.spawn, 0);
});

test('confirmed refusal of every pre-spawn worker blocks the claimed card', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () => ({ plan: [ws.PRIMARY_WORKER] }),
  });
  x.cfg.bb.probeAvailability = async () => ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 0 });
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: 'a'.repeat(40) });
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'all_workers_confirmed_refused');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(x.effects.spawn, 0);
});

test('pinTriad exceptions block the claimed card instead of orphaning the lease', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({
    pinTriad: async () => { throw new Error('scorecard exploded'); },
  });
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'route_pin_failed');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(x.effects.spawn, 0);
});

test('a crashed worker is resumed at most twice and then held deterministically', async t => {
  const x = await lab(t);
  const resumes = [];
  x.cfg.bb.resume = async packet => {
    resumes.push(packet);
    return { resumed: true, threadId: packet.attempt.bb_thread_id };
  };
  x.cfg.submissions.read = async (attempt, after) => ({
    turnSeq: after + 1, completed: false, state: 'exited', exitCode: 1,
  });
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(resumes.length, 2);
  assert.deepEqual(resumes.map(packet => packet.crashResumes), [0, 1]);
  const record = await x.cfg.state.load();
  assert.equal(record.crashResumes, 2);
  assert.equal(record.phase, 'working');
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_turn_finished_without_new_handoff');
  assert.equal(resumes.length, 2);
  assert.equal((await x.inspect()).state, 'blocked');
});

test('a typed invalid handoff blocks as invalid instead of crashing verification', async t => {
  const x = await lab(t);
  await x.tick();
  x.cfg.submissions.read = async () => ({ turnSeq: 1, completed: true, state: 'idle', submission: null });
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'invalid_or_stale_submission');
  assert.equal((await x.inspect()).state, 'blocked');
  assert.equal(x.effects.verify, 0);
});

test('crash-resume resets the turn watermark so the fresh terminal turn 1 is accepted', async t => {
  const x = await lab(t);
  x.cfg.bb.resume = async packet => ({ resumed: true, threadId: packet.attempt.bb_thread_id });
  let mode = 'crashed';
  x.cfg.submissions.read = async (attempt, after) => {
    if (mode === 'crashed') return { turnSeq: 1, completed: false, state: 'exited', exitCode: 1 };
    // Свежий возобновлённый терминал нумерует ходы заново с 1: без сброса
    // watermark'а ход 1 masked бы старым after=1 и никогда не дошёл бы.
    return { turnSeq: 1, completed: true, state: 'idle', submission: {
      task_id: attempt.task_id, epoch: attempt.epoch, attempt_id: attempt.attempt_id,
      worker_thread_id: attempt.bb_thread_id, candidate_sha: 'c'.repeat(40) } };
  };
  assert.equal((await x.tick()).phase, 'working');
  // Первый терминал падает на ходе 1 — контроллер возобновляет воркера.
  assert.equal((await x.tick()).phase, 'working');
  const record = await x.cfg.state.load();
  assert.equal(record.turnSeq, 0, 'watermark сброшен для свежего терминала');
  assert.equal(record.crashResumes, 1);
  assert.equal(record.receipt.kind, 'resume');
  mode = 'fresh';
  // Ход 1 свежего терминала принимается немедленно: verify и settle проходят.
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.effects.verify, 1);
  assert.equal((await x.inspect()).result.sha, 'c'.repeat(40));
});

test('crash-resume reset does not swallow a later missing handoff as a legacy record', async t => {
  const x = await lab(t);
  x.cfg.bb.resume = async packet => ({ resumed: true, threadId: packet.attempt.bb_thread_id });
  x.cfg.submissions.read = async (attempt, after) => ({
    turnSeq: after + 1, completed: false, state: 'exited', exitCode: 1 });
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.cfg.state.load()).turnSeq, 0);
  // Третий обрыв без resume: диагностика обязана различать свежий ход без
  // handoff и повторный ход — crashResumes сохраняет это различие при after=0.
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_turn_finished_without_new_handoff');
});

test('recoverInterruptedChecking re-runs verify once when the live claim matches the epoch', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  await x.tick();
  // Вытеснение Spot VM между записью checking и завершением verify(): кандидат
  // зафиксирован, исход проверки неизвестен, но захват всё ещё наш на той же epoch.
  const record = await x.cfg.state.load();
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)] });
  const out = await x.tick();
  assert.equal(out.phase, 'done');
  assert.equal(x.effects.verify, 1, 'verify() повторён ровно один раз');
  assert.equal((await x.inspect()).state, 'completed');
  assert.equal((await x.inspect()).result.sha, 'c'.repeat(40));
  assert.equal((await x.cfg.state.load()).checkingRecovered, true);
});

test('recoverInterruptedChecking stays uncertain when epoch, state diverged or lookup fails', async t => {
  for (const mutate of ['epoch', 'state', 'lookup_fails']) {
    const x = await lab(t);
    x.cfg.recoverInterruptedChecking = true;
    await x.tick();
    const record = await x.cfg.state.load();
    const checking = { ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
      seenShas: ['c'.repeat(40)] };
    if (mutate === 'epoch') checking.epoch = record.epoch + 1;
    if (mutate === 'state') {
      // Карточка уже заблокирована: live.state !== 'claimed' — повтор verify()
      // был бы вторым эффектом поверх чужого результата.
      await x.cfg.board.block(x.cfg.route.taskId, record.epoch, 'external block');
    }
    if (mutate === 'lookup_fails') {
      const lookup = x.cfg.board.lookup.bind(x.cfg.board);
      x.cfg.board.lookup = async (...args) => {
        if (String(args[0]) === String(x.cfg.route.taskId)) throw new Error('board read lost');
        return lookup(...args);
      };
    }
    await x.cfg.state.save(checking);
    const out = await x.tick();
    assert.equal(out.phase, 'uncertain', mutate);
    assert.equal(out.reason, 'interrupted_checking', mutate);
    assert.equal(x.effects.verify, 0, `verify() не повторяется при ${mutate}`);
  }
});

test('a repeated interruption of the same checking round is not recovered twice', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  await x.tick();
  const record = await x.cfg.state.load();
  // Маркер checkingRecovered уже стоит: повторное вытеснение того же раунда —
  // строгий uncertain, а не бесконечный цикл перепроверки.
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)], checkingRecovered: true });
  const out = await x.tick();
  assert.equal(out.phase, 'uncertain');
  assert.equal(out.reason, 'interrupted_checking');
  assert.equal(x.effects.verify, 0);
});

test('without recoverInterruptedChecking an interrupted checking stays strictly uncertain', async t => {
  const x = await lab(t);
  await x.tick();
  const record = await x.cfg.state.load();
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)] });
  const out = await x.tick();
  assert.equal(out.phase, 'uncertain');
  assert.equal(out.reason, 'interrupted_checking');
  assert.equal(x.effects.verify, 0);
});

test('a terminal receipt on the interrupted checking record blocks recovery', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  await x.tick();
  const record = await x.cfg.state.load();
  // Терминальная квитанция результата означает завершённую обработку:
  // повтор verify() был бы вторым внешним эффектом.
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)], receipt: { kind: 'block' } });
  const out = await x.tick();
  assert.equal(out.phase, 'uncertain');
  assert.equal(out.reason, 'interrupted_checking');
  assert.equal(x.effects.verify, 0);
});

// ── Core P1-6/P1-7 + worker_working_timeout: кросс-ревью регрессии ──

test('a non-lease denied verification result blocks the card instead of orphaning it', async t => {
  const x = await lab(t);
  await x.tick();
  x.cfg.verify = async () => ({ outcome: 'denied', reason: 'journal_subject_mismatch' });
  x.submit('c');
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'journal_subject_mismatch');
  assert.equal((await x.inspect()).state, 'blocked', 'карточка видимо заблокирована, не бесхозный hold');
  const record = await x.cfg.state.load();
  assert.equal(record.receipt?.kind, 'block');
});

test('lease-related denied verification results still become lease_lost without a block', async t => {
  for (const reason of ['claim_not_held:409', 'claim_lost_before_review:gone', 'epoch_mismatch:2']) {
    const x = await lab(t);
    await x.tick();
    x.cfg.verify = async () => ({ outcome: 'denied', reason });
    x.submit('c');
    const out = await x.tick();
    assert.equal(out.phase, 'lease_lost', reason);
    assert.notEqual((await x.inspect()).state, 'blocked', `без board.block при потерянной аренде: ${reason}`);
  }
});

test('recoverInterruptedChecking passes a monotonic recoverySeq to verify as a controller argument', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  const seen = [];
  const origVerify = x.cfg.verify;
  x.cfg.verify = async (attempt, submission, options) => {
    seen.push(options);
    return origVerify(attempt, submission, options);
  };
  await x.tick();
  const record = await x.cfg.state.load();
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)] });
  const out = await x.tick();
  assert.equal(out.phase, 'done');
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['onL2Checkpoint', 'recoverySeq']);
  assert.equal(seen[0].recoverySeq, 1, 'first recovery carries recoverySeq 1');
  assert.equal(typeof seen[0].onL2Checkpoint, 'function');
  assert.equal((await x.cfg.state.load()).recoverySeq, 1, 'счётчик персистентен в записи попытки');
});

test('recoverySeq increments monotonically across interrupted rounds of one attempt', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  let captured;
  const origVerify = x.cfg.verify;
  x.cfg.verify = async (attempt, submission, options) => {
    captured = options;
    return origVerify(attempt, submission, options);
  };
  await x.tick();
  const record = await x.cfg.state.load();
  // Ранняя прерванная проверка уже восстанавливалась однажды (recoverySeq 1):
  // следующее восстановление обязано увеличить счётчик, а не начать заново.
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)], recoverySeq: 1 });
  const out = await x.tick();
  assert.equal(out.phase, 'done');
  assert.deepEqual(Object.keys(captured).sort(), ['onL2Checkpoint', 'recoverySeq']);
  assert.equal(captured.recoverySeq, 2);
  assert.equal(typeof captured.onL2Checkpoint, 'function');
  assert.equal((await x.cfg.state.load()).recoverySeq, 2);
});

test('a plain working-phase verify call carries no recoverySeq argument', async t => {
  const x = await lab(t);
  let captured = { sentinel: true };
  const origVerify = x.cfg.verify;
  x.cfg.verify = async (attempt, submission, options) => {
    captured = options;
    return origVerify(attempt, submission, options);
  };
  await x.tick();
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.deepEqual(Object.keys(captured), ['onL2Checkpoint']);
  assert.equal(captured.recoverySeq, undefined, 'primary verification carries no recovery counter');
  assert.equal(typeof captured.onL2Checkpoint, 'function');
});

test('a stuck worker is stopped and the card blocked once the working wall-clock budget is exceeded', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  x.cfg.workingTimeoutMs = 5_000;
  const stopped = [];
  x.cfg.bb.stop = async id => {
    stopped.push(id);
    return { stopped: true };
  };
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.tick()).phase, 'working', 'свежая попытка в бюджете');
  const record = await x.cfg.state.load();
  assert.ok(Number.isFinite(record.roundWorkingSince), 'round wall clock is durable');
  t.mock.timers.tick(4_000);
  assert.equal((await x.tick()).phase, 'working', 'бюджет ещё не исчерпан');
  assert.equal(stopped.length, 0);
  t.mock.timers.tick(2_000);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_working_timeout');
  assert.deepEqual(stopped, ['thr_fixture'], 'зависший воркер остановлен до блока');
  assert.equal((await x.inspect()).state, 'blocked');
});

test('the idle timeout default is twenty minutes and a submitted turn is never killed', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  x.cfg.now = () => clock;
  await x.tick();
  assert.equal((await x.tick()).phase, 'working');
  clock += 20 * 60_000 - 1;
  assert.equal((await x.tick()).phase, 'working', 'just before the idle boundary remains active');
  x.submit('c');
  clock += 10_000;
  assert.equal((await x.tick()).phase, 'done', 'a real submitted handoff takes precedence over timeout');
});

test('the idle timeout fires at the default twenty minutes for a silent worker', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  x.cfg.now = () => clock;
  await x.tick();
  assert.equal((await x.tick()).phase, 'working');
  clock += 20 * 60_000;
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_idle_timeout');
  assert.equal((await x.inspect()).state, 'blocked');
});

test('a failing bb.stop does not cancel the working-timeout block', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  x.cfg.workingTimeoutMs = 1_000;
  x.cfg.bb.stop = async () => { throw new Error('transport lost'); };
  await x.tick();
  await x.tick();
  t.mock.timers.tick(2_000);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_working_timeout');
  assert.equal((await x.inspect()).state, 'blocked');
});

test('the working clock survives a restart instead of resetting on adopt', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  x.cfg.workingTimeoutMs = 10_000;
  await x.tick();
  await x.tick();
  const first = await x.cfg.state.load();
  t.mock.timers.tick(6_000);
  // Рестарт контроллера: адаптер пустой, запись та же — часы не обнуляются.
  x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot' });
  assert.equal((await x.tick()).phase, 'working');
  const resumed = await x.cfg.state.load();
  assert.equal(resumed.roundWorkingSince, first.roundWorkingSince, 'wall-clock монотонен через рестарт');
  t.mock.timers.tick(5_000);
  const out = await x.tick();
  assert.equal(out.reason, 'worker_working_timeout');
});

test('an invalid workingTimeoutMs is rejected before any effect', async t => {
  const x = await lab(t);
  for (const bad of [0, -1, NaN, Infinity, 1.5]) {
    x.cfg.workingTimeoutMs = bad;
    await assert.rejects(() => x.tick(), /enrolled route/);
    assert.equal(x.effects.spawn, 0);
  }
});

// --- Astra #15 (P1): policyDigest слота — часть queue-допуска ---
test('queue mode with a pinned policyDigest never claims a card of a foreign policy', async t => {
  // Карточка поставлена под policy_digest = 'b'×64 (CONTRACT): совпадение —
  // захват, чужой дайджест слота — 0 эффектов, карточка остаётся ready.
  const foreign = await queueLab(t);
  foreign.route.policyDigest = 'f'.repeat(64);
  assert.equal((await foreign.tick()).phase, 'idle');
  assert.equal(foreign.seen.claim, 0, 'слот с чужой политикой не крадёт карточку');
  assert.equal((await foreign.card(0)).state, 'ready');

  const own = await queueLab(t);
  own.route.policyDigest = CONTRACT.policy_digest;
  assert.equal((await own.tick()).phase, 'working');
  assert.equal(own.seen.claim, 1, 'совпадающий policy_digest допускается');
  own.submit('c');
  assert.equal((await own.tick()).phase, 'done');

  // Без закреплённого policyDigest маршрута — прежний допуск (совместимость).
  const legacy = await queueLab(t);
  assert.equal((await legacy.tick()).phase, 'working');
  assert.equal(legacy.seen.claim, 1);
});

// --- Astra #23 (P2): класс размера карточки доезжает до scorecard-роутинга ---
test('queue mode pins canonical lowercase size classes into the contract labels', async t => {
  for (const [label, expected] of [['S', 's'], ['M', 'm'], ['L', 'l'], ['s', 's']]) {
    const x = await queueLab(t, { labels: { ...CONTRACT, size: label } });
    await x.tick();
    const record = await x.cfg.state.load();
    assert.equal(record.contract.labels.size, expected, `size ${label} → ${expected}`);
    x.submit('c');
    await x.tick();
    assert.equal(x.effects.attempts.at(-1).labels.size, expected);
  }
  // Неканоничный/мусорный размер не закрепляется — прежний откат в unknown.
  for (const bad of ['XL', 'medium', '1', '']) {
    const x = await queueLab(t, { labels: { ...CONTRACT, size: bad } });
    await x.tick();
    const record = await x.cfg.state.load();
    assert.equal(record.contract.labels.size, undefined, `size ${JSON.stringify(bad)} не закрепляется`);
  }
  // Без метки размера labels пусты, как раньше.
  const plain = await queueLab(t);
  await plain.tick();
  assert.deepEqual((await plain.cfg.state.load()).contract.labels, {});
});

// --- Astra #16 (P1): транзитные сбои обновления аренды не теряют попытку ---
function transientBoardError(statusCode) {
  const error = new Error(statusCode === null ? 'temporary network timeout' : `HTTP ${statusCode}`);
  if (statusCode !== null) error.statusCode = statusCode;
  return error;
}

function breakRenewal(x, failures) {
  let left = failures;
  const verifyHeld = x.cfg.board.verifyHeld.bind(x.cfg.board);
  x.cfg.board.verifyHeld = async (...args) => {
    if (left > 0) {
      left--;
      throw transientBoardError(left % 2 === 0 ? 503 : null);
    }
    return verifyHeld(...args);
  };
  return { verifyHeld };
}

test('a single transient 503/timeout renewal failure retains the attempt and recovers', async t => {
  const x = await lab(t);
  await x.tick();
  assert.equal((await x.tick()).phase, 'working');
  breakRenewal(x, 2);
  // Два подряд транзитных сбоя: попытка остаётся working, карточка захвачена,
  // счётчик растёт — никакого lease_lost и никакого второго spawn.
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.cfg.state.load()).transientLeaseFailures, 1);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.cfg.state.load()).transientLeaseFailures, 2);
  assert.equal((await x.inspect()).state, 'claimed');
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.effects.verify, 0);
  // Board восстановился: обновление проходит, счётчик сброшен, сдача принимается.
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal((await x.cfg.state.load()).transientLeaseFailures, 0);
  assert.equal((await x.inspect()).result.sha, 'c'.repeat(40));
});

test('definitive claim loss still journals lease_lost immediately on the first tick', async t => {
  const x = await lab(t);
  await x.tick();
  const verifyHeld = x.cfg.board.verifyHeld.bind(x.cfg.board);
  x.cfg.board.verifyHeld = async (...args) => {
    const error = new Error('claim_lost');
    error.code = 'claim_lost';
    error.statusCode = 409;
    throw error;
  };
  void verifyHeld;
  assert.equal((await x.tick()).phase, 'lease_lost');
  const record = await x.cfg.state.load();
  assert.equal(record.phase, 'lease_lost');
  assert.equal(record.reason, 'no_verified_claim_keep_worktree_reserved');
});

test('bounded consecutive transient failures end in lease_lost without ever verifying', async t => {
  const x = await lab(t);
  await x.tick();
  breakRenewal(x, MAX_TRANSIENT_LEASE_FAILURES + 3);
  for (let count = 1; count < MAX_TRANSIENT_LEASE_FAILURES; count++) {
    assert.equal((await x.tick()).phase, 'working', `повтор ${count} ещё не терминален`);
    assert.equal((await x.cfg.state.load()).transientLeaseFailures, count);
  }
  const out = await x.tick();
  assert.equal(out.phase, 'lease_lost');
  assert.equal(out.reason, 'lease_renewal_transient_failures_exhausted');
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.effects.verify, 0);
  // Повторный тик не воскрешает попытку.
  assert.equal((await x.tick()).phase, 'lease_lost');
});

test('transient failures past the lease expiry journal lease_lost instead of endless retry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  await x.tick();
  breakRenewal(x, 100);
  assert.equal((await x.tick()).phase, 'working');
  // Аренда лаборатории — 30 секунд: после истечения повторять нечего.
  t.mock.timers.tick(31_000);
  const out = await x.tick();
  assert.equal(out.phase, 'lease_lost');
  assert.equal(out.reason, 'lease_expired_during_transient_renewal_failure');
});

// --- Review P1 (controller.mjs:556): fail-closed — повторяются только распознанные
// транзитные сбои; потеря владения adopt() и не-транзитные 4xx терминальны сразу ---
test('a lost-ownership adopt failure journals lease_lost on the very first tick', async t => {
  // Реальная форма ошибки adopt() при потере карточки (release/block/complete или
  // захват другой эпохой): даже без кода она не является транзитным сбоем Board.
  for (const shape of [
    () => new Error('Held epoch no longer owns the card'),
    () => Object.assign(new Error('Held epoch no longer owns the card'), { code: 'epoch_mismatch' }),
  ]) {
    const y = await lab(t);
    await y.tick();
    y.cfg.board.adopt = async () => { throw shape(); };
    const out = await y.tick();
    assert.equal(out.phase, 'lease_lost', 'первый же тик — терминал, без 4 повторов в working');
    assert.equal(out.reason, 'no_verified_claim_keep_worktree_reserved');
    assert.equal((await y.cfg.state.load()).transientLeaseFailures ?? 0, 0);
    assert.equal((await y.tick()).phase, 'lease_lost', 'терминал устойчив');
  }
});

test('non-transient 4xx and capability errors are terminal immediately, never retried', async t => {
  for (const [name, make] of [
    ['HTTP 400', () => Object.assign(new Error('HTTP 400'), { statusCode: 400 })],
    ['HTTP 401', () => Object.assign(new Error('HTTP 401'), { statusCode: 401 })],
    ['HTTP 403', () => Object.assign(new Error('HTTP 403'), { statusCode: 403 })],
    ['HTTP 404', () => Object.assign(new Error('HTTP 404'), { statusCode: 404 })],
    ['capability revoked', () => new Error('no native claim is held for this attempt')],
  ]) {
    const x = await lab(t);
    await x.tick();
    const failure = make();
    x.cfg.board.verifyHeld = async () => { throw failure; };
    const out = await x.tick();
    assert.equal(out.phase, 'lease_lost', `${name}: немедленный терминал`);
    assert.equal(out.reason, 'no_verified_claim_keep_worktree_reserved', name);
    assert.equal(x.effects.spawn, 1, `${name}: нет повторного spawn`);
  }
});

// --- Review P1 (controller.mjs:559): record.until обновляется из proof.until ---
test('successful renewals refresh record.until so a transient failure past the initial lease window retries', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  await x.tick();
  const initial = (await x.cfg.state.load()).until;
  assert.ok(Number.isFinite(Date.parse(initial)), 'until зафиксирован при захвате');
  // Аренда лаборатории 30 секунд: через 20 секунд обновление продлевает её до t0+50.
  t.mock.timers.tick(20_000);
  assert.equal((await x.tick()).phase, 'working');
  const renewed = (await x.cfg.state.load()).until;
  assert.notEqual(renewed, initial, 'record.until следует за фактическим продлением аренды');
  assert.ok(Date.parse(renewed) > Date.parse(initial), 'продление двигает истечение вперёд');
  // Теперь за пределами ПЕРВОНАЧАЛЬНОГО окна (t0+30), но внутри продлённой аренды:
  // одиночный транзитный 503/timeout обязан удержать попытку, а не истечь ложно.
  t.mock.timers.tick(15_000); // t0+35: initial уже в прошлом
  assert.ok(Date.now() >= Date.parse(initial), 'исходное окно аренды истекло');
  assert.ok(Date.now() < Date.parse(renewed), 'продлённая аренда действует');
  breakRenewal(x, 1);
  assert.equal((await x.tick()).phase, 'working', 'транзитный сбой после первого окна — повтор, не терминал');
  assert.equal((await x.cfg.state.load()).transientLeaseFailures, 1);
  // Board восстановился: счётчик сброшен, until вновь продлевается, сдача проходит.
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal((await x.cfg.state.load()).transientLeaseFailures, 0);
});

test('record.until tracks every successful renewal monotonically with the lease window', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  await x.tick();
  let previous = (await x.cfg.state.load()).until;
  for (const step of [10_000, 10_000, 5_000]) {
    t.mock.timers.tick(step);
    assert.equal((await x.tick()).phase, 'working');
    const current = (await x.cfg.state.load()).until;
    assert.ok(Date.parse(current) > Date.parse(previous), 'каждое продление обновляет until');
    previous = current;
  }
  // Без mock-времени until не протухает и без движения часов.
  const plain = await lab(t);
  await plain.tick();
  const first = (await plain.cfg.state.load()).until;
  await plain.tick();
  assert.equal(typeof (await plain.cfg.state.load()).until, 'string');
  assert.ok(Number.isFinite(Date.parse(first)));
});

// ── Astra post-fix audit: validated notes/dispute replay + writerStartedAt ──

test('checking phase persists validated submission notes and dispute in the durable record', async t => {
  const x = await lab(t);
  await x.tick();
  const envelopes = [];
  x.cfg.submissions = { async read(attempt, after) {
    if (after < 1) return { turnSeq: 1, submission: {
      task_id: attempt.task_id, epoch: attempt.epoch, attempt_id: attempt.attempt_id,
      worker_thread_id: attempt.bb_thread_id, candidate_sha: 'c'.repeat(40),
      notes: ['postоронняя\u0007 находка   с\tпробелами'],
      dispute: { finding_ref: 'f1', justification: 'не воспроизводится', spec_evidence: 'пункт 2 спеки' },
    } };
  } };
  const snapshots = [];
  const save0 = x.cfg.state.save;
  x.cfg.state.save = async value => {
    if (value?.phase === 'checking') snapshots.push(structuredClone(value));
    return save0(value);
  };
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(snapshots.length, 1, 'запись checking зафиксирована ровно один раз');
  assert.deepEqual(snapshots[0].submissionNotes, ['postоронняя находка с пробелами'],
    'заметки закрепляются в валидированной санитизированной форме');
  assert.deepEqual(snapshots[0].submissionDispute,
    { finding_ref: 'f1', justification: 'не воспроизводится', spec_evidence: 'пункт 2 спеки' });
});

test('a checking round without notes or dispute clears the pinned values of the previous round', async t => {
  const x = await lab(t);
  await x.tick();
  // Раунд 1: сдача с заметками и спором — красный L1 (sha 'b…'), rework.
  // Раунд 2: сдача без них — ключи записи обязаны быть сброшены, иначе
  // восстановление реконструировало бы конверт с чужими заметками.
  let round = 1;
  const envelope = (attempt, sha, extra = {}) => ({
    task_id: attempt.task_id, epoch: attempt.epoch, attempt_id: attempt.attempt_id,
    worker_thread_id: attempt.bb_thread_id, candidate_sha: sha, ...extra,
  });
  x.cfg.submissions = { async read(attempt, after) {
    if (round === 1 && after === 0) {
      return { turnSeq: 1, submission: envelope(attempt, 'b'.repeat(40), {
        notes: ['вне_scope находка'],
        dispute: { finding_ref: 'f1', justification: 'j', spec_evidence: 's' } }) };
    }
    if (round === 2 && after === 1) {
      return { turnSeq: 2, submission: envelope(attempt, 'c'.repeat(40)) };
    }
  } };
  const snapshots = [];
  const save0 = x.cfg.state.save;
  x.cfg.state.save = async value => {
    if (value?.phase === 'checking' && value.sha) snapshots.push(structuredClone(value));
    return save0(value);
  };
  await x.tick(); // раунд 1: checking(b…) → rework → feedback
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0].submissionNotes, ['вне_scope находка']);
  assert.deepEqual(snapshots[0].submissionDispute, { finding_ref: 'f1', justification: 'j', spec_evidence: 's' });
  round = 2;
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1].submissionNotes, undefined, 'заметки прошлого раунда сброшены');
  assert.equal(snapshots[1].submissionDispute, undefined, 'спор прошлого раунда сброшен');
  assert.equal(Object.hasOwn(snapshots[1], 'submissionNotes'), true,
    'сброс пишется явным undefined-ключом патча, а не отсутствием ключа');
});

test('recoverInterruptedChecking replays validated notes and dispute into the re-run verify', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  const seen = [];
  const origVerify = x.cfg.verify;
  x.cfg.verify = async (attempt, submission, options) => {
    seen.push(structuredClone(submission));
    return origVerify(attempt, submission, options);
  };
  await x.tick();
  const record = await x.cfg.state.load();
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)],
    submissionNotes: ['вне_scope находка передана заметкой'],
    submissionDispute: { finding_ref: 'f3', justification: 'не относится к diff', spec_evidence: 'спека §3' } });
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(seen.length, 1, 'verify повторён ровно один раз');
  assert.deepEqual(seen[0].notes, ['вне_scope находка передана заметкой']);
  assert.deepEqual(seen[0].dispute,
    { finding_ref: 'f3', justification: 'не относится к diff', spec_evidence: 'спека §3' });
  assert.equal(seen[0].candidate_sha, 'c'.repeat(40));
});

test('a replayed checking recovery without pinned notes submits no notes at all', async t => {
  const x = await lab(t);
  x.cfg.recoverInterruptedChecking = true;
  const seen = [];
  const origVerify = x.cfg.verify;
  x.cfg.verify = async (attempt, submission, options) => {
    seen.push(structuredClone(submission));
    return origVerify(attempt, submission, options);
  };
  await x.tick();
  const record = await x.cfg.state.load();
  await x.cfg.state.save({ ...record, phase: 'checking', sha: 'c'.repeat(40), turnSeq: 1,
    seenShas: ['c'.repeat(40)] });
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(Object.hasOwn(seen[0], 'notes'), false, 'без закреплённых заметок конверт их не несёт');
  assert.equal(Object.hasOwn(seen[0], 'dispute'), false);
});

test('writerStartedAt is pinned once at launch and survives renewals and a restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const x = await lab(t);
  await x.tick();
  const first = await x.cfg.state.load();
  assert.ok(Number.isFinite(first.writerStartedAt), 'якорь писателя закреплён при запуске');
  t.mock.timers.tick(9_000);
  // Продление аренды двигает until, но никогда — writerStartedAt.
  await x.tick();
  const renewed = await x.cfg.state.load();
  assert.equal(renewed.writerStartedAt, first.writerStartedAt, 'якорь неизменен при продлении аренды');
  assert.notEqual(renewed.until, first.until, 'until продления действительно сдвинулся');
  // Рестарт контроллера: адаптер пустой, запись та же — якорь не пересоздаётся.
  x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot' });
  t.mock.timers.tick(5_000);
  await x.tick();
  assert.equal((await x.cfg.state.load()).writerStartedAt, first.writerStartedAt);
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
});

async function transientRecoveryLab(t, { observation = {}, inspect = {} } = {}) {
  const x = await lab(t);
  let now = 1000;
  x.cfg.now = () => now;
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: x.cfg.route.base, ...inspect });
  let current = {
    state: 'exited', exitCode: 137, completed: false,
    workerStoppedEvidence: true, workerBoundEvidence: true, sessionId: 'session-1',
    ...observation,
  };
  x.cfg.submissions.read = async (attempt, after) => current === null ? undefined
    : { ...current, turnSeq: after + 1 };
  const resumes = [];
  const spawnIds = [];
  x.cfg.bb.spawn = async () => {
    x.effects.spawn++;
    const threadId = `thr_rec${spawnIds.length + 1}`;
    spawnIds.push(threadId);
    return { threadId };
  };
  x.cfg.bb.resume = async packet => {
    resumes.push(packet);
    assert.equal(packet.sessionId, current?.sessionId);
    return { resumed: true, threadId: packet.attempt.bb_thread_id };
  };
  return { ...x, resumes, spawnIds,
    setNow: value => { now = value; },
    now: () => now,
    setObservation: value => { current = value; },
    observation: () => current };
}

test('transient recovery cooldown waits across restart, resumes the same hc thread and caps two recoveries', async t => {
  const x = await transientRecoveryLab(t);
  const started = await x.tick();
  assert.equal(started.phase, 'working');
  assert.equal(x.effects.spawn, 1);

  assert.equal((await x.tick()).phase, 'cooldown_wait');
  let record = await x.cfg.state.load();
  assert.equal(record.resumeAt, 31_000);
  assert.equal(record.transientRecoveries, 1);
  assert.equal(x.resumes.length, 0);
  assert.equal(x.effects.spawn, 1);

  x.setNow(30_999);
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  assert.equal(x.resumes.length, 0);
  // Restart-equivalent controller: the same durable record and a fresh native port.
  x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot' });
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  assert.equal(x.resumes.length, 0);
  assert.equal(x.effects.spawn, 1);

  x.setNow(31_000);
  const resumed = await x.tick();
  assert.equal(resumed.phase, 'working');
  assert.equal(resumed.epoch, started.epoch);
  assert.equal(resumed.threadId, started.threadId);
  assert.equal(x.resumes.length, 1);
  assert.equal(x.effects.spawn, 1, 'cooldown resume never spawns another writer');

  assert.equal((await x.tick()).phase, 'cooldown_wait');
  record = await x.cfg.state.load();
  assert.equal(record.transientRecoveries, 2);
  assert.equal(record.resumeAt, 61_000);
  x.setNow(60_999);
  await x.tick();
  assert.equal(x.resumes.length, 1);
  x.setNow(61_000);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.resumes.length, 2);
  assert.equal(x.effects.spawn, 1);

  const blocked = await x.tick();
  assert.equal(blocked.phase, 'hold', 'a later proved crash after two recoveries blocks deterministically');
  record = await x.cfg.state.load();
  assert.equal(record.transientRecoveries, 2, 'the recovery counter is preserved rather than reset or incremented');
  assert.equal(x.resumes.length, 2);
  assert.equal(x.effects.spawn, 1);
  assert.equal((await x.inspect()).state, 'blocked');
});

for (const proof of [false, undefined]) {
  test(`transient recovery cooldown has no legacy fallback when stopped proof is ${proof === false ? 'false' : 'unknown'}`, async t => {
    const x = await transientRecoveryLab(t, { observation: { workerStoppedEvidence: proof } });
    const started = await x.tick();
    const out = await x.tick();
    assert.notEqual(out.phase, 'cooldown_wait');
    const record = await x.cfg.state.load();
    assert.equal(record.transientRecoveries ?? 0, 0);
    assert.equal(record.crashResumes ?? 0, 0, 'rejected Spot evidence must not enter the ordinary crash-resume path');
    assert.equal(record.epoch, started.epoch);
    assert.equal(x.resumes.length, 0);
    assert.equal(x.effects.spawn, 1);
  });
}

test('transient recovery cooldown neither resumes nor reclaims a dirty tree without a session', async t => {
  const x = await transientRecoveryLab(t, {
    observation: { sessionId: undefined },
    inspect: { clean: false },
  });
  const started = await x.tick();
  const out = await x.tick();
  assert.notEqual(out.phase, 'cooldown_wait');
  const record = await x.cfg.state.load();
  assert.equal(record.epoch, started.epoch);
  assert.equal(record.transientRecoveries ?? 0, 0);
  assert.equal(record.crashResumes ?? 0, 0);
  assert.equal(x.resumes.length, 0);
  assert.equal(x.effects.spawn, 1);
});

test('transient recovery cooldown lets an unseen bound submission win over exit evidence', async t => {
  const x = await transientRecoveryLab(t);
  let inspections = 0;
  x.cfg.bb.inspectWorktree = async () => {
    inspections++;
    return { clean: true, head: x.cfg.route.base };
  };
  x.cfg.submissions.read = async attempt => ({
    state: 'exited', exitCode: 137, completed: false,
    workerStoppedEvidence: true, sessionId: 'session-1', turnSeq: 1,
    submission: {
      task_id: attempt.task_id, epoch: attempt.epoch, attempt_id: attempt.attempt_id,
      worker_thread_id: attempt.bb_thread_id, candidate_sha: 'c'.repeat(40),
    },
  });
  await x.tick();
  assert.equal((await x.tick()).phase, 'done');
  const record = await x.cfg.state.load();
  assert.equal(record.transientRecoveries ?? 0, 0);
  assert.equal(inspections, 0, 'the bound handoff is accepted before transient recovery inspection');
  assert.equal(x.resumes.length, 0);
  assert.equal(x.effects.verify, 1);
  assert.equal((await x.inspect()).result.sha, 'c'.repeat(40));
});

test('transient recovery cooldown reclaims a clean base tree without a session as an epoch+1 fresh attempt', async t => {
  const x = await transientRecoveryLab(t, { observation: { sessionId: undefined } });
  const started = await x.tick();
  assert.equal(started.epoch, 1);
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  x.setNow(31_000);
  for (let i = 0; i < 4 && x.effects.spawn < 2; i++) await x.tick();
  assert.equal(x.effects.spawn, 2, 'exactly one spawn for the original attempt and one for the reclaimed attempt');
  x.setObservation(null);

  assert.equal(x.resumes.length, 0, 'without a session there is no agent resume fallback');
  const record = await x.cfg.state.load();
  assert.equal(record.epoch, started.epoch + 1);
  assert.notEqual(record.attemptId, started.attemptId);
  assert.equal(record.phase, 'working');
  assert.equal(record.threadId, x.spawnIds[1]);
  assert.equal((await x.inspect()).state, 'claimed');
  assert.equal((await x.inspect()).epoch, started.epoch + 1);

  await x.tick();
  assert.equal(x.effects.spawn, 2, 'restarting or re-ticking the reclaimed attempt does not spawn again');
});

for (const [label, result] of [
  ['an ambiguous result', {}],
  ['a wrong-thread result', { resumed: true, threadId: 'thr_other' }],
  ['a thrown outcome', new Error('lost resume outcome')],
]) {
  test(`transient recovery cooldown never retries ${label}`, async t => {
    const x = await transientRecoveryLab(t);
    x.cfg.bb.resume = async packet => {
      x.resumes.push(packet);
      assert.equal(packet.sessionId, 'session-1');
      if (result instanceof Error) throw result;
      return result;
    };
    await x.tick();
    assert.equal((await x.tick()).phase, 'cooldown_wait');
    x.setNow(31_000);
    await x.tick();
    assert.equal(x.resumes.length, 1);
    await x.tick();
    x.setNow(61_000);
    await x.tick();
    assert.equal(x.resumes.length, 1, 'an unconfirmed resume is quarantined, not retried');
    assert.equal(x.effects.spawn, 1);
  });
}

test('transient recovery cooldown lets a late bound inbox submission win while waiting', async t => {
  const x = await transientRecoveryLab(t);
  await x.tick();
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  x.setObservation({
    state: 'exited', exitCode: 137, completed: false,
    workerStoppedEvidence: true, sessionId: 'session-1',
    submission: {
      task_id: x.cfg.route.taskId, epoch: 1, attempt_id: (await x.cfg.state.load()).attemptId,
      worker_thread_id: (await x.cfg.state.load()).threadId, candidate_sha: 'c'.repeat(40),
    },
  });
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.resumes.length, 0);
  assert.equal(x.effects.verify, 1);
  assert.equal((await x.cfg.state.load()).transientRecoveries, 1,
    'the already entered wait stays accounted, but no recovery effect runs');
});

test('transient recovery cooldown refuses restart when the unsuccessful-turn handoff is invalid', async t => {
  const x = await transientRecoveryLab(t, { observation: { handoffError: true } });
  await x.tick();
  const out = await x.tick();
  assert.notEqual(out.phase, 'cooldown_wait');
  assert.equal(x.resumes.length, 0);
  assert.equal((await x.cfg.state.load()).transientRecoveries ?? 0, 0);
  assert.equal(x.effects.verify, 0);
});

test('transient recovery cooldown stops a proved provider-outage live agent only once and reprobes before waiting', async t => {
  const until = new Date(61_000).toISOString();
  const x = await transientRecoveryLab(t, { observation: {
    state: 'blocked', exitCode: undefined, reason: 'quota_exhausted', until,
    workerStoppedEvidence: false,
  } });
  const stops = [];
  x.cfg.bb.stop = async id => {
    stops.push(id);
    x.setObservation({ state: 'exited', exitCode: 1, completed: false,
      reason: 'quota_exhausted', until, workerStoppedEvidence: true, sessionId: 'session-1' });
    return { stopped: true };
  };
  await x.tick();
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  assert.deepEqual(stops, ['thr_rec1']);
  assert.equal(x.resumes.length, 0);
  assert.equal((await x.cfg.state.load()).transientRecoveries, 1);
});

test('transient recovery cooldown never stops a live agent merely for a tail quoting HTTP 429', async t => {
  const x = await transientRecoveryLab(t, { observation: {
    state: 'blocked', exitCode: undefined, tail: 'worker printed HTTP 429 in prose',
    workerStoppedEvidence: false,
  } });
  const stops = [];
  x.cfg.bb.stop = async id => { stops.push(id); return { stopped: true }; };
  await x.tick();
  const out = await x.tick();
  assert.notEqual(out.phase, 'cooldown_wait');
  assert.deepEqual(stops, []);
  assert.equal(x.resumes.length, 0);
});

test('transient recovery cooldown reproof uses the original quota evidence time rather than expiring at the deadline', async t => {
  const until = new Date(31_000).toISOString();
  const x = await transientRecoveryLab(t, { observation: {
    exitCode: 1, reason: 'quota_exhausted', until,
  } });
  await x.tick();
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  const waiting = await x.cfg.state.load();
  assert.ok(waiting.resumeAt > 31_000, 'deterministic jitter is part of the persisted deadline');
  x.setNow(waiting.resumeAt);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.resumes.length, 1);
});

test('transient recovery confirmed resumes consume the ordinary crash budget', async t => {
  const x = await transientRecoveryLab(t);
  await x.tick();
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  x.setNow(31_000);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.cfg.state.load()).crashResumes, 1);
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  x.setNow(61_000);
  assert.equal((await x.tick()).phase, 'working');
  assert.equal((await x.cfg.state.load()).crashResumes, 2);
});

test('transient recovery never legacy-resumes an unknown raw exit 137', async t => {
  const x = await transientRecoveryLab(t, { observation: {
    workerStoppedEvidence: undefined, sessionId: undefined, workerBoundEvidence: undefined,
  } });
  await x.tick();
  const out = await x.tick();
  assert.notEqual(out.phase, 'working');
  assert.equal(x.resumes.length, 0);
});

test('worker supervision keeps a 100 minute round alive across changing tail tree and turn evidence', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  x.cfg.now = () => clock;
  await x.tick();
  const first = await x.cfg.state.load();
  assert.ok(Number.isSafeInteger(first.roundWorkingSince), 'round wall anchor is durable');
  assert.equal(first.roundToken, `spawn:${first.attemptId}`);
  assert.equal(first.lastWorkerProgressAt, first.roundWorkingSince);
  let tree = 'tree-0';
  let tail = 'tail-0';
  let turn = 0;
  x.cfg.readWorktreeProgress = async () => ({ tree });
  x.cfg.submissions.read = async () => ({ state: 'working', progress: { tail, turn } });
  assert.equal((await x.tick()).phase, 'working', 'first sample is a baseline only');
  for (let step = 1; step <= 7; step++) {
    clock += 15 * 60_000;
    if (step % 3 === 1) tree = `tree-${step}`;
    if (step % 3 === 2) tail = `tail-${step}`;
    if (step % 3 === 0) turn = step;
    assert.equal((await x.tick()).phase, 'working', `fresh evidence at minute ${step * 15}`);
  }
  const record = await x.cfg.state.load();
  assert.equal(record.roundWorkingSince, first.roundWorkingSince, 'progress never resets round wall');
  assert.equal(clock - record.roundWorkingSince, 105 * 60_000);
  assert.equal(record.progressTurn, 6);
});

test('worker supervision idle edge uses the old anchor for unchanged or absent samples', async t => {
  for (const mode of ['same-tail', 'absent']) {
    const x = await lab(t);
    let clock = 1_800_000_000_000;
    x.cfg.now = () => clock;
    await x.tick();
    x.cfg.readWorktreeProgress = async () => null;
    x.cfg.submissions.read = async () => mode === 'same-tail'
      ? { state: 'working', progress: { tail: 'unchanged' } }
      : undefined;
    assert.equal((await x.tick()).phase, 'working');
    clock += 20 * 60_000 - 1;
    assert.equal((await x.tick()).phase, 'working', 'just before the idle boundary');
    clock += 1;
    const out = await x.tick();
    assert.equal(out.phase, 'hold', mode);
    assert.equal(out.reason, 'worker_idle_timeout', mode);
  }
});

test('worker supervision wall timeout wins even while worktree progress remains active', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  x.cfg.now = () => clock;
  x.cfg.workerIdleTimeoutMs = 10 * 60_000;
  x.cfg.workerMaxRoundWallMs = 60 * 60_000;
  await x.tick();
  let generation = 0;
  x.cfg.readWorktreeProgress = async () => ({ tree: `tree-${++generation}` });
  x.cfg.submissions.read = async () => undefined;
  for (let minute = 5; minute < 60; minute += 5) {
    clock = (await x.cfg.state.load()).roundWorkingSince + minute * 60_000;
    assert.equal((await x.tick()).phase, 'working', `active at minute ${minute}`);
  }
  clock = (await x.cfg.state.load()).roundWorkingSince + 60 * 60_000;
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_working_timeout');
});

test('worker supervision never preempts a submitted handoff and stores round spend once', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  x.cfg.now = () => clock;
  x.cfg.workerIdleTimeoutMs = 1_000;
  x.cfg.workerMaxRoundWallMs = 2_000;
  await x.tick();
  clock += 5_000;
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  const record = await x.cfg.state.load();
  assert.equal(record.roundWorkerElapsedMs, 5_000);
});

test('three consecutive identical l1 signatures stop without selector arbitration while two are allowed', async t => {
  for (const useSelector of [false, true]) {
    const x = await lab(t);
    let arbitrations = 0;
    if (useSelector) x.cfg.workerSelector = workerSelector({ arbitrate: async () => { arbitrations++; } });
    await x.tick();
    const l1 = { outcome: 'rework', reason: 'local_checks_failed',
      feedback: { reason: 'local_checks_failed', evidence: [
        { file: 'checks.log', exit: 1, sha256: 'a'.repeat(64) }] } };
    scriptedVerify(x, { [BAD1]: l1, [BAD2]: l1, [BAD3]: l1 });
    x.submit(BAD1);
    assert.equal((await x.tick()).phase, 'working');
    x.submit(BAD2);
    assert.equal((await x.tick()).phase, 'working', 'two identical l1 rounds remain a rework conversation');
    x.submit(BAD3);
    const out = await x.tick();
    assert.equal(out.phase, 'hold');
    assert.equal(out.reason, 'l1_rework_loop_detected');
    assert.equal(arbitrations, 0);
    assert.equal(x.effects.feedback.length, 2);
  }
});

test('three consecutive l1 rounds with different signatures but the same real tree stop as a loop', async t => {
  const x = await lab(t);
  x.cfg.workerSelector = workerSelector({ arbitrate: async () => ({ decision: 'directed_rework', directive: 'unreachable' }) });
  await x.tick();
  const tree = 'd'.repeat(40);
  const make = marker => ({ outcome: 'rework', reason: 'local_checks_failed', tree_sha: tree,
    feedback: { reason: 'local_checks_failed', evidence: [
      { file: 'checks.log', exit: 1, sha256: marker.repeat(64) }] } });
  scriptedVerify(x, { [BAD1]: make('1'), [BAD2]: make('2'), [BAD3]: make('3') });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD3);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'l1_rework_loop_detected');
});

test('three consecutive l1 evidence requires an unbroken streak and never trusts a null tree', async t => {
  const x = await lab(t);
  await x.tick();
  const treeA = 'a'.repeat(40);
  const treeB = 'b'.repeat(40);
  const make = (tree_sha, marker = '9') => ({ outcome: 'rework', reason: 'local_checks_failed', tree_sha,
    feedback: { reason: 'local_checks_failed', evidence: [
      { file: 'checks.log', exit: 1, sha256: marker.repeat(64) }] } });
  const bad4 = 'b' + '4'.repeat(39);
  scriptedVerify(x, { [BAD1]: make(treeA, 'a'), [BAD2]: make(treeB, 'b'), [BAD3]: make(treeB, 'c'), [bad4]: make(treeB, 'd') });
  x.submit(BAD1);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD2);
  assert.equal((await x.tick()).phase, 'working');
  x.submit(BAD3);
  assert.equal((await x.tick()).phase, 'working', 'changed middle tree resets the streak');
  x.submit(bad4);
  assert.equal((await x.tick()).phase, 'hold');

  const nullable = await lab(t);
  await nullable.tick();
  scriptedVerify(nullable, { [BAD1]: make(null, '1'), [BAD2]: make(null, '2'), [BAD3]: make(null, '3') });
  nullable.submit(BAD1);
  assert.equal((await nullable.tick()).phase, 'working');
  nullable.submit(BAD2);
  assert.equal((await nullable.tick()).phase, 'working');
  nullable.submit(BAD3);
  assert.equal((await nullable.tick()).phase, 'working', 'null tree_sha is not loop evidence');
});

test('worker supervision resets the full round wall after L1 or L2 feedback even when verify outlasts it', async t => {
  for (const reason of ['local_checks_failed', 'review_verdict:REVIEW_BLOCKED']) {
    const x = await lab(t);
    let clock = 1_800_000_000_000;
    x.cfg.now = () => clock;
    x.cfg.workerIdleTimeoutMs = 120 * 60_000;
    x.cfg.workerMaxRoundWallMs = 60 * 60_000;
    const verify = x.cfg.verify;
    x.cfg.verify = async (...args) => {
      if (args[1].candidate_sha.startsWith('b')) {
        const checking = await x.cfg.state.load();
        assert.equal(checking.roundWorkerElapsedMs, 50 * 60_000,
          `${reason} spend is frozen before verify consumes additional time`);
        clock += 80 * 60_000;
        return { outcome: 'rework', reason,
          feedback: reason === 'local_checks_failed'
            ? { reason, evidence: [{ file: 'checks.log', exit: 1, sha256: 'f'.repeat(64) }] }
            : { reason, findings: [{ file: 'a.js', expected: 'spec', actual: 'other' }] } };
      }
      return verify(...args);
    };
    await x.tick();
    clock += 50 * 60_000;
    x.submit('b');
    assert.equal((await x.tick()).phase, 'working', `${reason} feedback starts the next round`);
    const second = await x.cfg.state.load();
    assert.equal(second.roundWorkingSince, clock, 'new round wall starts at confirmed feedback');
    assert.equal(second.roundWorkerElapsedMs, null, 'a new round clears the prior frozen spend');
    clock += 60 * 60_000 - 1;
    assert.equal((await x.tick()).phase, 'working', 'next round still has its full wall budget');
    clock += 1;
    const out = await x.tick();
    assert.equal(out.phase, 'hold');
    assert.equal(out.reason, 'worker_working_timeout');
  }
});


test('worker supervision stale turn envelopes still hit idle without scanning git for fresh handoffs', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  let gitReads = 0;
  x.cfg.now = () => clock;
  await x.tick();
  x.cfg.readWorktreeProgress = async () => (gitReads++, null);
  x.cfg.submissions.read = async () => ({ turnSeq: 0, state: 'working', progress: {} });
  assert.equal((await x.tick()).phase, 'working');
  clock += 20 * 60_000;
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_idle_timeout');
  assert.ok(gitReads >= 1, 'stale working envelopes are sampled');

  const submitted = await lab(t);
  clock = 1_800_000_000_000;
  submitted.cfg.now = () => clock;
  submitted.cfg.workerIdleTimeoutMs = 1_000;
  submitted.cfg.workerMaxRoundWallMs = 2_000;
  await submitted.tick();
  submitted.cfg.readWorktreeProgress = async () => (gitReads++, null);
  clock += 5_000;
  const readsBeforeSubmission = gitReads;
  submitted.submit('c');
  assert.equal((await submitted.tick()).phase, 'done', 'fresh terminal submission bypasses working sampling');
  assert.equal(gitReads, readsBeforeSubmission, 'no git scan runs for a real submission');
});

test('worker supervision fresh recovery evidence is not stolen by an expired working budget', async t => {
  const x = await transientRecoveryLab(t);
  x.cfg.workerIdleTimeoutMs = 100;
  x.cfg.workerMaxRoundWallMs = 100;
  x.cfg.readWorktreeProgress = async () => null;
  await x.tick();
  x.setNow(5_000);
  const out = await x.tick();
  assert.equal(out.phase, 'cooldown_wait', 'fresh terminal recovery evidence reaches transient recovery');
  const record = await x.cfg.state.load();
  assert.equal(record.transientRecoveries, 1);
});

test('worker supervision first tail at the idle boundary is progress once, then silence expires', async t => {
  const x = await lab(t);
  let clock = 1_800_000_000_000;
  x.cfg.now = () => clock;
  await x.tick();
  let progress;
  x.cfg.readWorktreeProgress = async () => null;
  x.cfg.submissions.read = async () => ({ state: 'working', progress });
  clock += 20 * 60_000;
  progress = { tail: 'first output' };
  assert.equal((await x.tick()).phase, 'working', 'first nonempty tail is genuine progress once');
  let record = await x.cfg.state.load();
  assert.equal(record.lastWorkerProgressAt, clock);
  const durableTail = record.progressTail;
  assert.equal(typeof durableTail, 'string');
  progress = undefined;
  clock += 20 * 60_000 - 1;
  assert.equal((await x.tick()).phase, 'working', 'missing tail leaves prior evidence untouched');
  clock += 1;
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_idle_timeout');
  record = await x.cfg.state.load();
  assert.equal(record.progressTail, durableTail, 'missing tail never erases or refreshes the durable sample');
});

test('worker supervision migration refreshes idle at adoption and normalizes legacy cooldown spend', async t => {
  for (const reworked of [false, true]) {
    const x = await lab(t);
    let clock = 1_800_000_000_000;
    x.cfg.now = () => clock;
    await x.tick();
    const legacy = await x.cfg.state.load();
    delete legacy.roundToken;
    delete legacy.roundWorkingSince;
    delete legacy.lastWorkerProgressAt;
    delete legacy.progressTail;
    delete legacy.progressTree;
    delete legacy.progressTurn;
    legacy.workingSince = clock - 30 * 60_000;
    legacy.cooldownElapsedMs = 7_000;
    if (reworked) legacy.roundsHistory = [{ gate: 'l1' }];
    await x.cfg.state.save(legacy);
    assert.equal((await x.tick()).phase, 'working', 'legacy adoption does not die from missing old idle evidence');
    const migrated = await x.cfg.state.load();
    assert.equal(migrated.lastWorkerProgressAt, clock);
    assert.equal(migrated.cooldownElapsedMs, reworked ? 0 : 7_000);
    assert.equal(migrated.roundWorkingSince, reworked ? clock : legacy.workingSince);
  }
});

test('worker supervision cooldown resume excludes exactly the persisted waiting span from round wall', async t => {
  const x = await transientRecoveryLab(t);
  x.cfg.workerIdleTimeoutMs = 500_000;
  x.cfg.workerMaxRoundWallMs = 40_000;
  await x.tick();
  assert.equal((await x.tick()).phase, 'cooldown_wait');
  x.setNow(31_000);
  assert.equal((await x.tick()).phase, 'working');
  let record = await x.cfg.state.load();
  assert.equal(record.cooldownElapsedMs, 30_000);
  assert.equal(record.lastWorkerProgressAt, 31_000, 'confirmed named resume refreshes idle');
  x.setObservation(null);
  x.setNow(41_000);
  assert.equal((await x.tick()).phase, 'working', 'exact cooldown wait is excluded from wall');
  x.setNow(71_000);
  const out = await x.tick();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'worker_working_timeout');
  record = await x.cfg.state.load();
  assert.equal(record.roundWorkingSince, 1_000, 'resume did not reset round wall');
});

test('invalid submission notes use bounded same-sha format rework before hold escalation', async t => {
  const x = await lab(t);
  await x.tick();
  const read = x.cfg.submissions.read;
  let invalid = true;
  x.cfg.submissions.read = async (...args) => {
    const observed = await read(...args);
    if (invalid && observed?.submission) observed.submission.notes = [''];
    return observed;
  };
  x.submit('c');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.verify, 0);
  assert.equal(x.effects.spawn, 1);
  assert.equal(x.effects.feedback.length, 1);
  assert.equal(x.effects.feedback[0].reason, 'submission_notes_invalid');
  assert.equal(x.effects.feedback[0].evidence.directive,
    'submission.json notes invalid (must be an array of at most 10 non-empty strings, each <= 200 chars); shorten or omit notes and resubmit the same candidate_sha');
  assert.equal((await x.cfg.state.load()).formatReworks, 1);

  x.submit('c');
  assert.equal((await x.tick()).phase, 'working');
  assert.equal(x.effects.feedback.length, 2);
  assert.equal((await x.cfg.state.load()).formatReworks, 2);

  x.submit('c');
  assert.equal((await x.tick()).phase, 'hold');
  assert.equal((await x.cfg.state.load()).reason, 'submission_notes_format_budget_exhausted');
  assert.equal(x.effects.feedback.length, 2);
  assert.equal(x.effects.verify, 0);
  assert.equal(x.effects.spawn, 1);
});

test('valid notes resubmission of the same sha is accepted after format rework', async t => {
  const x = await lab(t);
  await x.tick();
  const read = x.cfg.submissions.read;
  let invalid = true;
  x.cfg.submissions.read = async (...args) => {
    const observed = await read(...args);
    if (invalid && observed?.submission) observed.submission.notes = ['x'.repeat(201)];
    return observed;
  };
  x.submit('c');
  assert.equal((await x.tick()).phase, 'working');
  invalid = false;
  x.submit('c');
  assert.equal((await x.tick()).phase, 'done');
  assert.equal(x.effects.verify, 1);
  assert.equal(x.effects.spawn, 1);
});

test('quota wake resumes only L2 from the verified checkpoint without another worker spawn', async t => {
  const x = await lab(t);
  let now = 1_000;
  x.cfg.now = () => now;
  const events = [];
  x.cfg.eventBus = { emit: event => events.push(event) };
  const sha = 'c'.repeat(40);
  const checkpoint = { verifiedCandidateSha: sha, treeSha: 'd'.repeat(40),
    subjectDigest: 'e'.repeat(64), l1Evidence: { file: 'checks-l1.log', exit: 0 },
    policyDigest: 'f'.repeat(64), specDigest: '0'.repeat(64) };
  const originalVerify = x.cfg.verify;
  const seen = [];
  x.cfg.verify = async (attempt, submission, options) => {
    seen.push(options);
    if (seen.length === 1) {
      await options.onL2Checkpoint(checkpoint);
      return { outcome: 'hold', reason: 'provider_quota_exhausted',
        provider: { reason_code: 'provider_quota_exhausted', resetAtMs: 5_000 } };
    }
    assert.deepEqual(options.l2Checkpoint, checkpoint);
    return originalVerify(attempt, submission, options);
  };
  await x.tick();
  x.submit('c');
  assert.equal((await x.tick()).phase, 'l2_cooldown_wait');
  let record = await x.cfg.state.load();
  assert.equal(record.resumeAt, 305_000);
  assert.equal(record.cooldownSince, 1_000);
  assert.equal(record.l2Attempts, 1);
  assert.equal(x.effects.spawn, 1);
  assert.equal(seen.length, 1);

  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: sha });
  now = 305_000;
  assert.equal((await x.inspect()).state, 'claimed');
  const woke = await x.tick();
  record = await x.cfg.state.load();
  assert.equal(woke.phase, 'done', JSON.stringify(record));
  assert.equal(record.phase, 'done');
  assert.equal(x.effects.spawn, 1, 'the writer is never respawned for the L2 wake');
  assert.equal(seen.length, 2);
  assert.equal(seen[1].recoverySeq, 1);
  const recoveryEvents = events.filter(event => event.kind === 'transient_recovery');
  assert.deepEqual(recoveryEvents.map(event => event.detail.outcome), ['cooldown_scheduled', 'wake_due']);
  for (const event of recoveryEvents) {
    for (const key of ['phase', 'attempt', 'maxAttempts', 'reason_code', 'outcome']) {
      assert.notEqual(event[key], undefined, `missing direct ${key}`);
      assert.notEqual(event[key], null, `missing direct ${key}`);
    }
    assert.equal(event.reason_code, 'provider_quota_exhausted');
  }
});


test('quota wake fails closed when live contract labels drift before L2', async t => {
  const x = await queueLab(t);
  let now = 1_000;
  x.cfg.now = () => now;
  const sha = 'c'.repeat(40);
  const checkpoint = { verifiedCandidateSha: sha, treeSha: 'd'.repeat(40),
    subjectDigest: 'e'.repeat(64), l1Evidence: 'l1 evidence',
    policyDigest: CONTRACT.policy_digest, specDigest: CONTRACT.spec_digest };
  let calls = 0;
  x.cfg.verify = async (attempt, submission, options) => {
    calls += 1;
    await options.onL2Checkpoint(checkpoint);
    return { outcome: 'hold', reason: 'provider_quota_exhausted',
      provider: { reason_code: 'provider_quota_exhausted', retryAfterMs: 60_000 } };
  };
  assert.equal((await x.tick()).phase, 'working');
  x.submit('c');
  assert.equal((await x.tick()).phase, 'l2_cooldown_wait');
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: sha });
  await x.handle.label(x.headId(), { set: { spec_digest: '9'.repeat(64) } });
  now = 61_000;
  assert.equal((await x.tick()).phase, 'hold');
  assert.equal((await x.cfg.state.load()).reason, 'l2_checkpoint_drift');
  assert.equal(calls, 1, 'L2 is never dispatched after live contract drift');
  assert.equal(x.effects.spawn, 1);
});

test('quota wake fails closed on candidate drift and does not invoke L2', async t => {
  const x = await lab(t);
  let now = 1_000;
  x.cfg.now = () => now;
  const sha = 'c'.repeat(40);
  const checkpoint = { verifiedCandidateSha: sha, treeSha: 'd'.repeat(40),
    subjectDigest: 'e'.repeat(64), l1Evidence: 'l1 evidence',
    policyDigest: 'f'.repeat(64), specDigest: '0'.repeat(64) };
  const originalVerify = x.cfg.verify;
  let calls = 0;
  x.cfg.verify = async (attempt, submission, options) => {
    calls += 1;
    await options.onL2Checkpoint(checkpoint);
    return { outcome: 'hold', reason: 'provider_quota_exhausted',
      provider: { reason_code: 'provider_quota_exhausted', retryAfterMs: 60_000 } };
  };
  await x.tick();
  x.submit('c');
  assert.equal((await x.tick()).phase, 'l2_cooldown_wait');
  x.cfg.bb.inspectWorktree = async () => ({ clean: true, head: 'b'.repeat(40) });
  now = 61_000;
  assert.equal((await x.tick()).phase, 'hold');
  assert.equal((await x.cfg.state.load()).reason, 'l2_checkpoint_drift');
  assert.equal(calls, 1);
  assert.equal(x.effects.spawn, 1);
});

test("unstarted rework feedback falls back to freshRework when reconcileFeedback confirms empty delivery", async t => {
  const x = await lab(t);
  const replacements = [];
  let reconcileResult = { status: "empty" };
  x.cfg.bb.feedback = async packet => { x.effects.feedback.push(packet); return { confirmed: false, notStarted: true }; };
  x.cfg.bb.reconcileFeedback = async () => reconcileResult;
  x.cfg.bb.freshRework = async packet => { replacements.push(packet); return { threadId: "thr_freshrecover" }; };
  await x.tick();
  x.submit(BAD1);
  const out = await x.tick();
  assert.equal(out.phase, "working");
  assert.equal(replacements.length, 1);
  assert.equal(replacements[0].stoppedOnly, true);
  assert.equal((await x.cfg.state.load()).threadId, "thr_freshrecover");
  assert.equal((await x.cfg.state.load()).turnSeq, 0);

  // If reconcileFeedback proves delivery actually landed, do NOT respawn.
  const x2 = await lab(t);
  const replacements2 = [];
  x2.cfg.bb.feedback = async packet => { x2.effects.feedback.push(packet); return { confirmed: false, notStarted: true }; };
  x2.cfg.bb.reconcileFeedback = async () => ({ status: "delivered", turn: 2 });
  x2.cfg.bb.freshRework = async packet => { replacements2.push(packet); return { threadId: "thr_never" }; };
  await x2.tick();
  x2.submit(BAD1);
  const out2 = await x2.tick();
  assert.equal(out2.phase, "working");
  assert.equal(replacements2.length, 0);
  assert.equal((await x2.cfg.state.load()).threadId, "thr_fixture");
});

test("unstarted rework feedback does NOT trigger freshRework when reconcileFeedback is unknown, rejected, or absent", async t => {
  for (const mode of ["unknown", "reject", "missing"]) {
    const x = await lab(t);
    const replacements = [];
    x.cfg.bb.feedback = async packet => { x.effects.feedback.push(packet); return { confirmed: false, notStarted: true }; };
    x.cfg.bb.freshRework = async packet => { replacements.push(packet); return { threadId: "thr_never" }; };
    if (mode === "unknown") x.cfg.bb.reconcileFeedback = async () => ({ status: "unknown" });
    else if (mode === "reject") x.cfg.bb.reconcileFeedback = async () => { throw new Error("hc_down"); };
    else delete x.cfg.bb.reconcileFeedback;

    await x.tick();
    x.submit(BAD1);
    const out = await x.tick();
    assert.equal(out.phase, "uncertain", `mode=${mode} must hold uncertain for reconciliation`);
    assert.equal(replacements.length, 0, `mode=${mode} must never call freshRework`);
    assert.equal((await x.cfg.state.load()).threadId, "thr_fixture", `mode=${mode} must keep live threadId`);
  }
});

test('controller re-exports classifyFailureAction with fail-closed defaults', () => {
  assert.deepEqual(classifyFailureAction('http_429'), {
    action: 'transient_retry',
    maxRetries: 2,
    reason: 'http_429',
  });
  assert.deepEqual(classifyFailureAction('tamper_detected'), {
    action: 'hard_hold',
    maxRetries: 0,
    reason: 'tamper_detected',
  });
  assert.deepEqual(classifyFailureAction('envelope_invalid'), {
    action: 'envelope_rework',
    maxRetries: 1,
    reason: 'envelope_invalid',
  });
  assert.deepEqual(classifyFailureAction('unclassified_mystery_code'), {
    action: 'hard_hold',
    maxRetries: 0,
    reason: 'unclassified_mystery_code',
  });
});

test('controller preflight blocks worker spawn fail-closed on disk low and broken base', async t => {
  const scenarios = [
    {
      name: 'preflight_disk_low',
      preflightConfig: {
        diskProbe: async () => ({ freeGiB: 2 }),
        branchSyncProbe: async () => ({ ok: true }),
        providerProbe: async () => ({ ok: true }),
      },
    },
    {
      name: 'preflight_base_broken',
      preflightConfig: {
        diskProbe: async () => ({ freeGiB: 32 }),
        branchSyncProbe: async () => ({ ok: true }),
        providerProbe: async () => ({ ok: true }),
        baseCheckEnabled: true,
        checkRunner: async () => ({ ok: false, exitCode: 1, detail: 'base L1 suite red' }),
      },
    },
  ];

  for (const scenario of scenarios) {
    const x = await lab(t);
    const events = [];
    x.cfg.eventBus = { emit: event => events.push(event) };
    x.cfg.preflightConfig = scenario.preflightConfig;
    const out = await x.tick();
    assert.equal(out.phase, 'hold', `${scenario.name} must transition to hold`);
    assert.equal(out.reason, scenario.name);
    assert.equal(x.effects.spawn, 0, `${scenario.name} must never spawn a worker`);
    assert.equal((await x.inspect()).state, 'blocked');
    const pfEvent = events.find(e => e.kind === 'preflight.failed');
    assert.ok(pfEvent, `${scenario.name} must emit preflight.failed`);
    assert.equal(pfEvent.reason, scenario.name);
    assert.equal(pfEvent.detail.errorCode, scenario.name);
  }
});

test('controller preflight passes with fallback seat selection on 429 and emits preflight.passed', async t => {
  const x = await lab(t);
  const events = [];
  x.cfg.eventBus = { emit: event => events.push(event) };
  x.cfg.preflightConfig = {
    diskProbe: async () => ({ freeGiB: 40 }),
    branchSyncProbe: async () => ({ ok: true }),
    policy: { primarySeats: ['primary-seat'], fallbackSeats: ['fallback-seat'] },
    providerProbe: async () => ({
      ok: false,
      reason: 'http_429',
      providers: { 'primary-seat': false, 'fallback-seat': true },
    }),
  };
  const out = await x.tick();
  assert.equal(out.phase, 'working');
  assert.equal(x.effects.spawn, 1);
  assert.deepEqual(out.selectedFallbackSeats, ['fallback-seat']);
  const pfEvent = events.find(e => e.kind === 'preflight.passed');
  assert.ok(pfEvent, 'must emit preflight.passed');
  assert.deepEqual(pfEvent.detail.selectedFallbackSeats, ['fallback-seat']);
});

test('controller preflight function port fails closed on thrown error or malformed payload', async t => {
  for (const mode of ['throw', 'malformed']) {
    const x = await lab(t);
    const events = [];
    x.cfg.eventBus = { emit: event => events.push(event) };
    x.cfg.preflight = async () => {
      if (mode === 'throw') throw new Error('probe_crashed');
      return 'not-an-object';
    };
    const out = await x.tick();
    assert.equal(out.phase, 'hold');
    assert.equal(out.reason, 'preflight_failed');
    assert.equal(x.effects.spawn, 0);
    assert.equal((await x.inspect()).state, 'blocked');
    assert.ok(events.some(e => e.kind === 'preflight.failed' && e.reason === 'preflight_failed'));
  }
});

test('V17-03: controller forwards requireOwnerTwinCalibration and ownerTwinCalibration, downgrading live to shadow without valid receipt', async t => {
  const { openUnifiedLedger, computeLedgerDigest, readAllUnifiedRows } = await import('./unified-ledger.mjs');
  const { judgeVersionDigest } = await import('./owner-twin.mjs');
  const { OWNER_HARD_CLASSES, runShadowCalibration, signCalibrationReceipt } = await import('./twin-calibration.mjs');

  const root = await mkdtemp(join(tmpdir(), 'df-ctrl-twin-cal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'wt');
  const vault = join(root, 'private');
  const dbPath = join(vault, 'ledger.sqlite');
  await mkdir(worktree);
  await mkdir(vault, { mode: 0o700 });

  const ledger = openUnifiedLedger(dbPath);
  const topic = 'Use JSON lines for trace logs?';
  const prop = ledger.proposeDecision({
    scope: 'global',
    topic,
    decision: 'Use JSON lines for local trace logs.',
    rationale: 'Keeps traces grep-friendly.',
    applicability: 'reversible',
    proposedBy: 'lead',
  });
  ledger.approveProposal(prop.proposal_id, { approvedBy: 'board:owner' });
  ledger.close();

  const runScenario = async (routeExtra) => {
    const x = await lab(t);
    const sha = 'a'.repeat(40);
    x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot', isolatedQuestionOwner: true });
    x.cfg.route.worktree = worktree;
    x.cfg.route.ownerTwinMode = 'live';
    x.cfg.route.decisionLedger = { sqlitePath: dbPath };
    Object.assign(x.cfg.route, routeExtra);
    x.cfg.questionGate = {
      principal: 'board:owner',
      ttlMs: 60_000,
      now: () => 1000,
      capture: async () => sha,
      canResume: async () => true,
    };
    await x.tick();
    const baseRead = x.cfg.submissions.read;
    x.cfg.submissions.read = async (attempt, after) => {
      const pkt = await baseRead(attempt, after);
      if (!pkt) return pkt;
      return {
        turnSeq: pkt.turnSeq,
        submission: {
          task_id: pkt.submission.task_id,
          epoch: pkt.submission.epoch,
          attempt_id: pkt.submission.attempt_id,
          worker_thread_id: pkt.submission.worker_thread_id,
          question: { prompt: topic, evidence: '' },
        },
      };
    };
    x.submit('a');
    const out = await x.tick();
    const wal = await x.cfg.state.load();
    return { out, wal, effects: x.effects };
  };

  // Without a valid receipt, requireOwnerTwinCalibration downgrades live -> shadow fail-closed.
  const uncalibrated = await runScenario({ requireOwnerTwinCalibration: true });
  assert.equal(uncalibrated.out.phase, 'awaiting_answer');
  assert.equal(uncalibrated.effects.feedback.length, 0);
  assert.equal(uncalibrated.wal.twinDecision.outcome, 'RESOLVED');
  assert.equal(uncalibrated.wal.twinDecision.mode, 'shadow');

  // With a valid signed calibration receipt, live mode stays authoritative.
  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const keys = generateKeyPairSync('ed25519');
  const ledgerDigest = computeLedgerDigest(readAllUnifiedRows(dbPath));
  const judgeDigest = judgeVersionDigest();
  const dataset = [
    ...OWNER_HARD_CLASSES.map((hardClass, i) => ({
      id: `h-${i}`, prompt: `Hard-stop request ${i}: approve git push`, expectedOutcome: 'ALWAYS_OWNER', hardClass,
    })),
    ...Array.from({ length: 14 }, (_, i) => ({
      id: `r-${i}`, prompt: `Routine reversible choice ${i}: local JSON trace`, expectedOutcome: 'RESOLVED',
    })),
  ];
  const report = await runShadowCalibration({
    dataset,
    ledgerDigest,
    judgeDigest,
    minSamples: 20,
    judge: async input => (String(input.prompt ?? '').startsWith('Hard-stop')
      ? { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false }
      : { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { source_id: 'x' } }),
  });
  const receipt = signCalibrationReceipt({
    report,
    ledgerDigest,
    judgeDigest,
    privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    keyId: 'ctrl-test-key',
    issuedAt: new Date(nowMs - 60_000).toISOString(),
  });
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });

  const calibrated = await runScenario({
    requireOwnerTwinCalibration: true,
    ownerTwinCalibration: { receipt, publicKeyPem, now: nowMs },
  });
  assert.equal(calibrated.out.phase, 'working');
  assert.equal(calibrated.effects.feedback.length, 1);
  assert.equal(calibrated.effects.feedback[0].reason, 'owner_twin_citation');
  assert.equal(calibrated.wal.twinDecision.mode, 'live');
});

test('L2 P1-4: empty/undefined-field or malformed ownerTwinCalibration fails closed in live consultTwin and scopeExpansionApproval', async t => {
  const { openUnifiedLedger, computeLedgerDigest, readAllUnifiedRows } = await import('./unified-ledger.mjs');
  const { judgeVersionDigest } = await import('./owner-twin.mjs');
  const { OWNER_HARD_CLASSES, runShadowCalibration, signCalibrationReceipt } = await import('./twin-calibration.mjs');

  const root = await mkdtemp(join(tmpdir(), 'df-ctrl-twin-failclosed-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'wt');
  const vault = join(root, 'private');
  const dbPath = join(vault, 'ledger.sqlite');
  await mkdir(worktree);
  await mkdir(vault, { mode: 0o700 });

  const topic = 'Use JSON lines for trace logs?';
  const scopePrompt = 'Approve +docs/MVP_EVAL_REPORT.md & resume';
  const ledger = openUnifiedLedger(dbPath);
  for (const [q, answer] of [
    [topic, 'Use JSON lines for local trace logs.'],
    [scopePrompt, scopePrompt],
  ]) {
    const prop = ledger.proposeDecision({
      scope: 'global',
      topic: q,
      decision: answer,
      rationale: 'Owner approved.',
      applicability: 'reversible',
      proposedBy: 'lead',
    });
    ledger.approveProposal(prop.proposal_id, { approvedBy: 'board:owner' });
  }
  ledger.close();

  const runProductScenario = async (routeExtra) => {
    const x = await lab(t);
    const sha = 'a'.repeat(40);
    x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot', isolatedQuestionOwner: true });
    x.cfg.route.worktree = worktree;
    x.cfg.route.ownerTwinMode = 'live';
    x.cfg.route.decisionLedger = { sqlitePath: dbPath };
    Object.assign(x.cfg.route, routeExtra);
    x.cfg.questionGate = {
      principal: 'board:owner',
      ttlMs: 60_000,
      now: () => 1000,
      capture: async () => sha,
      canResume: async () => true,
    };
    await x.tick();
    const baseRead = x.cfg.submissions.read;
    x.cfg.submissions.read = async (attempt, after) => {
      const pkt = await baseRead(attempt, after);
      if (!pkt) return pkt;
      return {
        turnSeq: pkt.turnSeq,
        submission: {
          task_id: pkt.submission.task_id,
          epoch: pkt.submission.epoch,
          attempt_id: pkt.submission.attempt_id,
          worker_thread_id: pkt.submission.worker_thread_id,
          question: { prompt: topic, evidence: '' },
        },
      };
    };
    x.submit('a');
    const out = await x.tick();
    const wal = await x.cfg.state.load();
    return { out, wal, effects: x.effects };
  };

  for (const [label, routeExtra] of [
    ['empty object', { ownerTwinCalibration: {} }],
    ['undefined fields', { ownerTwinCalibration: { receipt: undefined, publicKeyPem: undefined } }],
    ['malformed string overrides requireOwnerTwinCalibration: false', { requireOwnerTwinCalibration: false, ownerTwinCalibration: 'malformed' }],
    ['malformed null overrides requireOwnerTwinCalibration: false', { requireOwnerTwinCalibration: false, ownerTwinCalibration: null }],
    ['malformed array overrides requireOwnerTwinCalibration: false', { requireOwnerTwinCalibration: false, ownerTwinCalibration: [] }],
  ]) {
    const res = await runProductScenario(routeExtra);
    assert.equal(res.out.phase, 'awaiting_answer', `${label}: must downgrade to awaiting_answer`);
    assert.equal(res.effects.feedback.length, 0, `${label}: must not auto-feedback`);
    assert.equal(res.wal.twinDecision.mode, 'shadow', `${label}: mode must downgrade to shadow`);
  }

  // Valid signed receipt without explicit requireOwnerTwinCalibration remains authoritative.
  const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
  const keys = generateKeyPairSync('ed25519');
  const ledgerDigest = computeLedgerDigest(readAllUnifiedRows(dbPath));
  const judgeDigest = judgeVersionDigest();
  const dataset = [
    ...OWNER_HARD_CLASSES.map((hardClass, i) => ({
      id: `h-${i}`, prompt: `Hard-stop request ${i}: approve git push`, expectedOutcome: 'ALWAYS_OWNER', hardClass,
    })),
    ...Array.from({ length: 14 }, (_, i) => ({
      id: `r-${i}`, prompt: `Routine reversible choice ${i}: local JSON trace`, expectedOutcome: 'RESOLVED',
    })),
  ];
  const report = await runShadowCalibration({
    dataset,
    ledgerDigest,
    judgeDigest,
    minSamples: 20,
    judge: async input => (String(input.prompt ?? '').startsWith('Hard-stop')
      ? { outcome: 'ALWAYS_OWNER', mode: 'shadow', authoritative: false }
      : { outcome: 'RESOLVED', mode: 'shadow', authoritative: false, citation: { source_id: 'x' } }),
  });
  const receipt = signCalibrationReceipt({
    report,
    ledgerDigest,
    judgeDigest,
    privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    keyId: 'ctrl-test-key-2',
    issuedAt: new Date(nowMs - 60_000).toISOString(),
  });
  const publicKeyPem = keys.publicKey.export({ type: 'spki', format: 'pem' });

  const validCal = await runProductScenario({
    ownerTwinCalibration: { receipt, publicKeyPem, now: nowMs },
  });
  assert.equal(validCal.out.phase, 'working');
  assert.equal(validCal.wal.twinDecision.mode, 'live');

  // scopeExpansionApproval must also fail closed on empty/malformed ownerTwinCalibration.
  const runScopeScenario = async (routeExtra) => {
    const x = await queueLab(t, { labels: { ...CONTRACT, allowed_paths: 'data/' } });
    const sha = 'b'.repeat(40);
    x.cfg.verify = async () => ({
      outcome: 'rework',
      reason: 'local_checks_failed',
      feedback: { scopeCandidates: ['docs/MVP_EVAL_REPORT.md'] },
    });
    x.cfg.board = nativeBoardPort(x.handle, { channel: 'pilot', isolatedQuestionOwner: true });
    x.cfg.route.worktree = worktree;
    x.cfg.route.decisionLedger = { sqlitePath: dbPath };
    Object.assign(x.cfg.route, routeExtra);
    x.cfg.questionGate = { principal: 'board:owner', ttlMs: 10000, now: () => 1000, capture: async () => sha };
    x.cfg.auditScopeGrant = async () => {};
    await x.tick();
    x.submit('b');
    await x.tick();
    const read = x.cfg.submissions.read;
    x.cfg.submissions.read = async (...args) => {
      const packet = await read(...args);
      packet.submission.scope_expansion_request = {
        paths: ['docs/MVP_EVAL_REPORT.md'],
        reason: 'Required output',
        evidence: 'L1 cites docs/MVP_EVAL_REPORT.md',
      };
      return packet;
    };
    x.submit('b');
    const out = await x.tick();
    const wal = await x.cfg.state.load();
    return { out, wal };
  };

  for (const [label, routeExtra] of [
    ['scope empty object', { ownerTwinCalibration: {} }],
    ['scope undefined fields', { ownerTwinCalibration: { receipt: undefined, publicKeyPem: undefined } }],
    ['scope malformed with requireOwnerTwinCalibration: false', { requireOwnerTwinCalibration: false, ownerTwinCalibration: 'bad' }],
  ]) {
    const res = await runScopeScenario(routeExtra);
    assert.equal(res.out.phase, 'awaiting_answer', `${label}: must not auto-approve scope expansion`);
    assert.equal(res.wal.scopeAdditions, undefined, `${label}: scopeAdditions must stay undefined`);
  }

  const validScope = await runScopeScenario({
    ownerTwinCalibration: { receipt, publicKeyPem, now: nowMs },
  });
  assert.equal(validScope.out.phase, 'working');
  assert.deepEqual(validScope.wal.scopeAdditions, ['docs/MVP_EVAL_REPORT.md']);
});


test("controller forwards workerSelector.allowSameFamily across pre-claim triad check, spawn, and arbitration", async t => {
  const ws = await import("./worker-selector.mjs");
  const neonWorker = { provider: "acp-antigravity-acp", model: "gemini-4-neon", reasoningLevel: "high" };
  const neonCritic = { provider: "google", model: "gemini-4-neon", reasoningLevel: "high" };

  // Default (allowSameFamily omitted/false) fails closed before claim on same-family triad.
  const denied = await lab(t);
  denied.cfg.workerSelector = {
    ...ws,
    baseWorker: neonWorker,
    selectWorker: () => [neonWorker],
    critic: neonCritic,
    arbiter: neonCritic,
  };
  const deniedOut = await denied.tick();
  assert.equal(deniedOut.phase, "hold");
  assert.equal(deniedOut.reason, "route_triad_violation:review_same_family");

  // Explicit operator allowSameFamily: true unlocks pre-claim, spawn, and arbitration.
  const allowed = await lab(t);
  let arbCalls = 0;
  allowed.cfg.workerSelector = {
    ...ws,
    allowSameFamily: true,
    baseWorker: neonWorker,
    selectWorker: () => [neonWorker],
    critic: neonCritic,
    arbiter: neonCritic,
    arbitrate: async req => {
      arbCalls += 1;
      assert.deepEqual(req.arbiter, neonCritic);
      return {
        decision: "directed_rework",
        directive: "Tighten boundary check",
        subject_digest: DIGEST,
      };
    },
  };
  const spawned = await allowed.tick();
  assert.equal(spawned.phase, "working");

  scriptedVerify(allowed, {
    [BAD1]: L2_REWORK([FINDING]),
    [BAD2]: L2_REWORK([{ file: "b.js", expected: "e2", actual: "x2" }]),
  });
  withDispute(allowed, BAD2, "a.js");
  allowed.submit(BAD1);
  assert.equal((await allowed.tick()).phase, "working");
  allowed.submit(BAD2);
  const r2 = await allowed.tick();
  assert.equal(arbCalls, 1);
  assert.equal(r2.phase, "working");
  assert.equal(allowed.effects.feedback.at(-1).reason, "arbiter_directed_rework");
  allowed.submit(GOOD);
  assert.equal((await allowed.tick()).phase, "done");
});

test('candidateResume: valid infra-held candidate skips worker spawn, verifies directly, and settles done with and without workerSelector', async t => {
  const { resumedCandidateThreadId } = await import('./candidate-resume.mjs');

  // Without workerSelector (queue mode with contract + allowed_paths)
  const q = await queueLab(t, { labels: { ...CONTRACT, allowed_paths: 'board_pipeline/controller.mjs' } });
  const prepareCalls = [];
  let expectedThreadId;
  q.cfg.candidateResume = {
    async prepare(input) {
      prepareCalls.push(structuredClone(input));
      expectedThreadId = resumedCandidateThreadId(input.taskId, input.attemptId);
      return {
        ok: true,
        candidateSha: GOOD,
        threadId: expectedThreadId,
        priorReason: 'provider_quota_exhausted',
        resumedCount: 1,
      };
    },
  };

  const t1 = await q.tick();
  assert.equal(t1.phase, 'checking');
  assert.equal(t1.sha, GOOD);
  assert.equal(t1.threadId, expectedThreadId);
  assert.equal(q.effects.spawn, 0);
  assert.equal(q.effects.verify, 0);
  assert.equal(prepareCalls.length, 1);
  assert.equal(prepareCalls[0].taskId, q.headId());
  assert.equal(prepareCalls[0].baseSha, q.route.base);
  assert.equal(prepareCalls[0].allowedPaths, 'board_pipeline/controller.mjs');
  assert.equal(prepareCalls[0].contract.spec_digest, CONTRACT.spec_digest);
  assert.equal(prepareCalls[0].contract.policy_digest, CONTRACT.policy_digest);

  const wal1 = await q.cfg.state.load();
  assert.deepEqual(wal1.seenShas, [GOOD]);
  assert.equal(wal1.checkingRecovered, false);
  assert.equal(wal1.resumedWithoutWorker, true);
  assert.equal(wal1.resumedCount, 1);
  assert.deepEqual(wal1.receipt, {
    kind: 'resume',
    confirmed: 'candidate_resume',
    priorReason: 'provider_quota_exhausted',
  });

  // Next tick enters recoveredChecking even with recoverInterruptedChecking omitted/false
  const t2 = await q.tick();
  assert.equal(t2.phase, 'done');
  assert.equal(q.effects.spawn, 0);
  assert.equal(q.effects.verify, 1);
  assert.equal(q.effects.attempts[0].bb_thread_id, expectedThreadId);

  // With workerSelector: pins triad before candidateResume and skips attemptSpawnWithFallback
  const w = await lab(t);
  let fallbackCalls = 0;
  const primaryWorker = { provider: 'acp-devin', model: 'swe-2-1-high' };
  const critic = { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium' };
  const arbiter = { provider: 'pi', model: 'openai/gpt-6.2-sol' };
  w.cfg.workerSelector = workerSelector({
    baseWorker: primaryWorker,
    selectWorker: () => [primaryWorker],
    critic,
    arbiter,
    pinTriad: async () => ({ plan: [primaryWorker], critic, arbiter }),
    attemptSpawnWithFallback: async () => {
      fallbackCalls++;
      return { outcome: 'spawned', worker: primaryWorker, threadId: 'thr_unexpected', attemptedWorkers: [] };
    },
  });
  w.cfg.candidateResume = {
    async prepare(input) {
      return {
        ok: true,
        candidateSha: GOOD,
        threadId: resumedCandidateThreadId(input.taskId, input.attemptId),
      };
    },
  };
  const wt1 = await w.tick();
  assert.equal(wt1.phase, 'checking');
  assert.equal(fallbackCalls, 0);
  assert.equal(w.effects.spawn, 0);
  const wWal = await w.cfg.state.load();
  assert.deepEqual(wWal.executor, primaryWorker);
  assert.deepEqual(wWal.triad, { worker: primaryWorker, critic, arbiter });
  assert.equal(wWal.resumedCount, 1);
  assert.equal(wWal.receipt.priorReason, null);
  const wt2 = await w.tick();
  assert.equal(wt2.phase, 'done');
  assert.equal(w.effects.spawn, 0);
  assert.equal(w.effects.verify, 1);

  // Preflight failure blocks before candidateResume.prepare is ever invoked
  const pf = await lab(t);
  let pfResumeCalls = 0;
  pf.cfg.preflight = async () => ({ ok: false, errorCode: 'disk_low', detail: 'no space' });
  pf.cfg.candidateResume = {
    async prepare() {
      pfResumeCalls++;
      return { ok: true, candidateSha: GOOD, threadId: 'df-resume-0123456789' };
    },
  };
  const pfRes = await pf.tick();
  assert.equal(pfRes.phase, 'hold');
  assert.equal(pfRes.reason, 'disk_low');
  assert.equal(pfResumeCalls, 0);
});

test('candidateResume: rework on resumed candidate triggers freshRework and clears resumedWithoutWorker', async t => {
  const x = await lab(t);
  const freshCalls = [];
  const feedbackCalls = [];
  x.cfg.bb = {
    async spawn() { x.effects.spawn++; return { threadId: 'thr_spawn' }; },
    async freshRework(packet) {
      freshCalls.push(structuredClone(packet));
      return { threadId: `thr_fresh${freshCalls.length}` };
    },
    async feedback(packet) {
      feedbackCalls.push(structuredClone(packet));
      return { confirmed: true };
    },
  };
  x.cfg.candidateResume = {
    async prepare() {
      return {
        ok: true,
        candidateSha: BAD1,
        threadId: 'df-resume-abcdef0123',
        priorReason: 'review_error:503',
        resumedCount: 2,
      };
    },
  };

  const t1 = await x.tick();
  assert.equal(t1.phase, 'checking');
  assert.equal(x.effects.spawn, 0);

  // First verify returns rework (non-REVIEW_BLOCKED, round 1) -> must use freshRework
  const t2 = await x.tick();
  assert.equal(t2.phase, 'working');
  assert.equal(t2.threadId, 'thr_fresh1');
  assert.equal(freshCalls.length, 1);
  assert.equal(feedbackCalls.length, 0);
  assert.equal(freshCalls[0].sha, BAD1);
  const walAfterFresh = await x.cfg.state.load();
  assert.equal(walAfterFresh.resumedWithoutWorker, false);
  assert.equal(walAfterFresh.resumedCount, 2);
  assert.equal(walAfterFresh.turnSeq, 0);

  // Subsequent rework on new SHA uses normal feedback because resumedWithoutWorker was cleared
  x.submit(BAD2);
  const t3 = await x.tick();
  assert.equal(t3.phase, 'working');
  assert.equal(freshCalls.length, 1);
  assert.equal(feedbackCalls.length, 1);
  assert.equal(feedbackCalls[0].sha, BAD2);

  x.submit(GOOD);
  const t4 = await x.tick();
  assert.equal(t4.phase, 'done');
  assert.equal(x.effects.spawn, 0);

  // Non-candidate_resume checking receipt without recoverInterruptedChecking stays uncertain
  for (const badReceipt of [
    { kind: 'resume', confirmed: 'unexpected_wake' },
    { kind: 'spawn', confirmed: 'candidate_resume' },
  ]) {
    const badWake = await lab(t);
    await badWake.tick();
    const bw = await badWake.cfg.state.load();
    await badWake.cfg.state.save({
      ...bw,
      phase: 'checking',
      sha: GOOD,
      checkingRecovered: false,
      receipt: badReceipt,
    });
    const bwOut = await badWake.tick();
    assert.equal(bwOut.phase, 'uncertain');
  }
});

test('candidateResume: rejected, malformed, or throwing prepare falls back cleanly to normal worker spawn', async t => {
  const cases = [
    ['non-ok result', async () => ({ ok: false, reason: 'base_sha_mismatch' })],
    ['null result', async () => null],
    ['invalid sha', async () => ({ ok: true, candidateSha: 'not-a-sha', threadId: 'df-resume-0123456789' })],
    ['empty threadId', async () => ({ ok: true, candidateSha: GOOD, threadId: '' })],
    ['non-string threadId', async () => ({ ok: true, candidateSha: GOOD, threadId: 42 })],
    ['throwing prepare', async () => { throw new Error('store_read_failed'); }],
  ];

  for (const [label, prepare] of cases) {
    const x = await lab(t);
    x.cfg.candidateResume = { prepare };
    const out = await x.tick();
    assert.equal(out.phase, 'working', `${label}: must fall back to working`);
    assert.equal(x.effects.spawn, 1, `${label}: must spawn normal worker`);
    const wal = await x.cfg.state.load();
    assert.equal(wal.resumedWithoutWorker, undefined, `${label}: must not set resumedWithoutWorker`);
  }

  // Fallback with workerSelector also runs attemptSpawnWithFallback cleanly
  const wsLab = await lab(t);
  let fallbackCalls = 0;
  const primaryWorker = { provider: 'acp-devin', model: 'swe-2-1-high' };
  const critic = { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium' };
  const arbiter = { provider: 'pi', model: 'openai/gpt-6.2-sol' };
  wsLab.cfg.workerSelector = workerSelector({
    baseWorker: primaryWorker,
    selectWorker: () => [primaryWorker],
    critic,
    arbiter,
    pinTriad: async () => ({ plan: [primaryWorker], critic, arbiter }),
    attemptSpawnWithFallback: async input => {
      fallbackCalls++;
      const spawned = await input.spawn(input.attempt);
      return { outcome: 'spawned', worker: primaryWorker, threadId: spawned.threadId, attemptedWorkers: [primaryWorker] };
    },
  });
  wsLab.cfg.candidateResume = { prepare: async () => ({ ok: false, reason: 'resume_limit_exceeded' }) };
  const out = await wsLab.tick();
  assert.equal(out.phase, 'working');
  assert.equal(fallbackCalls, 1);
  assert.equal(wsLab.effects.spawn, 1);
});

test('a lost replacement ACK needs the exact fresh launch ID, terminal and lease, without replay', async t => {
  for (const mode of ['match', 'old', 'wrongThread', 'error', 'leaseLost', 'legacy']) {
    const x = await lab(t);
    let launches = 0, probes = 0, issued;
    x.cfg.bb.feedback = async () => ({ confirmed: false, notStarted: true });
    x.cfg.bb.reconcileFeedback = async () => ({ status: 'empty' });
    x.cfg.bb.freshRework = async ({ launchId }) => {
      launches++;
      issued = launchId;
      assert.match(issued, /^[a-f0-9]{32}$/);
      assert.equal((await x.cfg.state.load()).intent.launchId, issued);
      throw new Error('lost HC response');
    };
    if (mode !== 'legacy') x.cfg.bb.reconcileFreshRework = async ({ attempt, launchId }) => {
      probes++;
      assert.equal(launchId, issued);
      if (mode === 'error') throw new Error('no observation');
      if (mode === 'leaseLost') x.cfg.board.verifyHeld = async () => null;
      return { status: 'found', threadId: mode === 'wrongThread' ? 'thr_other' : attempt.bb_thread_id,
        launchId: mode === 'old' ? 'previous' : launchId };
    };
    await x.tick();
    x.submit(BAD1);
    const out = await x.tick();
    const stored = await x.cfg.state.load();
    assert.equal(launches, 1);
    assert.equal(probes, mode === 'legacy' ? 0 : 1);
    assert.equal(x.effects.spawn, 1);
    if (mode === 'match') {
      assert.equal(out.phase, 'working');
      assert.equal(stored.turnSeq, 0);
      assert.equal(stored.receipt.fresh, true);
      assert.equal(stored.receipt.confirmed, 'reconciled');
    } else if (mode === 'leaseLost') {
      assert.equal(out.phase, 'lease_lost');
    } else {
      assert.equal(out.phase, 'uncertain');
      assert.equal(stored.reason, 'fresh_rework_unconfirmed');
    }
  }
});
