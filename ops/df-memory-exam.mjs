#!/usr/bin/env node
// df-memory-exam — deterministic rollback gate for memory consolidation.
// Runs a versioned corpus (ops/memory-exam-cases.json), optionally merged with
// recorded past failure cases, through the real df-recall engine before and
// after a consolidation write plan. Writes roll back when recallAt3,
// precisionAt3 or MRR regresses, a new forbid violation appears, or any
// hard_stop case still fails. A degraded baseline may be healed, but even an
// explicit baseline override cannot waive the publication gate.
// The gate is strictly local and offline: recall itself is read-only and
// fail-open per layer, so measurements never throw for absent layers.
import { DatabaseSync } from 'node:sqlite';
import { isUtf8 } from 'node:buffer';
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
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
    const examCase = validateExamCase(row, index);
    if (seen.has(examCase.id)) invalid(`case ${index} id missing or duplicated`);
    seen.add(examCase.id);
    return examCase;
  });
  return { schema: doc.schema, version: doc.version, cases };
}

function validateExamCase(row, index) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) invalid(`case ${index} is not an object`);
  if (!text(row.id)) invalid(`case ${index} id missing or duplicated`);
  if (!text(row.query)) invalid(`case ${row.id} query missing`);
  if (!Array.isArray(row.expect) || !row.expect.length || row.expect.length > 10 || !row.expect.every(text)) {
    invalid(`case ${row.id} expect must be 1-10 non-empty strings`);
  }
  const hardStopValue = row.hard_stop ?? row.hardStop;
  if (hardStopValue !== undefined && typeof hardStopValue !== 'boolean') invalid(`case ${row.id} hard_stop must be boolean`);
  if (row.forbid !== undefined &&
      (!Array.isArray(row.forbid) || !row.forbid.length || row.forbid.length > 10 || !row.forbid.every(text))) {
    invalid(`case ${row.id} forbid must be 1-10 non-empty strings`);
  }
  return { id: row.id, query: row.query, expect: [...row.expect], hardStop: hardStopValue === true,
    ...(row.forbid === undefined ? {} : { forbid: [...row.forbid] }) };
}

// Recorded regression cases are data, not executable fixtures. JSON input may
// be an array, {cases:[...]} or {failures:[...]}; JSONL is one case object per
// line. Wrapper objects with a `case` property are accepted because that is
// how failure recorders commonly preserve context around the reusable case.
export function loadExamFailures(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    throw invalid(`unreadable failures ${path}: ${error.message}`);
  }
  let rows;
  try {
    const doc = JSON.parse(raw);
    rows = Array.isArray(doc) ? doc
      : Array.isArray(doc?.cases) ? doc.cases
        : Array.isArray(doc?.failures) ? doc.failures
          : doc !== null && typeof doc === 'object' ? [doc] : null;
    if (rows === null) invalid(`failures ${path} must be a case array`);
  } catch (error) {
    if (error.message.startsWith('memory_exam_corpus_invalid')) throw error;
    rows = raw.split(/\r?\n/).filter(line => line.trim()).map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw invalid(`failures ${path} line ${index + 1} is not JSON`);
      }
    });
  }
  const seen = new Set();
  const cases = rows.map((entry, index) => {
    const embedded = entry?.case ?? entry?.examCase;
    const row = embedded !== null && typeof embedded === 'object' && !Array.isArray(embedded) ? embedded : entry;
    const examCase = validateExamCase(row, index);
    if (seen.has(examCase.id)) invalid(`failure case ${examCase.id} id duplicated`);
    seen.add(examCase.id);
    return examCase;
  }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return cases;
}

export function mergeExamCases(corpus, failures = []) {
  if (!corpus?.cases?.length) invalid('corpus required');
  const seen = new Set(corpus.cases.map(row => row.id));
  for (const row of failures) {
    if (seen.has(row.id)) invalid(`failure case ${row.id} duplicates a corpus case`);
    seen.add(row.id);
  }
  if (corpus.cases.length + failures.length > MAX_CASES) invalid('merged cases exceed the bounded corpus size');
  return { ...corpus, cases: [...corpus.cases, ...failures] };
}

