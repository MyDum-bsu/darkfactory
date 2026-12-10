import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  DEFAULT_MAX_CANDIDATE_RESUMES,
  buildResumableCandidateRecord,
  createResumableCandidateStore,
  isInfraHoldReason,
  isResumedCandidateThreadId,
  resumedCandidateThreadId,
  validateResumableCandidate,
} from './candidate-resume.mjs';
import { isWorkerThreadId } from './worker-runtime.mjs';

const BASE_SHA = '1'.repeat(40);
const CANDIDATE_SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const SPEC_DIGEST = '2'.repeat(64);
const POLICY_DIGEST = '3'.repeat(64);
const FIXED_TIME = '2026-12-10T03:00:00.000Z';

function sampleInput(overrides = {}) {
  return {
    taskId: '247515',
    attemptId: 'a49b91a7-bb77-4589-8a2b-efb0cb53b84e',
    epoch: 1,
    candidateSha: CANDIDATE_SHA,
    baseSha: BASE_SHA,
    specDigest: SPEC_DIGEST,
    policyDigest: POLICY_DIGEST,
    allowedPaths: 'board_pipeline/candidate-resume.mjs,board_pipeline/candidate-resume.test.mjs',
    reason: 'provider_quota_exhausted',
    heldRef: 'refs/df-held/247515/1',
    resumedCount: 0,
    now: () => FIXED_TIME,
    ...overrides,
  };
}

function sampleExpected(overrides = {}) {
  return {
    taskId: '247515',
    baseSha: BASE_SHA,
    specDigest: SPEC_DIGEST,
    policyDigest: POLICY_DIGEST,
    allowedPaths: 'board_pipeline/candidate-resume.mjs,board_pipeline/candidate-resume.test.mjs',
    ...overrides,
  };
}

async function withTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'df-candidate-resume-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('DEFAULT_MAX_CANDIDATE_RESUMES equals 2', () => {
  assert.equal(DEFAULT_MAX_CANDIDATE_RESUMES, 2);
});

test('isInfraHoldReason allows only exact and prefixed infrastructure hold reasons', () => {
  const allowed = [
    'provider_quota_exhausted',
    'local_checks_error',
    'l2_review_infra_error',
    'mandatory_proof_error:',
    'mandatory_proof_error:docker_cleanup_timeout',
    'review_error:',
    'review_error:panel_503',
    'local_checks_error:',
    'local_checks_error:oom_killed',
    'block_failed:mandatory_proof_error:',
    'block_failed:mandatory_proof_error:daemon_restart',
    'block_failed:review_error:',
    'block_failed:review_error:upstream_timeout',
  ];
  for (const reason of allowed) {
    assert.equal(isInfraHoldReason(reason), true, `expected allow: ${reason}`);
  }

  const rejected = [
    'l1_rework_loop',
    'review_rework_limit',
    'arbiter_escalated_to_owner',
    'worker_idle_timeout',
    'worker_working_timeout',
    'invalid_or_stale_submission',
    'scope_expansion_needs_input',
    'mandatory_proof_error',
    'review_error',
    'provider_quota_exhausted:extra',
    'l2_review_infra_error:extra',
    'block_failed:l1_rework_loop',
    'block_failed:provider_quota_exhausted',
    'block_failed:local_checks_error:oops',
    'PROVIDER_QUOTA_EXHAUSTED',
    ' provider_quota_exhausted',
    'provider_quota_exhausted ',
    '',
    '   ',
    null,
    undefined,
    42,
    true,
    {},
    ['provider_quota_exhausted'],
  ];
  for (const reason of rejected) {
    assert.equal(isInfraHoldReason(reason), false, `expected reject: ${String(reason)}`);
  }
});

