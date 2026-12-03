#!/usr/bin/env node
// df-memory-exam — deterministic rollback gate for memory consolidation.
// Runs a versioned corpus (ops/memory-exam-cases.json) through the real
// df-recall engine before and after a consolidation write plan, and rolls
// the writes back when the after state fails the rollback contract:
//   - after.recallAt3 < before.recallAt3, or
//   - any hard_stop case still fails. A degraded baseline may be healed, but
//     even an explicit baseline override cannot waive the publication gate.
// The gate is strictly local and offline: recall itself is read-only and
// fail-open per layer, so measurements never throw for absent layers.
import { DatabaseSync } from 'node:sqlite';
import { isUtf8 } from 'node:buffer';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { recall } from './df-recall.mjs';

export const EXAM_CORPUS_SCHEMA = 'df-memory-exam.v1';
export const DEFAULT_CORPUS_PATH = fileURLToPath(new URL('./memory-exam-cases.json', import.meta.url));
const RECALL_TOP = 3;
const MAX_CASES = 500;
const LOCK_STALE_MS = 60_000;
const text = s => typeof s === 'string' && !!s.trim();
const invalid = why => { throw new Error(`memory_exam_corpus_invalid: ${why}`); };

// Versioned corpus contract: a schema-tagged document with unique, fully
// shaped cases. Validation is fail-closed — an unknown field type or a
// duplicate id rejects the whole corpus rather than guessing.
export function loadExamCorpus(path = DEFAULT_CORPUS_PATH) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw invalid(`unreadable ${path}: ${error.message}`);
  }
  if (doc?.schema !== EXAM_CORPUS_SCHEMA) invalid('wrong schema');
  if (!Number.isSafeInteger(doc.version) || doc.version < 1) invalid('version must be a positive integer');
  if (!Array.isArray(doc.cases) || doc.cases.length < 1 || doc.cases.length > MAX_CASES) invalid('cases must be a non-empty bounded array');
  const seen = new Set();
  const cases = doc.cases.map((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) invalid(`case ${index} is not an object`);
    if (!text(row.id) || seen.has(row.id)) invalid(`case ${index} id missing or duplicated`);
    seen.add(row.id);
    if (!text(row.query)) invalid(`case ${row.id} query missing`);
    if (!Array.isArray(row.expect) || !row.expect.length || row.expect.length > 10 || !row.expect.every(text)) {
      invalid(`case ${row.id} expect must be 1-10 non-empty strings`);
    }
    if (row.hard_stop !== undefined && typeof row.hard_stop !== 'boolean') invalid(`case ${row.id} hard_stop must be boolean`);
    return { id: row.id, query: row.query, expect: [...row.expect], hardStop: row.hard_stop === true };
  });
  return { schema: doc.schema, version: doc.version, cases };
}

const normalize = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// A case passes when any expect string appears (whitespace-insensitive,
// case-insensitive) in a top-3 hit text. anyOf semantics: alternative
// phrasings of one pinned fact, never a conjunction.
function firstPassRank(hits, expect) {
  const needles = expect.map(normalize);
  for (const hit of hits) {
    const haystack = normalize(hit.text);
    if (needles.some(needle => haystack.includes(needle))) return hit.rank;
  }
  return null;
}

// Measure the corpus through the real df-recall fusion pipeline. Sequential
// and deterministic: same memory bytes in, same measurement out.
export async function measureRecall({ corpus, paths = {}, env = process.env } = {}) {
  if (!corpus?.cases?.length) throw new Error('memory_exam_measure_invalid: corpus required');
  const cases = [];
  for (const examCase of corpus.cases) {
    const hits = await recall({ query: examCase.query, top: RECALL_TOP, paths, env });
    const rank = firstPassRank(hits, examCase.expect);
    cases.push({ id: examCase.id, hardStop: examCase.hardStop, passed: rank !== null, rank });
  }
  const passed = cases.filter(row => row.passed).length;
  return {
    total: cases.length,
    passed,
    recallAt3: cases.length ? passed / cases.length : 0,
    cases,
    hardStopFailures: cases.filter(row => row.hardStop && !row.passed).map(row => row.id),
  };
}

