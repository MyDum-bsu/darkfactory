import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildUnifiedScorecard,
  computeModelScorecard,
  isInfraHoldReason,
} from './telemetry-fleet.mjs';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-10T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
let attemptSequence = 0;

function attempt(overrides = {}) {
  attemptSequence += 1;
  const models = overrides.models ?? {};
  const tokens = overrides.tokens ?? {};
  const costs = overrides.costs ?? {};
  return {
    taskId: overrides.taskId ?? `T${attemptSequence}`,
    attemptId: overrides.attemptId ?? null,
    epoch: overrides.epoch ?? 1,
    outcome: overrides.outcome ?? 'done',
    open: overrides.open ?? false,
    partial: overrides.partial ?? false,
    reason: overrides.reason ?? null,
    startedAt: Object.hasOwn(overrides, 'startedAt') ? overrides.startedAt : iso(NOW_MS - 20_000),
    endedAt: Object.hasOwn(overrides, 'endedAt') ? overrides.endedAt : iso(NOW_MS - 10_000),
    elapsedMs: overrides.elapsedMs ?? 10_000,
    phasesMs: overrides.phasesMs ?? { total: 10_000, worker: 8_000, l2_critic: 2_000 },
    rounds: overrides.rounds ?? { total: 1, rework: 0, gates: {} },
    models: {
      worker: models.worker ?? { provider: 'openai', model: 'gpt-6.2-astra' },
      critic: models.critic ?? null,
      arbiter: models.arbiter ?? null,
    },
    tokens: {
      worker: tokens.worker ?? { input: 1_000, output: 200, cached: 100 },
      critic: tokens.critic ?? null,
      arbiter: tokens.arbiter ?? null,
    },
    cost: overrides.cost ?? { api_equivalent_usd: 0.1, pocket_usd: 0.05, billing_mode: 'metered_api' },
    costs: {
      worker: costs.worker ?? null,
      critic: costs.critic ?? null,
      arbiter: costs.arbiter ?? null,
    },
  };
}

test('isInfraHoldReason classifies infrastructure holds without masking model failures', () => {
  const infraReasons = [
    'transient_recovery_daemon_restart',
    'worker_idle_timeout',
    'local_error:docker_daemon_unavailable',
    'mandatory_proof_error:missing_receipt',
    'review_error:upstream_timeout',
    'attempt_not_terminal',
    'board_http_503',
    'worker_launch_outcome_unknown',
    'spot_reclaim_detected',
    'SPOT_INSTANCE_TERMINATED',
  ];
  for (const reason of infraReasons) {
    assert.equal(isInfraHoldReason(reason, 'hold'), true, reason);
  }
  assert.equal(isInfraHoldReason(null, 'lease_lost'), true);
  assert.equal(isInfraHoldReason(null, 'working'), true);

  const modelOrUnknownReasons = [
    'review_verdict:REVIEW_BLOCKED',
    'local_checks_failed',
    'provider_quota_exhausted',
    'scope_fence_violation',
    null,
    undefined,
    42,
  ];
  for (const reason of modelOrUnknownReasons) {
    assert.equal(isInfraHoldReason(reason, 'hold'), false, String(reason));
  }
  assert.equal(isInfraHoldReason('review_error:upstream_timeout', 'done'), false);
  assert.equal(isInfraHoldReason('spot_reclaim_detected', 'completed'), false);
});

