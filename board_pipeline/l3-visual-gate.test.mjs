import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateL3VisualGate } from './l3-visual-gate.mjs';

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
