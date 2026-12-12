#!/usr/bin/env node
// Offline paired replay. Run as a separate process so neither repository
// configuration nor an inherited provider session can affect the comparison.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scenarios, fixture, candidate, git, mutation } from './token-bench/fixtures.mjs';
import { compareBudgets, prefixBudget, switchBudget } from './token-bench/budget.mjs';
import { loadFactory, intake, review, feedback, skills } from './token-bench/runners.mjs';
import { corpus, ledger, measure, packedReads, recordedReads, reviewTurns, sharedPrefix, totals } from './token-bench/replay.mjs';

const base = 'ad6235f3a28871c2df2d403569221393da01f9e4';
const repo = fileURLToPath(new URL('../', import.meta.url));
const modules = join(repo, 'node_modules');
assert.equal(await realpath(modules), modules, 'run in a checkout with a local npm ci');
const scratch = await mkdtemp(join(modules, '.df-replay-'));

async function factories() {
  const archive = join(scratch, 'before');
  await mkdir(archive);
  for (const key of Object.keys(process.env)) {
    if (!['PATH', 'LANG', 'TZ'].includes(key)) delete process.env[key];
  }
  Object.assign(process.env, { HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8', TZ: 'UTC',
    GIT_CONFIG_NOSYSTEM: '1', GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0', PYTHONDONTWRITEBYTECODE: '1' });
  assert.equal(git(repo, 'rev-parse', '--verify', base + '^{commit}'), base, 'fetch the pinned baseline commit');
  const input = execFileSync('git', ['--no-replace-objects', '-C', repo, 'archive', base,
    'board_pipeline', '.darkfactory', 'ops', 'specs', 'package.json'], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync('tar', ['-xf', '-', '--no-same-owner', '-C', archive], { input });
  return Promise.all([loadFactory(archive), loadFactory(repo)]);
}

function common(target, setup, original, checks, repair) {
  target.session([['lead', setup.lead]]);
  // Shell work carries no model tokens. Count visible test receipts and
  // a fresh session's rehydration when HC cannot resume the original one.
  const writer = [['worker', setup.worker], ['workerContext', original], ['checks', checks[0]]];
  if (repair?.context) {
    target.session(writer);
    target.session([['freshRework', repair.message], ['workerContext', repair.context], ['checks', checks[1]]]);
  } else {
    if (repair) writer.push(['feedback', repair.message], ['checks', checks[1]]);
    target.session(writer);
  }
}

// A separate sensitivity test charges observable work products as output
// once and as input at every subsequent step in the same session. Charge
// *both complete files* on every edit, even a one-character correction.
// No assumption about hidden reasoning, tool syntax or provider framing.
function writerOutputs(book, setup, states, repair) {
  book.session([['lead', setup.card]]);
  const turns = states.map(state => [
    ['worker', state.body, state.examples],
    ['handoff', setup.submission(state)],
  ]);
  assert.equal(turns.length, repair ? 2 : 1);
  if (repair?.context) {
    for (const session of turns) book.session(session);
  } else {
    book.session(turns.flat());
  }
}

function addRows(to, from) {
  for (const [role, row] of Object.entries(from)) {
    const record = to[role] ??= {};
    for (const [key, n] of Object.entries(row)) record[key] = (record[key] ?? 0) + n;
  }
}

// The two controls change one assumption at a time. Hold all original reads
// and boundaries fixed, or return those exact bytes in one tool response.
const modes = ['before', 'after', 'sameReads', 'sameEvidenceBatch', 'twoExtraReads'];
const collect = fn => Object.fromEntries(modes.map(k => [k, fn(k)]));

async function run() {
  const apis = await factories();
  const aggregate = collect(() => ({}));
  const outputs = apis.map(() => ledger());
  const cases = [], mutations = [];
  const prefixes = apis.map(() => ({ workerDevin: [], workerAgy: [], mixedWorker: [], critic: [] }));
  let seats = 0, arbiters = 0, rounds = 0, oldTurns = 0, newTurns = 0;
  for (const [ordinal, name] of scenarios.entries()) {
    const p = await fixture(scratch, name);
    const inputs = await Promise.all(apis.map((api, i) => intake(api, p, i === 0, ordinal)));
    const records = collect(() => ledger());
    const last = [], repairs = [];
    const patches = [], checks = [], states = [];
    async function measureMutations(state, expectGreen) {
      const row = {};
      for (const [j, api] of apis.entries()) {
        const { result, runs } = await mutation(api, p, state);
        assert.equal(result.ok, expectGreen);
        row[j ? 'after' : 'before'] = { concurrency: api.DEFAULT_MUTATION_CONCURRENCY, planned: result.total, runs, killed: result.killed, ok: result.ok };
        if (!result.ok) {
          const reason = 'mandatory_proof_failed';
          repairs[j] = await inputs[j].fresh(reason, state, { reason, required: ['mutation'],
            ...api.summarizeMandatoryProofFailure({ mutation: result }) });
        }
      }
      assert.equal(row.before.planned, row.after.planned);
      mutations.push(row);
    }
    if (name === 'factory-short') {
      const weak = await candidate(p, 0, true);
      states.push(weak);
      checks.push(weak.check);
      await measureMutations(weak, false);
    }
    for (const [i, panel] of p.panels.entries()) {
      const state = await candidate(p, i);
      states.push(state);
      checks.push(state.check);
      if (name === 'factory-short') await measureMutations(state, true);
      const ctx = await corpus(p);
      rounds++;
      for (const [j, api] of apis.entries()) {
        const result = await review(api, scratch, p, inputs[j], state, i, last[j]);
        if (state.objection) repairs[j] = await feedback(api, scratch, inputs[j], state, result.finding);
        if (p.repo === 'darkfactory' && i === 0) {
          for (const [key, text] of Object.entries(inputs[j].prefixControl)) prefixes[j][key].push(text);
          prefixes[j].mixedWorker.push(inputs[j].worker);
          prefixes[j].critic.push(result.packets.dev.text);
        }
        for (const { reply } of Object.values(result.packets)) outputs[j].session([['critic', reply]]);
        if (result.arbitration) outputs[j].session([['arbiter', JSON.stringify(result.arbitrationReply)]]);
        last[j] = result;
      }
      if (last[0].arbitration) {
        arbiters++;
        for (const mode of modes) records[mode].session([['arbiter', last[Number(mode !== 'before')].arbitration]]);
      }
      patches.push(Buffer.byteLength(last[0].packets.dev.active));
      for (const [key, trace] of Object.entries(panel)) {
        const a = last[0].packets[key], b = last[1].packets[key];
        assert.equal(a.active, b.active, 'paired active patch');
        assert.equal(a.full, b.full, 'paired full patch');
        const old = recordedReads(trace, a, ctx);
        const packed = packedReads(b, ctx);
        seats++;
        oldTurns += old.length + 1;
        newTurns += packed.length + 1;
        records.before.session(reviewTurns(a.text, old));
        records.after.session(reviewTurns(b.text, packed));
        records.sameReads.session(reviewTurns(b.text, old));
        records.sameEvidenceBatch.session(reviewTurns(b.text, [old.flat()]));
        records.twoExtraReads.session(reviewTurns(b.text, [...packed, ...ctx.files.slice(1, 3).map(s => [s])]));
      }
    }
    for (const mode of modes) {
      const j = Number(mode !== 'before');
      common(records[mode], inputs[j], p.original, checks, repairs[j]);
      addRows(aggregate[mode], records[mode].rows);
    }
    outputs.forEach((book, j) => writerOutputs(book, inputs[j], states, repairs[j]));
    cases.push({ name, patches, before: totals(records.before.rows), after: totals(records.after.rows) });
  }
  const results = collect(mode => totals(aggregate[mode]));
  const workProducts = {};
  for (const [j, mode] of ['before', 'after'].entries()) {
    const combined = {};
    addRows(combined, aggregate[mode]);
    addRows(combined, outputs[j].rows);
    workProducts[mode] = { ...totals(combined), emitted: totals(outputs[j].rows), components: outputs[j].rows };
  }
  // Deliberately stack the stresses as well. The simulated extra reads
  // occur before a seat's final vote, so no emitted reply gets repeated.
  const stressed = {};
  addRows(stressed, aggregate.twoExtraReads);
  addRows(stressed, outputs[1].rows);
  workProducts.twoExtraReads = totals(stressed);
  const [before, after] = prefixes.map(group => {
    for (const texts of Object.values(group)) assert.equal(texts.length, 3);
    const measured = Object.fromEntries(Object.entries(group).map(([role, texts]) => [role, sharedPrefix(texts)]));
    return { ...measured, worker: Math.min(measured.workerDevin, measured.workerAgy) };
  });
  // Demonstrate sensitivity in uncached-token equivalents. Nothing in
  // the replay ledger receives a cache discount or a routing credit.
  const skill = measure(skills).tokens;
  const prefix = { tokens: skill, turns: 10, cachedFraction: 0.1, lazyCost: skill + 100, useRate: 0.1 };
  const routing = { rebuildCost: after.worker * 0.9, savingsPerTurn: 100, remainingTurns: 5,
    eligible: true, toolsDrained: true };
  const sensitivity = { illustrative: true, prefix: { ...prefix, ...prefixBudget(prefix) },
    routing: { ...routing, ...switchBudget(routing) } };
  return { base, tokenizer: 'o200k_base', sensitivity, scenarios: cases.length, rounds, seats, arbiters, oldTurns, newTurns,
    ...results, cases, mutations, workProducts, sharedPrefix: { before, after }, components: { before: aggregate.before, after: aggregate.after } };
}

const ratio = (a, b) => (a / b).toFixed(2) + 'x';
function format(r) {
  const lines = [`Baseline ${r.base} vs checkout, ${r.tokenizer}. Offline input replay, no billing or cache credit.`,
    `${r.scenarios} cards, ${r.rounds} panels, ${r.seats} seats, ${r.arbiters} arbitrations. Reader turns ${r.oldTurns} -> ${r.newTurns}.`,
    'Packet results assume complete planned reads. sameReads preserves the original tool turns.',
    '                          v1 tokens    v2 tokens    ratio     v1 bytes     v2 bytes'];
  function row(label, a, b, k, bytes) {
    return [label.padEnd(22), String(a[k]).padStart(12), String(b[k]).padStart(12), ratio(a[k], b[k]).padStart(8),
      String(a[bytes]).padStart(12), String(b[bytes]).padStart(12)].join(' ');
  }
  for (const [key, a] of Object.entries(r.components.before)) {
    lines.push(row(key, a, r.components.after[key], 'tokens', 'bytes'));
  }
  lines.push(row('One copy', r.before, r.after, 'tokens', 'bytes'));
  lines.push(row('With history', r.before, r.after, 'withHistory', 'bytesWithHistory'));
  lines.push(row('Plus work products', r.workProducts.before, r.workProducts.after, 'withHistory', 'bytesWithHistory'));
  for (const mode of modes.slice(2)) lines.push(row(mode, r.before, r[mode], 'withHistory', 'bytesWithHistory'));
  lines.push(row('Both stresses', r.workProducts.before, r.workProducts.twoExtraReads, 'withHistory', 'bytesWithHistory'));
  for (const c of r.cases) lines.push(row(c.name, c.before, c.after, 'withHistory', 'bytesWithHistory'));
  const { before, after } = r.sharedPrefix;
  lines.push(`Same-model factory prefix tokens, minimum worker ${before.worker} -> ${after.worker}, critic ${before.critic} -> ${after.critic}.`);
  for (const row of r.mutations) {
    lines.push(`Mutation ${row.before.ok ? 'green' : 'red'}, variants run ${row.before.runs} -> ${row.after.runs} of ${row.after.planned}.`);
  }
  return lines.join('\n');
}

try {
  const results = await run();
  console.log(process.argv.includes('--json') ? JSON.stringify(results, null, 2) : format(results));
  const failures = compareBudgets(results);
  if (failures.length) {
    console.error('Replay budget failed for ' + failures.join(', '));
    process.exitCode = 1;
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
