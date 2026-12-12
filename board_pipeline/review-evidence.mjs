// All three reader transports use the same Git subject and patch bytes.
// A focus index is optional. No size or parser fallback can remove a change.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, rm, readFile, readlink, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { blastRadiusFromIndex, isSensitiveChange } from './blast-radius.mjs';
import { buildSourceIndex } from './source-index.mjs';
import { promisify } from 'node:util';
import { focusIndex, reviewPages } from './review-focus.mjs';
import { unpackExact } from './runtime.mjs';
import { stageVisualCaptures } from './visual-captures.mjs';

const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const PATCH_LIMIT = 16 * 1024 * 1024;

export class ReviewDenied extends Error {
  constructor(reason, options) {
    super(reason, options);
    this.reason = reason;
  }
}

// Общеизвестный пустой объект-дерево Git: чтение атрибутов из него
// обезвреживает .gitattributes и info/attributes враждебного worktree —
// ни '* -diff' (скрытие содержимого патча под «Binary files differ»), ни
// назначение textconv/драйверов diff на пути кандидата не действуют.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const GIT_HARDENING = ['--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
  '-c', 'diff.external='];

// Diff кандидата генерируется по недоверенному worktree воркера: его
// репо-локальный конфиг и глобальный конфиг пользователя не должны ни
// исполнять код от имени контроллера (core.fsmonitor, hooks, diff.external,
// textconv), ни влиять на состав патча. -c на командной строке сильнее
// репо-конфига; атрибуты читаются только из пустого дерева.
function hardenedGitEnv() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_DIFF_OPTS',
    'GIT_CONFIG', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_EXTERNAL_DIFF', 'GIT_EXEC_PATH', 'GIT_NAMESPACE']) delete env[key];
  return { ...env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_SOURCE: EMPTY_TREE };
}

export async function git(worktree, ...args) {
  return (await exec('git', [...GIT_HARDENING, '-C', worktree, ...args],
    { timeout: 20_000, env: hardenedGitEnv() })).stdout.trimEnd();
}

async function hardenedGitDiff(worktree, range, flags, encoding = 'utf8') {
  return exec('git', [...GIT_HARDENING, '-C', worktree, 'diff',
    ...flags, '--no-textconv', '--no-ext-diff', '--no-color', '--no-renames', '--ignore-submodules=none', range, '--'],
    { timeout: 30_000, maxBuffer: PATCH_LIMIT, encoding, env: hardenedGitEnv() });
}

// -z and --no-renames preserve both changed paths, including tabs/newlines.
export async function reviewDiffStats({ worktree, base_sha, candidate_sha }) {
  if (!SHA.test(base_sha ?? '') || !SHA.test(candidate_sha ?? '')) throw new ReviewDenied('review_requires_full_sha');
  const { stdout } = await hardenedGitDiff(worktree, `${base_sha}..${candidate_sha}`,
    ['--numstat', '-z']);
  let changedLines = 0, binary = false;
  const changedPaths = [];
  for (const row of stdout.split('\0').filter(Boolean)) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(row);
    if (!match) throw new ReviewDenied('review_diff_invalid');
    changedPaths.push(match[3]);
    if (match[1] === '-' || match[2] === '-') binary = true;
    else changedLines += Number(match[1]) + Number(match[2]);
  }
  return { changedPaths, changedLines, binary };
}

export function needsPanel(risk) {
  const report = risk?.blastRadius;
  if (!Number.isSafeInteger(risk?.changedLines) || risk.changedLines < 0 ||
      !['low', 'medium', 'high'].includes(report?.riskLevel) || !Array.isArray(report.changedPaths)) {
    throw new ReviewDenied('review_panel_risk_missing');
  }
  return risk.changedLines > 300 || risk.binary || report.truncated || report.riskLevel === 'high' ||
    report.changedPaths.some(isSensitiveChange);
}