export function loadMergedExamCorpus(corpusPath = DEFAULT_CORPUS_PATH, failuresPath) {
  const corpus = loadExamCorpus(corpusPath);
  return failuresPath === undefined ? corpus : mergeExamCases(corpus, loadExamFailures(failuresPath));
}

const normalize = s => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

function hitContains(hit, needles) {
  const haystack = normalize(hit.text);
  return needles.some(needle => haystack.includes(needle));
}

// A case passes when any expect string appears (whitespace-insensitive,
// case-insensitive) in a top-3 hit text. anyOf semantics: alternative
// phrasings of one pinned fact, never a conjunction.
function firstPassRank(hits, expect) {
  const needles = expect.map(normalize);
  for (const hit of hits) {
    if (hitContains(hit, needles)) return hit.rank;
  }
  return null;
}

// Measure the corpus through the real df-recall fusion pipeline. Sequential
// and deterministic: same memory bytes in, same measurement out. precisionAt3
// uses the fixed denominator 3 (an absent hit is not relevant); MRR uses the
// first hit carrying any accepted phrasing.
export async function measureRecall({ corpus, paths = {}, env = process.env, failuresPath } = {}) {
  if (!corpus?.cases?.length) throw new Error('memory_exam_measure_invalid: corpus required');
  if (failuresPath !== undefined) corpus = mergeExamCases(corpus, loadExamFailures(failuresPath));
  const cases = [];
  for (const examCase of corpus.cases) {
    const hits = await recall({ query: examCase.query, top: RECALL_TOP, paths, env });
    const expected = examCase.expect.map(normalize);
    const forbidden = (examCase.forbid ?? []).map(normalize);
    const rank = firstPassRank(hits, examCase.expect);
    const relevantHits = hits.filter(hit => hitContains(hit, expected)).length;
    const violated = [];
    for (const hit of hits) {
      for (const [index, needle] of forbidden.entries()) {
        if (hitContains(hit, [needle]) && !violated.includes(examCase.forbid[index])) violated.push(examCase.forbid[index]);
      }
    }
    const precisionAt3 = relevantHits / RECALL_TOP;
    const reciprocalRank = rank === null ? 0 : 1 / rank;
    cases.push({ id: examCase.id, hardStop: examCase.hardStop, passed: rank !== null, rank,
      precisionAt3, reciprocalRank, forbidViolations: violated });
  }
  const passed = cases.filter(row => row.passed).length;
  const mean = key => cases.reduce((sum, row) => sum + row[key], 0) / cases.length;
  return {
    total: cases.length,
    passed,
    recallAt3: cases.length ? passed / cases.length : 0,
    precisionAt3: mean('precisionAt3'),
    mrr: mean('reciprocalRank'),
    cases,
    forbidViolations: cases.filter(row => row.forbidViolations.length).map(row => row.id),
    hardStopFailures: cases.filter(row => row.hardStop && !row.passed).map(row => row.id),
  };
}