test('computeModelScorecard separates raw completion from unconfounded worker model success', () => {
  const astra = { provider: 'openai', model: 'gpt-6.2-astra' };
  const sol = { provider: 'openai', model: 'gpt-6.2-sol' };
  const swe = { provider: 'acp-devin', model: 'swe-2-1' };
  const neon = { provider: 'google', model: 'gemini-4-neon' };
  const rows = [
    attempt({ taskId: 'A1', models: { worker: astra }, elapsedMs: 2_000,
      phasesMs: { total: 2_000, worker: 1_000 },
      rounds: { total: 1, rework: 0, gates: {} },
      tokens: { worker: { input: 1_000, output: 500, cached: 0 } },
      cost: { api_equivalent_usd: 0.1, pocket_usd: 0.05, billing_mode: 'metered_api' } }),
    attempt({ taskId: 'A2', models: { worker: astra }, elapsedMs: 4_000,
      phasesMs: { total: 4_000, worker: 2_000 },
      rounds: { total: 2, rework: 1, gates: {} },
      tokens: { worker: { input: 2_000, output: 500, cached: 0 } },
      cost: { api_equivalent_usd: 0.2, pocket_usd: 0.1, billing_mode: 'metered_api' } }),
    attempt({ taskId: 'A3', models: { worker: astra }, outcome: 'hold', reason: 'review_verdict:REVIEW_BLOCKED',
      elapsedMs: 5_000, phasesMs: { total: 5_000, worker: 3_000 },
      rounds: { total: 2, rework: 1, gates: { l2: 1 } },
      tokens: { worker: { input: 500, output: 100, cached: 0 } },
      cost: { api_equivalent_usd: 0.05, pocket_usd: 0.05, billing_mode: 'metered_api' } }),
    attempt({ taskId: 'A4', models: { worker: astra }, outcome: 'hold', reason: 'review_error:upstream_timeout',
      elapsedMs: 6_000, phasesMs: { total: 6_000, worker: 4_000 },
      rounds: { total: 1, rework: 0, gates: {} },
      tokens: { worker: { input: 100, output: 0, cached: 0 } },
      cost: { api_equivalent_usd: 0.01, pocket_usd: 0.01, billing_mode: 'metered_api' } }),
    attempt({ taskId: 'S1', models: { worker: sol } }),
    attempt({ taskId: 'S2', models: { worker: sol }, outcome: 'hold', reason: 'local_checks_failed',
      rounds: { total: 2, rework: 1, gates: { l1: 1 } } }),
    attempt({ taskId: 'S3', models: { worker: sol }, outcome: 'hold', reason: 'review_verdict:REVIEW_BLOCKED',
      rounds: { total: 2, rework: 1, gates: { l2: 1 } } }),
    attempt({ taskId: 'W1', models: { worker: swe } }),
    attempt({ taskId: 'W2', models: { worker: swe }, outcome: 'lease_lost', reason: null }),
    attempt({ taskId: 'N1', models: { worker: neon } }),
  ];

  const scorecard = computeModelScorecard(rows);
  assert.deepEqual(scorecard.workers.map(row => row.key), [
    'openai/gpt-6.2-astra',
    'openai/gpt-6.2-sol',
    'acp-devin/swe-2-1',
    'google/gemini-4-neon',
  ]);

  const row = scorecard.workers[0];
  assert.equal(row.provider, 'openai');
  assert.equal(row.model, 'gpt-6.2-astra');
  assert.equal(row.attempts, 4);
  assert.equal(row.done, 2);
  assert.equal(row.infra_holds, 1);
  assert.equal(row.raw_done_pct, 50);
  assert.equal(row.model_success_pct, 66.67);
  assert.equal(row.first_pass_pct, 33.33);
  assert.equal(row.avg_rounds, 1.5);
  assert.equal(row.median_worker_ms, 2_500);
  assert.equal(row.median_total_ms, 4_500);
  assert.equal(row.worker_tokens_available, true);
  assert.equal(row.tokens, 4_700);
  assert.equal(row.api_equivalent_usd, 0.36);
  assert.equal(row.pocket_usd, 0.21);

  const byKey = Object.fromEntries(scorecard.workers.map(item => [item.key, item]));
  assert.equal(byKey['openai/gpt-6.2-sol'].raw_done_pct, 33.33);
  assert.equal(byKey['openai/gpt-6.2-sol'].model_success_pct, 33.33);
  assert.equal(byKey['acp-devin/swe-2-1'].raw_done_pct, 50);
  assert.equal(byKey['acp-devin/swe-2-1'].model_success_pct, 100);
  assert.equal(byKey['google/gemini-4-neon'].model_success_pct, 100);
});

