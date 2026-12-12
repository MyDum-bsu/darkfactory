import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const gate = new URL('./mutation-gate.mjs', import.meta.url);
const source = ['// true is just documentation', 'const text = "true";', 'const untouched = true;',
  'export default [true, false, true, false, true];'].join('\n');
const files = [{ path: 'values.mjs', source, hunks: [[1, 2], [4, 1]] }];

test('mutation: only changed code tokens count; four of five killed is sufficient', async () => {
  assert.ok(existsSync(gate), 'the diff-scoped mutation check must be available');
  const { evaluateMutationGate } = await import(gate);
  for (let kills = 0; kills <= 5; kills++) {
    const runs = [];
    const report = await evaluateMutationGate({ files, riskLevel: 'high' }, async ({ mutant }) => {
      if (!mutant) return { exit: 0, passed: 1 };
      assert.equal(source.slice(mutant.start, mutant.end), mutant.original);
      assert.equal(mutant.line, 4);
      assert.ok(!runs.includes(mutant.start));
      runs.push(mutant.start);
      return runs.length <= kills ? { exit: 1, assertionFailure: true } : { exit: 0, passed: 1 };
    });
    assert.equal(report.total, 5); assert.equal(report.killed, kills);
    assert.equal(report.ok, kills >= 4);
    assert.equal(report.executed, Math.min(5, kills + 2));
    assert.equal(report.results.length, runs.length);
    assert.equal(report.skipped, 5 - runs.length);
    assert.equal(report.killRate, report.skipped ? null : kills / 5);
  }
});

test('mutation: threshold stop drains every started check, including faults, and preserves exact 80%', async () => {
  const { evaluateMutationGate } = await import(gate);
  const { summarizeMandatoryProofFailure, verifyMandatoryProof } = await import('./mandatory-proof.mjs');
  const subject = { files, riskLevel: 'high', concurrency: 2 };
  for (const fault of [false, true]) {
    const delayed = Promise.withResolvers();
    let started = 0, ended = 0;
    const gateResult = evaluateMutationGate(subject, async ({ mutant }) => {
      if (!mutant) return { exit: 0, passed: 1 };
      const i = ++started;
      if (i === 1) await delayed.promise;
      if (i === 3) setImmediate(() => delayed.resolve());
      ended++;
      return i === 1 && fault ? { exit: 137 } : { exit: 0, passed: 1 };
    });
    if (fault) await assert.rejects(gateResult, /mutation_run_invalid/);
    else {
      const report = await gateResult;
      assert.equal(report.ok, false);
      assert.equal(report.reason, 'mutation_threshold_unreachable');
      assert.equal(report.skipped, 2);
      const { mutation } = summarizeMandatoryProofFailure({ mutation: report });
      assert.equal(mutation.rate, null);
      assert.equal(mutation.executed, 3);
      assert.equal(mutation.survivingByFile[0].surviving, 3);
      const receipt = { ok: true, sha: 'a'.repeat(40), base_sha: 'b'.repeat(40) };
      const proof = { ...receipt, plan: { high: true, changedPaths: ['a.mjs'] }, required: ['crap', 'mutation'],
        crap: { ...receipt, functions: [] }, mutation: { ...report, ...receipt, killed: 4 } };
      assert.equal(verifyMandatoryProof(proof, { ...receipt, candidate_sha: receipt.sha }), false);
    }
    assert.equal(started, 3);
    assert.equal(ended, started);
  }
  let count = 0;
  const full = await evaluateMutationGate(subject, async ({ mutant }) => !mutant || ++count === 1
    ? { exit: 0, passed: 1 } : { exit: 1, assertionFailure: true });
  assert.equal(full.ok, true);
  assert.equal(full.executed, 5);
  assert.equal(full.killRate, 0.8);
});

