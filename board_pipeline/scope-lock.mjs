import { scopeLockedBoard as reserveScopes } from './daemon.mjs';

// Keep the registry transaction, epoch fence and durable expiry in one place.
// The ordinary stopped-receipt path doesn't need another Board read. When hc
// absence would be the only proof, recheck the exact owner state under the lock.
export function scopeLockedBoard(board, { lookup, workerStoppedEvidence, ...options }) {
  return reserveScopes(board, { ...options, lookup,
    workerStoppedEvidence: (row) => workerStoppedEvidence(row, async () => {
      const owner = await lookup(row.taskId);
      return (owner?.state === 'canceled' || owner?.state === 'completed') &&
        (row.epoch === undefined || row.epoch === owner.epoch);
    }),
  });
}
