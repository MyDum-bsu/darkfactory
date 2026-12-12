import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { link, lstat, symlink, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

import { acceptHeld } from './acceptance.mjs';
import agyStream from './agy-stream.cjs';
import { nativeBoardPort } from './native-board.mjs';
import { isolatedNeonReviewRunner } from './neon-review.mjs';
import { NEON_CRITIC } from './review-policy.mjs';
import { parseReviewTranscript } from './review-runner.mjs';
import { commitFile, neonFixture } from './review-test-fixture.mjs';
import { memoryBoardSdk } from './board-test-fixture.mjs';
import { loadSdk } from './sdk.mjs';
import { aggregateTelemetry, createTelemetryRecorder, formatTelemetryReport, formatTelemetrySummary,
  normalizeUsage, roundGateOf, threadUsage, TELEMETRY_MAX_BYTES, TELEMETRY_MAX_ROTATIONS,
  TELEMETRY_PHASES } from './telemetry.mjs';
import { buildWorkerTransport, createTurnObserver } from './run-transport.mjs';
import { deterministicRuntimeId } from './worker-runtime.mjs';

const exec = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

const subject_digest = 'a'.repeat(64);
const verdict = { verdict: 'PASS', subject_digest, summary: 'Matches the spec',
  findings: [], checked_invariants: ['arithmetic'] };

// Поток agy с заданным usage в result (валидные поля RESULT_FIELDS).
function agyStreamWithUsage(cwd, usage, { reads = ['diff.patch', 'candidate/sum.js'] } = {}) {
  const conversation_id = 'synthetic-review';
  return [
    { event: 'init', conversation_id, init: { model: NEON_CRITIC.model, cwd, permission_mode: 'request-review', tools: [] } },
    { event: 'step_update', step_update: { conversation_id, step_index: 0, state: 'DONE', step_type: 'user_input' } },
    ...reads.map((path, i) => ({ event: 'step_update', step_update: {
      conversation_id, step_index: i + 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file',
      tool_info: { name: 'read_file', parameters: { Path: path } },
    } })),
    { event: 'step_update', step_update: { conversation_id, step_index: reads.length + 1,
      state: 'DONE', step_type: 'agent_response' } },
    { event: 'result', result: { conversation_id, status: 'SUCCESS', num_turns: 1,
      response: JSON.stringify(verdict), ...(usage ? { usage } : {}) } },
  ].map(x => JSON.stringify(x)).join('\n');
}

const noResourceMetrics = { cacheHitPct: null, sidekickSharePct: null, peakRamMiB: null,
  ciMinutes: null, quotaDeltaPct: null };

test('normalizeUsage: agy/openai/camelCase/pi формы, ноль валиден, мусор — null', () => {
  assert.deepEqual(normalizeUsage({ input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2 }),
    { input: 10, output: 3, cached: 2, ...noResourceMetrics });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 7, completion_tokens: 5, cached_tokens: 1 }),
    { input: 7, output: 5, cached: 1, ...noResourceMetrics });
  assert.deepEqual(normalizeUsage({ inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0 }),
    { input: 1, output: 2, cached: 0, ...noResourceMetrics });
  // pi-форма: плоское cacheRead и вложенный prompt_tokens_details.
  assert.deepEqual(normalizeUsage({ input: 11, output: 4, cacheRead: 6 }),
    { input: 11, output: 4, cached: 6, ...noResourceMetrics });
  assert.deepEqual(normalizeUsage({ prompt_tokens: 9, completion_tokens: 2,
    prompt_tokens_details: { cached_tokens: 7 } }), { input: 9, output: 2, cached: 7, ...noResourceMetrics });
  assert.deepEqual(normalizeUsage({ input_tokens: 0 }), { input: 0, output: null, cached: null, ...noResourceMetrics });
  assert.equal(normalizeUsage(null), null);
  assert.equal(normalizeUsage('42'), null);
  assert.equal(normalizeUsage({ foo: 'bar' }), null);
  assert.equal(normalizeUsage({ input_tokens: -3 }), null);
  assert.equal(normalizeUsage({ input_tokens: Number.POSITIVE_INFINITY }), null);
});

test('resource measurements: normalization is strict and idempotent, including metric-only usage', () => {
  for (const key of Object.keys(noResourceMetrics)) {
    for (const value of [undefined, null, false, '', '3', [], {}, NaN, -Infinity, Infinity, -1, 0, 0.25, 100, 101]) {
      const expected = typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
      const usage = normalizeUsage({ input: 0, [key]: value });
      assert.deepEqual(usage, { input: 0, output: null, cached: null, ...noResourceMetrics, [key]: expected });
      assert.deepEqual(normalizeUsage(usage), usage);
      if (expected === null) assert.equal(normalizeUsage({ [key]: value }), null);
      else assert.equal(normalizeUsage({ [key]: value })?.[key], expected);
    }
  }
});

test('resource measurements: the recorder retains role diagnostics across rounds', () => {
  const recorder = createTelemetryRecorder();
  recorder.recordUsage('worker', { input: 20, peakRamMiB: 90, ciMinutes: 0.5, quotaDeltaPct: 1 });
  recorder.recordUsage('worker', { peakRamMiB: 12, ciMinutes: 2, quotaDeltaPct: 0.5, sidekickSharePct: 0 });
  assert.deepEqual(recorder.summary().tokens.worker, { input: 20, output: null, cached: null,
    peakRamMiB: 90, ciMinutes: 2.5, quotaDeltaPct: 1.5, sidekickSharePct: 0 });
});

test('threadUsage: защита от неизвестных форм снимков bb/pi', () => {
  assert.deepEqual(threadUsage({ thread: { usage: { input_tokens: 5, output_tokens: 2 } } }),
    { input: 5, output: 2, cached: null, ...noResourceMetrics });
  assert.deepEqual(threadUsage({ event: { usage: { prompt_tokens: 3, completion_tokens: 1 } } }),
    { input: 3, output: 1, cached: null, ...noResourceMetrics });
  assert.deepEqual(threadUsage({ usage: { input_tokens: 9 } }), { input: 9, output: null, cached: null, ...noResourceMetrics });
  assert.equal(threadUsage({ thread: { status: 'idle' } }), null);
  assert.equal(threadUsage(null), null);
});

test('roundGateOf: те же соответствия гейтов, что в worker-selector', () => {
  assert.equal(roundGateOf('local_checks_failed'), 'l1');
  assert.equal(roundGateOf('tamper_gate_failed'), 'tamper');
  assert.equal(roundGateOf('visual_gate_failed'), 'l3');
  assert.equal(roundGateOf('review_verdict:REVIEW_BLOCKED'), 'l2');
  assert.equal(roundGateOf('arbiter_directed_rework'), 'arbiter');
  assert.equal(roundGateOf('no_progress_deterministic_gate'), null);
  assert.equal(roundGateOf(undefined), null);
});

test('roundGateOf: scope_fence_violation → scope_fence и виден в rounds.gates', async t => {
  assert.equal(roundGateOf('scope_fence_violation'), 'scope_fence');
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-fence-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0 });
  await rec.phase('spawn', async () => {});
  rec.recordRound({ outcome: 'rework', reason: 'scope_fence_violation' });
  assert.deepEqual(rec.summary().rounds.gates, { scope_fence: 1 });
});