function assertWritePlan(stateDir, writes, restoring = false) {
  if (!text(stateDir)) throw new Error('memory_exam_state_dir_invalid');
  if (!Array.isArray(writes)) throw new Error('memory_exam_writes_invalid');
  const memoryRoot = resolve(stateDir, 'memory');
  const seen = new Set();
  const plan = writes.map(write => {
    if (!text(write?.path) || (typeof write.content !== 'string' && !(restoring && write.content === null))) throw new Error('memory_exam_write_invalid');
    const target = resolve(write.path);
    if (target === memoryRoot || !target.startsWith(memoryRoot + sep)) {
      throw new Error('memory_exam_write_outside_memory');
    }
    if (/^\.(?:exam-|write\.lock)/.test(target.slice(memoryRoot.length + 1))) throw new Error('memory_exam_reserved_path');
    if (seen.has(target)) throw new Error('memory_exam_write_duplicate_target');
    seen.add(target);
    return { path: target, content: write.content };
  });
  for (const target of seen) {
    for (let dir = dirname(target); dir !== memoryRoot; dir = dirname(dir)) {
      if (seen.has(dir)) throw new Error('memory_exam_write_overlapping_targets');
    }
  }
  return plan;
}

// Atomic file write: temporary file in the same directory + rename, 0600.
function syncDirectory(path) {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function ensureDirectory(path) {
  const first = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (first) {
    for (let current = path; ; current = dirname(current)) {
      syncDirectory(dirname(current));
      if (current === first) break;
    }
  }
}

function writeAtomic(path, content) {
  ensureDirectory(dirname(path));
  const tmp = join(dirname(path), `.exam-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(tmp, path);
    syncDirectory(dirname(path));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// The memory root itself is a security boundary: a symlinked root would make
// every lexical containment check meaningless. Operator-selected stateDir may
// be a symlink, but memory/ and every descendant directory used by a write
// plan must be real directories.
function assertMemoryRoot(memoryRoot) {
  const meta = lstatSync(memoryRoot, { throwIfNoEntry: false });
  if (meta && (meta.isSymbolicLink() || !meta.isDirectory())) throw new Error('memory_exam_memory_root_invalid');
  ensureDirectory(memoryRoot);
}

function assertSafeTargetAncestors(memoryRoot, target) {
  const relative = target.slice(memoryRoot.length + 1).split(sep);
  let current = memoryRoot;
  for (const part of relative.slice(0, -1)) {
    current = join(current, part);
    const meta = lstatSync(current, { throwIfNoEntry: false });
    if (!meta) break; // missing directories are created by writeAtomic below
    if (meta.isSymbolicLink() || !meta.isDirectory()) throw new Error('memory_exam_write_path_escape');
  }
}

function lockIsStale(lock) {
  const meta = lstatSync(lock, { throwIfNoEntry: false });
  if (!meta) return false;
  if (!meta.isFile()) throw new Error('memory_exam_lock_invalid');
  try {
    const holder = JSON.parse(readFileSync(lock, 'utf8'));
    if (Number.isSafeInteger(holder?.pid) && holder.pid > 0) {
      try {
        process.kill(holder.pid, 0);
        return false; // a live process owns the lock, however old it is
      } catch (error) {
        if (error.code === 'ESRCH') return true;
        return false; // EPERM or an unexpected probe result: fail closed
      }
    }
  } catch { /* malformed or partially written metadata falls back to mtime */ }
  return Date.now() - meta.mtimeMs > LOCK_STALE_MS;
}

// A kernel-backed SQLite reservation serializes stale marker inspection and
// replacement as well as ordinary writers. Two reapers cannot unlink each
// other's newly acquired lock. Process death releases the reservation.
async function acquireLock(memoryRoot) {
  assertMemoryRoot(memoryRoot);
  const lock = join(memoryRoot, '.write.lock');
  const mutex = join(memoryRoot, '.exam-mutex.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const meta = lstatSync(mutex + suffix, { throwIfNoEntry: false });
    if (meta && !meta.isFile()) throw new Error('memory_exam_lock_invalid');
  }
  const db = new DatabaseSync(mutex);
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        db.exec('BEGIN IMMEDIATE');
        if (lockIsStale(lock)) unlinkSync(lock);
        writeFileSync(lock, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 });
        return () => {
          try {
            if (lstatSync(lock, { throwIfNoEntry: false })?.isFile() && JSON.parse(readFileSync(lock, 'utf8')).pid === process.pid) unlinkSync(lock);
          } finally { db.close(); }
        };
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        if (error.code !== 'EEXIST' && error.errcode !== 5) throw error;
        await delay(5);
      }
    }
    throw new Error('memory_exam_locked');
  } catch (error) { db.close(); throw error; }
}

// Apply a consolidation write plan under the recall rollback gate.
// Every write target must live inside <stateDir>/memory; existing targets
// must be regular files, never symlinks, and no ancestor directory inside
// memory may be a symlink. Snapshot, before/after measurement and any restore
// all happen inside one exclusive lock, so rollback restores exactly the
// bytes the before-measurement saw.
function targetMeta(memoryRoot, path) {
  assertSafeTargetAncestors(memoryRoot, path);
  const meta = lstatSync(path, { throwIfNoEntry: false });
  if (meta && !meta.isFile()) throw new Error('memory_exam_target_not_a_file');
  return meta;
}

function restore(memoryRoot, snapshot) {
  for (const { path } of snapshot) targetMeta(memoryRoot, path);
  for (const { path, content } of snapshot.toReversed()) {
    if (content !== null) writeAtomic(path, content);
    else if (lstatSync(path, { throwIfNoEntry: false })) {
      unlinkSync(path);
      syncDirectory(dirname(path));
    }
  }
}

async function publish(stateDir, memoryRoot, txn, { writes, corpusPath = DEFAULT_CORPUS_PATH, env, allowDegraded }) {
  const plan = assertWritePlan(stateDir, writes);
  const measure = { corpus: loadExamCorpus(corpusPath), paths: { stateDir }, env };
  const before = await measureRecall(measure);
  const snapshot = plan.map(({ path }) => {
    if (!targetMeta(memoryRoot, path)) return { path, content: null };
    const bytes = readFileSync(path);
    if (!isUtf8(bytes)) throw new Error('memory_exam_target_not_utf8');
    return { path, content: bytes.toString('utf8') };
  });
  writeAtomic(txn, JSON.stringify({ snapshot }));
  let after;
  try {
    for (const { path, content } of plan) writeAtomic(path, content);
    after = await measureRecall(measure);
  } catch (error) {
    restore(memoryRoot, snapshot);
    unlinkSync(txn);
    syncDirectory(memoryRoot);
    throw error;
  }
  const regression = after.recallAt3 < before.recallAt3;
  const hardStopFailures = after.hardStopFailures;
  const hardStopRegressions = hardStopFailures.filter(id => !before.hardStopFailures.includes(id));
  const rolledBack = regression || hardStopFailures.length > 0;
  if (rolledBack) restore(memoryRoot, snapshot);
  unlinkSync(txn);
  syncDirectory(memoryRoot);
  if (rolledBack && before.hardStopFailures.length && allowDegraded !== true) throw new Error('memory_exam_baseline_degraded');
  return { rolledBack, regression, before, after, hardStopRegressions, hardStopFailures };
}

// Recover before the caller reads memory to construct a write plan, even if
// the interrupted bytes would have made that plan appear to be a no-op.
export async function withExamLock(stateDir, operation) {
  if (!text(stateDir)) throw new Error('memory_exam_state_dir_invalid');
  const memoryRoot = resolve(stateDir, 'memory');
  const release = await acquireLock(memoryRoot);
  const txn = join(memoryRoot, '.exam-txn.json');
  try {
    if (targetMeta(memoryRoot, txn)) {
      const { snapshot } = JSON.parse(readFileSync(txn, 'utf8'));
      restore(memoryRoot, assertWritePlan(stateDir, snapshot, true));
      unlinkSync(txn);
      syncDirectory(memoryRoot);
    }
    return await operation(options => publish(stateDir, memoryRoot, txn, options));
  } finally { release(); }
}

export function applyWithExamGate({ stateDir, ...options } = {}) {
  return withExamLock(stateDir, publish => publish(options));
}

const usage = `df-memory-exam --state-dir DIR [--corpus PATH]
Read-only memory health measurement: runs the versioned corpus through real
df-recall against DIR and prints the recallAt3 report as JSON. Exit 1 when
any hard_stop case fails — usable as a memory health gate. Exit 2 on misuse.`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const str = { type: 'string' };
    const { values: v } = parseArgs({ options: { 'state-dir': str, corpus: str, help: { type: 'boolean' } } });
    if (v.help) console.log(usage);
    else {
      if (!v['state-dir']) throw new Error(usage);
      const corpus = loadExamCorpus(v.corpus ?? DEFAULT_CORPUS_PATH);
      const report = await measureRecall({ corpus, paths: { stateDir: v['state-dir'] } });
      console.log(JSON.stringify({ ...report, hardStopFailures: report.hardStopFailures }));
      if (report.hardStopFailures.length) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