test('early red agrees with exhaustive scoring for all kill patterns up to ten mutants at widths 1–4', async () => {
  const { evaluateMutationGate } = await import(gate);
  for (let n = 1; n <= 10; n++) {
    const mutants = Array.from({ length: n }, (_, id) => ({ id }));
    for (let bits = 0; bits < 2 ** n; bits++) {
      const killed = m => Boolean(bits & (1 << m.id));
      const expected = mutants.filter(killed).length / n >= 0.8;
      for (let concurrency = 1; concurrency <= 4; concurrency++) {
        const started = new Set();
        const r = await evaluateMutationGate({ files: ['fixture'], riskLevel: 'high', concurrency }, async ({ mutant }) => {
          if (!mutant) return { exit: 0, passed: 1 };
          assert.ok(!started.has(mutant.id));
          started.add(mutant.id);
          // Vary completion order deterministically without relying on timers.
          for (let i = 0; i < (bits + mutant.id) % 4; i++) await Promise.resolve();
          return killed(mutant) ? { exit: 1, assertionFailure: true } : { exit: 0, passed: 1 };
        }, () => ({ mutants }));
        assert.equal(r.ok, expected);
        assert.equal(r.executed, started.size);
        assert.equal(r.skipped, n - started.size);
        assert.equal(r.killed, mutants.filter(m => started.has(m.id) && killed(m)).length);
        if (r.ok) assert.equal(r.executed, n);
        if (r.skipped) {
          assert.equal(r.killRate, null);
          assert.ok(5 * (r.executed - r.killed) > n);
        }
      }
    }
  }
});

test('mutation: no baseline, no mutants or a runner failure cannot yield a passing kill rate', async () => {
  assert.ok(existsSync(gate), 'mutation checks must distinguish infrastructure failures');
  const { evaluateMutationGate } = await import(gate);
  const subject = { files, riskLevel: 'high' };
  await assert.rejects(evaluateMutationGate(subject, async () => ({ exit: 1, assertionFailure: true })), /baseline/);
  await assert.rejects(evaluateMutationGate(subject, async ({ mutant }) => mutant ? { exit: 137 } : { exit: 0, passed: 1 }), /mutation_run/);
  assert.equal((await evaluateMutationGate({ ...subject, files: [{ ...files[0], hunks: [[1, 1]] }] }, assert.fail)).ok, false);
  const low = await evaluateMutationGate({ ...subject, riskLevel: 'low' }, assert.fail);
  assert.equal(low.ok, true); assert.equal(low.killRate, null);
});

