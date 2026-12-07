import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_COOLDOWN_MS,
  DEFAULT_MAX_RESTARTS_PER_WINDOW,
  DEFAULT_STALE_IDLE_MS,
  DEFAULT_WINDOW_MS,
  ERROR_CODES,
  assertHerdrOnlyTarget,
  evaluateLeadLiveness,
  planLeadRecovery,
  runLeadLivenessCheck,
  runLeadLivenessCli,
} from './lead-liveness.mjs';

const NOW = 1_700_000_000_000;

const makeRole = (overrides = {}) => ({
  id: 'darkfactory',
  label: 'Darkfactory Lead',
  tabName: 'lead-df',
  machine: 'cloud-worker',
  spaces: ['Darkfactory'],
  folder: '/srv/worker/projects/darkfactory',
  prompt: 'Lead Darkfactory.',
  hibernateAfterMin: 45,
  ...overrides,
});

const makeTerminal = (overrides = {}) => ({
  address: 't1',
  state: 'live',
  pid: 4242,
  created_ms: NOW - 60_000,
  lastActivityMs: NOW - 30_000,
  labels: {
    'herdr.space': 'Darkfactory',
    'herdr.tab': 'lead-df',
  },
  ...overrides,
});

test('D-33 guard rejects BB thread targets fail-closed with herdr_only_role_required', () => {
  const forbiddenTargets = [
    { id: 'thr_abc123', tabName: 'lead-df' },
    { id: 'darkfactory', tabName: 'thr_999' },
    { id: 'darkfactory', target: 'thr_deadbeef' },
    { id: 'darkfactory', threadId: 'thr_42' },
    { id: 'darkfactory', runtime: 'bb' },
    { id: 'darkfactory', runtime: 'BB' },
    { id: 'darkfactory', provider: 'bb' },
    { id: 'darkfactory', provider: 'blackboard' },
    { id: 'darkfactory', backend: 'bb' },
    { id: 'darkfactory', address: 'thr_12345' },
  ];

  for (const target of forbiddenTargets) {
    assert.throws(
      () => assertHerdrOnlyTarget(target),
      error => error?.code === ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED &&
        /herdr_only_role_required/.test(error.message),
      `expected D-33 rejection for ${JSON.stringify(target)}`,
    );
  }

  // evaluateLeadLiveness rejects BB roles and BB terminals
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [makeRole({ id: 'thr_lead1' })],
      terminals: [],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [makeRole({ runtime: 'bb' })],
      terminals: [],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [makeRole({ provider: 'bb' })],
      terminals: [],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [makeRole()],
      terminals: [makeTerminal({ address: 'thr_abc' })],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [makeRole()],
      terminals: [makeTerminal({ provider: 'bb' })],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );

  // planLeadRecovery rejects BB evaluations and BB history entries
  assert.throws(
    () => planLeadRecovery({
      evaluations: [{ role: 'thr_01', status: 'dead_exited' }],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
  assert.throws(
    () => planLeadRecovery({
      evaluations: [{ role: 'darkfactory', runtime: 'bb', status: 'missing_terminal' }],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
  assert.throws(
    () => planLeadRecovery({
      evaluations: [{ role: 'darkfactory', status: 'dead_exited' }],
      history: [{ role: 'thr_01', atMs: NOW - 10_000 }],
      nowMs: NOW,
    }),
    { code: 'herdr_only_role_required' },
  );
});

test('evaluateLeadLiveness classifies healthy, stale_idle, dead_exited, and missing_terminal', () => {
  assert.equal(DEFAULT_STALE_IDLE_MS, 7_200_000);
  assert.equal(DEFAULT_MAX_RESTARTS_PER_WINDOW, 3);
  assert.equal(DEFAULT_WINDOW_MS, 3_600_000);
  assert.equal(DEFAULT_COOLDOWN_MS, 300_000);

  const roles = [
    makeRole({ id: 'lead-healthy', tabName: 'lead-healthy', spaces: ['Alpha'] }),
    makeRole({ id: 'lead-stale', tabName: 'lead-stale', spaces: ['Beta'] }),
    makeRole({ id: 'lead-dead', tabName: 'lead-dead', spaces: ['Gamma'] }),
    makeRole({ id: 'lead-missing', tabName: 'lead-missing', spaces: ['Delta'] }),
    makeRole({ id: 'lead-disabled', tabName: 'lead-disabled', spaces: ['Eps'], enabled: false }),
  ];

  const terminals = [
    makeTerminal({
      address: 't1',
      state: 'live',
      lastActivityMs: NOW - 60_000,
      labels: { 'herdr.space': 'Alpha', 'herdr.tab': 'lead-healthy' },
    }),
    makeTerminal({
      address: 't2',
      state: 'live',
      lastActivityMs: NOW - 7_200_000,
      labels: { 'herdr.space': 'Beta', 'herdr.tab': 'lead-stale' },
    }),
    makeTerminal({
      address: 't3',
      state: 'exited',
      exitCode: 137,
      lastActivityMs: NOW - 15_000,
      labels: { 'herdr.space': 'Gamma', 'herdr.tab': 'lead-dead' },
    }),
    // Worker terminal with darkfactory.task label must never match an interactive lead
    makeTerminal({
      address: 't4',
      state: 'live',
      lastActivityMs: NOW - 1_000,
      labels: { 'herdr.space': 'Delta', 'herdr.tab': 'lead-missing', 'darkfactory.task': '42' },
    }),
  ];

  const result = evaluateLeadLiveness({ roles, terminals, nowMs: NOW });
  assert.equal(result.evaluations.length, 4);
  const byRole = new Map(result.evaluations.map(item => [item.role, item]));

  assert.equal(byRole.get('lead-healthy').status, 'healthy');
  assert.equal(byRole.get('lead-healthy').terminalAddress, 't1');
  assert.equal(byRole.get('lead-healthy').idleMs, 60_000);

  assert.equal(byRole.get('lead-stale').status, 'stale_idle');
  assert.equal(byRole.get('lead-stale').terminalAddress, 't2');
  assert.equal(byRole.get('lead-stale').idleMs, 7_200_000);

  assert.equal(byRole.get('lead-dead').status, 'dead_exited');
  assert.equal(byRole.get('lead-dead').terminalAddress, 't3');
  assert.equal(byRole.get('lead-dead').exitCode, 137);

  assert.equal(byRole.get('lead-missing').status, 'missing_terminal');
  assert.equal(byRole.get('lead-missing').terminalAddress, null);

  assert.equal(byRole.has('lead-disabled'), false);
  assert.deepEqual(result.summary, {
    total: 4,
    healthy: 1,
    stale_idle: 1,
    dead_exited: 1,
    missing_terminal: 1,
  });
});

test('evaluateLeadLiveness prefers live terminal over prior exited terminal and honors per-role liveness threshold', () => {
  const roles = [
    makeRole({
      id: 'custom-lead',
      tabName: 'lead-custom',
      spaces: ['Custom'],
      liveness: { staleIdleMs: 300_000, autoRevive: true, maxRestartsPerWindow: 2 },
    }),
  ];

  const terminals = [
    makeTerminal({
      address: 't1',
      state: 'exited',
      exitCode: 1,
      lastActivityMs: NOW - 500_000,
      labels: { 'herdr.space': 'Custom', 'herdr.tab': 'lead-custom' },
    }),
    makeTerminal({
      address: 't2',
      state: 'live',
      lastActivityMs: NOW - 350_000,
      labels: { 'herdr.space': 'Custom', 'herdr.tab': 'lead-custom' },
    }),
  ];

  const result = evaluateLeadLiveness({ roles, terminals, nowMs: NOW, staleIdleMs: 7_200_000 });
  assert.equal(result.evaluations.length, 1);
  assert.equal(result.evaluations[0].terminalAddress, 't2');
  assert.equal(result.evaluations[0].status, 'stale_idle');
  assert.equal(result.evaluations[0].staleIdleMs, 300_000);
  assert.equal(result.evaluations[0].maxRestartsPerWindow, 2);
  assert.equal(result.evaluations[0].autoRevive, true);
});

test('planLeadRecovery revives ONLY dead_exited and missing_terminal, never healthy or stale_idle', () => {
  const evaluations = [
    { role: 'lead-healthy', status: 'healthy', terminalAddress: 't1' },
    { role: 'lead-stale', status: 'stale_idle', terminalAddress: 't2' },
    { role: 'lead-dead', status: 'dead_exited', terminalAddress: 't3' },
    { role: 'lead-missing', status: 'missing_terminal', terminalAddress: null },
    { role: 'lead-optout', status: 'dead_exited', terminalAddress: 't4', autoRevive: false },
  ];

  const plan = planLeadRecovery({ evaluations, history: [], nowMs: NOW });
  const byRole = new Map(plan.actions.map(action => [action.role, action]));

  assert.equal(byRole.get('lead-healthy').action, 'noop');
  assert.equal(byRole.get('lead-stale').action, 'noop');
  assert.equal(byRole.get('lead-dead').action, 'revive');
  assert.equal(byRole.get('lead-missing').action, 'revive');
  assert.equal(byRole.get('lead-optout').action, 'skip');
  assert.equal(byRole.get('lead-optout').reason, 'auto_revive_disabled');

  assert.deepEqual(plan.summary, {
    total: 5,
    revive: 2,
    escalate: 0,
    defer: 0,
    skip: 1,
    noop: 2,
  });
});

test('planLeadRecovery enforces per-role cooldown and sliding-window restart budget with escalation', () => {
  const evaluations = [
    { role: 'in-cooldown', status: 'dead_exited' },
    { role: 'cooldown-expired', status: 'dead_exited' },
    { role: 'budget-exhausted', status: 'missing_terminal' },
    { role: 'window-aged-out', status: 'dead_exited' },
    { role: 'per-role-cap', status: 'dead_exited', maxRestartsPerWindow: 1 },
  ];

  const history = [
    // in-cooldown: 1 restart 100s ago (< 300s cooldown)
    { role: 'in-cooldown', atMs: NOW - 100_000, action: 'revive' },
    // cooldown-expired: 1 restart exactly 300s ago (>= 300s cooldown)
    { role: 'cooldown-expired', atMs: NOW - 300_000, action: 'revive' },
    // budget-exhausted: 3 restarts within 1h window (even though last is within cooldown, must escalate!)
    { role: 'budget-exhausted', atMs: NOW - 2_000_000, action: 'revive' },
    { role: 'budget-exhausted', atMs: NOW - 1_000_000, action: 'revive' },
    { role: 'budget-exhausted', atMs: NOW - 60_000, action: 'revive' },
    // window-aged-out: 3 old restarts outside 1h window + non-revive audit entries inside window
    { role: 'window-aged-out', atMs: NOW - 3_600_000, action: 'revive' },
    { role: 'window-aged-out', atMs: NOW - 4_000_000, action: 'revive' },
    { role: 'window-aged-out', atMs: NOW - 5_000_000, action: 'revive' },
    { role: 'window-aged-out', atMs: NOW - 10_000, action: 'noop' },
    // per-role-cap: 1 restart 500s ago -> exceeds per-role maxRestartsPerWindow=1
    { role: 'per-role-cap', atMs: NOW - 500_000, action: 'revive' },
  ];

  const plan = planLeadRecovery({
    evaluations,
    history,
    nowMs: NOW,
    maxRestartsPerWindow: 3,
    windowMs: 3_600_000,
    cooldownMs: 300_000,
  });
  const byRole = new Map(plan.actions.map(action => [action.role, action]));

  assert.equal(byRole.get('in-cooldown').action, 'defer');
  assert.equal(byRole.get('in-cooldown').reason, 'cooldown_active');
  assert.equal(byRole.get('in-cooldown').retryAfterMs, 200_000);

  assert.equal(byRole.get('cooldown-expired').action, 'revive');

  assert.equal(byRole.get('budget-exhausted').action, 'escalate');
  assert.equal(byRole.get('budget-exhausted').reason, ERROR_CODES.LEAD_RESTART_BUDGET_EXHAUSTED);
  assert.equal(byRole.get('budget-exhausted').role, 'budget-exhausted');
  assert.equal(byRole.get('budget-exhausted').restartsInWindow, 3);

  assert.equal(byRole.get('window-aged-out').action, 'revive');
  assert.equal(byRole.get('window-aged-out').restartsInWindow, 0);

  assert.equal(byRole.get('per-role-cap').action, 'escalate');
  assert.equal(byRole.get('per-role-cap').reason, ERROR_CODES.LEAD_RESTART_BUDGET_EXHAUSTED);
  assert.equal(byRole.get('per-role-cap').maxRestartsPerWindow, 1);

  assert.deepEqual(plan.summary, {
    total: 5,
    revive: 2,
    escalate: 2,
    defer: 1,
    skip: 0,
    noop: 0,
  });
});

test('fail-closed validation rejects malformed inputs in evaluateLeadLiveness and planLeadRecovery', () => {
  assert.throws(() => evaluateLeadLiveness({ roles: 'bad' }), { code: 'invalid_liveness_input' });
  assert.throws(() => evaluateLeadLiveness({ terminals: null }), { code: 'invalid_liveness_input' });
  assert.throws(() => evaluateLeadLiveness({ staleIdleMs: 0 }), { code: 'invalid_liveness_input' });
  assert.throws(() => evaluateLeadLiveness({ nowMs: -1 }), { code: 'invalid_liveness_input' });
  assert.throws(
    () => evaluateLeadLiveness({ roles: [makeRole(), makeRole()] }),
    { code: 'invalid_liveness_input' },
  );

  assert.throws(() => planLeadRecovery({ evaluations: null }), { code: 'invalid_liveness_input' });
  assert.throws(() => planLeadRecovery({ history: 'bad' }), { code: 'invalid_liveness_input' });
  assert.throws(() => planLeadRecovery({ windowMs: 0 }), { code: 'invalid_liveness_input' });
  assert.throws(() => planLeadRecovery({ cooldownMs: -5 }), { code: 'invalid_liveness_input' });
  assert.throws(() => planLeadRecovery({ maxRestartsPerWindow: -1 }), { code: 'invalid_liveness_input' });
  assert.throws(
    () => planLeadRecovery({ evaluations: [{ role: 'darkfactory', status: 'bogus_status' }] }),
    { code: 'invalid_liveness_input' },
  );
  assert.throws(
    () => planLeadRecovery({
      evaluations: [
        { role: 'darkfactory', status: 'dead_exited' },
        { role: 'darkfactory', status: 'dead_exited' },
      ],
    }),
    { code: 'invalid_liveness_input' },
  );
});

test('CLI --dry-run --json uses DI hc runner without spawning subprocesses and stays read-only', async () => {
  const hcCalls = [];
  const stdoutChunks = [];
  const stderrChunks = [];

  const hcRunner = async args => {
    hcCalls.push(args);
    return {
      terminals: [
        makeTerminal({
          address: 't1',
          state: 'live',
          lastActivityMs: NOW - 120_000,
          labels: { 'herdr.space': 'Darkfactory', 'herdr.tab': 'lead-df' },
        }),
        makeTerminal({
          address: 't2',
          state: 'exited',
          exitCode: 1,
          lastActivityMs: NOW - 60_000,
          labels: { 'herdr.space': 'Autoresearcher', 'herdr.tab': 'lead-autoresearcher' },
        }),
      ],
    };
  };

  const roles = [
    makeRole({ id: 'darkfactory', tabName: 'lead-df', spaces: ['Darkfactory'] }),
    makeRole({
      id: 'autoresearcher',
      tabName: 'lead-autoresearcher',
      spaces: ['Autoresearcher'],
      liveness: { autoRevive: true },
    }),
  ];

  const result = await runLeadLivenessCli(
    ['--dry-run', '--json', '--now-ms', String(NOW)],
    {
      roles,
      history: [],
      hcRunner,
      stdout: chunk => stdoutChunks.push(chunk),
      stderr: chunk => stderrChunks.push(chunk),
    },
  );

  assert.equal(result.exitCode, 0);
  assert.deepEqual(hcCalls, [['ls', '--all', '--json']]);
  assert.equal(stderrChunks.length, 0);

  const parsed = JSON.parse(stdoutChunks.join(''));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.mode, 'dry-run');
  assert.equal(parsed.nowMs, NOW);
  assert.equal(parsed.evaluationSummary.healthy, 1);
  assert.equal(parsed.evaluationSummary.dead_exited, 1);
  assert.equal(parsed.recoverySummary.revive, 1);
  assert.equal(parsed.recoverySummary.noop, 1);
});

test('CLI and runLeadLivenessCheck fail closed on hc runner failure, BB target, or non-dry-run flags', async () => {
  await assert.rejects(
    runLeadLivenessCheck({
      roles: [makeRole()],
      hcRunner: async () => { throw new Error('socket refused'); },
      nowMs: NOW,
    }),
    { code: 'hc_runner_failed' },
  );

  const errOut = [];
  const bbCli = await runLeadLivenessCli(['--dry-run', '--json'], {
    roles: [makeRole({ id: 'thr_bad' })],
    hcRunner: async () => [],
    stdout: chunk => errOut.push(chunk),
    stderr: () => {},
  });
  assert.equal(bbCli.exitCode, 2);
  const bbPayload = JSON.parse(errOut.join(''));
  assert.equal(bbPayload.ok, false);
  assert.equal(bbPayload.errorCode, 'herdr_only_role_required');

  const badFlagOut = [];
  const badFlagCli = await runLeadLivenessCli(['--apply', '--json'], {
    roles: [makeRole()],
    hcRunner: async () => [],
    stdout: chunk => badFlagOut.push(chunk),
    stderr: () => {},
  });
  assert.equal(badFlagCli.exitCode, 2);
  assert.equal(JSON.parse(badFlagOut.join('')).ok, false);
});

test('evaluateLeadLiveness isolates roles across spaces/machines and handles dead terminal variants', () => {
  const roles = [
    makeRole({ id: 'lead-a', tabName: 'lead', spaces: ['SpaceA'], machine: 'cloud-worker' }),
    makeRole({ id: 'lead-b', tabName: 'lead', spaces: ['SpaceB'], machine: 'cloud-worker' }),
    makeRole({ id: 'lead-hub', tabName: 'lead', spaces: ['SpaceA'], machine: 'cloud-hub' }),
    makeRole({ id: 'lead-exit0', tabName: 'lead-exit0', spaces: ['SpaceC'], machine: 'cloud-worker' }),
  ];
  const terminals = [
    makeTerminal({
      address: 't1',
      state: 'live',
      machine: 'cloud-worker',
      idleMs: 7_199_999,
      labels: { 'herdr.space': 'SpaceA', 'herdr.tab': 'lead' },
    }),
    makeTerminal({
      address: 't2',
      running: false,
      state: undefined,
      machine: 'cloud-worker',
      labels: { 'herdr.space': 'SpaceB', 'herdr.tab': 'lead' },
    }),
    makeTerminal({
      address: 't3',
      state: 'live',
      exit_code: 0,
      machine: 'cloud-worker',
      labels: { 'herdr.space': 'SpaceC', 'herdr.tab': 'lead-exit0' },
    }),
  ];

  const result = evaluateLeadLiveness({ roles, terminals, nowMs: NOW });
  const byRole = new Map(result.evaluations.map(item => [item.role, item]));

  assert.equal(byRole.get('lead-a').status, 'healthy');
  assert.equal(byRole.get('lead-b').status, 'dead_exited');
  assert.equal(byRole.get('lead-hub').status, 'missing_terminal');
  assert.equal(byRole.get('lead-exit0').status, 'dead_exited');
  assert.equal(byRole.get('lead-exit0').exitCode, 0);
});

test('CLI loads roles and history files with symlink confinement and supports text/help output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-lead-liveness-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const rolesPath = join(dir, 'roles.json');
  const historyPath = join(dir, 'history.json');
  const symlinkHistory = join(dir, 'history-link.json');

  await writeFile(rolesPath, JSON.stringify({
    schemaVersion: 1,
    roles: [
      {
        id: 'darkfactory',
        label: 'Darkfactory Lead',
        tabName: 'lead-df',
        spaces: ['Darkfactory'],
        machine: 'cloud-worker',
        folder: '__DF_WORKER_HOME__/projects/darkfactory',
        prompt: 'Lead Darkfactory.',
        liveness: { staleIdleMs: 600_000, autoRevive: true, maxRestartsPerWindow: 2 },
      },
    ],
  }));
  await writeFile(historyPath, JSON.stringify([
    { role: 'darkfactory', atMs: NOW - 1_200_000, action: 'revive' },
    { role: 'darkfactory', atMs: NOW - 600_000, action: 'revive' },
  ]));
  await symlink(historyPath, symlinkHistory);

  const jsonOut = [];
  const res = await runLeadLivenessCli(
    ['--dry-run', '--json', '--roles', rolesPath, '--history', historyPath, '--now-ms', String(NOW)],
    {
      rolesVars: { HUB_HOME: '/srv/hub', WORKER_HOME: '/srv/worker' },
      hcRunner: async () => JSON.stringify([]),
      stdout: chunk => jsonOut.push(chunk),
      stderr: () => {},
    },
  );
  assert.equal(res.exitCode, 0);
  const payload = JSON.parse(jsonOut.join(''));
  assert.equal(payload.ok, true);
  assert.equal(payload.actions.length, 1);
  assert.equal(payload.actions[0].action, 'escalate');
  assert.equal(payload.actions[0].reason, ERROR_CODES.LEAD_RESTART_BUDGET_EXHAUSTED);

  // Symlinked history file is rejected fail-closed
  const symOut = [];
  const symRes = await runLeadLivenessCli(
    ['--dry-run', '--json', '--roles', rolesPath, '--history', symlinkHistory, '--now-ms', String(NOW)],
    {
      rolesVars: { HUB_HOME: '/srv/hub', WORKER_HOME: '/srv/worker' },
      hcRunner: async () => [],
      stdout: chunk => symOut.push(chunk),
      stderr: () => {},
    },
  );
  assert.equal(symRes.exitCode, 2);
  assert.equal(JSON.parse(symOut.join('')).ok, false);

  // Text output and --help work cleanly
  const textOut = [];
  const textRes = await runLeadLivenessCli(['--dry-run', '--now-ms', String(NOW)], {
    roles: [makeRole()],
    hcRunner: async () => [makeTerminal()],
    stdout: chunk => textOut.push(chunk),
    stderr: () => {},
  });
  assert.equal(textRes.exitCode, 0);
  assert.match(textOut.join(''), /lead-liveness \(dry-run\)/);

  const helpOut = [];
  const helpRes = await runLeadLivenessCli(['--help'], {
    stdout: chunk => helpOut.push(chunk),
    stderr: () => {},
  });
  assert.equal(helpRes.exitCode, 0);
  assert.match(helpOut.join(''), /Usage: lead-liveness\.mjs --dry-run/);
});

test('L2 P0 #3: assertHerdrOnlyTarget enforces Herdr allowlist, spaceName, URI/prefixed thr_, and arbitrary BB labels', () => {
  const bypassTargets = [
    { id: 't1', tabName: 'cto', spaceName: 'thr_abc123', state: 'running' },
    { id: 't1', tabName: 'cto', address: 'bb:thr_abc123', state: 'running' },
    { id: 't1', tabName: 'cto', address: 'blackboard:room1', state: 'running' },
    { id: 't1', tabName: 'cto', address: 'herdr/thr_abc123', state: 'running' },
    { id: 'cto', runtime: 'bb-thread' },
    { id: 'cto', provider: 'bb_v2' },
    { id: 'cto', backend: 'slack' },
    { id: 'cto', transport: 'bb_ws' },
    { id: 'cto', kind: 'bb-thread' },
    { id: 'cto', labels: { 'bb.threadId': 'thr_123' } },
    { id: 'cto', labels: { 'custom.tag': 'bb:thr_999' } },
    { id: 'cto', labels: { 'darkfactory.runtime': 'bb-thread' } },
    { id: 'cto', labels: { 'darkfactory.provider': 'bb_v2' } },
    { id: 'cto', labels: { 'darkfactory.kind': 'bb-thread' } },
  ];

  for (const target of bypassTargets) {
    assert.throws(
      () => assertHerdrOnlyTarget(target),
      { code: ERROR_CODES.HERDR_ONLY_ROLE_REQUIRED },
      `expected D-33 rejection for ${JSON.stringify(target)}`,
    );
  }

  // Explicit Herdr allowlist values must remain accepted
  assert.doesNotThrow(() => assertHerdrOnlyTarget({
    id: 'cto',
    tabName: 'cto',
    spaceName: 'Darkfactory',
    runtime: 'herdr',
    provider: 'hc',
    backend: 'herdr-core',
    kind: 'terminal',
    labels: { 'darkfactory.runtime': 'herdr', 'darkfactory.provider': 'herdr-core', 'herdr.tab': 'cto' },
  }));
});

test('L2 P1 #7: omitted liveness defaults autoRevive to false identically to empty liveness {}', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-liveness-default-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rolesPath = join(dir, 'roles.json');
  await writeFile(rolesPath, JSON.stringify({
    schemaVersion: 1,
    roles: [
      {
        id: 'lead-omitted',
        label: 'Omitted Liveness',
        tabName: 'lead-omitted',
        spaces: ['Alpha'],
        machine: 'cloud-worker',
        folder: '__DF_WORKER_HOME__/alpha',
        prompt: 'Lead Alpha.',
      },
      {
        id: 'lead-empty-obj',
        label: 'Empty Liveness',
        tabName: 'lead-empty-obj',
        spaces: ['Beta'],
        machine: 'cloud-worker',
        folder: '__DF_WORKER_HOME__/beta',
        prompt: 'Lead Beta.',
        liveness: {},
      },
    ],
  }));

  const report = await runLeadLivenessCheck({
    rolesPath,
    rolesVars: { HUB_HOME: '/srv/hub', WORKER_HOME: '/srv/worker' },
    nowMs: NOW,
    hcRunner: async () => [
      makeTerminal({
        address: 't1',
        state: 'exited',
        exitCode: 1,
        labels: { 'herdr.space': 'Alpha', 'herdr.tab': 'lead-omitted' },
      }),
      makeTerminal({
        address: 't2',
        state: 'exited',
        exitCode: 1,
        labels: { 'herdr.space': 'Beta', 'herdr.tab': 'lead-empty-obj' },
      }),
    ],
  });

  assert.equal(report.evaluations.length, 2);
  for (const ev of report.evaluations) {
    assert.equal(ev.status, 'dead_exited');
    assert.equal(ev.autoRevive, false);
  }
  assert.equal(report.recoverySummary.skip, 2);
  assert.equal(report.recoverySummary.revive, 0);
  for (const act of report.actions) {
    assert.equal(act.action, 'skip');
    assert.equal(act.reason, 'auto_revive_disabled');
  }
});

test('L2 P1 #8: case-insensitive role keying enforces cap/cooldown and large history avoids stack overflow', () => {
  // Case-insensitive cap enforcement ('CTO' history vs 'cto' evaluation)
  const capPlan = planLeadRecovery({
    evaluations: [{ role: 'cto', status: 'dead_exited' }],
    history: [
      { role: 'CTO', atMs: NOW - 1_000 },
      { role: 'Cto', atMs: NOW - 2_000 },
      { role: 'CTO', atMs: NOW - 3_000 },
    ],
    nowMs: NOW,
  });
  assert.equal(capPlan.actions[0].action, 'escalate');
  assert.equal(capPlan.actions[0].reason, ERROR_CODES.LEAD_RESTART_BUDGET_EXHAUSTED);
  assert.equal(capPlan.actions[0].restartsInWindow, 3);

  // Case-insensitive cooldown enforcement
  const coolPlan = planLeadRecovery({
    evaluations: [{ role: 'cto', status: 'dead_exited' }],
    history: [{ role: 'CTO', atMs: NOW - 10_000 }],
    nowMs: NOW,
  });
  assert.equal(coolPlan.actions[0].action, 'defer');
  assert.equal(coolPlan.actions[0].reason, 'cooldown_active');

  // Case-insensitive duplicate role rejection
  assert.throws(
    () => evaluateLeadLiveness({
      roles: [makeRole({ id: 'cto' }), makeRole({ id: 'CTO', tabName: 'cto-2' })],
      terminals: [],
      nowMs: NOW,
    }),
    { code: 'invalid_liveness_input' },
  );
  assert.throws(
    () => planLeadRecovery({
      evaluations: [
        { role: 'cto', status: 'dead_exited' },
        { role: 'CTO', status: 'dead_exited' },
      ],
      nowMs: NOW,
    }),
    { code: 'invalid_liveness_input' },
  );

  // Large history (130,000 entries) must not throw RangeError from Math.max(...timestamps)
  const hugeHistory = new Array(130_000);
  for (let i = 0; i < hugeHistory.length; i += 1) {
    hugeHistory[i] = { role: 'cto', atMs: NOW - 10_000_000 - i };
  }
  hugeHistory[hugeHistory.length - 1] = { role: 'CTO', atMs: NOW - 50_000 };
  const hugePlan = planLeadRecovery({
    evaluations: [{ role: 'cto', status: 'dead_exited' }],
    history: hugeHistory,
    nowMs: NOW,
  });
  assert.equal(hugePlan.actions[0].action, 'defer');
  assert.equal(hugePlan.actions[0].lastRestartAtMs, NOW - 50_000);
});

test('L2 P2 #12: terminalActivitySortKey supports ISO timestamps and pickBestTerminal uses code-unit tie-break', () => {
  const role = makeRole({ id: 'iso-lead', tabName: 'iso-lead', spaces: ['IsoSpace'] });

  // Newer ISO lastActivityAt wins over older ISO lastActivityAt
  const isoRes = evaluateLeadLiveness({
    roles: [role],
    terminals: [
      {
        address: 't-older',
        state: 'live',
        lastActivityAt: '2026-12-07T09:00:00Z',
        labels: { 'herdr.space': 'IsoSpace', 'herdr.tab': 'iso-lead' },
      },
      {
        address: 't-newer',
        state: 'live',
        lastActivityAt: '2026-12-07T10:00:00Z',
        labels: { 'herdr.space': 'IsoSpace', 'herdr.tab': 'iso-lead' },
      },
    ],
    nowMs: Date.parse('2026-12-07T10:05:00Z'),
  });
  assert.equal(isoRes.evaluations[0].terminalAddress, 't-newer');

  // Code-unit comparison tie-break: 'B' (66) < 'a' (97) regardless of locale
  const tieRes = evaluateLeadLiveness({
    roles: [role],
    terminals: [
      {
        address: 'a-term',
        state: 'live',
        lastActivityMs: NOW - 10_000,
        labels: { 'herdr.space': 'IsoSpace', 'herdr.tab': 'iso-lead' },
      },
      {
        address: 'B-term',
        state: 'live',
        lastActivityMs: NOW - 10_000,
        labels: { 'herdr.space': 'IsoSpace', 'herdr.tab': 'iso-lead' },
      },
    ],
    nowMs: NOW,
  });
  assert.equal(tieRes.evaluations[0].terminalAddress, 'B-term');
});
