// Детерминированные тесты merge-очереди: все эффекты через моки портов,
// внешних зависимостей нет. Каждый сценарий проверяет и результат, и
// отсутствие запрещённого эффекта на targetBranch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PROTECTED_BRANCH_PATTERNS, canonicalizeBranchName, isProtectedBranch,
  computeOwnerApprovalToken, validateMergeCandidate, processMergeCandidate,
  drainMergeQueue, localIntegrationQueue, verifiedCompletionBoard } from './merge-queue.mjs';

import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { bindClaimBase, isClaimCheckout } from './run-isolated.mjs';
import { advanceWithProjection } from './controller.mjs';
import { nativeBoardPort } from './native-board.mjs';
import { runDaemon, scopeLockedBoard } from './daemon.mjs';
import { memoryBoard } from './board-test-fixture.mjs';
import { resetQueueWorktree } from './run-adaptive.mjs';

async function gitFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'df-needs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init', '-qb', 'slot'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.org');
  git('commit', '-qm', 'base', '--allow-empty');
  const integration = localIntegrationQueue({ git, branch: 'df/integration', slotBranch: 'slot' });
  return { git, root, integration };
}

test('daemon ticks integrate A -> B -> C before native complete unlocks each successor', async t => {
  const { git, root, integration } = await gitFixture(t);
  const registry = await mkdtemp(join(tmpdir(), 'df-needs-lock-'));
  t.after(() => rm(registry, { recursive: true, force: true }));
  const handle = memoryBoard(), locked = scopeLockedBoard(handle, { registry, slot: 'one' });
  const board = nativeBoardPort(locked.handle, { channel: 'q' });
  const labels = { queue: 'q', repo_id: 'repo', profile_id: 'p', finish: 'verified',
    spec_digest: SHA_A.padEnd(64,'a'), policy_digest: SHA_B.padEnd(64,'b') };
  const ids = [];
  for (const text of ['A','B','C']) ids.push((await handle.tasks.create('q', { text, labels, needs: ids.slice(-1) })).task.id);
  let last = git('rev-parse', 'HEAD'), wal = null, completed = 0, failure, ticks = 0;
  const state = { load: async () => wal, save: async v => { wal = v; } };
  const route = { base: 'HEAD', worktree: root, policyVersion: 'test', checkProfile: 'p', finish: 'verified',
    allowlist: { owner: 'board:client', label: { key: 'queue', value: 'q' }, repoId: 'repo' } };
  await runDaemon({ intervalMs: 250, sleep: async () => {}, installSignalHandlers: false,
    tick: async () => {
      // Surface failures instead of asking the production daemon to retry a broken test forever.
      try {
        assert.ok(++ticks <= 6, 'one claim tick and one verification tick per card');
        const bound = await bindClaimBase({ route, state, git, prepareBase: integration.prepare });
        const result = await advanceWithProjection({ ...bound, board,
          authorize: () => isClaimCheckout({ git, route: bound.route, branch: 'slot' }),
          bb: { spawn: async a => {
            assert.equal(a.task_id, ids[completed]); assert.equal(a.base_sha, last);
            assert.equal(git('rev-parse', 'HEAD'), last);
            await writeFile(join(root, a.specText), a.specText);
            git('add', a.specText); git('commit', '-qm', a.specText);
            return { threadId: 'thr_demo' };
          } },
          submissions: { read: async a => ({ turnSeq: 1, submission: { task_id: a.task_id, attempt_id: a.attempt_id,
            epoch: a.epoch, worker_thread_id: a.bb_thread_id, candidate_sha: git('rev-parse', 'HEAD') } }) },
          verify: async (attempt, { candidate_sha: candidate }) => {
            const terminal = verifiedCompletionBoard(board, { queue: integration, attempt, candidate, runL1: assert.fail,
              guard: () => board.verifyHeld(attempt.task_id, attempt.epoch), record: async receipt => {
                assert.equal(await integration.head(), receipt.sha);
                assert.equal((await board.lookup(attempt.task_id)).state, 'claimed');
              } });
            await terminal.complete(attempt.task_id, attempt.epoch, { sha: candidate });
            return { outcome: 'verified', receipt: { settle: 'completed' } };
          },
        });
        const expectedPhase = ticks % 2 === 1 ? 'working' : 'done';
        assert.equal(result.phase, expectedPhase, result.reason);
        assert.equal(wal.taskId, ids[completed]);
        if (expectedPhase === 'working') {
          assert.equal((await board.lookup(wal.taskId)).state, 'claimed');
          assert.equal(await integration.head(), last);
        } else {
          last = wal.sha;
          await resetQueueWorktree({ git, base: wal.base_sha, phase: result.phase, branch: 'slot',
            workerStopped: true, record: wal });
          await locked.release({ taskId: wal.taskId, repoId: 'repo' });
          await state.save(null);
          completed++;
        }
      } catch (e) { failure = e; }
    }, onTick: () => failure || completed === 3 ? 'stop' : undefined });
  if (failure) throw failure;
  assert.equal(git('ls-tree','--name-only','df/integration'), 'A\nB\nC');
  for (const id of ids) assert.equal((await board.lookup(id)).state, 'completed');
});

test('drift rebases in a disposable worktree and requires L1 on the exact new SHA', async t => {
  const { root, git, integration } = await gitFixture(t);
  const base = await integration.prepare();
  await writeFile(join(root, 'first'), 'first'); git('add', 'first'); git('commit', '-qm', 'first');
  const first = git('rev-parse', 'HEAD');
  await integration.mergeVerified({ taskId: '1', base, sha: first, runL1: assert.fail });
  git('switch', '-qc', 'second-slot', base); // second disjoint card was claimed on the same base
  await writeFile(join(root, 'second'), 'second'); git('add', 'second'); git('commit', '-qm', 'second');
  const sha = git('rev-parse', 'HEAD'), before = git('worktree', 'list', '--porcelain');
  const subject = { taskId: '2', base, sha };
  for (const bad of [s => ({ ok: false, sha: s }), () => ({ ok: true, sha })]) {
    await assert.rejects(integration.mergeVerified({ ...subject, runL1: bad }), /integration_smoke_failed/);
    assert.equal(await integration.head(), first);
    assert.equal(git('worktree', 'list', '--porcelain'), before);
  }
  const merged = await integration.mergeVerified({ ...subject, runL1: async s => {
    assert.notEqual(s, sha); assert.equal(git('rev-parse', `${s}^`), first);
    assert.equal(git('ls-tree', '--name-only', s), 'first\nsecond');
    return { ok: true, sha: s };
  } });
  assert.equal(merged.retested, true); assert.equal(await integration.head(), merged.sha);
  assert.equal(git('worktree', 'list', '--porcelain'), before);
  assert.equal(git('rev-parse', 'HEAD'), sha, 'never rebases the worker checkout');
});

test('competing ref CAS is retried from the new head, without reusing stale verification', async t => {
  const { root, git, integration } = await gitFixture(t);
  const base = await integration.prepare();
  await writeFile(join(root, 'a'), 'a'); git('add', 'a'); git('commit', '-qm', 'a');
  const sha = git('rev-parse', 'HEAD');
  // A second disjoint writer won the CAS after the first head read.
  const winner = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'other');
  let updates = 0, tested;
  const merged = await integration.mergeVerified({ taskId: 'one', base, sha,
    beforeUpdate: () => { if (++updates === 1) git('update-ref', 'refs/heads/df/integration', winner, base); },
    runL1: s => { tested = s; return { ok: true, sha: s }; } });
  assert.equal(updates, 2); assert.equal(merged.sha, tested);
  assert.equal(git('rev-parse', `${tested}^`), winner);
  assert.equal(await integration.head(), tested);
});