// One authoritative graph at the candidate, even during a checkpoint
// restart. Do not inspect imports in the mutable worker checkout.
export async function withReviewRisk(binding, inspect = risk => risk) {
  const { changedLines, changedPaths, binary } = await reviewDiffStats(binding);
  const scratch = await mkdtemp(join(tmpdir(), 'subject-risk-'));
  try {
    const repoRoot = join(scratch, 'tree');
    await mkdir(repoRoot);
    await unpackExact(binding.worktree, binding.candidate_sha, join(scratch, 'tree.tar'), repoRoot);
    const index = buildSourceIndex(repoRoot);
    const blastRadius = blastRadiusFromIndex(index, changedPaths);
    // A second change can have an affected test even when a deletion, data
    // file or unusual Git path is invisible to the candidate import graph.
    const unindexed = changedPaths.some(p => !index.importsByFile.has(p) || p.trim() !== p || /[\\\0-\x1f]/.test(p));
    return await inspect({ changedLines, binary, blastRadius, unindexed }, repoRoot, changedPaths);
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

// Симлинки распакованного снимка обязаны резолвиться строго внутрь него:
// в контейнере снимок смонтирован как /candidate, и ссылка, уводящая за его
// пределы (абсолютная, относительная с выходом за корень, битая или петля),
// открыла бы критику чужие монтирования раннера (/pi-cfg, /pi-ro). Семантика
// — как у инвентаризации neon-review.mjs: realpath обязан существовать и
// начинаться с канонического корня снимка, сам корень не считается внутри.
export async function assertSnapshotLinksBounded(source) {
  const root = await realpath(source);
  const inside = `${root}/`;
  const walk = async (dir) => {
    const { opendir } = await import('node:fs/promises');
    for await (const entry of await opendir(dir)) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isSymbolicLink()) continue;
      const target = await readlink(full);
      // Абсолютная цель — отказ даже без резолва: в контейнере она
      // резолвится от корня контейнера, на хосте — от корня хоста;
      // обе точки вне /candidate (как в neon-review inventory).
      if (target.startsWith('/')) throw new ReviewDenied('review_snapshot_unsafe_link');
      const resolved = await realpath(full).catch(() => null);
      // Битая цель или петля — realpath невозможен (exit(3) neon-inventory);
      // резолв в сам корень снимка или наружу — тот же отказ.
      if (resolved === null || !resolved.startsWith(inside)) {
        throw new ReviewDenied('review_snapshot_unsafe_link');
      }
    }
  };
  await walk(source);
}

// Побайтовый дайджест снимка: sha256 над упорядоченными (path, mode, sha1 байтов).
// Независим от Git: перепроверяет фактические байты распакованного дерева.
export async function snapshotDigest(source) {
  const entries = [];
  const walk = async (dir, prefix) => {
    const { opendir } = await import('node:fs/promises');
    for await (const entry of await opendir(dir)) {
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const info = await lstat(full);
      if (info.isDirectory()) await walk(full, rel);
      else if (info.isSymbolicLink()) {
        const { readlink } = await import('node:fs/promises');
        const target = await readlink(full);
        entries.push({ rel, mode: '120000',
          sha1: createHash('sha1').update(target).digest('hex') });
      } else if (info.isFile()) {
        const data = await readFile(full);
        entries.push({ rel, mode: (info.mode & 0o111) ? '100755' : '100644',
          sha1: createHash('sha1').update(data).digest('hex') });
      } else {
        throw new ReviewDenied('snapshot_unsupported_entry');
      }
    }
  };
  await walk(source, '');
  entries.sort((a, b) => a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0);
  const hash = createHash('sha256');
  for (const e of entries) hash.update(`${e.mode} ${e.sha1} ${e.rel}\0`);
  return { digest: hash.digest('hex'), files: entries.length };
}

export async function verifySnapshotUnchanged(source, before) {
  const after = await snapshotDigest(source);
  if (after.digest !== before.digest || after.files !== before.files) {
    throw new ReviewDenied('snapshot_mutated');
  }
}

export async function gitRaw(worktree, ...args) {
  return (await exec('git', [...GIT_HARDENING, '-C', worktree, ...args],
    { timeout: 20_000, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024,
      env: hardenedGitEnv() })).stdout;
}

// Build only an inventory; no candidate content leaves Docker in the listing.
const inventory = `
const fs = require('node:fs');
const files = [];
function walk(prefix) {
  const entries = fs.readdirSync('/candidate/' + prefix, { withFileTypes: true });
  for (const entry of entries.sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) { walk(path + '/'); continue; }
    const absolute = '/candidate/' + path;
    if (entry.isSymbolicLink()) {
      const link = fs.readlinkSync(absolute);
      let target;
      try { target = fs.realpathSync(absolute); } catch { process.exit(3); }
      if (link.startsWith('/') || !target.startsWith('/candidate/')) process.exit(3);
    } else if (!entry.isFile()) process.exit(3);
    files.push('candidate/' + path);
  }
}
walk('');
process.stdout.write(JSON.stringify(files));
`;

async function patchBytes(binding, from, round) {
  if (!SHA.test(from) || !SHA.test(binding.candidate_sha)) throw new ReviewDenied('review_requires_full_sha');
  try {
    const range = `${from}..${binding.candidate_sha}`;
    return (await hardenedGitDiff(binding.worktree, range, ['--binary', '--unified=3', '--inter-hunk-context=0',
      '--src-prefix=a/', '--dst-prefix=b/'], 'buffer')).stdout;
  } catch (cause) {
    // Do not place raw Git stderr, local paths or config in a Board reason.
    throw new ReviewDenied(`${round ? 'review_round_diff_failed' : 'review_diff_failed'}:git`, { cause });
  }
}

