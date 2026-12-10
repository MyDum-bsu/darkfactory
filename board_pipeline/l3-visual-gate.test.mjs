import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateL3VisualGate } from './l3-visual-gate.mjs';
import * as l3Gate from './l3-visual-gate.mjs';

function cleanResult(overrides = {}) {
  return {
    consoleErrors: [],
    horizontalOverflowPx: 0,
    failedAssetRequests: [],
    rawMathDelimitersFound: 0,
    ...overrides,
  };
}

test('evaluateL3VisualGate passes default viewports when runner reports clean metrics', async () => {
  const seen = [];
  const res = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:4173/dashboard',
    runner: async ({ url, viewport, width, height }) => {
      seen.push({ url, viewport, width, height });
      return cleanResult();
    },
  });

  assert.equal(res.ok, true);
  assert.deepEqual(res.violations, []);
  assert.deepEqual(res.checkedViewports, ['1440x900', '390x844']);
  assert.equal(typeof res.durationMs, 'number');
  assert.equal(res.durationMs >= 0, true);
  assert.deepEqual(seen, [
    { url: 'http://127.0.0.1:4173/dashboard', viewport: '1440x900', width: 1440, height: 900 },
    { url: 'http://127.0.0.1:4173/dashboard', viewport: '390x844', width: 390, height: 844 },
  ]);
});

test('evaluateL3VisualGate detects console errors, horizontal overflow, raw math leaks, and failed assets', async () => {
  const res = await evaluateL3VisualGate({
    url: 'https://preview.example.test/chapter/1',
    checks: [
      { viewport: '1440x900', checkMathRendering: true },
      { viewport: '390x844', checkMathRendering: false },
    ],
    runner: async ({ viewport }) => {
      if (viewport === '1440x900') {
        return cleanResult({
          consoleErrors: ['TypeError: undefined is not a function'],
          horizontalOverflowPx: 12,
          rawMathDelimitersFound: 3,
          failedAssetRequests: [{ url: '/katex.woff2', status: 404 }],
        });
      }
      return cleanResult({
        horizontalOverflowPx: 0,
        rawMathDelimitersFound: 5,
      });
    },
  });

  assert.equal(res.ok, false);
  assert.deepEqual(res.checkedViewports, ['1440x900', '390x844']);
  const codes = res.violations.map(v => v.code).sort();
  assert.deepEqual(codes, [
    'l3_asset_failed',
    'l3_console_error',
    'l3_horizontal_overflow',
    'l3_raw_math_leak',
  ]);
  assert.equal(res.violations.every(v => v.viewport === '1440x900'), true);
});

test('evaluateL3VisualGate enforces horizontalOverflowPx boundary strictly', async () => {
  const passZero = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:3000',
    checks: [{ viewport: '1280x720' }],
    runner: async () => cleanResult({ horizontalOverflowPx: 0 }),
  });
  assert.equal(passZero.ok, true);

  const failFractional = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:3000',
    checks: [{ viewport: '1280x720' }],
    runner: async () => cleanResult({ horizontalOverflowPx: 0.5 }),
  });
  assert.equal(failFractional.ok, false);
  assert.deepEqual(failFractional.violations.map(v => v.code), ['l3_horizontal_overflow']);
});

test('evaluateL3VisualGate runs optional custom assertions and fails closed on failure or throw', async () => {
  const passing = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:3000',
    checks: [{
      width: 1024,
      height: 768,
      checkMathRendering: true,
      assertions: [
        (result) => result.domReady === true,
        { name: 'hero_visible', fn: async (result) => ({ ok: result.heroHeight >= 200 }) },
      ],
    }],
    runner: async () => cleanResult({
      domReady: true,
      heroHeight: 320,
      customAssertions: [{ name: 'katex_loaded', ok: true }],
    }),
  });
  assert.equal(passing.ok, true);
  assert.deepEqual(passing.checkedViewports, ['1024x768']);

  const failing = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:3000',
    checks: [{
      viewport: '1024x768',
      assertions: [
        { name: 'cta_visible', fn: () => ({ ok: false, detail: 'button clipped' }) },
        { name: 'exploding_check', fn: () => { throw new Error('selector crashed'); } },
      ],
    }],
    runner: async () => cleanResult({
      customAssertions: [{ name: 'font_loaded', ok: false, detail: 'missing font' }],
    }),
  });
  assert.equal(failing.ok, false);
  assert.equal(failing.violations.length, 3);
  assert.equal(failing.violations.every(v => v.code === 'l3_custom_assertion_failed'), true);
});