test('conflict leaves the dependency blocked and removes only the disposable rebase worktree', async t => {
  const { root, git, integration } = await gitFixture(t);
  const base = await integration.prepare();
  await writeFile(join(root, 'same'), 'one'); git('add', 'same'); git('commit', '-qm', 'one');
  const first = git('rev-parse', 'HEAD');
  await integration.mergeVerified({ taskId: 'one', sha: first, base, runL1: assert.fail });
  git('switch', '-qc', 'another', base);
  await writeFile(join(root, 'same'), 'two'); git('add', 'same'); git('commit', '-qm', 'two');
  const candidate = git('rev-parse', 'HEAD'), worktrees = git('worktree', 'list', '--porcelain');
  let completed = false, tested = false, recorded = false;
  const terminal = verifiedCompletionBoard({ complete: () => { completed = true; } }, {
    queue: integration, candidate, attempt: { task_id: 'two', epoch: 1, base_sha: base }, guard: async () => {},
    runL1: () => { tested = true; }, record: () => { recorded = true; } });
  await assert.rejects(terminal.complete('two', 1, { sha: candidate }), /integration_/);
  assert.deepEqual([completed, tested, recorded], [false, false, false]);
  assert.equal(await integration.head(), first); assert.equal(git('worktree', 'list', '--porcelain'), worktrees);
});

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const SHA_C = 'c'.repeat(40);
const SHA_R = 'd'.repeat(40);
const SECRET = 'owner-approval-test-secret';

const validCandidate = (over = {}) => ({
  sha: SHA_B, taskId: '7914', receipt: { outcome: 'verified' },
  targetBranch: 'dev', ...over,
});

// Валидный HMAC-токен допуска владельца для кандидата: связка
// taskId|sha|canonicalBranch, ровно как считает верификатор.
function approvalFor(candidate, secret = SECRET, branch = 'main') {
  return { approved: true,
    token: computeOwnerApprovalToken(secret, candidate.taskId, candidate.sha, branch) };
}

// Мок портов с записью вызовов: state.head — голова ветки, ancestor — ответ
// isAncestor, rebase — сценарий rebase, smoke — сценарий smoke-проверки.
function portsMock(options = {}) {
  const has = key => Object.prototype.hasOwnProperty.call(options, key);
  const head = has('head') ? options.head : SHA_A;
  const ancestor = has('ancestor') ? options.ancestor : true;
  const rebase = has('rebase') ? options.rebase : { ok: true, rebasedSha: SHA_R };
  const smoke = has('smoke') ? options.smoke : { ok: true };
  const calls = { fastForward: [], rebase: [], smoke: [], update: [], isAncestor: [] };
  return {
    calls,
    isAncestor: async (base, sha) => { calls.isAncestor.push([base, sha]); return ancestor; },
    getHead: async () => head,
    tryFastForward: async (branch, sha, cas) => { calls.fastForward.push([branch, sha, cas]); return { ok: true }; },
    tryRebase: async (branch, sha) => { calls.rebase.push([branch, sha]); return rebase; },
    runSmokeCheck: async sha => { calls.smoke.push(sha); return smoke; },
    updateBranch: async (branch, sha, cas) => { calls.update.push([branch, sha, cas]); return { ok: true }; },
  };
}

test('canonicalizeBranchName strips ref prefixes to a fixpoint and trims', () => {
  assert.equal(canonicalizeBranchName('main'), 'main');
  assert.equal(canonicalizeBranchName('  main  '), 'main');
  assert.equal(canonicalizeBranchName('refs/heads/main'), 'main');
  assert.equal(canonicalizeBranchName('refs/remotes/origin/main'), 'main');
  assert.equal(canonicalizeBranchName('refs/remotes/upstream/release/v2'), 'release/v2');
  assert.equal(canonicalizeBranchName('origin/main'), 'main');
  // Многослойные обёртки снимаются до неподвижной точки.
  assert.equal(canonicalizeBranchName('refs/heads/refs/heads/main'), 'main');
  assert.equal(canonicalizeBranchName('refs/remotes/origin/refs/heads/main'), 'main');
  assert.equal(canonicalizeBranchName('origin/origin/main'), 'main');
  assert.equal(canonicalizeBranchName('feat/dev'), 'feat/dev');
});

test('canonicalizeBranchName rejects empty, whitespace, control chars and dot-dot', () => {
  assert.equal(canonicalizeBranchName(undefined), null);
  assert.equal(canonicalizeBranchName(null), null);
  assert.equal(canonicalizeBranchName(42), null);
  assert.equal(canonicalizeBranchName(''), null);
  assert.equal(canonicalizeBranchName('   '), null);
  assert.equal(canonicalizeBranchName('refs/heads/'), null);
  assert.equal(canonicalizeBranchName('origin/'), null);
  assert.equal(canonicalizeBranchName('refs/remotes/origin'), null);
  assert.equal(canonicalizeBranchName('a b'), null);
  assert.equal(canonicalizeBranchName('a\tb'), null);
  assert.equal(canonicalizeBranchName('a\0b'), null);
  assert.equal(canonicalizeBranchName('a\x07b'), null);
  assert.equal(canonicalizeBranchName('a\x7fb'), null);
  assert.equal(canonicalizeBranchName('../main'), null);
  assert.equal(canonicalizeBranchName('refs/heads/../main'), null);
  assert.equal(canonicalizeBranchName('main..x'), null);
  // Краевой whitespace снимается trim — валидное ядро остаётся.
  assert.equal(canonicalizeBranchName(' main '), 'main');
});

test('canonicalizeBranchName rejects forbidden characters hidden in the remote segment', () => {
  // regression (L2 review): validation runs on the input BEFORE prefix
  // stripping — otherwise the discarded remote segment launders '..',
  // whitespace and control characters into a clean-looking remainder
  assert.equal(canonicalizeBranchName('refs/remotes/../dev'), null);
  assert.equal(canonicalizeBranchName('refs/remotes/a\0b/dev'), null);
  assert.equal(canonicalizeBranchName('refs/remotes/a b/dev'), null);
  assert.equal(canonicalizeBranchName('refs/remotes/a\tb/dev'), null);
  // пустой remote-сегмент не является валидным remote-tracking ref
  assert.equal(canonicalizeBranchName('refs/remotes//dev'), null);
  assert.equal(canonicalizeBranchName('refs/remotes//main'), null);
  // ветка после remote обязана существовать
  assert.equal(canonicalizeBranchName('refs/remotes/origin/'), null);
});

test('canonicalizeBranchName strips ref prefixes case-insensitively', () => {
  // regression (L2 review): the protected match is case-insensitive, so the
  // prefix wrapper must not depend on spelling either — otherwise ORIGIN/main
  // bypasses the gate that origin/main cannot pass
  assert.equal(canonicalizeBranchName('ORIGIN/main'), 'main');
  assert.equal(canonicalizeBranchName('REFS/HEADS/main'), 'main');
  assert.equal(canonicalizeBranchName('Refs/Remotes/Origin/main'), 'main');
  assert.equal(canonicalizeBranchName('oRiGiN/release/v2'), 'release/v2');
  // регистр остатка сохраняется: каноническая форма не lower-case
  assert.equal(canonicalizeBranchName('ORIGIN/Dev'), 'Dev');
});

test('protected branch patterns match exactly and by prefix', () => {
  // Паттерн 'release' + '/' + '*' записан конкатенацией: литерал со смежными
  // символами '/' и '*' tamper-gate читал бы как незакрытый блок-комментарий.
  assert.deepEqual([...PROTECTED_BRANCH_PATTERNS], ['main', 'master', 'production', 'release/' + '*']);
  for (const branch of ['main', 'master', 'production', 'release/v2', 'release/1.0-rc']) {
    assert.equal(isProtectedBranch(branch), true, branch);
  }
  for (const branch of ['dev', 'feat/x', 'mainline', 'masterful', 'production2', 'release', 'releases/v2']) {
    assert.equal(isProtectedBranch(branch), false, branch);
  }
  assert.equal(isProtectedBranch(undefined), false);
  assert.equal(isProtectedBranch(''), false);
});