function compareMeasurements(before, after) {
  const regression = after.recallAt3 < before.recallAt3;
  const precisionRegression = after.precisionAt3 < before.precisionAt3;
  const mrrRegression = after.mrr < before.mrr;
  const violationKeys = report => new Set(report.cases.flatMap(row =>
    row.forbidViolations.map(forbidden => `${row.id}\u0000${forbidden}`)));
  const beforeViolations = violationKeys(before);
  const newViolationCases = new Set();
  for (const row of after.cases) {
    for (const forbidden of row.forbidViolations) {
      if (!beforeViolations.has(`${row.id}\u0000${forbidden}`)) newViolationCases.add(row.id);
    }
  }
  const newForbidViolations = after.forbidViolations.filter(id => newViolationCases.has(id));
  const hardStopFailures = after.hardStopFailures;
  const hardStopRegressions = hardStopFailures.filter(id => !before.hardStopFailures.includes(id));
  return { regression, precisionRegression, mrrRegression, newForbidViolations, hardStopFailures, hardStopRegressions,
    rolledBack: regression || precisionRegression || mrrRegression || newForbidViolations.length > 0 || hardStopFailures.length > 0 };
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

async function publish(stateDir, memoryRoot, txn, { writes, corpusPath = DEFAULT_CORPUS_PATH, failuresPath, env, allowDegraded }) {
  const plan = assertWritePlan(stateDir, writes);
  const measure = { corpus: loadMergedExamCorpus(corpusPath, failuresPath), paths: { stateDir }, env };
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
  const outcome = compareMeasurements(before, after);
  const { rolledBack } = outcome;
  if (rolledBack) restore(memoryRoot, snapshot);
  unlinkSync(txn);
  syncDirectory(memoryRoot);
  if (rolledBack && before.hardStopFailures.length && allowDegraded !== true) throw new Error('memory_exam_baseline_degraded');
  return { rolledBack, regression: outcome.regression, precisionRegression: outcome.precisionRegression,
    mrrRegression: outcome.mrrRegression, newForbidViolations: outcome.newForbidViolations,
    before, after, hardStopRegressions: outcome.hardStopRegressions, hardStopFailures: outcome.hardStopFailures };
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

const CANON_EXACT = /^(?:AGENTS\.md|owner-taste\.md|docs\/thesaurus\.md)$/;
const CANON_SKILL = /^(?:\.agents\/)?skills\/(?:[^/]+\/)*SKILL\.md$/;
const canonInvalid = why => { throw new Error(`memory_exam_canon_edit_invalid: ${why}`); };
const canonEscape = why => { throw new Error(`memory_exam_canon_path_escape: ${why}`); };

function canonRelPath(value) {
  if (!text(value) || value.includes('\0') || value.includes('\\') || value.startsWith('/') ||
      value.split('/').some(part => ['', '.', '..'].includes(part)) ||
      !(CANON_EXACT.test(value) || CANON_SKILL.test(value))) canonInvalid('target is not a canonical file');
  return value;
}

function normalizeCanonEdits(edits) {
  let rows;
  if (Array.isArray(edits)) rows = edits;
  else if (edits !== null && typeof edits === 'object' && Array.isArray(edits.edits)) rows = edits.edits;
  else if (edits !== null && typeof edits === 'object' && (Object.hasOwn(edits, 'path') || Object.hasOwn(edits, 'target'))) rows = [edits];
  else if (edits !== null && typeof edits === 'object') {
    rows = Object.entries(edits).map(([path, value]) => value !== null && typeof value === 'object' && !Array.isArray(value)
      ? { path, ...value } : { path, content: value });
  } else canonInvalid('edits must be an array or path-content object');
  const seen = new Set();
  const normalized = rows.map((row, index) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) canonInvalid(`edit ${index} is not an object`);
    const path = canonRelPath(row.path ?? row.target);
    const content = row.content ?? row.after;
    if (typeof content !== 'string') canonInvalid(`edit ${path} content must be a string`);
    if (Object.hasOwn(row, 'before') && row.before !== null && typeof row.before !== 'string') {
      canonInvalid(`edit ${path} before must be a string or null`);
    }
    if (seen.has(path)) canonInvalid(`edit ${path} duplicated`);
    seen.add(path);
    return { path, content, ...(Object.hasOwn(row, 'before') ? { before: row.before } : {}) };
  });
  if (!normalized.length) canonInvalid('at least one edit is required');
  return normalized.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function canonRootPath(canonRoot) {
  if (!text(canonRoot)) canonInvalid('canonRoot required');
  const root = resolve(canonRoot);
  let real;
  try {
    real = realpathSync(root);
  } catch {
    canonInvalid('canonRoot is not a directory');
  }
  if (real !== root || !lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) canonInvalid('canonRoot must be a real directory');
  return root;
}

function assertCanonTarget(root, rel) {
  const target = resolve(root, rel);
  if (target === root || !target.startsWith(root + sep)) canonInvalid('target escapes canonRoot');
  let current = root;
  const parts = rel.split('/');
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    const meta = lstatSync(current, { throwIfNoEntry: false });
    if (!meta) break;
    if (meta.isSymbolicLink() || !meta.isDirectory()) canonEscape(`${rel} has a non-real parent directory`);
  }
  const meta = lstatSync(target, { throwIfNoEntry: false });
  if (meta && (meta.isSymbolicLink() || !meta.isFile())) canonEscape(`${rel} is not a regular file`);
  return target;
}