test('evaluateL3VisualGate fails closed with l3_runner_failed on runner throw or timeout', async () => {
  const threw = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:3000',
    checks: [{ viewport: '1440x900' }],
    runner: async () => { throw new Error('playwright crashed'); },
  });
  assert.equal(threw.ok, false);
  assert.deepEqual(threw.checkedViewports, []);
  assert.equal(threw.violations.length, 1);
  assert.equal(threw.violations[0].code, 'l3_runner_failed');

  let observedAborted = false;
  const timedOut = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:3000',
    timeoutMs: 40,
    checks: [{ viewport: '1440x900' }],
    runner: ({ signal }) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(cleanResult()), 5000);
      timer.unref?.();
      signal?.addEventListener('abort', () => {
        observedAborted = true;
        clearTimeout(timer);
      });
    }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(observedAborted, true);
  assert.deepEqual(timedOut.checkedViewports, []);
  assert.equal(timedOut.violations[0].code, 'l3_runner_failed');
  assert.match(timedOut.violations[0].detail, /timeout/i);
});

test('evaluateL3VisualGate fails closed on unsafe URLs, bad inputs, and malformed runner payloads', async () => {
  let runnerCalls = 0;
  const countingRunner = async () => {
    runnerCalls++;
    return cleanResult();
  };

  for (const badUrl of ['', 'file:///etc/passwd', 'javascript:alert(1)', 'not a url', null]) {
    const res = await evaluateL3VisualGate({ url: badUrl, runner: countingRunner });
    assert.equal(res.ok, false, String(badUrl));
    assert.equal(res.violations[0].code, 'l3_runner_failed');
  }
  assert.equal(runnerCalls, 0);

  for (const badCfg of [
    { url: 'http://127.0.0.1:3000', runner: null },
    { url: 'http://127.0.0.1:3000', runner: countingRunner, timeoutMs: 0 },
    { url: 'http://127.0.0.1:3000', runner: countingRunner, timeoutMs: -10 },
    { url: 'http://127.0.0.1:3000', runner: countingRunner, checks: 'bad' },
    { url: 'http://127.0.0.1:3000', runner: countingRunner, checks: [{ viewport: 'not-valid' }] },
  ]) {
    const res = await evaluateL3VisualGate(badCfg);
    assert.equal(res.ok, false);
    assert.equal(res.violations[0].code, 'l3_runner_failed');
  }

  for (const badPayload of [
    null,
    {},
    { consoleErrors: 'none', horizontalOverflowPx: 0, failedAssetRequests: [] },
    { consoleErrors: [], horizontalOverflowPx: Number.NaN, failedAssetRequests: [] },
    { consoleErrors: [], horizontalOverflowPx: 0, failedAssetRequests: null },
    { consoleErrors: [], horizontalOverflowPx: 0, failedAssetRequests: [], rawMathDelimitersFound: -1 },
  ]) {
    const res = await evaluateL3VisualGate({
      url: 'http://127.0.0.1:3000',
      checks: [{ viewport: '1440x900', checkMathRendering: true }],
      runner: async () => badPayload,
    });
    assert.equal(res.ok, false);
    assert.equal(res.violations.some(v => v.code === 'l3_runner_failed'), true);
  }
});

test('evaluateL3VisualGate P1-5: does not emit UnhandledPromiseRejection when timed-out runner rejects after abort', async () => {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const res = await evaluateL3VisualGate({
      url: 'http://127.0.0.1:8080',
      timeoutMs: 30,
      checks: [{ viewport: '1440x900' }],
      runner: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          setTimeout(() => reject(new Error('aborted_after_timeout')), 10);
        });
      }),
    });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(res.ok, false);
    assert.equal(res.violations[0].code, 'l3_runner_failed');
    assert.match(res.violations[0].detail, /timeout/i);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('evaluateL3VisualGate P1-6: bounds custom assertions by total timeoutMs deadline without hanging', async () => {
  const started = Date.now();
  const res = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:8080',
    timeoutMs: 60,
    checks: [{
      viewport: '1440x900',
      assert: () => new Promise(() => {}),
    }],
    runner: async () => cleanResult(),
  });
  const elapsed = Date.now() - started;
  assert.equal(res.ok, false);
  assert.ok(elapsed < 1000, `expected bounded assertion timeout, took ${elapsed}ms`);
  assert.equal(res.violations.some(v => v.code === 'l3_runner_failed' && /timeout/i.test(v.detail)), true);
});

