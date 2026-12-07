// Deterministic fail-closed preflight engine (DF-REL-01).
// Runs checks in strict order:
//   1. disk_floor         -> preflight_disk_low
//   2. branch_sync        -> preflight_branch_drift
//   3. provider_health    -> preflight_provider_unavailable (or selectedFallbackSeats)
//   4. base_l1_baseline   -> preflight_base_broken (when baseCheckEnabled === true)

import { statfs } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { inspectWorktreesAndBranches } from './branch-drift.mjs';

const GIB = 1024n ** 3n;
const SAFE_REF_RE = /^[A-Za-z0-9._/@^~-]+$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidPathString(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

function isValidGitRef(value) {
  return typeof value === 'string' && value.length > 0 && !value.startsWith('-') &&
    SAFE_REF_RE.test(value) && !value.includes('..');
}

function isValidSeatId(value) {
  return typeof value === 'string' && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}

function elapsedMs(start) {
  return Math.max(0, Math.round((performance.now() - start) * 100) / 100);
}

function errorMessage(err) {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'unknown_error');
}

async function defaultDiskProbe({ worktree }) {
  if (!isValidPathString(worktree)) {
    throw new Error('worktree path is required for disk_floor probe');
  }
  const stat = await statfs(worktree, { bigint: true });
  return { bavail: stat.bavail, bsize: stat.bsize };
}

async function defaultBranchSyncProbe({ worktree, baseSha, policy }) {
  if (!isValidPathString(worktree)) {
    throw new Error('worktree path is required for branch_sync probe');
  }
  if (baseSha !== undefined && !isValidGitRef(baseSha)) {
    const err = new Error('baseSha must be a valid git ref');
    err.code = 'preflight_invalid_input';
    throw err;
  }
  const baseRef = baseSha !== undefined ? baseSha : 'HEAD';
  const touchPaths = Array.isArray(policy?.touchPaths) ? policy.touchPaths : [];
  return inspectWorktreesAndBranches({ repoDir: worktree, baseRef, touchPaths });
}

function parseFreeGiB(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw >= 0 ? raw : null;
  }
  if (!isPlainObject(raw)) return null;
  if (raw.freeGiB !== undefined) {
    return typeof raw.freeGiB === 'number' && Number.isFinite(raw.freeGiB) && raw.freeGiB >= 0
      ? raw.freeGiB
      : null;
  }
  if (raw.availableGiB !== undefined) {
    return typeof raw.availableGiB === 'number' && Number.isFinite(raw.availableGiB) && raw.availableGiB >= 0
      ? raw.availableGiB
      : null;
  }
  if (typeof raw.bavail === 'bigint' && typeof raw.bsize === 'bigint' && raw.bavail >= 0n && raw.bsize > 0n) {
    const bytes = raw.bavail * raw.bsize;
    return Number((bytes * 100n) / GIB) / 100;
  }
  return undefined;
}

function isSeatHealthy(entry) {
  if (typeof entry === 'boolean') return entry;
  if (!isPlainObject(entry)) return false;
  if (entry.ok === true || entry.healthy === true) return true;
  if (entry.status === 'ok' || entry.status === 'healthy') return true;
  return false;
}

function uniqueValidSeats(list) {
  const out = [];
  const seen = new Set();
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const seat = typeof item === 'string' ? item.trim() : null;
    if (seat && isValidSeatId(seat) && !seen.has(seat)) {
      seen.add(seat);
      out.push(seat);
    }
  }
  return out;
}

function policyFallbackList(policy) {
  if (!isPlainObject(policy)) return null;
  const raw = policy.fallbackSeats ?? policy.fallbacks ?? null;
  if (!Array.isArray(raw)) return null;
  return uniqueValidSeats(raw);
}

function policyPrimaryList(policy) {
  if (!isPlainObject(policy)) return [];
  if (Array.isArray(policy.primarySeats)) return uniqueValidSeats(policy.primarySeats);
  if (Array.isArray(policy.seats)) return uniqueValidSeats(policy.seats);
  if (isValidSeatId(policy.primarySeat)) return [policy.primarySeat.trim()];
  if (isValidSeatId(policy.seat)) return [policy.seat.trim()];
  return [];
}

