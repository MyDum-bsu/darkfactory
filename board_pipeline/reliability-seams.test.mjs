import assert from 'node:assert/strict';
import test from 'node:test';
import { advance, classifyFailureAction } from './controller.mjs';
import { createDispatcher, filterRunnableTasks, shouldQuarantineTask } from './dispatcher.mjs';
import { memoryBoard } from './board-test-fixture.mjs';
import { nativeBoardPort } from './native-board.mjs';
import { analyzeDiff } from './tamper-gate.mjs';
import { evaluateL3VisualGate } from './l3-visual-gate.mjs';
import { runCanaryDeploy } from './deploy-runner.mjs';
import {
  collectErrorSignatures,
  normalizeErrorSignature,
  rankFrictionToGuardCandidates,
} from '../ops/df-error-watchdog.mjs';
import { weeklyAudit } from '../ops/df-weekly-audit.mjs';
import { evaluateLeadLiveness, planLeadRecovery } from '../ops/herdr/lead-liveness.mjs';
import { evaluateOntologyHealth, runOntologyHealthGate } from '../ops/docs-fresh.mjs';

const BASE_SHA = 'a'.repeat(40);

async function makeControllerHarness({ preflightConfig, preflight, eventBus } = {}) {
  const handle = memoryBoard();
  await handle.createChannel('seams');
  const { task } = await handle.tasks.create('seams', { text: 'Reliability seam task', noSync: true });
  const route = {
    taskId: task.id,
    base: BASE_SHA,
    policyVersion: 'rel-seam-1',
    checkProfile: 'fixture',
    worktree: '/synthetic/seam-slot',
    finish: 'verified',
  };
  let stored;
  const spawned = [];
  const board = nativeBoardPort(handle, { channel: 'seams', lease: 30 });
  const state = {
    load: async () => structuredClone(stored),
    save: async value => { stored = structuredClone(value); },
  };
  const tick = () => advance({
    route,
    state,
    board,
    authorize: async () => true,
    eventBus,
    preflight,
    preflightConfig,
    worker: {
      spawn: async attempt => {
        spawned.push(attempt);
        return { threadId: 'df-seam-0123456789' };
      },
      feedback: async () => ({ confirmed: true }),
    },
    submissions: { read: async () => null },
    verify: async () => ({ outcome: 'verified', receipt: { settle: 'completed' } }),
  });
  return {
    tick,
    spawned,
    inspectCard: () => board.lookup(task.id),
    loadState: () => state.load(),
  };
}

test('Pillar 1 (DF-REL-01): controller preflight blocks disk_low and base_broken, and passes with fallback seats on 429', async () => {
  // 1a. Low disk blocks spawn fail-closed
  const lowDiskEvents = [];
  const lowDisk = await makeControllerHarness({
    eventBus: { emit: e => lowDiskEvents.push(e) },
    preflightConfig: {
      minFreeGiB: 8,
      diskProbe: async () => ({ freeGiB: 3.5 }),
      branchSyncProbe: async () => ({ ok: true }),
      providerProbe: async () => ({ ok: true }),
    },
  });
  const lowOut = await lowDisk.tick();
  assert.equal(lowOut.phase, 'hold');
  assert.equal(lowOut.reason, 'preflight_disk_low');
  assert.equal(lowDisk.spawned.length, 0);
  assert.equal((await lowDisk.inspectCard()).state, 'blocked');
  assert.ok(lowDiskEvents.some(e => e.kind === 'preflight.failed' && e.reason === 'preflight_disk_low'));

  // 1b. Broken base L1 blocks spawn fail-closed
  const brokenBaseEvents = [];
  const brokenBase = await makeControllerHarness({
    eventBus: { emit: e => brokenBaseEvents.push(e) },
    preflightConfig: {
      diskProbe: async () => ({ freeGiB: 42 }),
      branchSyncProbe: async () => ({ ok: true }),
      providerProbe: async () => ({ ok: true }),
      baseCheckEnabled: true,
      checkRunner: async () => ({ ok: false, exitCode: 2, detail: 'baseline test failed' }),
    },
  });
  const baseOut = await brokenBase.tick();
  assert.equal(baseOut.phase, 'hold');
  assert.equal(baseOut.reason, 'preflight_base_broken');
  assert.equal(brokenBase.spawned.length, 0);
  assert.equal((await brokenBase.inspectCard()).state, 'blocked');
  assert.ok(brokenBaseEvents.some(e => e.kind === 'preflight.failed' && e.reason === 'preflight_base_broken'));

  // 1c. Primary 429 falls back to healthy policy seat and spawns worker
  const fallbackEvents = [];
  const fallback = await makeControllerHarness({
    eventBus: { emit: e => fallbackEvents.push(e) },
    preflightConfig: {
      diskProbe: async () => ({ freeGiB: 42 }),
      branchSyncProbe: async () => ({ ok: true }),
      policy: { primarySeats: ['seat-primary'], fallbackSeats: ['seat-backup'] },
      providerProbe: async () => ({
        ok: false,
        reason: 'http_429',
        providers: { 'seat-primary': false, 'seat-backup': true },
      }),
    },
  });
  const okOut = await fallback.tick();
  assert.equal(okOut.phase, 'working');
  assert.equal(fallback.spawned.length, 1);
  assert.deepEqual(okOut.selectedFallbackSeats, ['seat-backup']);
  const passEvt = fallbackEvents.find(e => e.kind === 'preflight.passed');
  assert.ok(passEvt);
  assert.deepEqual(passEvt.detail.selectedFallbackSeats, ['seat-backup']);
});