test('телеметрия попытки: фазы, окно воркера, раунды, токены, JSONL 0600', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-unit-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  let now = 1000;
  const rec = createTelemetryRecorder({ journal, clock: () => now,
    models: { critic: NEON_CRITIC, arbiter: { provider: 'openai', model: 'gpt-6.2-sol' } } });

  // spawn: 1000 → 2200.
  const spawned = await rec.phase('spawn', async () => { now = 2200; return { id: 'thr_x' }; },
    { worker: { provider: 'acp-devin', model: 'swe-2-high' } });
  assert.deepEqual(spawned, { id: 'thr_x' });
  rec.workerResume({ subject: { task_id: '9001', attempt_id: 'att-1', epoch: 3 } });
  // Окно воркера закрывается в начале l1_local: 3000 − 2200 = 800.
  now = 3000;
  rec.roundStart();
  await rec.phase('l1_local', async () => { now = 3900; }, { workerWindow: true });
  await rec.phase('tamper', async () => { now = 4100; }, { workerWindow: true });
  await rec.phase('worker_feedback', async () => { now = 4200; });
  rec.recordRound({ outcome: 'rework', reason: 'local_checks_failed' });
  rec.workerResume({});
  // Окно воркера: 8000 − 4200 = 3800; итого 4600.
  now = 8000;
  rec.roundStart();
  await rec.phase('l2_critic', async () => { now = 11500; }, { workerWindow: true });
  rec.recordUsage('critic', { input_tokens: 1234, output_tokens: 567, cache_read_input_tokens: 890 }, 'agy_stream');
  rec.recordRound({ outcome: 'verified' });
  const { record, summary } = await rec.finish({ outcome: 'done', open: false });

  assert.equal(record.task_id, '9001');
  assert.equal(record.attempt_id, 'att-1');
  assert.equal(record.epoch, 3);
  assert.deepEqual(record.phases_ms, { spawn: 1200, worker: 4600, l1_local: 900, l1_proof: null, tamper: 200,
    l3_visual: null, l2_critic: 3500, arbiter: null, total: 10500, worker_feedback: 100 });
  assert.deepEqual(record.rounds, { total: 2, rework: 1, pass: 1, arbitration: 0, open: 0,
    gates: { l1: 1 } });
  assert.deepEqual(record.tokens.critic, { input: 1234, output: 567, cached: 890, source: 'agy_stream' });
  assert.equal(record.tokens.worker, null);
  assert.deepEqual(record.models.worker, { provider: 'acp-devin', model: 'swe-2-high' });
  assert.deepEqual(record.models.critic, { provider: 'google', model: 'gemini-4-neon' });
  assert.equal(record.partial, false);
  assert.equal(record.outcome, 'done');
  assert.equal(record.open, false);
  assert.match(summary, /total=10\.5s/);
  assert.match(summary, /spawn=1\.2s/);
  assert.match(summary, /worker=4\.6s/);
  assert.match(summary, /l1_local=0\.9s/);
  assert.match(summary, /rounds=2 rw=1 pass=1/);
  assert.match(summary, /tok\[critic\]=1234 \/ 567 \/ 890/);
  assert.match(summary, /tok\[worker\]=-/);
  // Не измеренное не выдумывается: arbiter/l3 отсутствуют среди фаз строки.
  const parts = summary.split(' ');
  assert.equal(parts.some(part => part.startsWith('arbiter=')), false);
  assert.equal(parts.some(part => part.startsWith('l3_visual=')), false);
  assert.equal(parts.some(part => part.startsWith('worker_feedback=')), false);
  for (const phase of TELEMETRY_PHASES) assert.ok(Object.hasOwn(record.phases_ms, phase));

  // Полная запись — одна строка в приватном JSONL-журнале попытки.
  const file = join(journal, 'telemetry.jsonl');
  const stats = await lstat(file);
  assert.equal(stats.mode & 0o777, 0o600);
  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.kind, 'attempt_summary');
  assert.equal(entry.schema, 1);
  assert.equal(entry.outcome, 'done');
  assert.equal(entry.phases_ms.total, 10500);
  assert.match(entry.started_at, /^\d{4}-/);
});

test('fail-open: ошибка шага проходит без изменений, длительность фиксируется', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-fail-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  let now = 0;
  const rec = createTelemetryRecorder({ journal, clock: () => now });
  await assert.rejects(rec.phase('l1_local', async () => { now += 123; throw new Error('boom'); }),
    { message: 'boom' });
  const { record, summary } = await rec.finish({ outcome: 'hold', open: false });
  assert.equal(record.phases_ms.l1_local, 123);
  assert.equal(record.rounds.total, 0);
  assert.ok(summary.includes('l1_local=0.1s'));
});

test('fail-open: недоступный журнал не ломает finish; повторный finish кэшируется', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-write-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal: join(journal, 'missing', 'deeper'), clock: () => 5 });
  await rec.phase('spawn', async () => {});
  const first = await rec.finish({ outcome: 'done', open: false });
  assert.ok(first.summary);
  assert.equal(first.record.outcome, 'done');
  const again = await rec.finish({ outcome: 'hold', open: true });
  assert.equal(again, first);
});

test('fail-open: пустая телеметрия не создаёт файл', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-empty-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0 });
  const { record, summary } = await rec.finish({ outcome: 'idle' });
  assert.equal(record, null);
  assert.equal(summary, null);
  await assert.rejects(lstat(join(journal, 'telemetry.jsonl')), { code: 'ENOENT' });
});

test('rotation: переполненный telemetry.jsonl сдвигается перед дописью, старая ротация удаляется', async t => {
  assert.equal(TELEMETRY_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(TELEMETRY_MAX_ROTATIONS, 3);
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-rotate-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const file = join(journal, 'telemetry.jsonl');
  const active = `${'x'.repeat(600)}\n`;
  await writeFile(file, active);
  await writeFile(`${file}.1`, 'first\n');
  await writeFile(`${file}.2`, 'second\n');
  await writeFile(`${file}.3`, 'third\n');

  const rec = createTelemetryRecorder({ journal, clock: () => 0, maxBytes: 1024, maxRotations: 3 });
  await rec.phase('spawn', async () => {});
  const { record } = await rec.finish({ outcome: 'done', open: false });
  assert.ok(record);

  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).kind, 'attempt_summary');
  assert.equal(await readFile(`${file}.1`, 'utf8'), active);
  assert.equal(await readFile(`${file}.2`, 'utf8'), 'first\n');
  assert.equal(await readFile(`${file}.3`, 'utf8'), 'second\n');
  await assert.rejects(lstat(`${file}.4`), { code: 'ENOENT' });
});

test('rotation: активный файл в пределах лимита дописывается без ротации', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-no-rotate-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const file = join(journal, 'telemetry.jsonl');
  await writeFile(file, 'seed\n');
  const rec = createTelemetryRecorder({ journal, clock: () => 0, maxBytes: 64 * 1024, maxRotations: 1 });
  await rec.phase('spawn', async () => {});
  await rec.finish({ outcome: 'done', open: false });

  const lines = (await readFile(file, 'utf8')).trim().split('\n');
  assert.equal(lines[0], 'seed');
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[1]).kind, 'attempt_summary');
  await assert.rejects(lstat(`${file}.1`), { code: 'ENOENT' });
});

test('partial: попытка, подхваченная после рестарта, помечается partial', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-partial-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0 });
  await rec.phase('l2_critic', async () => {});
  const { record } = await rec.finish({ outcome: 'uncertain', open: true });
  assert.equal(record.partial, true);
  assert.equal(record.open, true);
  assert.equal(record.outcome, 'uncertain');
  // workerResume ни разу не вызывался — фаза worker null, а не ноль.
  assert.equal(record.phases_ms.worker, null);
});

test('recordUsage: суммирует токены по раундам, null не выдумывается', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-sum-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0 });
  rec.recordUsage('critic', { input: 100, output: 50, cacheRead: 10 }, 'pi_stream');
  rec.recordUsage('critic', { input_tokens: 30, output_tokens: 20 }, 'agy_stream');
  // Preserve cache observations and label mixed sources explicitly.
  assert.deepEqual(rec.summary().tokens.critic,
    { input: 130, output: 70, cached: 10, source: 'mixed' });
  assert.deepEqual(rec.summary().tokens.worker, null);
  // Раунд без чисел (null) не ломает накопленное и не выдумывает нули.
  rec.recordUsage('critic', null);
  rec.recordUsage('critic', { garbage: true });
  assert.deepEqual(rec.summary().tokens.critic,
    { input: 130, output: 70, cached: 10, source: 'mixed' });
  // Первый вызов без cached: null сохраняется, а не превращается в 0.
  const first = createTelemetryRecorder({ journal, clock: () => 0 });
  first.recordUsage('critic', { input_tokens: 10, output_tokens: 2 });
  assert.deepEqual(first.summary().tokens.critic, { input: 10, output: 2, cached: null });
});

test('phases_status: последний исход фазы ok/fail, восстановление после сбоя', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-status-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  let now = 0;
  const rec = createTelemetryRecorder({ journal, clock: () => now });
  await rec.phase('spawn', async () => { now += 100; });
  rec.workerResume({});
  now += 50;
  // l2_critic упал: ошибка шага проходит наружу, фаза фиксируется как fail.
  await assert.rejects(
    rec.phase('l2_critic', async () => { now += 200; throw new Error('review_error'); },
      { workerWindow: true }),
    { message: 'review_error' });
  let snap = rec.summary();
  assert.equal(snap.phases_status.spawn, 'ok');
  assert.equal(snap.phases_status.l2_critic, 'fail');
  // Окно воркера закрыто в начале l2_critic — 'ok' независимо от исхода гейта.
  assert.equal(snap.phases_status.worker, 'ok');
  // Неизмеренные фазы опускаются, total — не измеряемая фаза.
  for (const absent of ['arbiter', 'l1_local', 'l3_visual', 'tamper', 'total']) {
    assert.equal(Object.hasOwn(snap.phases_status, absent), false, absent);
  }
  // Перезапуск после сбоя: последний исход ok перекрывает fail.
  await rec.phase('l2_critic', async () => { now += 150; });
  snap = rec.summary();
  assert.equal(snap.phases_status.l2_critic, 'ok');
  // Финальная строка журнала несёт те же статусы.
  await rec.finish({ outcome: 'done', open: false });
  const line = JSON.parse((await readFile(join(journal, 'telemetry.jsonl'), 'utf8')).trim());
  assert.equal(line.phases_status.l2_critic, 'ok');
  assert.equal(line.phases_status.spawn, 'ok');
});

