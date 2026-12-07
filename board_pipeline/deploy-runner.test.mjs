import assert from 'node:assert/strict';
import test from 'node:test';

const sha = ch => ch.repeat(40);
const digest = ch => ch.repeat(64);
const candidateSha = sha('3');
const previousSha = sha('1');
const independentSha = sha('9');
const subjectDigest = digest('5');

async function runnerModule() {
  const mod = await import('./deploy-runner.mjs').catch(() => null);
  assert.equal(typeof mod?.createDeployRunner, 'function', 'deploy runner factory is missing');
  return mod;
}

function deployment(mode = 'surface') {
  return {
    schema: 'darkfactory.deploy-train.v1',
    target: { mode, id: 'ops-surface' },
    candidate_sha: candidateSha,
    previous_live_sha: previousSha,
    green_stamp: {
      schema: 'darkfactory.green-stamp.v1',
      sha: candidateSha,
      subject_digest: subjectDigest,
    },
  };
}

async function fixture({ mode = 'surface', effects = { dbSchemaMigration: false, irreversibleExternal: false } } = {}) {
  const { createDeployRunner } = await runnerModule();
  const calls = [];
  const fixtureState = {
    liveSha: candidateSha,
    verifyOk: true,
    verifyDetail: null,
    ticketStatus: 'open',
    rollbackWorks: true,
    storedState: null,
  };
  const port = {
    async readLiveSha() {
      calls.push(['readLiveSha']);
      return fixtureState.liveSha;
    },
    async verify(_plan, onVerified) {
      calls.push(['verify']);
      const proof = { ok: fixtureState.verifyOk, sha: candidateSha, digest: digest('4') };
      if (fixtureState.verifyDetail !== null) proof.detail = fixtureState.verifyDetail;
      if (proof.ok && onVerified) await onVerified(proof);
      return proof;
    },
    async rollback() {
      calls.push(['rollback']);
      if (fixtureState.rollbackWorks) fixtureState.liveSha = previousSha;
    },
  };
  const repairTickets = {
    async create(ticket) {
      calls.push(['ticket.create', ticket]);
      return { id: 'repair-1' };
    },
    async status(ticket) {
      calls.push(['ticket.status', ticket]);
      return fixtureState.ticketStatus;
    },
  };
  const criticalAlerts = {
    async notify(receipt) {
      calls.push(['alert.critical', receipt]);
      return { id: 'alert-1' };
    },
  };
  const runner = createDeployRunner({ targetMode: mode, effects, repairTickets, criticalAlerts });
  async function run({ state = fixtureState.storedState, plan = deployment(mode), onVerified } = {}) {
    return runner.run({
      deployment: plan,
      state,
      port,
      persist: async next => { fixtureState.storedState = structuredClone(next); },
      ...(onVerified ? { onVerified } : {}),
    });
  }
  return { runner, fixtureState, calls, run };
}

test('declarative program, executor and surface targets verify the exact live SHA and complete green', async () => {
  for (const mode of ['program', 'executor', 'surface']) {
    const f = await fixture({ mode });
    let completed = null;
    const out = await f.run({ onVerified: proof => { completed = proof; } });
    assert.equal(out.status, 'deployed');
    assert.equal(out.state.phase, 'deployed');
    assert.equal(out.state.failure_count, 0);
    assert.deepEqual(completed, out.proof);
    assert.deepEqual(f.calls.map(call => call[0]), ['readLiveSha', 'verify']);
  }
});

test('ALWAYS_OWNER stops migrations and irreversible external effects before any observation or write', async () => {
  for (const effects of [
    { dbSchemaMigration: true, irreversibleExternal: false },
    { dbSchemaMigration: false, irreversibleExternal: true },
    { dbSchemaMigration: true, irreversibleExternal: true },
  ]) {
    const f = await fixture({ effects });
    const out = await f.run();
    assert.equal(out.status, 'owner_required');
    assert.equal(out.owner_gate, 'ALWAYS_OWNER');
    assert.equal(out.receipt.owner_gate, 'ALWAYS_OWNER');
    assert.equal(out.receipt.target.mode, 'surface');
    assert.deepEqual(f.calls, []);
  }
});