test('evaluateL3VisualGate P1-7 & P2-11: rejects negative overflow, invalid check types, null input, and timeoutMs > 2^31-1', async () => {
  // Negative horizontalOverflowPx fails closed with l3_runner_failed
  const negOverflow = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:8080',
    checks: [{ viewport: '1440x900' }],
    runner: async () => cleanResult({ horizontalOverflowPx: -5 }),
  });
  assert.equal(negOverflow.ok, false);
  assert.equal(negOverflow.violations[0].code, 'l3_runner_failed');

  // Invalid custom verifier or math rendering flag types fail closed
  let runnerCalls = 0;
  const countingRunner = async () => {
    runnerCalls++;
    return cleanResult({ rawMathDelimitersFound: 3 });
  };
  for (const badCheck of [
    { viewport: '1440x900', assert: 'not-a-fn' },
    { viewport: '1440x900', checkMathRendering: 'true' },
    { viewport: '1440x900', assert: 'not-a-fn', checkMathRendering: 'true' },
    { viewport: '1440x900', assertions: 'not-an-array' },
  ]) {
    const res = await evaluateL3VisualGate({
      url: 'http://127.0.0.1:8080',
      checks: [badCheck],
      runner: countingRunner,
    });
    assert.equal(res.ok, false);
    assert.equal(res.violations[0].code, 'l3_runner_failed');
  }

  // Null / undefined / non-object input fails closed without uncaught TypeError
  for (const badInput of [null, undefined, [], 'http://127.0.0.1:8080', 42]) {
    const res = await evaluateL3VisualGate(badInput);
    assert.equal(res.ok, false);
    assert.equal(res.violations[0].code, 'l3_runner_failed');
  }

  // P2-11: timeoutMs > 2_147_483_647 is rejected upfront before calling runner
  const overflowTimeout = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:8080',
    timeoutMs: 3_000_000_000,
    runner: countingRunner,
  });
  assert.equal(overflowTimeout.ok, false);
  assert.equal(overflowTimeout.violations[0].code, 'l3_runner_failed');
  assert.equal(runnerCalls, 0);
});

test('evaluateL3VisualGate P2-11 follow-up: clamps remainingMs to MAX_TIMEOUT_MS at exact 2^31-1 boundary', async (t) => {
  const { performance } = await import('node:perf_hooks');
  const MAX_TIMEOUT_MS = 2_147_483_647;
  // Float64 arithmetic: Math.ceil((1.3 + 2147483647) - 1.3) === 2147483648 without clamping.
  t.mock.method(performance, 'now', () => 1.3);

  const warnings = [];
  const onWarning = (w) => { warnings.push(w); };
  process.on('warning', onWarning);
  let observedRunnerTimeout = null;
  try {
    const res = await evaluateL3VisualGate({
      url: 'http://127.0.0.1:8080',
      timeoutMs: MAX_TIMEOUT_MS,
      checks: [{
        viewport: '1440x900',
        assert: async () => true,
      }],
      runner: async ({ timeoutMs }) => {
        observedRunnerTimeout = timeoutMs;
        return cleanResult();
      },
    });
    assert.equal(res.ok, true);
    assert.equal(observedRunnerTimeout, MAX_TIMEOUT_MS);
    assert.equal(
      warnings.some(w => w?.name === 'TimeoutOverflowWarning'),
      false,
      `unexpected TimeoutOverflowWarning: ${warnings.map(w => w.message).join('; ')}`,
    );
  } finally {
    process.off('warning', onWarning);
  }
});