test('L1 gate jobs measure a pinned tree and run changed mutants against the actual tests', async t => {
  const { evaluateCrapGate, runGateJob } = await import('./crap-gate.mjs');
  const { evaluateMutationGate } = await import('./mutation-gate.mjs');
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'shima-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo'), journal = join(root, 'journal');
  await mkdir(worktree); await mkdir(journal); await mkdir(join(worktree, 'board_pipeline'));
  const git = async (...args) => (await exec('git', ['-C', worktree, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args])).stdout.trim();
  await git('init', '-q'); await git('commit', '--allow-empty', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');
  const path = 'board_pipeline/acceptance.mjs';
  await writeFile(join(worktree, path), 'export const allowed = n => n >= 1;\n');
  await writeFile(join(worktree, 'uncovered.mjs'), `export function costly(x) { ${'if (x) x--; '.repeat(5)}return x; }\n`);
  await writeFile(join(worktree, 'gate.test.mjs'), ["import test from 'node:test';", "import assert from 'node:assert/strict';",
    `import { allowed } from './${path}';`, "test('lower bound', () => assert.equal(allowed(1), true));"].join('\n'));
  await git('add', '.'); await git('commit', '-qm', 'candidate');
  const job = { worktree, journal, base_sha, candidate_sha: await git('rev-parse', 'HEAD'), task_id: '62581',
    image: `sha256:${'a'.repeat(64)}`, tests: ['gate.test.mjs'], timeoutMs: 10000 };
  await writeFile(join(worktree, path), 'not the submitted bytes');
  const checkouts = [], containers = new Set();
  const execDocker = async (bin, args) => {
    assert.equal(bin, 'docker');
    if (args[0] === 'info') return { stdout: '["name=rootless"]' };
    if (args[0] === 'rm') return { stdout: '' };
    assert.equal(args[0], 'run'); assert.ok(args.includes('--network=none'));
    assert.ok(args.includes('--read-only'));
    const name = args[args.indexOf('--name') + 1];
    assert.ok(name && !containers.has(name));
    containers.add(name);
    checkouts.push(args.find(arg => arg.endsWith(',dst=/candidate,readonly')));
    const mount = args.find(arg => arg.endsWith(',dst=/candidate,readonly'));
    const cwd = mount.slice('type=bind,src='.length, mount.indexOf(',dst='));
    const argv = args.slice(args.indexOf(job.image) + 1);
    assert.equal(argv.shift(), 'node');
    return exec(process.execPath, argv, { cwd, env: { PATH: process.env.PATH }, timeout: 10000 });
  };
  const crap = await runGateJob(job, evaluateCrapGate, { execDocker });
  assert.equal(crap.ok, false);
  assert.deepEqual(crap.functions.map(f => [f.name, f.coverage, f.crap]), [['allowed', 1, 1], ['costly', 0, 42]]);
  const mutation = await runGateJob(job, evaluateMutationGate, { execDocker });
  assert.equal(mutation.ok, true); assert.equal(mutation.killed, 1); assert.equal(mutation.total, 1);
  assert.equal(mutation.results[0].path, path); assert.equal(mutation.evidence.length, 2);
  assert.equal(mutation.sha, job.candidate_sha);

  const { mandatoryProof, verifyMandatoryProof } = await import('./mandatory-proof.mjs');
  const profile = { checks: [{ image: job.image, timeoutMs: job.timeoutMs }], proofTests: job.tests };
  const prove = subject => mandatoryProof(subject, profile, { journal, git, execDocker });
  const red = await prove(job);
  assert.equal(verifyMandatoryProof(red, job), false);
  assert.equal(red.crap.functions.find(f => f.name === 'costly').crap, 42);
  await git('rm', 'uncovered.mjs'); await git('commit', '-qm', 'remove uncovered branch');
  const fixed = { ...job, candidate_sha: await git('rev-parse', 'HEAD') };
  checkouts.length = 0;
  await mkdir(join(root, 'node_modules'));
  profile.checks[0].mounts = [{ from: join(root, 'node_modules'), to: '/candidate/pkg/node_modules' }];
  const green = await prove(fixed);
  assert.equal(checkouts.length, 3, 'coverage, independent baseline, and the mutant');
  assert.equal(new Set(checkouts).size, 1, 'one exact checkout per proof job');
  assert.ok(!existsSync(checkouts[0].split('src=')[1].split(',dst=')[0]), 'checkout is private to the job');
  assert.equal(verifyMandatoryProof(green, fixed), true);
  for (const change of [{ executed: 0 }, { skipped: 1 }, { results: [] }, { results: [{ killed: false }] }]) {
    assert.equal(verifyMandatoryProof({ ...green, mutation: { ...green.mutation, ...change } }, fixed), false);
  }
  assert.equal(verifyMandatoryProof(green, job), false);
  assert.deepEqual(green.required, ['crap', 'mutation']);
  assert.ok(green.mutation.evidence.every(e => e.file.includes(fixed.candidate_sha)));
  assert.equal(verifyMandatoryProof({ ...green, required: [] }, fixed), false);
  await writeFile(join(worktree, 'gate.test.mjs'), "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    `import { allowed } from './${path}'; test('ordinary case', () => assert.equal(allowed(2), true));\n`);
  await git('add', 'gate.test.mjs'); await git('commit', '-qm', 'lose boundary coverage');
  const surviving = { ...job, candidate_sha: await git('rev-parse', 'HEAD') };
  const incomplete = await prove(surviving);
  assert.equal(incomplete.mutation.total, 1);
  assert.equal(incomplete.mutation.killed, 0);
  assert.equal(verifyMandatoryProof(incomplete, surviving), false);
});

test('mutation: mutant-induced domain Error inside test body counts as killed while SyntaxError stays invalid', async t => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { nodeTestArgv } = await import(new URL('./crap-gate.mjs', import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), 'mut-domain-err-'));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'a.test.mjs'), "import test from 'node:test'; test('domain', () => { throw new Error('unauthorized'); });\n");
  let out;
  try {
    execFileSync(process.execPath, nodeTestArgv(['a.test.mjs']).slice(1), { cwd: dir, env, encoding: 'utf8' });
    assert.fail('expected non-zero exit');
  } catch (e) {
    assert.equal(e.status, 1);
    out = JSON.parse(String(e.stdout).trim());
  }
  assert.equal(out.assertionFailure, true);

  await writeFile(join(dir, 'b.test.mjs'), "import test from 'node:test'; test('syn', () => { throw new SyntaxError('bad'); });\n");
  let outSyn;
  try {
    execFileSync(process.execPath, nodeTestArgv(['b.test.mjs']).slice(1), { cwd: dir, env, encoding: 'utf8' });
    assert.fail('expected non-zero exit');
  } catch (e) {
    assert.equal(e.status, 1);
    outSyn = JSON.parse(String(e.stdout).trim());
  }
  assert.equal(outSyn.assertionFailure, false);
});

