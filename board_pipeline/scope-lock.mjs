import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { kernelLock, saveState } from './slot.mjs';
import { planSlotAssignments } from './scope-lock-scheduler.mjs';
import { join } from 'node:path';

// Admission is at the native claim boundary, not the dispatcher's ready hint.
// The private slots registry is already validated and this slot is exclusively
// held by reserveWorktree. flock serializes changes; the reservation itself
// survives controller exit (hc writers can outlive their controller).
export function scopeLockedBoard(board, { registry, slot, repoId, exclusive = false, derivedPaths = [], baseCurrent,
  lookup, workerStoppedEvidence, onExpire, reservationMetadata }) {
  async function transaction(repo, fn) {
    if (typeof repo !== 'string' || !repo.trim()) throw new Error('scope_repo_required');
    const key = createHash('sha256').update(repo.trim().toLowerCase()).digest('hex');
    const path = join(registry, `scope-${key}`);
    const unlock = await kernelLock(`${path}.lock`);
    try {
      let rows;
      try { rows = JSON.parse(await readFile(`${path}.json`, 'utf8')); }
      catch (e) { if (e.code !== 'ENOENT') throw e; rows = []; }
      if (!Array.isArray(rows)) throw new Error('scope_registry_invalid');
      return await fn(rows, next => saveState(`${path}.json`, next));
    } finally { await unlock(); }
  }
  const conflict = () => Object.assign(new Error('scope_claim_conflict'), { code: 'claim_conflict' });
  async function admit(task, claim, additions = []) {
    return transaction(task.repoId, async (rows, save) => {
      if (typeof lookup === 'function' || typeof workerStoppedEvidence === 'function') {
        const kept = [];
        const expired = [];
        for (const row of rows) {
          if (row.taskId === task.taskId) { kept.push(row); continue; }
          let proved = false;
          try {
            const looked = typeof lookup === 'function' ? await lookup(row.taskId) : null;
            // Board spellings differ by writer locale; both canceled and
            // cancelled are the same terminal state for pruning.
            const state = looked?.state === 'canceled' ? 'cancelled' : looked?.state;
            const terminal = ['cancelled', 'completed', 'done', 'blocked'].includes(state) &&
              (row.epoch === undefined || looked?.epoch === row.epoch);
            proved = terminal && typeof workerStoppedEvidence === 'function' &&
              await workerStoppedEvidence(row, async () => {
                // A missing HC terminal is weaker than a stopped receipt.
                // Re-read the exact owner and epoch under this same lock.
                const owner = await lookup(row.taskId);
                return (owner?.state === 'canceled' || owner?.state === 'completed') &&
                  (row.epoch === undefined || row.epoch === owner.epoch);
              }) === true;
          } catch {
            proved = false;
          }
          (proved ? expired : kept).push(row);
        }
        if (expired.length) {
          rows = kept;
          // Pruning is durable before the notification; an event never proves
          // expiry by itself and never kills a writer.
          await save(rows);
          for (const row of expired) {
            try { await onExpire?.(row); } catch { /* expiry remains durable */ }
          }
        }
      }
      const own = rows.find(row => row.slot === slot);
      if (own && (own.taskId !== task.taskId || (own.originalAllowedPaths ?? own.allowedPaths) !== task.allowedPaths)) throw conflict();
      if (task.allowedPaths && (additions.length || own?.originalAllowedPaths)) {
        task = { ...task, originalAllowedPaths: task.allowedPaths, allowedPaths:
          [...new Set([...(own?.allowedPaths ?? task.allowedPaths).split(','), ...additions])].join(',') };
      }
      const { assignments } = planSlotAssignments({ slots: [slot],
        activeTasks: rows.filter(r => r !== own), readyTasks: [task] });
      if (!assignments.length || (claim && !own && baseCurrent && !await baseCurrent())) throw conflict();
      const metadata = typeof reservationMetadata === 'function'
        ? await reservationMetadata(task).catch(() => null) : null;
      const extra = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
      const result = await claim?.();
      const claimEpoch = Number.isSafeInteger(result?.epoch) ? result.epoch : undefined;
      // No writer can be spawned until the durable reservation is synced.
      if (!own) await save([...rows, { ...task, ...extra,
        ...(claimEpoch === undefined ? {} : { epoch: claimEpoch }) }]);
      else if (claimEpoch !== undefined || own.allowedPaths !== task.allowedPaths) {
        await save(rows.map(row => row === own ? { ...row, ...task, ...extra,
          ...(claimEpoch !== undefined ? { epoch: claimEpoch } : {}) } : row));
      }
      return result;
    });
  }
  async function taskFor(taskId, repo, paths) {
    if (paths != null && typeof paths !== 'string') throw conflict();
    const repoWide = !paths || (typeof exclusive === 'function' ? await exclusive() : exclusive);
    return { slot, taskId, repoId: repoId ?? repo, allowedPaths: repoWide ? null : [paths, ...derivedPaths].join(',') };
  }
  // nativeBoardPort checks this exact fresh root before calling tasks.claim.
  // There is only one native claim loop per reserved controller slot.
  let fresh;
  const handle = { ...board,
    async thread(...args) {
      const result = await board.thread(...args);
      fresh = result.message;
      return result;
    },
    tasks: { ...board.tasks, async claim(taskId, options) {
      if (fresh?.id !== taskId) throw new Error('scope_claim_snapshot_missing');
      const task = await taskFor(taskId, fresh.labels?.repo_id, fresh.labels?.allowed_paths);
      return admit(task, () => board.tasks.claim(taskId, options)).catch(error => {
        if (error.message === 'Worktree controller is already running') throw conflict();
        throw error;
      });
    } },
  };
  return { handle,
    async resume(record) {
      await admit(await taskFor(record.taskId, record.contract?.repo_id, record.contract?.allowed_paths), null, record.scopeAdditions);
    },
    release: ({ taskId, repoId: repo }) => transaction(repoId ?? repo, async (rows, save) => {
      const next = rows.filter(row => row.slot !== slot || row.taskId !== taskId);
      if (next.length !== rows.length) await save(next);
    }),
  };
}
