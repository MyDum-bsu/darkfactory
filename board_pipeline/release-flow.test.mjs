import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { createServer } from 'node:http';
import { answerBytes, createQuestion, signedAnswerVerifier } from './question-gate.mjs';
import { createReleasePackage, issueApproval, releaseQuestionDetails } from './release-contract.mjs';
import { promotingOperation, rollbackOperation } from './local-release.mjs';
import { advanceRelease } from './release-flow.mjs';

const now = 1000_000;
const source = { task_id: '77', epoch: 4, attempt_id: 'approval-attempt' };
const resumed = { task_id: '77', epoch: 5, attempt_id: 'release-attempt' };
const principal = 'local:user:operator';
const owner = generateKeyPairSync('ed25519');
const gateVerifier = signedAnswerVerifier({ principal, publicKey: owner.publicKey.export({ type: 'spki', format: 'pem' }) });
const previous = { sha: '1'.repeat(40), digest: '2'.repeat(64) };
const candidate = { sha: '3'.repeat(40), digest: '4'.repeat(64) };
const subjectDigest = '5'.repeat(64);
const plan = createReleasePackage({
  source,
  candidate,
  previous,
  target: 'ops-surface',
  subject_digest: subjectDigest,
  target_digest: '7'.repeat(64),
  smoke_digest: '6'.repeat(64),
});
const question = createQuestion({
  attempt: source,
  kind: 'release',
  principal,
  ttlMs: 1000,
  now,
  checkpoint: {
    sha: candidate.sha,
    turn_seq: 9,
    subject_digest: subjectDigest,
    release: releaseQuestionDetails(plan),
  },
  prompt: 'Approve the deploy train?',
  evidence: 'Sealed verification.',
});
function signed() {
  const reply = { decision: 'approve', answer: '' };
  return { ...reply, signature: sign(null, answerBytes(question, reply), owner.privateKey).toString('base64url') };
}
const answer = signed();
const approval = issueApproval({ plan, question, answer, resumed, gate: { verify: gateVerifier }, now: now + 1 });
const seal = {
  settle: 'deferred',
  task_id: source.task_id,
  epoch: source.epoch,
  attempt_id: source.attempt_id,
  evidence: { sha: candidate.sha, subject_digest: subjectDigest },
};

async function deployRunner(config) {
  const mod = await import('./deploy-runner.mjs').catch(() => null);
  assert.equal(typeof mod?.createDeployRunner, 'function', 'deploy runner factory is missing');
  return mod.createDeployRunner(config);
}

function releaseHarness({ phase = 'release_smoke', smokeOk = false, deployRunner = null, contract = {}, options = {} } = {}) {
  const promoted = { ...candidate, operation: promotingOperation(plan) };
  const restored = { ...previous, operation: rollbackOperation(plan) };
  const live = { current: { ...promoted } };
  const calls = { verify: 0, rollback: 0, promote: 0, complete: 0, block: 0 };
  const boardState = { state: 'claimed', epoch: resumed.epoch, blocked: null, result: null };
  let record = {
    releasePlan: plan,
    question,
    ownerAnswer: answer,
    taskId: source.task_id,
    epoch: resumed.epoch,
    attemptId: resumed.attempt_id,
    phase,
    releaseVerification: seal,
    releaseApproval: approval,
    intent: { kind: 'promote', operation: promoted.operation, epoch: resumed.epoch, attemptId: resumed.attempt_id },
    threadId: 'thread-release',
    contract,
  };
  const save = async patch => {
    record = patch === null ? null : { ...record, ...patch };
  };
  const visible = () => ({ phase: record.phase, reason: record.reason, record });
  const board = {
    lookup: async () => ({ ...boardState }),
    complete: async (_task, _epoch, evidence) => {
      calls.complete += 1;
      boardState.state = 'completed';
      boardState.result = evidence;
    },
    block: async (_task, _epoch, reason) => {
      calls.block += 1;
      boardState.state = 'blocked';
      boardState.blocked = { reason };
    },
  };
  const release = {
    readBack: async () => ({ ...live.current }),
    promote: async () => { calls.promote += 1; live.current = { ...promoted }; },
    rollback: async () => { calls.rollback += 1; live.current = { ...restored }; },
    verify: async (_releasePlan, expected, onGreen) => {
      calls.verify += 1;
      const ok = expected.operation === promoted.operation ? smokeOk : true;
      const proof = { ok, sha: expected.sha, digest: expected.digest, detail: ok ? undefined : 'smoke red' };
      if (ok && onGreen) await onGreen(proof);
      return proof;
    },
  };
  const gate = {
    verify: gateVerifier,
    now: () => now + 1,
    canResume: async () => true,
  };
  const run = () => advanceRelease({
    record,
    save,
    visible,
    board,
    release,
    gate,
    leaseAlive: async () => true,
    ...(deployRunner ? { deployRunner } : {}), ...options,
  });
  return { run, calls, live, release, gate, save, promoted, restored, record: () => record, boardState };
}