test('isProtectedBranch cannot be bypassed by ref spelling or case', () => {
  for (const branch of [
    'refs/heads/main', 'origin/main', 'MAIN', 'Main', 'refs/remotes/origin/main',
    '  main  ', 'MASTER', 'refs/heads/master',
    'origin/production', 'refs/heads/release/v2', 'origin/release/v2', 'RELEASE/V2',
    'refs/remotes/upstream/release/v2',
  ]) {
    assert.equal(isProtectedBranch(branch), true, branch);
  }
  // Незащищённые ветки в ref-форме остаются незащищёнными.
  for (const branch of ['refs/heads/dev', 'origin/feat/x', 'refs/remotes/origin/mainline']) {
    assert.equal(isProtectedBranch(branch), false, branch);
  }
});

test('validateMergeCandidate rejects incomplete or unproven candidates', () => {
  assert.equal(validateMergeCandidate(validCandidate()), true);
  // verdict === 'REVIEW_OK' — равноправное доказательство приёмки.
  assert.equal(validateMergeCandidate(validCandidate({ receipt: undefined, verdict: 'REVIEW_OK' })), true);
  assert.equal(validateMergeCandidate(validCandidate({
    receipt: { verdict: 'REVIEW_OK', outcome: 'other' } })), true);
  // Числовой идентификатор задачи Board допустим наравне со строковым.
  assert.equal(validateMergeCandidate(validCandidate({ taskId: 7914 })), true);
  for (const [patch, code] of [
    [null, 'merge_candidate_invalid'],
    [undefined, 'merge_candidate_invalid'],
    [{ sha: undefined }, 'merge_candidate_sha_invalid'],
    [{ sha: '' }, 'merge_candidate_sha_invalid'],
    [{ sha: 'abc' }, 'merge_candidate_sha_invalid'],
    [{ sha: 'z'.repeat(40) }, 'merge_candidate_sha_invalid'],
    [{ sha: SHA_B.toUpperCase() }, 'merge_candidate_sha_invalid'],
    [{ taskId: undefined }, 'merge_candidate_task_id_required'],
    [{ taskId: '' }, 'merge_candidate_task_id_required'],
    [{ taskId: null }, 'merge_candidate_task_id_required'],
    [{ taskId: NaN }, 'merge_candidate_task_id_required'],
    [{ taskId: {} }, 'merge_candidate_task_id_required'],
    [{ receipt: undefined }, 'merge_candidate_review_evidence_required'],
    [{ receipt: { outcome: 'rework' } }, 'merge_candidate_review_evidence_required'],
    [{ targetBranch: undefined }, 'merge_target_branch_required'],
    [{ targetBranch: '' }, 'merge_target_branch_required'],
    [{ targetBranch: '   ' }, 'merge_target_branch_invalid'],
    [{ targetBranch: '../etc' }, 'merge_target_branch_invalid'],
    [{ targetBranch: 'a\0b' }, 'merge_target_branch_invalid'],
    [{ targetBranch: 'refs/heads/' }, 'merge_target_branch_invalid'],
    [{ targetBranch: 'refs/remotes//dev' }, 'merge_target_branch_invalid'],
    [{ targetBranch: 'refs/remotes/../dev' }, 'merge_target_branch_invalid'],
    [{ targetBranch: 'has space' }, 'merge_target_branch_invalid'],
  ]) {
    const candidate = patch === null || patch === undefined ? patch : validCandidate(patch);
    assert.throws(() => validateMergeCandidate(candidate),
      error => error.message === code, JSON.stringify(patch));
  }
  // Структурная валидация не решает допуск: защищённая ветка без него —
  // валидная форма, отказ наступает в processMergeCandidate.
  assert.equal(validateMergeCandidate(validCandidate({ targetBranch: 'main' })), true);
});

test('protected targets fail closed without verifier or secret', async () => {
  for (const branch of ['main', 'master', 'production', 'release/v2']) {
    const ports = portsMock();
    await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: branch }), ports),
      /protected_branch_requires_owner_approval/, branch);
    assert.equal(ports.calls.fastForward.length, 0);
    assert.equal(ports.calls.rebase.length, 0);
    assert.equal(ports.calls.update.length, 0);
  }
  // Даже правдоподобный на вид объект допуска не открывает гейт без
  // верификатора или секрета.
  const ports = portsMock();
  await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: 'main',
    ownerApproval: { approved: true, token: 'owner-token-123' } }), ports),
    /protected_branch_requires_owner_approval/);
  assert.equal(ports.calls.fastForward.length, 0);
});

test('dummy tokens and missing approvals never pass HMAC verification', async () => {
  const options = { ownerApprovalSecret: SECRET };
  for (const approval of [
    undefined, null, {}, { approved: true }, { approved: true, token: 'owner-token' },
    { approved: true, token: 'x'.repeat(64) }, { approved: true, token: 12345678 },
    { approved: true, token: 'Z'.repeat(64) }, { approved: true, token: 'a'.repeat(63) },
    { approved: true, token: 'a'.repeat(65) }, { token: '' },
  ]) {
    const ports = portsMock();
    await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: 'main',
      ownerApproval: approval }), ports, options), /protected_branch_requires_owner_approval/,
      JSON.stringify(approval));
    assert.equal(ports.calls.fastForward.length, 0, JSON.stringify(approval));
  }
});

test('valid HMAC approval opens the protected gate; binding is exact', async () => {
  const options = { ownerApprovalSecret: SECRET };
  const candidate = validCandidate({ targetBranch: 'main' });
  candidate.ownerApproval = approvalFor(candidate);
  const ports = portsMock();
  const result = await processMergeCandidate(candidate, ports, options);
  assert.equal(result.status, 'merged');
  assert.deepEqual(ports.calls.fastForward, [['main', SHA_B, { expectedHead: SHA_A }]]);

  // Токен, выписанный на другую задачу, SHA или ветку, не проходит.
  for (const wrong of [
    { taskId: 'other' }, { sha: SHA_C }, { branch: 'master' }, { branch: 'dev' },
  ]) {
    const token = computeOwnerApprovalToken(SECRET,
      wrong.taskId ?? candidate.taskId, wrong.sha ?? candidate.sha, wrong.branch ?? 'main');
    const ports2 = portsMock();
    await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: 'main',
      ownerApproval: { approved: true, token } }), ports2, options),
      /protected_branch_requires_owner_approval/, JSON.stringify(wrong));
    assert.equal(ports2.calls.fastForward.length, 0);
  }
  // Неверный секрет не verifies.
  const wrongSecretToken = computeOwnerApprovalToken('wrong-secret', candidate.taskId, candidate.sha, 'main');
  await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: 'main',
    ownerApproval: { approved: true, token: wrongSecretToken } }), portsMock(), options),
    /protected_branch_requires_owner_approval/);
});

test('HMAC binding uses the canonical branch, not the raw spelling', async () => {
  const options = { ownerApprovalSecret: SECRET };
  // Кандидат целится в refs/heads/main: каноническая ветка — main, токен
  // выписан на main. Порт получает каноническое имя.
  const candidate = validCandidate({ targetBranch: 'refs/heads/main' });
  candidate.ownerApproval = approvalFor(candidate, SECRET, 'main');
  const ports = portsMock();
  const result = await processMergeCandidate(candidate, ports, options);
  assert.equal(result.status, 'merged');
  assert.deepEqual(ports.calls.fastForward, [['main', SHA_B, { expectedHead: SHA_A }]]);
  // Токен на сырое написание refs/heads/main не проходит.
  const rawToken = computeOwnerApprovalToken(SECRET, candidate.taskId, candidate.sha, 'refs/heads/main');
  await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: 'refs/heads/main',
    ownerApproval: { approved: true, token: rawToken } }), portsMock(), options),
    /protected_branch_requires_owner_approval/);
});