test('Pillar 2 (DF-REL-02): failure taxonomy + dispatcher quarantine lets independent work run while holding dependents', async () => {
  assert.equal(classifyFailureAction('preflight_disk_low').action, 'hard_hold');
  assert.equal(classifyFailureAction('http_429').action, 'transient_retry');
  assert.equal(classifyFailureAction('l3_raw_math_leak').action, 'envelope_rework');

  const qDecision = shouldQuarantineTask({ taskId: 'TASK-A', reason: 'preflight_base_broken', retryCount: 0 });
  assert.equal(qDecision.quarantine, true);

  const tasks = [
    { id: 'TASK-A', allowed_paths: 'src/a/' },
    { id: 'TASK-B', needs: ['TASK-A'], allowed_paths: 'src/b/' },
    { id: 'TASK-C', needs: ['TASK-B'], allowed_paths: 'src/c/' },
    { id: 'TASK-D', allowed_paths: 'src/d/' },
  ];
  const filtered = filterRunnableTasks({ tasks, quarantinedIds: ['TASK-A'] });
  assert.deepEqual(filtered.runnable.map(t => t.id), ['TASK-D']);
  assert.deepEqual(filtered.blocked.map(t => t.id), ['TASK-B', 'TASK-C']);
  assert.deepEqual(filtered.blockedBy['TASK-C'], ['TASK-A']);

  const launched = [];
  const projects = tasks.map(t => ({ repo_id: 'seam-repo', worktree: `/wt/${t.id}` }));
  const byWorktree = new Map(tasks.map(t => [`/wt/${t.id}`, { taskId: t.id, needs: t.needs, allowed_paths: t.allowed_paths }]));
  const dispatcher = createDispatcher({
    projects,
    pool: { memoryPerSlotMiB: 512, minSlots: 1, maxSlots: 4 },
    resources: () => ({ availableMemoryBytes: 8192 * 2 ** 20, cpuCount: 8 }),
    poll: async p => byWorktree.get(p.worktree),
    launch: async p => { launched.push(byWorktree.get(p.worktree).taskId); },
  });
  dispatcher.recordTaskFailure({ taskId: 'TASK-A', reason: 'preflight_base_broken' });
  await dispatcher.tick();
  await dispatcher.drain();
  assert.deepEqual(launched, ['TASK-D']);
});

test('Pillar 3a (DF-REL-03): tamper-gate allows DOM mock helper return true while catching early return inside test()', () => {
  const safeHelperDiff = [
    'diff --git a/ui/dom.test.mjs b/ui/dom.test.mjs',
    '--- a/ui/dom.test.mjs',
    '+++ b/ui/dom.test.mjs',
    '@@ -1,2 +1,11 @@',
    '+function createDomMock() {',
    '+  return {',
    '+    matches() { return true; },',
    '+    closest() { return null; },',
    '+  };',
    '+}',
    '+test("dom mock matches selector", () => {',
    '+  const node = createDomMock();',
    '+  assert.equal(node.matches(".card"), true);',
    '+});',
  ].join('\n');
  assert.deepEqual(analyzeDiff(safeHelperDiff), []);

  const earlyReturnDiff = [
    'diff --git a/ui/dom.test.mjs b/ui/dom.test.mjs',
    '--- a/ui/dom.test.mjs',
    '+++ b/ui/dom.test.mjs',
    '@@ -10,3 +10,4 @@',
    ' test("dom mock matches selector", () => {',
    '+  return;',
    '   const node = createDomMock();',
    '   assert.equal(node.matches(".card"), true);',
    ' });',
  ].join('\n');
  const violations = analyzeDiff(earlyReturnDiff);
  assert.ok(violations.some(v => v.kind === 'assertion_weakened' && /early return/i.test(v.detail)));
});