async function runnerPorts() {
  const tickets = [];
  const alerts = [];
  const ticketState = { status: 'open' };
  const runner = await deployRunner({
    targetMode: 'surface',
    effects: { dbSchemaMigration: false, irreversibleExternal: false },
    repairTickets: {
      create: async ticket => {
        tickets.push(ticket);
        return { id: `repair-${tickets.length}` };
      },
      status: async () => ticketState.status,
    },
    criticalAlerts: {
      notify: async receipt => {
        alerts.push(receipt);
        return { id: `alert-${alerts.length}` };
      },
    },
  });
  return { runner, tickets, alerts, ticketState };
}

test('opt-in deploy train completes a green live verification through the existing release settlement', async () => {
  const ports = await runnerPorts();
  const h = releaseHarness({ smokeOk: true, deployRunner: ports.runner });
  const out = await h.run();
  assert.equal(out.phase, 'done');
  assert.equal(h.calls.complete, 1);
  assert.equal(h.calls.rollback, 0);
  assert.equal(ports.tickets.length, 0);
  assert.equal(ports.alerts.length, 0);
  assert.equal(h.record().deployTrain.phase, 'deployed');
  assert.equal(h.boardState.result.finish, 'deployed');
  assert.equal(h.boardState.result.sha, candidate.sha);
});

test('opt-in deploy train tickets the first red smoke, deduplicates it, then rolls back on the second red', async () => {
  const ports = await runnerPorts();
  const h = releaseHarness({ smokeOk: false, deployRunner: ports.runner });

  const first = await h.run();
  assert.equal(first.phase, 'release_smoke');
  assert.equal(ports.tickets.length, 1);
  assert.equal(ports.tickets[0].failure.reason, 'smoke_red');
  assert.equal(h.calls.rollback, 0);
  assert.equal(h.calls.block, 0);
  assert.equal(first.record.deployTrain.phase, 'repair_pending');

  const waiting = await h.run();
  assert.equal(waiting.phase, 'release_smoke');
  assert.equal(ports.tickets.length, 1);
  assert.equal(h.calls.verify, 1);
  assert.equal(h.calls.rollback, 0);

  ports.ticketState.status = 'fixed';
  const rolled = await h.run();
  assert.equal(rolled.phase, 'hold');
  assert.equal(rolled.reason, 'release_rolled_back');
  assert.equal(h.calls.rollback, 1);
  assert.equal(ports.alerts.length, 1);
  assert.equal(ports.alerts[0].severity, 'critical');
  assert.equal(ports.alerts[0].rollback_status, 'confirmed');
  assert.equal(h.calls.block, 1);
  assert.equal(h.boardState.state, 'blocked');
  assert.equal(h.live.current.sha, previous.sha);
  assert.equal(h.live.current.operation, h.restored.operation);
});

test('ALWAYS_OWNER deploy policy holds before promotion even with a signed release approval', async () => {
  const ports = await runnerPorts();
  const ownerRunner = await deployRunner({
    targetMode: 'program',
    effects: { dbSchemaMigration: true, irreversibleExternal: false },
    repairTickets: {
      create: async () => 'repair-never',
      status: async () => 'open',
    },
    criticalAlerts: { notify: async () => 'alert-never' },
  });
  assert.notEqual(ownerRunner, ports.runner);
  const h = releaseHarness({ phase: 'release_ready', deployRunner: ownerRunner });
  const out = await h.run();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'deploy_owner_required');
  assert.equal(h.calls.promote, 0);
  assert.equal(h.calls.rollback, 0);
});

test('a migration label is an ALWAYS_OWNER stop even when the runner policy omits it', async () => {
  const ports = await runnerPorts();
  const h = releaseHarness({
    phase: 'release_ready',
    deployRunner: ports.runner,
    contract: { labels: { touches_migrations: true } },
  });
  const out = await h.run();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'deploy_owner_required');
  assert.equal(h.calls.promote, 0);
  assert.equal(ports.tickets.length, 0);
});

test('without the explicit runner opt-in, legacy red smoke still rolls back immediately', async () => {
  const h = releaseHarness({ smokeOk: false });
  const out = await h.run();
  assert.equal(out.phase, 'hold');
  assert.equal(out.reason, 'release_rolled_back');
  assert.equal(h.calls.rollback, 1);
  assert.equal(h.record().deployTrain, undefined);
});

