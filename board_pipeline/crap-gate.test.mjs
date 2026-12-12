import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';

const gate = new URL('./crap-gate.mjs', import.meta.url);
test('CRAP: changed functions only; 30 passes and an uncovered sixth path fails', async () => {
  assert.ok(existsSync(gate), 'the diff-scoped CRAP check must be available');
  const { evaluateCrapGate } = await import(gate);
  const fn = (name, n) => `function ${name}(x) { ${'if (x) x--; '.repeat(n)}return x; }`;
  const file = { path: 'a.js', source: [fn('untouched', 32), fn('edge', 4), fn('over', 5)].join('\n'), hunks: [[2, 2]] };
  const report = await evaluateCrapGate({ files: [file] }, async () => ({ exit: 0, passed: 1, coverage: {} }));
  assert.equal(report.ok, false);
  assert.deepEqual(report.functions.map(f => [f.name, f.complexity, f.coverage, f.crap]), [['edge', 5, 0, 30], ['over', 6, 0, 42]]);
  const covered = await evaluateCrapGate({ files: [file] }, async () => ({ exit: 0, passed: 1, coverage: { 'a.js': [2, 3] } }));
  assert.equal(covered.ok, true);
  assert.deepEqual(covered.functions.map(f => f.crap), [5, 6]);
});

test('CRAP: deletions within a surviving function count, deletions between functions do not', async () => {
  assert.ok(existsSync(gate), 'the CRAP check must bind deletion hunks');
  const { evaluateCrapGate } = await import(gate);
  const file = { path: 'a.js', source: 'function f(x) {\n if (x < 0) x = -x;\n return x;\n}\nfunction g() {}', hunks: [[1, 0], [4, 0]] };
  const run = async () => ({ exit: 0, passed: 2, coverage: { 'a.js': [1, 2] } });
  const report = await evaluateCrapGate({ files: [file] }, run);
  assert.deepEqual(report.functions.map(f => [f.name, f.coverage, f.crap]), [['f', 0.5, 2.5]]);
  await assert.rejects(evaluateCrapGate({ files: [file] }, async () => ({ exit: 1, passed: 0 })), /baseline/);
});

test('CRAP: pre-existing legacy monolith (>30 cx) ratchets at +2 max complexity while blocking large growth', async () => {
  const { evaluateCrapGate } = await import(gate);
  const mk = n => `function monolith(x) {\n${'  if (x) x--;\n'.repeat(n)}  return x;\n}`;
  const baseSource = mk(35);
  const small = { path: 'm.js', baseSource, source: mk(36), hunks: [[2, 2]] };
  const grew = { path: 'm.js', baseSource, source: mk(39), hunks: [[2, 4]] };
  const ok = await evaluateCrapGate({ files: [small] }, async () => ({ exit: 0, passed: 1, coverage: {} }));
  assert.equal(ok.ok, true);
  assert.equal(ok.functions[0].legacyBaseComplexity, 36);
  const bad = await evaluateCrapGate({ files: [grew] }, async () => ({ exit: 0, passed: 1, coverage: {} }));
  assert.equal(bad.ok, false);
});

test('CRAP: approvedTests prefers Docker-safe recipe.argv over host-only package.json tests while keeping changed tests', async () => {
  const { approvedTests } = await import(new URL('./mandatory-proof.mjs', import.meta.url));
  const pkg = JSON.stringify({
    scripts: {
      test: 'node --test board_pipeline/run-isolated.test.mjs board_pipeline/pipeline.test.mjs board_pipeline/merge-queue.test.mjs ops/telegram-bridge/*.test.mjs',
    },
  });
  const tracked = [
    'board_pipeline/run-isolated.test.mjs',
    'board_pipeline/pipeline.test.mjs',
    'board_pipeline/merge-queue.test.mjs',
    'ops/telegram-bridge/hilbert-handoff.test.mjs',
  ].join('\0');
  const git = async (...args) => args[0] === 'show' ? pkg : tracked;
  const recipe = { argv: ['node', '--test', 'board_pipeline/run-isolated.test.mjs'] };
  const selected = await approvedTests(
    {},
    { base_sha: 'a'.repeat(40) },
    git,
    {
      changedPaths: ['board_pipeline/merge-queue.mjs', 'board_pipeline/merge-queue.test.mjs', 'ops/telegram-bridge/hilbert-handoff.test.mjs'],
      affectedTests: ['board_pipeline/pipeline.test.mjs', 'board_pipeline/run-isolated.test.mjs'],
    },
    recipe,
  );
  assert.deepEqual(selected, [
    'board_pipeline/run-isolated.test.mjs',
    'board_pipeline/merge-queue.test.mjs',
    'ops/telegram-bridge/hilbert-handoff.test.mjs',
  ]);
  assert.equal(selected.includes('board_pipeline/pipeline.test.mjs'), false);
});

test("CRAP: approvedTests includes newly added in-scope test files even when profile.proofTests is pinned", async () => {
  const { approvedTests } = await import(new URL("./mandatory-proof.mjs", import.meta.url));
  const git = async () => "";
  const selected = await approvedTests(
    { proofTests: ["board_pipeline/controller.test.mjs"] },
    { base_sha: "a".repeat(40) },
    git,
    {
      changedPaths: [
        "board_pipeline/decision-quote.mjs",
        "board_pipeline/decision-quote.test.mjs",
        "ops/local/import-owner-decisions.mjs",
        "ops/local/import-owner-decisions.test.mjs",
        "board_pipeline/deleted-old.test.mjs",
      ],
      changedTestPaths: [
        "board_pipeline/decision-quote.test.mjs",
        "ops/local/import-owner-decisions.test.mjs",
      ],
      affectedTests: ["board_pipeline/controller.test.mjs"],
    },
    null,
  );
  assert.deepEqual(selected, [
    "board_pipeline/controller.test.mjs",
    "board_pipeline/decision-quote.test.mjs",
    "ops/local/import-owner-decisions.test.mjs",
  ]);
  assert.equal(selected.includes("board_pipeline/deleted-old.test.mjs"), false);
});

