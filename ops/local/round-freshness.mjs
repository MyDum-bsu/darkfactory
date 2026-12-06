const count = n => Number.isSafeInteger(n) && n >= 0;

// Always compute age against the consumer's clock, not the file mtime or a
// cached "fresh" boolean from yesterday's security report.
export function roundStatus(receipt, maxAgeMs, nowMs) {
  if (!receipt) return 'missing';
  const age = nowMs - Date.parse(receipt.timestamp);
  if (receipt.schema !== 'df-dispatch-round.v1' || !count(receipt.tick) || !receipt.tick ||
      !count(receipt.checkedSlots) || !receipt.checkedSlots || !count(receipt.activeSlots) ||
      receipt.activeSlots > receipt.checkedSlots || !['ok', 'degraded'].includes(receipt.outcome) ||
      !count(maxAgeMs) || !maxAgeMs || typeof receipt.timestamp !== 'string' || !Number.isFinite(age) || age < 0) return 'invalid';
  if (age > maxAgeMs) return 'stale';
  return receipt.outcome === 'ok' ? 'fresh' : 'degraded';
}
