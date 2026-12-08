#!/usr/bin/env node
// OKF Ontology Freshness Gate: evaluates gitmark health metrics fail-closed.
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(THIS_DIR, '..');
const DEFAULT_GITMARK_PATH = join(THIS_DIR, 'memory-index', 'gitmark.py');

const POLICY_VIOLATION_CODES = new Set([
  'broken_code_links_exceeded',
  'stale_docs_exceeded',
  'okf_coverage_below_min',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPercent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;
}

function extractCountMetric(report, { listKey, countKey }) {
  const hasList = Object.prototype.hasOwnProperty.call(report, listKey);
  const hasCount = Object.prototype.hasOwnProperty.call(report, countKey);
  let fromList = null;
  let items = [];
  if (hasList) {
    const raw = report[listKey];
    if (Array.isArray(raw)) {
      fromList = raw.length;
      items = raw;
    } else if (isNonNegInt(raw)) {
      fromList = raw;
    } else {
      return { valid: false, detail: `${listKey} must be an array or non-negative integer` };
    }
  }
  let fromCount = null;
  if (hasCount) {
    const rawCount = report[countKey];
    if (isNonNegInt(rawCount)) {
      fromCount = rawCount;
    } else {
      return { valid: false, detail: `${countKey} must be a non-negative integer` };
    }
  }
  if (fromList === null && fromCount === null) {
    return { valid: false, detail: `missing required metric ${listKey}` };
  }
  const value = fromList !== null && fromCount !== null
    ? Math.max(fromList, fromCount)
    : (fromCount ?? fromList);
  return { valid: true, value, items };
}

export function evaluateOntologyHealth(
  healthReport,
  { maxBrokenCodeLinks = 0, maxStaleDocs = 0, minOkfCoveragePct = 0 } = {},
) {
  const emptyMetrics = {
    brokenCodeLinks: null,
    staleDocs: null,
    okfCoveragePct: null,
    totalDocs: null,
  };

  if (!isPlainObject(healthReport)) {
    return {
      ok: false,
      violations: [{
        code: 'invalid_health_report',
        detail: 'healthReport must be a non-null plain object',
      }],
      metrics: emptyMetrics,
    };
  }

  const thresholdViolations = [];
  if (!isNonNegInt(maxBrokenCodeLinks)) {
    thresholdViolations.push({
      code: 'invalid_threshold',
      threshold: 'maxBrokenCodeLinks',
      detail: 'maxBrokenCodeLinks must be a non-negative integer',
    });
  }
  if (!isNonNegInt(maxStaleDocs)) {
    thresholdViolations.push({
      code: 'invalid_threshold',
      threshold: 'maxStaleDocs',
      detail: 'maxStaleDocs must be a non-negative integer',
    });
  }
  if (!isPercent(minOkfCoveragePct)) {
    thresholdViolations.push({
      code: 'invalid_threshold',
      threshold: 'minOkfCoveragePct',
      detail: 'minOkfCoveragePct must be a finite number between 0 and 100',
    });
  }
  if (thresholdViolations.length > 0) {
    return {
      ok: false,
      violations: thresholdViolations,
      metrics: emptyMetrics,
    };
  }

  const violations = [];
  const broken = extractCountMetric(healthReport, {
    listKey: 'broken_code_links',
    countKey: 'broken_code_links_count',
  });
  const stale = extractCountMetric(healthReport, {
    listKey: 'stale_docs',
    countKey: 'stale_count',
  });

  if (!broken.valid) {
    violations.push({
      code: 'missing_metric',
      metric: 'broken_code_links',
      detail: broken.detail,
    });
  }
  if (!stale.valid) {
    violations.push({
      code: 'missing_metric',
      metric: 'stale_docs',
      detail: stale.detail,
    });
  }

  const rawCoverage = healthReport.okf_coverage_pct;
  const coverageValid = isPercent(rawCoverage);
  if (!coverageValid) {
    violations.push({
      code: 'missing_metric',
      metric: 'okf_coverage_pct',
      detail: 'okf_coverage_pct must be a finite number between 0 and 100',
    });
  }

  const totalDocs = isNonNegInt(healthReport.total_docs) ? healthReport.total_docs : null;
  const metrics = {
    brokenCodeLinks: broken.valid ? broken.value : null,
    staleDocs: stale.valid ? stale.value : null,
    okfCoveragePct: coverageValid ? rawCoverage : null,
    totalDocs,
  };

  if (violations.length > 0) {
    return { ok: false, violations, metrics };
  }

  if (broken.value > maxBrokenCodeLinks) {
    violations.push({
      code: 'broken_code_links_exceeded',
      actual: broken.value,
      limit: maxBrokenCodeLinks,
      items: broken.items,
    });
  }
  if (stale.value > maxStaleDocs) {
    violations.push({
      code: 'stale_docs_exceeded',
      actual: stale.value,
      limit: maxStaleDocs,
      items: stale.items,
    });
  }
  if (rawCoverage < minOkfCoveragePct) {
    violations.push({
      code: 'okf_coverage_below_min',
      actual: rawCoverage,
      limit: minOkfCoveragePct,
    });
  }

  return {
    ok: violations.length === 0,
    violations,
    metrics,
  };
}

async function defaultGitmarkRunner({ command, args, timeoutMs }) {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    if (typeof err?.code === 'number') {
      return {
        code: err.code,
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message ?? ''),
      };
    }
    throw err;
  }
}