test("mutation: infinite-loop timeout or OOM on a mutant counts as killed while baseline stays strict", async () => {
  const { evaluateMutationGate } = await import(gate);
  const report = await evaluateMutationGate({ files, riskLevel: "high", concurrency: 3 }, async ({ mutant }) => {
    if (!mutant) return { exit: 0, passed: 5 };
    return { exit: 1, assertionFailure: false, killedByTimeout: true };
  });
  assert.equal(report.ok, true);
  assert.equal(report.total, 5);
  assert.equal(report.killed, 5);
});

test("mutation: bounded concurrency preserves deterministic mutant order and stops on invalid runner error", async () => {
  const { evaluateMutationGate } = await import(gate);
  let active = 0, peak = 0;
  const report = await evaluateMutationGate({ files, riskLevel: "high", concurrency: 3 }, async ({ mutant }) => {
    if (!mutant) return { exit: 0, passed: 5 };
    active++;
    peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 15));
    active--;
    return { exit: 1, assertionFailure: true };
  });
  assert.ok(peak >= 2 && peak <= 3, `expected bounded concurrency 2..3, got ${peak}`);
  assert.equal(report.total, 5);
  assert.equal(report.killed, 5);
  assert.deepEqual(
    report.results.map(r => r.start),
    [...report.results.map(r => r.start)].sort((a, b) => a - b),
  );
});

test("mutation: unhandledRejection, uncaughtException, hookFailed, and testTimeoutFailure kill mutants while infra causes stay invalid", async t => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { nodeTestArgv } = await import(new URL("./crap-gate.mjs", import.meta.url));
  const dir = await mkdtemp(join(tmpdir(), "mut-async-kill-"));
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  t.after(() => rm(dir, { recursive: true, force: true }));

  const runCase = async (name, code) => {
    await writeFile(join(dir, name), code);
    try {
      execFileSync(process.execPath, nodeTestArgv([name]).slice(1), { cwd: dir, env, encoding: "utf8", timeout: 10_000 });
      assert.fail(`expected non-zero exit for ${name}`);
    } catch (e) {
      assert.equal(e.status, 1, `unexpected exit for ${name}: ${e.status}`);
      return JSON.parse(String(e.stdout).trim().split("\n").at(-1));
    }
  };

  // Non-infra async/runtime failures count as killed
  const rejTypeErr = await runCase("rej-type.test.mjs",
    "import test from 'node:test'; import assert from 'node:assert/strict';\n" +
    "test('pass', () => assert.equal(1, 1));\n" +
    "test('assert', () => assert.equal(false, true));\n" +
    "test('async', async () => { Promise.reject(new TypeError('cannot read replace')); await new Promise(r => setTimeout(r, 25)); });\n");
  assert.equal(rejTypeErr.assertionFailure, true);
  assert.equal(rejTypeErr.passed, 1);

  const standaloneRej = await runCase("standalone-rej.test.mjs",
    "import test from 'node:test';\n" +
    "test('async-only', async () => { Promise.reject(new TypeError('solo reject')); await new Promise(r => setTimeout(r, 25)); });\n");
  assert.equal(standaloneRej.assertionFailure, true);

  const uncaughtTypeErr = await runCase("uncaught-type.test.mjs",
    "import test from 'node:test';\n" +
    "test('timer', async () => { setTimeout(() => { throw new TypeError('timer boom'); }, 5); await new Promise(r => setTimeout(r, 35)); });\n");
  assert.equal(uncaughtTypeErr.assertionFailure, true);

  const hookTypeErr = await runCase("hook-type.test.mjs",
    "import test, { beforeEach } from 'node:test';\n" +
    "beforeEach(() => { throw new TypeError('hook boom'); });\n" +
    "test('t1', () => {});\n");
  assert.equal(hookTypeErr.assertionFailure, true);

  const timeoutSub = await runCase("timeout-sub.test.mjs",
    "import test from 'node:test';\n" +
    "test('parent', { timeout: 50 }, async t => { await t.test('child', async () => { await new Promise(r => setTimeout(r, 500)); }); });\n");
  assert.equal(timeoutSub.assertionFailure, true);

  // Infra causes stay fail-closed even inside unhandledRejection / uncaughtException / hookFailed
  const rejSyn = await runCase("rej-syn.test.mjs",
    "import test from 'node:test';\n" +
    "test('syn', async () => { Promise.reject(new SyntaxError('bad')); await new Promise(r => setTimeout(r, 25)); });\n");
  assert.equal(rejSyn.assertionFailure, false);

  const uncaughtRef = await runCase("uncaught-ref.test.mjs",
    "import test from 'node:test';\n" +
    "test('ref', async () => { setTimeout(() => { throw new ReferenceError('missing'); }, 5); await new Promise(r => setTimeout(r, 35)); });\n");
  assert.equal(uncaughtRef.assertionFailure, false);

  const hookSyn = await runCase("hook-syn.test.mjs",
    "import test, { beforeEach } from 'node:test';\n" +
    "beforeEach(() => { throw new SyntaxError('bad hook'); });\n" +
    "test('t1', () => {});\n");
  assert.equal(hookSyn.assertionFailure, false);

  const rejMismatch = await runCase("rej-mismatch.test.mjs",
    "import test from 'node:test';\n" +
    "test('mm', async () => { Promise.reject(new Error('mutation_source_mismatch')); await new Promise(r => setTimeout(r, 25)); });\n");
  assert.equal(rejMismatch.assertionFailure, false);
});

