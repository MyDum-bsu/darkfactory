import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_MAX_TRANSIENT_RETRIES,
  classifyFailureAction,
  filterRunnableTasks,
  shouldQuarantineTask,
} from './failure-taxonomy.mjs';

test('DEFAULT_MAX_TRANSIENT_RETRIES is 2', () => {
  assert.equal(DEFAULT_MAX_TRANSIENT_RETRIES, 2);
});

test('classifyFailureAction maps transient reasons to transient_retry with bounded retries', () => {
  for (const reason of [
    'provider_transient',
    'provider_quota_exhausted',
    'quota_exhausted',
    'rate_limited',
    'upstream_empty_response',
    'upstream_timeout',
    'network_timeout',
    'spot_preemption',
    'worker_crashed',
    'http_429',
    'http_503',
    'preflight_provider_unavailable',
    'l3_runner_failed',
    '  PROVIDER_TRANSIENT  ',
    'provider_transient:http_502',
    'network_econnreset',
  ]) {
    const out = classifyFailureAction(reason);
    assert.equal(out.action, 'transient_retry', reason);
    assert.equal(out.maxRetries, DEFAULT_MAX_TRANSIENT_RETRIES, reason);
    assert.equal(typeof out.reason, 'string');
    assert.equal(out.reason.length > 0, true);
  }
});

test('classifyFailureAction maps fixable submission and check failures to envelope_rework', () => {
  for (const reason of [
    'envelope_invalid',
    'envelope_missing',
    'handoff_invalid',
    'missing_handoff',
    'submission_notes_invalid',
    'missing_evidence',
    'mandatory_proof_failed',
    'fresh_base_conflict',
    'l2_rework',
    'l3_console_error',
    'l3_horizontal_overflow',
    'l3_raw_math_leak',
    'l3_asset_failed',
    'test_failed',
    'real_test_failed',
    'lint_failed',
    'build_failed',
  ]) {
    const out = classifyFailureAction(reason);
    assert.equal(out.action, 'envelope_rework', reason);
    assert.equal(out.maxRetries >= 1, true, reason);
    assert.equal(out.reason, reason.trim().toLowerCase());
  }
});

test('classifyFailureAction fails closed to hard_hold for security, policy, and unknown reasons', () => {
  for (const reason of [
    'tamper_detected',
    'assertion_weakened',
    'test_deleted',
    'gate_bypass',
    'secret_leak',
    'scope_fence_violation',
    'provider_auth_or_billing',
    'preflight_disk_low',
    'preflight_branch_drift',
    'preflight_base_broken',
    'deploy_red_stop_blocked',
    'owner_answer_required',
    'lease_lost',
    'completed_sha_not_confirmed',
    'verify_interrupted',
    'transient_stop_interrupted',
    'transient_recovery_exhausted',
    'TRANSIENT_RECOVERY_STOP_UNPROVED',
    'transient_recovery_not_authorized',
    'network_credentials_expired',
    'provider_transient:tamper_detected',
    'handoff_unconfirmed',
    'envelope_scope_violation',
    'rework:lease_lost',
    'l2_checkpoint_drift',
    'completely_unknown_reason',
    '',
    '   ',
    null,
    undefined,
    42,
    {},
  ]) {
    const out = classifyFailureAction(reason);
    assert.equal(out.action, 'hard_hold', String(reason));
    assert.equal(out.maxRetries, 0, String(reason));
    assert.equal(typeof out.reason, 'string');
    assert.equal(out.reason.length > 0, true);
  }
});

