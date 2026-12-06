import assert from 'node:assert/strict';
import test from 'node:test';

async function contract() {
  let mod;
  const moduleUrl = new URL('./transient-recovery.mjs', import.meta.url).href;
  try {
    mod = await import(moduleUrl);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || error?.url !== moduleUrl) throw error;
  }
  assert.ok(mod?.classifyTransientFailure, 'classifyTransientFailure contract is absent');
  return mod;
}

const input = (over = {}) => ({
  reason: null,
  status: null,
  state: 'exited',
  exitCode: null,
  missing: false,
  nowMs: 1000,
  jitterMs: 5,
  until: null,
  transientRecoveries: 0,
  dirty: false,
  sessionId: 'session-1',
  ...over,
});

test('transient recovery rejects unknown, product and unproved failures', async () => {
  const { classifyTransientFailure: classify } = await contract();
  assert.equal(classify(null).recoverable, false);
  for (const value of [
    {},
    input(),
    input({ reason: 'something_unknown' }),
    input({ reason: 'real_test_failed' }),
    input({ reason: 'test_failed' }),
    input({ reason: 'scope_fence_violation' }),
    input({ reason: 'l2_rework' }),
    input({ reason: 'unknown_outcome', status: 429, until: new Date(2000).toISOString() }),
    input({ exitCode: 137, dirty: true, sessionId: undefined }),
  ]) {
    assert.equal(classify(value).recoverable, false, JSON.stringify(value));
  }
});

test('transient recovery classifies quota reset exactly and clamps the six hour boundary', async () => {
  const { classifyTransientFailure: classify } = await contract();
  const until = new Date(2000).toISOString();
  for (const over of [
    { reason: 'quota_exhausted' },
    { reason: 'rate_limited' },
    { status: 429 },
  ]) {
    assert.deepEqual(classify(input({ ...over, until })),
      { recoverable: true, kind: 'provider_quota_exhausted', retryAfterMs: 301_000,
        resetAtMs: 2000, wakeAtMs: 302_000 });
  }

  const sixHours = 6 * 60 * 60 * 1000;
  for (const offset of [sixHours - 5, sixHours]) {
    const resetAtMs = 1000 + offset;
    assert.deepEqual(classify(input({ reason: 'quota_exhausted', until: new Date(resetAtMs).toISOString() })),
      { recoverable: true, kind: 'provider_quota_exhausted', retryAfterMs: offset + 300_000,
        resetAtMs, wakeAtMs: resetAtMs + 300_000 });
  }
  assert.equal(classify(input({ reason: 'quota_exhausted', until: new Date(1000 + sixHours + 1).toISOString() })).recoverable,
    false, 'a reset beyond six hours is not a transient retry');
});

test('transient recovery uses bounded upstream and spot backoff', async () => {
  const { classifyTransientFailure: classify } = await contract();
  assert.deepEqual(classify(input({ reason: 'upstream_empty_response' })),
    { recoverable: true, kind: 'upstream_empty_response', retryAfterMs: 45_000 });
  assert.deepEqual(classify(input({ reason: 'upstream_empty_response', transientRecoveries: 1 })),
    { recoverable: true, kind: 'upstream_empty_response', retryAfterMs: 180_000 });

  for (const over of [
    { missing: true },
    { exitCode: 137 },
    { exitCode: 143 },
  ]) {
    assert.deepEqual(classify(input(over)),
      { recoverable: true, kind: 'spot_preemption', retryAfterMs: 30_000 }, JSON.stringify(over));
  }
});

test('transient recovery never classifies prose or a prompt quoting a failure', async () => {
  const { classifyTransientFailure: classify } = await contract();
  const until = new Date(2000).toISOString();
  for (const value of [
    input({ reason: 'worker prompt mentioned quota_exhausted', until }),
    input({ reason: 'rate_limited in copied output', until }),
    input({ prompt: 'quota_exhausted spot_preemption upstream_empty_response', until }),
    input({ tail: 'the provider returned rate_limited once', until }),
    input({ prompt: 'the process printed exit 137 after spot_preemption' }),
  ]) {
    assert.equal(classify(value).recoverable, false, JSON.stringify(value));
  }
});

test('transient recovery rejects conflicting quota resets and uses the latest valid indication', async () => {
  const { classifyTransientFailure: classify } = await contract();
  const base = input({ status: 429, retryAfterMs: 1000 });
  assert.equal(classify({ ...base, until: new Date(1000 + 6 * 60 * 60 * 1000 + 1).toISOString() }).recoverable, false);
  assert.deepEqual(classify({ ...base, until: new Date(5000).toISOString() }),
    { recoverable: true, kind: 'provider_quota_exhausted', retryAfterMs: 304_000,
      resetAtMs: 5000, wakeAtMs: 305_000 });
  assert.deepEqual(classify({ ...base, until: new Date(2000).toISOString() }),
    { recoverable: true, kind: 'provider_quota_exhausted', retryAfterMs: 301_000,
      resetAtMs: 2000, wakeAtMs: 302_000 });
});