test("CRAP: summarizeMandatoryProofFailure returns failing CRAP functions and mutation kill stats", async () => {
  const { summarizeMandatoryProofFailure } = await import(new URL("./mandatory-proof.mjs", import.meta.url));
  const summary = summarizeMandatoryProofFailure({
    crap: {
      ok: false,
      functions: [
        { path: "a.mjs", name: "okFn", start: 1, complexity: 3, coverage: 1, crap: 3 },
        { path: "a.mjs", name: "legacyOk", start: 10, complexity: 42, coverage: 0, crap: 1806, legacyBaseComplexity: 41 },
        { path: "a.mjs", name: "legacyGrew", start: 50, complexity: 46, coverage: 0, crap: 2162, legacyBaseComplexity: 41 },
        { path: "b.mjs", name: "uncovered", start: 5, complexity: 8, coverage: 0, crap: 72 },
      ],
    },
    mutation: { ok: false, killed: 7, total: 10 },
  });
  assert.equal(summary.crap.ok, false);
  assert.deepEqual(summary.crap.failedFunctions.map(f => f.name), ["legacyGrew", "uncovered"]);
  assert.equal(summary.crap.failedFunctions[0].legacyBaseComplexity, 41);
  assert.deepEqual(summary.mutation, { ok: false, killed: 7, total: 10, rate: 0.7 });
});

test("CRAP: crap_baseline_invalid surfaces failing test names when provided by the runner", async () => {
  const { evaluateCrapGate } = await import(gate);
  const file = { path: "a.js", source: "function f(x) { return x; }", hunks: [[1, 1]] };
  await assert.rejects(
    evaluateCrapGate({ files: [file] }, async () => ({
      exit: 1, passed: 10, failedTests: ["telemetry merges dynamic slots"],
    })),
    /crap_baseline_invalid: telemetry merges dynamic slots/,
  );
});

test("CRAP/runGateJob: classifies mutant container timeout/OOM as killedByTimeout while baseline still fails closed", async t => {
  const { runGateJob } = await import(gate);
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), "mut-timeout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, "repo"), journal = join(root, "journal");
  await mkdir(worktree); await mkdir(journal);
  const git = async (...args) => (await exec("git", ["-C", worktree, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args])).stdout.trim();
  await git("init", "-q"); await git("commit", "--allow-empty", "-qm", "base");
  const base_sha = await git("rev-parse", "HEAD");
  await writeFile(join(worktree, "loop.mjs"), "export const f = x => x > 0;\n");
  await git("add", "."); await git("commit", "-qm", "cand");
  const job = { worktree, journal, base_sha, candidate_sha: await git("rev-parse", "HEAD"), task_id: "9001",
    image: `sha256:${"b".repeat(64)}`, tests: ["loop.test.mjs"], timeoutMs: 120000 };
  let call = 0;
  const observedTimeouts = [];
  const execDocker = async (bin, args, opts) => {
    if (args[0] === "info") return { stdout: "[\"name=rootless\"]" };
    if (args[0] === "rm") return { stdout: "" };
    call++;
    observedTimeouts.push(opts?.timeout);
    if (call === 1) return { stdout: JSON.stringify({ passed: 3, assertionFailure: false }) + "\n", stderr: "" };
    throw Object.assign(new Error("Command timed out"), { killed: true, signal: "SIGTERM", code: null, stdout: "", stderr: "" });
  };
  const out = await runGateJob(job, async (_subject, run) => {
    const base = await run({});
    const mut = await run({ mutant: { path: "loop.mjs", line: 1, original: ">", replacement: ">=" }, preload: "" });
    return { ok: true, base, mut };
  }, { execDocker });
  assert.equal(out.base.exit, 0);
  assert.equal(out.mut.exit, 1);
  assert.equal(out.mut.killedByTimeout, true);
  assert.ok(observedTimeouts[1] <= 30000, `expected tight mutant timeout <=30s, got ${observedTimeouts[1]}`);
});

test('CRAP: approvedTests preserves full approved suite when affectedTests is empty or plan.suite is full', async () => {
  const { approvedTests } = await import(new URL('./mandatory-proof.mjs', import.meta.url));
  const git = async () => '';
  const pinned = ['board_pipeline/controller.test.mjs', 'board_pipeline/runtime.test.mjs'];

  const noAffected = await approvedTests(
    { proofTests: pinned },
    { base_sha: 'a'.repeat(40) },
    git,
    {
      suite: 'targeted',
      changedPaths: ['board_pipeline/core.mjs', 'board_pipeline/new-feature.test.mjs'],
      changedTestPaths: ['board_pipeline/new-feature.test.mjs'],
      affectedTests: [],
    },
    null,
  );
  assert.deepEqual(noAffected, [
    'board_pipeline/controller.test.mjs',
    'board_pipeline/runtime.test.mjs',
    'board_pipeline/new-feature.test.mjs',
  ]);

  const fullSuite = await approvedTests(
    { proofTests: pinned },
    { base_sha: 'a'.repeat(40) },
    git,
    {
      suite: 'full',
      changedPaths: ['board_pipeline/controller.mjs', 'board_pipeline/new-feature.test.mjs'],
      changedTestPaths: ['board_pipeline/new-feature.test.mjs'],
      affectedTests: ['board_pipeline/controller.test.mjs'],
    },
    null,
  );
  assert.deepEqual(fullSuite, [
    'board_pipeline/controller.test.mjs',
    'board_pipeline/runtime.test.mjs',
    'board_pipeline/new-feature.test.mjs',
  ]);
});

