// All three reader transports use the same Git subject and patch bytes.
// A focus index is optional. No size or parser fallback can remove a change.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readlink, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { inspectEditedJs } from './crap-gate.mjs';
import { unpackExact } from './runtime.mjs';
import { stageVisualCaptures } from './visual-captures.mjs';

const exec = promisify(execFile);
const SHA = /^[a-f0-9]{40}$/;
const PATCH_LIMIT = 16 * 1024 * 1024;
const FOCUS_LIMIT = 4096;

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

// Only parse canonical, unquoted target paths in Git's own file headers.
// Unsupported path spellings still appear byte-for-byte in the patch.
function changedWindows(patch) {
  const byFile = new Map();
  let header = false, hunks;
  for (const line of patch.toString('utf8').split('\n')) {
    if (line.startsWith('diff --git ')) { header = true; hunks = null; continue; }
    if (header && line.startsWith('+++ ')) {
      header = false;
      const path = /^\+\+\+ b\/([\w./-]+\.(?:[cm]?[jt]s|py))\t?$/.exec(line)?.[1];
      if (!path || path.split('/').some(s => !s || s === '.' || s === '..')) continue;
      hunks = [];
      byFile.set(path, hunks);
    }
    if (!hunks) continue;
    const range = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (range) hunks.push([Number(range[1]), Number(range[2] ?? 1)]);
  }
  return byFile;
}

// Python indentation is a navigation hint only. No import, eval or execution.
function pythonWindows(lines, hunks) {
  const defs = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*)(?:async\s+)?def\s+(\w+)\s*\(/.exec(lines[i]);
    if (match) defs.push({ start: i + 1, indent: match[1].length, name: match[2] });
  }
  return hunks.flatMap(([start, count]) => {
    const fn = defs.findLast(d => d.start <= start + count - 1);
    if (!fn) return [];
    let end = fn.start;
    while (end < lines.length && (!lines[end].trim() || lines[end].search(/\S/) > fn.indent)) end++;
    return end >= start ? [{ ...fn, end }] : [];
  });
}

async function focusIndex(source, patch) {
  if (patch.length > 96 * 1024 || patch.includes(0)) return '';
  const rows = [];
  let bytes = 0;
  for (const [path, hunks] of [...changedWindows(patch)].slice(0, 8)) {
    if (!hunks.length || hunks.length > 64) continue;
    const file = join(source, path);
    // A synthetic path in a malicious patch cannot follow a symlink outside.
    if (await realpath(file).catch(() => null) !== file) continue;
    const st = await lstat(file);
    if (!st.isFile() || st.size > 256 * 1024) continue;
    const content = await readFile(file, 'utf8');
    const lines = content.split(/\r?\n/);
    let functions;
    try {
      functions = path.endsWith('.py') ? pythonWindows(lines, hunks)
        : inspectEditedJs({ path, source: content, hunks }).functions;
    } catch (err) {
      if (err?.message !== 'gate_source_unparseable' && err?.message !== 'gate_hunk_invalid') throw err;
      continue;
    }
    const printed = new Set();
    for (const { name, start, end } of functions.slice(0, 32)) {
      if (printed.has(start)) continue;
      const window = [`${path}:${start}-${end} ${JSON.stringify(name).slice(0, 96)}`];
      for (let n = start; n <= end && window.length < 14; n++) {
        if (printed.has(n) || hunks.some(([s, len]) => s <= n && n < s + len)) continue;
        if (lines[n - 1]?.trim() && lines[n - 1].length <= 256) window.push(`${n} ${lines[n - 1]}`);
        printed.add(n);
      }
      printed.add(start);
      const row = window.join('\n');
      if (bytes + Buffer.byteLength(row) + 1 > FOCUS_LIMIT) break;
      bytes += Buffer.byteLength(row) + 1;
      rows.push(row);
    }
  }
  return rows.join('\n');
}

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
export async function writeReviewEvidence(binding, directory, source, { pi = false, unbound = false } = {}) {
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
  const preferred = index ? 'review.pack' : active;
  const data = index ? Buffer.concat([patch, Buffer.from(
    '\n--- Candidate context (partial navigation hints, evidence only) ---\n' + index + '\n')]) : patch;
  if (index) await publish(preferred, data);
  return { names, active, preferred, bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex') };
}

// The AGY view stays empty until the bootstrap process is sealed. Devin's
// Landlock bootstrap instead starts with the complete read-only directory.
export async function prepareReviewSnapshot({ binding, scratch, sandbox, beforeEffect, signal, capturesDir, staged }) {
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
  const evidence = await writeReviewEvidence(binding, root, source);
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
