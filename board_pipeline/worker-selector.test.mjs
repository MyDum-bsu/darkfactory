import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertTriadIndependent,
  attemptSpawnWithFallback,
  DEFAULT_ARBITER,
  DEFAULT_CRITIC,
  ESCALATION_FALLBACK_NEON_HIGH,
  ESCALATION_FALLBACK_PI_SOL,
  ESCALATION_REVIEWER_OPUS,
  evaluateReworkProgress,
  FALLBACK_ANTIGRAVITY_NEON,
  hasDodViolation,
  l2ReworkLimitExceeded,
  DEFAULT_L2_REWORK_LIMIT,
  maxHarmOf,
  NARROW_RESERVE_PI,
  normalizeRoutingPolicy,
  opencodeGoPolicyViolation,
  PRIMARY_WORKER,
  resolveArbitration,
  resolveTriad,
  retiredProviderViolation,
  roundGate,
  roundSignature,
  routeRole,
  selectEscalationReviewer,
  selectWorker,
  workerFamily,
} from './worker-selector.mjs';
import { ReviewDenied } from './review-runner.mjs';
import { isNeonArbiter, SOL_ARBITER } from './review-policy.mjs';
import { createWorkerRuntime } from './worker-runtime.mjs';
import { aggregateScorecard } from './model-scorecard.mjs';

import { createTriadRouter } from './run-adaptive.mjs';
import { advanceQuotaAware } from './run-isolated.mjs';
import { nativeBoardPort } from './native-board.mjs';
import { memoryBoardSdk } from './board-test-fixture.mjs';
import { operatorReviewSetup } from './review-setup.mjs';
import * as selector from './worker-selector.mjs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = 'a'.repeat(40);
const ATTEMPT = { task_id: '7', epoch: 3, attempt_id: 'att-1', base_sha: BASE };
const DIGEST = 'd'.repeat(64);
const COGNITION_WORKER = { provider: 'acp-devin', model: 'swe-2-1-medium' };

// Чистая инспекция worktree: clean и HEAD на base_sha — обязательное
// доказательство для любого перехода на резерв.
const cleanTree = async () => ({ clean: true, head: BASE });
const QUOTA_OK = { status: 'available', activeBackgroundAgentCount: 0 };

test('spawn exceptions retain only a bounded machine cause in the result and persisted worker trail', async () => {
  for (const [cause, expected] of [
    [{ code: 'herdr_space_not_found', reason: 'other' }, 'herdr_space_not_found'],
    [{ reason: 'hc_timeout' }, 'hc_timeout'], [{ name: 'TypeError' }, 'TypeError'],
    [{ code: 'x'.repeat(80) }, 'x'.repeat(80)], [{ code: 'x'.repeat(81) }, 'unknown'],
    [{ code: '/private/path' }, 'unknown'], [{ code: 'ok\n' }, 'unknown'], [null, 'unknown'],
  ]) {
    const result = await attemptSpawnWithFallback({ attempt: ATTEMPT, spawn() {
      throw cause && { message: 'PRIVATE_CONTENT', ...cause };
    } });
    assert.equal(result.reason, 'worker_launch_outcome_unknown');
    assert.deepEqual(result.detail, { causeCode: expected });
    assert.deepEqual(result.attemptedWorkers.at(-1).detail, result.detail);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_CONTENT|\/private\/path/);
  }
});

function spawnLog(results) {
  const calls = [];
  return {
    calls,
    spawn: async envelope => {
      calls.push(envelope.executor);
      const next = results.length > 1 ? results.shift() : results[0];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test('selectWorker: acp-devin первым, затем pi/deepseek и antigravity/gemini', () => {
  assert.deepEqual(PRIMARY_WORKER,
    { provider: 'acp-devin', model: 'fusion-gpt-6-3-astra-medium-sidekick-swe-2-1-medium' });
  // Routing Policy v2: резервы ZCode в плане нет; два согласованных резерва
  // независимых семейств идут сразу за первичным.
  assert.deepEqual(selectWorker({ route: {} }),
    [PRIMARY_WORKER, NARROW_RESERVE_PI, FALLBACK_ANTIGRAVITY_NEON]);
  assert.deepEqual(selectWorker(),
    [PRIMARY_WORKER, NARROW_RESERVE_PI, FALLBACK_ANTIGRAVITY_NEON]);
  // Никакого acp-zcode-start в плане.
  assert.ok(selectWorker().every(w => w.provider !== 'acp-zcode-start'));
});

test('workerFamily различает cognition, deepseek, openai, google, anthropic', () => {
  assert.equal(workerFamily(PRIMARY_WORKER), 'openai');
  assert.equal(workerFamily(COGNITION_WORKER), 'cognition');
  assert.equal(workerFamily(FALLBACK_ANTIGRAVITY_NEON), 'google');
  assert.equal(workerFamily(NARROW_RESERVE_PI), 'deepseek');
  assert.equal(workerFamily(DEFAULT_CRITIC), 'google');
  assert.equal(workerFamily(DEFAULT_ARBITER), 'anthropic');
  assert.equal(workerFamily({ provider: 'unknown', model: 'unknown' }), null);
});

test('доступный первичный исполнитель запускается без резерва и fallbackReason', async () => {
  const { calls, spawn } = spawnLog([{ threadId: 'thr_devin1' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn,
    probe: async () => QUOTA_OK, inspectWorktree: cleanTree,
  });
  assert.equal(selection.outcome, 'spawned');
  assert.equal(selection.worker.provider, 'acp-devin');
  assert.equal(selection.fallbackReason, null);
  assert.equal(calls.length, 1);
});

test('подтверждённый отказ первичного → резерв pi/deepseek с fallbackReason', async () => {
  const { calls, spawn } = spawnLog([{ threadId: 'thr_ds1' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    probe: async worker => worker.provider === 'acp-devin'
      ? { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }
      : QUOTA_OK,
  });
  assert.equal(selection.outcome, 'spawned');
  assert.equal(selection.worker.provider, 'pi');
  assert.equal(selection.worker.model, 'opencode-go/deepseek-v4.1-flash');
  assert.equal(selection.fallbackReason, 'confirmed_refusal:acp-devin');
  assert.deepEqual(calls.map(c => c.provider), ['pi']);
  // google-критик ломает antigravity/gemini — он записан пропущенным до попыток.
  assert.equal(selection.attemptedWorkers.length, 3);
  assert.equal(selection.attemptedWorkers[0].verdict, 'skipped');
});

test('portable probe confirmed_refusal drives fallback end-to-end', async () => {
  const missing = Object.assign(new Error('spawn devin ENOENT'), { code: 'ENOENT' });
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async command => {
    if (command === 'devin') throw missing;
    return { stdout: '1.0' };
  } });
  const probed = [];
  const { calls, spawn } = spawnLog([{ threadId: 'thr_dse2e' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    probe: async worker => {
      const result = await runtime.probeAvailability(worker);
      probed.push([worker.provider, result]);
      return result;
    },
  });
  assert.equal(selection.outcome, 'spawned');
  assert.equal(selection.worker.provider, 'pi');
  assert.equal(selection.threadId, 'thr_dse2e');
  assert.equal(selection.fallbackReason, 'confirmed_refusal:acp-devin');
  assert.deepEqual(probed[0], ['acp-devin',
    { status: 'confirmed_refusal', activeBackgroundAgentCount: 0, reason: 'devin_not_found' }]);
  assert.deepEqual(calls.map(c => c.provider), ['pi']);
});

test('policy fallback uses exact quota key, not provider-wide refusal, without a wasted launch', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-fallback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'quota.json');
  const fallback = { provider: 'acp-devin', model: 'swe-2-1-high' };
  const p = { bb: PRIMARY_WORKER, workerFallbacks: [fallback], route: { checkProfile: 'node' } };
  const reviewSetup = { critic: DEFAULT_CRITIC, arbiter: DEFAULT_ARBITER };
  const router = createTriadRouter({ currentScorecard: async () => null, p, reviewSetup, foreman: null });
  const before = process.env.DF_AGY_KEYRING_ITEM;
  process.env.DF_AGY_KEYRING_ITEM = 'offline-test';
  t.after(() => { if (before === undefined) delete process.env.DF_AGY_KEYRING_ITEM; else process.env.DF_AGY_KEYRING_ITEM = before; });
  const pinned = await router();
  assert.deepEqual(pinned.plan, [PRIMARY_WORKER, fallback]);
  await writeFile(path, JSON.stringify({ [`${PRIMARY_WORKER.provider}/${PRIMARY_WORKER.model}`]:
    { cooldownUntilMs: 100, reason: 'quota_exhausted' } }), { mode: 0o600 });
  const runtime = createWorkerRuntime({ kind: 'hc', exec: async () => ({ stdout: 'ok' }) });
  for (const [now, expected] of [[99, fallback], [100, PRIMARY_WORKER]]) {
    const { calls, spawn } = spawnLog([{ threadId: 'thr_devin1' }]);
    const result = await attemptSpawnWithFallback({ ...pinned, attempt: ATTEMPT, inspectWorktree: cleanTree,
      probe: spec => runtime.probeAvailability(spec, { quotaStatePath: path, now }), spawn });
    assert.deepEqual(calls, [expected]);
    assert.equal(result.fallbackReason, now < 100 ? 'confirmed_refusal:quota_exhausted' : null);
  }
  for (const invalid of [null, {}, [null], [FALLBACK_ANTIGRAVITY_NEON], [{ ...fallback, model: 'unapproved' }],
    [{ ...fallback, critic: { provider: 'agy', model: 'unapproved' } }], [fallback, fallback]]) {
    p.workerFallbacks = invalid;
    assert.equal((await router()).outcome, 'rejected');
  }
});

test('policy fallback persists the admitted critic before spawn; stopped quota reclaims only a clean base', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-quota-tick-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const before = process.env.DF_AGY_KEYRING_ITEM;
  process.env.DF_AGY_KEYRING_ITEM = 'offline-test';
  t.after(() => { if (before === undefined) delete process.env.DF_AGY_KEYRING_ITEM; else process.env.DF_AGY_KEYRING_ITEM = before; });
  const skill = join(dir, 'review');
  await writeFile(skill, 'offline review');
  const critic = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'high' };
  const p = { bb: COGNITION_WORKER, route: { checkProfile: 'fixture' }, arbiter: SOL_ARBITER,
    reviewSkillFiles: { logika: skill }, workerFallbacks: [{ ...FALLBACK_ANTIGRAVITY_NEON, critic }] };
  const setup = await operatorReviewSetup(p);
  const pinTriad = createTriadRouter({ p, reviewSetup: setup, currentScorecard: async () => null, foreman: null });
  const { local, board } = memoryBoardSdk();
  const backend = local({ memory: true });
  t.after(() => backend.close());
  const handle = board({ backend });
  await handle.createChannel('pilot');
  for (const scenario of ['preflight', 'spawn-refusal', 'dirty', 'clean', 'bound-stop']) {
    const path = join(dir, `quota-${scenario}.json`);
    const key = `${p.bb.provider}/${p.bb.model}`;
    let now = Date.now();
    if (scenario === 'preflight') await writeFile(path, JSON.stringify({ [key]: { reason: 'quota_exhausted', cooldownUntilMs: now + 5000 } }), { mode: 0o600 });
    const { task } = await handle.tasks.create('pilot', { text: 'offline test', noSync: true });
    const runtime = createWorkerRuntime({ kind: 'hc', quotaStatePath: path, exec: async () => ({ stdout: 'ok' }) });
    let record, observation;
    const spawns = [], switches = [];
    const tick = () => advanceQuotaAware({ now: () => now,
      route: { taskId: task.id, base: BASE, policyVersion: 'offline', checkProfile: 'fixture', worktree: '/synthetic', finish: 'verified' },
      authorize: async () => true, state: { load: async () => structuredClone(record), save: async next => { record = structuredClone(next); } },
      board: nativeBoardPort(handle, { channel: 'pilot' }), workerSelector: { ...selector, ...setup, baseWorker: p.bb, pinTriad },
      bb: { probeAvailability: spec => runtime.probeAvailability(spec, { now }),
        inspectWorktree: async () => ({ head: BASE, clean: scenario !== 'dirty' }),
        stop: async () => {
          assert.equal(scenario, 'bound-stop');
          observation = { ...observation, state: 'exited', workerStoppedEvidence: true, reason: undefined };
          return { stopped: true };
        },
        spawn: async attempt => {
          assert.deepEqual(record.triad, attempt.triad);
          assert.deepEqual(record.executor, attempt.executor);
          spawns.push(attempt.executor.model);
          if (scenario === 'spawn-refusal' && spawns.length === 1) return { status: 'confirmed_refusal',
            activeBackgroundAgentCount: 0, reason: 'quota_exhausted', retryAfterMs: 1000 };
          return { threadId: `thr_test${spawns.length}` };
        } }, submissions: { read: async () => observation },
      eventBus: { emit: event => { if (event.kind === 'worker_fallback_switched') switches.push(event); } },
    }, path);
    assert.equal((await tick()).phase, 'working');
    if (scenario === 'spawn-refusal') {
      assert.deepEqual(JSON.parse(await readFile(path))[key], { reason: 'quota_exhausted', cooldownUntilMs: now + 1000 });
      assert.equal(record.epoch, 1);
    } else if (scenario !== 'preflight') {
      observation = { state: 'exited', exitCode: 1, turnSeq: 1, workerStoppedEvidence: true, workerBoundEvidence: true,
        sessionId: 'old-provider-session', reason: 'rate_limited', retryAfterMs: 10_000 };
      if (scenario === 'bound-stop') observation = { ...observation, state: 'blocked', workerStoppedEvidence: false };
      if (scenario === 'dirty') {
        assert.equal((await tick()).reason, 'worker_launch_outcome_unknown');
        assert.deepEqual(spawns, [p.bb.model]);
        assert.deepEqual(switches, []);
        await assert.rejects(readFile(path), { code: 'ENOENT' });
        continue;
      }
      assert.equal((await tick()).phase, 'cooldown_wait');
      const row = JSON.parse(await readFile(path))[key];
      assert.equal(row.reason, 'rate_limited');
      assert.ok(row.cooldownUntilMs >= now + 10_000);
      now += 2;
      assert.equal((await tick()).phase, 'working');
      assert.equal(record.epoch, 2);
    }
    assert.deepEqual(spawns, scenario === 'preflight' ? ['gemini-4-neon'] : [p.bb.model, 'gemini-4-neon']);
    assert.equal(record.triad.critic.model, critic.model);
    assert.equal(switches.length, 1);
    assert.deepEqual(switches[0].detail, { fromModel: p.bb.model, toModel: 'gemini-4-neon' });
    assert.doesNotMatch(JSON.stringify(switches), /old-provider-session|offline-test/);
  }
});

