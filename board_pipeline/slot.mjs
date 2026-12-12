import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { constants } from 'node:fs';
import { once } from 'node:events';

const TASK_ID_RE = /^[1-9]\d*$/;
const WORKTREE_CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029]/;

function normalizeBaseWorktree(baseWorktree) {
  if (typeof baseWorktree !== 'string' || WORKTREE_CONTROL_RE.test(baseWorktree) ||
      baseWorktree.trim() !== baseWorktree) {
    throw new Error('worktree_base_invalid');
  }
  const normalized = baseWorktree.replace(/\/+$/, '');
  if (!normalized || normalized.split('/').includes('..')) {
    throw new Error('worktree_base_invalid');
  }
  return normalized;
}

function normalizePositiveTaskId(taskId) {
  const raw = typeof taskId === 'number' && Number.isSafeInteger(taskId)
    ? String(taskId)
    : taskId;
  if (typeof raw !== 'string' || !TASK_ID_RE.test(raw)) {
    throw new Error('task_id_invalid');
  }
  return raw;
}

// Resolve a per-task ephemeral worktree path when concurrent multi-writer
// slots are enabled, failing closed on invalid base paths, task IDs, or options.
export function resolveTaskWorktreePath(baseWorktree, taskId, options = {}) {
  const normalizedBase = normalizeBaseWorktree(baseWorktree);
  const normalizedTaskId = normalizePositiveTaskId(taskId);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('worktree_options_invalid');
  }
  const { concurrent = false } = options;
  if (typeof concurrent !== 'boolean') {
    throw new Error('worktree_options_invalid');
  }
  return concurrent ? `${normalizedBase}-t${normalizedTaskId}` : normalizedBase;
}

export async function syncDir(path) {
  const marker = await open(path, 'r');
  try { await marker.sync(); } finally { await marker.close(); }
}

export async function saveState(path, value) {
  const tmp = `${path}.new`;
  const fd = await open(tmp, 'w', 0o600);
  try { await fd.writeFile(JSON.stringify(value)); await fd.sync(); } finally { await fd.close(); }
  await rename(tmp, path);
  await syncDir(dirname(path));
}

// flock(2) locks the open file description. Pass the descriptor itself,
// never /proc/.../fd/3 (which would open it again). The helper exits as soon
// as it acquires the lock. The controller keeps the same description until
// release or process death. Keep a strong reference even if a caller loses
// its release function, so a GC cycle can never release a live writer lock.
const held = new Set();
export async function kernelLock(path, { wait = false } = {}) {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(path, flags).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return open(path, flags | constants.O_CREAT, 0o600);
  });
  try {
    const file = await handle.stat();
    if (!file.isDirectory() && (!file.isFile() || file.nlink !== 1)) throw new Error('invalid_lock_file');
    const args = ['--exclusive', ...(wait ? [] : ['--nonblock', '--conflict-exit-code', '73']), '3'];
    const child = spawn('flock', args, { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
    const [code] = await once(child, 'exit');
    if (code === 73) throw new Error('Worktree controller is already running');
    if (code !== 0) throw new Error('kernel_lock_failed');
    const current = await lstat(path);
    if (current.dev !== file.dev || current.ino !== file.ino) throw new Error('lock_file_changed');
    held.add(handle);
  } catch (error) {
    await handle.close();
    throw error;
  }
  let closing;
  return () => closing ??= handle.close().finally(() => held.delete(handle));
}

// The durable reservation is independent of the process lock. A dead CLI does not free a writer.
// opts.stateDir/opts.journalDir: when provided, the canonical state directories are
// exclusively locked too (keyed by realpath in the same registry). Two worktrees
// accidentally sharing one state directory cannot overwrite each other's attempt.json
// or kill each other's workers. When both options are omitted the behaviour is
// exactly the historical one (backward compatible).
export async function reserveWorktree(registry, tree, state, opts = {}) {
  await mkdir(registry, { mode: 0o700, recursive: true });
  const info = await lstat(registry);
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077 || await realpath(registry) !== registry) {
    throw new Error('Worktree registry must be private');
  }
  const path = join(registry, createHash('sha256').update(await realpath(tree)).digest('hex'));
  const stateDirs = [];
  for (const dir of [opts.stateDir, opts.journalDir]) {
    if (dir === undefined) continue;
    if (typeof dir !== 'string' || !dir) throw new Error('State directory option must be an absolute path');
    const canonical = await realpath(dir);
    if (!stateDirs.includes(canonical)) stateDirs.push(canonical);
  }
  // Deterministic acquisition order: worktree lock first, then canonical state
  // directories in sorted order — concurrent reservations cannot interleave.
  stateDirs.sort();
  const release = await kernelLock(`${path}.lock`);
  const stateReleases = [];
  const releaseAll = async () => {
    for (const unlock of stateReleases.splice(0).reverse()) await unlock();
    await release();
  };
  try {
    for (const dir of stateDirs) {
      const key = createHash('sha256').update(dir).digest('hex');
      try {
        stateReleases.push(await kernelLock(join(registry, `state-${key}.lock`)));
      } catch (cause) {
        throw new Error(`State directory is already locked by another writer: ${dir}`, { cause });
      }
    }
    const identity = await lstat(state);
    const reservation = { state, device: identity.dev, inode: identity.ino };
    let old;
    try { old = JSON.parse(await readFile(`${path}.json`, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // GUARD:SingleLiveWriter — бронь прежнего писателя держится до подтверждения
    // отсутствия живого писателя, а не до истечения аренды.
    if (!opts.allowTakeoverWithLiveWriter &&
        old && (old.state !== state || old.device !== identity.dev || old.inode !== identity.ino)) {
      throw new Error('Prior writer is still reserved; reconcile before reusing this worktree');
    }
    if (!old) await saveState(`${path}.json`, reservation);
    return releaseAll;
  } catch (error) {
    await releaseAll();
    throw error;
  }
}