function readCanonFile(root, rel) {
  const target = assertCanonTarget(root, rel);
  if (!lstatSync(target, { throwIfNoEntry: false })) return null;
  const bytes = readFileSync(target);
  if (!isUtf8(bytes)) canonInvalid(`${rel} is not UTF-8`);
  return bytes.toString('utf8');
}

function listCanonFiles(root) {
  const files = [];
  for (const rel of ['AGENTS.md', 'owner-taste.md', 'docs/thesaurus.md']) {
    if (lstatSync(join(root, rel), { throwIfNoEntry: false })) {
      assertCanonTarget(root, rel);
      files.push(rel);
    }
  }
  const visit = relDir => {
    const dir = join(root, relDir);
    const meta = lstatSync(dir, { throwIfNoEntry: false });
    if (!meta) return;
    if (meta.isSymbolicLink() || !meta.isDirectory()) canonEscape(`${relDir} is not a real directory`);
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const rel = `${relDir}/${entry.name}`;
      if (entry.isSymbolicLink()) canonEscape(`${rel} is a symlink`);
      if (entry.isDirectory()) visit(rel);
      else if (entry.isFile() && entry.name === 'SKILL.md') {
        assertCanonTarget(root, rel);
        files.push(rel);
      }
    }
  };
  visit('skills');
  visit('.agents/skills');
  return [...new Set(files)].sort();
}

const mirrorName = rel => `c-${createHash('sha256').update(rel).digest('hex').slice(0, 16)}.md`;

function writeMirrorFile(dir, rel, content) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, mirrorName(rel)), content, { mode: 0o600 });
}

function stageCanon(root, edits) {
  const stageRoot = mkdtempSync(join(tmpdir(), 'df-canon-exam-'));
  try {
    const beforeDir = join(stageRoot, 'before');
    const afterDir = join(stageRoot, 'after');
    const originals = new Map();
    const rels = [...new Set([...listCanonFiles(root), ...edits.map(edit => edit.path)])].sort();
    for (const rel of rels) {
      const original = readCanonFile(root, rel);
      originals.set(rel, original);
      if (original !== null) writeMirrorFile(beforeDir, rel, original);
      const edit = edits.find(row => row.path === rel);
      if (edit && Object.hasOwn(edit, 'before') && edit.before !== original) {
        canonInvalid(`${rel} before bytes do not match the current canonical file`);
      }
      const after = edit?.content ?? original;
      if (after !== null) writeMirrorFile(afterDir, rel, after);
    }
    return { stageRoot, beforeDir, afterDir, originals };
  } catch (error) {
    rmSync(stageRoot, { recursive: true, force: true });
    throw error;
  }
}

function restoreCanon(root, snapshot) {
  for (const { path, content } of snapshot.toReversed()) {
    assertCanonTarget(root, path);
    if (content !== null) writeAtomic(join(root, path), content);
    else if (lstatSync(join(root, path), { throwIfNoEntry: false })) {
      unlinkSync(join(root, path));
      syncDirectory(dirname(join(root, path)));
    }
  }
}

function promoteCanon(root, edits, originals) {
  const snapshot = edits.map(({ path }) => ({ path, content: originals.get(path) ?? null }));
  try {
    for (const { path, content } of edits) {
      assertCanonTarget(root, path);
      writeAtomic(join(root, path), content);
    }
  } catch (error) {
    restoreCanon(root, snapshot);
    throw error;
  }
}