test('CRAP/runGateJob: counts proven Docker OOMKilled=true as killedByTimeout, fails closed on external SIGKILL or empty exit 1', async t => {
  const { runGateJob } = await import(gate);
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'mut-oom-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo'), journal = join(root, 'journal');
  await mkdir(worktree); await mkdir(journal);
  const git = async (...args) => (await exec('git', ['-C', worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args])).stdout.trim();
  await git('init', '-q'); await git('commit', '--allow-empty', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');
  await writeFile(join(worktree, 'loop.mjs'), 'export const f = x => x > 0;\n');
  await git('add', '.'); await git('commit', '-qm', 'cand');
  const job = { worktree, journal, base_sha, candidate_sha: await git('rev-parse', 'HEAD'), task_id: '9002',
    image: `sha256:${'c'.repeat(64)}`, tests: ['loop.test.mjs'], timeoutMs: 120000 };

  const makeRunner = (mode) => {
    let runCount = 0;
    return async (_bin, args) => {
      if (args[0] === 'info') return { stdout: '["name=rootless"]' };
      if (args[0] === 'rm') return { stdout: '' };
      if (args[0] === 'inspect') return { stdout: mode === 'oom_true' ? 'true\n' : 'false\n', stderr: '' };
      runCount++;
      if (runCount === 1) return { stdout: JSON.stringify({ passed: 2, assertionFailure: false }) + '\n', stderr: '' };
      if (mode === 'oom_true' || mode === 'oom_false') {
        throw Object.assign(new Error('Exited 137'), { code: 137, killed: false, signal: null, stdout: '', stderr: '' });
      }
      throw Object.assign(new Error('Exited 1'), { code: 1, killed: false, signal: null, stdout: '', stderr: '' });
    };
  };

  // 1. Proven cgroup OOMKilled=true on mutant -> killedByTimeout
  const oomRes = await runGateJob(job, async (_subject, run) => {
    await run({});
    return { ok: true, mut: await run({ mutant: { path: 'loop.mjs', line: 1, original: '>', replacement: '>=' }, preload: '' }) };
  }, { execDocker: makeRunner('oom_true') });
  assert.equal(oomRes.mut.killedByTimeout, true);

  // 2. External SIGKILL (exit 137, OOMKilled=false) -> fail closed (gate_sandbox_failed)
  await assert.rejects(
    runGateJob(job, async (_subject, run) => {
      await run({});
      return run({ mutant: { path: 'loop.mjs', line: 1, original: '>', replacement: '>=' }, preload: '' });
    }, { execDocker: makeRunner('oom_false') }),
    /gate_sandbox_failed/,
  );

  // 3. Empty exit 1 without timeout or OOM -> fail closed (gate_report_missing)
  await assert.rejects(
    runGateJob(job, async (_subject, run) => {
      await run({});
      return run({ mutant: { path: 'loop.mjs', line: 1, original: '>', replacement: '>=' }, preload: '' });
    }, { execDocker: makeRunner('empty_exit_1') }),
    /gate_report_missing/,
  );
});

test('CRAP/runGateJob P0-4 & P2-10: rejects timeoutMs > 2^31-1, fails closed on baseline timeout/OOM and mutant exit-code race, and ignores trailing stderr warnings', async t => {
  const { runGateJob } = await import(gate);
  const { mkdtemp, mkdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'mut-hard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo'), journal = join(root, 'journal');
  await mkdir(worktree); await mkdir(journal);
  const git = async (...args) => (await exec('git', ['-C', worktree, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.hooksPath=/dev/null', ...args])).stdout.trim();
  await git('init', '-q'); await git('commit', '--allow-empty', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');
  await writeFile(join(worktree, 'loop.mjs'), 'export const f = x => x > 0;\n');
  await git('add', '.'); await git('commit', '-qm', 'cand');
  const job = { worktree, journal, base_sha, candidate_sha: await git('rev-parse', 'HEAD'), task_id: '9003',
    image: `sha256:${'d'.repeat(64)}`, tests: ['loop.test.mjs'], timeoutMs: 120000 };

  // P0-4b: 32-bit setTimeout overflow rejected upfront
  await assert.rejects(
    runGateJob({ ...job, timeoutMs: 3_000_000_000 }, async () => ({ ok: true })),
    /gate_job_invalid/,
  );

  // P0-4: baseline timeout fails closed with gate_sandbox_failed
  await assert.rejects(
    runGateJob(job, async (_subject, run) => run({}), {
      execDocker: async (_bin, args) => {
        if (args[0] === 'info') return { stdout: '["name=rootless"]' };
        if (args[0] === 'rm') return { stdout: '' };
        throw Object.assign(new Error('timeout'), { killed: true, signal: 'SIGKILL', code: null, stdout: '', stderr: '' });
      },
    }),
    /gate_sandbox_failed/,
  );

  // P0-4: baseline OOMKilled fails closed with gate_sandbox_failed
  await assert.rejects(
    runGateJob(job, async (_subject, run) => run({}), {
      execDocker: async (_bin, args) => {
        if (args[0] === 'info') return { stdout: '["name=rootless"]' };
        if (args[0] === 'rm') return { stdout: '' };
        if (args[0] === 'inspect') return { stdout: 'true\n', stderr: '' };
        throw Object.assign(new Error('oom'), { code: 137, killed: false, signal: null, stdout: '', stderr: '' });
      },
    }),
    /gate_sandbox_failed/,
  );

  // P0-4a: mutant numeric exit 125 racing with abort timer does NOT classify as killedByTimeout
  let raceRun = 0;
  await assert.rejects(
    runGateJob({ ...job, timeoutMs: 25 }, async (_subject, run) => {
      await run({});
      return run({ mutant: { path: 'loop.mjs', line: 1, original: '>', replacement: '>=' }, preload: '' });
    }, {
      execDocker: async (_bin, args, opts) => {
        if (args[0] === 'info') return { stdout: '["name=rootless"]' };
        if (args[0] === 'rm') return { stdout: '' };
        raceRun++;
        if (raceRun === 1) return { stdout: JSON.stringify({ passed: 1, assertionFailure: false }) + '\n', stderr: '' };
        return await new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('docker error 125'), { code: 125, killed: false, signal: null, stdout: '', stderr: 'docker error' }));
          }, { once: true });
        });
      },
    }),
    /gate_sandbox_failed/,
  );

  // P2-10: trailing Node stderr warnings after stdout JSON do not break report parsing
  const stderrWarnOut = await runGateJob(job, async (_subject, run) => {
    const base = await run({});
    const mut = await run({ mutant: { path: 'loop.mjs', line: 1, original: '>', replacement: '>=' }, preload: '' });
    return { ok: true, base, mut };
  }, {
    execDocker: async (_bin, args) => {
      if (args[0] === 'info') return { stdout: '["name=rootless"]' };
      if (args[0] === 'rm') return { stdout: '' };
      return {
        stdout: JSON.stringify({ passed: 2, assertionFailure: false }) + '\n',
        stderr: '(node:999) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n(Use `node --trace-warnings ...` to show where the warning was created)\n',
      };
    },
  });
  assert.equal(stderrWarnOut.base.exit, 0);
  assert.equal(stderrWarnOut.base.passed, 2);
  assert.equal(stderrWarnOut.mut.exit, 0);
  assert.equal(stderrWarnOut.mut.passed, 2);
});

