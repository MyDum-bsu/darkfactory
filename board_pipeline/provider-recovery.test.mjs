import test from 'node:test';
import assert from 'node:assert/strict';
import agyStream from './agy-stream.cjs';
import { classifyTransientFailure } from './transient-recovery.mjs';
import { l2ReviewWithTransientRetry, ReviewDenied } from './review-runner.mjs';

const quotaReset = 1_700_000_000_000;

test('provider evidence classifies into finite typed reasons without digit guessing', () => {
  assert.equal(typeof agyStream.classifyProviderFailure, 'function');
  assert.deepEqual(agyStream.classifyProviderFailure('HTTP 401 unauthorized'), {
    reason: 'provider_auth_or_billing', status: 401 });
  assert.deepEqual(agyStream.classifyProviderFailure('HTTP 402 payment_required'), {
    reason: 'provider_auth_or_billing', status: 402 });
  assert.deepEqual(agyStream.classifyProviderFailure('HTTP 403 account_suspended'), {
    reason: 'provider_auth_or_billing', status: 403 });
  assert.deepEqual(agyStream.classifyProviderFailure('HTTP 429 quota retry_after=30'), {
    reason: 'provider_quota_exhausted', status: 429, retryAfterMs: 30_000 });
  assert.deepEqual(agyStream.classifyProviderFailure('HTTP 503 overloaded'), {
    reason: 'provider_transient', status: 503 });
  assert.equal(agyStream.classifyProviderFailure('worker pid 4290 wrote a generic log line'), null);
});

test('transient recovery applies typed provider backoff, quota reset chain, and auth refusal', () => {
  assert.deepEqual(classifyTransientFailure({ reason: 'provider_transient', nowMs: 0, jitterMs: 7, transientRecoveries: 0 }), {
    recoverable: true, kind: 'provider_transient', retryAfterMs: 60_000 });
  assert.deepEqual(classifyTransientFailure({ reason: 'provider_transient', nowMs: 0, jitterMs: 7, transientRecoveries: 1 }), {
    recoverable: true, kind: 'provider_transient', retryAfterMs: 300_000 });
  assert.deepEqual(classifyTransientFailure({ reason: 'provider_transient', nowMs: 0, jitterMs: 7, transientRecoveries: 2 }), {
    recoverable: true, kind: 'provider_transient', retryAfterMs: 900_000 });
  assert.equal(classifyTransientFailure({ reason: 'provider_transient', nowMs: 0, jitterMs: 7, transientRecoveries: 3 }).recoverable, false);
  assert.deepEqual(classifyTransientFailure({ reason: 'provider_quota_exhausted', resetAtMs: quotaReset,
    nowMs: quotaReset - 1_000, jitterMs: 7, transientRecoveries: 0 }), {
    recoverable: true, kind: 'provider_quota_exhausted', retryAfterMs: 301_000,
    resetAtMs: quotaReset, wakeAtMs: quotaReset + 300_000 });
  assert.equal(classifyTransientFailure({ reason: 'provider_auth_or_billing', nowMs: 0, jitterMs: 0, transientRecoveries: 0 }).recoverable, false);
});

test('L2 retry reuses only the critic after provider_transient with bounded abortable backoff', async () => {
  const calls = [];
  const sleeps = [];
  const receipt = { verdict: 'REVIEW_OK' };
  const result = await l2ReviewWithTransientRetry({
    review: async () => {
      calls.push('review');
      throw new ReviewDenied('provider_transient');
    },
    retry: async () => {
      calls.push('retry');
      return receipt;
    },
    binding: { candidate_sha: 'a'.repeat(40) },
    profile: {},
    verifySubject: async () => undefined,
    sleep: async ms => { sleeps.push(ms); },
  });
  assert.equal(result, receipt);
  assert.deepEqual(calls, ['review', 'retry']);
  assert.deepEqual(sleeps, [60_000]);
});

test('L2 retry never retries provider auth or billing failures', async () => {
  let calls = 0;
  await assert.rejects(l2ReviewWithTransientRetry({
    review: async () => {
      calls += 1;
      throw new ReviewDenied('provider_auth_or_billing');
    },
    retry: async () => {
      calls += 1;
      return { verdict: 'REVIEW_OK' };
    },
    binding: { candidate_sha: 'a'.repeat(40) },
    profile: {},
    verifySubject: async () => undefined,
    sleep: async () => undefined,
  }), error => error?.reason === 'provider_auth_or_billing');
  assert.equal(calls, 1);
});

test('L2 provider backoff is abortable and never dispatches another critic after abort', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(l2ReviewWithTransientRetry({
    review: async () => {
      calls += 1;
      throw new ReviewDenied('provider_transient');
    },
    retry: async () => {
      calls += 1;
      return { verdict: 'REVIEW_OK' };
    },
    binding: { candidate_sha: 'a'.repeat(40) },
    profile: {},
    signal: controller.signal,
    verifySubject: async () => undefined,
    sleep: async () => {
      controller.abort();
      await new Promise(() => {});
    },
  }), error => error?.code === 'ABORT_ERR');
  assert.equal(calls, 1);
});

test('L2 malformed verdict retry budget is two total attempts', async () => {
  let calls = 0;
  const sleeps = [];
  await assert.rejects(l2ReviewWithTransientRetry({
    review: async () => {
      calls += 1;
      throw new ReviewDenied('review_verdict_invalid');
    },
    retry: async () => {
      calls += 1;
      throw new ReviewDenied('review_verdict_invalid');
    },
    binding: { candidate_sha: 'a'.repeat(40) },
    profile: {},
    verifySubject: async () => undefined,
    sleep: async ms => { sleeps.push(ms); },
  }), error => error?.reason === 'review_verdict_invalid');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [60_000]);
});