test('repo_id/labels/cost_usd: захват в observe, сводка и строка журнала', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-meta-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0,
    subject: { task_id: '9001', attempt_id: 'a1', epoch: 1, repo_id: 'darkfactory',
      labels: { size: 'M', domain: 'backend' } } });
  await rec.phase('spawn', async () => {});
  // Оба соглашения recordCost; двоично-точные суммы: 0.5 + 0.25 + 0.125 = 0.875.
  assert.equal(rec.recordCost('critic', { cost_usd: 0.5 }), 0.5);
  assert.equal(rec.recordCost(0.25), 0.25);
  assert.equal(rec.recordCost('worker', { usage: { cost_usd: 0.125 } }), 0.125);
  const snap = rec.summary();
  assert.equal(snap.repo_id, 'darkfactory');
  assert.deepEqual(snap.labels, { size: 'M', domain: 'backend' });
  assert.equal(snap.cost_usd, 0.875);
  const { record } = await rec.finish({ outcome: 'done', open: false });
  assert.equal(record.repo_id, 'darkfactory');
  assert.equal(record.cost_usd, 0.875);
  const line = JSON.parse((await readFile(join(journal, 'telemetry.jsonl'), 'utf8')).trim().split('\n')[0]);
  assert.equal(line.repo_id, 'darkfactory');
  assert.deepEqual(line.labels, { size: 'M', domain: 'backend' });
  assert.equal(line.cost_usd, 0.875);

  // camelCase repoId и верхнеуровневые size/domain; trimmed-значения.
  const second = createTelemetryRecorder({ journal, clock: () => 0 });
  second.observe({ repoId: '  other-repo  ', size: ' S ', domain: 'ui' });
  await second.phase('spawn', async () => {});
  const snap2 = second.summary();
  assert.equal(snap2.repo_id, 'other-repo');
  assert.deepEqual(snap2.labels, { size: 'S', domain: 'ui' });
  // Частичные метки: только domain — labels без size.
  const third = createTelemetryRecorder({ journal, clock: () => 0 });
  third.observe({ domain: 'docs' });
  await third.phase('spawn', async () => {});
  assert.deepEqual(third.summary().labels, { domain: 'docs' });
  // Метки, пришедшие поздним observe, дополняют ранние.
  const fourth = createTelemetryRecorder({ journal, clock: () => 0,
    subject: { repo_id: 'darkfactory' } });
  fourth.observe({ labels: { size: 'L', domain: 'security' } });
  await fourth.phase('spawn', async () => {});
  assert.equal(fourth.summary().repo_id, 'darkfactory');
  assert.deepEqual(fourth.summary().labels, { size: 'L', domain: 'security' });
});

test('fail-open: невалидная стоимость и метки не выдумываются', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-cost-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0 });
  rec.observe({ repo_id: '', repoId: '   ', labels: { size: '', domain: null },
    size: 42, domain: {} });
  await rec.phase('spawn', async () => {});
  rec.recordCost('critic', null);
  rec.recordCost('critic', { cost_usd: -3 });
  rec.recordCost('critic');
  rec.recordCost(NaN);
  rec.recordCost({ cost_usd: Number.POSITIVE_INFINITY });
  rec.recordCost('bogus');
  const snap = rec.summary();
  assert.equal(Object.hasOwn(snap, 'repo_id'), false);
  assert.equal(Object.hasOwn(snap, 'labels'), false);
  assert.equal(Object.hasOwn(snap, 'cost_usd'), false);
  // Ноль — валидная записанная стоимость, а не выдуманная.
  rec.recordCost(0);
  assert.equal(rec.summary().cost_usd, 0);
});

test('aggregateTelemetry: cost_usd суммируется, без чисел — null', () => {
  const entry = extra => JSON.stringify({ kind: 'attempt_summary', schema: 1,
    task_id: '1', attempt_id: 'a', outcome: 'done', open: false, ...extra });
  const agg = aggregateTelemetry([entry({ cost_usd: 0.5 }), entry({}), entry({ cost_usd: 0.25 })]);
  assert.equal(agg.cost_usd, 0.75);
  assert.equal(aggregateTelemetry([entry({}), entry({ cost_usd: 'junk' })]).cost_usd, null);
  assert.equal(aggregateTelemetry([]).cost_usd, null);
});

test('embed: сводка в квитанции ≤1000, не влезла — квитанция без неё', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-embed-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0 });
  await rec.phase('l2_critic', async () => {});
  rec.recordRound({ outcome: 'verified' });
  rec.recordUsage('critic', { input_tokens: 100, output_tokens: 5 }, 'agy_stream');
  const evidence = { v: 1, sha: 'a'.repeat(40), checks: { ok: true, n: 1 } };
  const embedded = rec.embed(evidence);
  assert.ok(JSON.stringify(embedded).length <= 1000);
  assert.equal(embedded.telemetry, rec.summaryLine());
  // Квитанция у лимита: телеметрия не пролезает, исход не меняется.
  const big = { v: 1, blob: 'x'.repeat(985) };
  assert.equal(rec.embed(big), big);
  assert.equal(rec.embed('raw'), 'raw');
  assert.equal(rec.embed(null), null);
  // Закрываемый раунд отражается в квитанции complete как pass, без open.
  const closing = createTelemetryRecorder({ journal, clock: () => 0 });
  await closing.phase('l2_critic', async () => {});
  closing.roundStart();
  const projected = closing.embed({ v: 1 });
  assert.match(projected.telemetry, /rounds=1 rw=0 pass=1/);
  assert.doesNotMatch(projected.telemetry, /open=/);
});

test('aggregate + отчёт: суммы фаз/раундов/токенов, фильтры, битые строки', () => {
  const lines = [
    JSON.stringify({ kind: 'attempt_summary', schema: 1, task_id: '9001', attempt_id: 'a1', epoch: 1,
      outcome: 'done', reason: null, open: false,
      started_at: '2026-11-23T10:00:00.000Z', ended_at: '2026-11-23T10:01:00.000Z',
      phases_ms: { spawn: 1200, worker: 4700, l1_local: 900, tamper: null, l3_visual: null,
        l2_critic: 3500, arbiter: null, total: 60000 },
      rounds: { total: 2, rework: 1, pass: 1, arbitration: 0 },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' },
        critic: { provider: 'google', model: 'gemini-4-neon' } },
      tokens: { worker: null, critic: { input: 100, output: 50, cached: 10 }, arbiter: null } }),
    JSON.stringify({ kind: 'attempt_summary', schema: 1, task_id: '9002', attempt_id: 'a2', epoch: 1,
      outcome: 'hold', reason: 'local_checks_failed', open: false,
      started_at: '2026-11-23T09:00:00.000Z',
      phases_ms: { spawn: 900, worker: 2000, l1_local: 500, tamper: null, l3_visual: null,
        l2_critic: null, arbiter: null, total: 30000 },
      rounds: { total: 1, rework: 0, pass: 0, arbitration: 0 },
      models: { worker: { provider: 'acp-devin', model: 'swe-2-high' } },
      tokens: { worker: null, critic: null, arbiter: null } }),
    '{corrupt',
    JSON.stringify({ kind: 'attempt_summary', schema: 2, outcome: 'done' }),
    JSON.stringify({ kind: 'other', schema: 1 }),
  ];
  const agg = aggregateTelemetry(lines);
  assert.equal(agg.attempts, 2);
  assert.equal(agg.corrupt, 1);
  assert.equal(agg.open_attempts, 0);
  assert.deepEqual(agg.outcomes, { done: 1, hold: 1 });
  assert.equal(agg.phases_ms.spawn.n, 2);
  assert.equal(agg.phases_ms.spawn.sum, 2100);
  assert.equal(agg.phases_ms.spawn.max, 1200);
  assert.equal(agg.phases_ms.spawn.mean, 1050);
  assert.equal(agg.phases_ms.l2_critic.n, 1);
  assert.deepEqual(agg.rounds, { total: 3, rework: 1, pass: 1, arbitration: 0, open: 0 });
  assert.deepEqual(agg.tokens.critic, { attempts_with_usage: 1, input: 100, output: 50, cached: 10 });
  assert.deepEqual(agg.models.worker, { 'acp-devin/swe-2-high': 2 });
  assert.equal(agg.first, Date.parse('2026-11-23T09:00:00.000Z'));
  assert.equal(agg.last, Date.parse('2026-11-23T10:00:00.000Z'));

  assert.equal(aggregateTelemetry(lines, { task: '9001' }).attempts, 1);
  assert.equal(aggregateTelemetry(lines, { open: true }).attempts, 0);
  assert.equal(aggregateTelemetry(lines, { open: false }).attempts, 2);
  assert.equal(aggregateTelemetry(lines, { since: Date.parse('2026-11-23T09:30:00Z') }).attempts, 1);
  assert.equal(aggregateTelemetry([]).attempts, 0);

  const report = formatTelemetryReport(agg);
  assert.match(report, /VS-3 telemetry: 2 attempts \(0 open\), corrupt lines: 1/);
  assert.match(report, /Outcomes: done=1 hold=1/);
  assert.match(report, /spawn 1\.1s \/ 1\.2s \/ n=2/);
  assert.match(report, /Rounds: total=3 \(mean 1\.50\/attempt\), rework=1, pass=1, arbitration=0/);
  assert.match(report, /critic: in 100 \/ out 50 \/ cached 10 \(attempts with usage: 1\)/);
  assert.match(report, /acp-devin\/swe-2-high x2/);
  // formatTelemetrySummary на чужих входах не выдумывает строку.
  assert.equal(formatTelemetrySummary(null), null);
});