test('mutation/TS: evaluates typed .ts source with exact byte-slice mutant offsets', async () => {
  const { evaluateMutationGate } = await import(gate);
  const tsSource = [
    'export type Bool = true | false;',
    'export interface Bounds { min: number; tag: "αβ"; }',
    'export function inRange<T extends Bounds>(x: number, b: T): boolean {',
    '  return x >= b.min && true;',
    '}',
  ].join('\n');
  const seen = [];
  const report = await evaluateMutationGate(
    { files: [{ path: 'scripts/mcp/range.ts', source: tsSource, hunks: [[1, 5]] }], riskLevel: 'high' },
    async ({ mutant }) => {
      if (!mutant) return { exit: 0, passed: 2 };
      assert.equal(tsSource.slice(mutant.start, mutant.end), mutant.original);
      assert.equal(mutant.line, 4);
      seen.push([mutant.original, mutant.replacement]);
      return { exit: 1, assertionFailure: true };
    },
  );
  assert.equal(report.ok, true);
  assert.equal(report.total, 3);
  assert.equal(report.killed, 3);
  assert.deepEqual(seen, [['&&', '||'], ['>=', '>'], ['true', 'false']]);
});

test('mutation/TS: L1 gate jobs and mandatoryProof run CRAP and byte-exact mutations end-to-end on native Node .ts files', async t => {
  const { evaluateCrapGate, runGateJob } = await import('./crap-gate.mjs');
  const { evaluateMutationGate } = await import('./mutation-gate.mjs');
  const { mandatoryProof, verifyMandatoryProof } = await import('./mandatory-proof.mjs');
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'shima-ts-check-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo'), journal = join(root, 'journal');
  await mkdir(worktree); await mkdir(journal); await mkdir(join(worktree, 'scripts', 'mcp'), { recursive: true });
  const git = async (...args) => (await exec('git', ['-C', worktree, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args])).stdout.trim();
  await git('init', '-q'); await git('commit', '--allow-empty', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');

  const srcPath = 'scripts/mcp/superbot-tools.ts';
  const testFile = 'scripts/mcp/superbot-tools.test.ts';
  await writeFile(join(worktree, srcPath), [
    'export interface Threshold { min: number; }',
    'export function allowed(n: number, cfg: Threshold = { min: 1 }): boolean {',
    '  return n >= cfg.min;',
    '}',
  ].join('\n') + '\n');
  await writeFile(join(worktree, testFile), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { allowed } from './superbot-tools.ts';",
    "test('boundary', () => { assert.equal(allowed(1), true); assert.equal(allowed(0), false); });",
  ].join('\n') + '\n');
  await git('add', '.'); await git('commit', '-qm', 'ts candidate');

  const job = {
    worktree,
    journal,
    base_sha,
    candidate_sha: await git('rev-parse', 'HEAD'),
    task_id: '229359',
    image: `sha256:${'e'.repeat(64)}`,
    tests: [testFile],
    timeoutMs: 10000,
  };
  const execDocker = async (bin, args) => {
    assert.equal(bin, 'docker');
    if (args[0] === 'info') return { stdout: '["name=rootless"]' };
    if (args[0] === 'rm') return { stdout: '' };
    const mount = args.find(arg => arg.endsWith(',dst=/candidate,readonly'));
    const cwd = mount.slice('type=bind,src='.length, mount.indexOf(',dst='));
    const argv = args.slice(args.indexOf(job.image) + 1);
    assert.equal(argv.shift(), 'node');
    return exec(process.execPath, argv, { cwd, env: { PATH: process.env.PATH }, timeout: 10000 });
  };

  const crap = await runGateJob(job, evaluateCrapGate, { execDocker });
  assert.equal(crap.ok, true);
  assert.deepEqual(crap.functions.map(f => [f.name, f.complexity, f.coverage]), [['allowed', 2, 1]]);

  const mutation = await runGateJob(job, (subject, run) =>
    evaluateMutationGate({ ...subject, riskLevel: 'high' }, run), { execDocker });
  assert.equal(mutation.ok, true);
  assert.equal(mutation.total, 1);
  assert.equal(mutation.killed, 1);
  assert.equal(mutation.results[0].path, srcPath);
  assert.equal(mutation.results[0].original, '>=');

  const profile = { checks: [{ image: job.image, timeoutMs: job.timeoutMs }], proofTests: [testFile] };
  const proof = await mandatoryProof(job, profile, {
    journal,
    git,
    execDocker,
    plan: {
      suite: 'full',
      affectedTests: [testFile],
      changedPaths: [srcPath, testFile],
      changedTestPaths: [testFile],
      high: true,
    },
  });
  assert.equal(verifyMandatoryProof(proof, job), true);
  assert.deepEqual(proof.required, ['crap', 'mutation']);
  assert.equal(proof.mutation.killed, 1);
});