function filterByPolicyFallbacks(candidates, allowedFallbacks) {
  if (allowedFallbacks === null) return candidates;
  const allowed = new Set(allowedFallbacks);
  return candidates.filter(seat => allowed.has(seat));
}

function evaluateProviderResult(res, policy) {
  if (!isPlainObject(res)) {
    return { ok: false, selectedFallbackSeats: [], detail: 'malformed providerProbe response' };
  }

  const allowedFallbacks = policyFallbackList(policy);

  if (res.ok === true) {
    const explicit = uniqueValidSeats(
      res.selectedFallbackSeats ?? (res.usedFallback === true ? res.fallbackSeats : []),
    );
    const filtered = filterByPolicyFallbacks(explicit, allowedFallbacks);
    return { ok: true, selectedFallbackSeats: filtered, detail: res.detail ?? null };
  }

  // Build seat health lookup from providers map or seats array when available.
  const healthMap = new Map();
  if (isPlainObject(res.providers)) {
    for (const [seat, status] of Object.entries(res.providers)) {
      if (isValidSeatId(seat)) healthMap.set(seat.trim(), isSeatHealthy(status));
    }
  }
  if (Array.isArray(res.seats)) {
    for (const item of res.seats) {
      if (!isPlainObject(item)) continue;
      const id = item.seat ?? item.id ?? item.name;
      if (isValidSeatId(id)) healthMap.set(id.trim(), isSeatHealthy(item));
    }
  }

  // If probe omitted `ok` but supplied healthMap, inspect primary seats first.
  if (res.ok === undefined && healthMap.size > 0) {
    const primaries = policyPrimaryList(policy);
    if (primaries.length > 0 && primaries.every(seat => healthMap.get(seat) === true)) {
      return { ok: true, selectedFallbackSeats: [], detail: null };
    }
    if (primaries.length === 0 && [...healthMap.values()].every(Boolean)) {
      return { ok: true, selectedFallbackSeats: [], detail: null };
    }
  }

  // Primary is unhealthy or degraded: resolve healthy fallback seats strictly.
  const candidates = [];
  if (Array.isArray(res.selectedFallbackSeats)) {
    candidates.push(...uniqueValidSeats(res.selectedFallbackSeats));
  }
  if (Array.isArray(res.healthyFallbackSeats)) {
    candidates.push(...uniqueValidSeats(res.healthyFallbackSeats));
  }
  if (Array.isArray(res.availableFallbackSeats)) {
    candidates.push(...uniqueValidSeats(res.availableFallbackSeats));
  }
  if (Array.isArray(res.fallbackSeats)) {
    for (const entry of res.fallbackSeats) {
      if (typeof entry === 'string' && isValidSeatId(entry)) {
        if (healthMap.size === 0 || healthMap.get(entry.trim()) === true) {
          candidates.push(entry.trim());
        }
      } else if (isPlainObject(entry) && isSeatHealthy(entry)) {
        const id = entry.seat ?? entry.id ?? entry.name;
        if (isValidSeatId(id)) candidates.push(id.trim());
      }
    }
  }
  if (healthMap.size > 0 && allowedFallbacks !== null) {
    for (const seat of allowedFallbacks) {
      if (healthMap.get(seat) === true) candidates.push(seat);
    }
  }

  const deduped = uniqueValidSeats(candidates);
  const selected = filterByPolicyFallbacks(deduped, allowedFallbacks);

  if (selected.length > 0 && res.fallbackOk !== false) {
    return {
      ok: true,
      selectedFallbackSeats: selected,
      detail: res.reason ?? res.detail ?? 'fallback_seats_selected',
    };
  }

  return {
    ok: false,
    selectedFallbackSeats: [],
    detail: typeof res.detail === 'string' && res.detail
      ? res.detail
      : typeof res.reason === 'string' && res.reason
        ? res.reason
        : 'primary provider unavailable and no healthy policy fallback seat',
  };
}

