import { untilMs } from './time-until.mjs';

export const MAX_TRANSIENT_RECOVERIES = 2;
export const MAX_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const NEGATIVE = Object.freeze({ recoverable: false, kind: null, retryAfterMs: null });
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NONTRANSIENT_REASONS = new Set([
  'real_test_failed', 'test_failed', 'scope_fence_violation', 'l2_rework', 'unknown_outcome',
]);
const QUOTA_REASONS = new Set(['quota_exhausted', 'rate_limited']);
const UPSTREAM_MESSAGES = new Set(['upstream_empty_response', 'Model returned no response']);
const QUOTA_MESSAGES = new Set(['HTTP 429']);

function negative() {
  return { ...NEGATIVE };
}

function safeSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value);
}

function validTime(value, { positive = false } = {}) {
  return Number.isSafeInteger(value) && value >= (positive ? 1 : 0);
}

function exactDiagnostic(observation, values) {
  for (const key of ['reason', 'message', 'msg', 'diagnostic', 'error']) {
    const value = observation[key];
    if (typeof value === 'string' && values.has(value)) return true;
  }
  return false;
}

function boundedRetry(baseMs, jitterMs) {
  if (!validTime(baseMs, { positive: true }) || baseMs > MAX_COOLDOWN_MS) return null;
  return Math.min(baseMs + jitterMs, MAX_COOLDOWN_MS);
}

function quotaRetry(observation, nowMs, jitterMs) {
  const indications = [];
  let malformed = false;
  if (observation.retryAfterMs !== undefined) {
    if (!validTime(observation.retryAfterMs, { positive: true }) || observation.retryAfterMs > MAX_COOLDOWN_MS) {
      malformed = true;
    } else indications.push(observation.retryAfterMs);
  }
  if (observation.until !== undefined && observation.until !== null) {
    const resetMs = untilMs(observation.until);
    if (resetMs === null || resetMs <= nowMs || resetMs - nowMs > MAX_COOLDOWN_MS) malformed = true;
    else indications.push(resetMs - nowMs);
  }
  // Conflicting quota evidence never recovers: a far/invalid reset is not
  // cancelled by a small retry hint. When both are valid, the later bound wins.
  if (malformed) return null;
  return boundedRetry(indications.length ? Math.max(...indications) : 60_000, jitterMs);
}

// Pure classification of an already structured terminal/provider observation.
// Freeform prompts and tails are evidence for a human, never machine reasons.
export function classifyTransientFailure(observation) {
  if (observation === null || typeof observation !== 'object' || Array.isArray(observation)) return negative();
  const { nowMs = 0, jitterMs = 0, transientRecoveries = 0 } = observation;
  if (!validTime(nowMs) || !validTime(jitterMs) || !validTime(transientRecoveries) ||
      transientRecoveries >= MAX_TRANSIENT_RECOVERIES) return negative();
  if (observation.dirty === true && !safeSessionId(observation.sessionId)) return negative();

  const reason = observation.reason;
  if (typeof reason === 'string' && (NONTRANSIENT_REASONS.has(reason) ||
      (!QUOTA_REASONS.has(reason) && reason !== 'upstream_empty_response' &&
       !UPSTREAM_MESSAGES.has(reason) && !QUOTA_MESSAGES.has(reason)))) return negative();

  const quotaReason = typeof reason === 'string' && QUOTA_REASONS.has(reason);
  const upstreamReason = typeof reason === 'string' && reason === 'upstream_empty_response';
  const quotaDiagnostic = exactDiagnostic(observation, QUOTA_MESSAGES);
  const upstreamDiagnostic = upstreamReason || exactDiagnostic(observation, UPSTREAM_MESSAGES);
  const observed429 = observation.status === 429 || quotaDiagnostic;
  if (quotaReason || observed429) {
    // A malformed, elapsed or far-future reset is conflicting evidence, never
    // something to clamp into eligibility. A bare 429 receives the 60s default.
    const retryAfterMs = quotaRetry(observation, nowMs, jitterMs);
    if (retryAfterMs === null) return negative();
    return { recoverable: true, kind: 'quota_exhausted', retryAfterMs };
  }

  if (upstreamDiagnostic) {
    const retryAfterMs = transientRecoveries === 0 ? 45_000 : 180_000;
    return { recoverable: true, kind: 'upstream_empty_response', retryAfterMs };
  }

  if (observation.state === 'exited' &&
      (observation.missing === true || observation.exitCode === 137 || observation.exitCode === 143)) {
    // Prose mentioning a signal is not preemption evidence; only the structured
    // missing flag or exact signal-like exit codes reach this branch.
    return { recoverable: true, kind: 'spot_preemption', retryAfterMs: 30_000 };
  }
  return negative();
}
