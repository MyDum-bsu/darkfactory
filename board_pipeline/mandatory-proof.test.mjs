import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { evaluateL3VisualGate } from './l3-visual-gate.mjs';
import * as mandatoryProofModule from './mandatory-proof.mjs';

const exec = promisify(execFile);

function withMutationEnv(value, fn) {
  const prev = process.env.DF_MUTATION_CONCURRENCY;
  if (value === undefined) delete process.env.DF_MUTATION_CONCURRENCY;
  else process.env.DF_MUTATION_CONCURRENCY = value;
  const restore = () => {
    if (prev === undefined) delete process.env.DF_MUTATION_CONCURRENCY;
    else process.env.DF_MUTATION_CONCURRENCY = prev;
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

test('DEFAULT_MUTATION_CONCURRENCY is exported as 2', () => {
  assert.equal(mandatoryProofModule.DEFAULT_MUTATION_CONCURRENCY, 2);
});

test('resolveMutationConcurrency handles default, valid, clamped, and invalid env values', () => {
  assert.equal(typeof mandatoryProofModule.resolveMutationConcurrency, 'function');
  const { DEFAULT_MUTATION_CONCURRENCY, resolveMutationConcurrency } = mandatoryProofModule;

  // Missing, null, undefined, or empty env values fall back to default (2).
  assert.equal(resolveMutationConcurrency({}), DEFAULT_MUTATION_CONCURRENCY);
  assert.equal(resolveMutationConcurrency(null), DEFAULT_MUTATION_CONCURRENCY);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: undefined }), 2);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: null }), 2);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '' }), 2);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '   \t\n ' }), 2);

  // Valid values 1..4 (including surrounding whitespace) are preserved.
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '1' }), 1);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '2' }), 2);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '3' }), 3);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '4' }), 4);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: ' 1 ' }), 1);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '\t3\n' }), 3);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '  4  ' }), 4);

  // Values above 4 clamp cleanly to 4.
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '5' }), 4);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '8' }), 4);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '16' }), 4);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '99' }), 4);
  assert.equal(resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: '999999999999999999999' }), 4);

  // Invalid values fall back to default (2).
  const invalidValues = [
    '0',
    '-1',
    '-2',
    'abc',
    '2.5',
    '01',
    '02',
    '+2',
    '1e2',
    '2px',
    '2 3',
    null,
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    true,
    false,
    {},
    ['3'],
    Object.create(null),
  ];
  for (const raw of invalidValues) {
    assert.equal(
      resolveMutationConcurrency({ DF_MUTATION_CONCURRENCY: raw }),
      2,
      `expected fallback 2 for ${Object.prototype.toString.call(raw)}`,
    );
  }
});

test('resolveMutationConcurrency defaults to process.env when called without arguments', () => {
  assert.equal(typeof mandatoryProofModule.resolveMutationConcurrency, 'function');
  const { resolveMutationConcurrency } = mandatoryProofModule;

  withMutationEnv(undefined, () => {
    assert.equal(resolveMutationConcurrency(), 2);
  });
  withMutationEnv('3', () => {
    assert.equal(resolveMutationConcurrency(), 3);
  });
  withMutationEnv('16', () => {
    assert.equal(resolveMutationConcurrency(), 4);
  });
  withMutationEnv('0', () => {
    assert.equal(resolveMutationConcurrency(), 2);
  });
});

