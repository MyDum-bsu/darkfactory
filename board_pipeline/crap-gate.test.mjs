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