test('computeModelScorecard keeps Spot, Docker, and review-error holds out of model_success_pct', () => {
  const model = { provider: 'openai', model: 'gpt-6.2-astra' };
  const rows = [
    attempt({ taskId: 'ok', models: { worker: model } }),
    attempt({ taskId: 'spot', models: { worker: model }, outcome: 'hold', reason: 'spot_reclaim_detected' }),
    attempt({ taskId: 'docker', models: { worker: model }, outcome: 'hold', reason: 'local_error:docker_daemon_unavailable' }),
    attempt({ taskId: 'review', models: { worker: model }, outcome: 'hold', reason: 'review_error:upstream_timeout' }),
  ];
  const [row] = computeModelScorecard(rows).workers;
  assert.equal(row.attempts, 4);
  assert.equal(row.done, 1);
  assert.equal(row.infra_holds, 3);
  assert.equal(row.raw_done_pct, 25);
  assert.equal(row.model_success_pct, 100);

  const infraOnly = computeModelScorecard([
    attempt({ taskId: 'infra-only', models: { worker: model }, outcome: 'lease_lost', reason: null }),
  ]).workers[0];
  assert.equal(infraOnly.attempts, 1);
  assert.equal(infraOnly.infra_holds, 1);
  assert.equal(infraOnly.raw_done_pct, 0);
  assert.equal(infraOnly.model_success_pct, null);
});

test('computeModelScorecard aggregates critic rejects, latency, and critic cost', () => {
  const neon = { provider: 'google', model: 'gemini-4-neon' };
  const opus = { provider: 'anthropic', model: 'claude-opus-5-5-high' };
  const rows = [
    attempt({ taskId: 'C1', models: { critic: neon },
      phasesMs: { total: 4_000, worker: 2_000, l2_critic: 100 },
      rounds: { total: 2, rework: 1, gates: { l2: 1 } },
      costs: { critic: 0.1 } }),
    attempt({ taskId: 'C2', models: { critic: neon },
      phasesMs: { total: 4_000, worker: 2_000, l2_critic: 300 },
      rounds: { total: 1, rework: 0, gates: {} },
      costs: { critic: 0.2 } }),
    attempt({ taskId: 'C3', models: { critic: neon },
      phasesMs: { total: 4_000, worker: 2_000, l2_critic: null },
      rounds: { total: 1, rework: 0, gates: {} },
      tokens: { critic: null }, costs: { critic: null } }),
    attempt({ taskId: 'C4', models: { critic: opus },
      phasesMs: { total: 4_000, worker: 2_000, l2_critic: 500 },
      rounds: { total: 1, rework: 0, gates: {} },
      costs: { critic: 0.4 } }),
  ];

  const scorecard = computeModelScorecard(rows);
  assert.deepEqual(scorecard.critics.map(row => row.key), [
    'google/gemini-4-neon',
    'anthropic/claude-opus-5-5-high',
  ]);
  const neonRow = scorecard.critics[0];
  assert.equal(neonRow.reviews, 2);
  assert.equal(neonRow.l2_rejects, 1);
  assert.equal(neonRow.l2_reject_pct, 50);
  assert.equal(neonRow.median_l2_ms, 200);
  assert.equal(neonRow.total_usd, 0.3);
  assert.equal(neonRow.avg_usd, 0.15);
  assert.equal(scorecard.critics[1].reviews, 1);
  assert.equal(scorecard.critics[1].l2_reject_pct, 0);
});