test('evaluatePerfRegression enforces exact 10% regression threshold and 25ms jitter floor', () => {
  assert.equal(typeof l3Gate.evaluatePerfRegression, 'function');
  const { evaluatePerfRegression } = l3Gate;

  // 9.99% slowdown passes strictly below 10.00%
  const passExact999 = evaluatePerfRegression({ baselineMs: 10000, candidateMs: 10999 });
  assert.deepEqual(passExact999, {
    ok: true,
    reason: null,
    baselineMs: 10000,
    candidateMs: 10999,
    deltaMs: 999,
    regressionPct: 9.99,
    maxRegressionPct: 10,
  });

  const passFloat999 = evaluatePerfRegression({ baselineMs: 1000, candidateMs: 1099.9 });
  assert.equal(passFloat999.ok, true);
  assert.equal(passFloat999.reason, null);
  assert.equal(passFloat999.regressionPct, 9.99);

  // 10.00% slowdown with delta >= 25ms fails
  const failExact10 = evaluatePerfRegression({ baselineMs: 10000, candidateMs: 11000 });
  assert.deepEqual(failExact10, {
    ok: false,
    reason: 'l3_perf_regression',
    baselineMs: 10000,
    candidateMs: 11000,
    deltaMs: 1000,
    regressionPct: 10,
    maxRegressionPct: 10,
  });

  // Exact dual boundary: regressionPct === 10 AND deltaMs === 25 fails
  const failDualBoundary = evaluatePerfRegression({ baselineMs: 250, candidateMs: 275 });
  assert.equal(failDualBoundary.ok, false);
  assert.equal(failDualBoundary.reason, 'l3_perf_regression');
  assert.equal(failDualBoundary.deltaMs, 25);
  assert.equal(failDualBoundary.regressionPct, 10);

  // Sub-25ms jitter floor: >= 10% slowdown but delta < 25ms passes
  const passSub25Jitter = evaluatePerfRegression({ baselineMs: 100, candidateMs: 124.9 });
  assert.equal(passSub25Jitter.ok, true);
  assert.equal(passSub25Jitter.reason, null);
  assert.equal(passSub25Jitter.regressionPct, 24.9);

  const passFastPageJitter = evaluatePerfRegression({ baselineMs: 10, candidateMs: 20 });
  assert.equal(passFastPageJitter.ok, true);
  assert.equal(passFastPageJitter.reason, null);
  assert.equal(passFastPageJitter.deltaMs, 10);
  assert.equal(passFastPageJitter.regressionPct, 100);

  // Exact 25ms delta with >= 10% slowdown fails
  const failExact25Delta = evaluatePerfRegression({ baselineMs: 100, candidateMs: 125 });
  assert.equal(failExact25Delta.ok, false);
  assert.equal(failExact25Delta.reason, 'l3_perf_regression');
  assert.equal(failExact25Delta.deltaMs, 25);
  assert.equal(failExact25Delta.regressionPct, 25);

  // Large delta >= 25ms but < 10% slowdown passes
  const passBelowPctAboveDelta = evaluatePerfRegression({ baselineMs: 1000, candidateMs: 1050 });
  assert.equal(passBelowPctAboveDelta.ok, true);
  assert.equal(passBelowPctAboveDelta.reason, null);
  assert.equal(passBelowPctAboveDelta.deltaMs, 50);
  assert.equal(passBelowPctAboveDelta.regressionPct, 5);

  // Custom minAbsoluteDeltaMs = 0 disables jitter floor
  const failZeroFloor = evaluatePerfRegression({
    baselineMs: 10,
    candidateMs: 11,
    minAbsoluteDeltaMs: 0,
  });
  assert.equal(failZeroFloor.ok, false);
  assert.equal(failZeroFloor.reason, 'l3_perf_regression');

  // Speedups, neutral timings, and candidateMs === 0 pass cleanly without -0
  const passZeroCandidate = evaluatePerfRegression({ baselineMs: 200, candidateMs: 0 });
  assert.equal(passZeroCandidate.ok, true);
  assert.equal(passZeroCandidate.deltaMs, -200);
  assert.equal(passZeroCandidate.regressionPct, -100);

  const passEqual = evaluatePerfRegression({ baselineMs: 500, candidateMs: 500 });
  assert.equal(passEqual.ok, true);
  assert.equal(passEqual.deltaMs, 0);
  assert.equal(Object.is(passEqual.regressionPct, 0), true);

  const passTinyImprovement = evaluatePerfRegression({ baselineMs: 10000, candidateMs: 9999.9 });
  assert.equal(passTinyImprovement.ok, true);
  assert.equal(Object.is(passTinyImprovement.regressionPct, 0), true);

  // Custom maxRegressionPct boundaries including exact upper bound 1000
  const passMaxPct1000 = evaluatePerfRegression({
    baselineMs: 100,
    candidateMs: 1099,
    maxRegressionPct: 1000,
  });
  assert.equal(passMaxPct1000.ok, true);
  assert.equal(passMaxPct1000.regressionPct, 999);
  assert.equal(passMaxPct1000.maxRegressionPct, 1000);

  const failMaxPct1000 = evaluatePerfRegression({
    baselineMs: 100,
    candidateMs: 1100,
    maxRegressionPct: 1000,
  });
  assert.equal(failMaxPct1000.ok, false);
  assert.equal(failMaxPct1000.reason, 'l3_perf_regression');
  assert.equal(failMaxPct1000.regressionPct, 1000);
});