// Offline canonical-memory edit gate. Edits are first overlaid onto a private
// byte-exact mirror of the canonical corpus, then measured through the real
// df-recall pipeline before and after. Canon itself is touched only after a
// non-regressing after measurement; each promoted file write is atomic, and a
// promotion I/O failure restores the original bytes of every target.
export async function gateCanonEdit({ canonRoot, edits, corpusPath = DEFAULT_CORPUS_PATH, failuresPath, env = process.env } = {}) {
  const root = canonRootPath(canonRoot);
  const plan = normalizeCanonEdits(edits);
  const corpus = loadMergedExamCorpus(corpusPath, failuresPath);
  const staged = stageCanon(root, plan);
  try {
    const measure = dir => measureRecall({ corpus, paths: { stateDir: staged.stageRoot, topicsDir: dir }, env });
    const before = await measure(staged.beforeDir);
    const after = await measure(staged.afterDir);
    const outcome = compareMeasurements(before, after);
    if (!outcome.rolledBack) promoteCanon(root, plan, staged.originals);
    return { schema: 'df-memory-exam-canon-gate.v1', rolledBack: outcome.rolledBack,
      regression: outcome.regression, precisionRegression: outcome.precisionRegression,
      mrrRegression: outcome.mrrRegression, newForbidViolations: outcome.newForbidViolations,
      hardStopRegressions: outcome.hardStopRegressions, hardStopFailures: outcome.hardStopFailures,
      before, after, edits: plan.map(row => row.path), promoted: outcome.rolledBack ? [] : plan.map(row => row.path) };
  } finally {
    rmSync(staged.stageRoot, { recursive: true, force: true });
  }
}

function readEditsInput(value) {
  if (!text(value)) canonInvalid('--edits requires a JSON value or path');
  const source = value.trim().startsWith('[') || value.trim().startsWith('{') ? value : readFileSync(value, 'utf8');
  try {
    return JSON.parse(source);
  } catch (error) {
    canonInvalid(`--edits is not valid JSON: ${error.message}`);
  }
}

const usage = `df-memory-exam --state-dir DIR [--corpus PATH] [--failures PATH]
df-memory-exam --gate-canon --canon-root DIR --edits JSON [--corpus PATH] [--failures PATH]
Read-only memory health measurement: runs the versioned corpus (plus recorded
past failure cases) through real df-recall against DIR and prints the recall,
precision, MRR, forbid and hard-stop report as JSON. Exit 1 when any hard_stop
case fails. Canon gating measures a byte-exact offline mirror, rolls back on
regression, and promotes only clean canonical edits. Exit 2 on misuse.`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const str = { type: 'string' };
    const { values: v } = parseArgs({ options: { 'state-dir': str, corpus: str, failures: str,
      'gate-canon': { type: 'boolean' }, 'canon-root': str, edits: str, help: { type: 'boolean' } } });
    if (v.help) console.log(usage);
    else if (v['gate-canon']) {
      if (v['state-dir'] || !v['canon-root'] || !v.edits) throw new Error(usage);
      const report = await gateCanonEdit({ canonRoot: v['canon-root'], edits: readEditsInput(v.edits),
        corpusPath: v.corpus ?? DEFAULT_CORPUS_PATH, failuresPath: v.failures });
      console.log(JSON.stringify(report));
      if (report.rolledBack) process.exitCode = 1;
    } else {
      if (!v['state-dir'] || v['canon-root'] || v.edits) throw new Error(usage);
      const corpus = loadMergedExamCorpus(v.corpus ?? DEFAULT_CORPUS_PATH, v.failures);
      const report = await measureRecall({ corpus, paths: { stateDir: v['state-dir'] } });
      console.log(JSON.stringify({ ...report, hardStopFailures: report.hardStopFailures }));
      if (report.hardStopFailures.length) process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