export async function runOntologyHealthGate({
  root = DEFAULT_ROOT,
  gitmarkPath = DEFAULT_GITMARK_PATH,
  maxBrokenCodeLinks = 0,
  maxStaleDocs = 0,
  minOkfCoveragePct = 0,
  timeoutMs = 15_000,
  runner = null,
} = {}) {
  const emptyMetrics = {
    brokenCodeLinks: null,
    staleDocs: null,
    okfCoveragePct: null,
    totalDocs: null,
  };
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) {
    return {
      ok: false,
      violations: [{
        code: 'invalid_root',
        detail: 'root must be a non-empty directory path',
      }],
      metrics: emptyMetrics,
      report: null,
    };
  }
  if (runner === null) {
    let rootStat;
    try {
      rootStat = await stat(root);
    } catch (err) {
      return {
        ok: false,
        violations: [{
          code: 'invalid_root',
          detail: `root directory does not exist: ${root} (${String(err?.code ?? err?.message ?? err)})`,
        }],
        metrics: emptyMetrics,
        report: null,
      };
    }
    if (!rootStat.isDirectory()) {
      return {
        ok: false,
        violations: [{
          code: 'invalid_root',
          detail: `root path is not a directory: ${root}`,
        }],
        metrics: emptyMetrics,
        report: null,
      };
    }
  }
  const args = [gitmarkPath, 'health', '--json', '--', root];
  const execRunner = runner ?? defaultGitmarkRunner;
  let res;
  try {
    res = await execRunner({
      command: 'python3',
      args,
      root,
      gitmarkPath,
      timeoutMs,
    });
  } catch (err) {
    return {
      ok: false,
      violations: [{
        code: 'gitmark_runner_failed',
        detail: String(err?.message ?? err),
      }],
      metrics: emptyMetrics,
      report: null,
    };
  }

  if (!isPlainObject(res) || typeof res.code !== 'number') {
    return {
      ok: false,
      violations: [{
        code: 'gitmark_runner_failed',
        detail: 'runner must return an object with numeric code',
      }],
      metrics: emptyMetrics,
      report: null,
    };
  }

  if (res.code !== 0) {
    return {
      ok: false,
      violations: [{
        code: 'gitmark_health_failed',
        exitCode: res.code,
        detail: String(res.stderr || res.stdout || `gitmark health exited with code ${res.code}`).trim(),
      }],
      metrics: emptyMetrics,
      report: null,
    };
  }

  let report;
  try {
    report = JSON.parse(String(res.stdout ?? ''));
  } catch (err) {
    return {
      ok: false,
      violations: [{
        code: 'invalid_health_json',
        detail: String(err?.message ?? err),
      }],
      metrics: emptyMetrics,
      report: null,
    };
  }

  const evaluation = evaluateOntologyHealth(report, {
    maxBrokenCodeLinks,
    maxStaleDocs,
    minOkfCoveragePct,
  });
  return { ...evaluation, report };
}