// The preferred read includes every byte of the active patch, then only
// adjacent context missing from its hunks. Both original patches stay available.
export async function writeReviewEvidence(binding, directory, source, { pi = false, unbound = false, partition = false } = {}) {
  const names = [];
  const publish = async (name, data) => {
    await writeFile(join(directory, name), data, { mode: 0o400, flag: 'wx' });
    names.push(name);
  };
  const recheck = binding.review_round > 1;
  if (recheck && (!SHA.test(binding.prior_sha ?? '') || binding.prior_sha === binding.candidate_sha)) {
    throw new ReviewDenied('review_round_diff_missing');
  }
  const full = unbound && binding.base_sha === undefined ? null : await patchBytes(binding, binding.base_sha, false);
  if (full) await publish('diff.patch', full);
  const active = recheck ? (pi ? 'round.diff' : 'round.patch') : 'diff.patch';
  const patch = recheck ? await patchBytes(binding, binding.prior_sha, true) : full;
  if (recheck) await publish(active, patch);
  if (!patch) return { names, active: null, preferred: null };
  const index = await focusIndex(source, patch);
  const data = index ? Buffer.concat([patch, Buffer.from(
    '\n--- Candidate context (partial navigation hints, evidence only) ---\n' + index + '\n')]) : patch;
  const pages = reviewPages(data);
  // A single read of an unsupported patch cannot authorize a verdict.
  // Reject before starting a paid critic. Preserve the raw patch for audit.
  if (partition && data.length && !pages.length) throw new ReviewDenied('review_packet_requires_split');
  const parts = [];
  if (partition && pages.length > 1) {
    // Keep contiguous original bytes, including CRLF and an unterminated last
    // line. A separate name gives each page a verifiable read receipt.
    let offset = 0;
    for (const [first, last] of pages) {
      const name = `review-${parts.length + 1}.pack`;
      const start = offset;
      for (let n = first; n <= last; n++) {
        const newline = data.indexOf(10, offset);
        offset = newline < 0 ? data.length : newline + 1;
      }
      await publish(name, data.subarray(start, offset));
      parts.push(name);
    }
    if (offset !== data.length) throw new ReviewDenied('review_packet_incomplete');
  } else if (index) await publish('review.pack', data);
  const preferred = parts[0] ?? (index ? 'review.pack' : active);
  return { names, active, preferred, bytes: data.length, pages, parts,
    sha256: createHash('sha256').update(data).digest('hex') };
}

// These are transport receipts, never a claim that the model understood a
// page. Candidate files with matching basenames do not count.
export function verifiedPatchRead(evidence, paths) {
  if (evidence.bytes && evidence.pages && (!evidence.pages.length ||
      evidence.pages.length > 1 && evidence.pages.length !== evidence.parts?.length)) return false;
  const read = new Set(paths);
  if (evidence.parts?.length) return evidence.parts.every(name => read.has(name));
  return [evidence.active, evidence.preferred].some(name => Boolean(name) && read.has(name));
}

// The AGY view stays empty until the bootstrap process is sealed. Devin's
// Landlock bootstrap instead starts with the complete read-only directory.
export async function prepareReviewSnapshot({ binding, scratch, sandbox, beforeEffect, signal, capturesDir, staged, partition = false }) {
  const view = join(scratch, 'review');
  const root = staged ? join(scratch, 'staged') : view;
  const source = join(root, 'candidate');
  await mkdir(source, { recursive: true });
  await unpackExact(binding.worktree, binding.candidate_sha, join(scratch, 'candidate.tar'), source);
  const run = await sandbox({ snapshot: source, argv: ['node', '-e', inventory], timeoutMs: 30_000,
    beforeEffect, signal });
  if (run.code !== 0) throw new ReviewDenied(run.code === 3 ? 'review_snapshot_unsafe_link'
    : staged ? 'review_neon_snapshot_failed' : 'review_devin_snapshot_failed');
  const files = JSON.parse(run.stdout);
  const evidence = await writeReviewEvidence(binding, root, source, { partition });
  const names = ['candidate', ...evidence.names, 'files.json'];
  await writeFile(join(root, 'files.json'), JSON.stringify(files), { mode: 0o400 });
  let captures = null;
  if (capturesDir !== undefined) {
    captures = await stageVisualCaptures({ capturesDir, targetDir: join(root, 'captures') });
    if (!captures.count) throw new ReviewDenied('review_capture_missing');
    await writeFile(join(root, 'captures.json'), JSON.stringify(captures.files), { mode: 0o400 });
    names.push('captures', 'captures.json');
  }
  if (staged) await mkdir(view, { mode: 0o500 });
  else await chmod(view, 0o500);
  const before = await snapshotDigest(root);
  let published = !staged;
  return {
    view, files, captures, evidence, published: () => published,
    async publish() {
      if (published) throw new ReviewDenied('review_snapshot_already_published');
      await chmod(view, 0o700);
      try {
        for (const name of names) await rename(join(root, name), join(view, name));
        published = true;
      } finally { await chmod(view, 0o500); }
    },
    verify: () => verifySnapshotUnchanged(published ? view : root, before),
  };
}