test('agy-stream: usage из result доходит до наблюдателя, отсутствие — null', async t => {
  // Реальный снимок под cwd: шаги read_file валидируются checkSnapshotTool.
  const cwd = await mkdtemp(join(tmpdir(), 'agy-usage-'));
  await mkdir(join(cwd, 'candidate'), { recursive: true });
  await writeFile(join(cwd, 'candidate', 'sum.js'), 'export const sum = (a,b) => a+b;\n');
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const withUsage = agyStream.parseAgyStream(
    agyStreamWithUsage(cwd, { input_tokens: 42, output_tokens: 7 }), cwd, { snapshotTools: true });
  assert.deepEqual(withUsage.usage, { input_tokens: 42, output_tokens: 7 });
  assert.equal(withUsage.text, JSON.stringify(verdict));
  const withoutUsage = agyStream.parseAgyStream(
    agyStreamWithUsage(cwd, null), cwd, { snapshotTools: true });
  assert.equal(withoutUsage.usage, null);
});

test('parseReviewTranscript: usage ассистентских message_end суммируется', () => {
  const piMsg = (over = {}) => JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', provider: 'openai', model: 'gpt-6.2-sol', thinkingLevel: 'medium',
    responseId: 'resp_1', stopReason: 'stop',
    content: [{ type: 'text', text: 'looks fine\nREVIEW_OK' }], ...over } });
  const settledEvent = JSON.stringify({ type: 'agent_settled', aborted: false });
  // Два хода pi: числа usage складываются, cacheRead и вложенный
  // prompt_tokens_details.cached_tokens распознаются.
  const parsed = parseReviewTranscript([
    piMsg({ usage: { input: 100, output: 50, cacheRead: 10 } }),
    piMsg({ usage: { input: 30, output: 20, prompt_tokens_details: { cached_tokens: 5 } },
      content: [{ type: 'text', text: 'final\nREVIEW_OK' }] }),
    settledEvent,
  ].join('\n'));
  assert.deepEqual(parsed.usage, { input: 130, output: 70, cached: 15 });
  // Провайдер не отдал usage — явный null.
  const withoutUsage = parseReviewTranscript([piMsg(), settledEvent].join('\n'));
  assert.equal(withoutUsage.usage, null);
  // Нечисловой usage хода не ломает разбор.
  const garbage = parseReviewTranscript([
    piMsg({ usage: 'bogus' }), piMsg({ usage: { input: 7 },
      content: [{ type: 'text', text: 'final\nREVIEW_OK' }] }), settledEvent,
  ].join('\n'));
  assert.deepEqual(garbage.usage, { input: 7, output: null, cached: null, incomplete: true });
  const partial = parseReviewTranscript([
    piMsg(), piMsg({ usage: { input: 12, output: 3, cacheRead: 11 } }), settledEvent,
  ].join('\n'));
  assert.deepEqual(partial.usage, { input: 12, output: 3, cached: 11, incomplete: true });
  const rec = createTelemetryRecorder();
  rec.recordUsage('critic', partial.usage, 'pi_stream', { provider: 'pi', model: 'reviewer' });
  const [sample] = rec.summary().usage_by_source;
  assert.equal(sample.missing, 1);
  assert.equal(sample.logical_input, null);
});

test('neon-review: usage из потока попадает в квитанцию критика', async t => {
  const { repo, journal, binding, profile } = await neonFixture(t);
  const candidate_sha = await commitFile(repo, 'export const sum = (a,b) => a+b;\n');
  const run = usage => isolatedNeonReviewRunner({ journal, prompt: 'approved logika and specification',
    sandbox: async () => ({ code: 0, stdout: '["candidate/sum.js"]' }),
    transport: async ({ snapshot: cwd, publishSnapshot }) => {
      await publishSnapshot();
      return { code: 0, cwd, stdout: agyStreamWithUsage(cwd, usage) };
    } });
  const withUsage = await run({ input_tokens: 42, output_tokens: 7 })(
    { ...binding, candidate_sha, subject_digest }, profile);
  // Квитанция несёт usage потока как есть; нормализация — в рекордере.
  assert.deepEqual(withUsage.usage, { input_tokens: 42, output_tokens: 7 });
  assert.equal(withUsage.verdict, 'REVIEW_OK');
  // Провайдер не отдал usage — явный null в квитанции, приёмка зелёная.
  const withoutUsage = await run(null)({ ...binding, candidate_sha, subject_digest }, profile);
  assert.equal(withoutUsage.usage, null);
  assert.equal(withoutUsage.verdict, 'REVIEW_OK');
});

// Минимальный стенд изолированной доски (как в accept-held.test.mjs).
// Детерминированный check-контейнер (rootless Docker, --network=none) не
// содержит приватного host-SDK: там тесты идут на in-memory Board той же
// формы. На хосте с установленным SDK — как и раньше через loadSdk.
function sdk() {
  try {
    return loadSdk();
  } catch (error) {
    if (error?.code !== 'MODULE_NOT_FOUND' && error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return memoryBoardSdk();
  }
}

const BASE = '0'.repeat(40);
const CAND = 'a'.repeat(40);
const REVIEW_ROUTE = { provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'medium' };

async function isolated(t) {
  const { board, local } = sdk();
  const backend = local({ memory: true });
  t.after(() => backend.close());
  const handle = board({ backend });
  await handle.createChannel('pilot');
  return handle;
}

async function task(handle) {
  const { task: card } = await handle.tasks.create('pilot', { text: 'Synthetic telemetry acceptance', noSync: true });
  return card.id;
}

async function held(handle, id) {
  const port = nativeBoardPort(handle, { channel: 'pilot' });
  const { epoch } = await port.claim(id);
  return { epoch, port };
}

function policy(taskId) {
  return { version: '2', profiles: { pilot: { task: taskId, worker: 'thr_fixture', worktree: '/tmp/wt',
    branch: 'pilot', base: BASE, review: REVIEW_ROUTE } } };
}

function attempt(taskId, epoch) {
  return { attempt_id: 'att-1', task_id: taskId, epoch, bb_thread_id: 'thr_fixture', worktree: '/tmp/wt',
    base_sha: BASE, check_profile: 'pilot', finish: 'verified' };
}

function submission(taskId, epoch) {
  return { task_id: taskId, epoch, attempt_id: 'att-1', worker_thread_id: 'thr_fixture', candidate_sha: CAND };
}

function stubs() {
  return { ports: {
    inspect: async (binding) => ({ head: binding.candidate_sha, clean: true, baseAncestor: true }),
    local: async (binding) => ({ sha: binding.candidate_sha, ok: true, evidence: 'checks.json', exit: 0 }),
    tamper: async (binding) => ({ ok: true, sha: binding.candidate_sha, base_sha: binding.base_sha,
      violations: [], digest: 't'.repeat(64) }),
    review: async (binding) => ({ task: binding.task_id, sha: binding.candidate_sha,
      actual: { ...REVIEW_ROUTE }, verdict: 'REVIEW_OK', checkpoint: 'feed80ab' }),
  } };
}

async function settled(handle, id) {
  const { message } = await handle.thread(id);
  const raw = message.task.result;
  return { state: message.task.state, result: typeof raw === 'string' ? JSON.parse(raw) : raw };
}

test('интеграция: телеметрия вокруг acceptHeld попадает в квитанцию карточки', async t => {
  const handle = await isolated(t);
  const id = await task(handle);
  const { epoch, port: boardPort } = await held(handle, id);
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-it-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal });
  // Обвязка квитанции закрытия — как в run-isolated: complete через embed.
  const completeCard = boardPort.complete.bind(boardPort);
  boardPort.complete = (taskId, ep, evidence) => completeCard(taskId, ep, rec.embed(evidence));
  const { ports } = stubs();

  rec.roundStart();
  const result = await acceptHeld({ attempt: attempt(id, epoch), submission: submission(id, epoch),
    policy: policy(id), journal, ports: {
      ...ports,
      inspect: rec.port('inspect', ports.inspect),
      local: rec.port('l1_local', ports.local),
      tamper: rec.port('tamper', ports.tamper),
      review: async (binding) => {
        const receipt = await rec.phase('l2_critic', () => ports.review(binding));
        rec.recordUsage('critic', receipt?.usage, 'agy_stream');
        return receipt;
      },
      board: boardPort,
    } });
  assert.equal(result.outcome, 'verified');
  rec.recordRound({ outcome: result.outcome });
  const { record, summary } = await rec.finish({ outcome: 'done', open: false });

  assert.equal(record.rounds.total, 1);
  assert.equal(record.rounds.open, 0);
  assert.equal(record.rounds.pass, 1);
  assert.notEqual(record.phases_ms.l1_local, null);
  assert.notEqual(record.phases_ms.tamper, null);
  assert.notEqual(record.phases_ms.l2_critic, null);
  // Воркер в этом стенде не спавнился — фаза явный null, а не ноль.
  assert.equal(record.phases_ms.spawn, null);
  assert.equal(Number.isFinite(record.phases_ms.total), true);
  // Legacy-квитанция без usage: явный null, приёмка зелёная.
  assert.equal(record.tokens.critic, null);
  assert.match(summary, /tok\[critic\]=-/);
  assert.match(summary, /rounds=1 rw=0 pass=1/);

  // Компактная строка телеметрии дошла до карточки на Board. Закрываемый
  // раунд отражён как pass (complete строится внутри acceptHeld).
  const after = await settled(handle, id);
  assert.equal(after.state, 'completed');
  assert.equal(typeof after.result.telemetry, 'string');
  assert.match(after.result.telemetry, /total=/);
  assert.match(after.result.telemetry, /rounds=1 rw=0 pass=1/);
  assert.doesNotMatch(after.result.telemetry, /open=/);
  // В квитанции нет секретов: только тайминги, раунды и токены.
  assert.doesNotMatch(after.result.telemetry, /thr_|att-1|\/tmp|worktree/);
});