export async function runPreflight({
  worktree,
  baseSha,
  policy = null,
  checkRunner,
  providerProbe,
  diskProbe,
  branchSyncProbe,
  minFreeGiB = 8,
  baseCheckEnabled = false,
} = {}) {
  const startedAt = performance.now();
  const checks = [];
  let selectedFallbackSeats = [];

  const fail = (errorCode, detail) => ({
    ok: false,
    durationMs: elapsedMs(startedAt),
    checks,
    selectedFallbackSeats,
    errorCode,
    detail,
  });

  if (worktree !== undefined && !isValidPathString(worktree)) {
    return fail('preflight_invalid_input', 'worktree must be a non-empty path without NUL bytes');
  }
  if (baseSha !== undefined && !isValidGitRef(baseSha)) {
    return fail('preflight_invalid_input', 'baseSha must be a valid git ref');
  }
  if (typeof baseCheckEnabled !== 'boolean') {
    return fail('preflight_invalid_input', 'baseCheckEnabled must be a boolean');
  }
  if (typeof minFreeGiB !== 'number' || !Number.isFinite(minFreeGiB) || minFreeGiB <= 0) {
    return fail('preflight_disk_low', 'minFreeGiB must be a positive finite number');
  }

  // 1. disk_floor
  {
    const stepStart = performance.now();
    if (diskProbe !== undefined && typeof diskProbe !== 'function') {
      const detail = 'diskProbe must be a function';
      checks.push({ name: 'disk_floor', ok: false, durationMs: elapsedMs(stepStart), minFreeGiB, detail });
      return fail('preflight_disk_low', detail);
    }
    const probe = diskProbe ?? defaultDiskProbe;
    try {
      const raw = await probe({ worktree, minFreeGiB });
      const freeGiB = parseFreeGiB(raw);
      const explicitFail = isPlainObject(raw) && raw.ok === false;
      const explicitOkOnly = freeGiB === undefined && isPlainObject(raw) && raw.ok === true;
      const passed = !explicitFail && (explicitOkOnly || (typeof freeGiB === 'number' && freeGiB >= minFreeGiB));

      if (!passed) {
        const detail = typeof freeGiB === 'number'
          ? `free disk ${freeGiB} GiB is below floor ${minFreeGiB} GiB`
          : (isPlainObject(raw) && typeof raw.detail === 'string' && raw.detail)
            ? raw.detail
            : 'disk_floor probe returned invalid or failing measurement';
        checks.push({
          name: 'disk_floor',
          ok: false,
          durationMs: elapsedMs(stepStart),
          minFreeGiB,
          ...(typeof freeGiB === 'number' ? { freeGiB } : {}),
          detail,
        });
        return fail('preflight_disk_low', detail);
      }

      checks.push({
        name: 'disk_floor',
        ok: true,
        durationMs: elapsedMs(stepStart),
        minFreeGiB,
        ...(typeof freeGiB === 'number' ? { freeGiB } : {}),
      });
    } catch (err) {
      const detail = `disk_floor probe error: ${errorMessage(err)}`;
      checks.push({ name: 'disk_floor', ok: false, durationMs: elapsedMs(stepStart), minFreeGiB, detail });
      return fail('preflight_disk_low', detail);
    }
  }

  // 2. branch_sync
  {
    const stepStart = performance.now();
    if (branchSyncProbe !== undefined && typeof branchSyncProbe !== 'function') {
      const detail = 'branchSyncProbe must be a function';
      checks.push({ name: 'branch_sync', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail('preflight_branch_drift', detail);
    }
    const probe = branchSyncProbe ?? defaultBranchSyncProbe;
    try {
      const raw = await probe({ worktree, baseSha, policy });
      const hasExplicitOk = isPlainObject(raw) &&
        (raw.ok === true || raw.inSync === true || raw.driftDetected === false);
      const hasDriftIndicator = !isPlainObject(raw) ||
        raw.ok === false ||
        raw.inSync === false ||
        raw.driftDetected === true ||
        raw.drifted === true ||
        (Array.isArray(raw.unmergedBranches) && raw.unmergedBranches.length > 0) ||
        (Array.isArray(raw.dirtyWorktrees) && raw.dirtyWorktrees.length > 0) ||
        (typeof raw.behind === 'number' && raw.behind > 0);

      if (!hasExplicitOk || hasDriftIndicator) {
        const detail = (isPlainObject(raw) && typeof raw.detail === 'string' && raw.detail)
          ? raw.detail
          : (isPlainObject(raw) && typeof raw.summary === 'string' && raw.summary)
            ? raw.summary
            : 'branch drift or dirty worktree detected';
        checks.push({ name: 'branch_sync', ok: false, durationMs: elapsedMs(stepStart), detail });
        return fail('preflight_branch_drift', detail);
      }

      checks.push({ name: 'branch_sync', ok: true, durationMs: elapsedMs(stepStart) });
    } catch (err) {
      const code = err?.code === 'preflight_invalid_input'
        ? 'preflight_invalid_input'
        : 'preflight_branch_drift';
      const detail = code === 'preflight_invalid_input'
        ? errorMessage(err)
        : `branch_sync probe error: ${errorMessage(err)}`;
      checks.push({ name: 'branch_sync', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail(code, detail);
    }
  }

  // 3. provider_health
  {
    const stepStart = performance.now();
    if (typeof providerProbe !== 'function') {
      const detail = 'providerProbe is required';
      checks.push({ name: 'provider_health', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail('preflight_provider_unavailable', detail);
    }
    try {
      const raw = await providerProbe({ worktree, baseSha, policy });
      const verdict = evaluateProviderResult(raw, policy);
      if (!verdict.ok) {
        checks.push({
          name: 'provider_health',
          ok: false,
          durationMs: elapsedMs(stepStart),
          detail: verdict.detail,
        });
        return fail('preflight_provider_unavailable', verdict.detail);
      }
      selectedFallbackSeats = verdict.selectedFallbackSeats;
      checks.push({
        name: 'provider_health',
        ok: true,
        durationMs: elapsedMs(stepStart),
        fallbackUsed: selectedFallbackSeats.length > 0,
        selectedFallbackSeats,
        ...(verdict.detail ? { detail: verdict.detail } : {}),
      });
    } catch (err) {
      const detail = `provider_health probe error: ${errorMessage(err)}`;
      checks.push({ name: 'provider_health', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail('preflight_provider_unavailable', detail);
    }
  }

  // 4. base_l1_baseline
  if (!baseCheckEnabled) {
    checks.push({ name: 'base_l1_baseline', ok: true, skipped: true, durationMs: 0 });
  } else {
    const stepStart = performance.now();
    if (typeof checkRunner !== 'function') {
      const detail = 'checkRunner is required when baseCheckEnabled is true';
      checks.push({ name: 'base_l1_baseline', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail('preflight_base_broken', detail);
    }
    if (!isValidGitRef(baseSha)) {
      const detail = 'valid baseSha is required when baseCheckEnabled is true';
      checks.push({ name: 'base_l1_baseline', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail('preflight_base_broken', detail);
    }
    try {
      const raw = await checkRunner({ worktree, baseSha, policy });
      const ok = isPlainObject(raw) && raw.ok === true &&
        (raw.exitCode === undefined || raw.exitCode === 0);
      if (!ok) {
        const detail = (isPlainObject(raw) && typeof raw.detail === 'string' && raw.detail)
          ? raw.detail
          : 'base_l1_baseline check failed';
        checks.push({ name: 'base_l1_baseline', ok: false, durationMs: elapsedMs(stepStart), detail });
        return fail('preflight_base_broken', detail);
      }
      checks.push({ name: 'base_l1_baseline', ok: true, durationMs: elapsedMs(stepStart) });
    } catch (err) {
      const detail = `base_l1_baseline error: ${errorMessage(err)}`;
      checks.push({ name: 'base_l1_baseline', ok: false, durationMs: elapsedMs(stepStart), detail });
      return fail('preflight_base_broken', detail);
    }
  }

  return {
    ok: true,
    durationMs: elapsedMs(startedAt),
    checks,
    selectedFallbackSeats,
    errorCode: null,
    detail: null,
  };
}
