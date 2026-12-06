'use strict';

const MAX_PROVIDER_COOLDOWN_MS = 6 * 60 * 60 * 1000;
const PROVIDER_REASONS = Object.freeze([
  'provider_auth_or_billing',
  'provider_quota_exhausted',
  'provider_transient',
]);
const AUTH_SIGNALS = Object.freeze([
  'unauthorized', 'invalid_token', 'oauth', 'token_expired', 'billing',
  'payment_required', 'account_suspended', 'account_disabled', 'banned',
]);
const QUOTA_SIGNALS = Object.freeze(['quota', 'limit_exceeded', 'reset', 'retry_after']);
const TRANSIENT_SIGNALS = Object.freeze([
  'overloaded', 'unavailable', 'econnreset', 'etimedout', 'upstream', 'provider error',
  'model error', 'api error', 'internal error', 'service error', 'timeout',
]);
const HTTP_STATUSES = new Set([401, 402, 403, 429, 500, 502, 503, 504]);

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteMs(value) {
  if (typeof value === 'string' && /^\d{1,15}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value > 0 && value <= MAX_PROVIDER_COOLDOWN_MS ? value : null;
}

function finiteEpochMs(value, nowMs) {
  if (typeof value === 'string' && /^\d{10,15}$/.test(value)) value = Number(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) value = parsed;
  }
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const epochMs = value < 10_000_000_000 ? value * 1000 : value;
  const now = Number.isSafeInteger(nowMs) && nowMs >= 0 ? nowMs : Date.now();
  return epochMs <= now + MAX_PROVIDER_COOLDOWN_MS ? epochMs : null;
}

function nested(input, keys) {
  for (const key of keys) {
    if (!object(input)) continue;
    const value = input[key];
    if (typeof value === 'number' || typeof value === 'string') return value;
  }
  return undefined;
}

function structured(input) {
  if (!object(input)) return { text: '', status: null, retryAfterMs: null, resetAtMs: null };
  const statusObject = object(input.status) ? input.status : object(input.error) ? input.error : null;
  const directStatus = nested(input, ['http_status', 'httpStatus', 'status_code', 'statusCode']) ??
    (typeof input.status === 'number' || typeof input.status === 'string' ? input.status : undefined) ??
    nested(statusObject, ['http_status', 'httpStatus', 'status_code', 'statusCode', 'status']);
  const parts = [];
  for (const value of [input.text_delta, input.text, input.stderr, input.message, input.error_message,
      input.provider_error, input.reason, input.code, input.errorCode]) {
    if (typeof value === 'string') parts.push(value);
  }
  for (const container of [input.error, input.status]) {
    if (typeof container === 'string') parts.push(container);
    else if (object(container)) {
      for (const key of ['message', 'msg', 'reason', 'code', 'type']) {
        if (typeof container[key] === 'string') parts.push(container[key]);
      }
    }
  }
  const retryStructured = nested(input, ['retryAfterMs', 'retry_after_ms']) ??
    nested(statusObject, ['retryAfterMs', 'retry_after_ms']);
  const resetStructured = nested(input, ['resetAtMs', 'reset_at_ms', 'resetAt', 'reset_at', 'until']) ??
    nested(statusObject, ['resetAtMs', 'reset_at_ms', 'resetAt', 'reset_at', 'until']);
  return {
    text: parts.filter(Boolean).join('\n'),
    status: statusValue(directStatus),
    retryAfterMs: finiteMs(retryStructured),
    resetAtMs: finiteEpochMs(resetStructured),
  };
}