test('computeModelScorecard counts each independent critic invocation evidence exactly once', () => {
  const neon = { provider: 'google', model: 'gemini-4-neon' };
  const opus = { provider: 'anthropic', model: 'claude-opus-5-5-high' };
  const base = overrides => attempt({
    models: { critic: neon },
    phasesMs: { l2_critic: null },
    rounds: { total: 1, rework: 0, gates: {} },
    tokens: { critic: null },
    costs: { critic: null },
    ...overrides,
  });
  const statusOnly = base({ taskId: 'E-status' });
  statusOnly.phasesStatus = { l2_critic: 'done' };
  const legacy = base({ taskId: 'E-legacy', models: { critic: opus } });
  delete legacy.phasesMs;

  const rows = [
    base({ taskId: 'E-duration', phasesMs: { l2_critic: 10 } }),
    base({ taskId: 'E-gate', rounds: { total: 2, rework: 1, gates: { l2: 1 } } }),
    statusOnly,
    base({ taskId: 'E-tokens', tokens: { critic: { input: 10 } } }),
    base({ taskId: 'E-cost', costs: { critic: 0.1 } }),
    base({ taskId: 'E-none' }),
    legacy,
  ];
  const scorecard = computeModelScorecard(rows);
  const neonRow = scorecard.critics.find(row => row.key === 'google/gemini-4-neon');
  assert.equal(neonRow.reviews, 5);
  assert.equal(neonRow.total_usd, 0.1);
  assert.equal(neonRow.avg_usd, 0.1);
  const legacyRow = scorecard.critics.find(row => row.key === 'anthropic/claude-opus-5-5-high');
  assert.equal(legacyRow.reviews, 1);
  assert.equal(legacyRow.avg_usd, null);
  assert.equal(legacyRow.total_usd, null);
});

test('computeModelScorecard isolates first-pass outcomes and orders workers deterministically', () => {
  const model = { provider: 'openai', model: 'gpt-6.2-astra' };
  const firstPass = computeModelScorecard([
    attempt({ taskId: 'FP-zero', models: { worker: model }, rounds: { total: 1, rework: 0, gates: {} } }),
  ]).workers[0];
  assert.equal(firstPass.first_pass_pct, 100);
  const reworked = computeModelScorecard([
    attempt({ taskId: 'FP-rework', models: { worker: model }, rounds: { total: 2, rework: 1, gates: {} } }),
  ]).workers[0];
  assert.equal(reworked.first_pass_pct, 0);
  const partial = computeModelScorecard([
    attempt({ taskId: 'FP-partial', models: { worker: model }, partial: true,
      rounds: { total: 1, rework: 0, gates: {} } }),
  ]).workers[0];
  assert.equal(partial.first_pass_pct, null);

  const openRow = attempt({ taskId: 'FP-open', models: { worker: model }, open: true,
    outcome: 'hold', reason: 'review_verdict:REVIEW_BLOCKED' });
  const unknownOutcome = attempt({ taskId: 'FP-unknown', models: { worker: model } });
  unknownOutcome.outcome = null;
  const incomplete = computeModelScorecard([openRow, unknownOutcome]).workers[0];
  assert.equal(incomplete.first_pass_pct, null);

  const low = { provider: 'openai', model: 'aaa-low' };
  const high = { provider: 'openai', model: 'zzz-high' };
  const ordered = computeModelScorecard([
    attempt({ taskId: 'O-low', models: { worker: low } }),
    attempt({ taskId: 'O-high-1', models: { worker: high } }),
    attempt({ taskId: 'O-high-2', models: { worker: high } }),
  ]);
  assert.deepEqual(ordered.workers.map(row => row.key), [
    'openai/zzz-high',
    'openai/aaa-low',
  ]);
  const tied = computeModelScorecard([
    attempt({ taskId: 'T-z', models: { worker: { provider: 'openai', model: 'zzz' } } }),
    attempt({ taskId: 'T-a', models: { worker: { provider: 'openai', model: 'aaa' } } }),
  ]);
  assert.deepEqual(tied.workers.map(row => row.key), [
    'openai/aaa',
    'openai/zzz',
  ]);
});