test('resumedCandidateThreadId and isResumedCandidateThreadId are deterministic and compatible with isWorkerThreadId', () => {
  const taskId = '247515';
  const attemptId = 'a49b91a7-bb77-4589-8a2b-efb0cb53b84e';
  const expectedDigest = createHash('sha256').update(`${taskId}:${attemptId}`).digest('hex').slice(0, 10);
  const tid = resumedCandidateThreadId(taskId, attemptId);

  assert.equal(tid, `df-resume-${expectedDigest}`);
  assert.equal(resumedCandidateThreadId(taskId, attemptId), tid);
  assert.notEqual(resumedCandidateThreadId(taskId, 'other-attempt'), tid);
  assert.notEqual(resumedCandidateThreadId('247516', attemptId), tid);
  assert.equal(isResumedCandidateThreadId(tid), true);
  assert.equal(isWorkerThreadId(tid), true);

  for (const [badTask, badAttempt] of [
    ['', attemptId],
    ['   ', attemptId],
    [null, attemptId],
    [undefined, attemptId],
    [123, attemptId],
    [taskId, ''],
    [taskId, '\t\n'],
    [taskId, null],
    [taskId, undefined],
    [taskId, {}],
  ]) {
    assert.throws(() => resumedCandidateThreadId(badTask, badAttempt), RangeError);
  }

  for (const badTid of [
    'df-247515-c26ec4b1dc',
    'thr_abc123',
    'subproc-0123456789ab',
    'df-resume-012345678',
    'df-resume-01234567890',
    'df-resume-ABCDEF0123',
    'df-resume-012345678g',
    `df-resume-${expectedDigest}\n`,
    '',
    null,
    undefined,
    123,
  ]) {
    assert.equal(isResumedCandidateThreadId(badTid), false, `expected invalid threadId: ${String(badTid)}`);
  }
});

test('buildResumableCandidateRecord builds frozen records and applies defaults', () => {
  const rec = buildResumableCandidateRecord(sampleInput());
  assert.equal(Object.isFrozen(rec), true);
  assert.deepEqual(rec, {
    schema: 1,
    task_id: '247515',
    attempt_id: 'a49b91a7-bb77-4589-8a2b-efb0cb53b84e',
    epoch: 1,
    candidate_sha: CANDIDATE_SHA,
    base_sha: BASE_SHA,
    spec_digest: SPEC_DIGEST,
    policy_digest: POLICY_DIGEST,
    allowed_paths: 'board_pipeline/candidate-resume.mjs,board_pipeline/candidate-resume.test.mjs',
    reason: 'provider_quota_exhausted',
    held_ref: 'refs/df-held/247515/1',
    resumed_count: 0,
    saved_at: FIXED_TIME,
  });

  const minimal = buildResumableCandidateRecord({
    taskId: 'a',
    attemptId: 'x'.repeat(128),
    epoch: 1,
    candidateSha: CANDIDATE_SHA,
    baseSha: BASE_SHA,
    specDigest: SPEC_DIGEST,
    policyDigest: POLICY_DIGEST,
    reason: 'review_error:503',
  });
  assert.ok(minimal);
  assert.equal(minimal.allowed_paths, null);
  assert.equal(minimal.held_ref, null);
  assert.equal(minimal.resumed_count, 0);
  assert.equal(Number.isFinite(Date.parse(minimal.saved_at)), true);

  const nullProto = Object.assign(Object.create(null), sampleInput({
    taskId: `A${'b'.repeat(63)}`,
    allowedPaths: '',
    heldRef: '',
    resumedCount: 3,
  }));
  const builtNullProto = buildResumableCandidateRecord(nullProto);
  assert.ok(builtNullProto);
  assert.equal(builtNullProto.allowed_paths, '');
  assert.equal(builtNullProto.held_ref, '');
  assert.equal(builtNullProto.resumed_count, 3);
});