test('roundGate classifies scope fence violations as scope_fence', () => {
  assert.equal(roundGate({ reason: 'scope_fence_violation' }), 'scope_fence');
  assert.equal(roundGate({ reason: 'local_checks_failed' }), 'l1');
  assert.equal(roundGate({ reason: 'tamper_gate_failed' }), 'tamper');
});

// Резерв, нарушающий триаду, пропускается: критик google ломает
// antigravity/gemini, критик deepseek — pi; маршрут идёт дальше.
test('резерв-нарушитель триады пропускается, следующий кандидат запускается', async () => {
  const { calls, spawn } = spawnLog([{ threadId: 'thr_neon1' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    critic: { provider: 'opencode-go', model: 'deepseek-v4' },
    probe: async worker => worker.provider === 'acp-devin'
      ? { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }
      : QUOTA_OK,
  });
  assert.equal(selection.outcome, 'spawned');
  assert.equal(selection.worker.provider, 'acp-antigravity-acp');
  assert.equal(selection.worker.model, 'gemini-4-neon');
  assert.equal(selection.fallbackReason, 'confirmed_refusal:acp-devin');
  assert.deepEqual(calls.map(c => c.provider), ['acp-antigravity-acp']);
  const skipped = selection.attemptedWorkers.find(w => w.provider === 'pi');
  assert.equal(skipped.verdict, 'skipped');
  assert.match(skipped.reason, /^triad_violation:/);
});

test('подтверждённый отказ spawn первого хода при чистом worktree допускает резерв', async () => {
  const { spawn } = spawnLog([
    { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 },
    { threadId: 'thr_ds2' },
  ]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    probe: async () => QUOTA_OK,
  });
  assert.equal(selection.outcome, 'spawned');
  assert.equal(selection.worker.provider, 'pi');
});

// Пункт 3: после probe-refusal при живом агенте, грязном дереве или сдвинутом
// HEAD переход на резерв запрещён — uncertain без второго писателя.
test('probe refusal без доказанной чистоты — uncertain, резерв не запускается', async () => {
  const cases = [
    { probe: async () => ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 1 }),
      inspect: cleanTree },
    { probe: async () => ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }),
      inspect: async () => ({ clean: false, head: BASE }) },
    { probe: async () => ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }),
      inspect: async () => ({ clean: true, head: 'b'.repeat(40) }) },
    { probe: async () => ({ status: 'confirmed_refusal' }), inspect: cleanTree },
    { probe: async () => ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }),
      inspect: async () => { throw new Error('inspect failed'); } },
    { probe: async () => ({ status: 'confirmed_refusal', activeBackgroundAgentCount: 0 }),
      inspect: undefined },
  ];
  for (const { probe, inspect } of cases) {
    const { calls, spawn } = spawnLog([{ threadId: 'thr_never' }]);
    const selection = await attemptSpawnWithFallback({
      attempt: ATTEMPT, spawn, probe, inspectWorktree: inspect,
    });
    assert.equal(selection.outcome, 'uncertain');
    assert.equal(selection.reason, 'worker_launch_outcome_unknown');
    assert.equal(calls.length, 0);
  }
});

// Пункт 3: spawn-refusal при чистом дереве, но сдвинутом HEAD — uncertain.
test('spawn refusal при сдвинутом HEAD или фоновом агенте — uncertain', async () => {
  const cases = [
    { refusal: { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 },
      inspect: async () => ({ clean: true, head: 'f'.repeat(40) }) },
    { refusal: { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 },
      inspect: async () => ({ clean: false, head: BASE }) },
    { refusal: { status: 'confirmed_refusal', activeBackgroundAgentCount: 1 },
      inspect: cleanTree },
    { refusal: { status: 'confirmed_refusal' }, inspect: cleanTree },
    { refusal: { unexpected: 'shape' }, inspect: cleanTree },
  ];
  for (const { refusal, inspect } of cases) {
    const { calls, spawn } = spawnLog([refusal, { threadId: 'thr_never' }]);
    const selection = await attemptSpawnWithFallback({
      attempt: ATTEMPT, spawn, inspectWorktree: inspect,
      probe: async () => QUOTA_OK,
    });
    assert.equal(selection.outcome, 'uncertain', JSON.stringify(refusal));
    assert.equal(selection.reason, 'worker_launch_outcome_unknown');
    assert.equal(calls.length, 1, 'второй писатель не запускался');
  }
});

test('неизвестный исход probe или потерянный ответ spawn — uncertain без переключения', async () => {
  for (const probe of [
    async () => 'unknown_outcome',
    async () => undefined,
    async () => { throw new Error('lost transport'); },
    async () => ({ status: 'timeout' }),
  ]) {
    const { calls, spawn } = spawnLog([{ threadId: 'thr_never' }]);
    const selection = await attemptSpawnWithFallback({
      attempt: ATTEMPT, spawn, probe, inspectWorktree: cleanTree,
    });
    assert.equal(selection.outcome, 'uncertain');
    assert.equal(selection.reason, 'worker_launch_outcome_unknown');
    assert.equal(calls.length, 0);
  }
  const { calls, spawn } = spawnLog([new Error('spawn ack lost'), { threadId: 'thr_never' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, probe: async () => QUOTA_OK, inspectWorktree: cleanTree,
  });
  assert.equal(selection.outcome, 'uncertain');
  assert.equal(calls.length, 1);
});

// Подтверждённые отказы всей цепочки — unavailable; pi/deepseek и
// antigravity/gemini участвуют в резерве без дополнительных допусков.
test('подтверждённый отказ всех кандидатов цепочки — unavailable', async () => {
  const refused = { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 };
  const x = spawnLog([{ threadId: 'thr_never' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: x.spawn, route: {},
    probe: async () => refused, inspectWorktree: cleanTree,
  });
  assert.equal(selection.outcome, 'unavailable');
  assert.equal(x.calls.length, 0);
  // И при отказе только первичного резерв pi подхватывает без допусков.
  const y = spawnLog([{ threadId: 'thr_pi1' }]);
  const sel2 = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: y.spawn, route: {},
    probe: async w => w.provider === 'pi' ? QUOTA_OK : refused,
    inspectWorktree: cleanTree,
  });
  assert.equal(sel2.outcome, 'spawned');
  assert.equal(sel2.worker.provider, 'pi');
  assert.equal(y.calls.length, 1);
});