test('computeModelScorecard handles empty, invalid, and minimal input deterministically', () => {
  const empty = { workers: [], critics: [] };
  assert.deepEqual(computeModelScorecard([]), empty);
  assert.deepEqual(computeModelScorecard(null), empty);
  assert.deepEqual(computeModelScorecard([null, 42, {}, { models: { worker: { provider: 'openai' } } }]), empty);

  const minimal = {
    outcome: 'done',
    open: false,
    models: { worker: { provider: 'openai', model: 'gpt-6.2-astra' } },
  };
  const first = computeModelScorecard([minimal]);
  const second = computeModelScorecard([minimal]);
  assert.deepEqual(second, first);
  assert.equal(first.workers.length, 1);
  assert.equal(first.workers[0].attempts, 1);
  assert.equal(first.workers[0].done, 1);
  assert.equal(first.workers[0].raw_done_pct, 100);
  assert.equal(first.workers[0].model_success_pct, 100);
  assert.equal(first.workers[0].worker_tokens_available, false);
  assert.equal(first.workers[0].tokens, null);
  assert.equal(first.workers[0].api_equivalent_usd, null);
  assert.equal(first.workers[0].pocket_usd, null);
  assert.equal(first.workers[0].first_pass_pct, null);
  assert.equal(first.workers[0].avg_rounds, null);

  const gaugeOnly = computeModelScorecard([attempt({
    taskId: 'gauge-only',
    tokens: { worker: { ciMinutes: 1 } },
  })]).workers[0];
  assert.equal(gaugeOnly.worker_tokens_available, false);
  assert.equal(gaugeOnly.tokens, null);
});

test('computeModelScorecard accepts raw telemetry field names and canonicalizes pi harness models', () => {
  const raw = {
    task_id: 'raw-1',
    outcome: 'done',
    open: false,
    phases_ms: { total: 1_000, worker: 700, l2_critic: 200 },
    rounds: { total: 1, rework: 0, gates: {} },
    models: {
      worker: { provider: 'pi', model: 'openai/gpt-6.2-sol' },
      critic: { provider: 'google', model: 'gemini-4-neon' },
    },
    tokens: {
      worker: { input_tokens: 100, output_tokens: 20 },
      critic: { input_tokens: 1_000_000, output_tokens: 100_000, cached_tokens: 500_000 },
    },
    cost: { api_equivalent_usd: 0.1, pocket_usd: 0.1, billing_mode: 'metered_api' },
    costs: { critic: 2.3 },
  };
  const scorecard = computeModelScorecard([raw]);
  assert.equal(scorecard.workers.length, 1);
  assert.equal(scorecard.workers[0].key, 'openai/gpt-6.2-sol');
  assert.equal(scorecard.workers[0].provider, 'openai');
  assert.equal(scorecard.workers[0].model, 'gpt-6.2-sol');
  assert.equal(scorecard.workers[0].tokens, 120);
  assert.equal(scorecard.workers[0].median_worker_ms, 700);
  assert.equal(scorecard.workers[0].median_total_ms, 1_000);
  assert.equal(scorecard.critics.length, 1);
  assert.equal(scorecard.critics[0].reviews, 1);
  assert.equal(scorecard.critics[0].median_l2_ms, 200);
  assert.equal(scorecard.critics[0].total_usd, 2.3);
  assert.equal(scorecard.critics[0].avg_usd, 2.3);

  const nonPiSlashed = computeModelScorecard([{
    outcome: 'done',
    open: false,
    models: { worker: { provider: 'openai', model: 'nested/model' } },
  }]).workers[0];
  assert.equal(nonPiSlashed.provider, 'openai');
  assert.equal(nonPiSlashed.model, 'nested/model');
  const piUnslashed = computeModelScorecard([{
    outcome: 'done',
    open: false,
    models: { worker: { provider: 'pi', model: 'gpt-6.2-sol' } },
  }]).workers[0];
  assert.equal(piUnslashed.provider, 'pi');
  assert.equal(piUnslashed.model, 'gpt-6.2-sol');
});