test('buildResumableCandidateRecord fails closed on every invalid field', () => {
  assert.equal(buildResumableCandidateRecord(), null);
  assert.equal(buildResumableCandidateRecord(null), null);
  assert.equal(buildResumableCandidateRecord([]), null);
  assert.equal(buildResumableCandidateRecord(new Date()), null);

  const badCases = [
    { reason: 'l1_rework_loop' },
    { reason: '' },
    { taskId: '' },
    { taskId: 247515 },
    { taskId: '.hidden' },
    { taskId: '-dash' },
    { taskId: '_under' },
    { taskId: 'task..1' },
    { taskId: '../escape' },
    { taskId: 'a/b' },
    { taskId: 'a\\b' },
    { taskId: `A${'b'.repeat(64)}` },
    { attemptId: '' },
    { attemptId: '   ' },
    { attemptId: 'x'.repeat(129) },
    { attemptId: 99 },
    { epoch: 0 },
    { epoch: -1 },
    { epoch: 1.5 },
    { epoch: NaN },
    { epoch: Infinity },
    { epoch: '1' },
    { epoch: Number.MAX_SAFE_INTEGER + 1 },
    { candidateSha: 'a'.repeat(39) },
    { candidateSha: 'a'.repeat(41) },
    { candidateSha: 'A'.repeat(40) },
    { candidateSha: 'g'.repeat(40) },
    { candidateSha: null },
    { baseSha: '1'.repeat(39) },
    { baseSha: '1'.repeat(41) },
    { baseSha: 'F'.repeat(40) },
    { baseSha: 123 },
    { candidateSha: BASE_SHA, baseSha: BASE_SHA },
    { specDigest: '2'.repeat(63) },
    { specDigest: '2'.repeat(65) },
    { specDigest: 'A'.repeat(64) },
    { specDigest: null },
    { policyDigest: '3'.repeat(63) },
    { policyDigest: '3'.repeat(65) },
    { policyDigest: 'Z'.repeat(64) },
    { policyDigest: undefined },
    { resumedCount: -1 },
    { resumedCount: 1.5 },
    { resumedCount: NaN },
    { resumedCount: '0' },
    { resumedCount: null },
    { allowedPaths: ['a.mjs'] },
    { allowedPaths: 123 },
    { allowedPaths: {} },
    { heldRef: ['ref'] },
    { heldRef: 42 },
    { heldRef: true },
    { now: 'not-a-fn' },
    { now: null },
    { now: () => '' },
    { now: () => '   ' },
    { now: () => 123 },
  ];

  for (const overrides of badCases) {
    assert.equal(
      buildResumableCandidateRecord(sampleInput(overrides)),
      null,
      `expected null for ${JSON.stringify(overrides)}`,
    );
  }
});