// Пункт 4: нарушение триады первичным — отказ маршрута до spawn; нарушение
// резервом — пропуск резерва, маршрут продолжается.
test('нарушение триады первичным отклоняет маршрут до spawn', async () => {
  const { calls, spawn } = spawnLog([{ threadId: 'thr_never' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn,
    // Критик семейства cognition конфликтует с первичным acp-devin.
    critic: { provider: 'acp-devin', model: 'swe-2-medium' },
    probe: async () => QUOTA_OK, inspectWorktree: cleanTree,
  });
  assert.equal(selection.outcome, 'rejected');
  assert.equal(selection.reason, 'route_triad_violation:review_same_family');
  assert.equal(calls.length, 0);
});

// Политика opencode-go в цепочке: не-DeepSeek резерв отклоняется с явной
// причиной, а не молча запускается.
test('не-DeepSeek резерв opencode-go в плане — пропуск с opencode_go_non_deepseek_disallowed', async () => {
  const refused = { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 };
  const { calls, spawn } = spawnLog([{ threadId: 'thr_neon2' }]);
  const selection = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn,
    // Критик deepseek: antigravity/google триаду сохраняет, pi/qwen ловит
    // запрет opencode-go до любого spawn.
    critic: { provider: 'opencode-go', model: 'deepseek-v4' },
    plan: [PRIMARY_WORKER,
      { provider: 'pi', model: 'opencode-go/qwen3-coder' },
      FALLBACK_ANTIGRAVITY_NEON],
    probe: async w => w.provider === 'acp-devin' ? refused : QUOTA_OK,
    inspectWorktree: cleanTree,
  });
  assert.equal(selection.outcome, 'spawned');
  assert.equal(selection.worker.provider, 'acp-antigravity-acp');
  const skipped = selection.attemptedWorkers.find(w => w.provider === 'pi');
  assert.equal(skipped.verdict, 'skipped');
  assert.equal(skipped.reason, 'opencode_go_non_deepseek_disallowed');
  assert.equal(calls.length, 1);
});

test('assertTriadIndependent требует три разных семейства', () => {
  assert.deepEqual(assertTriadIndependent({ executor: PRIMARY_WORKER }),
    { executor: 'openai', sidekick: 'cognition', critic: 'google', arbiter: 'anthropic' });
  assert.deepEqual(assertTriadIndependent({ executor: FALLBACK_ANTIGRAVITY_NEON,
    critic: { provider: 'opencode-go', model: 'deepseek-v4' } }),
    { executor: 'google', critic: 'deepseek', arbiter: 'anthropic' });
  assert.deepEqual(assertTriadIndependent({ executor: NARROW_RESERVE_PI }),
    { executor: 'deepseek', critic: 'google', arbiter: 'anthropic' });
  assert.throws(() => assertTriadIndependent({ executor: 'agy/claude-opus-5.5' }),
    e => e.reason === 'arbiter_family_not_independent');
  assert.throws(() => assertTriadIndependent({ executor: 'google/gemini-4-neon' }),
    e => e.reason === 'review_same_family');
  assert.throws(() => assertTriadIndependent({
    executor: PRIMARY_WORKER,
    critic: { provider: 'acp-devin', model: 'swe-2-medium' },
  }), e => e instanceof ReviewDenied && e.reason === 'review_same_family');
  assert.throws(() => assertTriadIndependent({
    executor: PRIMARY_WORKER, arbiter: DEFAULT_CRITIC,
  }), e => e.reason === 'arbiter_family_not_independent');
  assert.throws(() => assertTriadIndependent({
    executor: PRIMARY_WORKER, arbiter: { provider: 'mystery', model: 'x' },
  }), e => e.reason === 'arbiter_unknown_family');
});

for (const role of ['critic', 'arbiter']) {
  test(`Fusion in the ${role} seat cannot reuse a cognition executor`, () => {
    const fusion = { provider: 'acp-devin', model: 'fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium' };
    assert.throws(() => assertTriadIndependent({ executor: { provider: 'acp-devin', model: 'swe-2-high' },
      critic: DEFAULT_CRITIC, arbiter: DEFAULT_ARBITER, [role]: fusion }), /family/);
  });
  test(`Fusion triad excludes the sidekick and host families from the ${role} seat`, () => {
    const model = 'fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium';
    for (const executor of [{ provider: 'acp-devin', model }, `acp-devin/${model}`]) {
      const triad = { executor, critic: DEFAULT_CRITIC, arbiter: ESCALATION_REVIEWER_OPUS };
      const reason = role === 'critic' ? 'review_same_family' : 'arbiter_family_not_independent';
      for (const conflict of [COGNITION_WORKER, SOL_ARBITER]) {
        assert.throws(() => assertTriadIndependent({ ...triad, [role]: conflict }),
          e => e instanceof ReviewDenied && e.reason === reason);
      }
    }
  });
}

test('Fusion triad reports both executor families for independent seats', () => {
  const executor = { provider: 'acp-devin', model: 'fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium' };
  assert.deepEqual(assertTriadIndependent({ executor, critic: DEFAULT_CRITIC, arbiter: ESCALATION_REVIEWER_OPUS }),
    { executor: 'openai', sidekick: 'cognition', critic: 'google', arbiter: 'anthropic' });
});

const l2Round = (over = {}) => ({
  sha: 'c'.repeat(40), tree_sha: null, gate: 'l2',
  signature: 'review_verdict:REVIEW_BLOCKED|src/a.js||expect X|got Y', blocking: 1,
  findings: [{ file: 'src/a.js', expected: 'expect X', actual: 'got Y' }],
  excerpt: null, checkpoint: null, dispute: null, contradictory: false, ...over,
});
const detRound = (gate, sig, over = {}) => ({
  sha: 'b'.repeat(40), tree_sha: null, gate, signature: `${gate}|${sig}`,
  blocking: null, findings: [], excerpt: null, checkpoint: null,
  dispute: null, contradictory: false, ...over,
});

// Board #1666: circuit breaker L2 REWORK — потолок раундов критика, по
// умолчанию 4, настраиваемый; детерминированные гейты лимит не расходуют.
test('l2ReworkLimitExceeded: четвёртый L2-раунд достигает дефолтного потолка', () => {
  assert.equal(DEFAULT_L2_REWORK_LIMIT, 4);
  const l2 = n => Array.from({ length: n }, (_, i) => l2Round({ signature: `s${i}` }));
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(3) }), false);
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(4) }), true);
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(5) }), true);
  // Раунды l1/tamper/l3 не считаются — лимит только за L2-критиком.
  const mixed = [detRound('l1', 'a'), detRound('tamper', 'b'), ...l2(3), detRound('l3', 'c')];
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: mixed }), false);
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: [...mixed, l2Round({ signature: 's4' })] }), true);
  // Настраиваемый лимит только ужесточает: выше дефолтного потолка или
  // невалидный — fail-closed на дефолт, четвёртый раунд всегда лимитный.
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(2), limit: 2 }), true);
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(1), limit: 2 }), false);
  for (const loose of [5, 10, Number.MAX_SAFE_INTEGER]) {
    assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(4), limit: loose }), true, `${loose}`);
  }
  for (const bad of [0, -1, 1.5, '4', NaN]) {
    assert.equal(l2ReworkLimitExceeded({ roundsHistory: l2(4), limit: bad }), true, `${bad}`);
  }
  assert.equal(l2ReworkLimitExceeded({ roundsHistory: [] }), false);
});