test("CRAP: summarizeMandatoryProofFailure includes bounded per-file surviving mutant breakdown when results exist", async () => {
  const { summarizeMandatoryProofFailure } = await import(new URL("./mandatory-proof.mjs", import.meta.url));
  const results = [
    { path: "src/b.js", line: 10, original: "===", replacement: "!==", killed: false },
    { path: "src/b.js", line: 10, original: "&&", replacement: "||", killed: false },
    { path: "src/b.js", line: 22, original: "<", replacement: "<=", killed: false },
    { path: "src/b.js", line: 30, original: "+", replacement: "-", killed: true },
    { path: "src/a.js", line: 5, original: "true", replacement: "false", killed: false },
    { path: "__proto__", line: 1, original: "||", replacement: "&&", killed: false },
    { path: "src/clean.js", line: 9, original: ">", replacement: ">=", killed: true },
  ];
  const summary = summarizeMandatoryProofFailure({
    mutation: { ok: false, killed: 2, total: 7, results },
  });
  assert.equal(summary.mutation.ok, false);
  assert.equal(summary.mutation.killed, 2);
  assert.equal(summary.mutation.total, 7);
  assert.equal(summary.mutation.rate, 0.286);
  assert.deepEqual(summary.mutation.survivingByFile, [
    { path: "src/b.js", surviving: 3, total: 4, lines: [10, 22] },
    { path: "__proto__", surviving: 1, total: 1, lines: [1] },
    { path: "src/a.js", surviving: 1, total: 1, lines: [5] },
  ]);
  assert.equal(summary.mutation.survivingSamples.length, 5);
  assert.deepEqual(summary.mutation.survivingSamples[0], { path: "src/b.js", line: 10, original: "===", replacement: "!==" });
  assert.deepEqual(summary.mutation.survivingSamples[1], { path: "__proto__", line: 1, original: "||", replacement: "&&" });
  assert.deepEqual(summary.mutation.survivingSamples[2], { path: "src/a.js", line: 5, original: "true", replacement: "false" });
});

test("CRAP: summarizeMandatoryProofFailure caps surviving files, lines, and samples and ignores malformed/all-killed entries", async () => {
  const { summarizeMandatoryProofFailure } = await import(new URL("./mandatory-proof.mjs", import.meta.url));
  // All-killed or malformed entries omit survivingByFile / survivingSamples
  const cleanSummary = summarizeMandatoryProofFailure({
    mutation: { ok: false, killed: 1, total: 1, results: [null, { path: "", killed: false }, { path: "a.js", killed: true }] },
  });
  assert.deepEqual(cleanSummary.mutation, { ok: false, killed: 1, total: 1, rate: 1 });

  // Overflow: 12 files, 25 lines in first file, 40 total survivors -> capped at 10 files, 20 lines, 25 samples
  const results = [];
  for (let line = 25; line >= 1; line--) {
    results.push({ path: "src/f00.js", line, original: "x".repeat(30), replacement: "y".repeat(30), killed: false });
  }
  for (let f = 1; f < 12; f++) {
    results.push({ path: `src/f${String(f).padStart(2, "0")}.js`, line: f === 1 ? 0 : f, original: 123, replacement: null, killed: false });
  }
  const summary = summarizeMandatoryProofFailure({ mutation: { ok: false, killed: 0, total: results.length, results } });
  assert.equal(summary.mutation.survivingByFile.length, 10);
  assert.equal(summary.mutation.survivingByFile[0].path, "src/f00.js");
  assert.equal(summary.mutation.survivingByFile[0].lines.length, 20);
  assert.equal(summary.mutation.survivingByFile[0].lines[0], 1);
  assert.equal(summary.mutation.survivingByFile[0].lines[19], 20);
  assert.equal(summary.mutation.survivingSamples.length, 25);
  assert.equal(summary.mutation.survivingSamples[0].original.length, 20);
  assert.equal(summary.mutation.survivingSamples[0].replacement.length, 20);
  assert.equal("line" in summary.mutation.survivingSamples[1], false);
  assert.equal("original" in summary.mutation.survivingSamples[1], false);
});