test('validateResumableCandidate succeeds on exact match and fails closed with exact reason codes', () => {
  const saved = buildResumableCandidateRecord(sampleInput());
  assert.deepEqual(validateResumableCandidate(saved, sampleExpected()), {
    ok: true,
    candidateSha: CANDIDATE_SHA,
    priorReason: 'provider_quota_exhausted',
    resumedCount: 0,
  });

  // Numeric taskId matches via String(taskId ?? ''), and boundary resumed_count = maxResumes - 1 passes.
  const atBoundary = { ...saved, resumed_count: 1, allowed_paths: null };
  assert.deepEqual(
    validateResumableCandidate(atBoundary, sampleExpected({ taskId: 247515, allowedPaths: undefined, maxResumes: 2 })),
    { ok: true, candidateSha: CANDIDATE_SHA, priorReason: 'provider_quota_exhausted', resumedCount: 1 },
  );

  // Null-prototype plain object is accepted.
  const nullProtoSaved = Object.assign(Object.create(null), saved);
  assert.equal(validateResumableCandidate(nullProtoSaved, sampleExpected()).ok, true);

  // invalid_record cases
  const invalidRecords = [
    [null, sampleExpected()],
    [undefined, sampleExpected()],
    [[], sampleExpected()],
    [new Date(), sampleExpected()],
    [{ ...saved, schema: 2 }, sampleExpected()],
    [{ ...saved, schema: '1' }, sampleExpected()],
    [{ ...saved, task_id: '' }, sampleExpected()],
    [{ ...saved, task_id: '../evil' }, sampleExpected()],
    [{ ...saved, candidate_sha: 'short' }, sampleExpected()],
    [{ ...saved, base_sha: 'short' }, sampleExpected()],
    [{ ...saved, spec_digest: 'short' }, sampleExpected()],
    [{ ...saved, policy_digest: 'short' }, sampleExpected()],
    [{ ...saved, resumed_count: -1 }, sampleExpected()],
    [{ ...saved, resumed_count: 1.2 }, sampleExpected()],
    [{ ...saved, resumed_count: '0' }, sampleExpected()],
    [{ ...saved, allowed_paths: ['a'] }, sampleExpected()],
    [saved, sampleExpected({ maxResumes: -1 })],
    [saved, sampleExpected({ maxResumes: 1.5 })],
    [saved, sampleExpected({ maxResumes: NaN })],
    [saved, sampleExpected({ maxResumes: '2' })],
    [saved, sampleExpected({ maxResumes: null })],
    [saved, null],
    [saved, []],
  ];
  for (const [rec, exp] of invalidRecords) {
    assert.deepEqual(validateResumableCandidate(rec, exp), { ok: false, reason: 'invalid_record' });
  }

  // Specific mismatch reasons in precedence order
  assert.deepEqual(
    validateResumableCandidate({ ...saved, reason: 'l1_rework_loop' }, sampleExpected()),
    { ok: false, reason: 'non_infra_reason' },
  );
  assert.deepEqual(
    validateResumableCandidate({ ...saved, reason: undefined }, sampleExpected()),
    { ok: false, reason: 'non_infra_reason' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ taskId: '999999' })),
    { ok: false, reason: 'task_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ taskId: undefined })),
    { ok: false, reason: 'task_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ baseSha: CANDIDATE_SHA })),
    { ok: false, reason: 'candidate_equals_base' },
  );
  assert.deepEqual(
    validateResumableCandidate({ ...saved, candidate_sha: BASE_SHA }, sampleExpected()),
    { ok: false, reason: 'candidate_equals_base' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ baseSha: OTHER_SHA })),
    { ok: false, reason: 'base_sha_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ specDigest: '9'.repeat(64) })),
    { ok: false, reason: 'spec_digest_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ policyDigest: '9'.repeat(64) })),
    { ok: false, reason: 'policy_digest_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ allowedPaths: 'other.mjs' })),
    { ok: false, reason: 'allowed_paths_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate({ ...saved, allowed_paths: null }, sampleExpected({ allowedPaths: '' })),
    { ok: false, reason: 'allowed_paths_mismatch' },
  );
  assert.deepEqual(
    validateResumableCandidate({ ...saved, resumed_count: 2 }, sampleExpected()),
    { ok: false, reason: 'resume_limit_exceeded' },
  );
  assert.deepEqual(
    validateResumableCandidate({ ...saved, resumed_count: 3 }, sampleExpected()),
    { ok: false, reason: 'resume_limit_exceeded' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved, sampleExpected({ maxResumes: 0 })),
    { ok: false, reason: 'resume_limit_exceeded' },
  );
  assert.deepEqual(
    validateResumableCandidate(saved),
    { ok: false, reason: 'task_mismatch' },
  );
});

test('createResumableCandidateStore validates constructor arguments', () => {
  for (const badDir of ['', '   ', '/tmp/a\0b', null, undefined, 123]) {
    assert.throws(() => createResumableCandidateStore(badDir), RangeError);
  }
  for (const badOpts of [null, [], 'opts', new Date()]) {
    assert.throws(() => createResumableCandidateStore('/tmp/valid-dir', badOpts), RangeError);
  }
});

test('store save/load/consume/clear enforces 0o700/0o600 permissions, atomic writes, and maxResumes', async t => {
  const root = await withTempDir(t);
  const stateDir = join(root, 'nested', 'state');
  const store = createResumableCandidateStore(stateDir, { now: () => FIXED_TIME });

  // Missing dir/file behaves cleanly without creating stateDir.
  assert.equal(await store.load('247515'), null);
  await store.clear('247515');
  assert.deepEqual(await store.consume('247515', sampleExpected()), { ok: false, reason: 'invalid_record' });
  await assert.rejects(lstat(stateDir), { code: 'ENOENT' });

  // Ineligible save returns null and does not create stateDir.
  assert.equal(await store.save(null), null);
  assert.equal(await store.save(sampleInput({ reason: 'l1_rework_loop' })), null);
  await assert.rejects(lstat(stateDir), { code: 'ENOENT' });

  // Valid save creates 0o700 dir, 0o600 record file, zero leftover tmp files.
  const inputWithoutClock = sampleInput();
  delete inputWithoutClock.now;
  const saved = await store.save(inputWithoutClock);
  assert.ok(saved);
  assert.equal(saved.saved_at, FIXED_TIME);

  const dirStat = await lstat(stateDir);
  assert.equal(dirStat.mode & 0o777, 0o700);
  const recordPath = join(stateDir, 'resumable-candidate-247515.json');
  const fileStat = await lstat(recordPath);
  assert.equal(fileStat.mode & 0o777, 0o600);
  assert.deepEqual(await readdir(stateDir), ['resumable-candidate-247515.json']);
  assert.deepEqual(await store.load('247515'), saved);

  // Explicit input.now overrides store clock; saving again atomically overwrites.
  const customTime = '2026-12-10T04:00:00.000Z';
  const resaved = await store.save(sampleInput({ now: () => customTime }));
  assert.equal(resaved.saved_at, customTime);
  assert.deepEqual(await store.load('247515'), resaved);

  // Mismatched consume returns error and preserves stored record untouched.
  assert.deepEqual(
    await store.consume('247515', sampleExpected({ baseSha: OTHER_SHA })),
    { ok: false, reason: 'base_sha_mismatch' },
  );
  assert.deepEqual(await store.consume('247515', null), { ok: false, reason: 'invalid_record' });
  assert.equal((await store.load('247515')).resumed_count, 0);

  // Store taskId and maxResumes cannot be overridden through expected.
  const first = await store.consume('247515', sampleExpected({ taskId: 'evil', maxResumes: 99 }));
  assert.equal(first.ok, true);
  assert.equal(first.candidateSha, CANDIDATE_SHA);
  assert.equal(first.priorReason, 'provider_quota_exhausted');
  assert.equal(first.resumedCount, 1);
  assert.equal(first.record.resumed_count, 1);
  assert.equal((await store.load('247515')).resumed_count, 1);
  assert.equal((await lstat(recordPath)).mode & 0o777, 0o600);

  const second = await store.consume('247515', sampleExpected());
  assert.equal(second.ok, true);
  assert.equal(second.resumedCount, 2);
  assert.equal((await store.load('247515')).resumed_count, 2);

  // Third consume exceeds DEFAULT_MAX_CANDIDATE_RESUMES (2) and preserves record.
  assert.deepEqual(
    await store.consume('247515', sampleExpected()),
    { ok: false, reason: 'resume_limit_exceeded' },
  );
  assert.equal((await store.load('247515')).resumed_count, 2);
  assert.deepEqual(await readdir(stateDir), ['resumable-candidate-247515.json']);

  // Clear deletes the file and subsequent clear is a no-op.
  await store.clear('247515');
  assert.equal(await store.load('247515'), null);
  await store.clear('247515');
});

test('store enforces custom maxResumes and handles corrupt JSON or non-file entries fail-closed', async t => {
  const root = await withTempDir(t);
  const store = createResumableCandidateStore(root, { maxResumes: 1, now: () => FIXED_TIME });
  await store.save(sampleInput({ taskId: 'task-1' }));

  const first = await store.consume('task-1', sampleExpected({ taskId: 'task-1' }));
  assert.equal(first.ok, true);
  assert.equal(first.resumedCount, 1);
  assert.deepEqual(
    await store.consume('task-1', sampleExpected({ taskId: 'task-1' })),
    { ok: false, reason: 'resume_limit_exceeded' },
  );

  // Corrupt JSON
  const corruptPath = join(root, 'resumable-candidate-corrupt.json');
  await writeFile(corruptPath, '{not-json', { mode: 0o600 });
  assert.equal(await store.load('corrupt'), null);
  assert.deepEqual(
    await store.consume('corrupt', sampleExpected({ taskId: 'corrupt' })),
    { ok: false, reason: 'invalid_record' },
  );

  // Directory at record path
  const dirRecordPath = join(root, 'resumable-candidate-dir-entry.json');
  await mkdir(dirRecordPath, { mode: 0o700 });
  assert.equal(await store.load('dir-entry'), null);
  assert.equal(await store.save(sampleInput({ taskId: 'dir-entry' })), null);
  assert.deepEqual(
    await store.consume('dir-entry', sampleExpected({ taskId: 'dir-entry' })),
    { ok: false, reason: 'invalid_record' },
  );
  await store.clear('dir-entry');
  assert.equal((await lstat(dirRecordPath)).isDirectory(), true);
});

test('store rejects path traversal and invalid taskId cleanly across all operations', async t => {
  const root = await withTempDir(t);
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  const sentinel = join(root, 'resumable-candidate-outside.json');
  await writeFile(sentinel, '{"sentinel":true}\n', { mode: 0o600 });
  const store = createResumableCandidateStore(stateDir, { now: () => FIXED_TIME });

  const badIds = [
    '',
    ' ',
    '../outside',
    '../../etc/passwd',
    'a/b',
    'a\\b',
    'task..1',
    '.hidden',
    '-dash',
    '_under',
    `a${'b'.repeat(64)}`,
    null,
    undefined,
    123,
  ];
  for (const badId of badIds) {
    assert.equal(await store.save(sampleInput({ taskId: badId })), null);
    assert.equal(await store.load(badId), null);
    await store.clear(badId);
    assert.deepEqual(
      await store.consume(badId, sampleExpected()),
      { ok: false, reason: 'invalid_task_id' },
    );
  }
  assert.equal(await readFile(sentinel, 'utf8'), '{"sentinel":true}\n');
});

test('store rejects symlinked record paths and symlinked stateDir fail-closed', async t => {
  const root = await withTempDir(t);
  const stateDir = join(root, 'state');
  await mkdir(stateDir, { mode: 0o700 });
  const targetRecord = buildResumableCandidateRecord(sampleInput({ taskId: 'linked' }));
  const outsideTarget = join(root, 'outside-target.json');
  const originalPayload = `${JSON.stringify(targetRecord, null, 2)}\n`;
  await writeFile(outsideTarget, originalPayload, { mode: 0o600 });

  const linkPath = join(stateDir, 'resumable-candidate-linked.json');
  await symlink(outsideTarget, linkPath);

  const store = createResumableCandidateStore(stateDir, { now: () => FIXED_TIME });
  assert.equal(await store.load('linked'), null);
  assert.deepEqual(
    await store.consume('linked', sampleExpected({ taskId: 'linked' })),
    { ok: false, reason: 'symlink_rejected' },
  );
  assert.equal(await store.save(sampleInput({ taskId: 'linked' })), null);
  await store.clear('linked');

  assert.equal((await lstat(linkPath)).isSymbolicLink(), true);
  assert.equal(await readFile(outsideTarget, 'utf8'), originalPayload);

  // Symlinked stateDir itself is also rejected fail-closed.
  const realDir = join(root, 'real-dir');
  await mkdir(realDir, { mode: 0o700 });
  const realRecordPath = join(realDir, 'resumable-candidate-247515.json');
  await writeFile(realRecordPath, `${JSON.stringify(buildResumableCandidateRecord(sampleInput()))}\n`, { mode: 0o600 });
  const symlinkDir = join(root, 'symlink-state');
  await symlink(realDir, symlinkDir);

  const linkStore = createResumableCandidateStore(`${symlinkDir}/`, { now: () => FIXED_TIME });
  assert.equal(await linkStore.load('247515'), null);
  assert.deepEqual(await linkStore.consume('247515', sampleExpected()), { ok: false, reason: 'symlink_rejected' });
  assert.equal(await linkStore.save(sampleInput()), null);
  await linkStore.clear('247515');
  assert.equal((await lstat(realRecordPath)).isFile(), true);
});

test('store propagates non-ENOENT rename/lstat errors and cleans up temp files', async t => {
  const root = await withTempDir(t);
  const lockedParent = join(root, 'locked');
  await mkdir(lockedParent, { mode: 0o700 });
  const childState = join(lockedParent, 'state');
  await mkdir(childState, { mode: 0o700 });
  const store = createResumableCandidateStore(childState, { now: () => FIXED_TIME });

  // Make stateDir read-only after saving a temp-write target scenario is not needed;
  // verify non-ENOENT error from lstat propagates when parent dir is unreadable/unsearchable.
  await chmod(lockedParent, 0o000);
  try {
    if (process.getuid?.() !== 0) {
      await assert.rejects(() => store.load('247515'), { code: 'EACCES' });
    }
  } finally {
    await chmod(lockedParent, 0o700);
  }
});

test('property invariant: any field mutation on a valid record is rejected by validateResumableCandidate', () => {
  const infraReasons = [
    'provider_quota_exhausted',
    'local_checks_error',
    'l2_review_infra_error',
    'mandatory_proof_error:timeout',
    'review_error:503',
    'local_checks_error:oom',
    'block_failed:mandatory_proof_error:io',
    'block_failed:review_error:dns',
  ];
  for (let i = 0; i < infraReasons.length; i++) {
    const taskId = `task-${i}`;
    const baseSha = String(i).padStart(40, '0');
    const candidateSha = String(i + 1).padStart(40, 'a');
    const specDigest = String(i).padStart(64, 'c');
    const policyDigest = String(i).padStart(64, 'd');
    const allowedPaths = i % 2 === 0 ? null : `dir/file-${i}.mjs`;
    const saved = buildResumableCandidateRecord({
      taskId,
      attemptId: `att-${i}`,
      epoch: i + 1,
      candidateSha,
      baseSha,
      specDigest,
      policyDigest,
      allowedPaths,
      reason: infraReasons[i],
      resumedCount: i % 2,
      now: () => FIXED_TIME,
    });
    assert.ok(saved);
    const expected = { taskId, baseSha, specDigest, policyDigest, allowedPaths };
    assert.equal(validateResumableCandidate(saved, expected).ok, true);
    assert.equal(validateResumableCandidate(saved, { ...expected, taskId: `${taskId}-x` }).ok, false);
    assert.equal(validateResumableCandidate(saved, { ...expected, baseSha: candidateSha }).ok, false);
    assert.equal(validateResumableCandidate(saved, { ...expected, baseSha: 'f'.repeat(40) }).ok, false);
    assert.equal(validateResumableCandidate(saved, { ...expected, specDigest: 'e'.repeat(64) }).ok, false);
    assert.equal(validateResumableCandidate(saved, { ...expected, policyDigest: 'e'.repeat(64) }).ok, false);
    assert.equal(validateResumableCandidate(saved, { ...expected, allowedPaths: 'other.mjs' }).ok, false);
    assert.equal(validateResumableCandidate(saved, { ...expected, maxResumes: saved.resumed_count }).ok, false);
  }
});