function statusValue(value) {
  if (typeof value === 'string' && /^\d{3}$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && HTTP_STATUSES.has(value) ? value : null;
}

function explicitHttpStatus(text) {
  const patterns = [
    /\bhttp\/\d(?:\.\d)?\s+(401|402|403|429|500|502|503|504)\b/i,
    /\bhttp(?:\s+|-)?(?:status(?:\s+|-)?(?:code)?|error)?\s*(?:code\s*)?[:=]?\s*(401|402|403|429|500|502|503|504)\b/i,
    /\bstatus(?:\s+|-|_)?(?:code)?\s*[:=]\s*"?(401|402|403|429|500|502|503|504)\b/i,
    /"(?:http_status|status_code|status)"\s*:\s*"?(401|402|403|429|500|502|503|504)\b/i,
    /\b(429)\s+too many requests\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return Number(match[1]);
  }
  return null;
}

function parseRetryAfterMs(text) {
  const direct = /(?:retryAfterMs|retry_after_ms|retry-after-ms)\s*[:=]\s*"?(\d{1,15})\b/i.exec(text);
  if (direct) return finiteMs(direct[1]);
  const seconds = /(?:retry_after|retry-after)\s*[:=]\s*"?(\d{1,7})(?:\s*(?:s|sec|secs|second|seconds)\b)?/i.exec(text);
  if (seconds) return finiteMs(Number(seconds[1]) * 1000);
  return null;
}

function parseResetAtMs(text, nowMs) {
  const direct = /(?:resetAtMs|reset_at_ms)\s*[:=]\s*"?(\d{10,15})\b/i.exec(text);
  if (direct) return finiteEpochMs(direct[1], nowMs);
  const epoch = /(?:resetAt|reset_at|reset)\s*[:=]\s*"?(\d{10,15})\b/i.exec(text);
  if (epoch) return finiteEpochMs(epoch[1], nowMs);
  const iso = /(?:resetAt|reset_at|reset|until)\s*[:=]\s*"?([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.+-Z]+)"?/i.exec(text);
  if (iso) return finiteEpochMs(iso[1], nowMs);
  return null;
}

function hasSignal(lower, signals) {
  return signals.some(signal => lower.includes(signal));
}

function looksLikeProviderEvidence(lower) {
  return hasSignal(lower, TRANSIENT_SIGNALS) || hasSignal(lower, AUTH_SIGNALS) || hasSignal(lower, QUOTA_SIGNALS) ||
    /\bhttp\b|\bstatus\b/.test(lower);
}

function classifyProviderFailure(input, { defaultProvider = false, nowMs } = {}) {
  const evidence = typeof input === 'string'
    ? { text: input, status: null, retryAfterMs: null, resetAtMs: null }
    : structured(input);
  const text = evidence.text;
  const lower = text.toLowerCase();
  const status = evidence.status ?? explicitHttpStatus(text);
  const retryAfterMs = evidence.retryAfterMs ?? parseRetryAfterMs(text);
  const resetAtMs = finiteEpochMs(evidence.resetAtMs, nowMs) ?? parseResetAtMs(text, nowMs);
  const auth = hasSignal(lower, AUTH_SIGNALS);
  const quota = hasSignal(lower, QUOTA_SIGNALS);
  const transient = hasSignal(lower, TRANSIENT_SIGNALS);
  let reason = null;
  if (status === 401 || status === 402 || (status === 403 && auth) || auth) {
    reason = 'provider_auth_or_billing';
  } else if (status === 429 && quota) {
    reason = 'provider_quota_exhausted';
  } else if ((status !== null && [429, 500, 502, 503, 504].includes(status)) || transient ||
      (defaultProvider && !auth && !quota)) {
    reason = 'provider_transient';
  } else if (defaultProvider || looksLikeProviderEvidence(lower)) {
    reason = 'provider_transient';
  }
  if (reason === null) return null;
  return Object.freeze({
    reason,
    ...(status === null ? {} : { status }),
    ...(retryAfterMs === null ? {} : { retryAfterMs }),
    ...(resetAtMs === null ? {} : { resetAtMs }),
  });
}

function copyProviderEvidence(target, classification) {
  if (!target || !classification) return target;
  if (classification.retryAfterMs !== undefined) target.retryAfterMs = classification.retryAfterMs;
  if (classification.resetAtMs !== undefined) target.resetAtMs = classification.resetAtMs;
  if (classification.status !== undefined) {
    target.status = classification.status;
    target.providerStatus = classification.status;
  }
  return target;
}

module.exports = { classifyProviderFailure, copyProviderEvidence, MAX_PROVIDER_COOLDOWN_MS, PROVIDER_REASONS };