test('CLI: сводка по журналу — текст, --json, отсутствующий файл', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-cli-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 1000 });
  await rec.phase('spawn', async () => {}, { subject: { task_id: '9001', attempt_id: 'a1', epoch: 1 } });
  rec.recordRound({ outcome: 'verified' });
  rec.recordUsage('critic', { input_tokens: 10, output_tokens: 2 }, 'agy_stream');
  await rec.finish({ outcome: 'done', open: false });

  const files = await readdir(journal);
  assert.deepEqual(files, ['telemetry.jsonl']);
  const cli = join(here, 'telemetry-report.mjs');
  const json = await exec(process.execPath, [cli, journal, '--json']);
  const agg = JSON.parse(json.stdout);
  assert.equal(agg.attempts, 1);
  assert.deepEqual(agg.outcomes, { done: 1 });
  assert.equal(agg.tokens.critic.input, 10);
  const text = await exec(process.execPath, [cli, journal]);
  assert.match(text.stdout, /VS-3 telemetry: 1 attempt/);
  assert.match(text.stdout, /Outcomes: done=1/);
  assert.match(text.stdout, /critic: in 10 \/ out 2 \/ cached -/);
  assert.equal(agg.tokens.critic.cached, null);
  // Fail-open: недоступный файл — пустой отчёт, а не сбой.
  const missing = await exec(process.execPath, [cli, join(journal, 'missing.jsonl')]);
  assert.match(missing.stdout, /0 attempts/);
});


test('parseWorkerUsageOutput: provider streams are parsed once and unavailable stays explicit', async () => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.parseWorkerUsageOutput, 'function');
  const parse = telemetry.parseWorkerUsageOutput;

  const agyResult = JSON.stringify({ event: 'result', result: { usage: {
    input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 } } });
  const agy = parse({ text: `${agyResult}\n${agyResult}\n`, provider: 'agy' });
  assert.deepEqual({ input: agy.input, output: agy.output, cached: agy.cached },
    { input: 100, output: 20, cached: 40 });
  assert.equal(typeof agy.source, 'string');

  const step = (index, usage) => ({ event: 'step_update', step_update: {
    conversation_id: 'conv', step_index: index, usage } });
  const steps = parse({ events: [
    step(1, { input_tokens: 10, output_tokens: 2 }),
    step(1, { input_tokens: 10, output_tokens: 2 }),
    step(2, { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 4 }),
  ], provider: 'acp-antigravity-acp' });
  assert.deepEqual({ input: steps.input, output: steps.output, cached: steps.cached },
    { input: 17, output: 5, cached: 4 });

  const piMessage = (responseId, usage) => JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', responseId, usage } });
  const piText = [
    piMessage('resp-1', { input: 30, output: 10, cacheRead: 5 }),
    piMessage('resp-1', { input: 30, output: 10, cacheRead: 5 }),
    piMessage('resp-2', { input: 20, output: 7 }),
  ].join('\n');
  const pi = parse({ text: piText, provider: 'pi' });
  assert.deepEqual({ input: pi.input, output: pi.output, cached: pi.cached },
    { input: 50, output: 17, cached: 5 });

  const claudeJson = JSON.stringify({ type: 'result', usage: {
    input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 1 } });
  const claude = parse({ text: claudeJson, provider: 'acp-devin' });
  assert.deepEqual({ input: claude.input, output: claude.output, cached: claude.cached },
    { input: 8, output: 3, cached: 1 });

  const codexJson = JSON.stringify({ type: 'turn.completed', usage: {
    prompt_tokens: 11, completion_tokens: 4, cached_input_tokens: 6 } });
  const codex = parse({ text: codexJson, provider: 'codex' });
  assert.deepEqual({ input: codex.input, output: codex.output, cached: codex.cached },
    { input: 11, output: 4, cached: 6 });

  const duplicatedTerminalTurn = parse({
    terminal: { id: 'term-1', usage: { prompt_tokens: 100, completion_tokens: 20, cached_input_tokens: 40 } },
    text: JSON.stringify({ type: 'turn.completed', usage: {
      prompt_tokens: 100, completion_tokens: 20, cached_input_tokens: 40 } }),
    provider: 'codex',
  });
  assert.deepEqual(duplicatedTerminalTurn,
    { input: 100, output: 20, cached: 40, source: 'codex_output' });

  assert.deepEqual(parse({ text: 'plain worker text', provider: 'pi' }),
    { unavailable: true, reason: 'usage_unavailable' });
  assert.deepEqual(parse({ events: [{ usage: { input_tokens: -1 } }], provider: 'agy' }),
    { unavailable: true, reason: 'usage_unavailable' });
});

test('worker usage placeholders never become numbers and numeric usage replaces them', async () => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.createTelemetryRecorder, 'function');
  const rec = telemetry.createTelemetryRecorder({ clock: () => 0 });
  rec.recordUsage('worker', { unavailable: true, reason: 'usage_unavailable', source: 'pi_stream' });
  assert.deepEqual(rec.summary().tokens.worker,
    { unavailable: true, reason: 'usage_unavailable', source: 'pi_stream' });
  assert.match(formatTelemetrySummary(rec.summary()), /tok\[worker\]=-(?:\s|$)/);
  rec.recordUsage('worker', { unavailable: true, reason: 'usage_unavailable' }, 'worker_output');
  assert.deepEqual(rec.summary().tokens.worker,
    { unavailable: true, reason: 'usage_unavailable', source: 'worker_output' });
  rec.recordUsage('worker', { input: 5, output: 2, cached: null }, 'pi_stream');
  assert.deepEqual(rec.summary().tokens.worker, { input: 5, output: 2, cached: null, source: 'pi_stream' });
  rec.recordUsage('worker', { unavailable: true, reason: 'usage_unavailable', source: 'stale' });
  assert.deepEqual(rec.summary().tokens.worker, { input: 5, output: 2, cached: null, source: 'pi_stream' });
  assert.equal(createTelemetryRecorder({ clock: () => 0 }).summary().tokens.worker, null);
});

test('recordWorkerDuration is an honest fallback and never overwrites a measured worker window', async () => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.createTelemetryRecorder, 'function');
  const rec = createTelemetryRecorder({ clock: () => 0 });
  assert.equal(rec.summary().phases_ms.worker, null);
  assert.equal(typeof rec.recordWorkerDuration, 'function');
  rec.recordWorkerDuration(1200);
  rec.recordWorkerDuration(300);
  rec.recordWorkerDuration(-1);
  rec.recordWorkerDuration(Number.POSITIVE_INFINITY);
  assert.equal(rec.summary().phases_ms.worker, 1500);

  let now = 1000;
  const measured = createTelemetryRecorder({ clock: () => now });
  measured.workerResume({ subject: { task_id: '1', attempt_id: 'a', epoch: 1 } });
  now = 1600;
  await measured.phase('l1_local', async () => {}, { workerWindow: true });
  measured.recordWorkerDuration(9999);
  assert.equal(measured.summary().phases_ms.worker, 600);
});