test('mutation: mutant causing unresolved promise event-loop drain is counted as killed, not mutation_run_invalid', async t => {
  const { runGateJob } = await import('./crap-gate.mjs');
  const { evaluateMutationGate } = await import('./mutation-gate.mjs');
  const exec = promisify(execFile);
  const root = await mkdtemp(join(tmpdir(), 'mut-pending-promise-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worktree = join(root, 'repo'), journal = join(root, 'journal');
  await mkdir(worktree); await mkdir(journal);
  const git = async (...args) => (await exec('git', ['-C', worktree, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args])).stdout.trim();
  await git('init', '-q'); await git('commit', '--allow-empty', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');

  const srcPath = 'cleanup.mjs';
  const testFile = 'cleanup.test.mjs';
  await writeFile(join(worktree, srcPath), [
    'export function onChildExit(child, proc, done) {',
    '  if (child === proc) done();',
    '}',
  ].join('\n') + '\n');
  await writeFile(join(worktree, testFile), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { onChildExit } from './cleanup.mjs';",
    "test('resolves when active child exits', async () => {",
    '  const proc = { pid: 42 };',
    '  let settled = false;',
    '  await new Promise(resolve => {',
    '    queueMicrotask(() => onChildExit(proc, proc, () => { settled = true; resolve(); }));',
    '  });',
    '  assert.equal(settled, true);',
    '});',
  ].join('\n') + '\n');
  await git('add', '.'); await git('commit', '-qm', 'cleanup candidate');

  const job = {
    worktree,
    journal,
    base_sha,
    candidate_sha: await git('rev-parse', 'HEAD'),
    task_id: '231670',
    image: `sha256:${'f'.repeat(64)}`,
    tests: [testFile],
    timeoutMs: 10000,
  };
  const execDocker = async (bin, args) => {
    assert.equal(bin, 'docker');
    if (args[0] === 'info') return { stdout: '["name=rootless"]' };
    if (args[0] === 'rm') return { stdout: '' };
    const mount = args.find(arg => arg.endsWith(',dst=/candidate,readonly'));
    const cwd = mount.slice('type=bind,src='.length, mount.indexOf(',dst='));
    const argv = args.slice(args.indexOf(job.image) + 1);
    assert.equal(argv.shift(), 'node');
    return exec(process.execPath, argv, { cwd, env: { PATH: process.env.PATH }, timeout: 10000 });
  };

  const mutation = await runGateJob(job, (subject, run) =>
    evaluateMutationGate({ ...subject, riskLevel: 'high' }, run), { execDocker });
  assert.equal(mutation.ok, true);
  assert.equal(mutation.total, 1);
  assert.equal(mutation.killed, 1);
  assert.equal(mutation.results[0].path, srcPath);
  assert.equal(mutation.results[0].original, '===');
  assert.equal(mutation.results[0].killed, true);
});