test('resolveMutationConcurrency invariant: always returns a safe integer in [1, 4]', () => {
  assert.equal(typeof mandatoryProofModule.resolveMutationConcurrency, 'function');
  const { resolveMutationConcurrency } = mandatoryProofModule;

  const domain = [
    undefined,
    null,
    {},
    { DF_MUTATION_CONCURRENCY: undefined },
    { DF_MUTATION_CONCURRENCY: null },
    { DF_MUTATION_CONCURRENCY: '' },
    { DF_MUTATION_CONCURRENCY: '   ' },
    { DF_MUTATION_CONCURRENCY: '0' },
    { DF_MUTATION_CONCURRENCY: '-1' },
    { DF_MUTATION_CONCURRENCY: '-99' },
    { DF_MUTATION_CONCURRENCY: '00' },
    { DF_MUTATION_CONCURRENCY: '03' },
    { DF_MUTATION_CONCURRENCY: '1.0' },
    { DF_MUTATION_CONCURRENCY: '2.5' },
    { DF_MUTATION_CONCURRENCY: 'abc' },
    { DF_MUTATION_CONCURRENCY: '1' },
    { DF_MUTATION_CONCURRENCY: '2' },
    { DF_MUTATION_CONCURRENCY: '3' },
    { DF_MUTATION_CONCURRENCY: '4' },
    { DF_MUTATION_CONCURRENCY: '5' },
    { DF_MUTATION_CONCURRENCY: '8' },
    { DF_MUTATION_CONCURRENCY: '99' },
    { DF_MUTATION_CONCURRENCY: ' 2 ' },
    { DF_MUTATION_CONCURRENCY: '\n 12 \t' },
    { DF_MUTATION_CONCURRENCY: '9'.repeat(400) },
  ];

  withMutationEnv(undefined, () => {
    for (const env of domain) {
      const actual = resolveMutationConcurrency(env);
      assert.equal(Number.isSafeInteger(actual), true);
      assert.ok(actual >= 1 && actual <= 4, `out of range [1, 4]: ${actual}`);
      const raw = env?.DF_MUTATION_CONCURRENCY;
      const trimmed = typeof raw === 'string' ? raw.trim() : '';
      const expected = /^[1-9]\d*$/.test(trimmed) ? Math.min(4, Math.max(1, Number.parseInt(trimmed, 10))) : 2;
      assert.equal(actual, expected);
    }
  });
});

