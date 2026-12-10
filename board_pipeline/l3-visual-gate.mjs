// Deterministic L3 visual verification gate (DF-REL-03).
// Fail-closed on invalid URLs, malformed runner payloads, timeouts, or errors.

import { performance } from 'node:perf_hooks';

const DEFAULT_CHECKS = Object.freeze([
  Object.freeze({ viewport: '1440x900', width: 1440, height: 900 }),
  Object.freeze({ viewport: '390x844', width: 390, height: 844 }),
]);

const VIEWPORT_RE = /^(\d{1,5})x(\d{1,5})$/;
const MAX_DIMENSION = 16384;
const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_MAX_REGRESSION_PCT = 10;
const MAX_ALLOWED_REGRESSION_PCT = 1000;
const DEFAULT_MIN_ABSOLUTE_DELTA_MS = 25;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function medianTimingMs(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return null;
  }
  const values = new Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    if (!isPositiveFinite(sample)) {
      return null;
    }
    values[i] = sample;
  }
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  if (values.length % 2 === 1) {
    return values[mid];
  }
  return (values[mid - 1] + values[mid]) / 2;
}

export function evaluatePerfRegression(input) {
  if (!isPlainObject(input)) {
    return { ok: false, reason: 'l3_perf_input_invalid' };
  }
  const {
    baselineMs,
    candidateMs,
    maxRegressionPct = DEFAULT_MAX_REGRESSION_PCT,
    minAbsoluteDeltaMs = DEFAULT_MIN_ABSOLUTE_DELTA_MS,
  } = input;

  if (
    !isPositiveFinite(baselineMs) ||
    !isNonNegativeFinite(candidateMs) ||
    !isPositiveFinite(maxRegressionPct) ||
    maxRegressionPct > MAX_ALLOWED_REGRESSION_PCT ||
    !isNonNegativeFinite(minAbsoluteDeltaMs)
  ) {
    return { ok: false, reason: 'l3_perf_input_invalid' };
  }

  const deltaMs = candidateMs - baselineMs;
  const rawRegressionPct = (deltaMs / baselineMs) * 100;
  const regressed = rawRegressionPct >= maxRegressionPct && deltaMs >= minAbsoluteDeltaMs;
  const roundedPct = Number(rawRegressionPct.toFixed(2));
  const regressionPct = roundedPct === 0 ? 0 : roundedPct;

  return {
    ok: !regressed,
    reason: regressed ? 'l3_perf_regression' : null,
    baselineMs,
    candidateMs,
    deltaMs,
    regressionPct,
    maxRegressionPct,
  };
}

function buildPerfViolation(perf) {
  if (perf.reason === 'l3_perf_regression') {
    return {
      code: 'l3_perf_regression',
      viewport: null,
      baselineMs: perf.baselineMs,
      candidateMs: perf.candidateMs,
      deltaMs: perf.deltaMs,
      regressionPct: perf.regressionPct,
      maxRegressionPct: perf.maxRegressionPct,
      detail: `performance regression ${perf.regressionPct}% (+${perf.deltaMs}ms) exceeds ${perf.maxRegressionPct}% budget`,
    };
  }
  return {
    code: perf.reason,
    viewport: null,
    detail: 'invalid performance budget configuration',
  };
}

function applyPerfBudget(perfBudget, violations) {
  if (perfBudget === undefined) return {};
  const perf = evaluatePerfRegression(perfBudget);
  if (!perf.ok) {
    violations.push(buildPerfViolation(perf));
  }
  return { perf };
}

function elapsedMs(start) {
  return Math.max(0, Math.round((performance.now() - start) * 100) / 100);
}

function errorMessage(err) {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'unknown_error');
}

function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0 || /[\x00-\x1f\x7f]/.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function parseViewport(check) {
  if (!isPlainObject(check)) return null;
  if (check.viewport !== undefined) {
    if (typeof check.viewport !== 'string') return null;
    const m = VIEWPORT_RE.exec(check.viewport.trim());
    if (!m) return null;
    const width = Number(m[1]);
    const height = Number(m[2]);
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return null;
    }
    return { viewport: `${width}x${height}`, width, height };
  }
  if (check.width !== undefined || check.height !== undefined) {
    const width = check.width;
    const height = check.height;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
      return null;
    }
    return { viewport: `${width}x${height}`, width, height };
  }
  return { viewport: '1440x900', width: 1440, height: 900 };
}