test('first deterministic live failure files one bounded repair ticket and waits without rollback', async () => {
  const f = await fixture();
  f.fixtureState.liveSha = previousSha;
  const first = await f.run();
  assert.equal(first.status, 'repair_pending');
  assert.equal(first.state.failure_count, 1);
  assert.equal(first.state.phase, 'repair_pending');
  assert.equal(first.ticket.id, 'repair-1');
  assert.equal(first.ticket.failure.reason, 'live_sha_mismatch');
  assert.equal(first.ticket.failure.live_sha, previousSha);
  assert.equal(f.calls.filter(call => call[0] === 'ticket.create').length, 1);
  assert.equal(f.calls.some(call => call[0] === 'rollback'), false);
  assert.equal(f.calls.some(call => call[0] === 'alert.critical'), false);

  const waiting = await f.run();
  assert.equal(waiting.status, 'repair_waiting');
  assert.equal(f.calls.filter(call => call[0] === 'ticket.create').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'ticket.status').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'verify').length, 0);
});

test('a fixed ticket is retried once; a second deterministic red triggers instant rollback and critical receipt', async () => {
  const f = await fixture();
  f.fixtureState.liveSha = previousSha;
  await f.run();
  f.fixtureState.ticketStatus = 'fixed';
  f.fixtureState.liveSha = candidateSha;
  f.fixtureState.verifyOk = false;
  f.fixtureState.verifyDetail = 'health endpoint red';
  const out = await f.run();
  assert.equal(out.status, 'rolled_back');
  assert.equal(out.state.phase, 'rolled_back');
  assert.equal(out.state.failure_count, 2);
  assert.equal(out.alert.schema, 'darkfactory.deploy-critical-alert.v1');
  assert.equal(out.alert.severity, 'critical');
  assert.equal(out.alert.rollback_status, 'confirmed');
  assert.equal(out.alert.previous_live_sha, previousSha);
  assert.equal(out.alert.failure.detail, 'health endpoint red');
  assert.equal(out.alert.alert_id, 'alert-1');
  assert.equal(f.fixtureState.liveSha, previousSha);
  assert.equal(f.calls.filter(call => call[0] === 'rollback').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'alert.critical').length, 1);

  const terminal = await f.run();
  assert.equal(terminal.status, 'rolled_back');
  assert.equal(f.calls.filter(call => call[0] === 'rollback').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'alert.critical').length, 1);
});

test('rollback never overwrites independent live drift but still raises the critical alert', async () => {
  const f = await fixture();
  f.fixtureState.liveSha = previousSha;
  await f.run();
  f.fixtureState.ticketStatus = 'fixed';
  f.fixtureState.liveSha = independentSha;
  await assert.rejects(f.run(), { code: 'deploy_rollback_live_drift' });
  assert.equal(f.calls.some(call => call[0] === 'rollback'), false);
  const alerts = f.calls.filter(call => call[0] === 'alert.critical');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0][1].rollback_status, 'refused_live_drift');
  assert.equal(alerts[0][1].failure.live_sha, independentSha);
});