test('evaluatePerfRegression fails closed with l3_perf_input_invalid on malformed or out-of-range inputs', () => {
  assert.equal(typeof l3Gate.evaluatePerfRegression, 'function');
  const { evaluatePerfRegression } = l3Gate;

  const invalidCases = [
    null,
    undefined,
    [],
    '100',
    42,
    { baselineMs: 0, candidateMs: 100 },
    { baselineMs: -0, candidateMs: 100 },
    { baselineMs: -10, candidateMs: 100 },
    { baselineMs: Number.NaN, candidateMs: 100 },
    { baselineMs: Number.POSITIVE_INFINITY, candidateMs: 100 },
    { baselineMs: Number.NEGATIVE_INFINITY, candidateMs: 100 },
    { baselineMs: '100', candidateMs: 100 },
    { baselineMs: null, candidateMs: 100 },
    { candidateMs: 100 },
    { baselineMs: 100, candidateMs: -0.01 },
    { baselineMs: 100, candidateMs: -50 },
    { baselineMs: 100, candidateMs: Number.NaN },
    { baselineMs: 100, candidateMs: Number.POSITIVE_INFINITY },
    { baselineMs: 100, candidateMs: Number.NEGATIVE_INFINITY },
    { baselineMs: 100, candidateMs: '110' },
    { baselineMs: 100, candidateMs: null },
    { baselineMs: 100 },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: 0 },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: -5 },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: 1000.01 },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: Number.NaN },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: Number.POSITIVE_INFINITY },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: '10' },
    { baselineMs: 100, candidateMs: 110, maxRegressionPct: null },
    { baselineMs: 100, candidateMs: 110, minAbsoluteDeltaMs: -0.01 },
    { baselineMs: 100, candidateMs: 110, minAbsoluteDeltaMs: -25 },
    { baselineMs: 100, candidateMs: 110, minAbsoluteDeltaMs: Number.NaN },
    { baselineMs: 100, candidateMs: 110, minAbsoluteDeltaMs: Number.POSITIVE_INFINITY },
    { baselineMs: 100, candidateMs: 110, minAbsoluteDeltaMs: '25' },
    { baselineMs: 100, candidateMs: 110, minAbsoluteDeltaMs: null },
  ];

  for (const input of invalidCases) {
    const res = evaluatePerfRegression(input);
    assert.deepEqual(res, { ok: false, reason: 'l3_perf_input_invalid' }, `expected invalid for ${JSON.stringify(input)}`);
  }
});

