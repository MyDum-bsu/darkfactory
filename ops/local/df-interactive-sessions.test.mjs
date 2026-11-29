import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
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

test('interactive role CLI arms, consumes and never re-arms a synthetic postboot claim', async t => {
  const run = promisify(execFile);
  const dir = await mkdtemp(join(tmpdir(), 'df-interactive-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, 'state');
  const modeFile = join(dir, 'mode');
  const hc = join(dir, 'hc-stub.mjs');
  const session = SESSION;
  const before = {
    address: 't1', state: 'live', keep: true, cwd: CWD,
    labels: { 'herdr.space': 'sp-role', 'herdr.tab': 'CTO' },
    argv: [...AGENT_ARGV], foreground: { name: 'agy', argv: [...AGENT_ARGV], cwd: CWD, pid: 4322 },
    pid: 4321, created_ms: 1000,
  };
  const after = { ...before, pid: 9876, argv: ['/bin/bash'],
    foreground: { name: 'bash', argv: ['/bin/bash'], cwd: CWD, pid: 9876 } };
  await writeFile(hc, `#!/usr/bin/env node
import { readFileSync } from 'node:fs';
const mode = readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const before = ${JSON.stringify(before)};
const after = ${JSON.stringify(after)};
if (process.argv[2] === 'ls') console.log(JSON.stringify({ terminals: [before] }));
else if (process.argv[2] === 'get') console.log(JSON.stringify(mode === 'post' ? after : before));
else process.exit(2);
`);
  await chmod(hc, 0o755);
  await writeFile(modeFile, 'pre');
  const cli = fileURLToPath(new URL('./df-interactive-sessions.mjs', import.meta.url));
  const args = mode => [cli, mode, '--state-dir', stateDir, '--hc', hc,
    ...(mode === 'snapshot' ? ['--space', 'sp-role', '--role', 'CTO'] : []),
    '--boot-id', mode === 'snapshot' ? BOOT_BEFORE : BOOT_AFTER, '--now-ms', mode === 'snapshot' ? '2000' : '3000'];
  await run(process.execPath, args('snapshot'));
  // A repeated same-boot snapshot may refresh the snapshot, but creates no claim.
  await run(process.execPath, args('snapshot'));
  await writeFile(modeFile, 'post');
  // Postboot must arm without needing HC at all: point the fixture at a missing
  // absolute binary and replace the rolling snapshot with an empty newer one.
  const postbootArgs = [cli, 'postboot', '--state-dir', stateDir, '--boot-id', BOOT_AFTER, '--now-ms', '3000'];
  await run(process.execPath, postbootArgs);
  const empty = { at: 3500, bootId: BOOT_AFTER, roles: [] };
  await writeFile(join(stateDir, 'snapshot.json'), JSON.stringify(empty));

  const claimArgs = [cli, 'claim', '9876', 't1', 'sp-role', 'CTO', '--state-dir', stateDir,
    '--hc', hc, '--boot-id', BOOT_AFTER, '--now-ms', '3000'];
  const first = await run(process.execPath, claimArgs);
  assert.equal(first.stdout.trim(), session);
  await assert.rejects(run(process.execPath, claimArgs));
  // Re-running postboot must not re-arm the consumed one-boot/address claim.
  await run(process.execPath, args('postboot'));
  await assert.rejects(run(process.execPath, claimArgs));
});

test('interactive role rendered bash hook execs pinned AGY only after a valid claim', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-interactive-hook-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stateDir = join(dir, 'state');
  const realBoot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
  const run = promisify(execFile);
  const hash = value => createHash('sha256').update(value).digest('hex');
  const before = {
    address: 't1', state: 'live', keep: true, cwd: CWD,
    labels: { 'herdr.space': 'sp-role', 'herdr.tab': 'CTO' },
    argv: [...AGENT_ARGV], foreground: { name: 'agy', argv: [...AGENT_ARGV], cwd: CWD, pid: 4322 },
    pid: 4321, created_ms: 1000,
  };
  const after = { ...before, pid: 9876, argv: ['/bin/bash'],
    foreground: { name: 'bash', argv: ['/bin/bash'], cwd: CWD, pid: 9876 } };
  const entry = { address: 't1', space: 'sp-role', role: 'CTO', sessionId: SESSION,
    cwdHash: hash(CWD), foregroundCwdHash: hash(CWD), created_ms: 1000 };
  await run('mkdir', ['-p', stateDir]);
  await chmod(stateDir, 0o700);
  await writeFile(join(stateDir, 'armed.json'), JSON.stringify({
    bootId: realBoot,
    snapshot: { at: Date.now() - 1000, bootId: BOOT_BEFORE, roles: [entry] },
    consumed: [],
  }));
  const hc = join(dir, 'hc-stub');
  const shellPidFile = join(dir, 'shellpid');
  const hcFixture = { ...after, pid: 0, foreground: { ...after.foreground, pid: 0 } };
  await writeFile(hc, '#!/bin/sh\n' +
    'pid=$(cat ' + JSON.stringify(shellPidFile) + ')\n' +
    'sed "s/\\"pid\\":0/\\"pid\\":$pid/g" <<\'JSON\'\n' +
    JSON.stringify(hcFixture) + '\nJSON\n');
  const argvLog = join(dir, 'agy-argv');
  const agy = join(dir, 'agy-stub');
  await writeFile(agy, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(argvLog)}\n`);
  await chmod(hc, 0o755);
  await chmod(agy, 0o755);
  let hook = await readFile(fileURLToPath(new URL('./df-herdr-role-resume.bash.in', import.meta.url)), 'utf8');
  for (const [key, value] of [
    ['@NODE@', process.execPath], ['@REPO@', fileURLToPath(new URL('../..', import.meta.url))],
    ['@AGY@', agy], ['@HC@', hc], ['@STATE_DIR@', stateDir], ['@SPACE@', 'sp-role'], ['@ROLE@', 'CTO'],
  ]) hook = hook.replaceAll(key, value);
  const hookPath = join(dir, 'hook.bash');
  await writeFile(hookPath, hook);
  await writeFile(join(dir, 'run-hook.bash'),
    `while [ ! -s ${JSON.stringify(shellPidFile)} ]; do :; done\nsource ${JSON.stringify(hookPath)}\n`);
  await writeFile(shellPidFile, '123');
  const direct = await run(process.execPath, [fileURLToPath(new URL('./df-interactive-sessions.mjs', import.meta.url)),
    'claim', '123', 't1', 'sp-role', 'CTO', '--state-dir', stateDir, '--hc', hc,
    '--boot-id', realBoot]).catch(error => error);
  assert.equal(direct.stdout?.trim(), SESSION, direct.stderr);
  // Restore the unconsumed one-shot claim for the hook itself.
  await writeFile(join(stateDir, 'armed.json'), JSON.stringify({
    bootId: realBoot,
    snapshot: { at: Date.now() - 1000, bootId: BOOT_BEFORE, roles: [entry] },
    consumed: [],
  }));
  await writeFile(shellPidFile, '');
  const child = execFile('bash', ['-i', join(dir, 'run-hook.bash')], {
    env: { ...process.env, HC_TERMINAL_ID: 't1' },
  }, error => { child.done = error ?? null; });
  await writeFile(shellPidFile, String(child.pid));
  await new Promise((resolve, reject) => {
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`hook exited ${code}`)));
    child.on('error', reject);
  });
  assert.deepEqual((await readFile(argvLog, 'utf8')).trim().split('\n'),
    ['--resume', SESSION, '--dangerously-skip-permissions']);
  assert.match(hook, /HC_TERMINAL_ID:-/);
  assert.doesNotMatch(hook, /\$\{![^}]*ADDRESS/);
});