test('bypass attempts via case-variant ref prefixes hit the protected gate', async () => {
  // regression (L2 review): ORIGIN/main and REFS/HEADS/main are the same
  // protected target as origin/main — case must not open auto-merge
  for (const branch of ['ORIGIN/main', 'REFS/HEADS/main', 'Refs/Remotes/Origin/master', 'Origin/RELEASE/v2']) {
    assert.equal(isProtectedBranch(branch), true, branch);
    const ports = portsMock();
    await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: branch }), ports),
      /protected_branch_requires_owner_approval/, branch);
    assert.equal(ports.calls.fastForward.length, 0, branch);
    assert.equal(ports.calls.rebase.length, 0, branch);
    assert.equal(ports.calls.update.length, 0, branch);
  }
  // валидный HMAC на каноническое имя проходит и через заглавную обёртку
  const candidate = validCandidate({ targetBranch: 'ORIGIN/main' });
  candidate.ownerApproval = approvalFor(candidate, SECRET, 'main');
  const ports = portsMock();
  const result = await processMergeCandidate(candidate, ports, { ownerApprovalSecret: SECRET });
  assert.equal(result.status, 'merged');
  assert.deepEqual(ports.calls.fastForward, [['main', SHA_B, { expectedHead: SHA_A }]]);
});

test('bypass attempts via ref spelling hit the protected gate', async () => {
  const options = { ownerApprovalSecret: SECRET };
  for (const branch of ['refs/heads/main', 'origin/main', 'MAIN', 'refs/remotes/origin/master']) {
    const ports = portsMock();
    await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: branch,
      ownerApproval: { approved: true, token: 'dummy-dummy' } }), ports, options),
      /protected_branch_requires_owner_approval/, branch);
    assert.equal(ports.calls.fastForward.length, 0, branch);
    assert.equal(ports.calls.rebase.length, 0, branch);
  }
});

test('injected verifyOwnerApproval port is the sole authority when present', async () => {
  const seen = [];
  const verifier = async (candidate, approval) => {
    seen.push([candidate.taskId, approval]);
    return approval?.token === 'owner-signature';
  };
  const candidate = validCandidate({ targetBranch: 'main',
    ownerApproval: { approved: true, token: 'owner-signature' } });
  const ports = { ...portsMock(), verifyOwnerApproval: verifier };
  const result = await processMergeCandidate(candidate, ports);
  assert.equal(result.status, 'merged');
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0][0], '7914');
  assert.deepEqual(seen[0][1], { approved: true, token: 'owner-signature' });

  // Верификатор отклоняет — даже валидный по HMAC токен не спасает:
  // приоритет порта над секретом.
  const rejecting = async () => false;
  const candidate2 = validCandidate({ targetBranch: 'main' });
  candidate2.ownerApproval = approvalFor(candidate2);
  const ports2 = { ...portsMock(), verifyOwnerApproval: rejecting };
  await assert.rejects(() => processMergeCandidate(candidate2, ports2,
    { ownerApprovalSecret: SECRET }), /protected_branch_requires_owner_approval/);

  // Синхронный верификатор тоже поддерживается.
  const ports3 = { ...portsMock(), verifyOwnerApproval: () => true };
  const result3 = await processMergeCandidate(candidate, ports3);
  assert.equal(result3.status, 'merged');
});

test('verifyOwnerApproval can also be injected via options', async () => {
  const candidate = validCandidate({ targetBranch: 'main',
    ownerApproval: { approved: true, token: 'signed' } });
  const options = { verifyOwnerApproval: async (cand, approval) =>
    cand.sha === SHA_B && approval?.token === 'signed' };
  const result = await processMergeCandidate(candidate, portsMock(), options);
  assert.equal(result.status, 'merged');
  // ports-верификатор имеет приоритет над options-верификатором.
  const ports = { ...portsMock(), verifyOwnerApproval: async () => false };
  await assert.rejects(() => processMergeCandidate(candidate, ports, options),
    /protected_branch_requires_owner_approval/);
});

test('verifier exceptions fail closed, never open the gate', async () => {
  const ports = { ...portsMock(), verifyOwnerApproval: async () => { throw new Error('verifier down'); } };
  await assert.rejects(() => processMergeCandidate(validCandidate({ targetBranch: 'main',
    ownerApproval: { approved: true, token: 'whatever' } }), ports),
    /protected_branch_requires_owner_approval/);
  assert.equal(ports.calls.fastForward.length, 0);
});

test('unprotected branches never require owner approval', async () => {
  for (const branch of ['dev', 'feat/x', 'mainline', 'release']) {
    const ports = portsMock();
    const result = await processMergeCandidate(validCandidate({ targetBranch: branch }), ports);
    assert.equal(result.status, 'merged', branch);
  }
});

test('fast-forward merge when head is an ancestor of the candidate', async () => {
  const ports = portsMock({ ancestor: true });
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(result, { status: 'merged', mode: 'fast_forward', sha: SHA_B, retested: false });
  assert.deepEqual(ports.calls.fastForward, [['dev', SHA_B, { expectedHead: SHA_A }]]);
  // FF не перебазирует и не перепроверяет: история линейна, SHA тот же.
  assert.equal(ports.calls.rebase.length, 0);
  assert.equal(ports.calls.smoke.length, 0);
  assert.equal(ports.calls.update.length, 0);
  assert.deepEqual(ports.calls.isAncestor, [[SHA_A, SHA_B]]);
});

test('non-FF rebase runs the mandatory smoke check and merges the rebased sha', async () => {
  const ports = portsMock({ ancestor: false });
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(result, { status: 'merged', mode: 'rebased', sha: SHA_R, retested: true });
  assert.deepEqual(ports.calls.rebase, [['dev', SHA_B]]);
  // Smoke обязателен и идёт строго по перебазированному SHA, до updateBranch.
  assert.deepEqual(ports.calls.smoke, [SHA_R]);
  assert.deepEqual(ports.calls.update, [['dev', SHA_R, { expectedHead: SHA_A }]]);
  assert.equal(ports.calls.fastForward.length, 0);
});

test('compare-and-swap: expectedHead is the head read at the start', async () => {
  const head = 'e'.repeat(40);
  // FF-путь: expectedHead уходит в tryFastForward и не доходит до updateBranch.
  const ports = portsMock({ ancestor: true, head });
  await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(ports.calls.fastForward, [['dev', SHA_B, { expectedHead: head }]]);
  // Rebase-путь: updateBranch получает ту же прочитанную голову.
  const ports2 = portsMock({ ancestor: false, head });
  await processMergeCandidate(validCandidate(), ports2);
  assert.deepEqual(ports2.calls.update, [['dev', SHA_R, { expectedHead: head }]]);
  // Невалидная голова (пустая ветка) передаётся как есть — порт решает.
  const ports3 = portsMock({ ancestor: false, head: null });
  await processMergeCandidate(validCandidate(), ports3);
  assert.deepEqual(ports3.calls.update, [['dev', SHA_R, { expectedHead: null }]]);
});

test('smoke failure after rebase returns the candidate without touching the branch', async () => {
  const ports = portsMock({ ancestor: false, smoke: { ok: false, reason: 'l1_smoke_failed' } });
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(result, { status: 'smoke_failed', rebasedSha: SHA_R,
    reason: 'l1_smoke_failed', action: 'return_to_worker' });
  assert.deepEqual(ports.calls.smoke, [SHA_R]);
  assert.equal(ports.calls.update.length, 0, 'ветка не обновлена');
  assert.equal(ports.calls.fastForward.length, 0);
});

test('smoke result without ok also fails closed with a default reason', async () => {
  for (const smoke of [{}, null, undefined, { ok: false }]) {
    const ports = portsMock({ ancestor: false, smoke });
    const result = await processMergeCandidate(validCandidate(), ports);
    assert.equal(result.status, 'smoke_failed');
    assert.equal(result.action, 'return_to_worker');
    assert.equal(typeof result.reason, 'string');
    assert.equal(ports.calls.update.length, 0);
  }
});

test('rebase conflict returns diagnostics without touching the branch', async () => {
  const conflicts = [{ path: 'a.js', detail: 'both modified' }];
  const ports = portsMock({ ancestor: false, rebase: { ok: false, conflicts } });
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(result, { status: 'conflict', conflicts, action: 'return_to_worker' });
  assert.equal(ports.calls.update.length, 0, 'ветка не обновлена');
  assert.equal(ports.calls.smoke.length, 0, 'smoke не запускался при конфликте');
  assert.equal(ports.calls.fastForward.length, 0);
});