// Default triad (Board #1666): the primary L2 critic is Gemini 4 Neon
// medium and the default arbiter is Opus 5.5 high; families stay independent.
test('default critic is Gemini 4 Neon medium, default arbiter is Opus 5.5 high', () => {
  assert.deepEqual(DEFAULT_CRITIC,
    { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium' });
  assert.deepEqual(DEFAULT_ARBITER,
    { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'high' });
  const triad = assertTriadIndependent({ executor: PRIMARY_WORKER });
  assert.notEqual(triad.executor, triad.critic);
  assert.notEqual(triad.critic, triad.arbiter);
});

test('сходящаяся починка любой длины не даёт триггеров — нет правила «два круга»', () => {
  const history = [
    detRound('l1', 'sig-1'),
    detRound('l1', 'sig-2'),
    l2Round({ signature: 's1', findings: [{ file: 'a', expected: 'e1', actual: 'x1' }], blocking: 3 }),
    l2Round({ signature: 's2', findings: [{ file: 'b', expected: 'e2', actual: 'x2' }], blocking: 2 }),
    l2Round({ signature: 's3', findings: [{ file: 'c', expected: 'e3', actual: 'x3' }], blocking: 1 }),
  ];
  assert.equal(evaluateReworkProgress({ roundsHistory: history }).trigger, null);
});

test('no_progress: повторный tree_sha', () => {
  const history = [
    l2Round({ tree_sha: 'f'.repeat(40), signature: 's1' }),
    l2Round({ tree_sha: 'f'.repeat(40), signature: 's2', findings: [{ file: 'z' }] }),
  ];
  const p = evaluateReworkProgress({ roundsHistory: history });
  assert.equal(p.trigger, 'no_progress');
  assert.equal(p.kind, 'duplicate_tree_sha');
});

test('no_progress: два раза подряд красный детерминированный гейт с той же сигнатурой', () => {
  for (const gate of ['l1', 'tamper', 'l3', 'scope_fence']) {
    const history = [detRound(gate, 'same-sig'), detRound(gate, 'same-sig')];
    const p = evaluateReworkProgress({ roundsHistory: history });
    assert.equal(p.trigger, 'no_progress', gate);
    assert.equal(p.kind, 'repeated_deterministic_failure');
    assert.equal(p.deterministicGate, true);
  }
});

test('no_progress: scope_fence duplicate tree_sha stays deterministic and fails closed', () => {
  const tree = 'a'.repeat(40);
  const duplicate = evaluateReworkProgress({ roundsHistory: [
    detRound('scope_fence', 'sig-a', { tree_sha: tree }),
    detRound('scope_fence', 'sig-b', { tree_sha: tree }),
  ] });
  assert.equal(duplicate.trigger, 'no_progress');
  assert.equal(duplicate.kind, 'duplicate_tree_sha');
  assert.equal(duplicate.deterministicGate, true);
  const repeated = evaluateReworkProgress({ roundsHistory: [
    detRound('scope_fence', 'same-sig', { tree_sha: 'a'.repeat(40) }),
    detRound('scope_fence', 'same-sig', { tree_sha: 'b'.repeat(40) }),
  ] });
  assert.equal(repeated.trigger, 'no_progress');
  assert.equal(repeated.kind, 'repeated_deterministic_failure');
  assert.equal(repeated.deterministicGate, true);
});

// Пункт 6: разные упавшие проверки L1 дают разные сигнатуры — починка сходится.
test('пункт 6: тест A → тест B в L1 — разные сигнатуры, не repeated', () => {
  const failA = {
    outcome: 'rework', reason: 'local_checks_failed',
    feedback: { reason: 'local_checks_failed', evidence: [
      { file: 'checks-a.log', exit: 1, sha256: 'a'.repeat(64) },
      { file: 'checks-b.log', exit: 0, sha256: 'b'.repeat(64) },
    ] },
  };
  const failB = {
    outcome: 'rework', reason: 'local_checks_failed',
    feedback: { reason: 'local_checks_failed', evidence: [
      { file: 'checks-a.log', exit: 0, sha256: 'c'.repeat(64) },
      { file: 'checks-b.log', exit: 1, sha256: 'd'.repeat(64) },
    ] },
  };
  assert.notEqual(roundSignature(failA), roundSignature(failB));
  const p = evaluateReworkProgress({ roundsHistory: [
    detRound('l1', roundSignature(failA)), detRound('l1', roundSignature(failB)),
  ] });
  assert.equal(p.trigger, null);
  // А тот же упавший тест два раза подряд — отсутствие прогресса.
  const same = evaluateReworkProgress({ roundsHistory: [
    detRound('l1', roundSignature(failA)), detRound('l1', roundSignature(failA)),
  ] });
  assert.equal(same.kind, 'repeated_deterministic_failure');
});

// Пункт 6: repeated_l2_finding — только при повторе ТОГО ЖЕ finding или excerpt.
test('пункт 6: finding A → finding B в L2 — прогресс, повтор того же finding — стоп', () => {
  const findingA = { file: 'a.js', line: 3, expected: 'e1', actual: 'x1' };
  const findingB = { file: 'b.js', line: 9, expected: 'e2', actual: 'x2' };
  const different = evaluateReworkProgress({ roundsHistory: [
    l2Round({ findings: [findingA], signature: 's-a', blocking: 1 }),
    l2Round({ findings: [findingB], signature: 's-b', blocking: 1 }),
  ] });
  assert.equal(different.trigger, null, 'разные замечания — починка идёт');
  const repeated = evaluateReworkProgress({ roundsHistory: [
    l2Round({ findings: [findingA, findingB], signature: 's-1', blocking: 2 }),
    l2Round({ findings: [{ file: 'c.js', expected: 'e3', actual: 'x3' }, findingA],
      signature: 's-2', blocking: 2 }),
  ] });
  assert.equal(repeated.kind, 'repeated_l2_finding', 'finding A повторился');
  const sameExcerpt = evaluateReworkProgress({ roundsHistory: [
    l2Round({ findings: [], excerpt: 'missing guard', signature: 's-e', blocking: 1 }),
    l2Round({ findings: [], excerpt: 'missing guard', signature: 's-e2', blocking: 1 }),
  ] });
  assert.equal(sameExcerpt.kind, 'repeated_l2_finding');
});

// Пункт 7: спор признаётся только по finding_ref реального прошлого замечания.
test('пункт 7: dispute по несуществующей ссылке — не триггер', () => {
  const prev = l2Round({ findings: [{ file: 'a.js', expected: 'e', actual: 'x' }] });
  for (const ref of ['a.js', 'a.js:3']) {
    const withLine = ref === 'a.js:3'
      ? { ...prev, findings: [{ file: 'a.js', line: 3, expected: 'e', actual: 'x' }] }
      : prev;
    const p = evaluateReworkProgress({ roundsHistory: [
      withLine,
      l2Round({ findings: [{ file: 'b.js' }], signature: 's2',
        dispute: { finding_ref: ref, justification: 'j', spec_evidence: 's' } }),
    ] });
    assert.equal(p.trigger, 'substantive_dispute', ref);
    assert.equal(p.kind, 'worker_dispute');
  }
  // Ссылка на несуществующую находку — спор не признаётся.
  const fake = evaluateReworkProgress({ roundsHistory: [
    prev,
    l2Round({ findings: [{ file: 'b.js' }], signature: 's2',
      dispute: { finding_ref: 'ghost.js', justification: 'j', spec_evidence: 's' } }),
  ] });
  assert.equal(fake.trigger, null);
  // Спор на первом же раунде без прошлого L2 — не триггер.
  const noPrev = evaluateReworkProgress({ roundsHistory: [
    l2Round({ dispute: { finding_ref: 'a.js', justification: 'j', spec_evidence: 's' } }),
  ] });
  assert.equal(noPrev.trigger, null);
  // Checkpoint прошлого L2 — НЕ допустимая ссылка (п.12: только реальные
  // findings; к тому же у прошлого раунда findings пусты).
  const viaCheckpoint = evaluateReworkProgress({ roundsHistory: [
    l2Round({ checkpoint: 'abc123' }),
    l2Round({ findings: [{ file: 'b.js' }], signature: 's2',
      dispute: { finding_ref: 'abc123', justification: 'j', spec_evidence: 's' } }),
  ] });
  assert.equal(viaCheckpoint.trigger, null);
  // И при непустых findings ссылка на checkpoint всё равно не считается:
  // finding_ref обязан совпасть с элементом findings (id, file, file:line).
  const checkpointWithFindings = evaluateReworkProgress({ roundsHistory: [
    l2Round({ checkpoint: 'abc123', findings: [{ file: 'a.js', expected: 'e', actual: 'x' }] }),
    l2Round({ findings: [{ file: 'b.js' }], signature: 's2',
      dispute: { finding_ref: 'abc123', justification: 'j', spec_evidence: 's' } }),
  ] });
  assert.equal(checkpointWithFindings.trigger, null);
  // Пустой массив findings у прошлого раунда — спор не признаётся вообще.
  const emptyPrev = evaluateReworkProgress({ roundsHistory: [
    l2Round({ findings: [] }),
    l2Round({ findings: [{ file: 'b.js' }], signature: 's2',
      dispute: { finding_ref: 'a.js', justification: 'j', spec_evidence: 's' } }),
  ] });
  assert.equal(emptyPrev.trigger, null);
});

// Пункт 7: взаимоисключающие требования L2 по одному месту — substantive_dispute.
test('пункт 7: противоречивые L2-раунды по одному file+line', () => {
  const p = evaluateReworkProgress({ roundsHistory: [
    l2Round({ signature: 's1',
      findings: [{ file: 'x.js', line: 5, expected: 'A', actual: 'B' }] }),
    l2Round({ signature: 's2',
      findings: [{ file: 'x.js', line: 5, expected: 'B', actual: 'A' }] }),
  ] });
  assert.equal(p.trigger, 'substantive_dispute');
  assert.equal(p.kind, 'contradictory_l2_findings');
  // Разные строки — не противоречие.
  const ok = evaluateReworkProgress({ roundsHistory: [
    l2Round({ signature: 's1', findings: [{ file: 'x.js', line: 5, expected: 'A', actual: 'B' }] }),
    l2Round({ signature: 's2', findings: [{ file: 'x.js', line: 9, expected: 'B', actual: 'A' }] }),
  ] });
  assert.equal(ok.trigger, null);
});

const arbAttempt = { ...ATTEMPT, executor: PRIMARY_WORKER };
const liveHeld = async (id, epoch) => ({ epoch });
const disputeTrigger = { trigger: 'substantive_dispute', kind: 'worker_dispute', evidence: { findings: [] } };

test('resolveArbitration: красный детерминированный гейт — прямой hold без вызова арбитра', async () => {
  let called = 0;
  const r = await resolveArbitration({
    attempt: arbAttempt,
    trigger: { trigger: 'no_progress', kind: 'repeated_deterministic_failure', deterministicGate: true },
    verifyHeld: liveHeld,
    arbitrate: async () => { called++; },
  });
  assert.equal(r.decision, 'hold');
  assert.equal(r.reason, 'no_progress_deterministic_gate');
  assert.equal(called, 0);
});

test('resolveArbitration: harm=10, отсутствие арбитра и исчерпание — hold владельцу', async () => {
  let called = 0;
  const arbitrate = async () => { called++; return {
    decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST }; };
  assert.equal((await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, maxHarm: 10, arbitrate,
  })).reason, 'harm10_requires_owner');
  assert.equal((await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, arbiter: null, arbitrate,
  })).reason, 'arbiter_unavailable');
  assert.equal((await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, arbitrationUsed: 1, arbitrate,
  })).reason, 'arbitration_exhausted');
  assert.equal((await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, arbiter: DEFAULT_CRITIC, arbitrate,
  })).reason, 'arbiter_unavailable');
  assert.equal(called, 0);
});

test('resolveArbitration: directed_rework обязан нести валидный subject_digest', async () => {
  const seen = [];
  const r = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    verifyHeld: liveHeld,
    arbitrate: async req => { seen.push(req); return {
      decision: 'directed_rework', directive: 'fix only the disputed finding',
      subject_digest: DIGEST }; },
  });
  assert.equal(r.decision, 'directed_rework');
  assert.equal(r.arbitrationUsed, 1);
  assert.equal(seen[0].subject_digest, DIGEST);
  // Отсутствующий, невалидный или чужой digest — mismatch.
  for (const ruling of [
    { decision: 'directed_rework', directive: 'x' },
    { decision: 'directed_rework', directive: 'x', subject_digest: 'not-hex' },
    { decision: 'directed_rework', directive: 'x', subject_digest: 'f'.repeat(64) },
  ]) {
    const bad = await resolveArbitration({
      attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
      verifyHeld: liveHeld, arbitrate: async () => ruling,
    });
    assert.equal(bad.decision, 'hold', JSON.stringify(ruling));
    assert.equal(bad.reason, 'arbiter_subject_mismatch');
  }
});

// Пункт 2: accept_with_notes без subject_digest и с чужим — hold.
test('пункт 2: accept_with_notes требует совпадающий subject_digest', async () => {
  for (const ruling of [
    { decision: 'accept_with_notes', notes: 'n' },
    { decision: 'accept_with_notes', notes: 'n', subject_digest: 'f'.repeat(64) },
    { decision: 'accept_with_notes', notes: 'n', subject_digest: 'junk' },
  ]) {
    const bad = await resolveArbitration({
      attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
      verifyHeld: liveHeld, arbitrate: async () => ruling,
    });
    assert.equal(bad.decision, 'hold');
    assert.equal(bad.reason, 'arbiter_subject_mismatch');
  }
  // Даже валидный digest решения бессилен без digest манифеста.
  const noManifest = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: null,
    verifyHeld: liveHeld,
    arbitrate: async () => ({ decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST }),
  });
  assert.equal(noManifest.reason, 'arbiter_subject_mismatch');
});

test('resolveArbitration: accept_with_notes фиксирует ArbitrationReceipt', async () => {
  const r = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    verifyHeld: liveHeld, maxHarm: 3,
    arbitrate: async () => ({ decision: 'accept_with_notes', notes: 'minor style only',
      subject_digest: DIGEST }),
  });
  assert.equal(r.decision, 'accept_with_notes');
  assert.equal(r.receipt.kind, 'arbitration');
  assert.equal(r.receipt.subject_digest, DIGEST);
  const noNotes = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    verifyHeld: liveHeld,
    arbitrate: async () => ({ decision: 'accept_with_notes', notes: ' ', subject_digest: DIGEST }),
  });
  assert.equal(noNotes.reason, 'arbiter_response_invalid');
});

test('accept_with_notes preserves the selected arbiter identity for the Neon seal', async () => {
  for (const arbiter of [SOL_ARBITER, DEFAULT_ARBITER,
    { provider: SOL_ARBITER.provider, model: SOL_ARBITER.model }]) {
    const result = await resolveArbitration({ attempt: { ...arbAttempt, executor: COGNITION_WORKER },
      trigger: disputeTrigger,
      subjectDigest: DIGEST, arbiter, verifyHeld: liveHeld,
      arbitrate: async () => ({ decision: 'accept_with_notes', notes: 'minor style only',
        subject_digest: DIGEST, reasoningLevel: 'low' }),
    });
    assert.equal(result.decision, 'accept_with_notes');
    assert.deepEqual(result.receipt.arbiter, arbiter);
    assert.equal(isNeonArbiter(result.receipt.arbiter), arbiter.reasoningLevel !== undefined);
  }
});