test('buildUnifiedScorecard attaches byModel windows while preserving existing scorecard fields', () => {
  const astra = { provider: 'openai', model: 'gpt-6.2-astra' };
  const sol = { provider: 'openai', model: 'gpt-6.2-sol' };
  const neon = { provider: 'google', model: 'gemini-4-neon' };
  const telemetry = {
    attempts: [
      attempt({ taskId: 'DUP', attemptId: 'same', epoch: 1, outcome: 'working', open: true,
        startedAt: iso(NOW_MS - 3_000), endedAt: null, models: { worker: astra } }),
      attempt({ taskId: 'DUP', attemptId: 'same', epoch: 1, outcome: 'done', open: false,
        startedAt: iso(NOW_MS - 3_000), endedAt: iso(NOW_MS - 1_000), models: { worker: astra } }),
      attempt({ taskId: 'BOUNDARY24', attemptId: 'b24', outcome: 'done', endedAt: iso(NOW_MS - DAY_MS),
        models: { worker: astra } }),
      attempt({ taskId: 'BOUNDARY7D', attemptId: 'b7d', outcome: 'hold', reason: 'review_verdict:REVIEW_BLOCKED',
        endedAt: iso(NOW_MS - 7 * DAY_MS), models: { worker: sol },
        rounds: { total: 2, rework: 1, gates: { l2: 1 } } }),
      attempt({ taskId: 'OLD', attemptId: 'old', outcome: 'done', endedAt: iso(NOW_MS - 8 * DAY_MS),
        models: { worker: neon } }),
    ],
  };

  const first = buildUnifiedScorecard({ telemetry, hilbertTelemetry: null, now: NOW_MS });
  const second = buildUnifiedScorecard({ telemetry, hilbertTelemetry: null, now: NOW_MS });
  assert.deepEqual(second, first);

  assert.equal(first.factory['24h'].attempts, 2);
  assert.equal(first.factory['24h'].merged, 2);
  assert.equal(first.factory['7d'].attempts, 3);
  assert.equal(first.hilbert, null);
  assert.deepEqual(first.combined, {
    '24h': { tokens: 2400, api_equivalent_usd: 0.2, pocket_usd: 0.1 },
    '7d': { tokens: 3600, api_equivalent_usd: 0.3, pocket_usd: 0.15 },
  });

  const byModel = first.factory.byModel;
  assert.ok(byModel, 'factory exposes byModel');
  const dayRows = byModel['24h'].workers;
  assert.equal(dayRows.length, 1);
  assert.equal(dayRows[0].key, 'openai/gpt-6.2-astra');
  assert.equal(dayRows[0].attempts, 2);
  assert.equal(dayRows[0].done, 2);
  assert.equal(dayRows[0].raw_done_pct, 100);
  assert.equal(dayRows[0].model_success_pct, 100);

  const weekRows = byModel['7d'].workers;
  assert.equal(weekRows.length, 2);
  assert.equal(weekRows.find(row => row.key === 'openai/gpt-6.2-sol').model_success_pct, 0);
  const allRows = byModel.all.workers;
  assert.equal(allRows.length, 3);
  assert.equal(allRows.find(row => row.key === 'google/gemini-4-neon').attempts, 1);

  const timeless = buildUnifiedScorecard({
    telemetry: { attempts: [{ outcome: 'done', open: false, models: { worker: astra } }] },
    hilbertTelemetry: null,
    now: NOW_MS,
  });
  assert.equal(timeless.factory.byModel['24h'].workers.length, 0);
  assert.equal(timeless.factory.byModel['7d'].workers.length, 0);
  assert.equal(timeless.factory.byModel.all.workers.length, 1);

  const exactNow = buildUnifiedScorecard({
    telemetry: { attempts: [attempt({ taskId: 'NOW', endedAt: iso(NOW_MS), models: { worker: astra } })] },
    hilbertTelemetry: null,
    now: NOW_MS,
  });
  assert.equal(exactNow.factory.byModel['24h'].workers.length, 1);

  const whitespaceRows = [
    attempt({ taskId: '   ', attemptId: 'same', epoch: 1, models: { worker: astra } }),
    attempt({ taskId: '   ', attemptId: 'same', epoch: 1, models: { worker: astra } }),
  ];
  const anonymous = buildUnifiedScorecard({
    telemetry: { attempts: whitespaceRows },
    hilbertTelemetry: null,
    now: NOW_MS,
  });
  assert.equal(anonymous.factory.byModel.all.workers.length, 1);
  assert.equal(anonymous.factory.byModel.all.workers[0].attempts, 2);
});