test('model pricing and dual cost apply cache discounts and billing modes without inventing missing data', async () => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.MODEL_PRICING_USD_PER_MTOK, 'object');
  assert.equal(typeof telemetry.lookupModelPricing, 'function');
  assert.equal(typeof telemetry.estimateDualCost, 'function');
  const { lookupModelPricing, estimateDualCost } = telemetry;
  for (const model of ['swe-2-1-medium', 'swe-2-high', 'gemini-4-neon', 'gemini-2.5-pro',
    'gemini-2.5-flash', 'deepseek-v4.1-flash', 'claude-opus-5.5', 'claude-sonnet-5.5',
    'gpt-6.2-sol', 'gpt-5', 'glm-5.3', 'glm-5.3-flash']) {
    const pricing = lookupModelPricing({ provider: 'fixture', model });
    assert.equal(typeof pricing?.input, 'number', model);
    assert.equal(typeof pricing?.output, 'number', model);
    assert.equal(typeof pricing?.cached_input, 'number', model);
  }
  assert.deepEqual(lookupModelPricing({ provider: 'openai', model: 'gpt-5.4' }),
    { input: 1.25, output: 10, cached_input: 0.125 });
  assert.deepEqual(lookupModelPricing('gpt-5.2'),
    { input: 1.25, output: 10, cached_input: 0.125 });
  assert.equal(lookupModelPricing({ provider: 'fixture', model: 'unknown-model' }), null);

  const models = {
    worker: { provider: 'acp-devin', model: 'swe-2-high' },
    critic: { provider: 'google', model: 'gemini-4-neon' },
    arbiter: { provider: 'openai', model: 'gpt-5' },
  };
  const tokens = {
    worker: { input: 1_000_000, output: 500_000, cached: 250_000 },
    critic: { input: 100_000, output: 20_000, cached: 0 },
    arbiter: { input: 10_000, output: 2_000, cached: null },
  };
  const estimate = estimateDualCost({ models, tokens, billingModes: {
    worker: 'subscription', critic: 'subscription', arbiter: 'metered_api' } });
  const part = (model, usage) => {
    const price = lookupModelPricing(model);
    return (((usage.input ?? 0) - (usage.cached ?? 0)) * price.input +
      (usage.cached ?? 0) * price.cached_input + (usage.output ?? 0) * price.output) / 1_000_000;
  };
  const api = part(models.worker, tokens.worker) + part(models.critic, tokens.critic) +
    part(models.arbiter, tokens.arbiter);
  const pocket = part(models.arbiter, tokens.arbiter);
  assert.ok(Math.abs(estimate.api_equivalent_usd - api) < 1e-12);
  assert.ok(Math.abs(estimate.pocket_usd - pocket) < 1e-12);
  assert.equal(estimate.billing_mode, 'mixed');

  const billed = estimateDualCost({ models: { worker: models.worker }, tokens: {}, costUsd: 0.75,
    billingModes: { worker: 'metered_api' } });
  assert.deepEqual(billed, { api_equivalent_usd: 0.75, pocket_usd: 0.75, billing_mode: 'metered_api' });
  assert.deepEqual(estimateDualCost({ models: {}, tokens: {}, costUsd: 0.75 }),
    { api_equivalent_usd: 0.75, pocket_usd: 0.75, billing_mode: 'metered_api' });
  assert.deepEqual(estimateDualCost({
    models: { worker: { provider: 'pi', model: 'openai/gpt-6.2-sol' } },
    tokens: { worker: { input: 1_000_000, output: 0, cached: 0 } },
  }), { api_equivalent_usd: 2, pocket_usd: 0, billing_mode: 'subscription' });
  assert.equal(estimateDualCost({ models: {}, tokens: {}, costUsd: null }), null);
  const unknown = estimateDualCost({ models: { worker: { provider: 'x', model: 'unknown' } },
    tokens: { worker: { input: 1, output: 1, cached: null } }, billingModes: { worker: 'metered_api' } });
  assert.equal(unknown.api_equivalent_usd, null);
  assert.equal(unknown.pocket_usd, null);
});

test('summary attaches dual cost from recorded worker usage while preserving cost_usd', async () => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.createTelemetryRecorder, 'function');
  const rec = createTelemetryRecorder({ clock: () => 0,
    subject: { task_id: '1', attempt_id: 'a', epoch: 1,
      executor: { provider: 'acp-devin', model: 'swe-2-high' } } });
  await rec.phase('spawn', async () => {});
  rec.recordUsage('worker', { input: 1000, output: 100, cached: 200 }, 'worker_output');
  rec.recordCost(0.25);
  const summary = rec.summary();
  assert.equal(summary.cost_usd, 0.25);
  assert.equal(summary.cost.billing_mode, 'subscription');
  assert.equal(summary.cost.pocket_usd, 0);
  assert.equal(typeof summary.cost.api_equivalent_usd, 'number');
});

test('factory scorecard aggregates merge/pass, medians, tokens, cache and per-repo cost', async () => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.formatFactoryScorecard, 'function');
  const entry = over => JSON.stringify({ kind: 'attempt_summary', schema: 1,
    task_id: 't', attempt_id: over.attempt_id, epoch: 1, outcome: over.outcome, open: false,
    repo_id: over.repo, phases_ms: over.phases, rounds: over.rounds,
    models: over.models ?? {}, tokens: over.tokens ?? {}, cost: over.cost,
    started_at: '2026-11-23T10:00:00.000Z', ...over.extra });
  const models = {
    worker: { provider: 'acp-devin', model: 'swe-2-high' },
    critic: { provider: 'google', model: 'gemini-4-neon' },
    arbiter: { provider: 'openai', model: 'gpt-6.2-sol' },
  };
  const lines = [
    entry({ attempt_id: 'a1', outcome: 'done', repo: 'alpha',
      phases: { total: 60000, worker: 4700 }, rounds: { total: 1, rework: 0, pass: 1, arbitration: 0 }, models,
      tokens: { worker: { input: 100, output: 50, cached: 10 },
        critic: { input: 50, output: 10, cached: 25 }, arbiter: { input: 50, output: 10, cached: 25 } },
      cost: { api_equivalent_usd: 0.2, pocket_usd: 0, billing_mode: 'subscription' } }),
    entry({ attempt_id: 'a2', outcome: 'hold', repo: 'beta',
      phases: { total: 30000, worker: 2000 }, rounds: { total: 2, rework: 1, pass: 0, arbitration: 0 }, models,
      tokens: { worker: { input: 100, output: 100, cached: 40 } },
      cost: { api_equivalent_usd: 0.1, pocket_usd: 0.05, billing_mode: 'mixed' } }),
  ];
  const aggregate = aggregateTelemetry(lines);
  const scorecard = aggregate.scorecard;
  assert.equal(scorecard.merged, 1);
  assert.equal(scorecard.first_pass_pct, 50);
  assert.equal(scorecard.median_rounds, 1.5);
  assert.equal(scorecard.median_total_ms, 45000);
  assert.equal(scorecard.median_worker_ms, 3350);
  assert.equal(scorecard.tokens.worker.input, 200);
  assert.equal(scorecard.tokens.critic.input, 50);
  assert.equal(scorecard.tokens.arbiter.input, 50);
  assert.ok(Math.abs(scorecard.cache_hit_pct - (100 / 300 * 100)) < 1e-9);
  assert.equal(scorecard.cost.api_equivalent_usd, 0.30000000000000004);
  assert.equal(scorecard.cost.pocket_usd, 0.05);
  assert.equal(scorecard.repos.alpha.merged, 1);
  assert.equal(scorecard.repos.alpha.first_pass_pct, 100);
  assert.equal(scorecard.repos.beta.merged, 0);
  assert.equal(scorecard.repos.beta.median_rounds, 2);

  const formatted = telemetry.formatFactoryScorecard(aggregate);
  assert.match(formatted, /Factory scorecard/);
  assert.match(formatted, /done=1/);
  assert.match(formatted, /first-pass=50\.0%/);
  assert.match(formatted, /median rounds=1\.5/);
  assert.match(formatted, /cache-hit=33\.3%/);
  assert.match(formatted, /api-equivalent=\$0\.3000/);
  assert.match(formatted, /pocket=\$0\.0500/);
  assert.match(formatted, /alpha:/);
});

