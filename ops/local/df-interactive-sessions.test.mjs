import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

async function contract() {
  let mod;
  const moduleUrl = new URL('./df-interactive-sessions.mjs', import.meta.url).href;
  try {
    mod = await import(moduleUrl);
  } catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || error?.url !== moduleUrl) throw error;
  }
  assert.ok(mod?.snapshotRoles, 'snapshotRoles contract is absent');
  assert.ok(mod?.revivedSession, 'revivedSession contract is absent');
  return mod;
}

const SESSION = 'session-1';
const BOOT_BEFORE = 'boot-before';
const BOOT_AFTER = 'boot-after';
const CWD = '/opt/role';
const AGENT_ARGV = ['agy', '--resume', SESSION, '--dangerously-skip-permissions'];

function roleTerminal(overrides = {}) {
  const argv = [...AGENT_ARGV];
  return {
    address: 't1',
    state: 'live',
    keep: true,
    cwd: CWD,
    labels: { 'herdr.space': 'sp-role', 'herdr.tab': 'CTO' },
    argv,
    foreground: { name: 'agy', argv: [...argv], cwd: CWD, pid: 4322 },
    pid: 4321,
    created_ms: 1_000,
    ...overrides,
  };
}

function replacementShell(terminal, overrides = {}) {
  const shellPid = 9876;
  return {
    ...terminal,
    pid: shellPid,
    argv: ['/bin/bash'],
    foreground: { name: 'bash', argv: ['/bin/bash'], cwd: CWD, pid: shellPid },
    keep: true,
    ...overrides,
  };
}

const revivalContext = (terminal, over = {}) => ({
  nowMs: 3_000,
  bootId: BOOT_AFTER,
  shellPid: terminal.pid,
  space: 'sp-role',
  ...over,
});

test('interactive role snapshot keeps attested live role terminals, including AGY foreground under bash', async () => {
  const { snapshotRoles } = await contract();
  const terminal = roleTerminal();
  const foregroundOnly = roleTerminal({ address: 't9', argv: ['/bin/bash'] });
  const snapshot = snapshotRoles([terminal], 2_000, BOOT_BEFORE);
  assert.deepEqual(Object.keys(snapshot).sort(), ['at', 'bootId', 'roles']);
  assert.equal(snapshot.at, 2_000);
  assert.equal(snapshot.bootId, BOOT_BEFORE);
  assert.equal(snapshot.roles.length, 1);
  assert.equal(snapshotRoles([foregroundOnly], 2_000, BOOT_BEFORE).roles.length, 1,
    'AGY genuinely foregrounded under interactive bash is a role tab');

  const withoutPermission = roleTerminal({ address: 't4' });
  withoutPermission.argv = ['agy', '--resume', SESSION];
  withoutPermission.foreground.argv = [...withoutPermission.argv];
  const withoutSession = roleTerminal({ address: 't5' });
  withoutSession.argv = ['agy', '--dangerously-skip-permissions'];
  withoutSession.foreground.argv = [...withoutSession.argv];
  const factory = (address, key) => roleTerminal({ address,
    labels: { ...roleTerminal().labels, 'darkfactory.task': key } });

  const negatives = [
    roleTerminal({ address: 'remote/t1' }),
    factory('t2', '101'),
    factory('t3', ''),
    withoutPermission,
    withoutSession,
    roleTerminal({ address: 't6', keep: false }),
    roleTerminal({ address: 't7', cwd: undefined }),
    roleTerminal({ address: 't8', state: 'finished' }),
  ];
  assert.deepEqual(negatives.slice(1).map(terminal => terminal.address),
    ['t2', 't3', 't4', 't5', 't6', 't7', 't8']);
  for (const terminal of negatives) {
    assert.deepEqual(snapshotRoles([terminal], 2_000, BOOT_BEFORE).roles, [], terminal.address);
  }
});

test('interactive role revival returns the session for a consistent replacement shell on the next boot within 24h', async () => {
  const { snapshotRoles, revivedSession } = await contract();
  for (const terminal of [roleTerminal(), roleTerminal({ address: 't9', argv: ['/bin/bash'] })]) {
    const snapshot = snapshotRoles([terminal], 2_000, BOOT_BEFORE);
    const restored = replacementShell(terminal);
    assert.notEqual(restored.pid, terminal.pid, 'post-boot replacement pid is not the prior boot pid');
    assert.equal(restored.foreground.pid, restored.pid);
    assert.equal(restored.pid, revivalContext(restored).shellPid);
    assert.equal(revivedSession(snapshot, restored, revivalContext(restored)), SESSION);
    assert.equal(revivedSession(snapshot, restored, revivalContext(restored, {
      nowMs: 2_000 + 24 * 60 * 60 * 1000,
    })), SESSION, 'the 24 hour boundary is inclusive');
  }
});