test('medianTimingMs computes deterministic odd/even medians without mutating input and fails closed on invalid arrays', () => {
  assert.equal(typeof l3Gate.medianTimingMs, 'function');
  assert.equal(typeof l3Gate.evaluatePerfRegression, 'function');
  const { medianTimingMs, evaluatePerfRegression } = l3Gate;

  // Odd sample counts (unsorted)
  assert.equal(medianTimingMs([42]), 42);
  const oddInput = [300, 100, 200];
  assert.equal(medianTimingMs(oddInput), 200);
  assert.deepEqual(oddInput, [300, 100, 200]);
  assert.equal(medianTimingMs([500, 100, 300, 200, 400]), 300);

  // Even sample counts (unsorted)
  const evenInput = [400, 100, 300, 200];
  assert.equal(medianTimingMs(evenInput), 250);
  assert.deepEqual(evenInput, [400, 100, 300, 200]);
  assert.equal(medianTimingMs([200, 100]), 150);

  // Repeated invocations are deterministic
  assert.equal(medianTimingMs(evenInput), medianTimingMs(evenInput));

  // Outlier dampening composition with evaluatePerfRegression
  const baselineMedian = medianTimingMs([400, 410, 390, 405, 950]);
  const candidateMedian = medianTimingMs([430, 420, 435, 425, 1100]);
  assert.equal(baselineMedian, 405);
  assert.equal(candidateMedian, 430);
  const dampened = evaluatePerfRegression({ baselineMs: baselineMedian, candidateMs: candidateMedian });
  assert.equal(dampened.ok, true);

  // Fail-closed invalid inputs
  const sparse = [100, , 200]; // eslint-disable-line no-sparse-arrays
  const invalidSamples = [
    [],
    null,
    undefined,
    '100',
    { 0: 100, length: 1 },
    [0],
    [-1],
    [100, 0],
    [100, -5],
    [100, Number.NaN],
    [100, Number.POSITIVE_INFINITY],
    [100, Number.NEGATIVE_INFINITY],
    [100, '200'],
    [100, null],
    [100, undefined],
    sparse,
  ];
  for (const samples of invalidSamples) {
    assert.equal(medianTimingMs(samples), null);
  }

  // Composing failed median into evaluatePerfRegression stays fail-closed
  const failedComposition = evaluatePerfRegression({
    baselineMs: medianTimingMs([]),
    candidateMs: medianTimingMs([100, 200]),
  });
  assert.deepEqual(failedComposition, { ok: false, reason: 'l3_perf_input_invalid' });
});

test('evaluatePerfRegression and medianTimingMs satisfy domain invariants against independent oracle', () => {
  assert.equal(typeof l3Gate.evaluatePerfRegression, 'function');
  assert.equal(typeof l3Gate.medianTimingMs, 'function');
  const { evaluatePerfRegression, medianTimingMs } = l3Gate;

  const baselines = [10, 50, 100, 250, 500, 1000];
  const multipliers = [0, 0.5, 0.99, 1.0, 1.05, 1.0999, 1.1, 1.25, 2.0];
  const thresholds = [5, 10, 25];
  const floors = [0, 10, 25, 50];

  for (const baselineMs of baselines) {
    for (const maxRegressionPct of thresholds) {
      for (const minAbsoluteDeltaMs of floors) {
        let prevFailed = false;
        for (const mult of multipliers) {
          const candidateMs = baselineMs * mult;
          const res = evaluatePerfRegression({
            baselineMs,
            candidateMs,
            maxRegressionPct,
            minAbsoluteDeltaMs,
          });
          const expectedDelta = candidateMs - baselineMs;
          const expectedPct = (expectedDelta / baselineMs) * 100;
          const expectedFail = expectedPct >= maxRegressionPct && expectedDelta >= minAbsoluteDeltaMs;

          assert.equal(res.ok, !expectedFail);
          assert.equal(res.reason, expectedFail ? 'l3_perf_regression' : null);
          assert.equal(res.deltaMs, expectedDelta);
          assert.equal(res.maxRegressionPct, maxRegressionPct);
          assert.equal(Number.isFinite(res.regressionPct), true);
          // Monotonicity: once a smaller candidateMs regresses, any larger candidateMs must also regress
          if (prevFailed) {
            assert.equal(res.ok, false);
          }
          prevFailed = !res.ok;
        }
      }
    }
  }

  // Permutation invariance and bounds invariant for medianTimingMs
  const perms = [
    [12, 45, 78, 120, 340],
    [340, 120, 78, 45, 12],
    [78, 340, 12, 120, 45],
    [45, 12, 340, 78, 120],
  ];
  for (const p of perms) {
    const m = medianTimingMs(p);
    assert.equal(m, 78);
    assert.equal(m >= Math.min(...p) && m <= Math.max(...p), true);
  }
});