test('telemetry report --scorecard prints the factory scorecard without changing default or --json output', async t => {
  const telemetry = await import('./telemetry.mjs');
  assert.equal(typeof telemetry.formatFactoryScorecard, 'function');
  const journal = await mkdtemp(join(tmpdir(), 'telemetry-scorecard-cli-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const rec = createTelemetryRecorder({ journal, clock: () => 0,
    subject: { task_id: '9001', attempt_id: 'a1', epoch: 1, repo_id: 'alpha',
      executor: { provider: 'acp-devin', model: 'swe-2-high' } } });
  await rec.phase('spawn', async () => {});
  rec.roundStart();
  rec.recordRound({ outcome: 'verified' });
  rec.recordUsage('worker', { input: 10, output: 2, cached: 4 }, 'worker_output');
  await rec.finish({ outcome: 'done', open: false });
  const cli = join(here, 'telemetry-report.mjs');
  const scorecard = await exec(process.execPath, [cli, journal, '--scorecard']);
  assert.match(scorecard.stdout, /Factory scorecard/);
  assert.match(scorecard.stdout, /done=1/);
  const text = await exec(process.execPath, [cli, journal]);
  assert.match(text.stdout, /VS-3 telemetry: 1 attempt/);
  assert.doesNotMatch(text.stdout, /Factory scorecard/);
  const json = await exec(process.execPath, [cli, journal, '--json']);
  assert.equal(JSON.parse(json.stdout).attempts, 1);
});

test('portable worker transport mirrors spawn feedback resume and freshRework into telemetry', async () => {
  const telemetryEvents = [];
  const telemetry = {
    phase: async (name, fn, options) => {
      telemetryEvents.push({ type: 'phase', name, options });
      return fn();
    },
    workerResume: input => telemetryEvents.push({ type: 'resume', input }),
  };
  const runtimeId = deterministicRuntimeId('hc', '42', 'one');
  const runtime = {
    probeAvailability: async () => ({ status: 'available' }),
    spawn: async input => ({ runtimeId: input.runtimeId }),
    retire: async () => ({}),
    resume: async input => ({ runtimeId: input.runtimeId }),
    feedback: async () => ({ delivered: true, started: true }),
    observe: async () => ({ state: 'working' }),
  };
  const execSpec = { provider: 'acp-devin', model: 'swe-2-high' };
  const transport = buildWorkerTransport({ kind: 'hc', runtime, telemetry,
    policy: { bb: execSpec, route: { worktree: '/tree' } }, worktree: '/tree',
    guardRework: async () => {}, prepareSpawn: async () => '/private/prompt',
    prepareFeedback: async () => ({ messageText: 'rework' }) });
  const attempt = { task_id: '42', epoch: 1, attempt_id: 'one', executor: execSpec };
  await transport.spawn(attempt);
  const packet = { attempt: { ...attempt, bb_thread_id: runtimeId }, feedbackId: 'fb' };
  assert.deepEqual(await transport.feedback(packet), { confirmed: true });
  await transport.resume({ attempt: { ...attempt, bb_thread_id: runtimeId }, reason: 'owner_answer_confirmed' });
  await transport.freshRework({ attempt: { ...attempt, bb_thread_id: runtimeId }, reason: 'review_verdict:REVIEW_BLOCKED',
    sha: 'a'.repeat(40), evidence: {} });

  const phases = telemetryEvents.filter(event => event.type === 'phase');
  assert.deepEqual(phases.map(event => event.name), ['spawn', 'worker_feedback', 'spawn', 'spawn']);
  assert.equal(phases[0].options.subject, attempt);
  assert.deepEqual(phases[0].options.worker, execSpec);
  const resumes = telemetryEvents.filter(event => event.type === 'resume');
  assert.equal(resumes.length, 4);
  assert.equal(resumes[0].input.subject.bb_thread_id, runtimeId);
  assert.deepEqual(resumes[0].input.worker, execSpec);

  // A delivered keystroke alone never starts a billable worker window.
  for (const ack of [{}, { started: null }, { started: false }]) {
    runtime.feedback = async () => ({ delivered: true, ...ack });
    assert.deepEqual(await transport.feedback(packet), { confirmed: false });
    assert.equal(telemetryEvents.filter(event => event.type === 'resume').length, 4);
  }
});

test('createTurnObserver forwards non-bb worker duration and usage exactly once per observed turn', async () => {
  const usage = { input: 5, output: 2, cached: null, source: 'pi_stream' };
  const observed = { turnSeq: 1, completed: true, state: 'done', durationMs: 123, usage };
  const durations = [];
  const usages = [];
  const observe = createTurnObserver({ workerRuntimeKind: 'hc',
    bb: { observeTurn: async () => observed },
    recordUsage: (...args) => usages.push(args),
    recordWorkerDuration: ms => durations.push(ms) });
  const attempt = { task_id: '1', attempt_id: 'a1' };
  assert.equal((await observe('thread-1', 0, attempt)).turnSeq, 1);
  assert.equal((await observe('thread-1', 0, attempt)).turnSeq, 1);
  assert.deepEqual(durations, [123]);
  assert.deepEqual(usages, [['worker', usage, 'pi_stream']]);
});

test('HC session totals count only increments, resist stale snapshots and reset on fresh context', async () => {
  const telemetry = createTelemetryRecorder();
  const samples = [];
  const observe = createTurnObserver({ workerRuntimeKind: 'hc', bb: { observeTurn: async () => samples.shift() }, telemetry });
  const turn = async (turnSeq, input, output, cached, usageKey = 'one', state = 'idle') => {
    samples.push({ state, turnSeq, usageKey, usage: { source: 'devin_session_export', input, output, cached } });
    await observe('runtime', turnSeq - 1);
  };
  await turn(1, 100, 70, null);
  await turn(1, 100, 70, null, 'one', 'exited');
  await turn(2, 250, 99, 140);
  await turn(3, 110, 70, null);
  await turn(4, 310, 140, 150);
  await turn(5, 50, 5, 10, 'two');
  assert.deepEqual(telemetry.summary().tokens.worker, { input: 360, output: 145, cached: 160, source: 'devin_session_export' });
});

test('Devin worker parsing prefers final ATIF metrics and excludes user step metrics', async () => {
  const { parseWorkerUsageOutput } = await import('./telemetry.mjs');
  const row = { schema_version: 'ATIF-v1.7', agent: { name: 'devin' }, steps: [
    { source: 'user', metrics: { input: 180 } }, { source: 'agent', metrics: { input: 63 } }] };
  const parse = event => parseWorkerUsageOutput({ provider: 'devin', text: JSON.stringify(event) });
  assert.equal(parse(row).input, 63);
  assert.deepEqual(parse({ ...row, final_metrics: { total_prompt_tokens: 384, total_cached_tokens: 324,
    total_completion_tokens: 48 } }), { input: 384, output: 48, cached: 324, source: 'devin_output' });
});

test('mixed seats retain separate cache conventions, missing attempts and prepared bytes without body or IDs', () => {
  const telemetry = createTelemetryRecorder();
  const first = { provider: 'devin', model: 'swe-2-1-high', secret: 'do-not-store' };
  const second = { provider: 'opencode-go', model: 'deepseek-v4.1-flash' };
  telemetry.recordPrepared('worker', 1273);
  telemetry.recordPrepared('critic', 1000);
  telemetry.recordPrepared('critic', 2000);
  telemetry.recordPrepared('do-not-store', 4);
  telemetry.recordUsage('critic', { input: 140, cached: 121, output: 4 }, 'devin_export', first, 310);
  telemetry.recordUsage('critic', { input: 114, cached: 142, cacheWrite: 12, output: 56 }, 'pi_stream', second, 410);
  telemetry.recordUsage('worker', { input: 114, cached: 154, cacheWrite: 12, output: 56 }, 'pi_session_jsonl', second);
  const result = telemetry.summary();
  assert.equal(result.tokens.critic.source, 'mixed');
  assert.deepEqual(result.prepared, { worker: { count: 1, bytes: 1273 }, critic: { count: 2, bytes: 3000 } });
  assert.deepEqual(result.usage_by_source.map(s => s.logical_input), [140, 268, 268]);
  assert.equal(result.usage_by_source[2].cached, 142);
  telemetry.recordUsage('critic', null, 'pi_stream', second, 860);
  telemetry.recordUsage('arbiter', { input: 87, cached: 987, output: 3 }, 'agy_stream', NEON_CRITIC);
  const updated = telemetry.summary();
  assert.equal(updated.usage_by_source[1].missing, 1);
  assert.equal(updated.usage_by_source[1].elapsed_ms, 1270);
  assert.deepEqual(updated.usage_by_source.map(s => s.logical_input), [140, null, 268, null]);
  assert.equal(updated.cost, undefined);
  assert.doesNotMatch(JSON.stringify(updated), /do-not-store/);
});