test('a missing or malformed rebase result is a conflict, never a merge', async () => {
  for (const rebase of [null, undefined, {}, { ok: false }]) {
    const ports = portsMock({ ancestor: false, rebase });
    const result = await processMergeCandidate(validCandidate(), ports);
    assert.equal(result.status, 'conflict');
    assert.deepEqual(result.conflicts, []);
    assert.equal(ports.calls.update.length, 0);
    assert.equal(ports.calls.smoke.length, 0);
  }
  // Перебазированный SHA обязан быть валидным коммитом — иначе отказ.
  const ports = portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: 'bogus' } });
  await assert.rejects(() => processMergeCandidate(validCandidate(), ports), /rebase_result_invalid/);
  assert.equal(ports.calls.update.length, 0);
  assert.equal(ports.calls.smoke.length, 0);
});

test('transient fast-forward failure returns retryable error, not invalid', async () => {
  const ports = portsMock({ ancestor: true });
  ports.tryFastForward = async () => ({ ok: false, reason: 'head_moved' });
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(result, { status: 'error', reason: 'head_moved', action: 'retry' });
  assert.equal(ports.calls.update.length, 0);
  // Без reason — кодированная причина по умолчанию.
  const ports2 = portsMock({ ancestor: true });
  ports2.tryFastForward = async () => ({ ok: false });
  const result2 = await processMergeCandidate(validCandidate(), ports2);
  assert.equal(result2.status, 'error');
  assert.equal(result2.reason, 'fast_forward_failed');
});

test('transient updateBranch failure returns retryable error after successful smoke', async () => {
  const ports = portsMock({ ancestor: false });
  ports.updateBranch = async () => ({ ok: false, reason: 'cas_mismatch' });
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.deepEqual(result, { status: 'error', reason: 'cas_mismatch', action: 'retry' });
  assert.deepEqual(ports.calls.smoke, [SHA_R]);
  // Молчаливого merge нет, но и постоянного отказа нет — повтор возможен.
  const ports2 = portsMock({ ancestor: false });
  ports2.updateBranch = async () => ({ ok: false });
  const result2 = await processMergeCandidate(validCandidate(), ports2);
  assert.equal(result2.reason, 'update_branch_failed');
});

test('throwing ports are transient errors, never exceptions escaping to the caller', async () => {
  for (const [patch, label] of [
    ['getHead', 'getHead'], ['isAncestor', 'isAncestor'], ['tryRebase', 'tryRebase'],
    ['runSmokeCheck', 'runSmokeCheck'], ['updateBranch', 'updateBranch'], ['tryFastForward', 'tryFastForward'],
  ]) {
    const ports = portsMock({ ancestor: patch !== 'tryRebase' && patch !== 'runSmokeCheck' && patch !== 'updateBranch' });
    ports[patch] = async () => { throw new Error(`${label} io failure`); };
    const result = await processMergeCandidate(validCandidate(), ports);
    assert.equal(result.status, 'error', label);
    assert.equal(result.action, 'retry', label);
    assert.equal(result.reason, `${label} io failure`, label);
  }
  // Ошибка без сообщения — причина по умолчанию.
  const ports = portsMock();
  ports.getHead = async () => { throw new Error(); };
  const result = await processMergeCandidate(validCandidate(), ports);
  assert.equal(result.status, 'error');
  assert.equal(result.reason, 'merge_port_failure');
});

test('processMergeCandidate validates before any port call and requires all ports', async () => {
  const ports = portsMock();
  await assert.rejects(() => processMergeCandidate({ sha: 'bogus' }, ports),
    /merge_candidate_sha_invalid/);
  assert.equal(ports.calls.fastForward.length, 0);
  await assert.rejects(() => processMergeCandidate(validCandidate(), {}), /merge_port_missing/);
  await assert.rejects(() => processMergeCandidate(validCandidate(), null), /merge_ports_required/);
  await assert.rejects(() => processMergeCandidate(validCandidate(), {
    ...ports, updateBranch: undefined }), /merge_port_missing/);
});

test('drainMergeQueue processes FIFO and continues past conflicts and invalid items', async () => {
  const order = [];
  const scenario = {
    // Первый кандидат — FF merge; второй — конфликт; третий — снова merge:
    // конфликт середины не прерывает независимые хвостовые кандидаты.
    perSha: {
      [SHA_A]: { ancestor: true },
      [SHA_B]: { ancestor: false, rebase: { ok: false, conflicts: [{ path: 'x' }] } },
      [SHA_C]: { ancestor: true },
    },
  };
  const ports = {
    isAncestor: async (base, sha) => scenario.perSha[sha]?.ancestor === true,
    getHead: async () => SHA_R,
    tryFastForward: async (branch, sha) => { order.push(`ff:${sha[0]}`); return { ok: true }; },
    tryRebase: async (branch, sha) => { order.push(`rebase:${sha[0]}`); return scenario.perSha[sha]?.rebase ?? { ok: true, rebasedSha: SHA_R }; },
    runSmokeCheck: async () => ({ ok: true }),
    updateBranch: async (branch, sha) => { order.push(`update:${sha[0]}`); return { ok: true }; },
  };
  const candidates = [
    validCandidate({ sha: SHA_A, taskId: '1' }),
    validCandidate({ sha: SHA_B, taskId: '2' }),
    validCandidate({ sha: SHA_C, taskId: '3' }),
  ];
  const results = await drainMergeQueue(candidates, ports);
  assert.equal(results.length, 3);
  assert.deepEqual(results.map(r => r.status), ['merged', 'conflict', 'merged']);
  assert.deepEqual(results.map(r => r.taskId), ['1', '2', '3']);
  assert.equal(results[1].action, 'return_to_worker');
  // FIFO: порядок эффектов совпадает с порядком входа.
  assert.deepEqual(order, ['ff:a', 'rebase:b', 'ff:c']);
});

test('drainMergeQueue captures invalid items per-slot and keeps draining', async () => {
  const ports = portsMock();
  const results = await drainMergeQueue([
    { sha: 'bogus', taskId: 'bad' },
    validCandidate({ sha: SHA_B, taskId: 'good' }),
    null,
    validCandidate({ sha: SHA_C, taskId: 'protected', targetBranch: 'main' }),
  ], ports);
  assert.equal(results.length, 4);
  assert.equal(results[0].status, 'invalid');
  assert.equal(results[0].reason, 'merge_candidate_sha_invalid');
  assert.equal(results[0].taskId, 'bad');
  assert.equal(results[1].status, 'merged');
  assert.equal(results[2].status, 'invalid');
  assert.equal(results[3].status, 'invalid');
  assert.equal(results[3].reason, 'protected_branch_requires_owner_approval');
  // Эффект только у валидного кандидата.
  assert.deepEqual(ports.calls.fastForward, [['dev', SHA_B, { expectedHead: SHA_A }]]);
  await assert.rejects(() => drainMergeQueue(null, ports), /merge_queue_invalid/);
  assert.deepEqual(await drainMergeQueue([], ports), []);
});

test('drainMergeQueue distinguishes retryable errors from permanent invalid', async () => {
  const ports = portsMock({ ancestor: true });
  let calls = 0;
  ports.tryFastForward = async () => {
    calls += 1;
    return calls === 1 ? { ok: false, reason: 'head_moved' } : { ok: true };
  };
  const candidates = [
    validCandidate({ sha: SHA_A, taskId: 'flaky' }),
    validCandidate({ sha: SHA_B, taskId: 'steady' }),
    { sha: 'bogus', taskId: 'broken' },
  ];
  const results = await drainMergeQueue(candidates, ports);
  assert.deepEqual(results.map(r => r.status), ['error', 'merged', 'invalid']);
  assert.equal(results[0].action, 'retry');
  assert.equal(results[0].reason, 'head_moved');
  assert.equal(results[2].reason, 'merge_candidate_sha_invalid');
});