async function pilotHarness({ timing = () => 100, decision = 'accept', mutateReceipt, output, policy, ports } = {}) {
  const samples = [];
  const requests = [];
  const options = { baseSha: 'a'.repeat(40), pilot: { mode: 'surface', target: plan.target, reversible: true,
    protectedBranch: false, preview_url: 'https://preview.example/test', ...policy }, pilotPorts: {
    runner: (await runnerPorts()).runner,
    observePreview: async request => {
      requests.push(request);
      const receipt = { ...request, delivered_at: now, expires_at: now + request.windowMs, channel: 'owner', message_id: 3 };
      return { receipt: mutateReceipt ? mutateReceipt(receipt) : receipt, decision: typeof decision === 'function' ? decision() : decision };
    },
    measure: async ({ sha, stage, run }) => {
      samples.push({ sha, stage, run });
      return { sha, elapsedMs: timing(sha, run, stage), outputDigest: output?.(sha) ?? subjectDigest };
    }, ...ports } };
  const h = releaseHarness({ phase: 'release_ready', smokeOk: true, options });
  return { ...h, options, samples, requests };
}

test('pilot preview needs confirmed delivery; the same open window survives restart and cannot move to another base/SHA/target', async () => {
  for (const mutateReceipt of [() => null, r => ({ ...r, sha: previous.sha }), r => ({ ...r, target: 'other' }),
    r => ({ ...r, base_sha: previous.sha }), r => ({ ...r, channel: 'unconfirmed' })]) {
    const h = await pilotHarness({ mutateReceipt });
    await h.run();
    assert.equal(h.calls.promote, 0);
  }
  let decision = null;
  const h = await pilotHarness({ decision: () => decision });
  await h.run(); await h.run();
  assert.equal(h.calls.promote, 0);
  assert.equal(h.record().previewWindow.expires_at, now + 30 * 60_000);
  assert.equal(h.requests[0].window_id, h.requests[1].window_id);
  h.options.baseSha = previous.sha;
  decision = 'accept';
  assert.equal((await h.run()).phase, 'hold');
  assert.equal(h.calls.promote, 0);
});

test('pilot timeout holds; a return recorded at the deadline goes to rework, never promotion', async () => {
  for (const decision of ['timeout', 'return']) {
    const h = await pilotHarness({ decision });
    let reworked = 0;
    h.options.rework = async () => { reworked++; return { phase: 'working' }; };
    h.gate.now = () => now + 30 * 60_000;
    const out = await h.run();
    assert.equal(out.phase, decision === 'timeout' ? 'hold' : 'working');
    assert.equal(reworked, Number(decision === 'return'));
    assert.equal(h.calls.promote, 0);
  }
});

test('pilot enrollment cannot fall back to legacy promotion for an unknown mode or missing port', async () => {
  for (const cfg of [{ policy: { mode: 'unknown' } }, { policy: { reversible: false } },
    { ports: { runner: null } }, { ports: { measure: undefined } }]) {
    const h = await pilotHarness(cfg);
    assert.equal((await h.run()).phase, 'hold');
    assert.equal(h.calls.promote, 0);
  }
});

test('pilot speed budget: one discarded warmup then five paired samples; median boundary, noise and functional parity', async () => {
  for (const [ms, status] of [[88, 'improvement'], [109, 'pass'], [110, 'regression'], [null, 'undetermined'], ['noise', 'undetermined'], ['different', 'output_mismatch']]) {
    const h = await pilotHarness({ timing: (sha, run) => run === 0 ? 400 : sha === previous.sha ? (ms === null ? null : 100)
      : ms === 'noise' ? (run === 5 ? 112 : 100) : ms === 'different' ? 80 : ms,
    output: sha => ms === 'different' && sha === candidate.sha ? 'f'.repeat(64) : subjectDigest });
    const out = await h.run();
    assert.equal(h.record().speedBudget?.pre?.status, status);
    assert.equal(h.calls.promote, Number(['pass', 'improvement'].includes(status)));
    if (h.calls.promote) {
      assert.deepEqual(h.samples.map(({ sha, run }) => [sha, run]), Array.from({ length: 6 }, (_, i) => [[previous.sha, i], [candidate.sha, i]]).flat());
    } else assert.equal(out.phase, 'hold');
  }
});

test('post-promote regression rolls back and verifies the last good SHA over loopback HTTP before blocking', async t => {
  const h = await pilotHarness({ timing: (sha, _run, stage) => sha === candidate.sha && stage === 'post' ? 110 : 100 });
  const seen = [];
  const server = createServer((_req, res) => { seen.push(h.live.current.sha); res.end(JSON.stringify(h.live.current)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  h.release.readBack = async () => (await fetch(`http://127.0.0.1:${server.address().port}`)).json();
  assert.equal((await h.run()).phase, 'release_smoke');
  assert.equal((await h.run()).reason, 'release_rolled_back');
  assert.equal(h.calls.rollback, 1);
  assert.equal(h.calls.block, 1);
  assert.equal(h.calls.complete, 0);
  assert.equal(seen[0], candidate.sha);
  assert.equal(seen.at(-1), previous.sha);
  assert.equal(h.record().speedBudget.post.status, 'regression');
});
