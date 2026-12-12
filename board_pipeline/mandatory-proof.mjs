// Trusted L1 orchestration. The worker supplies neither commands nor gate receipts.
import { lstat, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { analyzeBlastRadius, diffTestPlan } from './blast-radius.mjs';
import { evaluateCrapGate, isAnalyzableJsPath, nodeTestArgv, withGateJob } from './crap-gate.mjs';
import { evaluateL3VisualGate } from './l3-visual-gate.mjs';
import { evaluateMutationGate } from './mutation-gate.mjs';
import { needsPanel } from './review-panel.mjs';
import { reviewDiffStats } from './review-runner.mjs';
import { offlineDockerRunner, unpackExact } from './runtime.mjs';
import { expectedMutants, trustedModelCases } from '../specs/tla/check.mjs';

const fail = reason => { throw new Error(reason); };
const core = p => p.startsWith('board_pipeline/') || /schema|migration|\.sql$/i.test(p);
const isSafeNodeTest = p => typeof p === 'string' && !p.startsWith('-') &&
  /^(?:[\w.-]+\/)*[\w.-]+\.(?:test|spec)\.[cm]?[jt]s$/.test(p) &&
  !p.split('/').some(seg => seg === '.' || seg === '..');

export async function proofPlanFor(binding, onRisk) {
  const { changedPaths, changedLines, binary } = await reviewDiffStats(binding);
  const scratch = await mkdtemp(join(tmpdir(), 'proof-plan-'));
  try {
    const root = join(scratch, 'tree');
    await mkdir(root);
    await unpackExact(binding.worktree, binding.candidate_sha, join(scratch, 'tree.tar'), root);
    const report = analyzeBlastRadius({ repoRoot: root, changedPaths });
    const risk = { binary, changedLines, blastRadius: report };
    const high = needsPanel(risk) || changedPaths.some(core);
    onRisk?.({ base: binding.base_sha, candidate: binding.candidate_sha, worktree: binding.worktree, risk });
    const changedTestPaths = [];
    for (const p of changedPaths) {
      if (!isSafeNodeTest(p)) continue;
      try {
        const st = await lstat(join(root, p));
        if (st.isFile() && !st.isSymbolicLink()) changedTestPaths.push(p);
      } catch { /* deleted or absent in candidate */ }
    }
    return { ...diffTestPlan(report, binary), changedPaths, changedTestPaths, high };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function approvedTests(profile, binding, git, plan, recipe) {
  let tests = profile.proofTests;
  let packageTests = [];
  if (tests === undefined) {
    const recipeTests = Array.isArray(recipe?.argv) && recipe.argv[0] === 'node' && recipe.argv[1] === '--test'
      ? recipe.argv.slice(2).filter(arg => typeof arg === 'string' && !arg.startsWith('-') && !arg.includes('*'))
      : [];
    let list = null;
    try { list = JSON.parse(await git('show', `${binding.base_sha}:package.json`)).scripts?.test; } catch { /* fallback */ }
    if (typeof list === 'string' && list.startsWith('node --test ')) {
      const tracked = (await git('ls-tree', '-rz', '--name-only', binding.base_sha)).split('\0').filter(Boolean);
      packageTests = list.slice('node --test '.length).split(/\s+/).flatMap(p => {
        if (!p.includes('*')) return [p];
        if (!/^[\w./-]*\/\*\.test\.[cm]?[jt]s$/.test(p) || p.startsWith('-') ||
            p.split('/').some(seg => !seg || seg === '.' || seg === '..')) fail('proof_test_glob_invalid');
        const [prefix, suffix] = p.split('*');
        return tracked.filter(t => t.startsWith(prefix) && t.endsWith(suffix) && !t.slice(prefix.length).includes('/'));
      });
    }
    if (recipeTests.length > 0) tests = recipeTests;
    else if (packageTests.length > 0) tests = packageTests;
    else fail('proof_test_list_required');
  }
  const changedPool = new Set([...tests, ...packageTests]);
  const changedTests = Array.isArray(plan.changedTestPaths)
    ? plan.changedTestPaths.filter(isSafeNodeTest)
    : plan.changedPaths.filter(p => changedPool.has(p) || isSafeNodeTest(p));
  const approvedAffected = tests.filter(t => plan.affectedTests.includes(t));
  const baseSelected = (plan.suite === 'full' || !approvedAffected.length) ? tests : approvedAffected;
  const selected = [...new Set([...baseSelected, ...changedTests])];
  nodeTestArgv(selected);
  return selected;
}

// Serialized trusted program, run in a read-only, no-network container. Copy
// only TLA modules; neither candidate Java classes nor check scripts execute.
async function checkModels(cases) {
  const fs = await import('node:fs/promises'), path = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const results = [];
  for (const { model, cfg, invariant, fault } of cases) {
    const source = path.resolve('/candidate', model), dir = path.dirname(source);
    if (await fs.realpath(source) !== source || !(await fs.stat(source)).isFile()) throw Error('invalid_model');
    const cwd = await fs.mkdtemp('/tmp/proof-');
    try {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.name.endsWith('.tla')) continue;
        if (!entry.isFile()) throw Error('invalid_model_module');
        await fs.copyFile(path.join(dir, entry.name), path.join(cwd, entry.name));
      }
      await fs.writeFile(path.join(cwd, 'Proof.cfg'), cfg);
      const r = spawnSync('java', ['-XX:+UseParallelGC', '-XX:ActiveProcessorCount=2', '-Xmx512m', '-jar',
        process.env.TLA_TOOLS_JAR, '-workers', '1', '-deadlock', '-config', 'Proof.cfg', path.basename(model)],
        { cwd, encoding: 'utf8', timeout: 25000, maxBuffer: 4 << 20 });
      const output = r.stdout + r.stderr;
      const violations = [...output.matchAll(/Invariant (\w+) is violated\./g)].map(m => m[1]);
      const ok = invariant ? r.status === 12 && violations.length === 1 && violations[0] === invariant :
        r.status === 0 && output.includes('No error has been found');
      results.push({ model, invariant, fault, code: r.status, ok });
    } finally { await fs.rm(cwd, { recursive: true, force: true }); }
  }
  console.log(JSON.stringify(results));
}

async function tlcProof(binding, profile, models, io) {
  const recipe = profile.checks?.find(r => (r.l1Profile ?? profile.l1Profile ?? profile.l1Default) === 'tla-node');
  if (!recipe) fail('tlc_recipe_missing');
  const cases = [];
  for (const model of models) {
    if (!/^(?:[\w.-]+\/)*[A-Za-z][\w]*\.tla$/.test(model)) fail('tlc_model_invalid');
    const named = model.startsWith('specs/tla/') && model === `specs/tla/${basename(model)}` &&
      await trustedModelCases(basename(model, '.tla'));
    const cfg = named || [{ cfg: await io.git('show', `${binding.base_sha}:${model.slice(0, -4)}.cfg`) }];
    if (!cfg[0].cfg.trim()) fail('tlc_config_missing');
    cases.push(...cfg.map(c => ({ model, ...c })));
  }
  const check = offlineDockerRunner(io.journal, io);
  const result = await check(binding, { l1Profile: 'tla-node', check: { ...recipe, cwd: '.',
    argv: ['node', '--input-type=module', '-e', `await (${checkModels})(${JSON.stringify(cases)})`] } });
  if (!result.ok) fail('tlc_runner_failed');
  const log = await readFile(join(io.journal, result.evidence.file), 'utf8');
  const rows = JSON.parse(log.trimEnd().split('\n').at(-1));
  if (!Array.isArray(rows) || rows.length !== cases.length || !rows.every((r, i) => r.model === cases[i].model &&
    r.invariant === cases[i].invariant && r.ok === true && r.code === (r.invariant ? 12 : 0))) fail('tlc_case_failed');
  return { ...result, base_sha: binding.base_sha, models: rows.filter(r => !r.invariant), mutants: rows.filter(r => r.invariant) };
}

export const DEFAULT_MUTATION_CONCURRENCY = 2;

export function resolveMutationConcurrency(env = process.env) {
  const raw = env?.DF_MUTATION_CONCURRENCY;
  if (typeof raw !== 'string') return DEFAULT_MUTATION_CONCURRENCY;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return DEFAULT_MUTATION_CONCURRENCY;
  return Math.min(4, Math.max(1, Number.parseInt(trimmed, 10)));
}

export async function mandatoryProof(binding, profile, io) {
  const plan = io.plan ?? await proofPlanFor(binding);
  const proof = { sha: binding.candidate_sha, base_sha: binding.base_sha, plan, required: [] };
  if (plan.changedPaths.some(isAnalyzableJsPath)) {
    const recipe = profile.checks?.find(r => (r.l1Profile ?? profile.l1Profile ?? 'node') === 'node') ?? profile.checks?.[0];
    const job = { ...binding, image: recipe?.image, mounts: recipe?.mounts, timeoutMs: recipe?.timeoutMs,
      l1Profile: recipe?.l1Profile ?? profile.l1Profile, journal: io.journal, tests: await approvedTests(profile, binding, io.git, plan, recipe) };
    proof.required.push('crap');
    if (plan.high) proof.required.push('mutation');
    await withGateJob(job, io, async measure => {
      proof.crap = await measure(evaluateCrapGate);
      if (!plan.high || !proof.crap.ok) return;
      const concurrency = Number.isSafeInteger(io?.mutationConcurrency) && io.mutationConcurrency >= 1 && io.mutationConcurrency <= 4
        ? io.mutationConcurrency
        : resolveMutationConcurrency();
      proof.mutation = await measure((subject, run, inspect) =>
        evaluateMutationGate({ ...subject, riskLevel: 'high', concurrency }, run, inspect));
    });
  }
  const models = plan.changedPaths.filter(p => p.endsWith('.tla'));
  if (models.length) {
    proof.required.push('tlc');
    proof.tlc = await tlcProof(binding, profile, models, io);
  }
  if (profile?.l3Visual?.enabled === true) {
    proof.required.push('l3_visual');
    let result;
    if (typeof io?.runL3VisualGate === 'function') {
      result = await io.runL3VisualGate(binding, profile.l3Visual, evaluateL3VisualGate);
    } else if (typeof io?.l3VisualRunner === 'function') {
      result = await evaluateL3VisualGate({ ...profile.l3Visual, runner: io.l3VisualRunner });
    } else {
      result = { ok: false, reason: 'l3_visual_runner_missing', violations: ['l3_visual_runner_missing'] };
    }
    proof.l3_visual = { ...result, sha: binding.candidate_sha, base_sha: binding.base_sha };
  }
  return proof;
}

const crapFunctionPasses = f => Number.isFinite(f?.crap) && f.crap >= 0 &&
  (f.crap <= 30 || (Number.isSafeInteger(f.legacyBaseComplexity) && f.legacyBaseComplexity > 30 &&
    Number.isSafeInteger(f.complexity) && f.complexity <= f.legacyBaseComplexity + 2));

function pickSurvivingSamples(survivingByFile, byFileSurvivors, limit = 25) {
  const queues = survivingByFile.map(f => byFileSurvivors.get(f.path) ?? []);
  const samples = [];
  for (let round = 0; samples.length < limit; round++) {
    let added = false;
    for (const q of queues) {
      if (round >= q.length || samples.length >= limit) continue;
      const m = q[round];
      samples.push({
        path: m.path.slice(0, 240),
        ...(Number.isSafeInteger(m.line) && m.line > 0 ? { line: m.line } : {}),
        ...(typeof m.original === 'string' ? { original: m.original.slice(0, 20) } : {}),
        ...(typeof m.replacement === 'string' ? { replacement: m.replacement.slice(0, 20) } : {}),
      });
      added = true;
    }
    if (!added) break;
  }
  return samples;
}

function summarizeSurvivingMutants(results) {
  if (!Array.isArray(results) || results.length === 0) return {};
  const byFile = new Map();
  const byFileSurvivors = new Map();
  for (const m of results) {
    if (!m || typeof m.path !== 'string' || !m.path) continue;
    const filePath = m.path.slice(0, 240);
    const entry = byFile.get(filePath) ?? { path: filePath, surviving: 0, total: 0, lineSet: new Set() };
    entry.total++;
    if (m.killed === false) {
      entry.surviving++;
      if (Number.isSafeInteger(m.line) && m.line > 0) entry.lineSet.add(m.line);
      const list = byFileSurvivors.get(filePath) ?? [];
      list.push(m);
      byFileSurvivors.set(filePath, list);
    }
    byFile.set(filePath, entry);
  }
  const survivingByFile = [...byFile.values()]
    .filter(e => e.surviving > 0)
    .sort((a, b) => b.surviving - a.surviving || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, 10)
    .map(e => ({ path: e.path, surviving: e.surviving, total: e.total, lines: [...e.lineSet].sort((a, b) => a - b).slice(0, 20) }));
  if (survivingByFile.length === 0) return {};
  return { survivingByFile, survivingSamples: pickSurvivingSamples(survivingByFile, byFileSurvivors) };
}

export function summarizeMandatoryProofFailure(proof) {
  const out = {};
  if (proof?.crap && proof.crap.ok !== true) {
    const failedFunctions = (Array.isArray(proof.crap.functions) ? proof.crap.functions : [])
      .filter(f => !crapFunctionPasses(f))
      .slice(0, 10)
      .map(f => ({
        path: f.path, name: f.name, start: f.start, complexity: f.complexity,
        coverage: f.coverage, crap: f.crap,
        ...(f.legacyBaseComplexity === undefined ? {} : { legacyBaseComplexity: f.legacyBaseComplexity }),
      }));
    out.crap = { ok: false, failedFunctions };
  }
  if (proof?.mutation && proof.mutation.ok !== true) {
    const killed = Number.isSafeInteger(proof.mutation.killed) ? proof.mutation.killed : 0;
    const total = Number.isSafeInteger(proof.mutation.total) ? proof.mutation.total : 0;
    const details = summarizeSurvivingMutants(proof.mutation.results);
    const { executed, skipped, reason } = proof.mutation;
    const progress = skipped > 0
      ? { rate: null, executed, skipped, reason }
      : { rate: total > 0 ? Number((killed / total).toFixed(3)) : 0 };
    out.mutation = { ok: false, killed, total, ...progress, ...details };
  }
  if (proof?.tlc && proof.tlc.ok !== true) {
    out.tlc = { ok: false };
  }
  if (proof?.l3_visual && proof.l3_visual.ok !== true) {
    out.l3_visual = {
      ok: false,
      violations: Array.isArray(proof.l3_visual.violations) ? proof.l3_visual.violations.slice(0, 10) : [],
      ...(proof.l3_visual.reason ? { reason: proof.l3_visual.reason } : {}),
    };
  }
  return out;
}

export function verifyMandatoryProof(proof, binding, profile) {
  if (proof?.sha !== binding.candidate_sha || proof.base_sha !== binding.base_sha || !Array.isArray(proof.required)) return false;
  const paths = proof.plan?.changedPaths;
  if (!Array.isArray(paths) || !paths.every(p => typeof p === 'string') || typeof proof.plan.high !== 'boolean') return false;
  const models = paths.filter(p => p.endsWith('.tla'));
  const js = paths.some(isAnalyzableJsPath);
  const needL3 = profile?.l3Visual?.enabled === true ||
    (profile === undefined && Array.isArray(proof?.required) && proof.required.includes('l3_visual'));
  const required = [...(js ? ['crap'] : []), ...(js && proof.plan.high ? ['mutation'] : []), ...(models.length ? ['tlc'] : []),
    ...(needL3 ? ['l3_visual'] : [])];
  if (JSON.stringify(proof.required) !== JSON.stringify(required)) return false;
  return required.every(key => {
    const r = proof[key];
    if (r?.ok !== true || r.sha !== proof.sha || r.base_sha !== proof.base_sha) return false;
    switch (key) {
      case 'crap': return Array.isArray(r.functions) && r.functions.every(f => Number.isFinite(f.crap) && f.crap >= 0 &&
        (f.crap <= 30 || (Number.isSafeInteger(f.legacyBaseComplexity) && f.legacyBaseComplexity > 30 &&
          Number.isSafeInteger(f.complexity) && f.complexity <= f.legacyBaseComplexity + 2)));
      case 'mutation': return Number.isSafeInteger(r.total) && r.total > 0 && Number.isSafeInteger(r.killed) &&
        r.killed <= r.total && 5 * r.killed >= 4 * r.total &&
        (r.executed === undefined || r.executed === r.total) && (r.skipped === undefined || r.skipped === 0) &&
        r.reason !== 'mutation_threshold_unreachable' &&
        (r.results === undefined || (Array.isArray(r.results) && r.results.length === r.total &&
          r.results.filter(m => m?.killed === true).length === r.killed &&
          r.results.filter(m => m?.killed === false).length === r.total - r.killed));
      case 'tlc': return Array.isArray(r.models) && models.every(model => r.models.some(m => m.model === model && m.ok === true && m.code === 0)) &&
        Array.isArray(r.mutants) && r.mutants.every(m => m.ok === true && m.code === 12 && m.invariant) &&
        models.every(model => JSON.stringify(r.mutants.filter(m => m.model === model).map(m => m.invariant)) ===
          JSON.stringify(expectedMutants(model)));
      case 'l3_visual': return Array.isArray(r.violations) && r.violations.length === 0;
      default: return false;
    }
  });
}