test('drainMergeQueue threads options to HMAC verification', async () => {
  const ports = portsMock();
  const candidate = validCandidate({ sha: SHA_C, taskId: 'protected', targetBranch: 'main' });
  candidate.ownerApproval = approvalFor(candidate);
  const results = await drainMergeQueue([candidate], ports, { ownerApprovalSecret: SECRET });
  assert.equal(results[0].status, 'merged');
  // Без секрета — постоянный invalid, а не error.
  const results2 = await drainMergeQueue([candidate], portsMock());
  assert.equal(results2[0].status, 'invalid');
  assert.equal(results2[0].reason, 'protected_branch_requires_owner_approval');
});

test('numeric taskId binds into the HMAC exactly like its string form', async () => {
  const options = { ownerApprovalSecret: SECRET };
  const candidate = validCandidate({ taskId: 7914, targetBranch: 'main' });
  candidate.ownerApproval = { approved: true,
    token: computeOwnerApprovalToken(SECRET, 7914, candidate.sha, 'main') };
  const result = await processMergeCandidate(candidate, portsMock(), options);
  assert.equal(result.status, 'merged');
});

async function isolatedRebaseFixture(t, { repoName, repoEmail, repoCommitterName, repoCommitterEmail, gitAuthor, extraEnv } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'df-rebase-author-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { controllerGitEnv } = await import('./run-isolated.mjs');
  const env = typeof controllerGitEnv === 'function'
    ? controllerGitEnv({ PATH: process.env.PATH, ...(extraEnv ?? {}) })
    : { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...(extraEnv ?? {}) };
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe', env }).trim();
  git('init', '-qb', 'slot');
  if (repoName !== undefined) git('config', 'user.name', repoName);
  if (repoEmail !== undefined) git('config', 'user.email', repoEmail);
  if (repoCommitterName !== undefined) git('config', 'committer.name', repoCommitterName);
  if (repoCommitterEmail !== undefined) git('config', 'committer.email', repoCommitterEmail);
  git('-c', 'user.name=Init', '-c', 'user.email=init@example.org', 'commit', '-qm', 'base', '--allow-empty');
  const integration = localIntegrationQueue({ git, branch: 'df/integration', slotBranch: 'slot', gitAuthor });
  const base = await integration.prepare();
  await writeFile(join(root, 'first'), 'first');
  git('add', 'first');
  git('-c', 'user.name=First Author', '-c', 'user.email=first@example.org', 'commit', '-qm', 'first');
  const first = git('rev-parse', 'HEAD');
  await integration.mergeVerified({ taskId: '1', base, sha: first, runL1: assert.fail });
  git('switch', '-qc', 'second-slot', base);
  await writeFile(join(root, 'second'), 'second');
  git('add', 'second');
  git('-c', 'user.name=Original Author', '-c', 'user.email=orig@example.org', 'commit', '-qm', 'second');
  const sha = git('rev-parse', 'HEAD');
  return { root, git, integration, base, sha };
}