test('buildUnifiedScorecard keeps precomputed factory windows and still emits byModel', () => {
  const now = NOW_MS;
  const telemetry = {
    factoryWindows: {
      at: now,
      expires: now + 1_000,
      '24h': { attempts: 9, merged: 8, first_pass_pct: 75, custom_preserved: true },
      '7d': { attempts: 10, merged: 9, first_pass_pct: 70 },
    },
    attempts: [
      attempt({ taskId: 'P1', endedAt: iso(now - 1_000) }),
    ],
  };
  const result = buildUnifiedScorecard({ telemetry, hilbertTelemetry: null, now });
  assert.equal(result.factory['24h'].attempts, 9);
  assert.equal(result.factory['24h'].custom_preserved, true);
  assert.equal(result.factory.byModel['24h'].workers.length, 1);
  assert.equal(result.factory.byModel['24h'].workers[0].model_success_pct, 100);

  const freshAttempt = attempt({ taskId: 'P-fresh', endedAt: iso(now - 1_000) });
  const fallbackExpected = windows => {
    const fallback = buildUnifiedScorecard({
      telemetry: { factoryWindows: windows, attempts: [freshAttempt] },
      hilbertTelemetry: null,
      now,
    });
    assert.equal(fallback.factory['24h'].attempts, 1);
    assert.equal(fallback.factory['24h'].custom_preserved, undefined);
  };
  const valid24 = { attempts: 9, custom_preserved: true };
  const valid7d = { attempts: 10 };
  const defaultExpiry = buildUnifiedScorecard({
    telemetry: {
      factoryWindows: { at: now, '24h': valid24, '7d': valid7d },
      attempts: [freshAttempt],
    },
    hilbertTelemetry: null,
    now,
  });
  assert.equal(defaultExpiry.factory['24h'].attempts, 9);

  fallbackExpected({ at: Number.NaN, '24h': valid24, '7d': valid7d });
  fallbackExpected({ at: now + 1, '24h': valid24, '7d': valid7d });
  fallbackExpected({ at: now - 2_000, expires: now, '24h': valid24, '7d': valid7d });
  fallbackExpected({ at: now, '7d': valid7d });
  fallbackExpected({ at: now, '24h': valid24 });

  const partialHilbert = buildUnifiedScorecard({
    telemetry: null,
    hilbertTelemetry: {
      '24h': { turns: 1, tokens: 10, input_tokens: 8, output_tokens: 2 },
      '7d': null,
    },
    now,
  });
  assert.notEqual(partialHilbert.hilbert, null);
  assert.equal(partialHilbert.hilbert['24h'].turns, 1);
  assert.equal(partialHilbert.hilbert['7d'], null);
});

test('bare critic token totals are usage evidence, not USD billing evidence', () => {
  const rawAttempt = {
    task_id: 'T1',
    outcome: 'done',
    open: false,
    ended_at: iso(NOW_MS - 1_000),
    models: { critic: { provider: 'google', model: 'gemini-4-neon' } },
    tokens: { critic: 1_200 },
    phases_ms: { l2_critic: null },
  };

  const direct = computeModelScorecard([rawAttempt]);
  assert.equal(direct.critics.length, 1);
  assert.equal(direct.critics[0].reviews, 1);
  assert.equal(direct.critics[0].total_usd, null);
  assert.equal(direct.critics[0].avg_usd, null);

  const unified = buildUnifiedScorecard({
    telemetry: { attempts: [rawAttempt] },
    hilbertTelemetry: null,
    now: NOW_MS,
  });
  const compacted = unified.factory.byModel.all.critics[0];
  assert.equal(compacted.reviews, 1);
  assert.equal(compacted.total_usd, null);
  assert.equal(compacted.avg_usd, null);
  assert.equal(unified.factory['24h'].tokens, 1_200);
  assert.equal(unified.factory['24h'].api_equivalent_usd, null);
  assert.equal(unified.factory['24h'].pocket_usd, null);
});