// Пункт 8: accept_with_notes запрещён при DoD-нарушении и harm>=10.
test('пункт 8: accept_with_notes при DoD-нарушении — dod_or_harm10_violation', async () => {
  const accept = async () => ({ decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST });
  // Арбитр сам признал нарушение DoD.
  const rulBreach = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    verifyHeld: liveHeld,
    arbitrate: async () => ({ decision: 'accept_with_notes', notes: 'n',
      subject_digest: DIGEST, dod_satisfied: false }),
  });
  assert.equal(rulBreach.decision, 'hold');
  assert.equal(rulBreach.reason, 'dod_or_harm10_violation');
  // DoD-флаг в замечаниях контекста.
  const ctxBreach = await resolveArbitration({
    attempt: arbAttempt, subjectDigest: DIGEST, verifyHeld: liveHeld, arbitrate: accept,
    trigger: { ...disputeTrigger, evidence: { findings: [{ file: 'a', dod_violation: true }] } },
  });
  assert.equal(ctxBreach.decision, 'hold');
  assert.equal(ctxBreach.reason, 'dod_or_harm10_violation');
  const flagBreach = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    dodViolation: true, verifyHeld: liveHeld, arbitrate: accept,
  });
  assert.equal(flagBreach.reason, 'dod_or_harm10_violation');
});

// Пункт 8: fail-closed maxHarmOf — 10.5, 'high', NaN, Infinity и DoD-флаги.
test('пункт 8: maxHarmOf fail-closed на невалидном harm и DoD-флагах', () => {
  assert.equal(maxHarmOf(undefined), 0);
  assert.equal(maxHarmOf([{ harm: 3 }, { harm: 9.9 }]), 9.9);
  for (const h of [10, 10.5, Number.NaN, Infinity, 'high', '5', {}, []]) {
    assert.equal(maxHarmOf([{ harm: h }]), 10, JSON.stringify(h));
  }
  assert.equal(maxHarmOf([{ harm: 2, dod_violation: true }]), 10);
  assert.equal(maxHarmOf([{ harm: 2, violates_dod: true }]), 10);
  assert.equal(hasDodViolation([{ dod_violation: true }]), true);
  assert.equal(hasDodViolation([{ harm: 5 }]), false);
});

test('resolveArbitration: escalate_owner с вопросом и потеря аренды до вызова', async () => {
  const r = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST, verifyHeld: liveHeld,
    arbitrate: async () => ({ decision: 'escalate_owner', question: 'Какое поведение верно по §3?',
      subject_digest: DIGEST }),
  });
  assert.equal(r.decision, 'escalate_owner');
  const noLease = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    verifyHeld: async () => ({ epoch: 99 }),
    arbitrate: async () => ({ decision: 'escalate_owner', question: 'q', subject_digest: DIGEST }),
  });
  assert.equal(noLease.decision, 'lease_lost');
});

// Пункт 5: subject_digest обязателен для ВСЕХ решений арбитра, включая
// escalate_owner. Отсутствие манифеста, невалидный или чужой digest — hold.
test('пункт 5: escalate_owner тоже привязан к subject_digest', async () => {
  for (const [subjectDigest, ruling] of [
    [DIGEST, { decision: 'escalate_owner', question: 'q' }],
    [DIGEST, { decision: 'escalate_owner', question: 'q', subject_digest: 'f'.repeat(64) }],
    [DIGEST, { decision: 'escalate_owner', question: 'q', subject_digest: 'junk' }],
    [null, { decision: 'escalate_owner', question: 'q', subject_digest: DIGEST }],
    ['not-hex', { decision: 'escalate_owner', question: 'q', subject_digest: 'not-hex' }],
  ]) {
    const r = await resolveArbitration({
      attempt: arbAttempt, trigger: disputeTrigger, subjectDigest,
      verifyHeld: liveHeld, arbitrate: async () => ruling,
    });
    assert.equal(r.decision, 'hold', JSON.stringify([subjectDigest, ruling]));
    assert.equal(r.reason, 'arbiter_subject_mismatch');
  }
});