test('mandatoryProof respects DF_MUTATION_CONCURRENCY and bounded io.mutationConcurrency', async t => {
  const { mandatoryProof, verifyMandatoryProof } = mandatoryProofModule;
  const root = await mkdtemp(join(tmpdir(), 'mandatory-proof-conc-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const worktree = join(root, 'repo');
  const journal = join(root, 'journal');
  await mkdir(join(worktree, 'board_pipeline'), { recursive: true });
  await mkdir(journal, { recursive: true });

  const git = async (...args) => (await exec('git', [
    '-C', worktree,
    '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=/dev/null',
    ...args,
  ])).stdout.trim();

  await git('init', '-q');
  await git('commit', '--allow-empty', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');

  const sourcePath = 'board_pipeline/flags.mjs';
  await writeFile(
    join(worktree, sourcePath),
    'export function flags() {\n  return [true, false, true, false, true, false];\n}\n',
  );
  await writeFile(
    join(worktree, 'flags.test.mjs'),
    [
      "import assert from 'node:assert/strict';",
      "import test from 'node:test';",
      `import { flags } from './${sourcePath}';`,
      "test('flags', () => assert.deepEqual(flags(), [true, false, true, false, true, false]));",
    ].join('\n'),
  );
  await git('add', '.');
  await git('commit', '-qm', 'add six boolean mutants');
  const candidate_sha = await git('rev-parse', 'HEAD');

  const binding = {
    worktree,
    base_sha,
    candidate_sha,
    task_id: '247735',
  };
  const image = `sha256:${'b'.repeat(64)}`;
  const profile = {
    checks: [{ image, timeoutMs: 10_000 }],
    proofTests: ['flags.test.mjs'],
  };

  async function runWithTracking({ envValue, mutationConcurrency }) {
    let activeMutants = 0;
    let peakMutants = 0;
    let mutantRuns = 0;

    const execDocker = async (bin, args) => {
      assert.equal(bin, 'docker');
      if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
      if (args[0] === 'rm') return { stdout: '', stderr: '' };
      assert.equal(args[0], 'run');
      const argv = args.slice(args.indexOf(image) + 1);
      if (argv.includes('--experimental-test-coverage')) {
        return {
          stdout: `${JSON.stringify({
            passed: 1,
            assertionFailure: false,
            coverage: { [sourcePath]: [1, 2, 3] },
          })}\n`,
          stderr: '',
        };
      }
      const isMutant = argv.some(arg => arg.startsWith('--import=data:'));
      if (!isMutant) {
        return {
          stdout: `${JSON.stringify({ passed: 1, assertionFailure: false })}\n`,
          stderr: '',
        };
      }
      mutantRuns++;
      activeMutants++;
      peakMutants = Math.max(peakMutants, activeMutants);
      await new Promise(resolve => setTimeout(resolve, 120));
      activeMutants--;
      throw Object.assign(new Error('mutant killed'), {
        code: 1,
        stdout: `${JSON.stringify({ passed: 0, assertionFailure: true })}\n`,
        stderr: '',
      });
    };

    const io = {
      journal,
      git,
      execDocker,
      ...(mutationConcurrency !== undefined ? { mutationConcurrency } : {}),
    };
    const proof = await withMutationEnv(envValue, () => mandatoryProof(binding, profile, io));
    assert.equal(verifyMandatoryProof(proof, binding), true);
    assert.equal(mutantRuns, 6);
    return { proof, peakMutants };
  }

  const cases = [
    { label: 'default when DF_MUTATION_CONCURRENCY is unset', envValue: undefined, expectedPeak: 2 },
    { label: 'configured env DF_MUTATION_CONCURRENCY=3', envValue: '3', expectedPeak: 3 },
    { label: 'clamped env DF_MUTATION_CONCURRENCY=16', envValue: '16', expectedPeak: 4 },
    { label: 'io.mutationConcurrency=1 overrides env', envValue: '3', mutationConcurrency: 1, expectedPeak: 1 },
    { label: 'io.mutationConcurrency=4 overrides env', envValue: '2', mutationConcurrency: 4, expectedPeak: 4 },
    { label: 'io.mutationConcurrency=0 falls back to env/default', envValue: undefined, mutationConcurrency: 0, expectedPeak: 2 },
    { label: 'io.mutationConcurrency=5 falls back to env/default', envValue: undefined, mutationConcurrency: 5, expectedPeak: 2 },
    { label: 'non-integer io.mutationConcurrency falls back to env', envValue: '3', mutationConcurrency: 2.5, expectedPeak: 3 },
  ];

  for (const c of cases) {
    const { peakMutants } = await runWithTracking(c);
    assert.equal(peakMutants, c.expectedPeak, `${c.label}: expected peak ${c.expectedPeak}, got ${peakMutants}`);
  }
});

test('verifyMandatoryProof requires no crap/mutation gates for commits touching only vendored or minified JS', () => {
  const { verifyMandatoryProof } = mandatoryProofModule;
  const base_sha = 'a'.repeat(40);
  const candidate_sha = 'b'.repeat(40);
  const binding = { base_sha, candidate_sha };

  // Vendor-only or minified-only changes require neither crap nor mutation, even when high-risk.
  for (const path of ['src/web/vendor/katex/katex.min.js', 'vendor/lib.js', 'dist/app.min.mjs']) {
    for (const high of [false, true]) {
      assert.equal(verifyMandatoryProof({
        sha: candidate_sha,
        base_sha,
        plan: { changedPaths: [path], high },
        required: [],
      }, binding), true, `expected no gates required for ${path} (high=${high})`);
    }
  }

  // Mixed changes that include a normal source file still strictly require crap (+ mutation when high).
  for (const path of ['src/web/chapter-reader.js', 'board_pipeline/foo.mjs']) {
    assert.equal(verifyMandatoryProof({
      sha: candidate_sha,
      base_sha,
      plan: { changedPaths: ['vendor/lib.js', path], high: false },
      required: [],
    }, binding), false, `expected crap required for mixed change with ${path}`);
    assert.equal(verifyMandatoryProof({
      sha: candidate_sha,
      base_sha,
      plan: { changedPaths: ['vendor/lib.js', path], high: false },
      required: ['crap'],
      crap: { ok: true, sha: candidate_sha, base_sha, functions: [] },
    }, binding), true, `expected valid crap proof for mixed change with ${path}`);
    assert.equal(verifyMandatoryProof({
      sha: candidate_sha,
      base_sha,
      plan: { changedPaths: [path], high: true },
      required: ['crap'],
      crap: { ok: true, sha: candidate_sha, base_sha, functions: [] },
    }, binding), false, `expected mutation also required for high-risk ${path}`);
  }
});


const L3_BASE_SHA = 'a'.repeat(40);
const L3_CANDIDATE_SHA = 'b'.repeat(40);
const l3Binding = () => ({ base_sha: L3_BASE_SHA, candidate_sha: L3_CANDIDATE_SHA });
const l3Plan = () => ({ changedPaths: ['web/app.css'], high: false });
const cleanVisualPayload = () => ({
  consoleErrors: [],
  horizontalOverflowPx: 0,
  failedAssetRequests: [],
  rawMathDelimitersFound: 0,
});
const enabledL3Profile = (overrides = {}) => ({
  l3Visual: {
    enabled: true,
    url: 'http://127.0.0.1:4173/app',
    checks: [{ viewport: '800x600' }],
    ...overrides,
  },
});

test('mandatoryProof leaves profiles without enabled l3Visual completely unchanged', async () => {
  const { mandatoryProof, verifyMandatoryProof } = mandatoryProofModule;
  const binding = l3Binding();
  let runnerCalls = 0;
  const io = {
    plan: l3Plan(),
    l3VisualRunner: async () => {
      runnerCalls++;
      return cleanVisualPayload();
    },
  };

  for (const profile of [
    {},
    { l3Visual: undefined },
    { l3Visual: {} },
    { l3Visual: { enabled: false, url: 'http://127.0.0.1:4173/app' } },
    { l3Visual: { enabled: 'true', url: 'http://127.0.0.1:4173/app' } },
  ]) {
    const proof = await mandatoryProof(binding, profile, io);
    assert.deepEqual(proof.required, []);
    assert.equal('l3_visual' in proof, false);
    assert.equal(verifyMandatoryProof(proof, binding, profile), true);
    assert.equal(verifyMandatoryProof(proof, binding), true);
  }
  assert.equal(runnerCalls, 0);
});

test('mandatoryProof wires enabled l3Visual through direct runner and passes visual plus perf budget', async () => {
  const { mandatoryProof, verifyMandatoryProof } = mandatoryProofModule;
  const binding = l3Binding();
  const profile = enabledL3Profile({
    perfBudget: { baselineMs: 500, candidateMs: 540 },
  });
  const seen = [];
  const proof = await mandatoryProof(binding, profile, {
    plan: l3Plan(),
    l3VisualRunner: async args => {
      seen.push(args);
      return cleanVisualPayload();
    },
  });

  assert.deepEqual(proof.required, ['l3_visual']);
  assert.equal(proof.l3_visual.ok, true);
  assert.deepEqual(proof.l3_visual.violations, []);
  assert.deepEqual(proof.l3_visual.checkedViewports, ['800x600']);
  assert.equal(proof.l3_visual.perf.ok, true);
  assert.equal(proof.l3_visual.perf.regressionPct, 8);
  assert.equal(proof.l3_visual.sha, binding.candidate_sha);
  assert.equal(proof.l3_visual.base_sha, binding.base_sha);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, profile.l3Visual.url);
  assert.equal(seen[0].viewport, '800x600');
  assert.equal(verifyMandatoryProof(proof, binding, profile), true);
  assert.equal(verifyMandatoryProof(proof, binding), true);
});

test('mandatoryProof prefers io.runL3VisualGate and passes binding, config, and evaluator', async () => {
  const { mandatoryProof, verifyMandatoryProof } = mandatoryProofModule;
  const binding = l3Binding();
  const profile = enabledL3Profile();
  let hookArgs = null;
  let directRunnerCalls = 0;
  const proof = await mandatoryProof(binding, profile, {
    plan: l3Plan(),
    runL3VisualGate: async (...args) => {
      hookArgs = args;
      return evaluateL3VisualGate({ ...profile.l3Visual, runner: async () => cleanVisualPayload() });
    },
    l3VisualRunner: async () => {
      directRunnerCalls++;
      return cleanVisualPayload();
    },
  });

  assert.equal(directRunnerCalls, 0);
  assert.notEqual(hookArgs, null);
  assert.equal(hookArgs.length, 3);
  assert.equal(hookArgs[0], binding);
  assert.equal(hookArgs[1], profile.l3Visual);
  assert.equal(hookArgs[2], evaluateL3VisualGate);
  assert.deepEqual(proof.required, ['l3_visual']);
  assert.equal(proof.l3_visual.ok, true);
  assert.equal(proof.l3_visual.sha, binding.candidate_sha);
  assert.equal(proof.l3_visual.base_sha, binding.base_sha);
  assert.equal(verifyMandatoryProof(proof, binding, profile), true);
});

test('mandatoryProof records visual and perf regression failures without weakening either gate', async () => {
  const { mandatoryProof, verifyMandatoryProof } = mandatoryProofModule;
  const binding = l3Binding();
  const profile = enabledL3Profile({
    checks: [{ viewport: '800x600', checkMathRendering: true }],
    perfBudget: { baselineMs: 400, candidateMs: 460 },
  });
  const proof = await mandatoryProof(binding, profile, {
    plan: l3Plan(),
    l3VisualRunner: async () => ({
      consoleErrors: ['ReferenceError: app is not defined'],
      horizontalOverflowPx: 7,
      failedAssetRequests: [{ url: '/app.css', status: 500 }],
      rawMathDelimitersFound: 2,
    }),
  });

  assert.deepEqual(proof.required, ['l3_visual']);
  assert.equal(proof.l3_visual.ok, false);
  assert.equal(proof.l3_visual.sha, binding.candidate_sha);
  assert.equal(proof.l3_visual.base_sha, binding.base_sha);
  assert.deepEqual(proof.l3_visual.violations.map(v => v.code).sort(), [
    'l3_asset_failed',
    'l3_console_error',
    'l3_horizontal_overflow',
    'l3_perf_regression',
    'l3_raw_math_leak',
  ]);
  assert.equal(proof.l3_visual.perf.ok, false);
  assert.equal(proof.l3_visual.perf.reason, 'l3_perf_regression');
  assert.equal(verifyMandatoryProof(proof, binding, profile), false);
});

test('mandatoryProof fails closed when enabled l3Visual has no runner', async () => {
  const { mandatoryProof, verifyMandatoryProof } = mandatoryProofModule;
  const binding = l3Binding();
  const profile = enabledL3Profile();
  const proof = await mandatoryProof(binding, profile, { plan: l3Plan() });

  assert.deepEqual(proof.required, ['l3_visual']);
  assert.deepEqual(proof.l3_visual, {
    ok: false,
    reason: 'l3_visual_runner_missing',
    violations: ['l3_visual_runner_missing'],
    sha: binding.candidate_sha,
    base_sha: binding.base_sha,
  });
  assert.equal(verifyMandatoryProof(proof, binding, profile), false);
});

test('verifyMandatoryProof accepts a valid l3_visual receipt and rejects tampering', () => {
  const { verifyMandatoryProof } = mandatoryProofModule;
  const binding = l3Binding();
  const profile = enabledL3Profile();
  const valid = {
    sha: binding.candidate_sha,
    base_sha: binding.base_sha,
    plan: l3Plan(),
    required: ['l3_visual'],
    l3_visual: {
      ok: true,
      violations: [],
      sha: binding.candidate_sha,
      base_sha: binding.base_sha,
    },
  };

  assert.equal(verifyMandatoryProof(valid, binding, profile), true);
  assert.equal(verifyMandatoryProof(valid, binding), true);
  assert.equal(verifyMandatoryProof(valid, binding, {}), false);

  assert.equal(verifyMandatoryProof({ ...valid, required: [] }, binding, profile), false);
  const tamperedProofs = [
    { ...valid, l3_visual: undefined },
    { ...valid, sha: 'c'.repeat(40) },
    { ...valid, base_sha: 'c'.repeat(40) },
    { ...valid, l3_visual: { ...valid.l3_visual, ok: false } },
    { ...valid, l3_visual: { ...valid.l3_visual, sha: 'c'.repeat(40) } },
    { ...valid, l3_visual: { ...valid.l3_visual, base_sha: 'c'.repeat(40) } },
    { ...valid, l3_visual: { ...valid.l3_visual, violations: ['l3_console_error'] } },
    { ...valid, l3_visual: { ...valid.l3_visual, violations: 'not-an-array' } },
  ];
  for (const [index, proof] of tamperedProofs.entries()) {
    assert.equal(verifyMandatoryProof(proof, binding, profile), false, `tampered proof ${index} must reject`);
    assert.equal(verifyMandatoryProof(proof, binding), false, `tampered proof ${index} must reject without profile`);
  }
});

test('summarizeMandatoryProofFailure preserves crap, mutation, and tlc failure details', () => {
  const { summarizeMandatoryProofFailure } = mandatoryProofModule;
  const summary = summarizeMandatoryProofFailure({
    crap: {
      ok: false,
      functions: [
        { path: 'src/low.js', name: 'low', start: 1, complexity: 2, coverage: 1, crap: 2 },
        { path: 'src/high.js', name: 'high', start: 10, complexity: 8, coverage: 0, crap: 72 },
        { path: 'src/legacy-ok.js', name: 'legacyOk', start: 20, complexity: 42, coverage: 0, crap: 1806, legacyBaseComplexity: 41 },
        { path: 'src/legacy-grew.js', name: 'legacyGrew', start: 30, complexity: 46, coverage: 0, crap: 2162, legacyBaseComplexity: 41 },
      ],
    },
    mutation: {
      ok: false,
      killed: 1,
      total: 2,
      results: [
        { path: 'src/a.js', line: 9, original: '===', replacement: '!==', killed: false },
        { path: 'src/a.js', line: 12, original: '+', replacement: '-', killed: true },
      ],
    },
    tlc: { ok: false },
  });

  assert.deepEqual(summary, {
    crap: {
      ok: false,
      failedFunctions: [
        { path: 'src/high.js', name: 'high', start: 10, complexity: 8, coverage: 0, crap: 72 },
        { path: 'src/legacy-grew.js', name: 'legacyGrew', start: 30, complexity: 46, coverage: 0, crap: 2162, legacyBaseComplexity: 41 },
      ],
    },
    mutation: {
      ok: false,
      killed: 1,
      total: 2,
      rate: 0.5,
      survivingByFile: [{ path: 'src/a.js', surviving: 1, total: 2, lines: [9] }],
      survivingSamples: [{ path: 'src/a.js', line: 9, original: '===', replacement: '!==' }],
    },
    tlc: { ok: false },
  });
});

test('summarizeMandatoryProofFailure summarizes l3_visual failures with bounded violations and reason', () => {
  const { summarizeMandatoryProofFailure } = mandatoryProofModule;
  const violations = Array.from({ length: 12 }, (_, i) => `violation_${i}`);

  assert.deepEqual(summarizeMandatoryProofFailure({
    l3_visual: { ok: false, violations, reason: 'l3_visual_runner_missing' },
  }), {
    l3_visual: {
      ok: false,
      violations: violations.slice(0, 10),
      reason: 'l3_visual_runner_missing',
    },
  });
  assert.deepEqual(summarizeMandatoryProofFailure({
    l3_visual: { ok: false, violations: 'malformed' },
  }), {
    l3_visual: { ok: false, violations: [] },
  });
  assert.deepEqual(summarizeMandatoryProofFailure({ l3_visual: { ok: true, violations: [] } }), {});
  assert.deepEqual(summarizeMandatoryProofFailure({}), {});
});

test('affected L1 takes the full reverse closure at the reviewed SHA and widens when a deleted path has no graph', async t => {
  const worktree = await mkdtemp(join(tmpdir(), 'proof-graph-'));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  const git = async (...args) => (await exec('git', ['-C', worktree, '-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=Fixture', '-c', 'user.email=proof@invalid', '-c', 'commit.gpgsign=false', ...args])).stdout.trim();
  const put = (file, body) => writeFile(join(worktree, file), body);
  const commit = async () => {
    await git('add', '-A');
    await git('commit', '-qm', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  await git('init', '-q');
  await put('entry.js', 'export default 1');
  await put('gone.js', 'export default 1');
  await put('direct.test.js', "import './entry.js'");
  await put('layer.js', "export * from './entry.js'");
  await put('consumer.js', "import('./layer.js')");
  await put('deep.test.js', "import './consumer.js'");
  const base_sha = await commit();
  await put('entry.js', 'export default 2');
  const candidate_sha = await commit();
  await rm(join(worktree, 'gone.js'));
  const deleted = await commit();
  await put('layer.js', 'uncommitted');
  let measured;
  const plan = await mandatoryProofModule.proofPlanFor({ base_sha, candidate_sha, worktree }, r => { measured = r; });
  assert.deepEqual(plan.affectedTests, ['deep.test.js', 'direct.test.js']);
  assert.equal(plan.suite, 'affected');
  assert.equal(measured.risk.unindexed, false);
  assert.equal(measured.candidate, candidate_sha);
  assert.equal(measured.base, base_sha);
  const mixed = await mandatoryProofModule.proofPlanFor({ base_sha, candidate_sha: deleted, worktree });
  assert.deepEqual(mixed.affectedTests, plan.affectedTests);
  assert.equal(mixed.suite, 'full');
});