test('CRAP/TS: nodeTestArgv accepts .ts/.mts/.cts test paths and rejects invalid extensions or unsafe paths', async () => {
  const { nodeTestArgv } = await import(gate);
  const valid = [
    'scripts/mcp/superbot-tools.test.ts',
    'src/math.spec.ts',
    'src/esm.test.mts',
    'src/esm.spec.mts',
    'src/cjs.test.cts',
    'src/cjs.spec.cts',
    'src/legacy.test.js',
    'src/legacy.test.mjs',
    'src/legacy.test.cjs',
  ];
  const argv = nodeTestArgv(valid);
  assert.equal(argv[0], 'node');
  assert.equal(argv[1], '--test');
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1), valid);

  const invalid = [
    [],
    [''],
    [null],
    [undefined],
    ['scripts/mcp/superbot-tools.test.tsx'],
    ['src/ui.test.jsx'],
    ['tests/test_app.py'],
    ['package.json'],
    ['../superbot-tools.test.ts'],
    ['scripts/../superbot-tools.test.ts'],
    ['scripts/./superbot-tools.test.ts'],
    ['/abs/superbot-tools.test.ts'],
    ['-flag.test.ts'],
    ['scripts/mcp/*.test.ts'],
    ['scripts/mcp/a?.test.ts'],
    ['scripts/mcp/[a].test.ts'],
    ['scripts/mcp/{a,b}.test.ts'],
    ['scripts/mcp/a\nb.test.ts'],
    ['scripts\\mcp\\a.test.ts'],
  ];
  for (const bad of invalid) {
    assert.throws(() => nodeTestArgv(bad), /gate_tests_invalid/, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test('CRAP/TS: inspectEditedJs parses .ts/.mts/.cts with exact mutant offsets, line ranges, and script fallback', async () => {
  const { inspectEditedJs, evaluateCrapGate } = await import(gate);
  const tsSource = [
    'import type { Foo } from "./foo.ts";',
    'export type Flag = true | false;',
    'export interface CheckInput { value: number; label: "привет 🚀"; }',
    'export function check<T extends CheckInput>(',
    '  input: T | null,',
    '  limit: number = 10,',
    '): boolean {',
    '  if (input === null) return false;',
    '  const n = (input.value as number) + 1;',
    '  return n >= limit && true;',
    '}',
  ].join('\n');

  const tsRes = inspectEditedJs({ path: 'scripts/mcp/check.ts', source: tsSource, hunks: [[1, 11]] });
  assert.deepEqual(
    tsRes.functions.map(f => [f.name, f.start, f.end, f.complexity]),
    [['check', 4, 11, 4]],
  );
  // Every mutant offset must slice the exact original operator/literal in the raw unstripped TS source,
  // and type-level `true | false` / `<T extends ...>` must not emit bogus mutants.
  assert.ok(tsRes.mutants.length >= 5, `expected runtime mutants, got ${tsRes.mutants.length}`);
  const lines = tsSource.split('\n');
  for (const m of tsRes.mutants) {
    assert.equal(tsSource.slice(m.start, m.end), m.original, `offset mismatch for ${JSON.stringify(m)}`);
    assert.notEqual(m.replacement, m.original);
    assert.ok(m.line >= 8 && m.line <= 10, `unexpected mutant line ${m.line} (${m.original})`);
    assert.ok(lines[m.line - 1].includes(m.original));
  }
  assert.deepEqual(
    tsRes.mutants.map(m => [m.line, m.original, m.replacement]),
    [
      [8, '===', '!=='],
      [8, 'false', 'true'],
      [9, '+', '-'],
      [10, '&&', '||'],
      [10, '>=', '>'],
      [10, 'true', 'false'],
    ],
  );

  // .mts ESM parsing
  const mtsSource = 'export const gt = (a: number, b: number): boolean => a > b;\n';
  const mtsRes = inspectEditedJs({ path: 'src/gt.mts', source: mtsSource, hunks: [[1, 1]] });
  assert.deepEqual(mtsRes.functions.map(f => [f.name, f.start, f.end, f.complexity]), [['gt', 1, 1, 1]]);
  assert.equal(mtsRes.mutants.length, 1);
  assert.equal(mtsSource.slice(mtsRes.mutants[0].start, mtsRes.mutants[0].end), '>');

  // .cts parses in script mode (non-strict identifier `yield` allowed)
  const ctsSource = 'function inc(x: number): number { const yield = x + 1; return yield; }\nmodule.exports = { inc };\n';
  const ctsRes = inspectEditedJs({ path: 'src/inc.cts', source: ctsSource, hunks: [[1, 2]] });
  assert.deepEqual(ctsRes.functions.map(f => [f.name, f.start, f.end, f.complexity]), [['inc', 1, 1, 1]]);
  assert.equal(ctsSource.slice(ctsRes.mutants[0].start, ctsRes.mutants[0].end), '+');

  // .cjs parses in script mode with top-level return allowed
  const cjsReturn = inspectEditedJs({ path: 'src/early.cjs', source: 'if (globalThis.stop) return 1;\nfunction keep(x) { return x + 1; }\n', hunks: [[1, 2]] });
  assert.equal(cjsReturn.functions[0].name, 'keep');

  // .ts falls back from module to script like .js, while .mts rejects script-only syntax
  const tsFallback = inspectEditedJs({ path: 'src/inc.ts', source: ctsSource, hunks: [[1, 2]] });
  assert.equal(tsFallback.functions[0].name, 'inc');
  assert.equal(ctsSource.slice(tsFallback.mutants[0].start, tsFallback.mutants[0].end), '+');
  assert.throws(
    () => inspectEditedJs({ path: 'src/inc.mts', source: ctsSource, hunks: [[1, 2]] }),
    /gate_source_unparseable/,
  );

  // BOM-prefixed .ts preserves exact offsets
  const bomSource = '\uFEFFexport const ok = (x: number): boolean => x >= 1;\n';
  const bomRes = inspectEditedJs({ path: 'src/bom.ts', source: bomSource, hunks: [[1, 1]] });
  assert.equal(bomRes.mutants.length, 1);
  assert.equal(bomSource.slice(bomRes.mutants[0].start, bomRes.mutants[0].end), '>=');

  // Type-only / empty .ts yields 0 functions and 0 mutants
  const typeOnly = inspectEditedJs({ path: 'src/types.ts', source: 'export interface Empty { a: number; }\n', hunks: [[1, 1]] });
  assert.deepEqual(typeOnly, { functions: [], mutants: [] });

  // Non-erasable TS syntax fails closed
  assert.throws(
    () => inspectEditedJs({ path: 'src/bad.ts', source: 'enum Color { Red }\n', hunks: [[1, 1]] }),
    /gate_source_unparseable/,
  );

  // evaluateCrapGate computes accurate CRAP on .ts source
  const crap = await evaluateCrapGate(
    { files: [{ path: 'scripts/mcp/check.ts', source: tsSource, hunks: [[4, 8]] }] },
    async () => ({ exit: 0, passed: 1, coverage: { 'scripts/mcp/check.ts': [4, 5, 6, 7, 8, 9, 10, 11] } }),
  );
  assert.equal(crap.ok, true);
  assert.deepEqual(crap.functions.map(f => [f.name, f.complexity, f.coverage, f.crap]), [['check', 4, 1, 4]]);
});

test('CRAP/TS: approvedTests and verifyMandatoryProof support .ts/.mts/.cts tests, globs, and sources while rejecting unsafe paths', async () => {
  const { approvedTests, verifyMandatoryProof } = await import(new URL('./mandatory-proof.mjs', import.meta.url));
  const sha = 'a'.repeat(40);
  const pkg = JSON.stringify({
    scripts: {
      test: 'node --test scripts/mcp/*.test.ts tests/*.test.mts tests/*.test.cts',
    },
  });
  const tracked = [
    'scripts/mcp/superbot-tools.test.ts',
    'scripts/mcp/nested/skip.test.ts',
    'tests/esm.test.mts',
    'tests/cjs.test.cts',
  ].join('\0');
  const git = async (...args) => args[0] === 'show' ? pkg : tracked;

  const selected = await approvedTests(
    {},
    { base_sha: sha },
    git,
    {
      suite: 'full',
      changedPaths: ['scripts/mcp/superbot-tools.ts', 'scripts/mcp/extra.spec.ts', '../evil.test.ts', '-flag.test.ts'],
      changedTestPaths: ['scripts/mcp/extra.spec.ts', '../evil.test.ts', '-flag.test.ts'],
      affectedTests: ['scripts/mcp/superbot-tools.test.ts'],
    },
    null,
  );
  assert.deepEqual(selected, [
    'scripts/mcp/superbot-tools.test.ts',
    'tests/esm.test.mts',
    'tests/cjs.test.cts',
    'scripts/mcp/extra.spec.ts',
  ]);

  // Invalid globs fail closed with proof_test_glob_invalid
  for (const badGlob of ['tests/*.test.tsx', 'tests/*.test.py', '*.test.ts', '../*.test.ts', './*.test.ts', 'a/./*.test.ts', '/*.test.ts', 'a//*.test.ts', '-dir/*.test.ts']) {
    const badPkg = JSON.stringify({ scripts: { test: `node --test ${badGlob}` } });
    await assert.rejects(
      approvedTests({}, { base_sha: sha }, async (...args) => args[0] === 'show' ? badPkg : tracked, { changedPaths: [], affectedTests: [] }, null),
      /proof_test_glob_invalid/,
      `expected proof_test_glob_invalid for ${badGlob}`,
    );
  }

  // Invalid literal paths fail closed with gate_tests_invalid
  for (const badPath of ['../a.test.ts', '-flag.test.ts', 'src/ui.test.tsx', 'tests/test_a.py']) {
    await assert.rejects(
      approvedTests({ proofTests: [badPath] }, { base_sha: sha }, git, { changedPaths: [], affectedTests: [] }, null),
      /gate_tests_invalid/,
      `expected gate_tests_invalid for ${badPath}`,
    );
  }

  // verifyMandatoryProof requires crap (+ mutation when high) for .ts/.mts/.cts sources,
  // and requires [] when only TS test files changed.
  const binding = { base_sha: sha, candidate_sha: 'b'.repeat(40) };
  assert.equal(verifyMandatoryProof({
    sha: binding.candidate_sha,
    base_sha: binding.base_sha,
    plan: { changedPaths: ['scripts/mcp/superbot-tools.test.ts', 'tests/helper.ts', 'src/a.spec.mts', 'src/b.test.cts'], high: true },
    required: [],
  }, binding), true);

  for (const srcPath of ['scripts/mcp/superbot-tools.ts', 'src/a.mts', 'src/b.cts']) {
    assert.equal(verifyMandatoryProof({
      sha: binding.candidate_sha,
      base_sha: binding.base_sha,
      plan: { changedPaths: [srcPath], high: false },
      required: [],
    }, binding), false, `expected crap required for ${srcPath}`);
    assert.equal(verifyMandatoryProof({
      sha: binding.candidate_sha,
      base_sha: binding.base_sha,
      plan: { changedPaths: [srcPath], high: false },
      required: ['crap'],
      crap: { ok: true, sha: binding.candidate_sha, base_sha: binding.base_sha, functions: [] },
    }, binding), true, `expected valid crap proof for ${srcPath}`);
  }
});

test('CRAP/reporter: Node 22 pending-promise drain sets assertionFailure=true while regular cancelledByParent and infra errors stay false', async t => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { nodeTestArgv } = await import(gate);

  const dir = await mkdtemp(join(tmpdir(), 'crap-pending-promise-'));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  t.after(() => rm(dir, { recursive: true, force: true }));

  const runSub = async (file, code) => {
    await writeFile(join(dir, file), code);
    try {
      execFileSync(process.execPath, nodeTestArgv([file]).slice(1), { cwd: dir, env, encoding: 'utf8', timeout: 10_000 });
      assert.fail(`expected non-zero exit for ${file}`);
    } catch (e) {
      assert.equal(e.status, 1, `expected exit 1 for ${file}, got ${e.status}`);
      return JSON.parse(String(e.stdout).trim().split('\n').at(-1));
    }
  };

  // Real Node 22 unresolved-promise drain (cancelledByParent + "Promise resolution is still pending...")
  const pending = await runSub(
    'pending-promise.test.mjs',
    "import test from 'node:test';\n" +
    "test('unsettled promise drains event loop', () => new Promise(() => {}));\n",
  );
  assert.equal(pending.assertionFailure, true);
  assert.ok(Array.isArray(pending.failedTests), 'expected failedTests array');
  assert.ok(pending.failedTests.includes('unsettled promise drains event loop'));

  // Genuine cancelledByParent without pending-promise message (unfinished child subtest) must stay cascade (false)
  const parentCancel = await runSub(
    'parent-cancel.test.mjs',
    "import test from 'node:test';\n" +
    "test('parent finishes before child', async t => {\n" +
    "  t.test('orphan child', async () => { await new Promise(r => setTimeout(r, 200)); });\n" +
    "});\n",
  );
  assert.equal(parentCancel.assertionFailure, false);
  assert.equal(parentCancel.failedTests, undefined);

  // Infra ReferenceError alongside pending promise must still fail closed (otherFailure=true -> assertionFailure=false)
  const pendingWithInfra = await runSub(
    'pending-with-ref.test.mjs',
    "import test from 'node:test';\n" +
    "test('ref error', () => { throw new ReferenceError('missing symbol'); });\n" +
    "test('unsettled after ref', () => new Promise(() => {}));\n",
  );
  assert.equal(pendingWithInfra.assertionFailure, false);
});

test('CRAP/reporter unit: classifies pending-promise text sources, cascades, infra causes, coverage, and failedTests cap', async () => {
  const { reporter } = await import(gate);

  const collect = async events => {
    const out = [];
    for await (const chunk of reporter(events)) out.push(JSON.parse(chunk));
    return out;
  };
  const summary = (passed = 0) => ({ type: 'test:summary', data: { counts: { passed } } });

  // 1. cause as string
  const [fromCauseString] = await collect([
    {
      type: 'test:fail',
      data: {
        name: 'string-cause',
        details: {
          error: {
            code: 'ERR_TEST_FAILURE',
            failureType: 'cancelledByParent',
            cause: 'Promise resolution is still pending but the event loop has already resolved',
          },
        },
      },
    },
    summary(2),
  ]);
  assert.deepEqual(fromCauseString, { passed: 2, assertionFailure: true, failedTests: ['string-cause'] });

  // 2. cause as plain object with message (non-Error to verify cause.message extraction, not String(cause))
  const [fromCauseObj] = await collect([
    {
      type: 'test:fail',
      data: {
        name: 'obj-cause',
        details: {
          error: {
            failureType: 'cancelledByParent',
            cause: { message: 'Promise resolution is still pending' },
          },
        },
      },
    },
    summary(0),
  ]);
  assert.deepEqual(fromCauseObj, { passed: 0, assertionFailure: true, failedTests: ['obj-cause'] });

  // 3. empty/null cause falling back to err.message (case-insensitive)
  for (const cause of ['', null, undefined]) {
    const [fromErrMsg] = await collect([
      {
        type: 'test:fail',
        data: {
          name: 'err-msg-fallback',
          details: {
            error: {
              failureType: 'cancelledByParent',
              cause,
              message: 'promise resolution is still pending but the event loop has already resolved',
            },
          },
        },
      },
      summary(1),
    ]);
    assert.deepEqual(fromErrMsg, { passed: 1, assertionFailure: true, failedTests: ['err-msg-fallback'] });
  }

  // 4. regular cancelledByParent and subtestsFailed cascades stay assertionFailure=false
  const [cascadesOnly] = await collect([
    {
      type: 'test:fail',
      data: {
        name: 'cancelled-child',
        details: {
          error: {
            failureType: 'cancelledByParent',
            cause: 'test did not finish before its parent and was cancelled',
          },
        },
      },
    },
    {
      type: 'test:fail',
      data: {
        name: 'cancelled-empty',
        details: { error: { failureType: 'cancelledByParent' } },
      },
    },
    {
      type: 'test:fail',
      data: {
        name: 'subtests-parent',
        details: {
          error: {
            failureType: 'subtestsFailed',
            cause: 'Promise resolution is still pending',
          },
        },
      },
    },
    summary(3),
  ]);
  assert.deepEqual(cascadesOnly, { passed: 3, assertionFailure: false });

  // 5. infra causes always fail closed (even alongside or inside pending-promise events)
  const infraCauses = [
    { message: 'mutation_source_mismatch' },
    { name: 'SyntaxError', message: 'unexpected token' },
    { name: 'ReferenceError', message: 'x is not defined' },
    { name: 'Error', code: 'ERR_MODULE_NOT_FOUND', message: 'missing module' },
  ];
  for (const cause of infraCauses) {
    const [res] = await collect([
      {
        type: 'test:fail',
        data: {
          name: 'infra-fail',
          details: { error: { failureType: 'testCodeFailure', cause } },
        },
      },
      {
        type: 'test:fail',
        data: {
          name: 'pending-after-infra',
          details: {
            error: {
              failureType: 'cancelledByParent',
              cause: 'Promise resolution is still pending',
            },
          },
        },
      },
      summary(0),
    ]);
    assert.equal(res.assertionFailure, false, `expected infra cause to fail closed: ${JSON.stringify(cause)}`);
    assert.deepEqual(res.failedTests, ['infra-fail', 'pending-after-infra']);
  }
  const [infraPendingSameEvent] = await collect([
    {
      type: 'test:fail',
      data: {
        name: 'infra-pending',
        details: {
          error: {
            failureType: 'cancelledByParent',
            cause: { name: 'SyntaxError', message: 'Promise resolution is still pending' },
          },
        },
      },
    },
    summary(0),
  ]);
  assert.deepEqual(infraPendingSameEvent, { passed: 0, assertionFailure: false, failedTests: ['infra-pending'] });

  // 6. ERR_ASSERTION kills with non-standard failureType, whereas unknown non-assertion failure fails closed
  const [assertionOnly] = await collect([
    {
      type: 'test:fail',
      data: {
        name: 'assert-err',
        details: { error: { failureType: 'customType', cause: { code: 'ERR_ASSERTION' } } },
      },
    },
    summary(0),
  ]);
  assert.equal(assertionOnly.assertionFailure, true);

  const [unknownFail] = await collect([
    {
      type: 'test:fail',
      data: {
        file: 'fallback.test.mjs',
        details: { error: { failureType: 'customType', cause: { code: 'OTHER' } } },
      },
    },
    summary(0),
  ]);
  assert.deepEqual(unknownFail, { passed: 0, assertionFailure: false, failedTests: ['fallback.test.mjs'] });

  // 7. missing error details, fallback name, 10-entry failedTests cap, coverage & per-file summary skip
  const manyFails = Array.from({ length: 11 }, (_, i) => ({
    type: 'test:fail',
    data: {
      name: i === 0 ? '' : `t-${i}`,
      details: { error: { failureType: 'testCodeFailure', cause: new Error('boom') } },
    },
  }));
  const reports = await collect([
    ...manyFails,
    {
      type: 'test:coverage',
      data: {
        summary: {
          workingDirectory: '/work',
          files: [
            { path: '/work/a.mjs', lines: [{ line: 1, count: 2 }, { line: 2, count: 0 }] },
            { path: '/other/b.mjs', lines: [{ line: 1, count: 1 }] },
          ],
        },
      },
    },
    { type: 'test:summary', data: { file: '/work/a.test.mjs', counts: { passed: 1 } } },
    summary(5),
  ]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].assertionFailure, true);
  assert.equal(reports[0].failedTests.length, 10);
  assert.equal(reports[0].failedTests[0], 'unknown');
  assert.deepEqual(reports[0].coverage, { 'a.mjs': [1] });
});