test('journal report normalizes mixed seat input before a cache ratio and exposes missing coverage', () => {
  const rec = createTelemetryRecorder();
  const entry = row => JSON.stringify({ ...row, schema: 1, kind: 'attempt_summary', repo_id: 'lab' });
  rec.recordPrepared('worker', 180);
  rec.recordPrepared('critic', 210);
  rec.recordUsage('worker', { input: 27, output: 6, cached: 105, cacheWrite: 5 }, 'pi_session_jsonl',
    { provider: 'pi', model: 'writer' });
  rec.recordUsage('critic', { input: 120, output: 18, cached: 80 }, 'devin_export', { provider: 'devin', model: 'first' });
  rec.recordUsage('critic', { input: 10, output: 10, cached: 130, cacheWrite: 8 }, 'pi_stream',
    { provider: 'pi', model: 'second' });
  const first = entry(rec.summary());
  const agg = aggregateTelemetry([first, first]);
  const card = agg.scorecard;
  assert.equal(card.cache_hit_pct, 310 / 400 * 100);
  assert.equal(card.repos.lab.cache_hit_pct, card.cache_hit_pct);
  assert.deepEqual(card.usage_by_source.map(g => g.logical_input), [264, 240, 296]);
  assert.deepEqual(card.usage_by_source.map(g => g.cached), [200, 160, 260]);
  assert.deepEqual(card.prepared, { worker: { bytes: 360, count: 2 }, critic: { bytes: 420, count: 2 } });
  assert.match(formatTelemetryReport(agg), /pi\/second pi_stream logical-in=296 read=260 write=16/);
  rec.recordUsage('critic', null, 'pi_stream', { provider: 'pi', model: 'second' });
  const partial = aggregateTelemetry([first, entry(rec.summary())]).scorecard;
  assert.equal(partial.cache_hit_pct, null);
  assert.equal(partial.usage_by_source[2].logical_input, null);
  assert.equal(partial.usage_by_source[2].missing, 1);
  assert.equal(aggregateTelemetry([entry({ tokens: { critic: { source: 'agy_stream', input: 5, cached: 50 } } })])
    .scorecard.cache_hit_pct, null);
});

test('later input never hides impossible provider counters or missing output', () => {
  const rec = createTelemetryRecorder();
  const seat = { provider: 'devin', model: 'swe-2-1-high' };
  rec.recordUsage('critic', { input: 1, cached: 2 }, 'devin_export', seat);
  rec.recordUsage('critic', { input: 100, cached: 12, output: 3 }, 'devin_export', seat);
  const report = rec.summary();
  assert.equal(report.usage_by_source[0].logical_input, null);
  assert.equal(report.usage_by_source[0].incomplete_output, true);
  assert.equal(report.cost, undefined);
});

test('journal writes cannot follow a symlink or append to an existing hard link', async t => {
  const root = await mkdtemp(join(tmpdir(), 'telemetry-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'other');
  await writeFile(target, 'unrelated\n');
  for (const makeLink of [symlink, link]) {
    const file = join(root, 'telemetry.jsonl');
    await makeLink(target, file);
    const rec = createTelemetryRecorder({ journal: root, clock: () => 0 });
    await rec.phase('spawn', async () => {});
    assert.equal((await rec.finish({ outcome: 'done' })).record.outcome, 'done');
    assert.equal(await readFile(target, 'utf8'), 'unrelated\n');
    await rm(file);
  }
});

async function meteredAttempt() {
  const rec = createTelemetryRecorder();
  const worker = { provider: 'pi', model: 'writer' };
  await rec.phase('spawn', async () => {}, { subject: {
    repo_id: 'lab', task_id: 'card', attempt_id: 'a', executor: worker,
  } });
  rec.recordPrepared('worker', 100);
  rec.recordPrepared('feedback', 80);
  for (let i = 0; i < 2; i++) {
    rec.recordUsage('worker', { input: 20, cached: 30, cacheWrite: 5, output: 8 }, 'pi_session_jsonl', worker);
  }
  rec.recordPrepared('critic', 90);
  rec.recordPrepared('critic', 90);
  rec.recordUsage('critic', { input: 120, output: 18, cached: 80 }, 'devin_export', { provider: 'devin', model: 'first' });
  rec.recordUsage('critic', { input: 10, output: 10, cached: 130, cacheWrite: 8 }, 'pi_stream',
    { provider: 'pi', model: 'second' });
  return { kind: 'attempt_summary', schema: 1, ...(await rec.finish({ outcome: 'done' })).record };
}

test('coverage charges intake once, includes holds and divides by distinct completed cards', async t => {
  const journal = await mkdtemp(join(tmpdir(), 'usage-window-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const { recordManagedIntake } = await import('./telemetry.mjs');
  await recordManagedIntake({ journal, spec: { provider: 'pi', model: 'planner' }, startedAt: Date.now(),
    bytes: 56, usage: { input: 10, output: 3, cached: 7, cacheWrite: 2 }, completed: true });
  const good = await meteredAttempt();
  const first = join(journal, 'telemetry.jsonl.1');
  await writeFile(first, JSON.stringify({ ...good, attempt_id: 'b', outcome: 'hold' }) + '\n');
  await writeFile(join(journal, 'telemetry.jsonl'), [good, { ...good, attempt_id: 'c' },
    { ...good, attempt_id: 'd', repo_id: 'other' }].map(r => JSON.stringify(r)).join('\n'));
  const cli = join(here, 'telemetry-report.mjs');
  const args = [cli, journal, first, journal];
  const json = async (...more) => JSON.parse((await exec(process.execPath, [...args, '--json', ...more])).stdout);
  const report = await json();
  assert.deepEqual(report.coverage, { rows: 5, covered: 5, cards: 2, distinct_attempts: 4, done_cards: 2,
    gaps: {}, logical_input: 4 * 368 + 19, output: 4 * 44 + 3, tokens_per_done_card: 835 });
  assert.match((await exec(process.execPath, [...args, '--scorecard'])).stdout, /metered=5\/5 distinct-done=2 tokens\/done=835/);
  assert.equal((await json('--task', 'card')).coverage.tokens_per_done_card, 824);
  const linkPath = join(journal, 'link');
  await symlink(first, linkPath);
  const missing = (await json(linkPath, join(journal, 'absent'))).coverage;
  assert.deepEqual(missing.gaps, { unreadable: 2 });
  assert.equal(missing.tokens_per_done_card, null);
});

test('coverage withholds totals for partial, missing, invalid and repeated observations', async () => {
  const good = await meteredAttempt();
  const bad = { ...good, attempt_id: 'bad', outcome: 'hold' };
  const samples = bad.usage_by_source;
  const replace = patch => ({ usage_by_source: [{ ...samples[0], ...patch }, ...samples.slice(1)] });
  for (const [change, reason] of [
    [{ repo_id: null }, 'identity'], [{ partial: true }, 'partial'], [{ open: true }, 'open'],
    [{ attempt_id: 'a' }, 'repeated_attempt'], [{ schema: 9 }, 'unsupported'],
    [{ prepared: undefined }, 'prepared'], [{ usage_by_source: [] }, 'seat_count'],
    [{ prepared: { ...bad.prepared, fresh_rework: { bytes: 400, count: 1 } } }, 'seat_count'],
    [{ rounds: { arbitration: 1 } }, 'seat_count'], [replace({ source: 'agy_stream' }), 'basis'],
    [replace({ output: null }), 'missing'], [replace({ incomplete_cache: true }), 'missing'],
    [replace({ input: -5 }), 'missing'], [replace({ logical_input: 77 }), 'basis'],
    [replace({ missing: 1 }), 'missing'], [replace({ samples: 1 }), 'seat_count'],
    [replace({ model: null }), 'missing'], [replace({ provider: ' ' }), 'missing'],
  ]) {
    const result = aggregateTelemetry([JSON.stringify(good), JSON.stringify({ ...bad, ...change })]);
    assert.deepEqual(result.coverage.gaps, { [reason]: 1 });
    assert.equal(result.coverage.logical_input, null);
    assert.equal(result.coverage.output, null);
    assert.equal(result.coverage.tokens_per_done_card, null);
    assert.match(formatTelemetryReport(result), /tokens\/done=- gaps:/);
  }
  assert.equal(aggregateTelemetry([JSON.stringify(good), '{']).coverage.tokens_per_done_card, null);
  assert.equal(aggregateTelemetry([JSON.stringify(bad)]).coverage.tokens_per_done_card, null);
  assert.equal(aggregateTelemetry([]).coverage.logical_input, null);
});

test('untrusted phase names stay local to the report', () => {
  const row = '{"kind":"attempt_summary","schema":1,"phases_ms":{"__proto__":44},"outcome":"constructor"}';
  const agg = aggregateTelemetry([row]);
  assert.equal(agg.outcomes.constructor, 1);
  assert.equal(agg.phases_ms.__proto__.sum, 44);
  assert.equal({}.sum, undefined);
});
