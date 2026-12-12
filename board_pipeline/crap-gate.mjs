// Operator entry point: node crap-gate.mjs /trusted/job.json
// Job: {worktree, base_sha, candidate_sha, task_id, journal, image, timeoutMs,
// tests: ["relative.test.mjs"], mounts?: <approved offlineDockerRunner mounts>}.
import { execFile, execFileSync } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { analyzeBlastRadius } from './blast-radius.mjs';
import { withOfflineCandidate } from './runtime.mjs';

const exec = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
const js = /\.[cm]?[jt]s$/;
const testPath = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]s$/;
const vendorPath = /(?:^|\/)vendor\//;
const minifiedPath = /\.min\.[cm]?[jt]s$/;

// Vendored third-party libraries and minified bundles are not hand-written
// source: neither CRAP nor mutation analysis applies to them.
export function isAnalyzableJsPath(path) {
  return typeof path === 'string' && js.test(path) && !testPath.test(path) &&
    !vendorPath.test(path) && !minifiedPath.test(path);
}
const fail = code => { throw Object.assign(new Error(code), { code }); };
const MAX_TIMEOUT_MS = 2_147_483_647;
const bounded = { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 };

// Runs in a parser-only child with Node 22's bundled Acorn. Candidate source
// is stdin data, never a module import or executable argument on the host.
function inspectJs(parse, source, path, parseSource) {
  const tokens = [];
  const options = { ecmaVersion: 'latest', locations: true, onToken: tokens };
  function ast(type) {
    return parse(parseSource, { ...options, sourceType: type, allowReturnOutsideFunction: type === 'script' });
  }
  let tree;
  try { tree = ast(/\.c[jt]s$/.test(path) ? 'script' : 'module'); }
  catch (err) {
    if (!/\.[jt]s$/.test(path)) throw err;
    tokens.length = 0;
    tree = ast('script');
  }
  const functions = [], mutants = [];
  const branches = new Set(['IfStatement', 'ForStatement', 'ForOfStatement', 'ForInStatement',
    'WhileStatement', 'DoWhileStatement', 'CatchClause', 'ConditionalExpression', 'LogicalExpression',
    'AssignmentPattern']);
  const replacements = new Map(Object.entries({
    '<': '<=', '<=': '<', '>': '>=', '>=': '>', '===': '!==', '!==': '===',
    '==': '!=', '!=': '==', '&&': '||', '||': '&&', '+': '-', '-': '+',
  }));
  function mutant(start, end, line, replacement) {
    mutants.push({ path, start, end, line, original: source.slice(start, end), replacement });
  }
  function operator(node) {
    let lo = 0, hi = tokens.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (tokens[mid].start < node.left.end) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < tokens.length && tokens[i].end <= node.right.start; i++) {
      const t = tokens[i];
      if (source.slice(t.start, t.end) === node.operator) {
        mutant(t.start, t.end, t.loc.start.line, replacements.get(node.operator));
        return;
      }
    }
  }
  function walk(node, parent, fn) {
    if (!node?.type) return;
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) {
      const inner = { name: node.id?.name ?? parent?.id?.name ?? parent?.key?.name ?? '<anonymous>',
        start: node.loc.start.line, end: node.loc.end.line, complexity: 1, nested: [] };
      if (fn) fn.nested.push([inner.start, inner.end]);
      functions.push(inner);
      fn = inner;
    }
    if (fn && (branches.has(node.type) || (node.type === 'SwitchCase' && node.test) ||
        (node.type === 'AssignmentExpression' && ['&&=', '||=', '??='].includes(node.operator)) ||
        node.optional === true)) fn.complexity++;
    if (['BinaryExpression', 'LogicalExpression'].includes(node.type) && replacements.has(node.operator)) {
      operator(node);
    } else if (node.type === 'Literal' && typeof node.value === 'boolean' &&
        (parent?.key !== node || parent.computed)) {
      mutant(node.start, node.end, node.loc.start.line, String(!node.value));
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) for (const child of value) walk(child, node, fn);
      else if (value && typeof value === 'object' && value.type) walk(value, node, fn);
    }
  }
  walk(tree, null, null);
  return { functions, mutants };
}