test('labeled critic usage cost is billing evidence in direct and unified paths', () => {
  const rawAttempt = {
    task_id: 'T1',
    outcome: 'done',
    open: false,
    ended_at: iso(NOW_MS - 1_000),
    models: { critic: { provider: 'google', model: 'gemini-4-neon' } },
    tokens: { critic: { input: 1_200, cost_usd: 0.25 } },
    phases_ms: { l2_critic: 10 },
  };

  const direct = computeModelScorecard([rawAttempt]);
  assert.equal(direct.critics.length, 1);
  assert.equal(direct.critics[0].reviews, 1);
  assert.equal(direct.critics[0].total_usd, 0.25);
  assert.equal(direct.critics[0].avg_usd, 0.25);

  const unified = buildUnifiedScorecard({
    telemetry: { attempts: [rawAttempt] },
    hilbertTelemetry: null,
    now: NOW_MS,
  });
  const compacted = unified.factory.byModel.all.critics[0];
  assert.equal(compacted.reviews, 1);
  assert.equal(compacted.total_usd, 0.25);
  assert.equal(compacted.avg_usd, 0.25);
});

test('explicit critic cost wins over the usage-labeled bill without double counting', () => {
  const rawAttempt = {
    task_id: 'T2',
    outcome: 'done',
    open: false,
    ended_at: iso(NOW_MS - 1_000),
    models: { critic: { provider: 'google', model: 'gemini-4-neon' } },
    tokens: { critic: { input: 1_200, cost_usd: 0.25 } },
    costs: { critic: 0.1 },
    phases_ms: { l2_critic: 10 },
  };

  for (const row of [
    computeModelScorecard([rawAttempt]).critics[0],
    buildUnifiedScorecard({
      telemetry: { attempts: [rawAttempt] },
      hilbertTelemetry: null,
      now: NOW_MS,
    }).factory.byModel.all.critics[0],
  ]) {
    assert.equal(row.reviews, 1);
    assert.equal(row.total_usd, 0.1);
    assert.equal(row.avg_usd, 0.1);
  }
});

test('cost-only critic usage objects and alternate cost labels survive as billing evidence', () => {
  const camel = {
    task_id: 'T3',
    outcome: 'done',
    open: false,
    ended_at: iso(NOW_MS - 1_000),
    models: { critic: { provider: 'google', model: 'gemini-4-neon' } },
    tokens: { critic: { costUsd: 0.4 } },
    phases_ms: { l2_critic: 10 },
  };
  const direct = computeModelScorecard([camel]).critics[0];
  assert.equal(direct.reviews, 1);
  assert.equal(direct.total_usd, 0.4);
  assert.equal(direct.avg_usd, 0.4);
  const compacted = buildUnifiedScorecard({
    telemetry: { attempts: [camel] },
    hilbertTelemetry: null,
    now: NOW_MS,
  }).factory.byModel.all.critics[0];
  assert.equal(compacted.reviews, 1);
  assert.equal(compacted.total_usd, 0.4);
  assert.equal(compacted.avg_usd, 0.4);

  const invalid = {
    task_id: 'T4',
    outcome: 'done',
    open: false,
    ended_at: iso(NOW_MS - 1_000),
    models: { critic: { provider: 'google', model: 'gemini-4-neon' } },
    tokens: { critic: { input: 1_200, cost_usd: -5 } },
    phases_ms: { l2_critic: 10 },
  };
  const invalidRow = computeModelScorecard([invalid]).critics[0];
  assert.equal(invalidRow.reviews, 1);
  assert.equal(invalidRow.total_usd, null);
  assert.equal(invalidRow.avg_usd, null);
});

test('buildUnifiedScorecard preserves critic phase-status invocation evidence through compaction', () => {
  const unified = buildUnifiedScorecard({
    telemetry: {
      attempts: [{
        task_id: 'T1',
        outcome: 'done',
        open: false,
        ended_at: iso(NOW_MS - 1_000),
        models: { critic: { provider: 'google', model: 'gemini-4-neon' } },
        phases_ms: { l2_critic: null },
        phases_status: { l2_critic: 'done' },
        rounds: { total: 1, rework: 0, gates: {} },
      }],
    },
    hilbertTelemetry: null,
    now: NOW_MS,
  });

  assert.equal(unified.factory.byModel.all.critics.length, 1);
  assert.equal(unified.factory.byModel.all.critics[0].key, 'google/gemini-4-neon');
  assert.equal(unified.factory.byModel.all.critics[0].reviews, 1);
  assert.equal(unified.factory.byModel.all.critics[0].median_l2_ms, null);
});