test('evaluateL3VisualGate wires optional perfBudget without weakening existing visual checks', async () => {
  // 1. Omitting perfBudget preserves original verdict shape without perf field
  const noPerf = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:4173/app',
    checks: [{ viewport: '1440x900' }],
    runner: async () => cleanResult(),
  });
  assert.equal(noPerf.ok, true);
  assert.equal('perf' in noPerf, false);

  // 2. Clean visuals + passing perfBudget passes and attaches perf receipt
  const perfPass = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:4173/app',
    checks: [{ viewport: '1440x900' }],
    perfBudget: { baselineMs: 500, candidateMs: 540 },
    runner: async () => cleanResult(),
  });
  assert.equal(perfPass.ok, true);
  assert.deepEqual(perfPass.violations, []);
  assert.equal(perfPass.perf.ok, true);
  assert.equal(perfPass.perf.regressionPct, 8);

  // 3. Clean visuals + failing perfBudget blocks with l3_perf_regression
  const perfFail = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:4173/app',
    checks: [{ viewport: '1440x900' }],
    perfBudget: { baselineMs: 500, candidateMs: 560 },
    runner: async () => cleanResult(),
  });
  assert.equal(perfFail.ok, false);
  assert.deepEqual(perfFail.checkedViewports, ['1440x900']);
  assert.equal(perfFail.violations.length, 1);
  assert.equal(perfFail.violations[0].code, 'l3_perf_regression');
  assert.equal(perfFail.violations[0].viewport, null);
  assert.equal(perfFail.violations[0].baselineMs, 500);
  assert.equal(perfFail.violations[0].candidateMs, 560);
  assert.equal(perfFail.violations[0].deltaMs, 60);
  assert.equal(perfFail.violations[0].regressionPct, 12);
  assert.equal(perfFail.violations[0].maxRegressionPct, 10);
  assert.match(perfFail.violations[0].detail, /12%/);
  assert.equal(perfFail.perf.ok, false);

  // 4. Failing visual checks + passing perfBudget still blocks on all 4 visual defects
  const visualFailPerfPass = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:4173/app',
    checks: [{ viewport: '1440x900', checkMathRendering: true }],
    perfBudget: { baselineMs: 500, candidateMs: 500 },
    runner: async () => cleanResult({
      consoleErrors: ['ReferenceError: x is not defined'],
      horizontalOverflowPx: 8,
      rawMathDelimitersFound: 2,
      failedAssetRequests: [{ url: '/app.css', status: 500 }],
    }),
  });
  assert.equal(visualFailPerfPass.ok, false);
  assert.equal(visualFailPerfPass.perf.ok, true);
  assert.deepEqual(visualFailPerfPass.violations.map(v => v.code).sort(), [
    'l3_asset_failed',
    'l3_console_error',
    'l3_horizontal_overflow',
    'l3_raw_math_leak',
  ]);

  // 5. Failing visual checks + failing perfBudget reports all visual defects AND l3_perf_regression
  const bothFail = await evaluateL3VisualGate({
    url: 'http://127.0.0.1:4173/app',
    checks: [{ viewport: '1440x900', checkMathRendering: true }],
    perfBudget: { baselineMs: 400, candidateMs: 460 },
    runner: async () => cleanResult({
      consoleErrors: ['TypeError: boom'],
      horizontalOverflowPx: 4,
      rawMathDelimitersFound: 1,
      failedAssetRequests: [{ url: '/img.png', status: 404 }],
    }),
  });
  assert.equal(bothFail.ok, false);
  assert.deepEqual(bothFail.violations.map(v => v.code).sort(), [
    'l3_asset_failed',
    'l3_console_error',
    'l3_horizontal_overflow',
    'l3_perf_regression',
    'l3_raw_math_leak',
  ]);

  // 6. Invalid perfBudget fails closed with l3_perf_input_invalid
  for (const badPerf of [null, { baselineMs: 0, candidateMs: 100 }, { baselineMs: 100, candidateMs: Number.NaN }]) {
    const res = await evaluateL3VisualGate({
      url: 'http://127.0.0.1:4173/app',
      checks: [{ viewport: '1440x900' }],
      perfBudget: badPerf,
      runner: async () => cleanResult(),
    });
    assert.equal(res.ok, false);
    assert.equal(res.violations.length, 1);
    assert.equal(res.violations[0].code, 'l3_perf_input_invalid');
    assert.equal(res.violations[0].viewport, null);
    assert.equal(typeof res.violations[0].detail, 'string');
    assert.equal(res.perf.ok, false);
    assert.equal(res.perf.reason, 'l3_perf_input_invalid');
  }
});