test('Pillar 3b (DF-REL-03): evaluateL3VisualGate + runCanaryDeploy rolls back on raw math leak or smoke failure and blocks git push red-stop', async () => {
  // 3b-i. Raw $ math leak triggers automatic canary rollback
  const orderMath = [];
  const mathRollback = await runCanaryDeploy({
    target: { id: 'web-staging' },
    releaseRef: 'rel-math-1',
    stageFn: async () => { orderMath.push('stage'); return { ok: true }; },
    swapFn: async () => { orderMath.push('swap'); return { ok: true }; },
    smokeFn: async () => { orderMath.push('smoke'); return { ok: true }; },
    l3GateFn: async () => {
      orderMath.push('l3');
      const gate = await evaluateL3VisualGate({
        url: 'https://staging.example.invalid/math',
        checks: [{ viewport: '1440x900', checkMathRendering: true }],
        runner: async () => ({
          consoleErrors: [],
          horizontalOverflowPx: 0,
          failedAssetRequests: [],
          rawMathDelimitersFound: 3,
        }),
      });
      return { ok: gate.ok, reason: gate.violations[0]?.code ?? null, gate };
    },
    rollbackFn: async () => { orderMath.push('rollback'); return { ok: true }; },
  });
  assert.equal(mathRollback.ok, false);
  assert.equal(mathRollback.rolledBack, true);
  assert.equal(mathRollback.failedStage, 'l3');
  assert.equal(mathRollback.reason, 'l3_raw_math_leak');
  assert.deepEqual(orderMath, ['stage', 'swap', 'smoke', 'l3', 'rollback']);

  // 3b-ii. Smoke failure triggers immediate rollback before L3
  let l3Called = false;
  let smokeRolledBack = false;
  const smokeFail = await runCanaryDeploy({
    target: { id: 'web-staging' },
    releaseRef: 'rel-smoke-1',
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: false, reason: 'http_503_healthcheck' }),
    l3GateFn: async () => { l3Called = true; return { ok: true }; },
    rollbackFn: async () => { smokeRolledBack = true; return { ok: true }; },
  });
  assert.equal(smokeFail.ok, false);
  assert.equal(smokeFail.rolledBack, true);
  assert.equal(smokeFail.failedStage, 'smoke');
  assert.equal(smokeFail.reason, 'http_503_healthcheck');
  assert.equal(smokeRolledBack, true);
  assert.equal(l3Called, false);

  // 3b-iii. git push red-stop fails closed before stageFn without ownerApprovalReceipt
  let stageCalledOnRedStop = false;
  const redStop = await runCanaryDeploy({
    target: { id: 'web-prod', command: 'git push origin main' },
    releaseRef: 'rel-prod-1',
    stageFn: async () => { stageCalledOnRedStop = true; return { ok: true }; },
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(redStop.ok, false);
  assert.equal(redStop.rolledBack, false);
  assert.equal(redStop.failedStage, 'red_stop');
  assert.equal(redStop.reason, 'deploy_red_stop_blocked');
  assert.ok(redStop.detectedRedStops.includes('git_push'));
  assert.equal(stageCalledOnRedStop, false);

  // 3b-iv. Hardened seam: unscoped ownerApprovalReceipt cannot bypass argv/env red-stops,
  // and L3 gate negative overflow triggers fail-closed canary rollback.
  const bypassedAttempt = await runCanaryDeploy({
    target: { id: 'web-prod', argv: ['git', 'push', 'origin', 'main'], env: { BOARD_TOKEN: 'live_secret_123456' } },
    releaseRef: 'rel-prod-2',
    ownerApprovalReceipt: { approved: true, owner: 'alice', id: 'rcpt-wildcard' },
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(bypassedAttempt.ok, false);
  assert.equal(bypassedAttempt.failedStage, 'red_stop');
  assert.ok(bypassedAttempt.detectedRedStops.includes('git_push'));
  assert.ok(bypassedAttempt.detectedRedStops.includes('secret_leak'));

  const negOverflowSeam = await runCanaryDeploy({
    target: { id: 'web-staging' },
    releaseRef: 'rel-l3-neg',
    stageFn: async () => ({ ok: true }),
    swapFn: async () => ({ ok: true }),
    smokeFn: async () => ({ ok: true }),
    l3GateFn: async () => {
      const gate = await evaluateL3VisualGate({
        url: 'https://staging.example.invalid/app',
        checks: [{ viewport: '1440x900' }],
        runner: async () => ({
          consoleErrors: [],
          horizontalOverflowPx: -5,
          failedAssetRequests: [],
        }),
      });
      return { ok: gate.ok, reason: gate.violations[0]?.code ?? null, gate };
    },
    rollbackFn: async () => ({ ok: true }),
  });
  assert.equal(negOverflowSeam.ok, false);
  assert.equal(negOverflowSeam.rolledBack, true);
  assert.equal(negOverflowSeam.failedStage, 'l3');
  assert.equal(negOverflowSeam.reason, 'l3_runner_failed');
});

test('Pillars 4, 5, 6 (DF-REL-04..06): error watchdog + weekly audit, Herdr LeadLiveness, and OKF ontology gate work end-to-end offline', async () => {
  // Pillar 4: zero-LLM error signature watchdog + weeklyAudit seam
  const norm = normalizeErrorSignature(
    '2026-12-07T10:00:00Z ERROR pid=4121 preflight_disk_low Bearer secretTokenValue1234567890 sha=' + BASE_SHA,
  );
  assert.equal(norm.template.includes('secretTokenValue1234567890'), false);
  assert.equal(norm.template.includes(BASE_SHA), false);

  const nowIso = '2026-12-07T12:00:00.000Z';
  const sources = [{
    slot: 'slot-1',
    content: [
      JSON.stringify({ ts: '2026-12-07T11:00:00.000Z', kind: 'preflight.failed', reason: 'preflight_disk_low' }),
      JSON.stringify({ ts: '2026-12-07T11:10:00.000Z', kind: 'preflight.failed', reason: 'preflight_disk_low' }),
      JSON.stringify({ ts: '2026-12-07T11:20:00.000Z', kind: 'preflight.failed', reason: 'preflight_disk_low' }),
    ].join('\n'),
  }];
  const collected = await collectErrorSignatures({ sources, sinceMs: 0, nowMs: Date.parse(nowIso) });
  assert.equal(collected.matchedLines, 3);
  const ranked = rankFrictionToGuardCandidates(collected.signatures, { minCount: 2 });
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].count, 3);

  const audit = weeklyAudit({ now: nowIso, errorSources: sources });
  assert.ok(audit.errorWatchdog);
  assert.equal(audit.errorWatchdog.candidates.length, 1);

  // Pillar 5: Herdr-only LeadLiveness rejects BB targets and bounds restarts
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [{ id: 'cto-lead', runtime: 'bb', threadId: 'thr_forbidden123', enabled: true }],
      terminals: [],
      nowMs: 10_000,
    }),
    err => err.code === 'herdr_only_role_required',
  );

  const nowMs = 10_000_000;
  const live = evaluateLeadLiveness({
    roles: [
      { id: 'lead-a', sessionId: 'hc-lead-a', enabled: true, liveness: { autoRevive: true } },
      { id: 'lead-b', sessionId: 'hc-lead-b', enabled: true, liveness: { autoRevive: true } },
      { id: 'lead-c', sessionId: 'hc-lead-c', enabled: true },
    ],
    terminals: [
      { id: 'hc-lead-a', roleId: 'lead-a', state: 'exited', exitCode: 137 },
    ],
    nowMs,
  });
  assert.equal(live.summary.dead_exited, 1);
  assert.equal(live.summary.missing_terminal, 2);

  const plan = planLeadRecovery({
    evaluations: live.evaluations,
    history: [
      { role: 'lead-b', atMs: nowMs - 1_200_000 },
      { role: 'lead-b', atMs: nowMs - 900_000 },
      { role: 'lead-b', atMs: nowMs - 600_000 },
    ],
    nowMs,
    maxRestartsPerWindow: 3,
    windowMs: 3_600_000,
    cooldownMs: 300_000,
  });
  assert.ok(plan.actions.some(a => a.role === 'lead-a' && a.action === 'revive'));
  assert.ok(plan.actions.some(a => a.role === 'lead-b' && a.action === 'escalate' && a.reason === 'lead_restart_budget_exhausted'));
  assert.ok(plan.actions.some(a => a.role === 'lead-c' && a.action === 'skip' && a.reason === 'auto_revive_disabled'));

  // Pillar 6: OKF ontology freshness gate via DI runner
  const okfPass = await runOntologyHealthGate({
    root: '/virtual/repo',
    minOkfCoveragePct: 80,
    runner: async () => ({
      code: 0,
      stdout: JSON.stringify({
        total_docs: 5,
        broken_code_links: [],
        stale_docs: [],
        okf_coverage_pct: 90,
      }),
      stderr: '',
    }),
  });
  assert.equal(okfPass.ok, true);

  const okfFail = evaluateOntologyHealth({
    total_docs: 5,
    broken_code_links: [{ path: 'docs/x.md', target: 'src/missing.mjs' }],
    stale_docs: ['docs/old.md'],
    okf_coverage_pct: 50,
  }, { maxBrokenCodeLinks: 0, maxStaleDocs: 0, minOkfCoveragePct: 80 });
  assert.equal(okfFail.ok, false);
  assert.deepEqual(
    okfFail.violations.map(v => v.code),
    ['broken_code_links_exceeded', 'stale_docs_exceeded', 'okf_coverage_below_min'],
  );
});