export function inspectEditedJs({ path, source, hunks }) {
  if (typeof source !== 'string' || typeof path !== 'string' || !Array.isArray(hunks)) fail('gate_file_invalid');
  const lines = source.split(/\r\n|[\r\n\u2028\u2029]/).length;
  if (!hunks.every(h => Array.isArray(h) && h.length === 2 && h.every(Number.isSafeInteger) &&
      h[1] >= 0 && h[0] >= (h[1] ? 1 : 0) && h[0] <= lines && h[0] + h[1] - 1 <= lines)) fail('gate_hunk_invalid');
  const program = `const {parse}=require('internal/deps/acorn/acorn/dist/acorn');
    const source=require('node:fs').readFileSync(0,'utf8');
    const path=process.argv[1];
    let parseSource=source;
    if(/\\.[cm]?ts$/.test(path)){
      const stripped=require('node:module').stripTypeScriptTypes(source,{mode:'strip'});
      parseSource=source.startsWith('\\uFEFF')&&!stripped.startsWith('\\uFEFF')?'\\uFEFF'+stripped:stripped;
      if(parseSource.length!==source.length)throw new Error('ts_strip_offset_mismatch');
    }
    process.stdout.write(JSON.stringify((${inspectJs})(parse,source,path,parseSource)));`;
  let parsed;
  try {
    parsed = JSON.parse(execFileSync(process.execPath, ['--expose-internals', '-e', program, '--', path],
      { ...bounded, env: {}, input: source, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }));
  } catch (cause) {
    throw new Error('gate_source_unparseable', { cause });
  }
  const owns = (fn, n) => !fn.nested.some(([a, b]) => a < n && n < b);
  const functions = parsed.functions.filter(fn => hunks.some(([start, count]) => {
    if (!count) return fn.start <= start && start < fn.end &&
      !fn.nested.some(([a, b]) => a <= start && start < b);
    for (let n = Math.max(fn.start, start); n <= Math.min(fn.end, start + count - 1); n++) {
      if (owns(fn, n)) return true;
    }
    return false;
  }));
  const mutants = parsed.mutants.filter(m => hunks.some(([s, n]) => s <= m.line && m.line < s + n));
  return { functions, mutants };
}

function baseLegacyComplexityByName(file) {
  if (typeof file.baseSource !== 'string') return new Map();
  const totalLines = file.baseSource.split(/\r\n|[\r\n\u2028\u2029]/).length;
  const baseFns = inspectEditedJs({ path: file.path, source: file.baseSource, hunks: [[1, totalLines]] }).functions;
  const counts = new Map();
  for (const fn of baseFns) {
    if (fn.name && fn.name !== '<anonymous>') counts.set(fn.name, (counts.get(fn.name) ?? 0) + 1);
  }
  const out = new Map();
  for (const fn of baseFns) {
    if (counts.get(fn.name) === 1 && fn.complexity > 30) out.set(fn.name, fn.complexity);
  }
  return out;
}

export async function evaluateCrapGate({ files }, run, inspect = inspectEditedJs) {
  const changed = files.flatMap(file => {
    const legacy = baseLegacyComplexityByName(file);
    return inspect(file).functions.map(f => {
      const legacyBaseComplexity = legacy.get(f.name);
      return { path: file.path, ...f, ...(legacyBaseComplexity !== undefined ? { legacyBaseComplexity } : {}) };
    });
  });
  if (!changed.length) return { ok: true, functions: [] };
  const baseline = await run({ coverage: true });
  if (baseline.exit !== 0 || !(baseline.passed > 0) || !baseline.coverage) {
    const failed = Array.isArray(baseline.failedTests) ? baseline.failedTests.filter(Boolean).slice(0, 5) : [];
    fail(failed.length ? `crap_baseline_invalid: ${failed.join(', ').slice(0, 240)}` : 'crap_baseline_invalid');
  }
  const hits = new Map(Object.entries(baseline.coverage).map(([path, lines]) => [path, new Set(lines)]));
  const functions = changed.map(({ path, name, start, end, nested, complexity, legacyBaseComplexity }) => {
    let total = 0, covered = 0;
    for (let n = start; n <= end; n++) {
      if (nested.some(([a, b]) => a < n && n < b)) continue;
      total++;
      if (hits.get(path)?.has(n)) covered++;
    }
    const coverage = covered / total;
    const crap = complexity ** 2 * (1 - coverage) ** 3 + complexity;
    return { path, name, start, end, complexity, coverage, crap,
      ...(legacyBaseComplexity !== undefined ? { legacyBaseComplexity } : {}) };
  });
  const ok = functions.every(f => f.crap <= 30 ||
    (Number.isSafeInteger(f.legacyBaseComplexity) && f.legacyBaseComplexity > 30 && f.complexity <= f.legacyBaseComplexity + 2));
  return { ok, functions };
}

