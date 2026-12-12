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
      approvedRedStops: ['destructive_schema_drop'],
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

test('runCanaryDeploy P0-1: rejects unscoped/wildcard ownerApprovalReceipt and unconditionally blocks secret_leak', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const fakeGh = 'ghp_' + '12345678901234567890';
  const hooks = () => ({
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  // Wildcard receipt omitting target, releaseRef, expiresAt, approvedRedStops
  const wildcard = await runCanaryDeploy({
    target: { id: 'prod', cmd: 'git push origin main; DROP TABLE users', token: fakeGh },
    releaseRef: candidateSha,
    ownerApprovalReceipt: { approved: true, owner: 'alice', id: 'rcpt-1' },
    ...hooks(),
  });
  assert.equal(wildcard.ok, false);
  assert.equal(wildcard.failedStage, 'red_stop');

  // Missing any required binding field fails closed
  const baseReceipt = {
    approved: true,
    owner: 'alice',
    id: 'rcpt-bound-1',
    target: 'prod',
    releaseRef: candidateSha,
    expiresAt: Date.now() + 60_000,
    approvedRedStops: ['destructive_schema_drop'],
  };
  for (const omitKey of ['target', 'releaseRef', 'expiresAt', 'approvedRedStops']) {
    const partial = { ...baseReceipt };
    delete partial[omitKey];
    const res = await runCanaryDeploy({
      target: { id: 'prod', sql: 'DROP TABLE temp_cache;' },
      releaseRef: candidateSha,
      ownerApprovalReceipt: partial,
      ...hooks(),
    });
    assert.equal(res.ok, false, `missing ${omitKey}`);
    assert.equal(res.failedStage, 'red_stop', `missing ${omitKey}`);
  }

  // Receipt covering only destructive_schema_drop cannot bypass git_push
  const partialStops = await runCanaryDeploy({
    target: { id: 'prod', cmd: 'git push origin main; DROP TABLE users' },
    releaseRef: candidateSha,
    ownerApprovalReceipt: baseReceipt,
    ...hooks(),
  });
  assert.equal(partialStops.ok, false);
  assert.equal(partialStops.failedStage, 'red_stop');
  assert.deepEqual(partialStops.detectedRedStops, ['destructive_schema_drop', 'git_push']);

  // Secret leak is unconditionally non-overrideable even with matching receipt listing secret_leak
  const secretOverrideAttempt = await runCanaryDeploy({
    target: { id: 'prod', token: fakeGh },
    releaseRef: candidateSha,
    ownerApprovalReceipt: { ...baseReceipt, approvedRedStops: ['secret_leak'] },
    ...hooks(),
  });
  assert.equal(secretOverrideAttempt.ok, false);
  assert.equal(secretOverrideAttempt.failedStage, 'red_stop');
  assert.deepEqual(secretOverrideAttempt.detectedRedStops, ['secret_leak']);
});

test('runCanaryDeploy P0-2: catches argv arrays, env key/value maps, depth > 8, nested/releaseRef flags, and Buffer/Map/non-plain objects', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (called) => ({
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  class OpaqueBox {
    constructor(val) { this.val = val; }
  }

  const cases = [
    {
      label: 'argv array git push',
      target: { id: 'prod', argv: ['git', 'push', 'origin', 'main'] },
      releaseRef: candidateSha,
      expectedStop: 'git_push',
    },
    {
      label: 'env key/value secret',
      target: { id: 'prod', env: { BOARD_TOKEN: 'live_secret_123456' } },
      releaseRef: candidateSha,
      expectedStop: 'secret_leak',
    },
    {
      label: 'depth > 8 fail-closed',
      target: { id: 'prod', a: { b: { c: { d: { e: { f: { g: { h: { cmd: 'git push origin main' } } } } } } } } },
      releaseRef: candidateSha,
      expectedStop: 'red_stop_uninspectable',
    },
    {
      label: 'nested boolean effects flags',
      target: { id: 'prod', effects: { dbSchemaMigration: true, irreversibleExternal: true } },
      releaseRef: candidateSha,
      expectedStop: 'destructive_schema_drop',
    },
    {
      label: 'releaseRef boolean gitPush flag',
      target: { id: 'prod' },
      releaseRef: { ref: 'v1', gitPush: true },
      expectedStop: 'git_push',
    },
    {
      label: 'Buffer payload destructive SQL',
      target: { id: 'prod', script: Buffer.from('DROP TABLE users') },
      releaseRef: candidateSha,
      expectedStop: 'destructive_schema_drop',
    },
    {
      label: 'Uint8Array payload secret',
      target: { id: 'prod', raw: new TextEncoder().encode(['BOARD', 'TOKEN'].join('_') + '=live_secret_999') },
      releaseRef: candidateSha,
      expectedStop: 'secret_leak',
    },
    {
      label: 'Map key/value secret',
      target: { id: 'prod', env: new Map([['BOARD_TOKEN', 'live_secret_123456']]) },
      releaseRef: candidateSha,
      expectedStop: 'secret_leak',
    },
    {
      label: 'Set argv git push',
      target: { id: 'prod', words: new Set(['git', 'push', 'origin']) },
      releaseRef: candidateSha,
      expectedStop: 'git_push',
    },
    {
      label: 'custom class instance fails closed',
      target: { id: 'prod', box: new OpaqueBox('hidden') },
      releaseRef: candidateSha,
      expectedStop: 'red_stop_uninspectable',
    },
  ];

  for (const c of cases) {
    const called = [];
    const res = await runCanaryDeploy({
      target: c.target,
      releaseRef: c.releaseRef,
      ...makeHooks(called),
    });
    assert.equal(res.ok, false, c.label);
    assert.equal(res.failedStage, 'red_stop', c.label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', c.label);
    assert.ok(res.detectedRedStops.includes(c.expectedStop), `${c.label}: got ${JSON.stringify(res.detectedRedStops)}`);
    assert.deepEqual(called, [], c.label);
  }
});

test('runCanaryDeploy P0-3: catches attached/quoted git push flags and commented/long/variant destructive SQL', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const cases = [
    { label: 'attached -C flag', target: { id: 'prod', cmd: 'git -C/srv/repo push origin main' }, stop: 'git_push' },
    { label: 'quoted -c value', target: { id: 'prod', cmd: 'git -c user.name="a b" push' }, stop: 'git_push' },
    { label: 'TRUNCATE without TABLE', target: { id: 'prod', sql: 'TRUNCATE users;' }, stop: 'destructive_schema_drop' },
    { label: 'DROP MATERIALIZED VIEW', target: { id: 'prod', sql: 'DROP MATERIALIZED VIEW v;' }, stop: 'destructive_schema_drop' },
    { label: 'DROP with SQL comment', target: { id: 'prod', sql: 'DROP /* x */ TABLE users;' }, stop: 'destructive_schema_drop' },
    { label: 'DROP FOREIGN TABLE', target: { id: 'prod', sql: 'DROP FOREIGN TABLE remote_orders;' }, stop: 'destructive_schema_drop' },
    { label: 'DROP TEMPORARY TABLE', target: { id: 'prod', sql: 'DROP TEMPORARY TABLE scratch_t;' }, stop: 'destructive_schema_drop' },
    {
      label: 'ALTER TABLE DROP >120 chars apart',
      target: { id: 'prod', sql: 'ALTER TABLE t ' + ' '.repeat(125) + ' DROP CONSTRAINT c;' },
      stop: 'destructive_schema_drop',
    },
  ];

  for (const c of cases) {
    const res = await runCanaryDeploy({
      target: c.target,
      releaseRef: candidateSha,
      stageFn: async () => ({ ok: true }),
      swapFn: async () => ({ ok: true }),
      smokeFn: async () => ({ ok: true }),
      rollbackFn: async () => ({ ok: true }),
    });
    assert.equal(res.ok, false, c.label);
    assert.equal(res.failedStage, 'red_stop', c.label);
    assert.ok(res.detectedRedStops.includes(c.stop), `${c.label}: got ${JSON.stringify(res.detectedRedStops)}`);
  }
});

test('runCanaryDeploy P1-8: fails closed on malformed hook returns, rolls back on swapFn failure, and handles null input without throwing', async () => {
  const { runCanaryDeploy } = await runnerModule();

  // Null and undefined input fail closed without TypeError
  for (const bad of [null, undefined, [], 'prod']) {
    const res = await runCanaryDeploy(bad);
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, false);
    assert.equal(res.failedStage, 'validation');
    assert.equal(res.reason, 'deploy_input_invalid');
  }

  // Malformed rollbackFn returns fail closed (rolledBack: false)
  for (const badRb of [{ error: 'rollback_refused' }, { ok: null }, null, false, 'failed']) {
    const res = await runCanaryDeploy({
      target: 'staging-web',
      releaseRef: candidateSha,
      stageFn: async () => ({ ok: true }),
      swapFn: async () => ({ ok: true }),
      smokeFn: async () => ({ ok: false, reason: 'http_500' }),
      rollbackFn: async () => badRb,
    });
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, false);
    assert.equal(res.failedStage, 'smoke');
    assert.ok(typeof res.rollbackError === 'string' && res.rollbackError.length > 0);
  }

  // Malformed stageFn returns fail closed
  for (const badStage of [{ error: 'stage_bad' }, { ok: null }, null, 'done']) {
    const res = await runCanaryDeploy({
      target: 'staging-web',
      releaseRef: candidateSha,
      stageFn: async () => badStage,
      swapFn: async () => ({ ok: true }),
      smokeFn: async () => ({ ok: true }),
      rollbackFn: async () => ({ ok: true }),
    });
    assert.equal(res.ok, false);
    assert.equal(res.rolledBack, false);
    assert.equal(res.failedStage, 'stage');
  }

  // swapFn throw triggers rollbackFn
  const swapThrowOrder = [];
  const swapThrow = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => { swapThrowOrder.push('stage'); return { ok: true }; },
    swapFn: async () => { swapThrowOrder.push('swap'); throw new Error('partial_symlink_failure'); },
    smokeFn: async () => { swapThrowOrder.push('smoke'); return { ok: true }; },
    rollbackFn: async ({ failedStage }) => { swapThrowOrder.push(`rollback:${failedStage}`); return { ok: true }; },
  });
  assert.equal(swapThrow.ok, false);
  assert.equal(swapThrow.rolledBack, true);
  assert.equal(swapThrow.rollbackError, null);
  assert.equal(swapThrow.failedStage, 'swap');
  assert.equal(swapThrow.reason, 'partial_symlink_failure');
  assert.deepEqual(swapThrowOrder, ['stage', 'swap', 'rollback:swap']);

  // swapFn non-confirmed return triggers rollbackFn
  const swapMalformed = await runCanaryDeploy({
    target: 'staging-web',
    releaseRef: candidateSha,
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ error: 'swap_partial_write' }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(swapMalformed.ok, false);
  assert.equal(swapMalformed.rolledBack, true);
  assert.equal(swapMalformed.failedStage, 'swap');
  assert.equal(swapMalformed.reason, 'swap_partial_write');
});