test('shouldQuarantineTask respects retry limits, immediate hard_hold, and fail-closed inputs', () => {
  assert.equal(shouldQuarantineTask({ taskId: 'T-1', reason: 'provider_transient', retryCount: 0 }).quarantine, false);
  assert.equal(shouldQuarantineTask({ taskId: 'T-1', reason: 'provider_transient', retryCount: 1 }).quarantine, false);
  const atLimit = shouldQuarantineTask({ taskId: 'T-1', reason: 'provider_transient', retryCount: 2 });
  assert.equal(atLimit.quarantine, true);
  assert.equal(atLimit.action, 'transient_retry');
  assert.equal(atLimit.taskId, 'T-1');
  assert.equal(atLimit.maxRetries, 2);

  assert.equal(
    shouldQuarantineTask({ taskId: 'T-2', reason: 'provider_transient', retryCount: 3, maxTransientRetries: 4 }).quarantine,
    false,
  );
  assert.equal(
    shouldQuarantineTask({ taskId: 'T-2', reason: 'provider_transient', retryCount: 4, maxTransientRetries: 4 }).quarantine,
    true,
  );

  assert.equal(shouldQuarantineTask({ taskId: 'T-3', reason: 'envelope_invalid', retryCount: 0 }).quarantine, false);
  assert.equal(shouldQuarantineTask({ taskId: 'T-3', reason: 'envelope_invalid', retryCount: 1 }).quarantine, true);

  const immediate = shouldQuarantineTask({ taskId: 'T-4', reason: 'scope_fence_violation', retryCount: 0 });
  assert.equal(immediate.quarantine, true);
  assert.equal(immediate.action, 'hard_hold');

  for (const invalid of [
    { taskId: '', reason: 'provider_transient', retryCount: 0 },
    { taskId: null, reason: 'provider_transient', retryCount: 0 },
    { taskId: 'T-5', reason: 'provider_transient', retryCount: -1 },
    { taskId: 'T-5', reason: 'provider_transient', retryCount: Number.NaN },
    { taskId: 'T-5', reason: 'provider_transient', retryCount: 0, maxTransientRetries: -1 },
  ]) {
    assert.equal(shouldQuarantineTask(invalid).quarantine, true, JSON.stringify(invalid));
  }
});

test('filterRunnableTasks lets independent tasks proceed and blocks transitive dependents of quarantined tasks', () => {
  const tasks = [
    { id: 'Q1', needs: [] },
    { id: 'A', needs: ['Q1'] },
    { id: 'B', needs: ['A'] },
    { id: 'C', needs: ['B'] },
    { id: 'D', needs: [] },
    { id: 'E', needs: ['D'] },
    { id: 'F', needs: ['B', 'Q2'] },
  ];

  const out = filterRunnableTasks({ tasks, quarantinedIds: new Set(['Q1', 'Q2']) });
  assert.deepEqual(out.runnable.map(t => t.id), ['D', 'E']);
  assert.deepEqual(out.quarantined.map(t => t.id), ['Q1']);
  assert.deepEqual(out.blocked.map(t => t.id), ['A', 'B', 'C', 'F']);
  assert.deepEqual(out.blockedBy.A, ['Q1']);
  assert.deepEqual(out.blockedBy.B, ['Q1']);
  assert.deepEqual(out.blockedBy.C, ['Q1']);
  assert.deepEqual(out.blockedBy.F, ['Q1', 'Q2']);
});

test('filterRunnableTasks handles cycles, array quarantinedIds, and malformed tasks fail-closed', () => {
  const tasks = [
    { id: 'CYC-1', needs: ['CYC-2'] },
    { id: 'CYC-2', needs: ['CYC-1'] },
    { id: 'OK-1', needs: [] },
    { id: 'BAD-NEEDS', needs: 'Q1' },
    { id: '', needs: [] },
  ];

  const out = filterRunnableTasks({ tasks, quarantinedIds: ['Q1'] });
  assert.deepEqual(out.runnable.map(t => t.id), ['OK-1']);
  assert.equal(out.blocked.some(t => t.id === 'CYC-1'), true);
  assert.equal(out.blocked.some(t => t.id === 'CYC-2'), true);
  assert.equal(out.blocked.some(t => t.id === 'BAD-NEEDS'), true);

  assert.throws(() => filterRunnableTasks({ tasks: null, quarantinedIds: [] }), /tasks_invalid/);
  assert.throws(() => filterRunnableTasks({ tasks: [], quarantinedIds: 123 }), /quarantined_ids_invalid/);
});

