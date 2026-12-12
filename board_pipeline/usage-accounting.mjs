// Raw provider counters stay in their original units. Only combinations
// backed by an explicit adapter convention can produce a logical input.
export const token = value => Number.isFinite(value) && value >= 0 ? value : null;
export const sumTokens = (a, b) => a == null && b == null ? null : (a ?? 0) + (b ?? 0);
export const hasUsageCounts = usage => [usage?.input, usage?.output, usage?.cached].some(v => token(v) !== null);
export const PREPARED_KINDS = ['lead', 'worker', 'fresh_rework', 'feedback', 'critic', 'arbiter'];

function basisOf(source) {
  if (['devin_export', 'devin_session_export'].includes(source)) return 'inclusive';
  if (['pi_stream', 'pi_session_jsonl'].includes(source)) return 'separate';
  return 'unknown';
}

function group(groups, role, source, spec) {
  const provider = spec?.provider ?? null;
  const model = spec?.model ?? null;
  const key = JSON.stringify([role, source, provider, model]);
  if (!groups.has(key)) groups.set(key, { role, source, provider, model, basis: basisOf(source),
    samples: 0, missing: 0, input: null, output: null, cached: null, cache_write: null, elapsed_ms: null });
  return groups.get(key);
}

function logicalInput(row) {
  if (row.missing || row.input === null || row.basis === 'unknown') return null;
  if (row.basis === 'inclusive') return row.cached > row.input ? null : row.input;
  return row.cached === null ? null : row.input + row.cached + (row.cache_write ?? 0);
}

function merge(row, next) {
  const prior = row.samples;
  row.samples += next.samples;
  row.missing += next.missing;
  for (const key of ['input', 'output', 'cached', 'cache_write', 'elapsed_ms']) {
    row[key] = sumTokens(row[key], next[key]);
  }
  // Once an invocation is incomplete, a later large sample cannot make a
  // missing counter or an impossible inclusive ratio disappear in the sum.
  if ((!prior || row.logical_input !== null) && next.logical_input !== null) {
    row.logical_input = logicalInput(row);
  } else row.logical_input = null;
  if (next.output === null || next.incomplete_output) row.incomplete_output = true;
  if (next.cached === null || next.incomplete_cache) row.incomplete_cache = true;
}

export function addSample(groups, role, spec, source, usage, ms) {
  const row = group(groups, role, source, spec);
  // Pi session receipts historically include writes in cached. Pi stream
  // receipts have always kept them separate. Normalize exactly once.
  const read = source === 'pi_session_jsonl' && usage?.cached != null
    ? usage.cached - (usage.cacheWrite ?? 0) : usage?.cached;
  const next = { basis: row.basis, samples: 1, missing: hasUsageCounts(usage) ? 0 : 1, elapsed_ms: token(ms),
    input: token(usage?.input), output: token(usage?.output), cached: token(read), cache_write: token(usage?.cacheWrite) };
  merge(row, { ...next, logical_input: logicalInput(next) });
}

// Feed the same merge rule from persisted rows. Legacy role totals remain
// available, but a v1 source label may describe only the primary seat.
export function addAccounting(bucket, entry, roles) {
  for (const kind of PREPARED_KINDS) {
    const value = entry.prepared?.[kind];
    if (token(value?.count) === null || token(value?.bytes) === null) continue;
    const dest = bucket.prepared[kind] ??= { count: 0, bytes: 0 };
    dest.count += value.count;
    dest.bytes += value.bytes;
  }
  const sources = Array.isArray(entry.usage_by_source) ? entry.usage_by_source : [];
  for (const s of sources) {
    if (!roles.includes(s?.role) || !Number.isSafeInteger(s.samples) || s.samples <= 0 ||
        !Number.isSafeInteger(s.missing) || s.missing < 0 || s.missing > s.samples) {
      bucket.cacheIncomplete = true;
      continue;
    }
    const row = group(bucket.groups, s.role, s.source, s);
    const next = { basis: row.basis, samples: s.samples, missing: s.missing, elapsed_ms: token(s.elapsed_ms),
      input: token(s.input), output: token(s.output), cached: token(s.cached), cache_write: token(s.cache_write),
      incomplete_output: s.incomplete_output, incomplete_cache: s.incomplete_cache };
    const logical = logicalInput(next);
    merge(row, { ...next, logical_input: logical === s.logical_input ? logical : null });
  }
  for (const role of roles) {
    const old = entry.tokens?.[role];
    if (!hasUsageCounts(old) || sources.some(s => s?.role === role)) continue;
    // Keep the original adapter-free inclusive format for unlabelled rows.
    if (old.source || token(old.input) === null || token(old.cached) === null || old.cached > old.input) {
      bucket.cacheIncomplete = true;
    } else {
      bucket.legacyInput += old.input;
      bucket.legacyCached += old.cached;
    }
  }
}

export function summarizeAccounting(bucket) {
  const rows = [...bucket.groups.values()];
  const complete = !bucket.cacheIncomplete && rows.every(r => r.logical_input !== null && !r.incomplete_cache);
  const input = rows.reduce((n, r) => n + r.logical_input, bucket.legacyInput);
  const read = rows.reduce((n, r) => n + r.cached, bucket.legacyCached);
  return {
    cache_hit_pct: complete && input > 0 ? read / input * 100 : null,
    ...(rows.length ? { usage_by_source: rows } : {}),
    ...(Object.keys(bucket.prepared).length ? { prepared: bucket.prepared } : {}),
  };
}