function parseNumericOption(raw, name, { integer = false } = {}) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`invalid_option_${name}`);
  }
  const num = Number(raw.trim());
  if (!Number.isFinite(num)) {
    throw new Error(`invalid_option_${name}`);
  }
  if (integer && !Number.isInteger(num)) {
    throw new Error(`invalid_option_${name}`);
  }
  return num;
}

function formatUsage() {
  return [
    'Usage: node ops/docs-fresh.mjs --ontology-health [options]',
    'Options:',
    '  --ontology-health            Run OKF ontology health gate via gitmark.py',
    '  --root <dir>                 Repository root directory',
    '  --max-broken-code-links <n>  Maximum allowed broken code links (default: 0)',
    '  --max-stale-docs <n>         Maximum allowed stale docs (default: 0)',
    '  --min-okf-coverage-pct <n>   Minimum required OKF coverage percent (default: 0)',
    '  --json                       Emit JSON output',
    '  -h, --help                   Show this help message',
    '',
  ].join('\n');
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    runner = null,
    gitmarkPath = DEFAULT_GITMARK_PATH,
    defaultRoot = DEFAULT_ROOT,
    stdout = text => process.stdout.write(text),
    stderr = text => process.stderr.write(text),
  } = {},
) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'ontology-health': { type: 'boolean', default: false },
        root: { type: 'string' },
        'max-broken-code-links': { type: 'string' },
        'max-stale-docs': { type: 'string' },
        'min-okf-coverage-pct': { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (err) {
    stderr(`docs-fresh error: ${String(err?.message ?? err)}\n`);
    return 2;
  }

  const { values } = parsed;
  if (values.help) {
    stdout(formatUsage());
    return 0;
  }
  if (!values['ontology-health']) {
    stderr('docs-fresh error: --ontology-health flag is required\n');
    stderr(formatUsage());
    return 2;
  }

  let maxBrokenCodeLinks = 0;
  let maxStaleDocs = 0;
  let minOkfCoveragePct = 0;
  try {
    const parsedBroken = parseNumericOption(values['max-broken-code-links'], 'max-broken-code-links', { integer: true });
    const parsedStale = parseNumericOption(values['max-stale-docs'], 'max-stale-docs', { integer: true });
    const parsedCov = parseNumericOption(values['min-okf-coverage-pct'], 'min-okf-coverage-pct');
    if (parsedBroken !== undefined) maxBrokenCodeLinks = parsedBroken;
    if (parsedStale !== undefined) maxStaleDocs = parsedStale;
    if (parsedCov !== undefined) minOkfCoveragePct = parsedCov;
  } catch (err) {
    stderr(`docs-fresh error: ${String(err?.message ?? err)}\n`);
    return 2;
  }

  const root = values.root !== undefined
    ? (values.root.trim() ? resolve(values.root) : values.root)
    : defaultRoot;
  const result = await runOntologyHealthGate({
    root,
    gitmarkPath,
    maxBrokenCodeLinks,
    maxStaleDocs,
    minOkfCoveragePct,
    runner,
  });

  const payload = {
    ok: result.ok,
    violations: result.violations,
    metrics: result.metrics,
  };

  if (values.json) {
    stdout(`${JSON.stringify(payload)}\n`);
  } else {
    const status = result.ok ? 'PASS' : 'FAIL';
    const m = result.metrics;
    stdout(
      `ontology-health: ${status} ` +
      `(broken_code_links=${m.brokenCodeLinks}, stale_docs=${m.staleDocs}, okf_coverage_pct=${m.okfCoveragePct})\n`,
    );
    for (const v of result.violations) {
      stdout(`  - ${v.code}: ${JSON.stringify(v)}\n`);
    }
  }

  if (result.ok) return 0;
  const onlyPolicyViolations = result.violations.length > 0 &&
    result.violations.every(v => POLICY_VIOLATION_CODES.has(v.code));
  return onlyPolicyViolations ? 1 : 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