test('localIntegrationQueue rebase stamps configured gitAuthor committer while preserving original author', async t => {
  const { git, integration, base, sha } = await isolatedRebaseFixture(t, {
    repoName: 'Repo Ignored',
    repoEmail: 'ignored@example.org',
    repoCommitterName: 'Sneaky Repo Committer',
    repoCommitterEmail: 'sneaky@example.org',
    gitAuthor: { name: 'Operator Owner', email: 'owner@github.example' },
    extraEnv: {
      GIT_COMMITTER_NAME: 'Stale Daemon Committer',
      GIT_COMMITTER_EMAIL: 'stale@example.org',
      GIT_AUTHOR_NAME: 'Stale Daemon Author',
      GIT_AUTHOR_EMAIL: 'stale-author@example.org',
    },
  });
  const merged = await integration.mergeVerified({
    taskId: '2',
    base,
    sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(merged.mode, 'rebased');
  assert.equal(git('show', '-s', '--format=%an|%ae|%cn|%ce', merged.sha),
    'Original Author|orig@example.org|Operator Owner|owner@github.example');

  // Distinct committer identity on resolved gitAuthor overrides committer while keeping author intact.
  const distinct = await isolatedRebaseFixture(t, {
    gitAuthor: {
      name: 'Operator Author',
      email: 'author@github.example',
      committerName: 'Operator Committer',
      committerEmail: 'committer@github.example',
    },
  });
  const distinctMerged = await distinct.integration.mergeVerified({
    taskId: '3',
    base: distinct.base,
    sha: distinct.sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(distinct.git('show', '-s', '--format=%an|%ae|%cn|%ce', distinctMerged.sha),
    'Original Author|orig@example.org|Operator Committer|committer@github.example');

  for (const bad of [null, '', [], { name: '', email: 'a@b' }, { name: 'Bad\nName', email: 'a@b' }, { name: 'Bad\0', email: 'a@b' }]) {
    assert.throws(
      () => localIntegrationQueue({ git, branch: 'df/integration', slotBranch: 'slot', gitAuthor: bad }),
      error => error.message === 'git_author_invalid' && error.code === 'git_author_invalid',
      JSON.stringify(bad),
    );
  }
});

test('localIntegrationQueue rebase uses repo git config before falling back to Darkfactory default', async t => {
  const configured = await isolatedRebaseFixture(t, {
    repoName: 'Repo Owner',
    repoEmail: 'repo-owner@example.org',
  });
  const configuredMerged = await configured.integration.mergeVerified({
    taskId: '2',
    base: configured.base,
    sha: configured.sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(configured.git('show', '-s', '--format=%an|%ae|%cn|%ce', configuredMerged.sha),
    'Original Author|orig@example.org|Repo Owner|repo-owner@example.org');

  // Repository with no git config still rebases cleanly using Darkfactory <queue@localhost>.
  const unconfigured = await isolatedRebaseFixture(t);
  const unconfiguredMerged = await unconfigured.integration.mergeVerified({
    taskId: '2',
    base: unconfigured.base,
    sha: unconfigured.sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(unconfigured.git('show', '-s', '--format=%an|%ae|%cn|%ce', unconfiguredMerged.sha),
    'Original Author|orig@example.org|Darkfactory|queue@localhost');

  // Partial or empty repo config falls back per missing/empty field cleanly.
  const partial = await isolatedRebaseFixture(t, { repoName: 'Only Repo Name', repoEmail: '   ' });
  const partialMerged = await partial.integration.mergeVerified({
    taskId: '2',
    base: partial.base,
    sha: partial.sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(partial.git('show', '-s', '--format=%an|%ae|%cn|%ce', partialMerged.sha),
    'Original Author|orig@example.org|Only Repo Name|queue@localhost');

  // Control characters and Unicode line separators in repo config fall back safely, while non-exit-1 config errors propagate.
  const controlName = await isolatedRebaseFixture(t, { repoName: 'Bad\u0085Name', repoEmail: 'valid@example.org' });
  const controlMerged = await controlName.integration.mergeVerified({
    taskId: '2',
    base: controlName.base,
    sha: controlName.sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(controlName.git('show', '-s', '--format=%an|%ae|%cn|%ce', controlMerged.sha),
    'Original Author|orig@example.org|Darkfactory|valid@example.org');

  const lineSepEmail = await isolatedRebaseFixture(t, { repoName: 'Valid Repo', repoEmail: 'bad\u2028@example.org' });
  const lineSepMerged = await lineSepEmail.integration.mergeVerified({
    taskId: '2',
    base: lineSepEmail.base,
    sha: lineSepEmail.sha,
    runL1: async s => ({ ok: true, sha: s }),
  });
  assert.equal(lineSepEmail.git('show', '-s', '--format=%an|%ae|%cn|%ce', lineSepMerged.sha),
    'Original Author|orig@example.org|Valid Repo|queue@localhost');

  const broken = await isolatedRebaseFixture(t);
  const failingGit = (...args) => {
    if (args.includes('config')) throw Object.assign(new Error('git_config_io_error'), { status: 128 });
    return broken.git(...args);
  };
  const brokenQueue = localIntegrationQueue({ git: failingGit, branch: 'df/integration', slotBranch: 'slot' });
  await assert.rejects(
    brokenQueue.mergeVerified({ taskId: '2', base: broken.base, sha: broken.sha, runL1: async s => ({ ok: true, sha: s }) }),
    /git_config_io_error/,
  );
});

test('processMergeCandidate enforces allowed_paths scope check and reverify hook on advancing integration', async () => {
  // Clean rebase inside allowed_paths with passing reverify advances integration.
  const reverifyCalls = [];
  const ports = {
    ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R } }),
    getChangedPaths: async (head, sha) => {
      assert.equal(head, SHA_A);
      assert.equal(sha, SHA_R);
      return ['src/mod/a.mjs', 'src/mod/b.mjs'];
    },
    reverify: async (sha, ctx) => {
      reverifyCalls.push([sha, ctx.branch]);
      return { ok: true, sha };
    },
  };
  const okRes = await processMergeCandidate(
    validCandidate({ allowed_paths: 'src/mod/' }),
    ports,
  );
  assert.deepEqual(okRes, { status: 'merged', mode: 'rebased', sha: SHA_R, retested: true });
  assert.deepEqual(reverifyCalls, [[SHA_R, 'dev']]);
  assert.deepEqual(ports.calls.update, [['dev', SHA_R, { expectedHead: SHA_A }]]);

  // Scope violation after rebase fails closed BEFORE reverify and updateBranch.
  let reverifyRan = false;
  const badScopePorts = {
    ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R } }),
    getChangedPaths: async () => ['src/mod/a.mjs', 'src/other/evil.mjs'],
    reverify: async () => { reverifyRan = true; return { ok: true }; },
  };
  const scopeRes = await processMergeCandidate(
    validCandidate({ allowed_paths: 'src/mod/' }),
    badScopePorts,
  );
  assert.equal(scopeRes.status, 'scope_violation');
  assert.equal(scopeRes.action, 'return_to_worker');
  assert.deepEqual(scopeRes.violations, ['src/other/evil.mjs']);
  assert.equal(reverifyRan, false);
  assert.equal(badScopePorts.calls.smoke.length, 0);
  assert.equal(badScopePorts.calls.update.length, 0);

  // Missing changed paths proof fails closed when allowed_paths is specified.
  const missingDiffPorts = portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R } });
  const missingDiffRes = await processMergeCandidate(
    validCandidate({ allowed_paths: 'src/mod/' }),
    missingDiffPorts,
  );
  assert.equal(missingDiffRes.status, 'scope_violation');
  assert.equal(missingDiffPorts.calls.update.length, 0);

  // Invalid or wildcard allowed_paths fails closed without touching branch.
  for (const badScope of ['', [], null, '../escape', 'src/' + '*.mjs']) {
    const p = {
      ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R, changedPaths: ['src/a.mjs'] } }),
      reverify: async () => ({ ok: true }),
    };
    const res = await processMergeCandidate(validCandidate({ allowed_paths: badScope }), p);
    assert.equal(res.status, 'scope_violation', `badScope=${String(badScope)}`);
    assert.equal(p.calls.update.length, 0);
  }

  // Failing reverify hook or SHA mismatch fails closed without updating branch.
  for (const badReverify of [
    { ok: false, reason: 'tests_failed' },
    {},
    null,
    { ok: true, sha: SHA_C },
  ]) {
    const p = {
      ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R, changedPaths: ['src/mod/a.mjs'] } }),
      reverify: async () => badReverify,
    };
    const res = await processMergeCandidate(validCandidate({ allowed_paths: 'src/mod/' }), p);
    assert.equal(res.status, 'reverify_failed', JSON.stringify(badReverify));
    assert.equal(res.action, 'return_to_worker');
    assert.equal(p.calls.update.length, 0);
  }

  // ports.reverify alone satisfies verification port requirement even without runSmokeCheck.
  const reverifyOnlyPorts = {
    ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R, changedPaths: ['src/mod/a.mjs'] } }),
    runSmokeCheck: undefined,
    reverify: async sha => ({ ok: true, sha }),
  };
  const onlyRes = await processMergeCandidate(validCandidate({ allowed_paths: 'src/mod/' }), reverifyOnlyPorts);
  assert.equal(onlyRes.status, 'merged');
  assert.equal(onlyRes.retested, true);

  // Fast-forward path with getChangedPaths merges when diff stays inside allowed_paths and rejects violations.
  const ffOkPorts = {
    ...portsMock({ ancestor: true }),
    getChangedPaths: async (head, sha) => {
      assert.equal(head, SHA_A);
      assert.equal(sha, SHA_B);
      return ['src/mod/ok.mjs'];
    },
  };
  const ffOkRes = await processMergeCandidate(validCandidate({ allowed_paths: 'src/mod/' }), ffOkPorts);
  assert.deepEqual(ffOkRes, { status: 'merged', mode: 'fast_forward', sha: SHA_B, retested: false });
  assert.equal(ffOkPorts.calls.fastForward.length, 1);

  const ffBadPorts = {
    ...portsMock({ ancestor: true }),
    getChangedPaths: async () => ['outside.mjs'],
  };
  const ffBadRes = await processMergeCandidate(validCandidate({ allowed_paths: 'src/mod/' }), ffBadPorts);
  assert.equal(ffBadRes.status, 'scope_violation');
  assert.equal(ffBadPorts.calls.fastForward.length, 0);

  // Fast-forward path without getChangedPaths fails closed for BOTH invalid AND valid allowed_paths (no diff proof).
  const ffMissingProofPorts = portsMock({ ancestor: true });
  const ffMissingProofRes = await processMergeCandidate(
    validCandidate({ allowed_paths: 'src/mod/' }),
    ffMissingProofPorts,
  );
  assert.equal(ffMissingProofRes.status, 'scope_violation');
  assert.equal(ffMissingProofRes.reason, 'changed_paths_invalid');
  assert.equal(ffMissingProofRes.action, 'return_to_worker');
  assert.equal(ffMissingProofPorts.calls.fastForward.length, 0);

  const ffInvalidScopePorts = portsMock({ ancestor: true });
  const ffInvalidScopeRes = await processMergeCandidate(
    validCandidate({ allowed_paths: '../escape' }),
    ffInvalidScopePorts,
  );
  assert.equal(ffInvalidScopeRes.status, 'scope_violation');
  assert.equal(ffInvalidScopeRes.reason, 'allowed_paths_invalid');
  assert.equal(ffInvalidScopePorts.calls.fastForward.length, 0);

  await assert.rejects(
    () => processMergeCandidate(validCandidate(), { ...portsMock(), getChangedPaths: 'not-a-fn' }),
    /merge_port_invalid/,
  );

  // Options-level allowed_paths, allowedPaths, and reverify hook are enforced and validated.
  const optReverifyCalls = [];
  const optPorts = {
    ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R, changedPaths: ['src/opt/a.mjs'] } }),
    runSmokeCheck: undefined,
  };
  const optOk = await processMergeCandidate(validCandidate(), optPorts, {
    allowed_paths: 'src/opt/',
    reverify: async sha => { optReverifyCalls.push(sha); return { ok: true, sha }; },
  });
  assert.equal(optOk.status, 'merged');
  assert.deepEqual(optReverifyCalls, [SHA_R]);

  const optBad = await processMergeCandidate(
    validCandidate(),
    { ...portsMock({ ancestor: false, rebase: { ok: true, rebasedSha: SHA_R, changedPaths: ['other.mjs'] } }) },
    { allowedPaths: ['src/opt/'] },
  );
  assert.equal(optBad.status, 'scope_violation');

  await assert.rejects(
    () => processMergeCandidate(validCandidate(), { ...portsMock(), reverify: 'not-a-fn' }),
    /merge_port_invalid/,
  );
  await assert.rejects(
    () => processMergeCandidate(validCandidate(), portsMock(), { reverify: 'not-a-fn' }),
    /merge_reverify_invalid/,
  );
});