test('interactive role revival fails closed outside the exact boot, time, role and space binding', async () => {
  const { snapshotRoles, revivedSession } = await contract();
  const terminal = roleTerminal();
  const snapshot = snapshotRoles([terminal], 2_000, BOOT_BEFORE);
  const restored = replacementShell(terminal);
  const valid = revivalContext(restored);

  for (const [label, candidate, context] of [
    ['same boot', restored, { ...valid, bootId: BOOT_BEFORE }],
    ['past 24h', restored, { ...valid, nowMs: 2_000 + 24 * 60 * 60 * 1000 + 1 }],
    ['wrong requested space', restored, { ...valid, space: 'sp-other' }],
    ['wrong terminal space', { ...restored, labels: { ...restored.labels, 'herdr.space': 'sp-other' } }, valid],
    ['wrong role tab', { ...restored, labels: { ...restored.labels, 'herdr.tab': 'CFO' } }, valid],
    ['factory task label on restored bash', { ...restored,
      labels: { ...restored.labels, 'darkfactory.task': '101' } }, valid],
    ['dropped keep binding', { ...restored, keep: false }, valid],
    ['missing terminal cwd', { ...restored, cwd: undefined }, valid],
    ['missing foreground cwd', { ...restored, foreground: { ...restored.foreground, cwd: undefined } }, valid],
    ['changed terminal cwd', { ...restored, cwd: '/opt/other' }, valid],
    ['changed foreground cwd', { ...restored, foreground: { ...restored.foreground, cwd: '/opt/other' } }, valid],
    ['reused terminal id', { ...restored, created_ms: restored.created_ms + 1 }, valid],
    ['different terminal pid', { ...restored, pid: restored.pid + 1 }, valid],
    ['different foreground pid', { ...restored,
      foreground: { ...restored.foreground, pid: restored.pid + 1 } }, valid],
    ['different shell pid', restored, { ...valid, shellPid: restored.pid + 1 }],
  ]) {
    assert.equal(revivedSession(snapshot, candidate, context), null, label);
  }
});

test('interactive role revival accepts only a replacement shell, never a factory or agent process', async () => {
  const { snapshotRoles, revivedSession } = await contract();
  const terminal = roleTerminal();
  const snapshot = snapshotRoles([terminal], 2_000, BOOT_BEFORE);
  const restored = replacementShell(terminal);
  const valid = revivalContext(restored);

  for (const [label, candidate] of [
    ['agent still in top argv', { ...restored, argv: [...AGENT_ARGV] }],
    ['agent still in foreground argv', { ...restored,
      foreground: { ...restored.foreground, name: 'agy', argv: [...AGENT_ARGV] } }],
    ['factory process', { ...restored, argv: ['node', '/opt/darkfactory/ops/factory-run.mjs'],
      foreground: { name: 'node', argv: ['node', '/opt/darkfactory/ops/factory-run.mjs'], cwd: CWD,
        pid: restored.pid } }],
    ['missing foreground', { ...restored, foreground: null }],
    ['shell name without shell argv', { ...restored, argv: ['/usr/bin/python3'] }],
  ]) {
    assert.equal(revivedSession(snapshot, candidate, valid), null, label);
  }
});

test('interactive role systemd units invoke snapshot and postboot modes without activation', async () => {
  const snapshotServicePath = fileURLToPath(new URL('./df-interactive-snapshot.service.in', import.meta.url));
  const snapshotTimerPath = fileURLToPath(new URL('./df-interactive-snapshot.timer.in', import.meta.url));
  const postbootServicePath = fileURLToPath(new URL('./df-herdr-postboot-resume.service.in', import.meta.url));
  assert.ok(existsSync(snapshotServicePath), 'df-interactive-snapshot.service.in contract is absent');
  assert.ok(existsSync(snapshotTimerPath), 'df-interactive-snapshot.timer.in contract is absent');
  assert.ok(existsSync(postbootServicePath), 'df-herdr-postboot-resume.service.in contract is absent');
  const snapshotService = await readFile(snapshotServicePath, 'utf8');
  const snapshotTimer = await readFile(snapshotTimerPath, 'utf8');
  const postbootService = await readFile(postbootServicePath, 'utf8');
  assert.match(snapshotTimer, /(?:^|\n)OnUnitActiveSec=60s(?:\r?\n|$)/);
  assert.match(snapshotService, /(?:^|\n)ExecStart=.*df-interactive-sessions\.mjs.*\bsnapshot\b/);
  assert.match(postbootService, /(?:^|\n)ExecStart=.*df-interactive-sessions\.mjs.*postboot(?:-resume)?\b/);
});