async function runWithTimeout(fn, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw Object.assign(new Error('l3 runner timeout budget exhausted'), { l3Timeout: true });
  }
  const controller = new AbortController();
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error(`l3 runner timeout after ${timeoutMs}ms`), { l3Timeout: true }));
    }, timeoutMs);
  });
  const work = Promise.resolve().then(() => fn(controller.signal));
  work.catch(() => {});
  try {
    return await Promise.race([work, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function runCustomAssertions(check, result, viewport, violations, deadline, totalTimeoutMs) {
  const specs = [];
  if (typeof check.assert === 'function') {
    specs.push({ name: check.assert.name || 'custom_assertion', fn: check.assert });
  }
  if (check.assertions !== undefined) {
    if (!Array.isArray(check.assertions)) {
      violations.push({
        code: 'l3_runner_failed',
        viewport,
        detail: 'check.assertions must be an array',
      });
      return;
    }
    for (let i = 0; i < check.assertions.length; i++) {
      const entry = check.assertions[i];
      if (typeof entry === 'function') {
        specs.push({ name: entry.name || `assertion_${i}`, fn: entry });
      } else if (isPlainObject(entry) && typeof (entry.fn ?? entry.evaluate) === 'function') {
        specs.push({
          name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : `assertion_${i}`,
          fn: entry.fn ?? entry.evaluate,
        });
      } else {
        violations.push({
          code: 'l3_custom_assertion_failed',
          viewport,
          name: `assertion_${i}`,
          detail: 'invalid custom assertion specification',
        });
      }
    }
  }

  for (const spec of specs) {
    const remainingMs = Math.min(MAX_TIMEOUT_MS, Math.ceil(deadline - performance.now()));
    if (remainingMs <= 0) {
      violations.push({
        code: 'l3_runner_failed',
        viewport,
        name: spec.name,
        detail: `l3 custom assertion timeout budget exhausted (${totalTimeoutMs}ms)`,
      });
      break;
    }
    try {
      const outcome = await runWithTimeout(
        (signal) => spec.fn(result, { viewport, check, signal }),
        remainingMs,
      );
      if (outcome === true) continue;
      if (isPlainObject(outcome) && outcome.ok === true) continue;
      const code = isPlainObject(outcome) && typeof outcome.code === 'string' && outcome.code.trim()
        ? outcome.code.trim()
        : 'l3_custom_assertion_failed';
      const detail = isPlainObject(outcome) && typeof outcome.detail === 'string' && outcome.detail.trim()
        ? outcome.detail.trim()
        : `custom assertion failed: ${spec.name}`;
      violations.push({ code, viewport, name: spec.name, detail });
    } catch (err) {
      if (err?.l3Timeout === true) {
        violations.push({
          code: 'l3_runner_failed',
          viewport,
          name: spec.name,
          detail: `custom assertion timeout (${spec.name}): ${errorMessage(err)}`,
        });
        break;
      }
      violations.push({
        code: 'l3_custom_assertion_failed',
        viewport,
        name: spec.name,
        detail: `custom assertion error (${spec.name}): ${errorMessage(err)}`,
      });
    }
  }

  if (result.customAssertions !== undefined) {
    if (!Array.isArray(result.customAssertions)) {
      violations.push({
        code: 'l3_runner_failed',
        viewport,
        detail: 'result.customAssertions must be an array when present',
      });
      return;
    }
    for (let i = 0; i < result.customAssertions.length; i++) {
      const item = result.customAssertions[i];
      if (!isPlainObject(item) || item.ok !== true) {
        const name = isPlainObject(item) && typeof item.name === 'string' && item.name.trim()
          ? item.name.trim()
          : `runner_assertion_${i}`;
        const detail = isPlainObject(item) && typeof item.detail === 'string' && item.detail.trim()
          ? item.detail.trim()
          : `custom assertion failed: ${name}`;
        violations.push({ code: 'l3_custom_assertion_failed', viewport, name, detail });
      }
    }
  }
}

export async function evaluateL3VisualGate(input) {
  const startedAt = performance.now();
  const violations = [];
  const checkedViewports = [];

  const failInput = (detail) => ({
    ok: false,
    violations: [{ code: 'l3_runner_failed', viewport: null, detail }],
    checkedViewports: [],
    durationMs: elapsedMs(startedAt),
  });

  if (!isPlainObject(input)) {
    return failInput('input must be a plain object');
  }

  const {
    url,
    checks = [],
    runner,
    timeoutMs = 30000,
    perfBudget,
  } = input;

  if (!isSafeHttpUrl(url)) {
    return failInput('url must be a valid http or https URL');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    return failInput(`timeoutMs must be a positive safe integer <= ${MAX_TIMEOUT_MS}`);
  }
  if (typeof runner !== 'function') {
    return failInput('runner function is required');
  }
  if (!Array.isArray(checks)) {
    return failInput('checks must be an array');
  }

  const plan = checks.length > 0 ? checks : DEFAULT_CHECKS;
  const parsedPlan = [];
  for (let i = 0; i < plan.length; i++) {
    const check = plan[i];
    const vp = parseViewport(check);
    if (vp === null) {
      return failInput(`invalid check or viewport at index ${i}`);
    }
    if (check.assert !== undefined && typeof check.assert !== 'function') {
      return failInput(`check.assert must be a function at index ${i}`);
    }
    if (check.checkMathRendering !== undefined && typeof check.checkMathRendering !== 'boolean') {
      return failInput(`check.checkMathRendering must be a boolean at index ${i}`);
    }
    if (check.assertions !== undefined && !Array.isArray(check.assertions)) {
      return failInput(`check.assertions must be an array at index ${i}`);
    }
    parsedPlan.push({ check, ...vp });
  }

  const deadline = startedAt + timeoutMs;

  for (const item of parsedPlan) {
    const remainingMs = Math.min(MAX_TIMEOUT_MS, Math.ceil(deadline - performance.now()));
    if (remainingMs <= 0) {
      violations.push({
        code: 'l3_runner_failed',
        viewport: item.viewport,
        detail: `l3 runner timeout budget exhausted (${timeoutMs}ms)`,
      });
      break;
    }

    let result;
    try {
      result = await runWithTimeout(
        (signal) => runner({
          url,
          check: item.check,
          viewport: item.viewport,
          width: item.width,
          height: item.height,
          timeoutMs: remainingMs,
          signal,
        }),
        remainingMs,
      );
    } catch (err) {
      violations.push({
        code: 'l3_runner_failed',
        viewport: item.viewport,
        detail: errorMessage(err),
      });
      continue;
    }

    if (!isPlainObject(result)) {
      violations.push({
        code: 'l3_runner_failed',
        viewport: item.viewport,
        detail: 'runner must return a plain object payload',
      });
      continue;
    }

    checkedViewports.push(item.viewport);

    if (!Array.isArray(result.consoleErrors)) {
      violations.push({
        code: 'l3_runner_failed',
        viewport: item.viewport,
        detail: 'runner payload missing array consoleErrors',
      });
    } else if (result.consoleErrors.length > 0) {
      violations.push({
        code: 'l3_console_error',
        viewport: item.viewport,
        count: result.consoleErrors.length,
        errors: result.consoleErrors,
        detail: `${result.consoleErrors.length} console error(s) detected`,
      });
    }

    if (typeof result.horizontalOverflowPx !== 'number' ||
        !Number.isFinite(result.horizontalOverflowPx) ||
        result.horizontalOverflowPx < 0) {
      violations.push({
        code: 'l3_runner_failed',
        viewport: item.viewport,
        detail: 'runner payload missing non-negative finite horizontalOverflowPx',
      });
    } else if (result.horizontalOverflowPx > 0) {
      violations.push({
        code: 'l3_horizontal_overflow',
        viewport: item.viewport,
        overflowPx: result.horizontalOverflowPx,
        detail: `horizontal overflow ${result.horizontalOverflowPx}px exceeds 0px`,
      });
    }

    if (!Array.isArray(result.failedAssetRequests)) {
      violations.push({
        code: 'l3_runner_failed',
        viewport: item.viewport,
        detail: 'runner payload missing array failedAssetRequests',
      });
    } else if (result.failedAssetRequests.length > 0) {
      violations.push({
        code: 'l3_asset_failed',
        viewport: item.viewport,
        count: result.failedAssetRequests.length,
        failedAssets: result.failedAssetRequests,
        detail: `${result.failedAssetRequests.length} failed asset request(s) detected`,
      });
    }

    if (item.check.checkMathRendering === true) {
      if (!Number.isSafeInteger(result.rawMathDelimitersFound) || result.rawMathDelimitersFound < 0) {
        violations.push({
          code: 'l3_runner_failed',
          viewport: item.viewport,
          detail: 'runner payload missing non-negative integer rawMathDelimitersFound',
        });
      } else if (result.rawMathDelimitersFound > 0) {
        violations.push({
          code: 'l3_raw_math_leak',
          viewport: item.viewport,
          count: result.rawMathDelimitersFound,
          detail: `${result.rawMathDelimitersFound} raw math delimiter(s) leaked`,
        });
      }
    }

    await runCustomAssertions(item.check, result, item.viewport, violations, deadline, timeoutMs);
  }

  const perfFields = applyPerfBudget(perfBudget, violations);

  return {
    ok: violations.length === 0 && checkedViewports.length === parsedPlan.length,
    violations,
    checkedViewports,
    durationMs: elapsedMs(startedAt),
    ...perfFields,
  };
}