test('localIntegrationQueue serializes concurrent disjoint merges and fails closed on scope violation, conflict, or missing reverify', async t => {
  const { root, git, integration } = await gitFixture(t);
  const base = await integration.prepare();

  // Task 1 modifies src/a.txt on branch t1.
  git('switch', '-qc', 't1', base);
  await writeFile(join(root, 'a.txt'), 'from-t1');
  git('add', 'a.txt');
  git('commit', '-qm', 'task 1');
  const sha1 = git('rev-parse', 'HEAD');

  // Task 2 modifies b.txt on branch t2 from the SAME base (concurrent disjoint writer).
  git('switch', '-qc', 't2', base);
  await writeFile(join(root, 'b.txt'), 'from-t2');
  git('add', 'b.txt');
  git('commit', '-qm', 'task 2');
  const sha2 = git('rev-parse', 'HEAD');

  // Task 3 modifies outside.txt despite allowedPaths=['c.txt'] (scope violation).
  git('switch', '-qc', 't3-bad-scope', base);
  await writeFile(join(root, 'outside.txt'), 'sneaky');
  git('add', 'outside.txt');
  git('commit', '-qm', 'task 3 bad scope');
  const sha3Bad = git('rev-parse', 'HEAD');

  // Task 4 conflicts with a.txt.
  git('switch', '-qc', 't4-conflict', base);
  await writeFile(join(root, 'a.txt'), 'conflicting-t4');
  git('add', 'a.txt');
  git('commit', '-qm', 'task 4 conflict');
  const sha4Conflict = git('rev-parse', 'HEAD');

  // Task 5 is a clean disjoint task modifying c.txt.
  git('switch', '-qc', 't5-clean', base);
  await writeFile(join(root, 'c.txt'), 'from-t5');
  git('add', 'c.txt');
  git('commit', '-qm', 'task 5');
  const sha5 = git('rev-parse', 'HEAD');

  const reverified = [];
  const beforeWorktrees = git('worktree', 'list', '--porcelain');

  // Submit Task 1 and Task 2 concurrently; queue serializes them, rebases Task 2, checks scope, and runs reverify.
  const [m1, m2] = await Promise.all([
    integration.mergeVerified({
      taskId: '101',
      base,
      sha: sha1,
      allowedPaths: ['a.txt'],
      reverify: async sha => { reverified.push(['101', sha]); return { ok: true, sha }; },
    }),
    integration.mergeVerified({
      taskId: '102',
      base,
      sha: sha2,
      allowedPaths: ['b.txt'],
      reverify: async sha => { reverified.push(['102', sha]); return { ok: true, sha }; },
    }),
  ]);
  assert.equal(m1.mode, 'fast_forward');
  assert.equal(m2.mode, 'rebased');
  assert.equal(m2.retested, true);
  assert.deepEqual(reverified, [['102', m2.sha]]);
  assert.equal(await integration.head(), m2.sha);
  assert.equal(git('ls-tree', '--name-only', 'df/integration'), 'a.txt\nb.txt');

  // Task 3 (scope violation) fails closed BEFORE reverify and does not advance integration.
  let badScopeReverified = false;
  await assert.rejects(
    integration.mergeVerified({
      taskId: '103',
      base,
      sha: sha3Bad,
      allowedPaths: ['c.txt'],
      reverify: async sha => { badScopeReverified = true; return { ok: true, sha }; },
    }),
    /integration_scope_violation/,
  );
  assert.equal(badScopeReverified, false);
  assert.equal(await integration.head(), m2.sha);
  assert.equal(git('worktree', 'list', '--porcelain'), beforeWorktrees);

  // Missing reverify/runL1 hook when integration advanced fails closed without advancing head.
  await assert.rejects(
    integration.mergeVerified({
      taskId: '105',
      base,
      sha: sha5,
      allowedPaths: ['c.txt'],
    }),
    /reverify_hook_required|merge_port_missing/,
  );
  assert.equal(await integration.head(), m2.sha);

  // Failing reverify hook (explicit false or non-object return) rejects and does not advance head.
  for (const badReturn of [{ ok: false, reason: 'l1_failed' }, null, true]) {
    await assert.rejects(
      integration.mergeVerified({
        taskId: '105',
        base,
        sha: sha5,
        allowedPaths: ['c.txt'],
        reverify: async () => badReturn,
      }),
      /integration_reverify_failed/,
    );
    assert.equal(await integration.head(), m2.sha);
  }

  // Invalid non-function reverify hook rejects fail-closed.
  await assert.rejects(
    integration.mergeVerified({
      taskId: '105',
      base,
      sha: sha5,
      allowedPaths: ['c.txt'],
      reverify: 'not-a-fn',
    }),
    /reverify_hook_invalid/,
  );

  // Task 4 (conflict) fails closed and does NOT wedge the serialized queue for Task 5 behind it.
  const [r4, r5] = await Promise.allSettled([
    integration.mergeVerified({
      taskId: '104',
      base,
      sha: sha4Conflict,
      allowedPaths: ['a.txt'],
      reverify: async sha => ({ ok: true, sha }),
    }),
    integration.mergeVerified({
      taskId: '105',
      base,
      sha: sha5,
      allowedPaths: ['c.txt'],
      reverify: async sha => ({ ok: true, sha }),
    }),
  ]);
  assert.equal(r4.status, 'rejected');
  assert.match(r4.reason.message, /integration_conflict/);
  assert.equal(r5.status, 'fulfilled');
  assert.equal(r5.value.mode, 'rebased');
  assert.equal(await integration.head(), r5.value.sha);
  assert.equal(git('ls-tree', '--name-only', 'df/integration'), 'a.txt\nb.txt\nc.txt');
  assert.equal(git('worktree', 'list', '--porcelain'), beforeWorktrees);

  // verifiedCompletionBoard forwards allowedPaths and reverify to queue.mergeVerified.
  git('switch', '-qc', 't6-board', base);
  await writeFile(join(root, 'd.txt'), 'from-t6');
  git('add', 'd.txt');
  git('commit', '-qm', 'task 6');
  const sha6 = git('rev-parse', 'HEAD');
  let boardCompleted = false;
  let boardRecorded = null;
  let boardReverified = null;
  const terminal = verifiedCompletionBoard(
    { complete: async () => { boardCompleted = true; return { ok: true }; } },
    {
      queue: integration,
      attempt: { task_id: '106', epoch: 1, base_sha: base },
      candidate: sha6,
      allowedPaths: ['d.txt'],
      reverify: async sha => { boardReverified = sha; return { ok: true, sha }; },
      guard: async () => {},
      record: async r => { boardRecorded = r; },
    },
  );
  await terminal.complete('106', 1, { sha: sha6 });
  assert.equal(boardCompleted, true);
  assert.equal(boardReverified, boardRecorded.sha);
  assert.equal(await integration.head(), boardRecorded.sha);

  // Repeated CAS head races fail closed after exactly 3 attempts with integration_head_unstable.
  git('switch', '-qc', 't7-race', base);
  await writeFile(join(root, 'e.txt'), 'from-t7');
  git('add', 'e.txt');
  git('commit', '-qm', 'task 7');
  const sha7 = git('rev-parse', 'HEAD');
  let raceAttempts = 0;
  await assert.rejects(
    integration.mergeVerified({
      taskId: '107',
      base,
      sha: sha7,
      allowedPaths: ['e.txt'],
      beforeUpdate: () => {
        raceAttempts += 1;
        const current = git('rev-parse', 'refs/heads/df/integration');
        const raceCommit = git('commit-tree', `${current}^{tree}`, '-p', current, '-m', `race-${raceAttempts}`);
        git('update-ref', 'refs/heads/df/integration', raceCommit, current);
      },
      reverify: async sha => ({ ok: true, sha }),
    }),
    /integration_head_unstable/,
  );
  assert.equal(raceAttempts, 3);
});