// Пункт 9: pi-харнесс с моделью 'opencode-go/deepseek-v4.1-flash' — одна
// таблица семейств и в селекторе, и в acceptHeld.
test('пункт 9: pi/opencode-go/deepseek-v4.1-flash распознаётся как deepseek', () => {
  assert.equal(workerFamily({ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' }), 'deepseek');
  assert.equal(workerFamily(NARROW_RESERVE_PI), 'deepseek');
  // Триада pi-executor / openai-критик / google-арбитр — полностью независима.
  const triad = assertTriadIndependent({
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
    critic: DEFAULT_CRITIC, arbiter: DEFAULT_ARBITER });
  assert.equal(triad.executor, 'deepseek');
  // Критик того же семейства deepseek отклоняется и для pi-исполнителя.
  assert.throws(() => assertTriadIndependent({
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
    critic: { provider: 'opencode-go', model: 'deepseek-v4' },
    arbiter: DEFAULT_ARBITER }), /same_family/);
});

// Пункт 10: имя файла лога (candidate_sha + UUID) не входит в сигнатуру L1 —
// два побайтово одинаковых падения дают одну сигнатуру.
test('пункт 10: сигнатура L1 игнорирует случайное имя файла лога', () => {
  const mk = file => ({
    outcome: 'rework', reason: 'local_checks_failed',
    feedback: { reason: 'local_checks_failed', evidence: [
      { file, exit: 1, sha256: 'f'.repeat(64) }] },
  });
  const sigA = roundSignature(mk('checks-7-aaa-uuid1.log'));
  const sigB = roundSignature(mk('checks-7-bbb-uuid2.log'));
  assert.equal(sigA, sigB, 'одинаковый лог — одна сигнатура');
  const p = evaluateReworkProgress({ roundsHistory: [
    { gate: 'l1', signature: sigA, blocking: null, findings: [], excerpt: null,
      checkpoint: null, dispute: null, contradictory: false },
    { gate: 'l1', signature: sigB, blocking: null, findings: [], excerpt: null,
      checkpoint: null, dispute: null, contradictory: false },
  ] });
  assert.equal(p.kind, 'repeated_deterministic_failure');
  // А разный sha256 при одинаковом имени файла — разные сигнатуры.
  const other = { outcome: 'rework', reason: 'local_checks_failed',
    feedback: { reason: 'local_checks_failed', evidence: [
      { file: 'checks-7-aaa-uuid1.log', exit: 1, sha256: 'e'.repeat(64) }] } };
  assert.notEqual(roundSignature(other), sigA);
});

// Пункт 11: ключ finding через JSON.stringify — склейка разделителем не
// склеивает разные находки в одну.
test('пункт 11: findingKey не допускает коллизий через разделитель', () => {
  const f1 = { file: 'a', line: 1, expected: 'A|B', actual: 'C' };
  const f2 = { file: 'a', line: 1, expected: 'A', actual: 'B|C' };
  const p = evaluateReworkProgress({ roundsHistory: [
    l2Round({ findings: [f1], signature: 's1', blocking: 1 }),
    l2Round({ findings: [f2], signature: 's2', blocking: 1 }),
  ] });
  assert.equal(p.trigger, null, 'разные findings не склеиваются в одну строку');
});

// Пункт 12: взаимоисключающие требования фиксируются только при обоих
// направлениях (&&): одностороннее совпадение — не противоречие.
test('пункт 12: одностороннее совпадение expected/actual — не противоречие', () => {
  // Только pe === ca: новая находка лишь подтверждает старую — уточнение.
  const oneWay = evaluateReworkProgress({ roundsHistory: [
    l2Round({ signature: 's1', findings: [{ file: 'x.js', line: 5, expected: 'A', actual: 'B' }] }),
    l2Round({ signature: 's2', findings: [{ file: 'x.js', line: 5, expected: 'X', actual: 'A' }] }),
  ] });
  assert.equal(oneWay.trigger, null);
  // prev.expected === prev.actual (вырожденная пара) — тоже не противоречие.
  const degenerate = evaluateReworkProgress({ roundsHistory: [
    l2Round({ signature: 's1', findings: [{ file: 'x.js', line: 5, expected: 'A', actual: 'A' }] }),
    l2Round({ signature: 's2', findings: [{ file: 'x.js', line: 5, expected: 'A', actual: 'A' }] }),
  ] });
  assert.notEqual(degenerate.kind, 'contradictory_l2_findings');
});

// Пункт 13: заданный (в т.ч. null/undefined/отрицательный) harm не в
// диапазоне 0<=harm<10 — fail-closed 10.
test('пункт 13: maxHarmOf — собственный ключ harm вне диапазона даёт 10', () => {
  for (const f of [{ harm: null }, { harm: undefined }, { harm: -1 }, { harm: '3' }]) {
    assert.equal(maxHarmOf([f]), 10, JSON.stringify(f));
  }
  // Отсутствие ключа harm — не нарушение.
  assert.equal(maxHarmOf([{ file: 'a' }]), 0);
});

// Пункт 13: receipt арбитражного принятия несёт max_harm для валидации в seal.
test('пункт 13: accept_with_notes receipt содержит max_harm', async () => {
  const r = await resolveArbitration({
    attempt: arbAttempt, trigger: disputeTrigger, subjectDigest: DIGEST,
    verifyHeld: liveHeld, maxHarm: 4,
    arbitrate: async () => ({ decision: 'accept_with_notes', notes: 'n', subject_digest: DIGEST }),
  });
  assert.equal(r.receipt.max_harm, 4);
  assert.equal(r.receipt.dod_violation, false);
});

// Пункт 5 (ревью #3): digest проверяется строго как строка — массив/объект
// не проходит через приведение типа в RegExp.test.
test('пункт 5: subjectDigest нестрокового типа — arbiter_subject_mismatch', async () => {
  for (const [subjectDigest, ruling] of [
    [[DIGEST], { decision: 'directed_rework', directive: 'x', subject_digest: DIGEST }],
    [DIGEST, { decision: 'directed_rework', directive: 'x', subject_digest: [DIGEST] }],
    [undefined, { decision: 'escalate_owner', question: 'q', subject_digest: 'undefined' }],
    [DIGEST, { decision: 'accept_with_notes', notes: 'n', subject_digest: [DIGEST] }],
  ]) {
    const r = await resolveArbitration({
      attempt: arbAttempt, trigger: disputeTrigger, subjectDigest,
      verifyHeld: liveHeld, arbitrate: async () => ruling,
    });
    assert.equal(r.decision, 'hold', JSON.stringify([typeof subjectDigest, ruling.decision]));
    assert.equal(r.reason, 'arbiter_subject_mismatch');
  }
});

// ── Routing Policy v2: opencode-go — строго DeepSeek ───────────────────────
test('opencodeGoPolicyViolation: deepseek допущены, прочие opencode-go — отказ', () => {
  for (const spec of [
    { provider: 'opencode-go', model: 'deepseek-v4' },
    { provider: 'opencode-go', model: 'deepseek-reasoner' },
    { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
  ]) assert.equal(opencodeGoPolicyViolation(spec), null, JSON.stringify(spec));
  for (const spec of [
    { provider: 'opencode-go', model: 'qwen3-coder' },
    { provider: 'opencode-go', model: 'kimi-k2' },
    { provider: 'opencode-go', model: 'deepseek' }, // голое имя без версии
    { provider: 'pi', model: 'opencode-go/qwen3-coder' },
    'opencode-go/qwen',
  ]) assert.equal(opencodeGoPolicyViolation(spec), 'opencode_go_non_deepseek_disallowed',
    JSON.stringify(spec));
  // Не opencode-go — политика не применяется.
  for (const spec of [PRIMARY_WORKER, DEFAULT_CRITIC,
      { provider: 'pi', model: 'openai/gpt-6.2-sol' }, null, 'openai/gpt-6.2-sol']) {
    assert.equal(opencodeGoPolicyViolation(spec), null);
  }
});

test('normalizeRoutingPolicy: не-DeepSeek opencode-go в allowlist — отказ политики', () => {
  assert.throws(() => normalizeRoutingPolicy({
    routing: { mode: 'active', allowlist: {
      worker: [{ provider: 'opencode-go', model: 'qwen3-coder' }] } },
  }), e => e instanceof ReviewDenied && e.reason === 'opencode_go_non_deepseek_disallowed');
  assert.throws(() => normalizeRoutingPolicy({
    routing: { allowlist: { critic: [{ provider: 'pi', model: 'opencode-go/kimi-k2' }] } },
  }), e => e.reason === 'opencode_go_non_deepseek_disallowed');
  // Допущенная политика с deepseek нормализуется.
  const ok = normalizeRoutingPolicy({ routing: { mode: 'active', allowlist: {
    worker: [{ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' }] } } });
  assert.equal(ok.mode, 'active');
});

// ── Routing Policy v2: точечный Opus 5.5 escalation gate ───────────────────
const OPUS_QUOTA_OK = { status: 'available', remaining: 1, used: 0, cap: 3 };
const TRIAD = { worker: COGNITION_WORKER, critic: DEFAULT_CRITIC }; // cognition + google

test('selectEscalationReviewer: триггер + квота + триада → слот Opus 5.5', () => {
  for (const trigger of ['security_gate', 'release_gate', 'critical_math_or_arch',
      { kind: 'release_gate' }, { dispute_rounds: 2 }, { dispute_rounds: 5 }]) {
    const sel = selectEscalationReviewer({ trigger, quota: OPUS_QUOTA_OK, triad: TRIAD });
    assert.equal(sel.outcome, 'selected', JSON.stringify(trigger));
    assert.equal(sel.reviewer, ESCALATION_REVIEWER_OPUS);
    assert.equal(sel.family, 'anthropic');
  }
});

test('selectEscalationReviewer: нет триггера — детерминированный fallback на Pi/Sol', () => {
  for (const trigger of [undefined, null, 'visual_gate_failed', { dispute_rounds: 1 },
      { kind: 'no_progress' }]) {
    const sel = selectEscalationReviewer({ trigger, quota: OPUS_QUOTA_OK, triad: TRIAD });
    assert.equal(sel.outcome, 'fallback', JSON.stringify(trigger));
    assert.equal(sel.reason, 'no_escalation_trigger');
    assert.equal(sel.reviewer, ESCALATION_FALLBACK_PI_SOL);
    assert.equal(sel.family, 'openai');
  }
});

test('selectEscalationReviewer: исчерпанная квота — fallback с opus_quota_exhausted', () => {
  for (const quota of [undefined, null, {}, { status: 'unavailable', remaining: 5 },
      { status: 'available', remaining: 0 }, { status: 'available', remaining: -1 },
      { status: 'available', remaining: 1, used: 3, cap: 3 },
      { status: 'available', remaining: 1, used: 4, cap: 3 },
      { status: 'degraded', remaining: 9 }]) {
    const sel = selectEscalationReviewer({ trigger: 'security_gate', quota, triad: TRIAD });
    assert.equal(sel.outcome, 'fallback', JSON.stringify(quota));
    assert.equal(sel.reason, 'opus_quota_exhausted');
    assert.equal(sel.reviewer, ESCALATION_FALLBACK_PI_SOL);
  }
});

test('selectEscalationReviewer: семейство Opus совпало с критиком — opus_triad_violation', () => {
  const sel = selectEscalationReviewer({
    trigger: 'release_gate', quota: OPUS_QUOTA_OK,
    triad: { worker: COGNITION_WORKER, critic: { provider: 'agy', model: 'claude-opus-5.5' } },
  });
  assert.equal(sel.outcome, 'fallback');
  assert.equal(sel.reason, 'opus_triad_violation');
  // Pi/Sol (openai) независим от cognition-воркера и anthropic-критика.
  assert.equal(sel.reviewer, ESCALATION_FALLBACK_PI_SOL);
});

test('selectEscalationReviewer: fallback тоже ломает триаду — следующий кандидат', () => {
  // Воркер openai + критик deepseek: Pi/Sol (openai) ломает инвариант,
  // Gemini 4 Neon high (google) — сохраняет.
  const triad = { worker: { provider: 'openai', model: 'gpt-6.2-sol' },
    critic: { provider: 'opencode-go', model: 'deepseek-v4' } };
  const sel = selectEscalationReviewer({
    trigger: { dispute_rounds: 2 }, quota: OPUS_QUOTA_OK, triad });
  // anthropic ≠ openai ≠ deepseek — Opus доступен.
  assert.equal(sel.outcome, 'selected');
  // А при исчерпанной квоте fallback пропускает Pi/Sol → Neon high.
  const fb = selectEscalationReviewer({
    trigger: { dispute_rounds: 2 }, quota: { status: 'available', remaining: 0 }, triad });
  assert.equal(fb.outcome, 'fallback');
  assert.equal(fb.reason, 'opus_quota_exhausted');
  assert.equal(fb.reviewer, ESCALATION_FALLBACK_NEON_HIGH);
  assert.equal(fb.family, 'google');
});

test('selectEscalationReviewer: ни один вариант не сохраняет триаду — rejected', () => {
  // Воркер openai + критик google: Pi/Sol = openai, Neon = google — оба ломают.
  const sel = selectEscalationReviewer({
    trigger: 'security_gate', quota: { status: 'available', remaining: 0 },
    triad: { worker: { provider: 'openai', model: 'gpt-6.2-sol' }, critic: DEFAULT_CRITIC },
  });
  // Neon high тут ещё валиден (google ≠ openai-воркер? нет: critic=google=neon).
  assert.equal(sel.outcome, 'rejected');
  assert.equal(sel.reason, 'escalation_reviewer_unavailable');
  assert.equal(sel.fallbackReason, 'opus_quota_exhausted');
  // Неаттестованное семейство триады не доказывает независимость — тоже rejected.
  const unknown = selectEscalationReviewer({
    trigger: 'security_gate', quota: OPUS_QUOTA_OK,
    triad: { worker: { provider: 'mystery', model: 'x' }, critic: DEFAULT_CRITIC },
  });
  assert.equal(unknown.outcome, 'rejected');
});

// ── Owner Decision #18: acp-zcode-start допускается при наличии квоты ──────
test('retiredProviderViolation: acp-zcode-start отклоняется в любом списке', () => {
  assert.equal(retiredProviderViolation(PRIMARY_WORKER), null);
  assert.equal(retiredProviderViolation({ provider: 'pi', model: 'opencode-go/deepseek-v4' }), null);
  assert.equal(retiredProviderViolation({
    provider: 'acp-zcode-start', model: 'builtin:zai-start-plan\\GLM-5.3-Flash' }), null);
  assert.equal(retiredProviderViolation('zcode'), null);
  assert.equal(retiredProviderViolation('acp-zcode-start/builtin:zai-start-plan\\GLM-5.3-Flash'), null);
});

test('явный plan с acp-zcode-start: резерв пропускается, первичный — отказ', async () => {
  const refused = { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 };
  const zcode = { provider: 'acp-zcode-start',
    model: 'builtin:zai-start-plan\\GLM-5.3-Flash', effort: 'max' };
  // Доступный резерв zcode запускается по обычному порядку fallback.
  const { calls, spawn } = spawnLog([{ threadId: 'thr_ds9' }]);
  const sel = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    plan: [PRIMARY_WORKER, zcode, NARROW_RESERVE_PI],
    probe: async w => w.provider === 'acp-devin' ? refused : QUOTA_OK,
  });
  assert.equal(sel.outcome, 'spawned');
  assert.equal(sel.worker, zcode);
  assert.equal(sel.fallbackReason, 'confirmed_refusal:acp-devin');
  assert.deepEqual(calls, [zcode]);
  const spawned = sel.attemptedWorkers.find(w => w.provider === 'acp-zcode-start');
  assert.equal(spawned.verdict, 'spawned');
  // Первичный zcode при доступной квоте тоже запускается.
  const x = spawnLog([{ threadId: 'thr_zcode1' }]);
  const ok = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: x.spawn, plan: [zcode, NARROW_RESERVE_PI],
    probe: async () => QUOTA_OK, inspectWorktree: cleanTree,
  });
  assert.equal(ok.outcome, 'spawned');
  assert.equal(ok.worker, zcode);
  assert.equal(ok.fallbackReason, null);
  assert.deepEqual(x.calls, [zcode]);
  // Подтверждённый отказ/исчерпание квоты zcode переводит маршрут на резерв.
  const y = spawnLog([{ threadId: 'thr_afterzcode' }]);
  const fallback = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: y.spawn, plan: [zcode, NARROW_RESERVE_PI],
    probe: async w => w.provider === 'acp-zcode-start' ? refused : QUOTA_OK,
    inspectWorktree: cleanTree,
  });
  assert.equal(fallback.outcome, 'spawned');
  assert.equal(fallback.worker.provider, 'pi');
  assert.equal(fallback.fallbackReason, 'confirmed_refusal:acp-zcode-start');
});

test('allowlist.worker с acp-zcode-start — отказ политики', () => {
  const zcode = { provider: 'acp-zcode-start',
    model: 'builtin:zai-start-plan\\GLM-5.3-Flash' };
  const normalized = normalizeRoutingPolicy({
    routing: { allowlist: { worker: [zcode] } },
  });
  assert.deepEqual(normalized.allowlist.worker, [zcode]);
});

// ── Rev.2: строгий DeepSeek-only — аттестованное семейство, не префикс ─────
test('opencodeGoPolicyViolation: только аттестованные deepseek из MODEL_FAMILY', () => {
  // Похожий префикс и голое имя не проходят: семейство обязано быть 'deepseek'.
  for (const spec of [
    { provider: 'opencode-go', model: 'deepseek-fake' },
    { provider: 'opencode-go', model: 'deepseek' },
    { provider: 'opencode-go', model: 'deepseek-v9' }, // не из таблицы
    { provider: 'opencode-go', model: ['deepseek-v4'] }, // нестроковый model
    { provider: 'opencode-go' },
    { provider: 'pi', model: 'opencode-go/deepseek-fake' },
    { provider: 'pi', model: 'opencode-go/deepseek-v9' },
  ]) assert.equal(opencodeGoPolicyViolation(spec), 'opencode_go_non_deepseek_disallowed',
    JSON.stringify(spec));
  for (const spec of [
    { provider: 'opencode-go', model: 'deepseek-v4' },
    { provider: 'opencode-go', model: 'deepseek-reasoner' },
    { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
  ]) assert.equal(opencodeGoPolicyViolation(spec), null, JSON.stringify(spec));
});

// ── Rev.2: строгая квота Opus — обязательные cap/used, целые и разумные ────
test('opus-квота: без cap/used или с мусором — opus_quota_exhausted', () => {
  for (const quota of [
    { status: 'available', remaining: 1 }, // нет cap/used
    { status: 'available', remaining: 1, cap: -1, used: -2 },
    { status: 'available', remaining: 1, cap: 0, used: -1 },
    { status: 'available', remaining: 1, cap: 3, used: -1 },
    { status: 'available', remaining: 1, cap: 3, used: 3 },
    { status: 'available', remaining: 1, cap: 3 },
    { status: 'available', remaining: 1, used: 0 },
    { status: 'available', remaining: 1, cap: 'x', used: 0 },
    { status: 'available', remaining: 1, cap: 2.5, used: 0 },
    { status: 'available', remaining: 1, cap: 3, used: 1.5 },
  ]) {
    const sel = selectEscalationReviewer({ trigger: 'security_gate', quota,
      triad: { worker: COGNITION_WORKER, critic: DEFAULT_CRITIC } });
    assert.equal(sel.outcome, 'fallback', JSON.stringify(quota));
    assert.equal(sel.reason, 'opus_quota_exhausted');
  }
  // Корректная квота — выбор.
  const ok = selectEscalationReviewer({ trigger: 'security_gate',
    quota: { status: 'available', remaining: 1, cap: 3, used: 2 },
    triad: { worker: COGNITION_WORKER, critic: DEFAULT_CRITIC } });
  assert.equal(ok.outcome, 'selected');
});

// ── Rev.2: попарная проверка триады — совпавшая пара не допускает выбор ────
test('selectEscalationReviewer: worker и critic одного семейства — отказ', () => {
  for (const triad of [
    { worker: PRIMARY_WORKER, critic: { provider: 'acp-devin', model: 'swe-2-medium' } },
    { worker: COGNITION_WORKER, critic: { provider: 'acp-devin', model: 'swe-2-medium' } },
    { worker: DEFAULT_CRITIC, critic: DEFAULT_CRITIC },
    { worker: { provider: 'mystery', model: 'x' }, critic: DEFAULT_CRITIC },
    { worker: PRIMARY_WORKER }, // нет критика
    {},
  ]) {
    const sel = selectEscalationReviewer({ trigger: 'security_gate',
      quota: { status: 'available', remaining: 1, cap: 3, used: 0 }, triad });
    assert.equal(sel.outcome, 'rejected', JSON.stringify(triad));
    assert.equal(sel.reason, 'escalation_triad_invalid');
    assert.equal(sel.reviewer, null);
    // И без триггера та же невалидная пара не даёт fallback.
    const fb = selectEscalationReviewer({ trigger: null, quota: null, triad });
    assert.equal(fb.outcome, 'rejected');
    assert.equal(fb.reason, 'escalation_triad_invalid');
  }
});

test('retiredProviderViolation рекурсивен: pi/acp-zcode-start в allowlist и plan', async () => {
  const nested = { provider: 'pi', model: 'acp-zcode-start/builtin:zai-start-plan\\GLM-5.3-Flash' };
  assert.equal(retiredProviderViolation(nested), null);
  // normalizeRoutingPolicy: вложенный zcode через харнесс допускается.
  const normalized = normalizeRoutingPolicy({
    routing: { allowlist: { worker: [nested] } },
  });
  assert.deepEqual(normalized.allowlist.worker, [nested]);
  // Явный plan: доступный вложенный zcode-резерв запускается.
  const refused = { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 };
  const { calls, spawn } = spawnLog([{ threadId: 'thr_ds10' }]);
  const sel = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    plan: [PRIMARY_WORKER, nested, NARROW_RESERVE_PI],
    probe: async w => w.provider === 'acp-devin' ? refused : QUOTA_OK,
  });
  assert.equal(sel.outcome, 'spawned');
  assert.equal(sel.worker, nested);
  assert.equal(sel.worker.provider, 'pi');
  assert.equal(sel.worker.model, nested.model);
  const spawned = sel.attemptedWorkers.find(w => w.model === nested.model);
  assert.equal(spawned.verdict, 'spawned');
  assert.deepEqual(calls, [nested]);
});

test('строковые id в plan: zcode и не-DeepSeek opencode-go отклоняются', async () => {
  const refused = { status: 'confirmed_refusal', activeBackgroundAgentCount: 0 };
  const ZCODE_STR = 'acp-zcode-start/builtin:zai-start-plan\\GLM-5.3-Flash';
  // Строковый zcode-резерв при доступной квоте запускается.
  const { calls, spawn } = spawnLog([{ threadId: 'thr_ds11' }]);
  const sel = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn, inspectWorktree: cleanTree,
    plan: [PRIMARY_WORKER, ZCODE_STR, 'pi/opencode-go/deepseek-v4.1-flash'],
    probe: async w => (w === PRIMARY_WORKER ? refused : QUOTA_OK),
  });
  assert.equal(sel.outcome, 'spawned');
  assert.equal(sel.worker, ZCODE_STR);
  assert.deepEqual(calls, [ZCODE_STR]);
  const spawned = sel.attemptedWorkers.find(w => w.verdict === 'spawned');
  assert.equal(spawned.family, 'glm');
  // Строковый zcode-первичный — обычный запуск маршрута.
  const x = spawnLog([{ threadId: 'thr_zcode2' }]);
  const primary = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: x.spawn, plan: [ZCODE_STR],
    probe: async () => QUOTA_OK, inspectWorktree: cleanTree,
  });
  assert.equal(primary.outcome, 'spawned');
  assert.equal(primary.worker, ZCODE_STR);
  assert.deepEqual(x.calls, [ZCODE_STR]);
  // Строковый не-DeepSeek opencode-go — первичный отказ и пропуск резерва.
  const y = spawnLog([{ threadId: 'thr_never2' }]);
  const rej2 = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: y.spawn, plan: ['opencode-go/glm-5'],
    probe: async () => QUOTA_OK, inspectWorktree: cleanTree,
  });
  assert.equal(rej2.outcome, 'rejected');
  assert.equal(rej2.reason, 'opencode_go_non_deepseek_disallowed');
  const z = spawnLog([{ threadId: 'thr_ds12' }]);
  const sel2 = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: z.spawn, inspectWorktree: cleanTree,
    plan: [PRIMARY_WORKER, 'opencode-go/glm-5', NARROW_RESERVE_PI],
    probe: async w => (w === PRIMARY_WORKER ? refused : QUOTA_OK),
  });
  assert.equal(sel2.outcome, 'spawned');
  assert.equal(sel2.worker.provider, 'pi');
  const banned = sel2.attemptedWorkers.find(w => w.id === 'opencode-go/glm-5');
  assert.equal(banned.reason, 'opencode_go_non_deepseek_disallowed');
  // Легальная строка deepseek — запускается.
  const ok = spawnLog([{ threadId: 'thr_str1' }]);
  const sel3 = await attemptSpawnWithFallback({
    attempt: ATTEMPT, spawn: ok.spawn, inspectWorktree: cleanTree,
    plan: [PRIMARY_WORKER, 'opencode-go/deepseek-v4'],
    probe: async w => (w === PRIMARY_WORKER ? refused : QUOTA_OK),
  });
  assert.equal(sel3.outcome, 'spawned');
  // И прямые вызовы предикатов со строками.
  assert.equal(retiredProviderViolation(ZCODE_STR), null);
  assert.equal(retiredProviderViolation('pi/acp-zcode-start/x'), null);
  assert.equal(opencodeGoPolicyViolation('opencode-go/glm-5'), 'opencode_go_non_deepseek_disallowed');
  assert.equal(opencodeGoPolicyViolation('pi/opencode-go/qwen3'), 'opencode_go_non_deepseek_disallowed');
  assert.equal(opencodeGoPolicyViolation('opencode-go/deepseek-v4'), null);
  assert.equal(opencodeGoPolicyViolation('pi/opencode-go/deepseek-v4'), null);
});