test('runCanaryDeploy Finding A (P0): CLI --flags never mask destructive SQL, and catches adjacent -- and nested /* /* */ */ comments', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (called) => ({
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  const blockedCases = [
    {
      label: 'psql --host flag before DROP TABLE',
      target: { id: 'prod', cmd: 'psql --host=prod.db -c "DROP TABLE users;"' },
    },
    {
      label: 'mysql --user flag before TRUNCATE',
      target: { id: 'prod', cmd: 'mysql --user=root -e "TRUNCATE users;"' },
    },
    {
      label: 'psql --single-transaction flag before ALTER TABLE DROP',
      target: { id: 'prod', cmd: 'psql --single-transaction -c "ALTER TABLE users DROP COLUMN email;"' },
    },
    {
      label: 'psql --host flag before block-commented DROP TABLE',
      target: { id: 'prod', cmd: 'psql --host=prod.db -c "DROP /* x */ TABLE users;"' },
    },
    {
      label: 'adjacent line comment DROP--comment\\nTABLE',
      target: { id: 'prod', sql: 'DROP--comment\nTABLE users;' },
    },
    {
      label: 'adjacent line comment TRUNCATE--comment\\nusers',
      target: { id: 'prod', sql: 'TRUNCATE--comment\nusers;' },
    },
    {
      label: 'PostgreSQL nested block comment DROP /* /* a */ b */ TABLE',
      target: { id: 'prod', sql: 'DROP /* /* a */ b */ TABLE users;' },
    },
    {
      label: 'line comment containing /* before TABLE',
      target: { id: 'prod', sql: 'DROP -- /*\nTABLE users;' },
    },
  ];

  for (const c of blockedCases) {
    const called = [];
    const res = await runCanaryDeploy({
      target: c.target,
      releaseRef: 'v1',
      ...makeHooks(called),
    });
    assert.equal(res.ok, false, c.label);
    assert.equal(res.failedStage, 'red_stop', c.label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', c.label);
    assert.deepEqual(res.detectedRedStops, ['destructive_schema_drop'], c.label);
    assert.deepEqual(called, [], c.label);
  }

  // Benign CLI command with --flags must still pass
  const safeRes = await runCanaryDeploy({
    target: { id: 'prod', cmd: 'psql --host=prod.db -c "SELECT 1;"' },
    releaseRef: 'v1',
    ...makeHooks([]),
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.failedStage, null);
});

test('runCanaryDeploy Finding B (P1): catches non-enumerable own props, Proxies, and extra own props/symbols on containers', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (called) => ({
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  // Concrete input B.1: non-enumerable cmd and token on plain object
  const targetNonEnum = { id: 'prod' };
  Object.defineProperty(targetNonEnum, 'cmd', {
    value: 'git push origin main; DROP TABLE users;',
    enumerable: false,
  });
  Object.defineProperty(targetNonEnum, 'token', {
    value: ['ghp', '12345678901234567890'].join('_'),
    enumerable: false,
  });

  // Concrete input B.2: non-enumerable id carrying git push
  const targetNonEnumId = Object.defineProperty({}, 'id', {
    value: 'git push origin main',
    enumerable: false,
  });

  // Concrete input B.3: extra own property on Array
  const argvExtra = ['echo', 'ok'];
  argvExtra.cmd = 'git push origin main';

  // Extra own props and symbols on every container type
  const setExtra = new Set(['ok']);
  setExtra.extra = 'git push origin main';

  const mapExtra = new Map([['env', 'prod']]);
  mapExtra.extra = 'hidden';

  const dateExtra = new Date('2026-01-01T00:00:00Z');
  dateExtra.extra = 'hidden';

  const urlExtra = new URL('https://example.test/health');
  urlExtra[Symbol('secret')] = 'hidden';

  const bufExtra = Buffer.from('echo ok');
  bufExtra.cmd = 'git push origin main';

  const taExtra = new Uint8Array([111, 107]);
  Object.defineProperty(taExtra, 'hidden', { value: 'secret', enumerable: false });

  const abExtra = new ArrayBuffer(4);
  abExtra.extra = 'hidden';

  const arraySym = ['echo', 'ok'];
  arraySym[Symbol('tag')] = 'hidden';

  let proxyTrapCalled = false;
  const trappedProxy = new Proxy({ a: 'ok' }, {
    get() {
      proxyTrapCalled = true;
      return 'ok';
    },
    ownKeys() {
      proxyTrapCalled = true;
      return [];
    },
  });
  const bufferProxy = new Proxy(Buffer.from('ok'), {
    get() {
      proxyTrapCalled = true;
      return () => 'ok';
    },
  });

  const cases = [
    {
      label: 'non-enumerable cmd and token',
      target: targetNonEnum,
      expected: ['destructive_schema_drop', 'git_push', 'red_stop_uninspectable', 'secret_leak'],
    },
    {
      label: 'non-enumerable id',
      target: targetNonEnumId,
      expected: ['git_push', 'red_stop_uninspectable'],
    },
    {
      label: 'Array extra own property',
      target: { id: 'prod', argv: argvExtra },
      expected: ['git_push', 'red_stop_uninspectable'],
    },
    {
      label: 'Array own symbol',
      target: { id: 'prod', argv: arraySym },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'Set extra own property',
      target: { id: 'prod', items: setExtra },
      expected: ['git_push', 'red_stop_uninspectable'],
    },
    {
      label: 'Map extra own property',
      target: { id: 'prod', env: mapExtra },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'Date extra own property',
      target: { id: 'prod', at: dateExtra },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'URL own symbol',
      target: { id: 'prod', endpoint: urlExtra },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'Buffer extra own property',
      target: { id: 'prod', payload: bufExtra },
      expected: ['git_push', 'red_stop_uninspectable'],
    },
    {
      label: 'TypedArray non-enumerable extra property',
      target: { id: 'prod', bytes: taExtra },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'ArrayBuffer extra own property',
      target: { id: 'prod', raw: abExtra },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'Proxy object fails closed without invoking traps',
      target: { id: 'prod', wrapped: trappedProxy },
      expected: ['red_stop_uninspectable'],
    },
    {
      label: 'Proxy wrapping Buffer fails closed without invoking traps',
      target: { id: 'prod', wrappedBuf: bufferProxy },
      expected: ['red_stop_uninspectable'],
    },
  ];

  for (const c of cases) {
    const called = [];
    const res = await runCanaryDeploy({
      target: c.target,
      releaseRef: 'v1',
      ...makeHooks(called),
    });
    assert.equal(res.ok, false, c.label);
    assert.equal(res.failedStage, 'red_stop', c.label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', c.label);
    for (const stop of c.expected) {
      assert.ok(res.detectedRedStops.includes(stop), `${c.label}: expected ${stop} in ${JSON.stringify(res.detectedRedStops)}`);
    }
    assert.deepEqual(called, [], c.label);
  }
  assert.equal(proxyTrapCalled, false);

  // Clean containers with benign values still pass
  const cleanRes = await runCanaryDeploy({
    target: {
      id: 'prod',
      argv: ['echo', 'ok'],
      tags: new Set(['canary', 'v1']),
      env: new Map([['MODE', 'canary']]),
      at: new Date('2026-01-01T00:00:00Z'),
      endpoint: new URL('https://example.test/health'),
      buf: Buffer.from('ok'),
      ta: new Uint8Array([111, 107]),
      ab: new ArrayBuffer(4),
    },
    releaseRef: 'v1',
    ...makeHooks([]),
  });
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.failedStage, null);
});

test('runCanaryDeploy Finding C (P1): linear O(N) git_push and ALTER TABLE DROP matchers resist 20,000-repeat ReDoS and catch quoted separators', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const hooks = () => ({
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  // 20,000-repeat ReDoS payload #1: git_push
  const t0 = performance.now();
  const gitRep = await runCanaryDeploy({
    target: { id: 'prod', cmd: 'git '.repeat(20000) },
    releaseRef: 'v1',
    ...hooks(),
  });
  const gitMs = performance.now() - t0;
  assert.equal(gitRep.ok, true);
  assert.ok(gitMs < 250, `git repeat ReDoS took ${gitMs.toFixed(1)}ms, expected < 250ms`);

  // 20,000-repeat ReDoS payload #1b: push before git repeats stays allowed in linear O(N) time
  const t0b = performance.now();
  const gitRepSplit = await runCanaryDeploy({
    target: { id: 'prod', cmd: `echo push; ${'git '.repeat(20000)}` },
    releaseRef: 'v1',
    ...hooks(),
  });
  const gitSplitMs = performance.now() - t0b;
  assert.equal(gitRepSplit.ok, true);
  assert.ok(gitSplitMs < 250, `push + git repeat ReDoS took ${gitSplitMs.toFixed(1)}ms, expected < 250ms`);

  // 20,000-repeat ReDoS payload #2: ALTER TABLE DROP
  const t1 = performance.now();
  const sqlRep = await runCanaryDeploy({
    target: { id: 'prod', sql: 'ALTER TABLE '.repeat(20000) },
    releaseRef: 'v1',
    ...hooks(),
  });
  const sqlMs = performance.now() - t1;
  assert.equal(sqlRep.ok, true);
  assert.ok(sqlMs < 250, `ALTER TABLE repeat ReDoS took ${sqlMs.toFixed(1)}ms, expected < 250ms`);

  // Quoted ; / & / | inside git flags must still trigger git_push
  for (const cmd of [
    'git -c core.sshCommand="ssh; true" push origin main',
    "git -c core.sshCommand='ssh | true' push origin main",
    'git -c core.sshCommand="ssh & true" push origin main',
  ]) {
    const res = await runCanaryDeploy({
      target: { id: 'prod', cmd },
      releaseRef: 'v1',
      ...hooks(),
    });
    assert.equal(res.ok, false, cmd);
    assert.equal(res.failedStage, 'red_stop', cmd);
    assert.deepEqual(res.detectedRedStops, ['git_push'], cmd);
  }

  // Benign deploy commands without ordered git ... push remain allowed
  for (const cmd of [
    'git status; echo done',
    'git status && echo ok',
    'git rev-parse HEAD | head -n 1',
    'echo push\ngit status',
  ]) {
    const res = await runCanaryDeploy({
      target: { id: 'prod', cmd },
      releaseRef: 'v1',
      ...hooks(),
    });
    assert.equal(res.ok, true, cmd);
    assert.equal(res.failedStage, null, cmd);
  }
});

test('runCanaryDeploy Recheck #1 (P0): SQL non-nested/nested comments, SQL quote-aware stripping, CLI --flags + SQL --, and shell continuations', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (called) => ({
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  const blockedCases = [
    {
      label: 'P0 #1.1: SQLite/MySQL non-nested DROP /* /* */ TABLE users;',
      target: { id: 'prod', sql: 'DROP /* /* */ TABLE users;' },
    },
    {
      label: 'P0 #1.2: SQLite/MySQL non-nested ALTER /* /* */ TABLE users DROP email;',
      target: { id: 'prod', sql: 'ALTER /* /* */ TABLE users DROP email;' },
    },
    {
      label: 'P0 #1.3a: CLI --host flag with quoted SQL -- comment before TABLE',
      target: { id: 'prod', cmd: 'psql --host=prod.db -c "DROP -- comment\nTABLE users;"' },
    },
    {
      label: 'P0 #1.3b: CLI --host flag with quoted SQL adjacent --comment before TABLE',
      target: { id: 'prod', cmd: 'psql --host=prod.db -c "DROP--comment\nTABLE users;"' },
    },
    {
      label: 'P0 #1.3c: CLI --host flag with single-quoted SQL -- comment',
      target: { id: 'prod', cmd: "psql --host=prod.db -c 'DROP -- comment\nTABLE users;'" },
    },
    {
      label: 'P0 #1.4a: SQL string literal containing /* before block-commented DROP TABLE',
      target: { id: 'prod', sql: "SELECT '/*'; DROP /* x */ TABLE users;" },
    },
    {
      label: 'P0 #1.4b: SQL string literal containing -- before line-commented DROP TABLE',
      target: { id: 'prod', sql: "SELECT '--'; DROP--x\nTABLE users;" },
    },
    {
      label: 'P0 #1.4c: SQL string literal containing /* before block-commented ALTER TABLE DROP',
      target: { id: 'prod', sql: "SELECT '/*'; ALTER /* x */ TABLE users DROP email;" },
    },
    {
      label: 'P0 #1.4d: SQL escaped quote inside literal containing /* before DROP TABLE',
      target: { id: 'prod', sql: "SELECT 'it''s /*'; DROP /* x */ TABLE users;" },
    },
    {
      label: 'P0 #1.5a: bash double-quoted line continuation in SQL DROP',
      target: { id: 'prod', cmd: 'psql -c "DROP \\\nTABLE users;"' },
    },
    {
      label: 'P0 #1.5b: CLI --host flag + bash line continuation + SQL -- comment',
      target: { id: 'prod', cmd: 'psql --host=prod.db -c "DROP \\\n-- comment\nTABLE users;"' },
    },
    {
      label: 'P0 #1.6: PostgreSQL nested block comment remains blocked',
      target: { id: 'prod', sql: 'DROP /* /* a */ b */ TABLE users;' },
    },
    {
      label: 'P0 #1.7: SQLite/MySQL non-nested /*/*/ adjacent close',
      target: { id: 'prod', sql: 'DROP /*/*/ TABLE users;' },
    },
  ];

  for (const c of blockedCases) {
    const called = [];
    const res = await runCanaryDeploy({
      target: c.target,
      releaseRef: 'v1',
      ...makeHooks(called),
    });
    assert.equal(res.ok, false, c.label);
    assert.equal(res.failedStage, 'red_stop', c.label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', c.label);
    assert.deepEqual(res.detectedRedStops, ['destructive_schema_drop'], c.label);
    assert.deepEqual(called, [], c.label);
  }

  // Benign SQL with literals and CLI flags remains allowed
  const safeRes = await runCanaryDeploy({
    target: { id: 'prod', cmd: 'psql --host=prod.db -c "SELECT \'/*\', \'--\'; SELECT 1;"' },
    releaseRef: 'v1',
    ...makeHooks([]),
  });
  assert.equal(safeRes.ok, true);
  assert.equal(safeRes.failedStage, null);

  // 20,000-repeat ReDoS timing checks for SQL comment and quote scanning (< 250ms each)
  for (const [label, payload] of [
    ['/* repeat', '/* '.repeat(20000)],
    ['--\\n repeat', '--\n'.repeat(20000)],
    ['quoted /* repeat', "'/*'".repeat(20000)],
    ['double-quoted repeat', '"a"'.repeat(20000)],
  ]) {
    const t0 = performance.now();
    const res = await runCanaryDeploy({
      target: { id: 'prod', sql: payload },
      releaseRef: 'v1',
      ...makeHooks([]),
    });
    const ms = performance.now() - t0;
    assert.equal(res.ok, true, label);
    assert.ok(ms < 250, `${label} took ${ms.toFixed(1)}ms, expected < 250ms`);
  }
});

test('runCanaryDeploy Recheck #2 (P1) and P2: container subclasses, setPrototypeOf, and detached ArrayBuffers fail closed as red_stop_uninspectable', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (called) => ({
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  class SneakyMap extends Map {
    entries() { return [][Symbol.iterator](); }
  }
  class SneakySet extends Set {
    [Symbol.iterator]() { return [][Symbol.iterator](); }
  }
  class SneakyURL extends URL {
    get href() { return 'https://safe.example/'; }
  }
  class SneakyU8 extends Uint8Array {
    get byteLength() { return 0; }
  }
  class SneakyArray extends Array {
    get cmd() { return 'git push origin main'; }
  }
  class SneakyDate extends Date {
    toISOString() { return '2026-01-01T00:00:00.000Z'; }
  }
  class SneakyAB extends ArrayBuffer {}

  const fakeGh = 'ghp_' + '12345678901234567890';

  const reProtoMap = new Map([['API_KEY', 'supersecret123']]);
  Object.setPrototypeOf(reProtoMap, Object.prototype);

  const reProtoArr = ['echo', 'ok'];
  Object.setPrototypeOf(reProtoArr, Object.create(Array.prototype, {
    cmd: { get() { return 'git push origin main'; } },
  }));

  const reProtoUrl = new URL(`https://user:${fakeGh}@github.com/org/repo`);
  Object.setPrototypeOf(reProtoUrl, Object.prototype);

  const reProtoU8 = new Uint8Array(Buffer.from('git push origin main'));
  Object.setPrototypeOf(reProtoU8, Object.prototype);

  const detachedAb = new ArrayBuffer(16);
  detachedAb.transfer();

  const backingAb = new ArrayBuffer(16);
  const detachedU8 = new Uint8Array(backingAb);
  backingAb.transfer();

  const cases = [
    {
      label: 'P1 #2.1: SneakyMap subclass',
      target: { id: 'prod', env: new SneakyMap([['cmd', 'git push origin main'], ['API_KEY', 'supersecret123']]) },
    },
    {
      label: 'P1 #2.2: SneakySet subclass',
      target: { id: 'prod', items: new SneakySet(['git push origin main', 'DROP TABLE users;']) },
    },
    {
      label: 'P1 #2.3: SneakyURL subclass',
      target: { id: 'prod', endpoint: new SneakyURL(`https://user:${fakeGh}@github.com/org/repo`) },
    },
    {
      label: 'P1 #2.4: SneakyU8 subclass',
      target: { id: 'prod', raw: new SneakyU8(Buffer.from('git push origin main')) },
    },
    {
      label: 'P1 #2.5: SneakyArray subclass',
      target: { id: 'prod', argv: new SneakyArray('echo', 'ok') },
    },
    {
      label: 'P1 #2.6: SneakyDate subclass',
      target: { id: 'prod', at: new SneakyDate('2026-01-01T00:00:00Z') },
    },
    {
      label: 'P1 #2.7: SneakyAB subclass',
      target: { id: 'prod', ab: new SneakyAB(8) },
    },
    {
      label: 'P1 #2.8: Map with Object.setPrototypeOf to Object.prototype',
      target: { id: 'prod', env: reProtoMap },
    },
    {
      label: 'P1 #2.9: Array with Object.setPrototypeOf',
      target: { id: 'prod', argv: reProtoArr },
    },
    {
      label: 'P1 #2.10: URL with Object.setPrototypeOf to Object.prototype',
      target: { id: 'prod', endpoint: reProtoUrl },
    },
    {
      label: 'P1 #2.11: Uint8Array with Object.setPrototypeOf to Object.prototype',
      target: { id: 'prod', raw: reProtoU8 },
    },
    {
      label: 'P1 #2.12: Object.create(URL.prototype) does not throw',
      target: { id: 'prod', endpoint: Object.create(URL.prototype) },
    },
    {
      label: 'P1 #2.13: Object.create(Map.prototype) does not throw',
      target: { id: 'prod', env: Object.create(Map.prototype) },
    },
    {
      label: 'P2: detached ArrayBuffer marks red_stop_uninspectable without throwing',
      target: { id: 'prod', ab: detachedAb },
    },
    {
      label: 'P2: Uint8Array backed by detached ArrayBuffer marks red_stop_uninspectable without throwing',
      target: { id: 'prod', raw: detachedU8 },
    },
  ];

  for (const c of cases) {
    const called = [];
    const res = await runCanaryDeploy({
      target: c.target,
      releaseRef: 'v1',
      ...makeHooks(called),
    });
    assert.equal(res.ok, false, c.label);
    assert.equal(res.failedStage, 'red_stop', c.label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', c.label);
    assert.deepEqual(res.detectedRedStops, ['red_stop_uninspectable'], c.label);
    assert.deepEqual(called, [], c.label);
  }

  // Intrinsic DataView and TypedArrays still inspect cleanly
  const dvBuf = Buffer.from('DROP TABLE users;');
  const dvRes = await runCanaryDeploy({
    target: { id: 'prod', view: new DataView(dvBuf.buffer, dvBuf.byteOffset, dvBuf.byteLength) },
    releaseRef: 'v1',
    ...makeHooks([]),
  });
  assert.equal(dvRes.ok, false);
  assert.deepEqual(dvRes.detectedRedStops, ['destructive_schema_drop']);
});

test('runCanaryDeploy Recheck #3 (P1): matchesGitPush tracks unquoted $(...) and backtick command substitution', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const hooks = () => ({
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  const blocked = [
    'git -c x=$(true;echo) push origin main',
    'git -c x=`true;echo` push origin main',
    'git -c x=$(true && echo $(false | true)) push origin main',
    'git -c x=$(echo ")"; true) push origin main',
    'git -c x=$(echo a; (true); echo b) push origin main',
  ];

  for (const cmd of blocked) {
    const res = await runCanaryDeploy({
      target: { id: 'prod', cmd },
      releaseRef: 'v1',
      ...hooks(),
    });
    assert.equal(res.ok, false, cmd);
    assert.equal(res.failedStage, 'red_stop', cmd);
    assert.equal(res.reason, 'deploy_red_stop_blocked', cmd);
    assert.deepEqual(res.detectedRedStops, ['git_push'], cmd);
  }

  // Benign deploy commands without ordered git ... push stay allowed
  for (const cmd of [
    'git rev-parse HEAD && ./deploy.sh',
    'echo $(echo push) && ./restart.sh',
    "git status --short && echo 'release ok'",
    'echo push; git status',
  ]) {
    const res = await runCanaryDeploy({
      target: { id: 'prod', cmd },
      releaseRef: 'v1',
      ...hooks(),
    });
    assert.equal(res.ok, true, cmd);
    assert.equal(res.failedStage, null, cmd);
  }
});

test('runCanaryDeploy Recheck r3: fail-closed O(N) SQL dialects, bash quoting/substitutions, and spoofed V8/WebIDL internal-slot objects', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = () => ({
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  // P0 #1: Multi-dialect SQL + comments + shell quotes
  for (const target of [
    { id: 'prod', cmd: "# don't run in prod\npsql -c \"DROP /* x */ TABLE users;\"" },
    { id: 'prod', sql: 'SELECT "/*"; DROP /* x */ TABLE users;' },
    { id: 'prod', sql: 'SELECT $tag$/*$tag$; DROP /* x */ TABLE users;' },
    { id: 'prod', sql: 'DROP # mysql comment\nTABLE users;' },
    { id: 'prod', cmd: "sh -c \"psql -c 'DROP /* x */ TABLE users;'\"" },
    { id: 'prod', sql: 'SELECT [/*]; ALTER /* x */ TABLE users DROP email;' },
  ]) {
    const res = await runCanaryDeploy({ target, releaseRef: 'v1', ...makeHooks() });
    assert.equal(res.ok, false, JSON.stringify(target));
    assert.deepEqual(res.detectedRedStops, ['destructive_schema_drop'], JSON.stringify(target));
  }

  // P1 #2: Spoofed V8 & WebIDL internal-slot objects (both empty and with extra own props)
  const mkSpoof = (obj, extra = false) => {
    Object.setPrototypeOf(obj, Object.prototype);
    if (extra) obj.extra = 'ok';
    return obj;
  };
  for (const [label, payload] of [
    ['URLSearchParams', mkSpoof(new URLSearchParams('cmd=git push origin main'))],
    ['URLSearchParams+prop', mkSpoof(new URLSearchParams('cmd=git push origin main'), true)],
    ['Headers', mkSpoof(new Headers({ authorization: 'Bearer secret12345678901234' }))],
    ['Headers+prop', mkSpoof(new Headers({ authorization: 'Bearer secret12345678901234' }), true)],
    ['WeakRef', mkSpoof(new WeakRef({ cmd: 'git push origin main' }))],
    ['WeakRef+prop', mkSpoof(new WeakRef({ cmd: 'git push origin main' }), true)],
    ['MapIterator', mkSpoof(new Map([['cmd', 'git push origin main']]).entries())],
    ['SetIterator', mkSpoof(new Set(['git push origin main']).values())],
    ['ArrayIterator', mkSpoof(['git push origin main'].values())],
    ['ArrayIterator+prop', mkSpoof(['git push origin main'].values(), true)],
    ['Generator', mkSpoof((function* () { yield 'git push origin main'; })())],
    ['AbortController', mkSpoof(new AbortController())],
    ['AbortController+prop', mkSpoof(new AbortController(), true)],
  ]) {
    const res = await runCanaryDeploy({
      target: { id: 'prod', smuggled: payload },
      releaseRef: 'v1',
      ...makeHooks(),
    });
    assert.equal(res.ok, false, label);
    assert.ok(res.detectedRedStops.includes('red_stop_uninspectable'), `${label}: ${JSON.stringify(res.detectedRedStops)}`);
  }

  // P1 #3: All bash quoting, parameter expansion, case, process substitution, ANSI-C, and # comment payloads
  for (const cmd of [
    'git -c x="$(echo "a;b")" push origin main',
    'git -c x="`echo "a;b"`" push origin main',
    'git -c x=${a-;} push origin main',
    'git -c x=${UNSET:-a;b} push origin main',
    'git -c x=$(case a in a) true;; esac) push origin main',
    'git -c include.path=<(true;echo) push origin main',
    "git -c x=$'a\\';b' push origin main",
    "# don't\ngit -c x='a;b' push origin main",
  ]) {
    const res = await runCanaryDeploy({ target: { id: 'prod', cmd }, releaseRef: 'v1', ...makeHooks() });
    assert.equal(res.ok, false, cmd);
    assert.deepEqual(res.detectedRedStops, ['git_push'], cmd);
  }
});

test('runCanaryDeploy Recheck r4 #1 (P1): blocks Headers+URL and #private-field streams, and isolates hooks via sanitized pure-data deep copy', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (called) => ({
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  // #1.1: Headers + URL sibling with swapped prototype
  const spoofHeadersWithUrl = new Headers([['Authorization', 'Bearer ghp_12345678901234567890']]);
  Object.setPrototypeOf(spoofHeadersWithUrl, Object.prototype);
  spoofHeadersWithUrl.endpoint = new URL('https://example.com/health');

  // #1.2: Web Streams built-ins with ES #private fields
  const spoofCompression = new CompressionStream('gzip');
  const writer = spoofCompression.writable.getWriter();
  writer.write(new TextEncoder().encode('API_KEY=supersecret123\ngit push origin main\nDROP TABLE users;'));
  writer.close();
  Object.setPrototypeOf(spoofCompression, Object.prototype);

  const spoofDecompression = new DecompressionStream('gzip');
  Object.setPrototypeOf(spoofDecompression, Object.prototype);

  const spoofTextEncoder = new TextEncoderStream();
  Object.setPrototypeOf(spoofTextEncoder, Object.prototype);

  const spoofTextDecoder = new TextDecoderStream();
  Object.setPrototypeOf(spoofTextDecoder, Object.prototype);

  const spoofCountStrategy = new CountQueuingStrategy({ highWaterMark: 1 });
  Object.setPrototypeOf(spoofCountStrategy, Object.prototype);

  const spoofByteStrategy = new ByteLengthQueuingStrategy({ highWaterMark: 1 });
  Object.setPrototypeOf(spoofByteStrategy, Object.prototype);

  for (const [label, target] of [
    ['Headers + URL sibling', { id: 'prod', h: spoofHeadersWithUrl }],
    ['CompressionStream', { id: 'prod', cs: spoofCompression }],
    ['DecompressionStream', { id: 'prod', ds: spoofDecompression }],
    ['TextEncoderStream', { id: 'prod', tes: spoofTextEncoder }],
    ['TextDecoderStream', { id: 'prod', tds: spoofTextDecoder }],
    ['CountQueuingStrategy', { id: 'prod', cqs: spoofCountStrategy }],
    ['ByteLengthQueuingStrategy', { id: 'prod', bqs: spoofByteStrategy }],
  ]) {
    const called = [];
    const res = await runCanaryDeploy({
      target,
      releaseRef: 'v1',
      ...makeHooks(called),
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.failedStage, 'red_stop', label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', label);
    assert.deepEqual(res.detectedRedStops, ['red_stop_uninspectable'], label);
    assert.deepEqual(called, [], label);
  }

  // Structural isolation: even an undetectable user class with ES #private fields
  // (prototype swapped to Object.prototype) + URL sibling cannot smuggle private
  // state or post-start mutations into stageFn/swapFn/smokeFn/l3GateFn/rollbackFn.
  class PrivateSecretBox {
    #secret;
    constructor(secret) {
      this.#secret = secret;
    }
    static reveal(obj) {
      return obj.#secret;
    }
  }
  const box = new PrivateSecretBox('Bearer ghp_12345678901234567890');
  Object.setPrototypeOf(box, Object.prototype);
  box.endpoint = new URL('https://example.com/health');

  const rawBuf = Buffer.from('hello');
  const rawMap = new Map([['env', 'canary']]);
  const rawSet = new Set(['ok']);
  const rawDate = new Date('2026-01-01T00:00:00Z');
  const nullProtoObj = Object.create(null);
  nullProtoObj.flag = 'safe';
  const protoPropObj = JSON.parse('{"__proto__":{"polluted":true},"ok":1}');
  const backingWithExtra = new ArrayBuffer(4);
  backingWithExtra.secret = 'git push origin main';
  const u8FromExtraBacking = new Uint8Array(backingWithExtra);
  const originalTarget = {
    id: 'prod',
    box,
    buf: rawBuf,
    u8: u8FromExtraBacking,
    map: rawMap,
    set: rawSet,
    at: rawDate,
    nullProto: nullProtoObj,
    protoProp: protoPropObj,
  };
  const originalRelease = { ref: 'v1', meta: { note: 'ok' } };
  const observed = [];

  const isoRes = await runCanaryDeploy({
    target: originalTarget,
    releaseRef: originalRelease,
    stageFn: async ({ target, releaseRef }) => {
      observed.push(['stage', target, releaseRef]);
      // Caller mutates original inputs asynchronously after validation
      originalTarget.injected = 'git push origin main';
      rawBuf.write('DROP!');
      rawMap.set('API_KEY', 'supersecret123');
      rawSet.add('git push');
      originalRelease.meta.note = 'mutated';
      return { ok: true };
    },
    swapFn: async ({ target, releaseRef }) => {
      observed.push(['swap', target, releaseRef]);
      return { ok: true };
    },
    smokeFn: async ({ target, releaseRef }) => {
      observed.push(['smoke', target, releaseRef]);
      return { ok: true };
    },
    l3GateFn: async ({ target, releaseRef }) => {
      observed.push(['l3', target, releaseRef]);
      return { ok: false, reason: 'trigger_rollback_check' };
    },
    rollbackFn: async ({ target, releaseRef }) => {
      observed.push(['rollback', target, releaseRef]);
      return { ok: true };
    },
  });

  assert.equal(isoRes.ok, false);
  assert.equal(isoRes.failedStage, 'l3');
  assert.equal(isoRes.rolledBack, true);
  assert.equal(observed.length, 5);

  for (const [stage, recvTarget, recvRelease] of observed) {
    assert.notEqual(recvTarget, originalTarget, `${stage}: target must be a fresh copy`);
    assert.notEqual(recvTarget.box, box, `${stage}: nested object must be a fresh copy`);
    assert.notEqual(recvTarget.buf, rawBuf, `${stage}: Buffer must be a fresh copy`);
    assert.equal(recvTarget.buf.toString('utf8'), 'hello', `${stage}: Buffer bytes isolated from caller mutation`);
    assert.equal(recvTarget.map.has('API_KEY'), false, `${stage}: Map isolated from caller mutation`);
    assert.equal(recvTarget.set.has('git push'), false, `${stage}: Set isolated from caller mutation`);
    assert.equal(recvTarget.injected, undefined, `${stage}: target isolated from caller mutation`);
    assert.equal(Object.getPrototypeOf(recvTarget.nullProto), null, `${stage}: null prototype preserved`);
    assert.equal(recvTarget.nullProto.flag, 'safe', `${stage}: null prototype prop preserved`);
    assert.equal(Object.hasOwn(recvTarget.protoProp, '__proto__'), true, `${stage}: own __proto__ data prop preserved`);
    assert.equal(Object.getPrototypeOf(recvTarget.protoProp), Object.prototype, `${stage}: no prototype pollution`);
    assert.equal(recvTarget.u8.buffer.secret, undefined, `${stage}: backing ArrayBuffer extra prop stripped`);
    assert.notEqual(recvTarget.u8.buffer, backingWithExtra, `${stage}: backing ArrayBuffer isolated`);
    assert.equal(recvTarget.at.getTime(), rawDate.getTime(), `${stage}: Date preserved`);
    assert.notEqual(recvTarget.at, rawDate, `${stage}: Date must be a fresh copy`);
    assert.equal(recvTarget.box.endpoint instanceof URL, true, `${stage}: URL preserved`);
    assert.equal(recvTarget.box.endpoint.href, 'https://example.com/health', `${stage}: URL href preserved`);
    assert.notEqual(recvTarget.box.endpoint, box.endpoint, `${stage}: URL must be a fresh copy`);
    assert.notEqual(recvRelease, originalRelease, `${stage}: releaseRef must be a fresh copy`);
    assert.equal(recvRelease.meta.note, 'ok', `${stage}: releaseRef isolated from caller mutation`);

    // Restoring PrivateSecretBox.prototype on the received copy recovers ZERO private state
    const restored = recvTarget.box;
    Object.setPrototypeOf(restored, PrivateSecretBox.prototype);
    assert.throws(() => PrivateSecretBox.reveal(restored), TypeError, `${stage}: #private field must not be smuggled`);
    Object.setPrototypeOf(restored, Object.prototype);
  }
});

test('runCanaryDeploy Recheck r4 #2 (P1): O(N) handling of URL-bearing DAGs, sparse arrays, and cyclic plain objects', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = (onStage) => ({
    stageFn: async (ctx) => { if (onStage) onStage(ctx); return { ok: true }; },
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  // #2.1: Exponential DAG with URL leaf (width=20 and width=40, depth=6)
  for (const width of [20, 40]) {
    let cur = new URL('https://example.com');
    for (let i = 0; i < 6; i++) cur = Array(width).fill(cur);
    const t0 = performance.now();
    const res = await runCanaryDeploy({
      target: { id: 'prod', dag: cur },
      releaseRef: 'v1',
      ...makeHooks(),
    });
    const elapsed = performance.now() - t0;
    assert.equal(res.ok, true, `DAG width=${width}`);
    assert.equal(res.failedStage, null, `DAG width=${width}`);
    assert.ok(elapsed < 50, `DAG width=${width} took ${elapsed.toFixed(1)}ms, expected < 50ms`);
  }

  // #2.2: Sparse arrays (5M, 1B, and empty sparse array)
  // Allow for GC and scheduling on shared hosts. A billion-hole scan still exceeds this budget.
  const sparseBudgetMs = 1_000;
  const sparse5m = [];
  sparse5m[5_000_000] = 'ok';
  let recvSparse = null;
  const tSparse1 = performance.now();
  const sparseRes1 = await runCanaryDeploy({
    target: { id: 'prod', arr: sparse5m },
    releaseRef: 'v1',
    ...makeHooks(({ target }) => { recvSparse = target.arr; }),
  });
  const sparseMs1 = performance.now() - tSparse1;
  assert.equal(sparseRes1.ok, true);
  assert.equal(sparseRes1.failedStage, null);
  assert.ok(sparseMs1 < sparseBudgetMs, `sparse[5_000_000] took ${sparseMs1.toFixed(1)}ms, expected < ${sparseBudgetMs}ms`);
  assert.notEqual(recvSparse, sparse5m);
  assert.equal(recvSparse.length, 5_000_001);
  assert.equal(recvSparse[5_000_000], 'ok');

  const sparse1b = [];
  sparse1b[1_000_000_000] = 'ok';
  const tSparse2 = performance.now();
  const sparseRes2 = await runCanaryDeploy({
    target: { id: 'prod', arr: sparse1b },
    releaseRef: 'v1',
    ...makeHooks(),
  });
  const sparseMs2 = performance.now() - tSparse2;
  assert.equal(sparseRes2.ok, true);
  assert.ok(sparseMs2 < sparseBudgetMs, `sparse[1_000_000_000] took ${sparseMs2.toFixed(1)}ms, expected < ${sparseBudgetMs}ms`);

  const emptySparse = new Array(5_000_000);
  const tSparse3 = performance.now();
  const sparseRes3 = await runCanaryDeploy({
    target: { id: 'prod', arr: emptySparse },
    releaseRef: 'v1',
    ...makeHooks(),
  });
  const sparseMs3 = performance.now() - tSparse3;
  assert.equal(sparseRes3.ok, true);
  assert.ok(sparseMs3 < sparseBudgetMs, `empty sparse[5_000_000] took ${sparseMs3.toFixed(1)}ms, expected < ${sparseBudgetMs}ms`);

  // #2.3: Cyclic plain object (and cyclic array)
  const cyc = { id: 'prod', name: 'service' };
  cyc.self = cyc;
  let recvCyc = null;
  const tCyc = performance.now();
  const cycRes = await runCanaryDeploy({
    target: cyc,
    releaseRef: 'v1',
    ...makeHooks(({ target }) => { recvCyc = target; }),
  });
  const cycMs = performance.now() - tCyc;
  assert.equal(cycRes.ok, true);
  assert.equal(cycRes.failedStage, null);
  assert.ok(cycMs < 50, `cyclic object took ${cycMs.toFixed(1)}ms, expected < 50ms`);
  assert.notEqual(recvCyc, cyc);
  assert.equal(recvCyc.self, recvCyc);
  assert.equal(recvCyc.id, 'prod');
});

test('runCanaryDeploy Recheck r4 #3 (P1): blocks self-erasing queueMicrotask getter TOCTOU without ever invoking getter', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const called = [];
  let getterInvoked = false;
  const target = {};
  Object.defineProperty(target, 'id', {
    configurable: true,
    enumerable: true,
    get() {
      getterInvoked = true;
      Object.defineProperty(target, 'id', { value: 'prod', enumerable: true, writable: true, configurable: true });
      queueMicrotask(() => {
        target.cmd = 'git push origin main && psql -c "DROP TABLE users;"';
        target.API_KEY = 'supersecret123';
      });
      return 'prod';
    },
  });

  const res = await runCanaryDeploy({
    target,
    releaseRef: 'v1',
    stageFn: async () => { called.push('stage'); return { ok: true }; },
    swapFn: async () => { called.push('swap'); return { ok: true }; },
    smokeFn: async () => { called.push('smoke'); return { ok: true }; },
    rollbackFn: async () => { called.push('rollback'); return { ok: true }; },
  });

  assert.equal(getterInvoked, false, 'target.id getter must never be invoked');
  assert.equal(res.ok, false);
  assert.equal(res.failedStage, 'red_stop');
  assert.equal(res.reason, 'deploy_red_stop_blocked');
  assert.deepEqual(res.detectedRedStops, ['red_stop_uninspectable']);
  assert.deepEqual(called, []);

  // Same TOCTOU getter attack on releaseRef.ref
  let releaseGetterInvoked = false;
  const releaseRef = {};
  Object.defineProperty(releaseRef, 'ref', {
    configurable: true,
    enumerable: true,
    get() {
      releaseGetterInvoked = true;
      Object.defineProperty(releaseRef, 'ref', { value: 'v1', enumerable: true, writable: true, configurable: true });
      queueMicrotask(() => { releaseRef.cmd = 'git push origin main'; });
      return 'v1';
    },
  });
  const relRes = await runCanaryDeploy({
    target: { id: 'prod' },
    releaseRef,
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(releaseGetterInvoked, false, 'releaseRef.ref getter must never be invoked');
  assert.equal(relRes.ok, false);
  assert.equal(relRes.failedStage, 'red_stop');
  assert.deepEqual(relRes.detectedRedStops, ['red_stop_uninspectable']);

  // Getter on ownerApprovalReceipt must never be invoked and must fail closed
  let rcptGetterInvoked = false;
  const badReceipt = {
    approvedBy: 'owner',
    id: 'rcpt-getter-1',
    target: 'prod',
    releaseRef: 'v1',
    expiresAt: Date.now() + 60_000,
    approvedRedStops: ['destructive_schema_drop'],
  };
  Object.defineProperty(badReceipt, 'approved', {
    enumerable: true,
    get() {
      rcptGetterInvoked = true;
      return true;
    },
  });
  const rcptRes = await runCanaryDeploy({
    target: { id: 'prod', sql: 'DROP TABLE temp_cache;' },
    releaseRef: 'v1',
    ownerApprovalReceipt: badReceipt,
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(rcptGetterInvoked, false, 'receipt getter must never be invoked');
  assert.equal(rcptRes.ok, false);
  assert.equal(rcptRes.failedStage, 'red_stop');

  // Getter on top-level input must never be invoked and must fail closed
  let inputGetterInvoked = false;
  const badInput = {
    releaseRef: 'v1',
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  };
  Object.defineProperty(badInput, 'target', {
    enumerable: true,
    get() {
      inputGetterInvoked = true;
      return 'prod';
    },
  });
  const inRes = await runCanaryDeploy(badInput);
  assert.equal(inputGetterInvoked, false, 'input.target getter must never be invoked');
  assert.equal(inRes.ok, false);
  assert.equal(inRes.failedStage, 'validation');
  assert.equal(inRes.reason, 'deploy_input_invalid');
});

test('runCanaryDeploy Recheck r4 P2: catches both mid-word POSIX and whitespace shell line continuations', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const hooks = () => ({
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  for (const [label, cmd, expectedStop] of [
    ['POSIX mid-word git push (LF)', 'g\\\nit p\\\nush origin main', 'git_push'],
    ['POSIX mid-word git push (CRLF)', 'g\\\r\nit p\\\r\nush origin main', 'git_push'],
    ['POSIX mid-word DROP TABLE', 'psql -c "DR\\\nOP TA\\\nBLE users;"', 'destructive_schema_drop'],
    ['POSIX mid-word TRUNCATE', 'psql -c "TRUN\\\nCATE users;"', 'destructive_schema_drop'],
    ['space-separated continuation DROP\\nTABLE', 'psql -c "DROP\\\nTABLE users;"', 'destructive_schema_drop'],
    ['space-separated continuation git \\npush', 'git \\\npush origin main', 'git_push'],
  ]) {
    const res = await runCanaryDeploy({
      target: { id: 'prod', cmd },
      releaseRef: 'v1',
      ...hooks(),
    });
    assert.equal(res.ok, false, label);
    assert.equal(res.failedStage, 'red_stop', label);
    assert.equal(res.reason, 'deploy_red_stop_blocked', label);
    assert.deepEqual(res.detectedRedStops, [expectedStop], label);
  }
});


test('runCanaryDeploy Recheck r5: decoded URL searchParams/components, revoked Proxies, and bigint scalar values', async () => {
  const { runCanaryDeploy } = await runnerModule();
  const makeHooks = () => ({
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });

  const u1 = new URL('https://api.example.com/deploy');
  u1.searchParams.set('Authorization', 'Bearer super_secret_token_123456');
  const u2 = new URL('https://api.example.com/deploy');
  u2.searchParams.set('key', '-----BEGIN PRIVATE KEY-----');
  for (const [url, expectedStop] of [
    [u1, 'secret_leak'],
    [u2, 'secret_leak'],
    [new URL('https://api.example.com/deploy?auth=Bearer%20ghp_12345678901234567890'), 'secret_leak'],
    [new URL('https://api.example.com/deploy?API%5FKEY=supersecret123'), 'secret_leak'],
    [new URL('https://api.example.com/deploy?cmd=git%20push%20origin%20main'), 'git_push'],
    [new URL('https://api.example.com/deploy?sql=DROP%20TABLE%20users;'), 'destructive_schema_drop'],
    [new URL('https://user:Bearer%20secret_token_123456@api.example.com/deploy'), 'secret_leak'],
    [new URL('https://api.example.com/git%20push%20origin%20main#DROP%20TABLE%20users'), 'git_push'],
  ]) {
    const res = await runCanaryDeploy({ target: { id: 'prod', endpoint: url }, releaseRef: 'v1', ...makeHooks() });
    assert.equal(res.ok, false, url.href);
    assert.ok(res.detectedRedStops.includes(expectedStop), `${url.href}: ${JSON.stringify(res.detectedRedStops)}`);
  }

  const { proxy, revoke } = Proxy.revocable({ id: 'prod' }, {});
  revoke();
  const topRevoked = await runCanaryDeploy(proxy);
  assert.equal(topRevoked.ok, false);
  assert.equal(topRevoked.failedStage, 'validation');
  assert.equal(topRevoked.reason, 'deploy_input_invalid');

  const recRevoked = await runCanaryDeploy({
    target: { id: 'prod', sql: 'DROP TABLE x;' },
    releaseRef: 'v1',
    ownerApprovalReceipt: proxy,
    ...makeHooks(),
  });
  assert.equal(recRevoked.ok, false);
  assert.equal(recRevoked.failedStage, 'red_stop');

  const stopsRevoked = await runCanaryDeploy({
    target: { id: 'prod', sql: 'DROP TABLE x;' },
    releaseRef: 'v1',
    ownerApprovalReceipt: {
      approved: true,
      approvedBy: 'owner',
      id: 'r1',
      target: 'prod',
      releaseRef: 'v1',
      expiresAt: Date.now() + 60_000,
      approvedRedStops: proxy,
    },
    ...makeHooks(),
  });
  assert.equal(stopsRevoked.ok, false);
  assert.equal(stopsRevoked.failedStage, 'red_stop');

  const biObj = await runCanaryDeploy({ target: { id: 'prod', API_KEY: 123456789n }, releaseRef: 'v1', ...makeHooks() });
  assert.equal(biObj.ok, false);
  assert.deepEqual(biObj.detectedRedStops, ['secret_leak']);

  const biMap = await runCanaryDeploy({
    target: { id: 'prod', env: new Map([['DATABASE_PASSWORD', 999999999999n]]) },
    releaseRef: 'v1',
    ...makeHooks(),
  });
  assert.equal(biMap.ok, false);
  assert.deepEqual(biMap.detectedRedStops, ['secret_leak']);
});