test('CRAP/vendor+min: isAnalyzableJsPath excludes vendored and minified bundles while strictly analyzing normal sources', async () => {
  const mod = await import(gate);
  assert.equal(typeof mod.isAnalyzableJsPath, 'function', 'crap-gate.mjs must export isAnalyzableJsPath');
  const { isAnalyzableJsPath } = mod;

  // Excluded: vendored third-party libraries and minified bundles.
  for (const excluded of [
    'src/web/vendor/katex/katex.min.js',
    'vendor/lib.js',
    'vendor/lib.mjs',
    'dist/app.min.mjs',
    'dist/app.min.js',
    'dist/app.min.cjs',
    'dist/app.min.ts',
    'a/vendor/deep/nested/file.js',
    'src/web/vendor/katex/katex.js',
  ]) {
    assert.equal(isAnalyzableJsPath(excluded), false, `expected ${excluded} to be excluded`);
  }

  // Analyzed: normal source files must stay strictly analyzed.
  for (const analyzed of [
    'src/web/chapter-reader.js',
    'board_pipeline/foo.mjs',
    'src/vendorlib/util.js',
    'vendorlib/a.js',
    'src/minified/app.js',
    'src/app.js',
    'src/app.mts',
    'src/app.cts',
  ]) {
    assert.equal(isAnalyzableJsPath(analyzed), true, `expected ${analyzed} to be analyzed`);
  }

  // Non-strings, non-JS, test paths, and lookalikes stay excluded.
  for (const bad of [
    undefined, null, 42, {}, ['a.js'], true,
    'src/foo.test.js', 'src/foo.spec.mjs', 'tests/helper.js', 'src/__tests__/helper.js',
    'README.md', 'src/style.css', '', 'vendor',
  ]) {
    assert.equal(isAnalyzableJsPath(bad), false, `expected ${JSON.stringify(bad)} to be excluded`);
  }
});