// ── Board #11994: Opus-арбитр (agy/claude-opus-5.5) на Neon-маршрутах ──────
// First-class OpenAI-воркер (pi + openai/gpt-6.3-astra) под Neon-критиком:
// Sol-арбитр (openai) конфликтовал бы с исполнителем по семейству, поэтому
// утверждённый арбитр маршрута — Opus (anthropic). Роутинг обязан пропускать
// такую триаду и по-прежнему отклонять неутверждённых арбитров.
const PI_ASTRA = { provider: 'pi', model: 'openai/gpt-6.3-astra' };
const OPUS_ARBITER = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' };
const NEON_GOOGLE_CRITIC = DEFAULT_CRITIC; // google/gemini-4-neon
const DS_ARBITER = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' };

const neonTriadJournal = (worker, critic, arbiter, n) =>
  Array.from({ length: n }, () => JSON.stringify({
    kind: 'attempt_summary', schema: 1,
    models: { worker, critic, arbiter },
    labels: { size: 'S', domain: 'backend' },
    rounds: { total: 1, rework: 0, pass: 1, arbitration: 0, open: 0 },
    phases_ms: { total: 60000 }, outcome: 'done', open: false }));

test('resolveTriad: OpenAI-воркер + Neon + Opus-арбитр проходит базовую валидацию (#11994)', () => {
  const base = { worker: PI_ASTRA, critic: NEON_GOOGLE_CRITIC, arbiter: OPUS_ARBITER };
  for (const scorecard of [null, undefined, aggregateScorecard([], { seed: [] })]) {
    const res = resolveTriad({ size: 'S', domain: 'backend',
      policy: { routing: { mode: 'shadow' } }, scorecard, base });
    assert.equal(res.outcome, 'shadow', res.reason ?? '');
    assert.deepEqual(res.selected, base);
    // План несёт первичного воркера; google-резерв отсутствует (семейство критика),
    // deepseek-резерв независим от google/anthropic — допустим.
    assert.deepEqual(res.plan[0], PI_ASTRA);
    assert.ok(res.plan.every(w => workerFamily(w) !== 'google'));
  }
  // Повторный вызов детерминирован: тот же вход — тот же выход.
  const again = resolveTriad({ size: 'S', domain: 'backend',
    policy: { routing: { mode: 'shadow' } }, scorecard: null,
    base: { worker: PI_ASTRA, critic: NEON_GOOGLE_CRITIC, arbiter: OPUS_ARBITER } });
  assert.equal(again.outcome, 'shadow');
});