test('interrupted ticket and rollback intents reconcile by deterministic keys without duplicate effects', async () => {
  const f = await fixture();
  f.fixtureState.liveSha = previousSha;
  const first = await f.run();
  const ticketKey = first.ticket.key;
  const ticketing = { ...first.state, phase: 'repair_ticketing', repair_ticket: { key: ticketKey, id: null } };
  const retry = await f.run({ state: ticketing });
  assert.equal(retry.status, 'repair_pending');
  assert.equal(retry.ticket.key, ticketKey);
  assert.equal(f.calls.filter(call => call[0] === 'ticket.create').length, 2);
  assert.equal(f.calls.at(-1)[1].key, ticketKey);

  f.fixtureState.ticketStatus = 'fixed';
  f.fixtureState.verifyOk = false;
  const rolled = await f.run();
  const alertKey = rolled.alert.key;
  const rolling = { ...rolled.state, phase: 'rolling_back', critical_alert: null };
  f.calls.length = 0;
  const repeated = await f.run({ state: rolling });
  assert.equal(repeated.status, 'rolled_back');
  assert.equal(repeated.alert.key, alertKey);
  assert.equal(f.calls.filter(call => call[0] === 'rollback').length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'alert.critical').length, 1);
});

test('malformed targets, green stamps, state and adapter answers fail closed with typed errors', async () => {
  const { createDeployRunner } = await runnerModule();
  const ports = {
    repairTickets: { create: async () => 'ticket-1', status: async () => 'open' },
    criticalAlerts: { notify: async () => 'alert-1' },
  };
  assert.throws(() => createDeployRunner({ targetMode: 'database', effects: { dbSchemaMigration: false, irreversibleExternal: false }, ...ports }),
    { code: 'deploy_config_invalid' });
  assert.throws(() => createDeployRunner({ targetMode: 'surface', effects: { dbSchemaMigration: false }, ...ports }),
    { code: 'deploy_config_invalid' });

  const f = await fixture();
  for (const mutate of [
    plan => { plan.target.mode = 'database'; },
    plan => { plan.green_stamp.sha = previousSha; },
    plan => { plan.candidate_sha = plan.previous_live_sha; },
    plan => { plan.extra = true; },
  ]) {
    const bad = deployment();
    mutate(bad);
    await assert.rejects(f.run({ plan: bad }), { code: 'deploy_plan_invalid' });
  }
  await assert.rejects(f.run({ state: { schema: 'darkfactory.deploy-state.v1' } }), { code: 'deploy_state_invalid' });
  await assert.rejects(f.run({ plan: deployment('program') }), { code: 'deploy_plan_invalid' });

  f.fixtureState.ticketStatus = 'sometimes';
  f.fixtureState.liveSha = previousSha;
  await f.run();
  await assert.rejects(f.run(), { code: 'deploy_repair_ticket_status_invalid' });
});