test('L2 P1-1: corrupt task blocks dependents fail-closed and missing deps fail closed unless allowExternalDeps is true', () => {
  const corruptTasks = [
    { id: 'a', needs: 'corrupt-not-array' },
    { id: 'b', needs: ['a'] },
    { id: 'c', needs: ['b'] },
    { id: 'ok', needs: [] },
  ];

  const strictOut = filterRunnableTasks({ tasks: corruptTasks, quarantinedIds: [] });
  assert.deepEqual(strictOut.runnable.map(t => t.id), ['ok']);
  assert.deepEqual(strictOut.blocked.map(t => t.id), ['a', 'b', 'c']);
  assert.deepEqual(strictOut.blockedBy.a, ['invalid_task_dependency']);
  assert.deepEqual(strictOut.blockedBy.b, ['invalid_task_dependency']);
  assert.deepEqual(strictOut.blockedBy.c, ['invalid_task_dependency']);

  // Even when allowExternalDeps is true, corrupt tasks in the batch still block dependents.
  const externalAllowedCorrupt = filterRunnableTasks({
    tasks: corruptTasks,
    quarantinedIds: [],
    allowExternalDeps: true,
  });
  assert.deepEqual(externalAllowedCorrupt.runnable.map(t => t.id), ['ok']);
  assert.deepEqual(externalAllowedCorrupt.blocked.map(t => t.id), ['a', 'b', 'c']);
  assert.deepEqual(externalAllowedCorrupt.blockedBy.b, ['invalid_task_dependency']);

  // Unresolvable dependency fails closed by default (allowExternalDeps: false).
  const missingTasks = [
    { id: 'x', needs: ['external-dep'] },
    { id: 'y', needs: ['x'] },
    { id: 'z', needs: [] },
  ];
  const defaultMissing = filterRunnableTasks({ tasks: missingTasks, quarantinedIds: [] });
  assert.deepEqual(defaultMissing.runnable.map(t => t.id), ['z']);
  assert.deepEqual(defaultMissing.blocked.map(t => t.id), ['x', 'y']);
  assert.deepEqual(defaultMissing.blockedBy.x, ['missing_dependency']);
  assert.deepEqual(defaultMissing.blockedBy.y, ['missing_dependency']);

  // Explicit allowExternalDeps: true permits unresolved external deps unless quarantined.
  const allowedMissing = filterRunnableTasks({
    tasks: missingTasks,
    quarantinedIds: [],
    allowExternalDeps: true,
  });
  assert.deepEqual(allowedMissing.runnable.map(t => t.id), ['x', 'y', 'z']);
  assert.deepEqual(allowedMissing.blocked, []);

  const quarantinedExternal = filterRunnableTasks({
    tasks: missingTasks,
    quarantinedIds: ['external-dep'],
    allowExternalDeps: true,
  });
  assert.deepEqual(quarantinedExternal.runnable.map(t => t.id), ['z']);
  assert.deepEqual(quarantinedExternal.blocked.map(t => t.id), ['x', 'y']);
  assert.deepEqual(quarantinedExternal.blockedBy.x, ['external-dep']);
});

test('L2 P2: duplicate task IDs and sparse needs arrays fail closed even when allowExternalDeps is true', () => {
  const dupTasks = [
    { id: 'a', needs: [] },
    { id: 'a', needs: ['q'] },
    { id: 'b', needs: ['a'] },
    { id: 'ok', needs: [] },
  ];
  const dupOut = filterRunnableTasks({ tasks: dupTasks, quarantinedIds: ['q'], allowExternalDeps: true });
  assert.deepEqual(dupOut.runnable.map(t => t.id), ['ok']);
  assert.deepEqual(dupOut.blocked.map(t => t.id), ['a', 'a', 'b']);
  assert.deepEqual(dupOut.blockedBy.a, ['invalid_task_dependency']);
  assert.deepEqual(dupOut.blockedBy.b, ['invalid_task_dependency']);

  const sparseNeeds = [];
  sparseNeeds[1] = 'ok';
  const allHoles = new Array(2);
  const sparseTasks = [
    { id: 'ok', needs: [] },
    { id: 's1', needs: sparseNeeds },
    { id: 's2', needs: allHoles },
    { id: 'dep-s1', needs: ['s1'] },
  ];
  for (const allowExternalDeps of [false, true]) {
    const out = filterRunnableTasks({ tasks: sparseTasks, quarantinedIds: [], allowExternalDeps });
    assert.deepEqual(out.runnable.map(t => t.id), ['ok'], `allowExternalDeps=${allowExternalDeps}`);
    assert.deepEqual(out.blocked.map(t => t.id), ['s1', 's2', 'dep-s1'], `allowExternalDeps=${allowExternalDeps}`);
    assert.deepEqual(out.blockedBy.s1, ['invalid_task_dependency']);
    assert.deepEqual(out.blockedBy.s2, ['invalid_task_dependency']);
    assert.deepEqual(out.blockedBy['dep-s1'], ['invalid_task_dependency']);
  }
});