// This reporter executes in the test-runner parent inside the disposable
// sandbox. Ignore child stdout and the per-file (non-aggregate) summaries.
export async function* reporter(events) {
  let coverage, assertionFailure = false, otherFailure = false;
  const failedTests = [];
  const killFailureTypes = new Set([
    'testCodeFailure',
    'unhandledRejection',
    'uncaughtException',
    'testTimeoutFailure',
    'hookFailed',
  ]);
  const cascadeFailureTypes = new Set(['subtestsFailed', 'cancelledByParent']);
  function isInfraCause(cause) {
    if (cause == null) return false;
    return cause.message === 'mutation_source_mismatch' ||
      ['SyntaxError', 'ReferenceError'].includes(cause.name) ||
      String(cause.code ?? '').startsWith('ERR_MODULE_');
  }
  function isPendingPromiseKill(err, cause) {
    if (err?.failureType !== 'cancelledByParent') return false;
    let pendingPromiseText = '';
    for (const candidate of [cause, cause?.message, err.message]) {
      if (typeof candidate === 'string' && candidate) {
        pendingPromiseText = candidate;
        break;
      }
    }
    return /Promise resolution is still pending/i.test(pendingPromiseText);
  }
  for await (const { type, data } of events) {
    if (type === 'test:fail') {
      const err = data.details?.error;
      const cause = err?.cause;
      const failureType = err?.failureType;
      const infraCause = isInfraCause(cause);
      const pendingPromiseKill = isPendingPromiseKill(err, cause);
      const isCascade = cascadeFailureTypes.has(failureType) && !pendingPromiseKill;
      if (!isCascade && failedTests.length < 10) {
        failedTests.push(String(data.name || data.file || 'unknown').slice(0, 120));
      }
      if (!infraCause && !isCascade &&
          (cause?.code === 'ERR_ASSERTION' || killFailureTypes.has(failureType) || pendingPromiseKill)) {
        assertionFailure = true;
      } else if (!isCascade) otherFailure = true;
    }
    if (type === 'test:coverage') {
      const prefix = `${data.summary.workingDirectory}/`;
      coverage = Object.fromEntries(data.summary.files.filter(f => f.path.startsWith(prefix))
        .map(f => [f.path.slice(prefix.length), f.lines.filter(l => l.count > 0).map(l => l.line)]));
    }
    if (type === 'test:summary' && data.file === undefined) {
      yield JSON.stringify({
        passed: data.counts.passed,
        assertionFailure: assertionFailure && !otherFailure,
        ...(failedTests.length ? { failedTests } : {}),
        coverage,
      });
    }
  }
}
const dataModule = code => `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

export function nodeTestArgv(tests, { coverage, preload } = {}) {
  if (!Array.isArray(tests) || !tests.length || !tests.every(path => typeof path === 'string' &&
      !path.startsWith('-') && !isAbsolute(path) && !path.split('/').some(s => !s || s === '.' || s === '..') &&
      !/[\x00-\x1f\\*?[\]{}]/.test(path) && js.test(path))) fail('gate_tests_invalid');
  return ['node', '--test', `--test-reporter=${dataModule(`export default ${reporter}`)}`,
    ...(coverage ? ['--experimental-test-coverage'] : []), ...(preload ? [`--import=${dataModule(preload)}`] : []),
    '--', ...tests];
}

async function git(worktree, ...args) {
  return (await exec('git', ['--no-replace-objects', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', '-C', worktree, ...args], { ...bounded, env: {
    PATH: process.env.PATH, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_ATTR_SOURCE: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  } })).stdout;
}

async function diffSubject(job, root) {
  const { worktree, base_sha: base, candidate_sha: head } = job;
  await git(worktree, 'merge-base', '--is-ancestor', base, head);
  const diff = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'];
  const paths = (await git(worktree, ...diff, '--name-only', '-z', base, head, '--')).split('\0').filter(Boolean);
  const files = [];
  for (const path of paths.filter(isAnalyzableJsPath)) {
    const absolute = join(root, path);
    const entry = await lstat(absolute).catch(err => err.code === 'ENOENT' ? null : Promise.reject(err));
    if (!entry) continue; // Removed functions have no candidate score or mutant.
    if (!entry.isFile() || await realpath(absolute) !== absolute) fail('gate_source_invalid');
    const patch = await git(worktree, ...diff, '--text', '--no-color', '--unified=0', '--inter-hunk-context=0',
      base, head, '--', path);
    const hunks = Array.from(patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm),
      m => [Number(m[1]), Number(m[2] ?? 1)]);
    if (hunks.length) {
      const baseSource = await git(worktree, 'show', `${base}:${path}`).catch(() => null);
      files.push({ path, source: new TextDecoder('utf-8', { fatal: true }).decode(await readFile(absolute)), hunks,
        ...(baseSource !== null ? { baseSource } : {}) });
    }
  }
  // The standalone mutation CLI needs this classification. The controller
  // has already measured this pair and requests mutation only at high risk.
  return { files, get riskLevel() {
    return analyzeBlastRadius({ repoRoot: root, changedPaths: paths }).riskLevel;
  } };
}

// Only the trusted operator supplies the job, image and test list. Actual test
// execution always goes through the same rootless, read-only L1 Docker runner.
export function runGateJob(job, evaluate, options) {
  return withGateJob(job, options, measure => measure(evaluate));
}

export async function withGateJob(job, options, use) {
  if (!job || !sha.test(job.base_sha) || !sha.test(job.candidate_sha) ||
      !/^[1-9]\d*$/.test(job.task_id) || !isAbsolute(job.worktree ?? '') || !isAbsolute(job.journal ?? '') ||
      !/^sha256:[a-f0-9]{64}$/.test(job.image) || !Number.isSafeInteger(job.timeoutMs) ||
      job.timeoutMs < 1 || job.timeoutMs > MAX_TIMEOUT_MS) {
    fail('gate_job_invalid');
  }
  nodeTestArgv(job.tests);
  const rel = relative(await realpath(job.worktree), await realpath(job.journal));
  if (!rel.startsWith(`..${sep}`) && rel !== '..') fail('gate_journal_inside_candidate');
  return withOfflineCandidate(job, options, async (root, check) => {
    const subject = await diffSubject(job, root);
    const parsed = new Map();
    const inspect = file => {
      if (!parsed.has(file)) parsed.set(file, inspectEditedJs(file));
      return parsed.get(file);
    };
    return use(evaluate => measureGate(job, subject, evaluate, check, inspect));
  });
}

async function measureGate(job, subject, evaluate, check, inspect) {
  const evidence = [];
  let baselineMs = null;
  const gate = await evaluate(subject, async request => {
    const isMutant = request?.mutant !== undefined;
    const timeoutMs = isMutant && baselineMs !== null
      ? Math.min(job.timeoutMs, Math.max(20_000, Math.ceil(baselineMs * 5)))
      : job.timeoutMs;
    const startedAt = Date.now();
    const result = await check({ l1Profile: job.l1Profile ?? 'node', check: {
      cwd: '.', image: job.image, timeoutMs, mounts: job.mounts,
      argv: nodeTestArgv(job.tests, request),
    } });
    const elapsedMs = Date.now() - startedAt;
    if (result.sha !== job.candidate_sha) fail('gate_subject_mismatch');
    evidence.push(result.evidence);
    if (!isMutant && (result.timedOut === true || result.oomKilled === true)) {
      fail('gate_sandbox_failed');
    }
    const mutantHungOrOom = isMutant && (
      result.timedOut === true ||
      result.oomKilled === true
    );
    if (mutantHungOrOom) return { exit: 1, assertionFailure: true, killedByTimeout: true };
    if (![0, 1].includes(result.evidence.exit)) fail('gate_sandbox_failed');
    const reportSource = typeof result.stdout === 'string'
      ? result.stdout
      : await readFile(join(job.journal, result.evidence.file), 'utf8');
    const lastLine = reportSource.trimEnd().split('\n').at(-1) ?? '';
    if (!lastLine) fail('gate_report_missing');
    let report;
    try { report = JSON.parse(lastLine); } catch { fail('gate_report_invalid'); }
    if (!isMutant && result.evidence.exit === 0 && baselineMs === null) baselineMs = Math.max(1000, elapsedMs);
    return { ...report, exit: result.evidence.exit };
  }, inspect);
  return { ...gate, base_sha: job.base_sha, sha: job.candidate_sha, evidence };
}

export async function gateCli(evaluate) {
  if (process.argv.length !== 3) fail('gate_operator_job_required');
  const report = await runGateJob(JSON.parse(await readFile(resolve(process.argv[2]), 'utf8')), evaluate);
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}

if (import.meta.main) await gateCli(evaluateCrapGate);