test('runCanaryDeploy executes stage -> swap -> smoke -> optional l3Gate in strict order', async () => {
  const { runCanaryDeploy, DEPLOY_TARGET_MODES, ALWAYS_OWNER, createDeployRunner, isDeployRunner } = await runnerModule();
  assert.equal(typeof runCanaryDeploy, 'function');
  assert.deepEqual(DEPLOY_TARGET_MODES, ['program', 'executor', 'surface']);
  assert.equal(ALWAYS_OWNER, 'ALWAYS_OWNER');
  assert.equal(typeof createDeployRunner, 'function');
  assert.equal(typeof isDeployRunner, 'function');

  const order = [];
  const res = await runCanaryDeploy({
    target: { id: 'staging-web', command: 'systemctl reload staging-web' },
    releaseRef: candidateSha,
    stageFn: async () => { order.push('stage'); return { ok: true, artifact: 'a1' }; },
    swapFn: async () => { order.push('swap'); return { ok: true }; },
    smokeFn: async () => { order.push('smoke'); return { ok: true }; },
    l3GateFn: async () => { order.push('l3'); return { ok: true }; },
    rollbackFn: async () => { order.push('rollback'); return { ok: true }; },
  });

  assert.equal(res.ok, true);
  assert.equal(res.rolledBack, false);
  assert.equal(res.rollbackError, null);
  assert.equal(res.failedStage, null);
  assert.equal(res.reason, null);
  assert.deepEqual(order, ['stage', 'swap', 'smoke', 'l3']);

  const orderNoL3 = [];
  const resNoL3 = await runCanaryDeploy({
    target: 'staging-api',
    releaseRef: 'v1.2.3',
    stageFn: async () => { orderNoL3.push('stage'); },
    swapFn: async () => { orderNoL3.push('swap'); },
    smokeFn: async () => { orderNoL3.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { orderNoL3.push('rollback'); },
  });
  assert.equal(resNoL3.ok, true);
  assert.deepEqual(orderNoL3, ['stage', 'swap', 'smoke']);
});

test('runCanaryDeploy blocks red-stop actions without valid ownerApprovalReceipt before any stage runs', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const fakeGh = 'ghp_' + 'a'.repeat(24);
  const fakePriv = '-----BEGIN ' + 'PRIVATE KEY-----';
  const fakeSk = 'sk-' + 'z'.repeat(24);

  const redTargets = [
    { id: 'repo-push', command: 'git push origin main' },
    { id: 'repo-push-flag', command: 'git -C /repo push --force' },
    { id: 'secret-gh', env: { token: fakeGh } },
    { id: 'secret-key', payload: fakePriv },
    { id: 'secret-api', env: { key: fakeSk } },
    { id: 'schema-drop', sql: 'DROP TABLE users;' },
    { id: 'schema-alter', sql: 'ALTER TABLE orders DROP COLUMN legacy_id;' },
    { id: 'schema-truncate', sql: 'TRUNCATE TABLE sessions;' },
  ];

  for (const target of redTargets) {
    const called = [];
    const res = await runCanaryDeploy({
      target,
      releaseRef: candidateSha,
      stageFn: async () => { called.push('stage'); },
      swapFn: async () => { called.push('swap'); },
      smokeFn: async () => { called.push('smoke'); return { ok: true }; },
      rollbackFn: async () => { called.push('rollback'); },
    });
    assert.equal(res.ok, false, target.id);
    assert.equal(res.rolledBack, false, target.id);
    assert.equal(res.failedStage, 'red_stop', target.id);
    assert.equal(res.reason, 'deploy_red_stop_blocked', target.id);
    assert.deepEqual(called, [], target.id);
  }

  // Invalid / mismatched / expired owner receipts are also rejected fail-closed.
  for (const badReceipt of [
    {},
    { approved: false, approvedBy: 'owner', id: 'rcpt-1' },
    { approved: true, approvedBy: '', id: 'rcpt-1' },
    { approved: true, approvedBy: 'owner', id: 'rcpt-1', releaseRef: previousSha },
    { approved: true, approvedBy: 'owner', id: 'rcpt-1', expiresAt: '2000-01-01T00:00:00Z' },
  ]) {
    const blocked = await runCanaryDeploy({
      target: { id: 'schema-drop', sql: 'DROP TABLE temp_cache;' },
      releaseRef: candidateSha,
      ownerApprovalReceipt: badReceipt,
      stageFn: async () => ({ ok: true }),
      swapFn: async () => ({ ok: true }),
      smokeFn: async () => ({ ok: true }),
      rollbackFn: async () => ({ ok: true }),
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.failedStage, 'red_stop');
    assert.equal(blocked.reason, 'deploy_red_stop_blocked');
  }

  // Valid matching ownerApprovalReceipt unblocks red-stop action.
  const order = [];
  const approved = await runCanaryDeploy({
    target: { id: 'schema-drop', sql: 'DROP TABLE temp_cache;' },
    releaseRef: candidateSha,
    ownerApprovalReceipt: {
      id: 'rcpt-owner-1',
      approved: true,
      approvedBy: 'owner:dmitry',
      target: 'schema-drop',
      releaseRef: candidateSha,
      expiresAt: Date.now() + 60_000,
    },
    stageFn: async () => { order.push('stage'); return { ok: true }; },
    swapFn: async () => { order.push('swap'); return { ok: true }; },
    smokeFn: async () => { order.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { order.push('rollback'); return { ok: true }; },
  });
  assert.equal(approved.ok, true);
  assert.deepEqual(order, ['stage', 'swap', 'smoke']);
});

test('runCanaryDeploy triggers immediate rollback on smokeFn or l3GateFn failure or throw', async () => {
  const { runCanaryDeploy } = await runnerModule();

  // smokeFn returns { ok: false }
  const smokeFailOrder = [];
  const smokeFail = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => { smokeFailOrder.push('stage'); },
    swapFn: async () => { smokeFailOrder.push('swap'); },
    smokeFn: async () => { smokeFailOrder.push('smoke'); return { ok: false, reason: 'http_500' }; },
    l3GateFn: async () => { smokeFailOrder.push('l3'); return { ok: true }; },
    rollbackFn: async () => { smokeFailOrder.push('rollback'); return { ok: true }; },
  });
  assert.equal(smokeFail.ok, false);
  assert.equal(smokeFail.rolledBack, true);
  assert.equal(smokeFail.rollbackError, null);
  assert.equal(smokeFail.failedStage, 'smoke');
  assert.equal(smokeFail.reason, 'http_500');
  assert.deepEqual(smokeFailOrder, ['stage', 'swap', 'smoke', 'rollback']);

  // smokeFn throws
  const smokeThrow = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => { throw new Error('smoke_connection_refused'); },
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(smokeThrow.ok, false);
  assert.equal(smokeThrow.rolledBack, true);
  assert.equal(smokeThrow.rollbackError, null);
  assert.equal(smokeThrow.failedStage, 'smoke');
  assert.equal(smokeThrow.reason, 'smoke_connection_refused');

  // l3GateFn fails
  const l3FailOrder = [];
  const l3Fail = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => { l3FailOrder.push('stage'); },
    swapFn: async () => { l3FailOrder.push('swap'); },
    smokeFn: async () => { l3FailOrder.push('smoke'); return { ok: true }; },
    l3GateFn: async () => { l3FailOrder.push('l3'); return { ok: false, reason: 'l3_console_error' }; },
    rollbackFn: async () => { l3FailOrder.push('rollback'); },
  });
  assert.equal(l3Fail.ok, false);
  assert.equal(l3Fail.rolledBack, true);
  assert.equal(l3Fail.rollbackError, null);
  assert.equal(l3Fail.failedStage, 'l3');
  assert.equal(l3Fail.reason, 'l3_console_error');
  assert.deepEqual(l3FailOrder, ['stage', 'swap', 'smoke', 'l3', 'rollback']);

  // rollbackFn throws: report rollbackError and rolledBack: false
  const rollbackBoom = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    l3GateFn: async () => { throw new Error('l3_runner_failed'); },
    rollbackFn: async () => { throw new Error('rollback_symlink_locked'); },
  });
  assert.equal(rollbackBoom.ok, false);
  assert.equal(rollbackBoom.rolledBack, false);
  assert.equal(rollbackBoom.rollbackError, 'rollback_symlink_locked');
  assert.equal(rollbackBoom.failedStage, 'l3');
  assert.equal(rollbackBoom.reason, 'l3_runner_failed');
});

test('runCanaryDeploy stops without rollback on stageFn/swapFn failure and fails closed on invalid input', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const stageCalls = [];
  const stageFail = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => { stageCalls.push('stage'); throw new Error('build_failed'); },
    swapFn: async () => { stageCalls.push('swap'); },
    smokeFn: async () => { stageCalls.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { stageCalls.push('rollback'); },
  });
  assert.equal(stageFail.ok, false);
  assert.equal(stageFail.rolledBack, false);
  assert.equal(stageFail.failedStage, 'stage');
  assert.equal(stageFail.reason, 'build_failed');
  assert.deepEqual(stageCalls, ['stage']);

  const badInput = await runCanaryDeploy({ target: '', releaseRef: candidateSha });
  assert.equal(badInput.ok, false);
  assert.equal(badInput.rolledBack, false);
  assert.equal(badInput.reason, 'deploy_input_invalid');
});