test('resolveTriad active: routed-триада OpenAI-воркер + Neon + Opus выходит без fallback (#11994)', () => {
  const base = { worker: PI_ASTRA, critic: NEON_GOOGLE_CRITIC, arbiter: OPUS_ARBITER };
  const scorecard = aggregateScorecard(
    neonTriadJournal(PI_ASTRA, NEON_GOOGLE_CRITIC, OPUS_ARBITER, 6), { seed: [] });
  const res = resolveTriad({ size: 'S', domain: 'backend',
    policy: { routing: { mode: 'active', min_observations: 5, allowlist: {
      worker: [PI_ASTRA], critic: [NEON_GOOGLE_CRITIC], arbiter: [OPUS_ARBITER] } } },
    scorecard, base });
  assert.equal(res.outcome, 'routed', res.reason ?? '');
  assert.deepEqual(res.selected, base);
  assert.deepEqual(res.plan[0], PI_ASTRA);
});

test('routeRole: Neon-критик допускает Opus-арбитра, неутверждённый арбитр отклоняется (#11994)', () => {
  // Shadow-режим: базовый Opus-арбитр валиден под Neon-критиком и OpenAI-воркером.
  const opusStep = routeRole({ role: 'arbiter', size: 'S', domain: 'backend',
    policy: { routing: { mode: 'shadow', allowlist: { arbiter: [OPUS_ARBITER] } } },
    scorecard: aggregateScorecard([], { seed: [] }),
    base: OPUS_ARBITER, others: { executor: PI_ASTRA, critic: NEON_GOOGLE_CRITIC } });
  assert.equal(opusStep.outcome, 'shadow', opusStep.reason ?? '');
  assert.deepEqual(opusStep.selected, OPUS_ARBITER);
  // DeepSeek-арбитр формально независим по семейству, но не утверждён для
  // Neon-маршрута — та же триада отклоняется fail-closed.
  const dsStep = routeRole({ role: 'arbiter', size: 'S', domain: 'backend',
    policy: { routing: { mode: 'shadow', allowlist: { arbiter: [DS_ARBITER] } } },
    scorecard: aggregateScorecard([], { seed: [] }),
    base: DS_ARBITER, others: { executor: PI_ASTRA, critic: NEON_GOOGLE_CRITIC } });
  assert.equal(dsStep.outcome, 'rejected');
  assert.equal(dsStep.reason, 'route_base_triad_violation');
  // Неон-shaped критик в любой google-форме (без reasoningLevel, agy-транспорт) —
  // то же правило допуска.
  for (const critic of [{ provider: 'google', model: 'gemini-4-neon' },
      { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' }]) {
    const step = routeRole({ role: 'arbiter', size: 'S', domain: 'backend',
      policy: { routing: { mode: 'shadow', allowlist: { arbiter: [OPUS_ARBITER] } } },
      scorecard: aggregateScorecard([], { seed: [] }),
      base: OPUS_ARBITER, others: { executor: PI_ASTRA, critic } });
    assert.equal(step.outcome, 'shadow', `${critic.provider}: ${step.reason ?? ''}`);
  }
});

test('resolveTriad: неутверждённые арбитры под Neon-критиком отклоняются fail-closed (#11994)', () => {
  for (const arbiter of [
    DS_ARBITER, // независимое семейство, но не Sol и не Opus
    { provider: 'deepseek', model: 'deepseek-v4', reasoningLevel: 'medium' }, // прямой deepseek — то же
    { provider: 'agy', model: 'claude-opus-5.5' }, // Opus без reasoningLevel
    { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'low' }, // недопустимый уровень
    { provider: 'pi', model: 'agy/claude-opus-5.5', reasoningLevel: 'medium' }, // Opus вне agy
  ]) {
    const res = resolveTriad({ size: 'S', domain: 'backend',
      policy: { routing: { mode: 'shadow' } }, scorecard: null,
      base: { worker: PI_ASTRA, critic: NEON_GOOGLE_CRITIC, arbiter } });
    assert.equal(res.outcome, 'rejected', JSON.stringify(arbiter));
    assert.equal(res.reason, 'route_base_acceptance_incompatible', JSON.stringify(arbiter));
  }
});

test('resolveTriad: строгая триада трёх семейств сохраняется — Sol-арбитр с OpenAI-воркером отклоняется (#11994)', () => {
  // Sol-арбитр формально утверждён для Neon-маршрута, но его семейство openai
  // совпадает с исполнителем pi+openai/gpt-6.3-astra: независимость триады
  // проверяется отдельно и не ослабляется допуском isNeonArbiter.
  const res = resolveTriad({ size: 'S', domain: 'backend',
    policy: { routing: { mode: 'shadow' } }, scorecard: null,
    base: { worker: PI_ASTRA, critic: NEON_GOOGLE_CRITIC, arbiter: SOL_ARBITER } });
  assert.equal(res.outcome, 'rejected');
  assert.equal(res.reason, 'route_base_triad_violation:arbiter_family_not_independent');
  // Контроль: cognition-воркер + Neon + Sol — прежняя валидная комбинация проходит.
  const legacy = resolveTriad({ size: 'S', domain: 'backend',
    policy: { routing: { mode: 'shadow' } }, scorecard: null,
    base: { worker: COGNITION_WORKER, critic: NEON_GOOGLE_CRITIC, arbiter: SOL_ARBITER } });
  assert.equal(legacy.outcome, 'shadow', legacy.reason ?? '');
  // И cognition-воркер + Neon + Opus — тоже строгая триада (cognition/google/anthropic).
  const cognitionOpus = resolveTriad({ size: 'S', domain: 'backend',
    policy: { routing: { mode: 'shadow' } }, scorecard: null,
    base: { worker: COGNITION_WORKER, critic: NEON_GOOGLE_CRITIC, arbiter: OPUS_ARBITER } });
  assert.equal(cognitionOpus.outcome, 'shadow', cognitionOpus.reason ?? '');
});

test('P1 #1: allowSameFamily propagates through resolveTriad, routeRole, independent, and attemptSpawnWithFallback', async () => {
  const googleWorker = { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' };
  const sameFamilyBase = { worker: googleWorker, critic: NEON_GOOGLE_CRITIC, arbiter: NEON_GOOGLE_CRITIC };
  const allowPolicy = {
    route: { checkProfile: 'unit' },
    profiles: { unit: { reviewPanel: { mode: 'panel', size: 2, allowSameFamily: true } } },
    routing: {
      mode: 'active',
      min_observations: 5,
      allowlist: {
        worker: [googleWorker],
        critic: [NEON_GOOGLE_CRITIC],
        arbiter: [NEON_GOOGLE_CRITIC],
      },
    },
  };
  const strictPolicy = {
    route: { checkProfile: 'unit' },
    profiles: { unit: { reviewPanel: { mode: 'panel', size: 2 } } },
    routing: allowPolicy.routing,
  };
  const scorecard = aggregateScorecard(
    neonTriadJournal(googleWorker, NEON_GOOGLE_CRITIC, NEON_GOOGLE_CRITIC, 6), { seed: [] },
  );

  // Default allowSameFamily=false fails closed across resolveTriad, routeRole, attemptSpawnWithFallback.
  const rejectedShadow = resolveTriad({ size: 'S', domain: 'backend', policy: strictPolicy, scorecard: null, base: sameFamilyBase });
  assert.equal(rejectedShadow.outcome, 'rejected');
  assert.equal(rejectedShadow.reason, 'route_base_triad_violation:review_same_family');

  const rejectedRole = routeRole({
    role: 'worker', size: 'S', domain: 'backend', policy: strictPolicy, scorecard,
    base: googleWorker, others: { critic: NEON_GOOGLE_CRITIC, arbiter: NEON_GOOGLE_CRITIC },
  });
  assert.equal(rejectedRole.outcome, 'rejected');
  assert.equal(rejectedRole.reason, 'route_base_triad_violation');

  const rejectedSpawn = await attemptSpawnWithFallback({
    route: { taskId: '1' },
    attempt: { task_id: '1', base_sha: 'a'.repeat(40) },
    plan: [googleWorker],
    critic: NEON_GOOGLE_CRITIC,
    arbiter: NEON_GOOGLE_CRITIC,
    spawn: async () => assert.fail('must not spawn on strict same-family violation'),
  });
  assert.equal(rejectedSpawn.outcome, 'rejected');
  assert.equal(rejectedSpawn.reason, 'route_triad_violation:review_same_family');

  // With operator allowSameFamily: true in profile.reviewPanel, shadow + active resolveTriad and routeRole pass.
  const allowedShadow = resolveTriad({
    size: 'S', domain: 'backend',
    policy: { ...allowPolicy, routing: { mode: 'shadow' } },
    scorecard: null,
    base: sameFamilyBase,
  });
  assert.equal(allowedShadow.outcome, 'shadow', allowedShadow.reason ?? '');
  assert.deepEqual(allowedShadow.selected, sameFamilyBase);
  assert.ok(allowedShadow.plan.some(w => w.provider === FALLBACK_ANTIGRAVITY_NEON.provider && w.model === FALLBACK_ANTIGRAVITY_NEON.model));

  const allowedRole = routeRole({
    role: 'worker', size: 'S', domain: 'backend', policy: allowPolicy, scorecard,
    base: googleWorker, others: { critic: NEON_GOOGLE_CRITIC, arbiter: NEON_GOOGLE_CRITIC },
  });
  assert.equal(allowedRole.outcome, 'routed', allowedRole.reason ?? '');
  assert.deepEqual(allowedRole.selected, googleWorker);

  const allowedActive = resolveTriad({
    size: 'S', domain: 'backend', policy: allowPolicy, scorecard, base: sameFamilyBase,
  });
  assert.equal(allowedActive.outcome, 'routed', allowedActive.reason ?? '');
  assert.deepEqual(allowedActive.selected, sameFamilyBase);

  // attemptSpawnWithFallback accepts same-family primary when allowSameFamily: true.
  const spawned = await attemptSpawnWithFallback({
    route: { taskId: '1' },
    attempt: { task_id: '1', base_sha: 'a'.repeat(40) },
    plan: [googleWorker],
    critic: NEON_GOOGLE_CRITIC,
    arbiter: NEON_GOOGLE_CRITIC,
    allowSameFamily: true,
    spawn: async () => ({ threadId: 'thr_samefamily1' }),
  });
  assert.equal(spawned.outcome, 'spawned', spawned.reason ?? '');
  assert.equal(spawned.threadId, 'thr_samefamily1');

  // Default exported allowSameFamily flag on selector module is strictly false.
  assert.equal(selector.allowSameFamily, false);
  assert.equal(selector.policyAllowsSameFamily(strictPolicy), false);
  assert.equal(selector.policyAllowsSameFamily(allowPolicy), true);
});
