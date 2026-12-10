// Controller-side fail-closed persistence and validation for resumable
// candidate commits across infrastructure-only holds.

import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const DEFAULT_MAX_CANDIDATE_RESUMES = 2;

const INFRA_HOLD_EXACT = new Set([
  'provider_quota_exhausted',
  'local_checks_error',
  'l2_review_infra_error',
]);

const INFRA_HOLD_PREFIXES = Object.freeze([
  'mandatory_proof_error:',
  'review_error:',
  'local_checks_error:',
  'block_failed:mandatory_proof_error:',
  'block_failed:review_error:',
]);

const RESUME_THREAD_RE = /^df-resume-[a-f0-9]{10}$/;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA40_RE = /^[a-f0-9]{40}$/;
const SHA64_RE = /^[a-f0-9]{64}$/;
const MAX_ATTEMPT_ID_LEN = 128;

const defaultNow = () => new Date().toISOString();

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isSafeTaskId(value) {
  return typeof value === 'string' && SAFE_TASK_ID_RE.test(value) && !value.includes('..');
}

function isSha40(value) {
  return typeof value === 'string' && SHA40_RE.test(value);
}

function isSha64(value) {
  return typeof value === 'string' && SHA64_RE.test(value);
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isNullableString(value) {
  return value === null || value === undefined || typeof value === 'string';
}

export function isInfraHoldReason(reason) {
  if (typeof reason !== 'string') return false;
  return INFRA_HOLD_EXACT.has(reason) || INFRA_HOLD_PREFIXES.some(prefix => reason.startsWith(prefix));
}

export function resumedCandidateThreadId(taskId, attemptId) {
  if (!isNonEmptyString(taskId) || !isNonEmptyString(attemptId)) {
    throw new RangeError('taskId and attemptId must be non-empty strings');
  }
  const digest = createHash('sha256').update(`${taskId}:${attemptId}`).digest('hex');
  return `df-resume-${digest.slice(0, 10)}`;
}

export function isResumedCandidateThreadId(threadId) {
  return typeof threadId === 'string' && RESUME_THREAD_RE.test(threadId);
}

function hasValidBuildIdentity(taskId, attemptId, epoch, reason) {
  return isInfraHoldReason(reason) && isSafeTaskId(taskId) &&
    isNonEmptyString(attemptId) && attemptId.length <= MAX_ATTEMPT_ID_LEN && isPositiveInt(epoch);
}

function hasValidBuildDigests(candidateSha, baseSha, specDigest, policyDigest) {
  return isSha40(candidateSha) && isSha40(baseSha) && candidateSha !== baseSha &&
    isSha64(specDigest) && isSha64(policyDigest);
}

function hasValidBuildMeta(allowedPaths, heldRef, resumedCount, now) {
  return isNonNegativeInt(resumedCount) && isNullableString(allowedPaths) &&
    isNullableString(heldRef) && typeof now === 'function';
}

export function buildResumableCandidateRecord(input) {
  if (!isPlainObject(input)) return null;
  const {
    taskId, attemptId, epoch, candidateSha, baseSha, specDigest, policyDigest,
    allowedPaths = null, reason, heldRef = null, resumedCount = 0, now = defaultNow,
  } = input;
  if (!hasValidBuildIdentity(taskId, attemptId, epoch, reason) ||
      !hasValidBuildDigests(candidateSha, baseSha, specDigest, policyDigest) ||
      !hasValidBuildMeta(allowedPaths, heldRef, resumedCount, now)) {
    return null;
  }
  const savedAt = now();
  if (!isNonEmptyString(savedAt)) return null;
  return Object.freeze({
    schema: 1,
    task_id: taskId,
    attempt_id: attemptId,
    epoch,
    candidate_sha: candidateSha,
    base_sha: baseSha,
    spec_digest: specDigest,
    policy_digest: policyDigest,
    allowed_paths: allowedPaths ?? null,
    reason,
    held_ref: heldRef ?? null,
    resumed_count: resumedCount,
    saved_at: savedAt,
  });
}

function hasValidSavedRecord(saved) {
  if (!isPlainObject(saved) || saved.schema !== 1) return false;
  return isSafeTaskId(saved.task_id) && isSha40(saved.candidate_sha) && isSha40(saved.base_sha) &&
    isSha64(saved.spec_digest) && isSha64(saved.policy_digest) &&
    isNonNegativeInt(saved.resumed_count) && isNullableString(saved.allowed_paths);
}

export function validateResumableCandidate(saved, expected = {}) {
  if (!isPlainObject(expected)) return { ok: false, reason: 'invalid_record' };
  const {
    taskId, baseSha, specDigest, policyDigest,
    allowedPaths = null, maxResumes = DEFAULT_MAX_CANDIDATE_RESUMES,
  } = expected;
  if (!hasValidSavedRecord(saved) || !isNonNegativeInt(maxResumes)) {
    return { ok: false, reason: 'invalid_record' };
  }
  const checks = [
    [!isInfraHoldReason(saved.reason), 'non_infra_reason'],
    [saved.task_id !== String(taskId ?? ''), 'task_mismatch'],
    [saved.candidate_sha === baseSha, 'candidate_equals_base'],
    [saved.base_sha !== baseSha, 'base_sha_mismatch'],
    [saved.spec_digest !== specDigest, 'spec_digest_mismatch'],
    [saved.policy_digest !== policyDigest, 'policy_digest_mismatch'],
    [(saved.allowed_paths ?? null) !== (allowedPaths ?? null), 'allowed_paths_mismatch'],
    [saved.resumed_count >= maxResumes, 'resume_limit_exceeded'],
  ];
  for (const [failed, reason] of checks) {
    if (failed) return { ok: false, reason };
  }
  return {
    ok: true,
    candidateSha: saved.candidate_sha,
    priorReason: saved.reason,
    resumedCount: saved.resumed_count,
  };
}

async function safeLstat(targetPath) {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

async function readStoredEntry(dir, filePath) {
  const dirStat = await safeLstat(dir);
  if (dirStat?.isSymbolicLink()) return { status: 'symlink', data: null };
  if (!dirStat) return { status: 'missing', data: null };
  const entry = await safeLstat(filePath);
  if (!entry) return { status: 'missing', data: null };
  if (entry.isSymbolicLink()) return { status: 'symlink', data: null };
  if (!entry.isFile()) return { status: 'invalid', data: null };
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const raw = await handle.readFile('utf8');
    return { status: 'ok', data: JSON.parse(raw) };
  } catch (error) {
    return { status: error?.code === 'ELOOP' ? 'symlink' : 'invalid', data: null };
  } finally {
    if (handle) await handle.close();
  }
}

async function writeStoredRecord(dir, filePath, taskId, record) {
  const dirStat = await safeLstat(dir);
  if (dirStat && !dirStat.isDirectory()) return false;
  if (!dirStat) await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = await safeLstat(filePath);
  if (existing && !existing.isFile()) return false;
  const tmpPath = join(dir, `.resumable-candidate-${taskId}.${randomUUID()}.tmp`);
  await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    await rename(tmpPath, filePath);
    return true;
  } catch (error) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

export function createResumableCandidateStore(stateDir, options = {}) {
  if (!isNonEmptyString(stateDir) || stateDir.includes('\0')) {
    throw new RangeError('stateDir must be a non-empty path string');
  }
  if (!isPlainObject(options)) {
    throw new RangeError('options must be a plain object');
  }
  const { maxResumes = DEFAULT_MAX_CANDIDATE_RESUMES, now = defaultNow } = options;
  const dir = resolve(stateDir);

  function recordPath(taskId) {
    if (!isSafeTaskId(taskId)) return null;
    return join(dir, `resumable-candidate-${taskId}.json`);
  }

  async function save(input) {
    if (!isPlainObject(input)) return null;
    const withClock = input.now === undefined ? { ...input, now } : input;
    const record = buildResumableCandidateRecord(withClock);
    if (!record) return null;
    const filePath = recordPath(record.task_id);
    const written = await writeStoredRecord(dir, filePath, record.task_id, record);
    return written ? record : null;
  }

  async function load(taskId) {
    const filePath = recordPath(taskId);
    if (!filePath) return null;
    const entry = await readStoredEntry(dir, filePath);
    return entry.status === 'ok' ? entry.data : null;
  }

  async function clear(taskId) {
    const filePath = recordPath(taskId);
    if (!filePath) return;
    const dirStat = await safeLstat(dir);
    if (!dirStat || !dirStat.isDirectory()) return;
    const entry = await safeLstat(filePath);
    if (!entry || !entry.isFile()) return;
    await unlink(filePath);
  }

  async function consume(taskId, expected = {}) {
    const filePath = recordPath(taskId);
    if (!filePath) return { ok: false, reason: 'invalid_task_id' };
    if (!isPlainObject(expected)) return { ok: false, reason: 'invalid_record' };
    const entry = await readStoredEntry(dir, filePath);
    if (entry.status === 'symlink') return { ok: false, reason: 'symlink_rejected' };
    const saved = entry.status === 'ok' ? entry.data : null;
    const verdict = validateResumableCandidate(saved, { ...expected, taskId, maxResumes });
    if (!verdict.ok) return verdict;
    const nextCount = saved.resumed_count + 1;
    const updated = Object.freeze({ ...saved, resumed_count: nextCount });
    const written = await writeStoredRecord(dir, filePath, saved.task_id, updated);
    if (!written) return { ok: false, reason: 'symlink_rejected' };
    return {
      ok: true,
      candidateSha: saved.candidate_sha,
      priorReason: saved.reason,
      resumedCount: nextCount,
      record: updated,
    };
  }

  return { save, load, clear, consume };
}
