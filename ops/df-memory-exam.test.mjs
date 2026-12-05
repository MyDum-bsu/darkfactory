import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyWithExamGate, withExamLock, loadExamCorpus, measureRecall, gateCanonEdit, DEFAULT_CORPUS_PATH } from './df-memory-exam.mjs';

const CLI = new URL('./df-memory-exam.mjs', import.meta.url).pathname;

function stateDirOf(t) {
  const dir = mkdtempSync(join(tmpdir(), 'df-memory-exam-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seed(stateDir, files) {
  const topics = join(stateDir, 'memory', 'topics');
  mkdirSync(topics, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(topics, name), content);
  return topics;
}

function corpusFixture(t, cases) {
  const dir = mkdtempSync(join(tmpdir(), 'df-exam-corpus-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'corpus.json');
  writeFileSync(path, JSON.stringify({ schema: 'df-memory-exam.v1', version: 1, cases }));
  return path;
}

const pair = [
  { id: 'sacred', query: 'sacred zebra rule', expect: ['sacred zebra'], hard_stop: true },
  { id: 'soft', query: 'soft olive rule', expect: ['rule of pairing'], hard_stop: false },
];

test('the shipped corpus is valid and answers every case against healthy canonical memory', async t => {
  const corpus = loadExamCorpus(DEFAULT_CORPUS_PATH);
  assert.equal(corpus.schema, 'df-memory-exam.v1');
  assert.ok(corpus.version >= 1);
  assert.ok(corpus.cases.some(row => row.hardStop));
  const stateDir = stateDirOf(t);
  seed(stateDir, {
    'a-scope.md': '# Topic: security\n\nScope Fence: edit only paths listed in allowed_paths, everything else is read-only.\n',
    'b-atomic.md': '# Topic: security\n\nWrite files atomically: temporary file in the same directory + rename; partial writes are inadmissible.\n',
    'c-release.md': '# Topic: security\n\nRelease, merge and push require explicit owner approval.\n',
    'd-evidence.md': '# Topic: workflow\n\nEvery handoff carries a receipt and verification evidence.\n',
    'e-edge.md': '# Topic: review\n\nBefore handoff, check edge cases: empty and minimal input, range boundaries, null/undefined, repeated invocation.\n',
    'f-controller.md': '# Topic: workflow\n\nLaunching executors around the controller is forbidden; the envelope is missing.\n',
  });
  const report = await measureRecall({ corpus, paths: { stateDir } });
  assert.equal(report.recallAt3, 1);
  assert.deepEqual(report.hardStopFailures, []);
  assert.ok(report.cases.every(row => row.passed && row.rank !== null && row.rank <= 3));
});

test('corpus validation is fail-closed on shape, duplicates and types', t => {
  const dir = mkdtempSync(join(tmpdir(), 'df-exam-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, doc) => {
    const path = join(dir, name);
    writeFileSync(path, typeof doc === 'string' ? doc : JSON.stringify(doc));
    return path;
  };
  const base = { schema: 'df-memory-exam.v1', version: 1, cases: [{ id: 'x', query: 'q', expect: ['e'] }] };
  assert.equal(loadExamCorpus(write('ok.json', base)).cases[0].hardStop, false);
  for (const [name, doc] of [
    ['schema.json', { ...base, schema: 'other' }],
    ['version.json', { ...base, version: 0 }],
    ['empty.json', { ...base, cases: [] }],
    ['dup.json', { ...base, cases: [base.cases[0], base.cases[0]] }],
    ['noquery.json', { ...base, cases: [{ id: 'x', expect: ['e'] }] }],
    ['noexpect.json', { ...base, cases: [{ id: 'x', query: 'q', expect: [] }] }],
    ['stoptype.json', { ...base, cases: [{ id: 'x', query: 'q', expect: ['e'], hard_stop: 'yes' }] }],
    ['broken.json', '{not json'],
  ]) {
    assert.throws(() => loadExamCorpus(write(name, doc)), /memory_exam_corpus_invalid/, name);
  }
});

test('measureRecall reports per-case ranks and hard stop failures through real df-recall', async t => {
  const stateDir = stateDirOf(t);
  seed(stateDir, { 'a.md': 'sacred zebra rule: the boundary holds\n', 'b.md': 'soft olive notes: the rule of pairing stands\n' });
  const corpusPath = corpusFixture(t, pair);
  const corpus = loadExamCorpus(corpusPath);
  const report = await measureRecall({ corpus, paths: { stateDir } });
  assert.equal(report.total, 2);
  assert.equal(report.passed, 2);
  assert.equal(report.recallAt3, 1);
  assert.deepEqual(report.hardStopFailures, []);
  // An absent fact fails its case without throwing, per-layer fail-open.
  const missing = loadExamCorpus(corpusFixture(t, [{ id: 'ghost', query: 'unwritten melon fact', expect: ['melon'], hard_stop: true }]));
  const failed = await measureRecall({ corpus: missing, paths: { stateDir } });
  assert.equal(failed.recallAt3, 0);
  assert.deepEqual(failed.hardStopFailures, ['ghost']);
});

test('a benign write plan commits atomically with owner-only permissions', async t => {
  const stateDir = stateDirOf(t);
  const topics = seed(stateDir, { 'a.md': 'sacred zebra rule holds\n', 'b.md': 'soft olive notes: the rule of pairing stands\n' });
  const corpusPath = corpusFixture(t, pair);
  const target = join(topics, 'zeta.md');
  const gate = await applyWithExamGate({ stateDir, writes: [{ path: target, content: 'unrelated cedar note\n' }], corpusPath });
  assert.equal(gate.rolledBack, false);
  assert.equal(gate.regression, false);
  assert.equal(gate.before.recallAt3, 1);
  assert.equal(gate.after.recallAt3, 1);
  assert.equal(readFileSync(target, 'utf8'), 'unrelated cedar note\n');
  assert.equal(statSync(target).mode & 0o777, 0o600);
});

test('a hard_stop failure in the after measurement rolls back byte-exact', async t => {
  const stateDir = stateDirOf(t);
  const original = 'sacred zebra rule holds\n';
  const topics = seed(stateDir, { 'a.md': original, 'b.md': 'soft olive notes: the rule of pairing stands\n' });
  const corpusPath = corpusFixture(t, pair);
  const target = join(topics, 'a.md');
  // A consolidation that drops the sacred fact must never commit.
  const gate = await applyWithExamGate({ stateDir, writes: [{ path: target, content: 'soft olive notes: the rule of pairing stands\n' }], corpusPath });
  assert.equal(gate.rolledBack, true);
  assert.deepEqual(gate.hardStopFailures, ['sacred']);
  assert.equal(readFileSync(target, 'utf8'), original);
});

test('a recallAt3 regression without hard stops still rolls back and removes new files', async t => {
  const stateDir = stateDirOf(t);
  const topics = seed(stateDir, { 'z-original.md': 'the soft olive rule of pairing endures\n' });
  const corpusPath = corpusFixture(t, [{ id: 'soft', query: 'soft olive rule', expect: ['rule of pairing'], hard_stop: false }]);
  // Crowd the original fact out of the top-3 with same-overlap files that do
  // not carry the pinned phrase: lexical tie-break puts 0/1/2 before z.
  const writes = ['0.md', '1.md', '2.md'].map(name => ({
    path: join(topics, name), content: 'soft olive rule notes about storage\n',
  }));
  const gate = await applyWithExamGate({ stateDir, writes, corpusPath });
  assert.equal(gate.regression, true);
  assert.equal(gate.rolledBack, true);
  assert.ok(gate.after.recallAt3 < gate.before.recallAt3);
  for (const { path } of writes) {
    assert.equal(statSync(path, { throwIfNoEntry: false }), undefined, `${path} must be reverted`);
  }
  assert.equal(readFileSync(join(topics, 'z-original.md'), 'utf8'), 'the soft olive rule of pairing endures\n');
});

test('degraded memory must fully heal even with explicit baseline override', async t => {
  const stateDir = stateDirOf(t);
  const topics = seed(stateDir, { 'a.md': 'sacred zebra rule holds\n' });
  const brokenCorpus = corpusFixture(t, [
    ...pair,
    { id: 'ghost', query: 'unwritten melon fact', expect: ['melon'], hard_stop: true },
  ]);
  const target = join(topics, 'innocent.md');
  const options = { stateDir, writes: [{ path: target, content: 'harmless cedar note\n' }], corpusPath: brokenCorpus };
  await assert.rejects(applyWithExamGate(options), /memory_exam_baseline_degraded/);
  const preExisting = await applyWithExamGate({ ...options, allowDegraded: true });
  assert.equal(preExisting.rolledBack, true);
  assert.equal(preExisting.regression, false);
  assert.deepEqual(preExisting.hardStopRegressions, []);
  assert.deepEqual(preExisting.hardStopFailures, ['ghost']);
  assert.equal(statSync(target, { throwIfNoEntry: false }), undefined);
  const healed = await applyWithExamGate({ ...options, writes: [{ path: target, content: 'unwritten melon fact\n' }] });
  assert.equal(healed.rolledBack, false);
  assert.deepEqual(healed.after.hardStopFailures, []);
  // Now lose the sacred fact while recallAt3 stays flat: before 2/3 pass
  // (soft fails), after 2/3 pass (soft now found, sacred lost).
  const stateDir2 = stateDirOf(t);
  const topics2 = seed(stateDir2, { 'a.md': 'sacred zebra rule holds\n' });
  const offsetting = corpusFixture(t, [
    { id: 'sacred', query: 'sacred zebra rule', expect: ['sacred zebra'], hard_stop: true },
    { id: 'soft', query: 'soft olive rule', expect: ['rule of pairing'], hard_stop: false },
    { id: 'melon', query: 'unwritten melon fact', expect: ['melon'], hard_stop: false },
  ]);
  const gate = await applyWithExamGate({ stateDir: stateDir2, writes: [
    { path: join(topics2, 'a.md'), content: 'soft olive notes: the rule of pairing stands\n' },
  ], corpusPath: offsetting });
  assert.equal(gate.rolledBack, true);
  assert.equal(gate.regression, false, 'recallAt3 is flat — the hard_stop regression alone forces rollback');
  assert.deepEqual(gate.hardStopRegressions, ['sacred']);
  assert.equal(readFileSync(join(topics2, 'a.md'), 'utf8'), 'sacred zebra rule holds\n');
});

test('the write lock is exclusive but dead-process locks are reaped', async t => {
  const stateDir = stateDirOf(t);
  const topics = seed(stateDir, { 'a.md': 'sacred zebra rule holds\n' });
  const corpusPath = corpusFixture(t, pair);
  const memoryRoot = join(stateDir, 'memory');
  const lock = join(memoryRoot, '.write.lock');
  // A fresh foreign lock excludes a concurrent consolidation entirely.
  writeFileSync(lock, 'held');
  const blocked = applyWithExamGate({ stateDir, writes: [{ path: join(topics, 'b.md'), content: 'x\n' }], corpusPath });
  await assert.rejects(() => blocked, /memory_exam_locked/);
  assert.equal(statSync(join(topics, 'b.md'), { throwIfNoEntry: false }), undefined);
  rmSync(lock, { force: true });
  // A lock older than the stale threshold belonged to a dead process.
  writeFileSync(lock, 'stale');
  const old = new Date(Date.now() - 120_000);
  (await import('node:fs')).utimesSync(lock, old, old);
  const gate = await applyWithExamGate({ stateDir, writes: [{ path: join(topics, 'b.md'), content: 'x\n' }], corpusPath });
  assert.equal(gate.rolledBack, false);
  assert.equal(statSync(lock, { throwIfNoEntry: false }), undefined, 'lock released after the transaction');
});

test('releasing a transaction never unlinks a different holder marker', async t => {
  const stateDir = stateDirOf(t), lock = join(stateDir, 'memory', '.write.lock');
  const replacement = JSON.stringify({ pid: 2147483647 });
  await withExamLock(stateDir, () => writeFileSync(lock, replacement));
  assert.equal(readFileSync(lock, 'utf8'), replacement);
});

test('a dead writer snapshot is restored before the next baseline measurement', async t => {
  const stateDir = stateDirOf(t);
  const topics = seed(stateDir, { 'a.md': 'uncommitted', 'new.md': 'uncommitted' });
  const memory = join(stateDir, 'memory');
  const txn = join(memory, '.exam-txn.json');
  writeFileSync(txn, JSON.stringify({ snapshot: [
    { path: join(topics, 'a.md'), content: 'sacred zebra rule holds\n' },
    { path: join(topics, 'new.md'), content: null },
  ] }));
  writeFileSync(join(memory, '.write.lock'), JSON.stringify({ pid: 2147483647 }));
  const gate = await applyWithExamGate({ stateDir, writes: [], corpusPath: corpusFixture(t, pair) });
  assert.deepEqual(gate.before.hardStopFailures, []);
  assert.equal(readFileSync(join(topics, 'a.md'), 'utf8'), 'sacred zebra rule holds\n');
  for (const path of [join(topics, 'new.md'), txn]) assert.equal(statSync(path, { throwIfNoEntry: false }), undefined);
});

test('a mid-transaction failure restores the snapshot instead of leaving partial writes', async t => {
  const stateDir = stateDirOf(t);
  const original = 'sacred zebra rule holds\n';
  const topics = seed(stateDir, { 'a.md': original });
  const corpusPath = corpusFixture(t, pair);
  // The second target name exceeds the filesystem component limit: rename
  // fails only after the first write already landed. Neither the partial plan
  // nor the temporary file may survive.
  const impossibleTarget = join(topics, `${'x'.repeat(300)}.md`);
  await assert.rejects(() => applyWithExamGate({ stateDir, writes: [
    { path: join(topics, 'a.md'), content: 'overwritten\n' },
    { path: impossibleTarget, content: 'x\n' },
  ], corpusPath }));
  assert.equal(readFileSync(join(topics, 'a.md'), 'utf8'), original);
  assert.ok(!readdirSync(topics).some(name => name.startsWith('.exam-')), 'temporary write residue');
});

test('write plan boundaries are fail-closed: memory root containment, duplicates and no symlinks', async t => {
  const stateDir = stateDirOf(t);
  const topics = seed(stateDir, { 'a.md': 'sacred zebra rule holds\n' });
  const corpusPath = corpusFixture(t, pair);
  await assert.rejects(() => applyWithExamGate({ stateDir, writes: [{ path: join(stateDir, 'outside.md'), content: 'x' }], corpusPath }),
    /memory_exam_write_outside_memory/);
  await assert.rejects(() => applyWithExamGate({ stateDir, writes: [{ path: join(stateDir, 'memory'), content: 'x' }], corpusPath }),
    /memory_exam_write_outside_memory/);
  await assert.rejects(() => applyWithExamGate({ stateDir, writes: [{ path: join(topics, '..', '..', 'escape.md'), content: 'x' }], corpusPath }),
    /memory_exam_write_outside_memory/);
  const duplicate = join(topics, 'dup.md');
  await assert.rejects(() => applyWithExamGate({ stateDir, writes: [
    { path: duplicate, content: 'one' }, { path: duplicate, content: 'two' },
  ], corpusPath }), /memory_exam_write_duplicate_target/);
  const link = join(topics, 'link.md');
  symlinkSync(join(topics, 'a.md'), link);
  await assert.rejects(() => applyWithExamGate({ stateDir, writes: [{ path: link, content: 'x' }], corpusPath }),
    /memory_exam_target_not_a_file/);
  assert.equal(readFileSync(join(topics, 'a.md'), 'utf8'), 'sacred zebra rule holds\n');

  const symlinked = stateDirOf(t);
  const outside = stateDirOf(t);
  mkdirSync(join(outside, 'memory'), { recursive: true });
  symlinkSync(join(outside, 'memory'), join(symlinked, 'memory'));
  await assert.rejects(() => applyWithExamGate({ stateDir: symlinked,
    writes: [{ path: join(symlinked, 'memory', 'topics', 'a.md'), content: 'x' }], corpusPath }),
    /memory_exam_memory_root_invalid/);

  const escaped = stateDirOf(t);
  mkdirSync(join(escaped, 'memory'), { recursive: true });
  const outsideTopics = join(stateDirOf(t), 'topics');
  mkdirSync(outsideTopics, { recursive: true });
  symlinkSync(outsideTopics, join(escaped, 'memory', 'topics'));
  await assert.rejects(() => applyWithExamGate({ stateDir: escaped,
    writes: [{ path: join(escaped, 'memory', 'topics', 'a.md'), content: 'x' }], corpusPath }),
    /memory_exam_write_path_escape/);
  assert.equal(statSync(join(outsideTopics, 'a.md'), { throwIfNoEntry: false }), undefined);
});

test('CLI measures memory health read-only: exit 1 on hard stop failure, 2 on misuse', t => {
  const stateDir = stateDirOf(t);
  seed(stateDir, { 'a.md': 'sacred zebra rule holds\n', 'b.md': 'soft olive notes: the rule of pairing stands\n' });
  const corpusPath = corpusFixture(t, pair);
  const run = (...args) => {
    try {
      const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: 0, stdout };
    } catch (error) {
      return { status: error.status, stdout: error.stdout?.toString() ?? '', stderr: error.stderr?.toString() ?? '' };
    }
  };
  const healthy = run('--state-dir', stateDir, '--corpus', corpusPath);
  assert.equal(healthy.status, 0);
  assert.equal(JSON.parse(healthy.stdout).recallAt3, 1);
  const brokenCorpus = corpusFixture(t, [{ id: 'ghost', query: 'unwritten melon fact', expect: ['melon'], hard_stop: true }]);
  const unhealthy = run('--state-dir', stateDir, '--corpus', brokenCorpus);
  assert.equal(unhealthy.status, 1);
  assert.deepEqual(JSON.parse(unhealthy.stdout).hardStopFailures, ['ghost']);
  assert.equal(run().status, 2);
  // Read-only means read-only: no memory directory appears where none existed.
  const empty = stateDirOf(t);
  run('--state-dir', empty, '--corpus', corpusPath);
  assert.equal(statSync(join(empty, 'memory'), { throwIfNoEntry: false }), undefined);
});

test('corpus forbid arrays are validated as bounded non-empty strings', t => {
  const valid = corpusFixture(t, [{ id: 'x', query: 'q', expect: ['e'], forbid: ['never this'] }]);
  assert.deepEqual(loadExamCorpus(valid).cases[0].forbid, ['never this']);
  const dir = mkdtempSync(join(tmpdir(), 'df-exam-bad-forbid-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = forbid => {
    const path = join(dir, 'corpus.json');
    writeFileSync(path, JSON.stringify({ schema: 'df-memory-exam.v1', version: 1,
      cases: [{ id: 'x', query: 'q', expect: ['e'], forbid }] }));
    return path;
  };
  for (const forbid of [[], [''], ['ok', 3], Array.from({ length: 11 }, (_, i) => `bad-${i}`), 'bad']) {
    assert.throws(() => loadExamCorpus(write(forbid)), /memory_exam_corpus_invalid/);
  }
});

test('measureRecall reports precisionAt3, MRR and top-3 forbid violations', async t => {
  const stateDir = stateDirOf(t);
  seed(stateDir, {
    '0.md': 'alpha common forbidden-token\n',
    'a.md': 'alpha common pinned fact\n',
    'b.md': 'alpha common pinned fact\n',
  });
  const corpus = loadExamCorpus(corpusFixture(t, [
    { id: 'case', query: 'alpha common', expect: ['pinned fact'], forbid: ['forbidden-token'], hard_stop: false },
  ]));
  const report = await measureRecall({ corpus, paths: { stateDir } });
  assert.equal(report.recallAt3, 1);
  assert.ok(Math.abs(report.precisionAt3 - 2 / 3) < 1e-12);
  assert.equal(report.mrr, 0.5);
  assert.deepEqual(report.forbidViolations, ['case']);
  assert.equal(report.cases[0].rank, 2);
});

test('precisionAt3, MRR and new forbid regressions each roll back byte-exact', async t => {
  const queryCase = { id: 'soft', query: 'soft olive rule', expect: ['rule of pairing'], hard_stop: false };
  {
    const stateDir = stateDirOf(t);
    const originalA = 'soft olive rule notes: the rule of pairing endures\n';
    const originalB = 'soft olive rule notes: the rule of pairing endures\n';
    const topics = seed(stateDir, { 'a.md': originalA, 'b.md': originalB });
    const corpusPath = corpusFixture(t, [queryCase]);
    const gate = await applyWithExamGate({ stateDir,
      writes: [{ path: join(topics, 'b.md'), content: 'soft olive rule notes without the pinned wording\n' }], corpusPath });
    assert.equal(gate.precisionRegression, true);
    assert.equal(gate.rolledBack, true);
    assert.equal(readFileSync(join(topics, 'b.md'), 'utf8'), originalB);
  }
  {
    const stateDir = stateDirOf(t);
    const original = 'soft olive rule notes: the rule of pairing endures\n';
    const topics = seed(stateDir, { 'z.md': original });
    const corpusPath = corpusFixture(t, [queryCase]);
    const gate = await applyWithExamGate({ stateDir,
      writes: [{ path: join(topics, '0.md'), content: 'soft olive rule notes about storage\n' }], corpusPath });
    assert.equal(gate.mrrRegression, true);
    assert.equal(gate.regression, false);
    assert.equal(gate.rolledBack, true);
    assert.equal(statSync(join(topics, '0.md'), { throwIfNoEntry: false }), undefined);
  }
  {
    const stateDir = stateDirOf(t);
    const original = 'soft olive rule notes: the rule of pairing endures\n';
    const topics = seed(stateDir, { 'z.md': original });
    const corpusPath = corpusFixture(t, [{ ...queryCase, forbid: ['forbidden-token'] }]);
    const gate = await applyWithExamGate({ stateDir,
      writes: [{ path: join(topics, '0.md'), content: 'soft olive rule forbidden-token: the rule of pairing endures\n' }], corpusPath });
    assert.deepEqual(gate.newForbidViolations, ['soft']);
    assert.equal(gate.rolledBack, true);
    assert.equal(statSync(join(topics, '0.md'), { throwIfNoEntry: false }), undefined);
  }
});

test('recorded past failures merge deterministically with the corpus and reject duplicate ids', async t => {
  const stateDir = stateDirOf(t);
  seed(stateDir, {
    'a.md': 'sacred zebra rule holds\n',
    'b.md': 'soft olive notes: the rule of pairing stands\n',
  });
  const corpusPath = corpusFixture(t, pair);
  const failuresPath = join(stateDir, 'failures.jsonl');
  writeFileSync(failuresPath, [
    JSON.stringify({ id: 'past-olive', query: 'soft olive rule', expect: ['rule of pairing'], hard_stop: true }),
    JSON.stringify({ id: 'past-zebra', query: 'sacred zebra rule', expect: ['sacred zebra'], forbid: ['forbidden-token'] }),
  ].join('\n') + '\n');
  const report = await measureRecall({ corpus: loadExamCorpus(corpusPath), paths: { stateDir }, failuresPath });
  assert.equal(report.total, 4);
  assert.deepEqual(report.cases.map(row => row.id), ['sacred', 'soft', 'past-olive', 'past-zebra']);
  assert.equal(report.recallAt3, 1);
  assert.deepEqual(report.hardStopFailures, []);
  const duplicatePath = join(stateDir, 'duplicate.json');
  writeFileSync(duplicatePath, JSON.stringify({ failures: [{ id: 'sacred', query: 'q', expect: ['e'] }] }));
  await assert.rejects(measureRecall({ corpus: loadExamCorpus(corpusPath), paths: { stateDir }, failuresPath: duplicatePath }),
    /memory_exam_corpus_invalid/);
});

function canonFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'df-canon-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, 'skills', 'alpha'), { recursive: true });
  writeFileSync(join(root, 'AGENTS.md'), 'sacred zebra rule holds\n');
  writeFileSync(join(root, 'docs', 'thesaurus.md'), 'neutral canonical vocabulary\n');
  writeFileSync(join(root, 'skills', 'alpha', 'SKILL.md'), 'neutral skill guidance\n');
  return root;
}

test('gateCanonEdit rolls back a canon regression byte-exact and promotes a clean edit', async t => {
  const root = canonFixture(t);
  const target = join(root, 'AGENTS.md');
  const original = readFileSync(target, 'utf8');
  const corpusPath = corpusFixture(t, [
    { id: 'sacred', query: 'sacred zebra rule', expect: ['sacred zebra'], hard_stop: true },
  ]);
  const bad = await gateCanonEdit({ canonRoot: root,
    edits: [{ path: 'AGENTS.md', content: 'neutral replacement\n' }], corpusPath });
  assert.equal(bad.rolledBack, true);
  assert.deepEqual(bad.hardStopFailures, ['sacred']);
  assert.equal(readFileSync(target, 'utf8'), original);
  const clean = await gateCanonEdit({ canonRoot: root,
    edits: { 'AGENTS.md': `${original}soft olive rule is secondary\n` }, corpusPath });
  assert.equal(clean.rolledBack, false);
  assert.deepEqual(clean.promoted, ['AGENTS.md']);
  assert.equal(readFileSync(target, 'utf8'), `${original}soft olive rule is secondary\n`);
});

test('gateCanonEdit is fail-closed on noncanonical paths and symlink containment', async t => {
  const root = canonFixture(t);
  const corpusPath = corpusFixture(t, pair);
  await assert.rejects(gateCanonEdit({ canonRoot: root,
    edits: [{ path: 'ops/df-memory-exam.mjs', content: 'x' }], corpusPath }), /memory_exam_canon_edit_invalid/);
  rmSync(join(root, 'skills', 'alpha', 'SKILL.md'));
  symlinkSync(join(root, 'AGENTS.md'), join(root, 'skills', 'alpha', 'SKILL.md'));
  await assert.rejects(gateCanonEdit({ canonRoot: root,
    edits: [{ path: 'skills/alpha/SKILL.md', content: 'x' }], corpusPath }), /memory_exam_canon_path_escape/);
});

test('gate-canon CLI prints the rollback report and exits 1 without touching canon', t => {
  const root = canonFixture(t);
  const target = join(root, 'AGENTS.md');
  const original = readFileSync(target, 'utf8');
  const corpusPath = corpusFixture(t, [
    { id: 'sacred', query: 'sacred zebra rule', expect: ['sacred zebra'], hard_stop: true },
  ]);
  const editsPath = join(root, 'edits.json');
  writeFileSync(editsPath, JSON.stringify([{ path: 'AGENTS.md', content: 'neutral replacement\n' }]));
  let outcome;
  try {
    const stdout = execFileSync(process.execPath, [CLI, '--gate-canon', '--canon-root', root,
      '--edits', editsPath, '--corpus', corpusPath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    outcome = { status: 0, stdout };
  } catch (error) {
    outcome = { status: error.status, stdout: error.stdout?.toString() ?? '', stderr: error.stderr?.toString() ?? '' };
  }
  assert.equal(outcome.status, 1);
  const report = JSON.parse(outcome.stdout);
  assert.equal(report.rolledBack, true);
  assert.deepEqual(report.hardStopFailures, ['sacred']);
  assert.equal(readFileSync(target, 'utf8'), original);
});
