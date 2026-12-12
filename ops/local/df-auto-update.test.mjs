import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { attemptRecordBusy, compareVersions, controllerDaemonBusy, controllerDaemonStateDir,
  findBusyProcesses, isControllerDaemonLine, normalizeOptions, parseCli, runAutoUpdate } from './df-auto-update.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'df-auto-update-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const stateFile = join(root, 'state', 'auto-update.json');
  await mkdir(join(repo, 'ops/memory-index'), { recursive: true });
  await writeFile(join(repo, 'ops/memory-index/gitmark.py'), '# test gitmark\n');
  await mkdir(join(home, '.npm-global/lib/node_modules/bb-app'), { recursive: true });
  await writeFile(join(home, '.npm-global/lib/node_modules/bb-app/package.json'), '{"version":"1.0.0"}\n');
  await mkdir(join(home, '.npm-global/lib/node_modules/@mariozechner/pi-coding-agent'), { recursive: true });
  await writeFile(join(home, '.npm-global/lib/node_modules/@mariozechner/pi-coding-agent/package.json'), '{"version":"2.0.0"}\n');
  await mkdir(join(home, '.npm-global/bin'), { recursive: true });
  await writeFile(join(home, '.npm-global/bin/bb'), '#!/bin/sh\n');
  await mkdir(join(repo, '.gitmark'), { recursive: true });
  await writeFile(join(repo, '.gitmark/index.db'), '0');
  return { root, home, repo, stateFile, pendingFile: join(root, 'state', 'auto-update-pending.json'), hubDocs: join(root, 'hub-docs') };
}

function isMutating([command, args]) {
  const line = [command, ...args].join(' ');
  return args[0] === 'update' ||
    command === 'script' && args[1] === 'devin update' ||
    line.includes('bb updates apply') ||
    line.includes('bb plugin update --all') ||
    args[0] === 'install' ||
    line.includes('git -C') && (args.includes('fetch') || args.includes('pull') || args.includes('reset')) ||
    line.includes('systemctl --user restart') ||
    line.includes('gitmark.py index');
}

const idleProcesses = '1 /sbin/init';

function fakeHarness(env, overrides = {}) {
  const calls = [];
  let agyVersion = 'agy 1.0.0';
  let devinVersion = 'devin 1.0.0';
  let bbVersion = 'bb 1.0.0';
  let piVersion = '2.0.0';
  let head = 'a'.repeat(40);
  const versions = { 'bb-app': '1.1.0', '@mariozechner/pi-coding-agent': '2.1.0' };
  const writePackage = async (pkg, version) => {
    const file = join(env.home, '.npm-global/lib/node_modules', ...pkg.split('/'), 'package.json');
    await writeFile(file, `${JSON.stringify({ version })}\n`);
  };
  const runner = async (command, args = [], options = {}) => {
    calls.push([command, args, options]);
    const line = [command, ...args].join(' ');
    const ok = stdout => ({ code: 0, stdout, stderr: '' });
    if (command === 'ps') return ok(idleProcesses);
    if (args[0] === '--version' && command === 'agy') return ok(`${agyVersion}\n`);
    if (args[0] === '--version' && command === 'devin') return ok(`${devinVersion}\n`);
    if (args[0] === '--version' && command === 'bb') return ok(`${bbVersion}\n`);
    if (args[0] === '--version' && command === 'pi') return ok(`${piVersion}\n`);
    if (command === 'agy' && args[0] === 'update') {
      if (overrides.failAgy) return { code: 1, stdout: '', stderr: 'agy failed' };
      agyVersion = 'agy 1.1.0';
      return ok('updated\n');
    }
    if (command === 'devin' && args[0] === 'update') {
      devinVersion = 'devin 1.1.0';
      return ok('updated\n');
    }
    if (command === 'script' && args[1] === 'devin update') {
      devinVersion = 'devin 1.1.0';
      return ok('updated\n');
    }
    if (command === 'pi' && args[0] === 'update') {
      piVersion = '2.1.0';
      return ok('updated\n');
    }
    if (command === 'bb' && (line === 'bb updates apply' || line === 'bb plugin update --all --yes')) {
      bbVersion = 'bb 1.1.0';
      return ok('updated\n');
    }
    if (command === 'npm' && args[0] === 'view') return ok(`${versions[args[1]]}\n`);
    if (command === 'npm' && args[0] === 'install') {
      const at = args[2].lastIndexOf('@');
      await writePackage(args[2].slice(0, at), args[2].slice(at + 1));
      return ok('installed\n');
    }
    if (command.endsWith('/bin/bb') && args[0] === '--version') return ok('bb-app smoke\n');
    if (command === 'systemctl') return ok('restarted\n');
    if (command === 'git') {
      const gitArgs = args.slice(2);
      const key = gitArgs.join(' ');
      if (key === 'rev-parse --is-inside-work-tree') return ok('true\n');
      if (key === 'status --porcelain') return ok(overrides.dirty ? ' M dirty-file\n' : '');
      if (key === 'rev-parse --abbrev-ref --symbolic-full-name @{u}') return ok('origin/main\n');
      if (key === 'rev-parse HEAD') return ok(`${head}\n`);
      if (key === 'fetch --prune' || key === 'pull --ff-only') {
        if (key === 'pull --ff-only') head = 'b'.repeat(40);
        return ok('');
      }
    }
    if (command === 'python3' && args[1] === 'index') {
      const db = join(args[2], '.gitmark/index.db');
      if (args[2] === env.repo) await writeFile(db, `indexed-${calls.length}`);
      return ok('indexed\n');
    }
    return { code: 127, stdout: '', stderr: `unexpected command: ${line}` };
  };
  return {
    calls,
    runner,
    // These fixtures count update I/O only. Radar integration below uses a
    // dedicated fixture for installed help, OpenRPC and registry queries.
    radarRunner: async () => ({ code: 127 }),
    homedir: env.home,
    processList: overrides.processList ?? idleProcesses,
    commandExists: async command => (overrides.commands ?? ['agy', 'devin', 'bb', 'python3']).includes(command),
  };
}

function options(env, role, extra = {}) {
  return { role, repo: env.repo, stateFile: env.stateFile, hubDocs: env.hubDocs, ...extra };
}

test('CLI parses drain-only and pending-file; defaults stay beside the state file', () => {
  const custom = join(tmpdir(), 'custom-auto-update-pending.json');
  const parsed = parseCli(['--role', 'worker', '--drain-only', '--pending-file', custom]);
  assert.equal(parsed.drainOnly, true);
  assert.equal(normalizeOptions(parsed).pendingFile, custom);
  assert.throws(() => normalizeOptions({ ...parsed, pendingFile: 'relative' }), /absolute/);
  assert.throws(() => normalizeOptions({ ...parsed, pendingFile: '~/relative' }), /absolute/);

  const defaults = normalizeOptions(parseCli(['--role', 'worker']));
  assert.equal(defaults.drainOnly, false);
  assert.equal(defaults.pendingFile, join(dirname(defaults.stateFile), 'auto-update-pending.json'));
});

function componentsByName(report) {
  return Object.fromEntries(report.components.map(component => [component.name, component]));
}

function commandLines(calls) {
  return calls.map(([command, args]) => [command, ...args].join(' '));
}

async function fileSnapshot(file) {
  try {
    const [content, meta] = await Promise.all([readFile(file, 'utf8'), stat(file)]);
    return { exists: true, content, ino: meta.ino, mode: meta.mode & 0o777 };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, content: null, ino: null, mode: null };
    throw error;
  }
}

function assertNoToolMutation(calls, tool) {
  const lines = commandLines(calls);
  if (tool === 'pi') {
    assert.ok(!lines.some(line => line === 'pi update' ||
      line.includes('npm install -g @mariozechner/pi-coding-agent@') ||
      line.includes('npm install -g @earendil-works/pi-coding-agent@')));
  } else if (tool === 'devin') {
    assert.ok(!lines.some(line => line === 'devin update' || line === 'script -qefc devin update /dev/null'));
  } else {
    assert.ok(!lines.some(line => line === `${tool} update`));
  }
}

for (const [line, tool] of [
  ['123 /usr/local/bin/agy worker', 'agy'],
  ['456 /opt/devin/devin run', 'devin'],
  ['/opt/devin/devin run --runtime hc', 'devin'],
  ['123 /usr/local/bin/pi --print task', 'pi'],
  ['123 node /bin/pi-acp', 'pi'],
]) {
  test(`busy ${tool} defers that tool and the bb-app install: ${line}`, async t => {
    const env = await fixture(t);
    const harness = fakeHarness(env, { processList: line });
    const report = await runAutoUpdate(options(env, 'hub'), harness);
    assert.equal(report.drainOnly, false);
    assert.equal(report.busy, true);
    assert.equal(report.ok, true);
    assert.equal(report.status, 'partial_deferred');
    assert.deepEqual(findBusyProcesses(line), [line]);
    assert.deepEqual(report.busyProcesses, [tool]);
    assert.deepEqual(report.pending, [tool, 'bb-app'].sort());

    const byName = componentsByName(report);
    assert.equal(byName[tool].status, 'deferred_busy');
    for (const name of ['agy', 'devin', 'pi', 'bb', 'darkfactory', 'gitmark'].filter(name => name !== tool)) {
      assert.equal(byName[name].status, 'updated', name);
    }
    assert.equal(byName['bb-app'].status, 'deferred_busy');
    assert.equal(byName['bb-app'].restart, 'deferred_busy');
    assert.equal(byName['bb-app'].note, 'install deferred: active work detected before install');
    assert.equal(byName['bb-app'].before, '1.0.0');
    assert.equal(byName['bb-app'].after, byName['bb-app'].before);
    assertNoToolMutation(harness.calls, tool);
    assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install' &&
      args.some(arg => arg.startsWith('bb-app@'))));
    assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));

    const persisted = JSON.parse(await readFile(env.stateFile, 'utf8'));
    assert.deepEqual(persisted, report);
  });
}

test('active process reports contain only deduplicated scopes, never commands, prompts or credentials', async t => {
  const env = await fixture(t);
  const processList = [
    '41 hc send target internal-payload',
    '42 /opt/codex exec resume private-session',
    '43 node /apps/@openai/codex/bin/codex.js --config private-value',
    '44 /opt/devin run private-prompt',
  ].join('\n');
  const harness = fakeHarness(env, { processList });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  assert.equal(report.busy, true);
  assert.deepEqual(report.busyProcesses, ['@openai/codex', 'devin', 'runtime']);
  assert.equal(componentsByName(report).devin.status, 'deferred_busy');
  assert.equal(componentsByName(report).darkfactory.status, 'deferred_busy');
  const state = await readFile(env.stateFile, 'utf8');
  assert.deepEqual(JSON.parse(state), report);
  const pending = await readFile(env.pendingFile, 'utf8');
  assert.doesNotMatch(state + pending, /internal-payload|private-|\/opt\/|\/apps\/|--config/);
});

test('controller daemon detection parses --state forms and attempt phase conservatively', async t => {
  const env = await fixture(t);
  const stateDir = join(env.root, 'daemon-state');
  await mkdir(stateDir, { recursive: true });
  const spaced = `999 node /factory/board_pipeline/run-isolated.mjs --execute --daemon --state ${stateDir}`;
  const equals = `999 node /factory/ops/factory-run.mjs --daemon --state=${stateDir}`;
  assert.equal(isControllerDaemonLine(spaced), true);
  assert.equal(isControllerDaemonLine(equals), true);
  assert.equal(controllerDaemonStateDir(spaced), stateDir);
  assert.equal(controllerDaemonStateDir(equals), stateDir);
  assert.equal(isControllerDaemonLine('999 node /factory/board_pipeline/run-isolated.mjs --execute'), false);
  assert.equal(isControllerDaemonLine('999 node /factory/other.mjs --daemon'), false);

  assert.equal(attemptRecordBusy(null), false);
  assert.equal(attemptRecordBusy({ phase: 'idle' }), false);
  assert.equal(attemptRecordBusy({ phase: 'working' }), true);
  assert.equal(attemptRecordBusy({}), true);

  assert.equal(await controllerDaemonBusy(spaced), false);
  await writeFile(join(stateDir, 'attempt.json'), 'null');
  assert.equal(await controllerDaemonBusy(spaced), false);
  await writeFile(join(stateDir, 'attempt.json'), '{"phase":"idle"}');
  assert.equal(await controllerDaemonBusy(spaced), false);
  await writeFile(join(stateDir, 'attempt.json'), '{"phase":"working"}');
  assert.equal(await controllerDaemonBusy(spaced), true);
  await writeFile(join(stateDir, 'attempt.json'), '{broken');
  assert.equal(await controllerDaemonBusy(spaced), true);
  assert.equal(await controllerDaemonBusy('999 node /factory/board_pipeline/run-isolated.mjs --daemon'), true);
  assert.equal(await controllerDaemonBusy('999 node /factory/board_pipeline/run-isolated.mjs --daemon --state relative'), true);
});

test('continuously running idle controller daemons do not defer updates', async t => {
  const env = await fixture(t);
  for (const controller of ['run-isolated.mjs', 'factory-run.mjs']) {
    const stateDir = join(env.root, `daemon-state-${controller}`);
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, 'attempt.json'), 'null');
    const processList = `999 node /factory/${controller} --execute --daemon --runtime hc --state ${stateDir}`;
    const harness = fakeHarness(env, { processList });
    const report = await runAutoUpdate(options(env, 'hub'), harness);
    assert.equal(report.busy, false, controller);
    assert.notEqual(report.status, 'deferred_busy', controller);
    assert.ok(harness.calls.filter(isMutating).length > 0, controller);
  }
});

function assertFactoryControllerDeferral(report, harness, processList) {
  assert.equal(report.status, 'partial_deferred');
  assert.equal(report.busy, true);
  assert.equal(report.ok, true);
  assert.deepEqual(findBusyProcesses(processList), [processList]);
  assert.deepEqual(report.busyProcesses, ['runtime']);
  assert.deepEqual(report.pending, ['bb-app', 'darkfactory', 'gitmark']);
  const byName = componentsByName(report);
  for (const name of ['agy', 'devin', 'bb', 'pi']) assert.equal(byName[name].status, 'updated', name);
  assert.equal(byName.darkfactory.status, 'deferred_busy');
  assert.equal(byName.gitmark.status, 'deferred_busy');
  assert.equal(byName['bb-app'].status, 'deferred_busy');
  assert.equal(byName['bb-app'].restart, 'deferred_busy');
  assert.equal(byName['bb-app'].note, 'install deferred: active work detected before install');
  assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.some(arg => arg.startsWith('bb-app@'))));
  assert.ok(!harness.calls.some(([command, args]) => command === 'git' &&
    (args.includes('fetch') || args.includes('pull') || args.includes('reset'))));
  assert.ok(!harness.calls.some(([command, args]) => command === 'python3' && args.includes('index')));
  assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));
}

test('controller daemon with an active attempt phase defers updates', async t => {
  const env = await fixture(t);
  const stateDir = join(env.root, 'daemon-state-active');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'attempt.json'), '{"phase":"working"}');
  const processList = `999 node /factory/board_pipeline/run-isolated.mjs --execute --daemon --state ${stateDir}`;
  const harness = fakeHarness(env, { processList });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  assertFactoryControllerDeferral(report, harness, processList);
});

test('non-daemon controller workers remain busy even when their attempt is idle', async t => {
  const env = await fixture(t);
  const stateDir = join(env.root, 'worker-state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, 'attempt.json'), '{"phase":"idle"}');
  const processList = `999 node /factory/board_pipeline/run-isolated.mjs --execute --state ${stateDir}`;
  const harness = fakeHarness(env, { processList });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  assertFactoryControllerDeferral(report, harness, processList);
});

for (const processList of [
  '999 node /factory/ops/factory-run.mjs --execute --runtime hc',
  'node /factory/ops/factory-run.mjs --worker devin',
  '999 node /factory/ops/factory-benchmark.mjs',
  '999 node /factory/board_pipeline/daemon.mjs',
]) {
  test(`factory controller variant defers repository and bb-app install obligations: ${processList}`, async t => {
    const env = await fixture(t);
    const harness = fakeHarness(env, { processList });
    const report = await runAutoUpdate(options(env, 'hub'), harness);
    assertFactoryControllerDeferral(report, harness, processList);
  });
}

for (const scan of [
  ['failed', { code: 1, stdout: '', stderr: 'ps unavailable' }],
  ['empty', { code: 0, stdout: '', stderr: '' }],
]) {
  for (const force of [false, true]) {
    test(`process scan ${scan[0]} is fail-closed and queues exactly applicable updates (force=${force})`, async t => {
      const env = await fixture(t);
      const harness = fakeHarness(env);
      delete harness.processList;
      const originalRunner = harness.runner;
      harness.runner = async (command, args = [], runnerOptions = {}) => {
        if (command === 'ps') {
          harness.calls.push([command, args, runnerOptions]);
          return scan[1];
        }
        return originalRunner(command, args, runnerOptions);
      };
      const report = await runAutoUpdate(options(env, 'hub', { force }), harness);
      const applicable = ['agy', 'devin', 'bb', 'bb-app', 'pi', 'darkfactory', 'gitmark'].sort();
      assert.equal(report.status, 'deferred_busy');
      assert.notEqual(report.status, 'partial_deferred');
      assert.equal(report.busy, true);
      assert.equal(report.ok, true);
      assert.deepEqual(report.busyProcesses, ['process_scan_unavailable']);
      assert.deepEqual(report.pending, applicable);
      assert.ok(harness.calls.length > 0);
      assert.ok(harness.calls.every(([command]) => command === 'ps'));

      const queue = JSON.parse(await readFile(env.pendingFile, 'utf8'));
      assert.equal(queue.version, 1);
      assert.equal(typeof queue.updatedAt, 'string');
      assert.deepEqual(Object.keys(queue.items).sort(), applicable);
      for (const name of applicable) {
        assert.equal(typeof queue.items[name].reason, 'string');
        assert.equal(typeof queue.items[name].queuedAt, 'string');
      }
      assert.equal((await stat(env.pendingFile)).mode & 0o777, 0o600);
    });
  }
}

for (const queueCase of [
  ['missing', null],
  ['zero-byte', ''],
  ['empty-items', '{"version":1,"items":{}}\n'],
]) {
  test(`drain-only ${queueCase[0]} queue is a no-op without scanning or writing`, async t => {
    const env = await fixture(t);
    const customPending = join(env.root, 'state', 'custom-pending.json');
    await mkdir(dirname(env.stateFile), { recursive: true });
    const sentinel = '{"sentinel":"keep-me"}\n';
    await writeFile(env.stateFile, sentinel, { mode: 0o600 });
    if (queueCase[1] !== null) await writeFile(customPending, queueCase[1], { mode: 0o600 });

    const harness = fakeHarness(env);
    let processScans = 0, activeProbes = 0;
    harness.processList = () => { processScans += 1; return idleProcesses; };
    harness.checkActiveBusy = async () => { activeProbes += 1; return false; };
    harness.pathExists = harness.commandExists = () => { throw Error('unexpected probe'); };
    const stateBefore = await fileSnapshot(env.stateFile);
    const pendingBefore = await fileSnapshot(customPending);

    const report = await runAutoUpdate(options(env, 'worker', {
      drainOnly: true,
      pendingFile: customPending,
    }), harness);
    assert.equal(report.status, 'noop_empty_queue');
    assert.deepEqual(report.components, []);
    assert.deepEqual(report.pending, []);
    assert.equal(report.busy, false);
    assert.deepEqual(report.busyProcesses, []);
    assert.equal(report.ok, true);
    assert.equal(report.drainOnly, true);
    assert.equal(processScans, 0);
    assert.equal(activeProbes, 0);
    assert.equal(harness.calls.length, 0);
    assert.deepEqual(await fileSnapshot(env.stateFile), stateBefore);
    assert.deepEqual(await fileSnapshot(customPending), pendingBefore);
  });
}

test('drain-only corrupt queue fails closed without calls or mutations', async t => {
  const env = await fixture(t);
  const customPending = join(env.root, 'state', 'custom-pending.json');
  await mkdir(dirname(env.stateFile), { recursive: true });
  const sentinel = '{"sentinel":"keep-me"}\n';
  await writeFile(env.stateFile, sentinel, { mode: 0o600 });
  await writeFile(customPending, '{bad json\n', { mode: 0o600 });
  const harness = fakeHarness(env);
  let processScans = 0, activeProbes = 0;
  harness.processList = () => { processScans += 1; return idleProcesses; };
  harness.checkActiveBusy = async () => { activeProbes += 1; return false; };
  const stateBefore = await fileSnapshot(env.stateFile);
  const pendingBefore = await fileSnapshot(customPending);

  const report = await runAutoUpdate(options(env, 'worker', {
    drainOnly: true,
    pendingFile: customPending,
  }), harness);
  assert.equal(report.ok, false);
  assert.equal(report.drainOnly, true);
  assert.equal(processScans, 0);
  assert.equal(activeProbes, 0);
  assert.equal(harness.calls.length, 0);
  assert.deepEqual(await fileSnapshot(env.stateFile), stateBefore);
  assert.deepEqual(await fileSnapshot(customPending), pendingBefore);
});

async function readPendingQueue(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

function assertQueueShape(queue, names) {
  assert.equal(queue.version, 1);
  assert.equal(typeof queue.updatedAt, 'string');
  assert.deepEqual(Object.keys(queue.items).sort(), names.slice().sort());
  for (const name of names) {
    assert.equal(typeof queue.items[name].reason, 'string');
    assert.equal(typeof queue.items[name].queuedAt, 'string');
  }
}

async function assertAtomicRewriteWhenChanged(file, before) {
  const after = await fileSnapshot(file);
  assert.equal(after.exists, true);
  if (after.content !== before.content) assert.notEqual(after.ino, before.ino);
  return after;
}

test('pending drain retains queuedAt, atomically rewrites, consumes only obligations, then noops', async t => {
  const env = await fixture(t);
  const busyLine = '123 /usr/local/bin/agy worker';
  let mode = 'seed';
  let seedScans = 0;
  let installCompleted = false;
  const harness = fakeHarness(env, {
    processList: () => {
      if (mode === 'busy') return busyLine;
      if (mode === 'unavailable') throw new Error('scan unavailable');
      if (mode === 'idle') return idleProcesses;
      seedScans += 1;
      return seedScans === 1 || installCompleted ? busyLine : idleProcesses;
    },
  });
  const originalRunner = harness.runner;
  harness.runner = async (command, args = [], runnerOptions = {}) => {
    const result = await originalRunner(command, args, runnerOptions);
    if (command === 'npm' && args[0] === 'install' && args.includes('bb-app@1.1.0')) installCompleted = true;
    return result;
  };

  const seeded = await runAutoUpdate(options(env, 'hub'), harness);
  assert.equal(seeded.status, 'partial_deferred');
  assert.deepEqual(seeded.pending, ['agy', 'bb-app']);
  let queue = await readPendingQueue(env.pendingFile);
  assertQueueShape(queue, ['agy', 'bb-app']);
  assert.equal(queue.items['bb-app'].reason, 'restart_deferred_busy');
  mode = 'busy';
  const originalQueuedAt = {
    agy: queue.items.agy.queuedAt,
    bbApp: queue.items['bb-app'].queuedAt,
  };
  assert.equal((await stat(env.pendingFile)).mode & 0o777, 0o600);
  let queueSnapshot = await fileSnapshot(env.pendingFile);

  const beforeBusyDrain = harness.calls.length;
  const busyDrain = await runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness);
  assert.equal(busyDrain.drainOnly, true);
  assert.equal(busyDrain.busy, true);
  assert.deepEqual(busyDrain.pending, ['agy', 'bb-app']);
  assert.deepEqual(busyDrain.components.map(component => component.name).sort(), ['agy', 'bb-app']);
  queue = await readPendingQueue(env.pendingFile);
  assertQueueShape(queue, ['agy', 'bb-app']);
  assert.equal(queue.items.agy.queuedAt, originalQueuedAt.agy);
  assert.equal(queue.items['bb-app'].queuedAt, originalQueuedAt.bbApp);
  queueSnapshot = await assertAtomicRewriteWhenChanged(env.pendingFile, queueSnapshot);
  const busyDrainCalls = harness.calls.slice(beforeBusyDrain);
  assert.ok(!busyDrainCalls.some(isMutating));
  assert.ok(!busyDrainCalls.some(([command]) =>
    ['devin', 'bb', 'pi', 'git', 'python3', 'systemctl', 'script'].includes(command)));

  mode = 'unavailable';
  const forcedScanFailure = await runAutoUpdate(options(env, 'hub', { force: true, drainOnly: true }), harness);
  assert.equal(forcedScanFailure.status, 'deferred_busy');
  queue = await readPendingQueue(env.pendingFile);
  assertQueueShape(queue, ['agy', 'bb-app']);
  assert.equal(queue.items['bb-app'].queuedAt, originalQueuedAt.bbApp);
  queueSnapshot = await assertAtomicRewriteWhenChanged(env.pendingFile, queueSnapshot);

  mode = 'idle';
  const beforeIdleDrain = harness.calls.length;
  const idleDrain = await runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness);
  assert.equal(idleDrain.drainOnly, true);
  assert.equal(idleDrain.busy, false);
  assert.equal(idleDrain.ok, true);
  assert.deepEqual(idleDrain.pending, []);
  assert.deepEqual(idleDrain.components.map(component => component.name).sort(), ['agy', 'bb-app']);
  const idleDrainCalls = harness.calls.slice(beforeIdleDrain);
  const restartCalls = idleDrainCalls.filter(([command, args]) => command === 'systemctl' &&
    args.join(' ') === '--user restart darkfactory-daemon*.service control-room.service bb-hub.service');
  assert.equal(restartCalls.length, 1);
  assert.equal(idleDrainCalls.filter(([command, args]) => command === 'agy' && args[0] === 'update').length, 1);
  assert.equal(idleDrainCalls.filter(([command, args]) => command === 'npm' && args[0] === 'install').length, 0);
  assert.ok(!idleDrainCalls.some(([command]) => ['devin', 'bb', 'pi', 'git', 'python3', 'script', 'npm'].includes(command)));

  queue = await readPendingQueue(env.pendingFile);
  assert.equal(queue.version, 1);
  assert.deepEqual(queue.items, {});
  assert.equal((await stat(env.pendingFile)).mode & 0o777, 0o600);
  await assertAtomicRewriteWhenChanged(env.pendingFile, queueSnapshot);
  assert.deepEqual(JSON.parse(await readFile(env.stateFile, 'utf8')), idleDrain);

  const beforeNoop = harness.calls.length;
  const noop = await runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness);
  assert.equal(noop.status, 'noop_empty_queue');
  assert.deepEqual(noop.components, []);
  assert.deepEqual(noop.pending, []);
  assert.equal(noop.busy, false);
  assert.equal(noop.ok, true);
  assert.equal(harness.calls.length, beforeNoop);
});

test('fresh busy dry-run does not publish phantom pending obligations', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env, { processList: '123 /usr/local/bin/agy worker' });
  const report = await runAutoUpdate(options(env, 'hub', { dryRun: true }), harness);
  assert.equal(report.status, 'dry_run');
  assert.equal(report.busy, true);
  assert.deepEqual(report.pending, []);
  assert.equal((await fileSnapshot(env.pendingFile)).exists, false);
});

test('drain-only dry-run reports an existing queue without consuming or mutating it', async t => {
  const env = await fixture(t);
  let processList = '123 /usr/local/bin/agy worker';
  const harness = fakeHarness(env, { processList: () => processList });
  await runAutoUpdate(options(env, 'hub'), harness);
  const before = await fileSnapshot(env.pendingFile);
  const queued = await readPendingQueue(env.pendingFile);
  assertQueueShape(queued, ['agy', 'bb-app']);
  processList = idleProcesses;

  const beforeCalls = harness.calls.length;
  const report = await runAutoUpdate(options(env, 'hub', { drainOnly: true, dryRun: true }), harness);
  assert.equal(report.dryRun, true);
  assert.equal(report.drainOnly, true);
  assert.deepEqual(report.pending, ['agy', 'bb-app']);
  assert.equal(harness.calls.slice(beforeCalls).filter(isMutating).length, 0);
  assert.equal(harness.calls.slice(beforeCalls).filter(([command, args]) =>
    (command === 'agy' && args[0] === 'update') ||
    (command === 'systemctl' && args.includes('restart'))).length, 0);
  assert.deepEqual(await fileSnapshot(env.pendingFile), before);
});

test('drain-only dry-run keeps skipped_missing obligations visible without consuming them', async t => {
  const env = await fixture(t);
  let processList = '123 /usr/local/bin/agy worker';
  const harness = fakeHarness(env, { processList: () => processList });
  await runAutoUpdate(options(env, 'hub'), harness);
  const before = await fileSnapshot(env.pendingFile);
  processList = idleProcesses;
  harness.commandExists = async command => ['devin', 'bb', 'python3'].includes(command);

  const report = await runAutoUpdate(options(env, 'hub', { drainOnly: true, dryRun: true }), harness);
  assert.equal(report.status, 'dry_run');
  assert.equal(componentsByName(report).agy.status, 'skipped_missing');
  assert.deepEqual(report.pending, ['agy', 'bb-app']);
  assert.deepEqual(await fileSnapshot(env.pendingFile), before);
});

test('concurrent drains serialize exactly one queue consumption and restart', async t => {
  const env = await fixture(t);
  let processList = '123 /usr/local/bin/agy worker';
  const harness = fakeHarness(env, { processList: () => processList });
  const seeded = await runAutoUpdate(options(env, 'hub'), harness);
  assert.deepEqual(seeded.pending, ['agy', 'bb-app']);
  processList = idleProcesses;

  const beforeCalls = harness.calls.length;
  const results = await Promise.all([
    runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness),
    runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness),
  ]);
  assert.deepEqual(results.map(report => report.status).sort(), ['noop_empty_queue', 'ok']);
  const drainCalls = harness.calls.slice(beforeCalls);
  assert.equal(drainCalls.filter(([command, args]) => command === 'systemctl' &&
    args.join(' ') === '--user restart darkfactory-daemon*.service control-room.service bb-hub.service').length, 1);
  assert.deepEqual((await readPendingQueue(env.pendingFile)).items, {});
});

for (const role of ['laptop', 'brain', 'hub', 'worker']) {
  test(`dry-run plans applicable components for role ${role} without mutations`, async t => {
    const env = await fixture(t);
    const harness = fakeHarness(env);
    const report = await runAutoUpdate(options(env, role, { dryRun: true }), harness);
    assert.equal(report.status, 'dry_run');
    assert.equal(report.ok, true);
    const byName = Object.fromEntries(report.components.map(component => [component.name, component]));
    for (const name of ['agy', 'devin', 'pi', 'darkfactory', 'gitmark']) {
      assert.equal(byName[name].status, 'dry_run', `${role}/${name}`);
    }
    const bbEnabled = ['laptop', 'hub'].includes(role);
    assert.equal(byName.bb.status, bbEnabled ? 'dry_run' : 'skipped_role');
    assert.equal(byName['bb-app'].status, bbEnabled ? 'dry_run' : 'skipped_role');
    if (bbEnabled) {
      assert.deepEqual(byName.bb.planned, ['bb plugin update --all --yes']);
    } else {
      assert.equal(byName.bb.before, null);
      assert.equal(byName.bb.after, null);
      assert.ok(!harness.calls.some(([command]) => command === 'bb'));
    }
    if (role === 'laptop') assert.ok(!byName['bb-app'].planned.some(line => line.startsWith('systemctl ')));
    if (role === 'hub') assert.ok(byName['bb-app'].planned.some(line => line.startsWith('systemctl ')));
    assert.ok(byName.pi.planned.includes(`npm install -g @mariozechner/pi-coding-agent@2.1.0 --prefix ${join(env.home, '.npm-global')}`));
    assert.equal(harness.calls.filter(isMutating).length, 0);
  });
}

async function selfManagedPiFixture(env, { removeNpm = true, marker = true } = {}) {
  if (removeNpm) {
    await rm(join(env.home, '.npm-global/lib/node_modules/@mariozechner/pi-coding-agent/package.json'), { force: true });
  }
  if (marker) {
    await mkdir(join(env.home, '.pi/agent/install'), { recursive: true });
    await writeFile(join(env.home, '.pi/agent/install/current-version'), 'self-managed\n');
  }
}

function piCommands(command) {
  return ['agy', 'devin', 'bb', 'python3', ...(command ? ['pi'] : [])];
}

test('self-managed pi uses pi update and reports pi --version versions', async t => {
  const env = await fixture(t);
  await selfManagedPiFixture(env);
  const harness = fakeHarness(env, { commands: piCommands(true) });
  const report = await runAutoUpdate(options(env, 'worker'), harness);
  const pi = componentsByName(report).pi;
  assert.equal(pi.status, 'updated');
  assert.equal(pi.before, '2.0.0');
  assert.equal(pi.after, '2.1.0');
  assert.equal(harness.calls.filter(([command, args]) => command === 'pi' && args[0] === '--version').length, 2);
  assert.equal(harness.calls.filter(([command, args]) => command === 'pi' && args[0] === 'update').length, 1);
  assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.some(arg => arg.includes('pi-coding-agent'))));
});

test('self-managed pi dry-run plans exactly pi update without invoking it', async t => {
  const env = await fixture(t);
  await selfManagedPiFixture(env);
  const harness = fakeHarness(env, { commands: piCommands(true) });
  const report = await runAutoUpdate(options(env, 'worker', { dryRun: true }), harness);
  const pi = componentsByName(report).pi;
  assert.equal(pi.status, 'dry_run');
  assert.deepEqual(pi.planned, ['pi update']);
  assert.ok(!harness.calls.some(([command, args]) => command === 'pi' && args[0] === 'update'));
  assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install'));
});

test('busy self-managed pi is queued without losing the restart obligation', async t => {
  const env = await fixture(t);
  await selfManagedPiFixture(env);
  const line = '123 /usr/local/bin/pi --print task';
  const harness = fakeHarness(env, { commands: piCommands(true), processList: line });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  assert.equal(componentsByName(report).pi.status, 'deferred_busy');
  assert.deepEqual(report.pending, ['bb-app', 'pi']);
  const queue = JSON.parse(await readFile(env.pendingFile, 'utf8'));
  assert.equal(typeof queue.items.pi.reason, 'string');
  assert.equal(typeof queue.items.pi.queuedAt, 'string');
  assert.ok(!harness.calls.some(([command, args]) => command === 'pi' && args[0] === 'update'));
});

for (const [label, marker, command] of [
  ['without the current-version marker', false, true],
  ['without the pi command', true, false],
]) {
  test(`self-managed pi is skipped missing ${label}`, async t => {
    const env = await fixture(t);
    await selfManagedPiFixture(env, { marker });
    const harness = fakeHarness(env, { commands: piCommands(command) });
    const report = await runAutoUpdate(options(env, 'worker'), harness);
    assert.equal(componentsByName(report).pi.status, 'skipped_missing');
    assert.ok(!harness.calls.some(([cmd, args]) => cmd === 'pi' && args[0] === 'update'));
  });
}

test('npm-managed pi wins when both npm and self-managed layouts exist', async t => {
  const env = await fixture(t);
  await selfManagedPiFixture(env, { removeNpm: false });
  const harness = fakeHarness(env, { commands: piCommands(true) });
  const report = await runAutoUpdate(options(env, 'worker'), harness);
  assert.equal(componentsByName(report).pi.status, 'updated');
  assert.ok(!harness.calls.some(([command, args]) => command === 'pi' && args[0] === 'update'));
  assert.ok(harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.includes('@mariozechner/pi-coding-agent@2.1.0')));
});

for (const scriptAvailable of [true, false]) {
  test(`devin update uses exactly one update form (script available: ${scriptAvailable})`, async t => {
    const env = await fixture(t);
    const commands = ['agy', 'devin', 'bb', 'python3', ...(scriptAvailable ? ['script'] : [])];
    const harness = fakeHarness(env, { commands });
    const report = await runAutoUpdate(options(env, 'worker'), harness);
    const devin = componentsByName(report).devin;
    assert.equal(devin.status, 'updated');
    assert.equal(devin.before, 'devin 1.0.0');
    assert.equal(devin.after, 'devin 1.1.0');
    const direct = harness.calls.filter(([command, args]) => command === 'devin' && args[0] === 'update');
    const scripted = harness.calls.filter(([command, args]) => command === 'script' && args[1] === 'devin update');
    assert.equal(direct.length, scriptAvailable ? 0 : 1);
    assert.equal(scripted.length, scriptAvailable ? 1 : 0);
    if (scriptAvailable) {
      assert.deepEqual(scripted[0][1], ['-qefc', 'devin update', '/dev/null']);
      const envOption = scripted[0][2].env;
      assert.equal(envOption.TERM, 'dumb');
      assert.equal(envOption.CI, '1');
      assert.equal(envOption.NO_COLOR, '1');
    }
  });
}

test('devin dry-run plans devin update and invokes neither update form', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env, { commands: ['agy', 'devin', 'bb', 'python3', 'script'] });
  const report = await runAutoUpdate(options(env, 'worker', { dryRun: true }), harness);
  const devin = componentsByName(report).devin;
  assert.equal(devin.status, 'dry_run');
  assert.deepEqual(devin.planned, ['devin update']);
  assert.equal(harness.calls.filter(([command, args]) => command === 'devin' && args[0] === 'update').length, 0);
  assert.equal(harness.calls.filter(([command, args]) => command === 'script' && args[1] === 'devin update').length, 0);
});

for (const role of ['laptop', 'hub']) {
  test(`bb uses only the plugin update command on ${role} in dry-run and real runs`, async t => {
    const env = await fixture(t);
    const dryHarness = fakeHarness(env);
    const dry = await runAutoUpdate(options(env, role, { dryRun: true }), dryHarness);
    assert.equal(componentsByName(dry).bb.status, 'dry_run');
    assert.deepEqual(componentsByName(dry).bb.planned, ['bb plugin update --all --yes']);
    assert.ok(!commandLines(dryHarness.calls).includes('bb updates apply'));
    assert.equal(dryHarness.calls.filter(([command, args]) => command === 'bb' &&
      args.join(' ') === 'plugin update --all --yes').length, 0);

    const realEnv = await fixture(t);
    const harness = fakeHarness(realEnv);
    const report = await runAutoUpdate(options(realEnv, role), harness);
    assert.equal(componentsByName(report).bb.status, 'updated');
    assert.equal(componentsByName(report).bb.before, 'bb 1.0.0');
    assert.equal(componentsByName(report).bb.after, 'bb 1.1.0');
    assert.ok(!commandLines(harness.calls).includes('bb updates apply'));
    assert.equal(harness.calls.filter(([command, args]) => command === 'bb' &&
      args.join(' ') === 'plugin update --all --yes').length, 1);

    const repeat = await runAutoUpdate(options(realEnv, role), harness);
    assert.equal(componentsByName(repeat).bb.status, 'already_current');
    assert.equal(componentsByName(repeat).bb.before, 'bb 1.1.0');
    assert.equal(componentsByName(repeat).bb.after, 'bb 1.1.0');
  });

  test(`bb preserves missing binary, busy deferral, and error handling on ${role}`, async t => {
    const missingEnv = await fixture(t);
    const missingHarness = fakeHarness(missingEnv, { commands: ['agy', 'devin', 'python3'] });
    const missingReport = await runAutoUpdate(options(missingEnv, role), missingHarness);
    assert.equal(componentsByName(missingReport).bb.status, 'skipped_missing');
    assert.ok(!missingHarness.calls.some(([command]) => command === 'bb'));

    const busyEnv = await fixture(t);
    const busyHarness = fakeHarness(busyEnv, { processList: () => { throw new Error('scan unavailable'); } });
    const busyReport = await runAutoUpdate(options(busyEnv, role), busyHarness);
    assert.equal(componentsByName(busyReport).bb.status, 'deferred_busy');
    assert.ok(busyReport.pending.includes('bb'));
    assert.ok(!busyHarness.calls.some(([command]) => command === 'bb'));

    const failEnv = await fixture(t);
    const failHarness = fakeHarness(failEnv);
    const originalRunner = failHarness.runner;
    failHarness.runner = async (command, args = [], runnerOptions = {}) => {
      if (command === 'bb' && args.join(' ') === 'plugin update --all --yes') {
        failHarness.calls.push([command, args, runnerOptions]);
        return { code: 1, stdout: '', stderr: 'connection refused' };
      }
      return originalRunner(command, args, runnerOptions);
    };
    const failReport = await runAutoUpdate(options(failEnv, role), failHarness);
    const bb = componentsByName(failReport).bb;
    assert.equal(failReport.ok, false);
    assert.equal(bb.status, 'failed');
    assert.equal(bb.before, 'bb 1.0.0');
    assert.equal(bb.after, 'bb 1.0.0');
    assert.match(bb.error, /connection refused/);
  });
}

for (const role of ['worker', 'brain']) {
  test(`bb returns skipped_role without probing or invoking bb on ${role}`, async t => {
    const env = await fixture(t);
    const probedCommands = [];
    const harness = fakeHarness(env);
    const originalCommandExists = harness.commandExists;
    harness.commandExists = async command => {
      probedCommands.push(command);
      return originalCommandExists(command);
    };

    for (const extra of [{ dryRun: true }, {}, { force: true }, {}]) {
      const report = await runAutoUpdate(options(env, role, extra), harness);
      const bb = componentsByName(report).bb;
      assert.equal(report.ok, true);
      assert.equal(bb.status, 'skipped_role');
      assert.equal(bb.before, null);
      assert.equal(bb.after, null);
      assert.equal(bb.error, null);
    }
    assert.ok(!probedCommands.includes('bb'));
    assert.ok(!harness.calls.some(([command]) => command === 'bb'));

    const missingEnv = await fixture(t);
    const missingProbed = [];
    const missingHarness = fakeHarness(missingEnv, { commands: ['agy', 'devin', 'python3'] });
    const origMissingExists = missingHarness.commandExists;
    missingHarness.commandExists = async command => {
      missingProbed.push(command);
      return origMissingExists(command);
    };
    const missingReport = await runAutoUpdate(options(missingEnv, role), missingHarness);
    assert.equal(componentsByName(missingReport).bb.status, 'skipped_role');
    assert.ok(!missingProbed.includes('bb'));
    assert.ok(!missingHarness.calls.some(([command]) => command === 'bb'));

    const busyEnv = await fixture(t);
    const busyProbed = [];
    const busyHarness = fakeHarness(busyEnv, { processList: () => { throw new Error('scan unavailable'); } });
    const origBusyExists = busyHarness.commandExists;
    busyHarness.commandExists = async command => {
      busyProbed.push(command);
      return origBusyExists(command);
    };
    const busyReport = await runAutoUpdate(options(busyEnv, role), busyHarness);
    assert.equal(componentsByName(busyReport).bb.status, 'skipped_role');
    assert.ok(!busyReport.pending.includes('bb'));
    assert.ok(!busyProbed.includes('bb'));
    assert.ok(!busyHarness.calls.some(([command]) => command === 'bb'));

    const drainEnv = await fixture(t);
    await mkdir(dirname(drainEnv.pendingFile), { recursive: true });
    await writeFile(drainEnv.pendingFile, JSON.stringify({
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
      items: { bb: { reason: 'deferred_busy', queuedAt: '2026-01-01T00:00:00.000Z' } },
    }), { mode: 0o600 });
    const drainProbed = [];
    const drainHarness = fakeHarness(drainEnv);
    const origDrainExists = drainHarness.commandExists;
    drainHarness.commandExists = async command => {
      drainProbed.push(command);
      return origDrainExists(command);
    };
    const drainReport = await runAutoUpdate(options(drainEnv, role, { drainOnly: true }), drainHarness);
    assert.equal(drainReport.ok, true);
    assert.equal(componentsByName(drainReport).bb.status, 'skipped_role');
    assert.deepEqual(drainReport.pending, []);
    assert.ok(!drainProbed.includes('bb'));
    assert.ok(!drainHarness.calls.some(([command]) => command === 'bb'));
  });
}

test('dirty darkfactory repository is skipped safely and never reset', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env, { dirty: true });
  const report = await runAutoUpdate(options(env, 'worker'), harness);
  const git = report.components.find(component => component.name === 'darkfactory');
  assert.equal(git.status, 'skipped_dirty');
  assert.equal(git.before, 'a'.repeat(40));
  assert.equal(git.after, git.before);
  const gitCalls = harness.calls.filter(([command]) => command === 'git').map(([, args]) => args.join(' '));
  assert.ok(!gitCalls.some(line => line.includes('fetch') || line.includes('pull') || line.includes('reset')));
});

test('one tool failure does not stop remaining updates; atomic state report is valid', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env, { failAgy: true });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  const byName = Object.fromEntries(report.components.map(component => [component.name, component]));
  assert.equal(report.status, 'partial_failure');
  assert.equal(report.ok, false);
  assert.equal(byName.agy.status, 'failed');
  assert.match(byName.agy.error, /agy failed/);
  assert.equal(byName.devin.status, 'updated');
  assert.equal(byName.bb.status, 'updated');
  assert.equal(byName['bb-app'].status, 'updated');
  assert.equal(byName.pi.status, 'updated');
  assert.equal(byName.darkfactory.status, 'updated');
  assert.equal(byName.gitmark.status, 'updated');
  assert.ok(harness.calls.some(([command, args]) => command === 'systemctl' &&
    args.join(' ') === '--user restart darkfactory-daemon*.service control-room.service bb-hub.service'));
  assert.ok(harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('bb-hub.service')));
  const persistedRaw = await readFile(env.stateFile, 'utf8');
  const persisted = JSON.parse(persistedRaw);
  assert.equal(persisted.status, 'partial_failure');
  assert.equal(persisted.components.length, report.components.length);
  assert.equal((await stat(env.stateFile)).mode & 0o777, 0o600);
});

for (const [label, probe] of [
  ['returns true', async () => true],
  ['throws', async () => { throw new Error('active-work probe unavailable'); }],
]) {
  test(`hub bb-app install is deferred before any npm disk write when the active probe ${label}`, async t => {
    const env = await fixture(t);
    await rm(join(env.home, '.npm-global/lib/node_modules/@mariozechner/pi-coding-agent/package.json'), { force: true });
    const harness = fakeHarness(env);
    harness.checkActiveBusy = probe;
    const report = await runAutoUpdate(options(env, 'hub'), harness);
    const bbApp = componentsByName(report)['bb-app'];
    assert.equal(bbApp.status, 'deferred_busy');
    assert.equal(bbApp.before, '1.0.0');
    assert.equal(bbApp.after, bbApp.before);
    assert.equal(bbApp.restart, 'deferred_busy');
    assert.equal(bbApp.note, 'install deferred: active work detected before install');
    assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install'));
    assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));
    const installed = JSON.parse(await readFile(join(env.home, '.npm-global/lib/node_modules/bb-app/package.json'), 'utf8'));
    assert.equal(installed.version, '1.0.0');
  });
}

test('pre-install bb-app deferral drains as an update rather than a restart-only obligation', async t => {
  const env = await fixture(t);
  let busy = true;
  const harness = fakeHarness(env, {
    processList: () => busy ? '123 /usr/local/bin/agy worker' : idleProcesses,
  });
  const seeded = await runAutoUpdate(options(env, 'hub'), harness);
  const seededBbApp = componentsByName(seeded)['bb-app'];
  assert.equal(seededBbApp.status, 'deferred_busy');
  assert.equal(seededBbApp.note, 'install deferred: active work detected before install');
  assert.equal((await readPendingQueue(env.pendingFile)).items['bb-app'].reason, 'deferred_busy');

  busy = false;
  const beforeDrain = harness.calls.length;
  const drained = await runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness);
  assert.equal(drained.status, 'ok');
  assert.deepEqual(drained.pending, []);
  const bbApp = componentsByName(drained)['bb-app'];
  assert.equal(bbApp.status, 'updated');
  assert.equal(bbApp.before, '1.0.0');
  assert.equal(bbApp.after, '1.1.0');
  assert.equal(bbApp.restart, 'restarted');
  const drainCalls = harness.calls.slice(beforeDrain);
  assert.equal(drainCalls.filter(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.includes('bb-app@1.1.0')).length, 1);
  assert.equal(drainCalls.filter(([command, args]) => command === 'systemctl' &&
    args.join(' ') === '--user restart darkfactory-daemon*.service control-room.service bb-hub.service').length, 1);
});

test('hub bb-app installs and restarts when the active probe is idle before and after install', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env);
  let activeProbes = 0;
  harness.checkActiveBusy = async () => { activeProbes += 1; return false; };
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  const bbApp = componentsByName(report)['bb-app'];
  assert.equal(bbApp.status, 'updated');
  assert.equal(bbApp.restart, 'restarted');
  assert.equal(activeProbes, 2);
  assert.equal(harness.calls.filter(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.includes('bb-app@1.1.0')).length, 1);
  assert.equal(harness.calls.filter(([command, args]) => command === 'systemctl' &&
    args.join(' ') === '--user restart darkfactory-daemon*.service control-room.service bb-hub.service').length, 1);
  assert.ok(harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart') && args.includes('bb-hub.service')));
});

test('hub bb-app busy dry-run remains a dry-run plan without probing or mutating', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env);
  const probe = { calls: 0, busy: true };
  harness.checkActiveBusy = async () => {
    probe.calls += 1;
    return probe.busy;
  };
  const report = await runAutoUpdate(options(env, 'hub', { dryRun: true }), harness);
  const bbApp = componentsByName(report)['bb-app'];
  assert.equal(bbApp.status, 'dry_run');
  assert.equal(bbApp.before, '1.0.0');
  assert.equal(bbApp.after, bbApp.before);
  assert.ok(bbApp.planned.some(line => line.startsWith('npm install -g bb-app@1.1.0')));
  assert.ok(bbApp.planned.some(line => line.startsWith('systemctl --user restart')));
  assert.equal(probe.calls, 0);
  assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install'));
  assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));
});

test('hub bb-app defense-in-depth defers restart when the probe becomes busy during install', async t => {
  const env = await fixture(t);
  let busy = false;
  const harness = fakeHarness(env);
  harness.checkActiveBusy = async () => busy;
  const originalRunner = harness.runner;
  harness.runner = async (command, args = [], runnerOptions = {}) => {
    const result = await originalRunner(command, args, runnerOptions);
    if (command === 'npm' && args[0] === 'install' && args.includes('bb-app@1.1.0')) busy = true;
    return result;
  };
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  const bbApp = componentsByName(report)['bb-app'];
  assert.equal(bbApp.status, 'updated');
  assert.equal(bbApp.before, '1.0.0');
  assert.equal(bbApp.after, '1.1.0');
  assert.equal(bbApp.restart, 'deferred_busy');
  assert.match(bbApp.note, /active work detected after install/);
  assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));
});

test('busy flip after npm install defers daemon/control-room restart at the final gate', async t => {
  const env = await fixture(t);
  let busy = false;
  const harness = fakeHarness(env, {
    processList: () => busy ? '123 /usr/local/bin/agy worker' : idleProcesses,
  });
  const originalRunner = harness.runner;
  harness.runner = async (command, args = []) => {
    const result = await originalRunner(command, args);
    if (command === 'npm' && args[0] === 'install' && args[2] === 'bb-app@1.1.0') busy = true;
    return result;
  };
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  const bbApp = report.components.find(component => component.name === 'bb-app');
  assert.equal(bbApp.status, 'updated');
  assert.equal(bbApp.restart, 'deferred_busy');
  assert.match(bbApp.note, /active work detected after install/);
  assert.ok(report.pending.includes('bb-app'));
  assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));
});

test('late process scan failure latches and blocks all remaining mutations', async t => {
  const env = await fixture(t);
  let failScans = false;
  const harness = fakeHarness(env, {
    processList: () => {
      if (failScans) throw new Error('scan unavailable');
      return idleProcesses;
    },
  });
  const originalRunner = harness.runner;
  harness.runner = async (command, args = [], runnerOptions = {}) => {
    const result = await originalRunner(command, args, runnerOptions);
    if (command === 'npm' && args[0] === 'install' && args[2] === 'bb-app@1.1.0') failScans = true;
    return result;
  };

  const report = await runAutoUpdate(options(env, 'hub', { force: true }), harness);
  const byName = componentsByName(report);
  for (const name of ['agy', 'devin', 'bb']) assert.equal(byName[name].status, 'updated', name);
  assert.equal(byName['bb-app'].status, 'updated');
  assert.equal(byName['bb-app'].restart, 'deferred_busy');
  for (const name of ['pi', 'darkfactory', 'gitmark']) assert.equal(byName[name].status, 'deferred_busy', name);
  assert.equal(report.status, 'partial_deferred');
  assert.equal(report.busy, true);
  assert.deepEqual(report.busyProcesses, ['process_scan_unavailable']);
  assert.deepEqual(report.pending, ['bb-app', 'darkfactory', 'gitmark', 'pi']);
  assert.equal(harness.calls.filter(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.some(arg => arg.includes('pi-coding-agent'))).length, 0);
  assert.ok(!harness.calls.some(([command, args]) => command === 'git' &&
    (args.includes('fetch') || args.includes('pull') || args.includes('reset'))));
  assert.ok(!harness.calls.some(([command, args]) => command === 'python3' && args.includes('index')));
  assert.ok(!harness.calls.some(([command, args]) => command === 'systemctl' && args.includes('restart')));
});

test('scan-unavailable full run keeps bb-app update and restart obligations combined', async t => {
  const env = await fixture(t);
  let phase = 'seed';
  let installCompleted = false;
  const harness = fakeHarness(env, {
    processList: () => {
      if (phase === 'seed') return installCompleted ? '123 /usr/local/bin/agy worker' : idleProcesses;
      if (phase === 'unavailable') throw new Error('scan unavailable');
      return idleProcesses;
    },
  });
  const originalRunner = harness.runner;
  harness.runner = async (command, args = [], runnerOptions = {}) => {
    const result = await originalRunner(command, args, runnerOptions);
    if (command === 'npm' && args[0] === 'install' && args.includes('bb-app@1.1.0')) installCompleted = true;
    return result;
  };
  const seeded = await runAutoUpdate(options(env, 'hub'), harness);
  assert.deepEqual(seeded.pending, ['bb-app']);
  assert.equal((await readPendingQueue(env.pendingFile)).items['bb-app'].reason, 'restart_deferred_busy');

  phase = 'unavailable';
  const deferred = await runAutoUpdate(options(env, 'hub'), harness);
  assert.equal(deferred.status, 'deferred_busy');
  const queueAfterDeferral = await readPendingQueue(env.pendingFile);
  assert.equal(queueAfterDeferral.items['bb-app'].reason, 'update_and_restart_deferred_busy');

  phase = 'idle';
  const beforeDrain = harness.calls.length;
  const drained = await runAutoUpdate(options(env, 'hub', { drainOnly: true }), harness);
  assert.equal(drained.status, 'ok');
  assert.deepEqual(drained.pending, []);
  const drainCalls = harness.calls.slice(beforeDrain);
  assert.equal(drainCalls.filter(([command, args]) => command === 'npm' &&
    args.join(' ') === 'view bb-app version').length, 1);
  assert.equal(drainCalls.filter(([command, args]) => command === 'npm' && args[0] === 'install').length, 0);
  assert.equal(drainCalls.filter(([command, args]) => command === 'systemctl' &&
    args.join(' ') === '--user restart darkfactory-daemon*.service control-room.service bb-hub.service').length, 1);
});

test('agent observed by the post-install rescan blocks its remaining update', async t => {
  const env = await fixture(t);
  let busy = null;
  const harness = fakeHarness(env, { processList: () => busy ?? idleProcesses });
  const originalRunner = harness.runner;
  harness.runner = async (command, args = [], runnerOptions = {}) => {
    const result = await originalRunner(command, args, runnerOptions);
    if (command === 'npm' && args[0] === 'install' && args[2] === 'bb-app@1.1.0') {
      busy = '123 /usr/local/bin/pi --print task';
    }
    return result;
  };

  const report = await runAutoUpdate(options(env, 'hub'), harness);
  const byName = componentsByName(report);
  assert.equal(report.busy, true);
  assert.deepEqual(findBusyProcesses(busy), [busy]);
  assert.deepEqual(report.busyProcesses, ['pi']);
  assert.equal(byName['bb-app'].status, 'updated');
  assert.equal(byName['bb-app'].restart, 'deferred_busy');
  assert.equal(byName.pi.status, 'deferred_busy');
  assert.equal(byName.darkfactory.status, 'updated');
  assert.equal(byName.gitmark.status, 'updated');
  assert.deepEqual(report.pending, ['bb-app', 'pi']);
  assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.some(arg => arg.includes('pi-coding-agent'))));
});

test('forced run still defers the bb-app install and restart while agents are active', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env, { processList: '123 /usr/local/bin/agy worker' });
  const report = await runAutoUpdate(options(env, 'hub', { force: true }), harness);
  assert.equal(report.busy, true);
  assert.equal(report.components.find(component => component.name === 'agy').status, 'updated');
  assert.equal(report.components.find(component => component.name === 'bb-app').status, 'deferred_busy');
  assert.ok(!harness.calls.some(([command, args]) => command === 'npm' && args[0] === 'install' &&
    args.some(arg => arg.startsWith('bb-app@'))));
  assert.ok(!harness.calls.some(([command]) => command === 'systemctl'));
});

test('systemd templates contain required unit, service and timer fields', async () => {
  const service = await readFile(new URL('./df-auto-update.service.in', import.meta.url), 'utf8');
  const timer = await readFile(new URL('./df-auto-update.timer.in', import.meta.url), 'utf8');
  const daemon = await readFile(new URL('./darkfactory-daemon.service.in', import.meta.url), 'utf8');
  for (const required of ['[Unit]', '[Service]', 'Type=oneshot', 'Nice=', 'IOSchedulingClass=idle', 'ExecStart=']) {
    assert.ok(service.includes(required), required);
  }
  for (const required of ['[Unit]', '[Timer]', 'OnCalendar=*-*-* 04:30:00', 'RandomizedDelaySec=900', 'Persistent=true']) {
    assert.ok(timer.includes(required), required);
  }
  assert.match(daemon, /run-isolated\.mjs --execute --daemon --runtime hc --policy/);
});

test('drain service and timer templates contain the required exact contract', async () => {
  const service = await readFile(new URL('./df-auto-update-drain.service.in', import.meta.url), 'utf8');
  const timer = await readFile(new URL('./df-auto-update-drain.timer.in', import.meta.url), 'utf8');
  const serviceLines = service.split('\n');
  for (const required of [
    '[Unit]',
    '[Service]',
    'Type=oneshot',
    'Nice=15',
    'IOSchedulingClass=idle',
    'NoNewPrivileges=true',
    'PrivateTmp=false',
    'WorkingDirectory=@REPO@',
    'ExecStart=@NODE@ @REPO@/ops/local/df-auto-update.mjs --role @ROLE@ --repo @REPO@ --state-file %h/.local/state/darkfactory/auto-update.json --drain-only @EXTRA_ARGS@',
  ]) {
    assert.ok(serviceLines.includes(required), required);
  }
  const timerLines = timer.split('\n');
  for (const required of [
    '[Unit]',
    '[Timer]',
    'OnBootSec=5min',
    'OnUnitActiveSec=5min',
    'AccuracySec=30s',
    'Unit=df-auto-update-drain.service',
    '[Install]',
    'WantedBy=timers.target',
  ]) {
    assert.ok(timerLines.includes(required), required);
  }
});

test('compareVersions: basic ordering, equality and range boundaries', () => {
  assert.equal(compareVersions('1.1.0', '1.0.0'), true);
  assert.equal(compareVersions('1.0.0', '1.1.0'), false);
  assert.equal(compareVersions('1.0.0', '1.0.0'), false);
  assert.equal(compareVersions('10.0.0', '9.9.9'), true);
  assert.equal(compareVersions('0.0.1', '0.0.0'), true);
  // Numeric components compare exactly beyond the 2^53 integer precision limit.
  assert.equal(compareVersions('1.2.9007199254740993', '1.2.9007199254740992'), true);
  assert.equal(compareVersions('1.2.9007199254740992', '1.2.9007199254740993'), false);
});

test('compareVersions: release outranks its prerelease, never downgrades', () => {
  // An installed prerelease must update to the released version (boundary).
  assert.equal(compareVersions('1.2.3', '1.2.3-beta'), true);
  assert.equal(compareVersions('1.2.3-beta', '1.2.3'), false);
  assert.equal(compareVersions('1.2.3-beta', '1.2.3-beta'), false);
  assert.equal(compareVersions('1.2.3-beta.2', '1.2.3-beta.1'), true);
  assert.equal(compareVersions('1.2.3-beta.1', '1.2.3-beta.2'), false);
  assert.equal(compareVersions('1.2.3-beta.10', '1.2.3-beta.2'), true);
  assert.equal(compareVersions('1.2.3-beta.2', '1.2.3-beta.10'), false);
  // Numeric identifiers rank below alphanumeric ones; fewer fields rank lower.
  assert.equal(compareVersions('1.2.3-alpha', '1.2.3-1'), true);
  assert.equal(compareVersions('1.2.3-1', '1.2.3-alpha'), false);
  assert.equal(compareVersions('1.2.3-alpha.1', '1.2.3-alpha'), true);
  assert.equal(compareVersions('1.2.3-alpha', '1.2.3-alpha.1'), false);
  // Build metadata does not affect precedence.
  assert.equal(compareVersions('1.2.3+build', '1.2.3'), false);
  assert.equal(compareVersions('1.2.3', '1.2.3+build'), false);
  assert.equal(compareVersions('1.2.3+b.2', '1.2.3+b.1'), false);
});

test('compareVersions: empty, minimal and null/undefined input never updates', () => {
  for (const bad of ['', ' ', 'v1.2.3', '1.2', '1.2.3.4', 'latest', '1.2.x', '1.2.3-']) {
    assert.equal(compareVersions(bad, '1.0.0'), false, JSON.stringify(bad));
    assert.equal(compareVersions('1.0.0', bad), false, JSON.stringify(bad));
  }
  for (const bad of [null, undefined, 0, 1.5, {}, [], false]) {
    assert.equal(compareVersions(bad, '1.0.0'), false, String(bad));
    assert.equal(compareVersions('1.0.0', bad), false, String(bad));
  }
});

test('compareVersions: leading zeros in numeric identifiers are invalid semver', () => {
  // Strict SemVer 2.0.0 forbids leading zeros in numeric identifiers.
  // Accepting '01' as equal to '1' would make distinct strings numerically
  // equal and terminate the prerelease comparison before later fields,
  // breaking the total order — such input is rejected instead (no update).
  for (const bad of ['1.2.3-01.2', '1.2.3-01.1', '1.2.3-01', '01.2.3', '1.02.3', '1.2.03']) {
    assert.equal(compareVersions(bad, '1.2.3-1.1'), false, JSON.stringify(bad));
    assert.equal(compareVersions('1.2.3-1.1', bad), false, JSON.stringify(bad));
    assert.equal(compareVersions(bad, bad), false, JSON.stringify(bad));
  }
  // Single zero is a valid numeric identifier; field count still decides.
  assert.equal(compareVersions('1.2.3-0.1', '1.2.3-0'), true);
  assert.equal(compareVersions('1.2.3-0', '1.2.3-0.1'), false);
  // Alphanumeric identifiers may contain leading zeros; numeric ranks lower.
  assert.equal(compareVersions('1.2.3-01a', '1.2.3-1'), true);
  assert.equal(compareVersions('1.2.3-1', '1.2.3-01a'), false);
  // Build metadata may contain leading zeros and never affects precedence.
  assert.equal(compareVersions('1.2.3+001', '1.2.3'), false);
  assert.equal(compareVersions('1.2.3', '1.2.3+001'), false);
});

test('installed prerelease npm package updates to the released version', async t => {
  const env = await fixture(t);
  await writeFile(join(env.home, '.npm-global/lib/node_modules/bb-app/package.json'),
    '{"version":"1.1.0-beta"}\n');
  const harness = fakeHarness(env);
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  const bbApp = report.components.find(component => component.name === 'bb-app');
  assert.equal(bbApp.status, 'updated');
  assert.equal(bbApp.before, '1.1.0-beta');
  assert.equal(bbApp.after, '1.1.0');
  assert.ok(harness.calls.some(([command, args]) =>
    command === 'npm' && args[0] === 'install' && args.includes('bb-app@1.1.0')));
});

test('npm installs only the exact version returned by the preceding lookup', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env);
  await runAutoUpdate(options(env, 'hub'), harness);
  const prefix = join(env.home, '.npm-global');
  const npm = harness.calls.filter(([cmd]) => cmd === 'npm').map(([, args]) => args);
  assert.deepEqual(npm.filter(([op]) => op === 'view' || op === 'install'), [
    ['view', 'bb-app', 'version'],
    ['install', '-g', 'bb-app@1.1.0', '--prefix', prefix],
    ['view', '@mariozechner/pi-coding-agent', 'version'],
    ['install', '-g', '@mariozechner/pi-coding-agent@2.1.0', '--prefix', prefix],
  ]);
});

test('repeated invocation is idempotent: no reinstall when already current', async t => {
  const env = await fixture(t);
  const first = await runAutoUpdate(options(env, 'hub'), fakeHarness(env));
  assert.equal(first.components.find(component => component.name === 'bb-app').status, 'updated');
  assert.equal(first.components.find(component => component.name === 'pi').status, 'updated');

  const harness = fakeHarness(env);
  const second = await runAutoUpdate(options(env, 'hub'), harness);
  for (const name of ['bb-app', 'pi']) {
    assert.equal(second.components.find(component => component.name === name).status,
      'already_current', name);
  }
  assert.equal(harness.calls.filter(([command, args]) =>
    command === 'npm' && args[0] === 'install').length, 0);
  assert.equal(second.ok, true);
  const persisted = JSON.parse(await readFile(env.stateFile, 'utf8'));
  assert.equal(persisted.status, second.status);
});

test('concurrent invocations never share a tmp path and leave valid state', async t => {
  const env = await fixture(t);
  const [first, second] = await Promise.all([
    runAutoUpdate(options(env, 'hub'), fakeHarness(env)),
    runAutoUpdate(options(env, 'hub'), fakeHarness(env)),
  ]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  const persisted = JSON.parse(await readFile(env.stateFile, 'utf8'));
  assert.equal(typeof persisted.timestamp, 'string');
  assert.equal(persisted.components.length, first.components.length);
  assert.equal((await stat(env.stateFile)).mode & 0o777, 0o600);
});

test('findBusyProcesses: hc CLI invocations match without false positives', () => {
  // Активная оркестрация --runtime hc: команда в начале строки, после
  // пробела и как basename абсолютного пути — busy.
  for (const line of [
    'hc run --runtime hc task',
    '123 hc run --runtime hc worker',
    '456 /usr/local/bin/hc send task-1',
    'hc',
    '/opt/hc/bin/hc',
  ]) {
    assert.deepEqual(findBusyProcesses(line), [line], JSON.stringify(line));
  }
  // Подстроки внутри других слов не блокируют обновление: 'which',
  // 'dhcpcd', 'hc' как часть аргумента без границы токена.
  for (const line of [
    'which node',
    '/usr/bin/which node',
    'dhcpcd -q',
    '/usr/sbin/dhcpcd eth0',
    'echo xhc',
    'hcwhatever run',
    '',
  ]) {
    assert.deepEqual(findBusyProcesses(line), [], JSON.stringify(line));
  }
  // Многострочный ps-снимок: busy-строки hc возвращаются, прочие нет.
  const snapshot = '1 which node\n2 /usr/local/bin/hc send t\n3 dhcpcd -q\n4 hc run x';
  assert.deepEqual(findBusyProcesses(snapshot),
    ['2 /usr/local/bin/hc send t', '4 hc run x']);
  // Пустой и nullish вход — пустой результат, без исключений.
  assert.deepEqual(findBusyProcesses(''), []);
  assert.deepEqual(findBusyProcesses(null), []);
  assert.deepEqual(findBusyProcesses(undefined), []);
});

test('active hc orchestration defers repository and bb-app install obligations selectively', async t => {
  const env = await fixture(t);
  const processList = '999 /usr/local/bin/hc send task';
  const harness = fakeHarness(env, { processList });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  assertFactoryControllerDeferral(report, harness, processList);
});

test('which/dhcpcd process lines do not defer updates', async t => {
  const env = await fixture(t);
  const harness = fakeHarness(env, { processList: '123 which node\n456 dhcpcd -q' });
  const report = await runAutoUpdate(options(env, 'hub'), harness);
  assert.equal(report.busy, false);
  assert.notEqual(report.status, 'deferred_busy');
  assert.ok(harness.calls.filter(isMutating).length > 0);
});

async function boardFixture(t) {
  const env = await fixture(t);
  const prefix = join(env.home, '.local/share/vercel-board');
  const dir = join(prefix, 'node_modules/@vercel/board');
  await mkdir(dir, { recursive: true });
  const manifest = join(dir, 'package.json');
  await writeFile(manifest, '{"version":"0.54.0"}');
  const calls = [], scratchDirs = [];
  let latest = '0.54.1', busy = idleProcesses, smoke = 0;
  const deps = {
    homedir: env.home, commandExists: () => false, processList: () => busy,
    spawnBoard: (vb, args, options) => {
      assert.equal(vb, join(prefix, 'node_modules/.bin/vb'));
      assert.equal(options.cwd, options.env.HOME);
      assert.deepEqual(args, ['serve', '--port', '0', '--dir', options.cwd, '--no-open', '--no-inspect']);
      scratchDirs.push(options.cwd);
      // Gate tmpfs may be noexec. Use the running Node binary for the fake
      // server; exercise real startup, banner parsing, termination and cleanup.
      return spawn(process.execPath, ['-e', `
        if (process.cwd() !== process.env.HOME) process.exit(1);
        console.log('serving a local board at http://127.0.0.1:12345/api/board');
        setInterval(() => {}, 60_000);
      `], options);
    },
    runner: async (cmd, args, options) => {
      calls.push([cmd, ...args]);
      if (args.join(' ') === 'view @vercel/board version') return { code: 0, stdout: latest };
      if (cmd === 'npm' && args.includes(`@vercel/board@${latest}`)) {
        assert.ok(args.includes(prefix));
        assert.ok(!args.includes('-g'));
        await writeFile(manifest, JSON.stringify({ version: latest }));
        return { code: 0 };
      }
      if (cmd === join(prefix, 'node_modules/.bin/vb')) {
        if (args[0] === '--version') return { code: 0, stdout: latest };
        assert.deepEqual(args, ['conformance', '--url', 'http://127.0.0.1:12345/api/board']);
        assert.equal(options.cwd, scratchDirs.at(-1));
        assert.equal(options.env.HOME, options.cwd);
        assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'PATH']);
        return { code: smoke, stderr: 'scratch check failed' };
      }
      return { code: 1, stderr: 'unrelated component' };
    },
  };
  return { deps, calls, scratchDirs, busy: s => { busy = s; }, latest: s => { latest = s; }, smoke: n => { smoke = n; },
    run: async extra => (await runAutoUpdate(options(env, 'hub', extra), deps)).components.find(x => x.name === '@vercel/board') };
}

test('Board is deferred even under force, including a busy flip or failed final scan', async t => {
  const f = await boardFixture(t);
  for (const line of ['node /opt/node_modules/@vercel/board/dist/cli.mjs serve', 'node /opt/node_modules/@vercel/board/dist/cli-embedded.mjs serve', '/usr/bin/vb serve', '/bin/hc run task']) {
    f.busy(line);
    assert.equal((await f.run({ force: true })).status, 'deferred_busy');
  }
  f.busy(idleProcesses);
  for (const lastScan of [() => true, () => { throw Error('ps failed'); }]) {
    let scans = 0;
    f.deps.checkActiveBusy = () => ++scans === 1 ? false : lastScan();
    assert.equal((await f.run()).status, 'deferred_busy');
    assert.equal(scans, 2);
  }
  assert.ok(!f.calls.some(args => args.includes('install') && args.some(s => s.startsWith('@vercel/board@'))));
});

test('busy agy does not block an unrelated Board patch install and smoke', async t => {
  const f = await boardFixture(t);
  f.busy('123 /usr/local/bin/agy worker');
  const board = await f.run();
  assert.equal(board.status, 'updated', board.error);
  assert.equal(board.before, '0.54.0');
  assert.equal(board.after, '0.54.1');
  assert.equal(f.scratchDirs.length, 1);
  assert.ok(f.calls.some(args => args.includes('@vercel/board@0.54.1')));
});

test('Board review boundary, exact install and isolated smoke failure receipt', async t => {
  const f = await boardFixture(t);
  f.latest('0.57.0');
  assert.equal((await f.run()).status, 'review_required');
  f.latest('0.54.1');
  f.smoke(1);
  const failed = await f.run();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.after, '0.54.1');
  assert.match(failed.error, /scratch check failed/);
  assert.ok(f.calls.some(args => args.at(-1) === '--version' && args[0].endsWith('/vb')));
});

test('successful Board smoke uses a disposable home and removes it; repeated run does not reinstall', async t => {
  const f = await boardFixture(t);
  assert.equal((await f.run({ dryRun: true })).status, 'dry_run');
  const updated = await f.run();
  assert.equal(updated.status, 'updated', updated.error);
  assert.equal(f.scratchDirs.length, 1);
  const [scratch] = f.scratchDirs;
  assert.match(scratch, /\/df-vb-smoke-/);
  await assert.rejects(stat(scratch), { code: 'ENOENT' });
  assert.equal((await f.run()).status, 'already_current');
  assert.equal(f.calls.filter(a => a.includes('@vercel/board@0.54.1')).length, 1);
});

test('Board smoke isolates check env even when spawnBoard mutates options.env', async t => {
  const f = await boardFixture(t);
  const origSpawn = f.deps.spawnBoard;
  f.deps.spawnBoard = (vb, args, options) => {
    options.env.NODE_V8_COVERAGE = '/tmp/injected-coverage';
    return origSpawn(vb, args, options);
  };
  const updated = await f.run();
  assert.equal(updated.status, 'updated', updated.error);
});

test('native Herdr updates require an idle window; hex only lists laptop models', async t => {
  const env = await fixture(t);
  const calls = [];
  const deps = { ...fakeHarness(env), commandExists: cmd => ['hc', 'hex', 'herdr-app'].includes(cmd),
    radarRunner: async (cmd, args) => cmd === 'curl' ? { code: 0, stdout: '{"version":"1.2.3"}' } :
      cmd === 'hc' && args[0] === '--version' ? { code: 0, stdout: 'hc 1.2.2' } : { code: 127 },
    runner: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (['hc', 'herdr-app'].includes(cmd)) return { code: 0, stdout: '1.2.3' };
      if (cmd === 'hex' && args.join(' ') === 'models list') return { code: 0, stdout: 'gigaam_v4\n' };
      return { code: 1, stderr: 'unrelated' };
    } };
  for (const role of ['laptop', 'worker']) {
    const report = await runAutoUpdate(options(env, role), deps);
    const hex = report.components.find(x => x.name === 'hex');
    if (role === 'laptop') assert.equal(hex.available, true);
    else assert.equal(hex.status, 'skipped_role');
  }
  for (const cmd of ['hc', 'herdr-app']) assert.ok(calls.some(a => a.join(' ') === `${cmd} update`));
  assert.deepEqual(calls.filter(a => a[0] === 'hex'), [['hex', 'models', 'list']]);
  calls.length = 0;
  deps.processList = '/bin/herdr-core server';
  const deferred = await runAutoUpdate(options(env, 'laptop', { force: true }), deps);
  const byName = componentsByName(deferred);
  assert.equal(byName['herdr-core'].status, 'deferred_busy');
  assert.equal(byName['herdr-app'].status, 'deferred_busy');
  assert.ok(!calls.some(a => a[0] === 'hc' && a.includes('update')));
  assert.ok(!calls.some(a => a[0] === 'herdr-app' && a.includes('update')));

  calls.length = 0;
  deps.processList = '/opt/herdr-app/herdr-app serve';
  const appBusy = await runAutoUpdate(options(env, 'laptop', { force: true }), deps);
  assert.equal(componentsByName(appBusy)['herdr-app'].status, 'deferred_busy');
  assert.ok(!calls.some(a => a[0] === 'herdr-app' && a.includes('update')));
});

test('busy and forced hosts report Board, core and Codex 0.x lag without installing or duplicating proposals', async t => {
  const env = await fixture(t);
  const ordered = [];
  for (const [pkg, version] of [['@openai/codex', '0.177.3'], ['@vercel/board', '0.54.0']]) {
    const root = join(env.home, '.npm-global/lib/node_modules', pkg);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ version }));
  }
  const deps = { ...fakeHarness(env), commandExists: cmd => cmd === 'hc', processList: '/bin/hc run task' };
  const ok = stdout => ({ code: 0, stdout });
  deps.radarRunner = async (cmd, args) => {
    if (cmd === 'curl') return ok('{"version":"0.2.0"}');
    if (cmd === 'npm') return ok(({ '@openai/codex': '0.179.0', '@vercel/board': '0.78.0' })[args[1]]);
    if (cmd === 'hc' && args[0] === '--version') return ok('hc 0.1.23');
    return { code: 127 };
  };
  for (const force of [false, true]) {
    const report = await runAutoUpdate(options(env, 'worker', { force }), deps);
    const byName = componentsByName(report);
    for (const [tool, current, latest, minorLag] of [
      ['@openai/codex', '0.177.3', '0.179.0', 2], ['@vercel/board', '0.54.0', '0.78.0', 24], ['herdr-core', '0.1.23', '0.2.0', 1],
    ]) {
      assert.equal(byName[tool].status, 'deferred_busy');
      assert.deepEqual(byName[tool].alert, { type: 'minor_upgrade_available', tool, current, latest, minorLag });
      assert.ok(report.alerts.some(x => x.tool === tool));
    }
    ordered.push(report.radar.deltas.length);
    assert.ok(!deps.calls.some(([cmd, args]) => cmd === 'hc' && args.includes('update') ||
      cmd === 'npm' && args.some(x => /^(?:@vercel\/board|@openai\/codex)@/.test(x))));
  }
  // The fixture also simulates an independent Pi minor release on the first pass.
  const history = await readFile(join(dirname(env.stateFile), 'radars', 'tool-deltas.jsonl'), 'utf8');
  const records = history.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(records.map(x => x.tool).sort(), ['@openai/codex', '@vercel/board', 'herdr-core', 'pi']);
  const extra = records.find(x => x.tool === 'pi');
  assert.deepEqual([extra.previous, extra.current], ['2.0.0', '2.1.0']);
  assert.deepEqual(ordered, [4, 0]);
  deps.processList = idleProcesses;
  const run = await runAutoUpdate(options(env, 'worker', { force: true }), deps);
  for (const tool of ['@openai/codex', '@vercel/board', 'herdr-core']) {
    assert.equal(componentsByName(run)[tool].status, 'review_required');
  }
  const proposals = JSON.parse(await readFile(join(dirname(env.stateFile), 'radars', 'action-proposals.json')));
  assert.equal(proposals.filter(x => x.alert === 'minor_upgrade_available').length, 3);
});

test('managed Codex patch waits for active sessions and records pre/post feature and flag changes', async t => {
  const env = await fixture(t);
  const root = join(env.home, '.npm-global/lib/node_modules/@openai/codex');
  await mkdir(root, { recursive: true });
  const versionFile = join(root, 'package.json');
  await writeFile(versionFile, '{"version":"0.177.3"}');
  const deps = fakeHarness(env);
  const original = deps.runner;
  delete deps.radarRunner;
  let upgraded = false;
  const versions = [];
  deps.runner = async (cmd, args, options) => {
    if (cmd === 'npm' && args[1] === '@openai/codex') return { code: 0, stdout: '0.177.4' };
    if (cmd === 'npm' && args.includes('@openai/codex@0.177.4')) {
      assert.equal(upgraded, false);
      upgraded = true;
      await writeFile(versionFile, '{"version":"0.177.4"}');
      return { code: 0, stdout: '' };
    }
    if (cmd.endsWith('/bin/codex')) {
      if (args[0] === '--version') return { code: 0, stdout: 'codex ' + (upgraded ? '0.177.4' : '0.177.3') };
      if (args.join(' ') === 'features list') {
        versions.push(upgraded);
        return { code: 0, stdout: 'goals stable ' + upgraded };
      }
      return { code: 0, stdout: 'Options:\n  --json  format\n' + (upgraded ? '  --resume  continue\n' : '') };
    }
    return original(cmd, args, options);
  };
  deps.processList = '123 /opt/codex exec resume';
  const deferred = await runAutoUpdate(options(env, 'worker', { force: true }), deps);
  assert.equal(componentsByName(deferred)['@openai/codex'].status, 'deferred_busy');
  assert.equal(upgraded, false);
  deps.processList = idleProcesses;
  const report = await runAutoUpdate(options(env, 'worker', { drainOnly: true }), deps);
  assert.equal(componentsByName(report)['@openai/codex'].status, 'updated');
  assert.deepEqual(versions, [false, false, true]);
  const log = await readFile(join(dirname(env.stateFile), 'radars', 'tool-deltas.jsonl'), 'utf8');
  const delta = log.trim().split('\n').map(row => JSON.parse(row)).find(row => row.tool === '@openai/codex' && row.current === '0.177.4');
  assert.ok(delta.added.flags.includes('--resume'));
  assert.equal(delta.changed.features[0].id, 'goals');
  assert.equal(delta.changed.features[0].after.enabled, true);
});

test('HC without a verifiable manifest never runs the blind updater', async t => {
  const env = await fixture(t);
  const deps = fakeHarness(env, { commands: ['hc'] });
  deps.radarRunner = async (cmd, args) => cmd === 'hc' && args[0] === '--version'
    ? { code: 0, stdout: 'hc 0.1.23' } : { code: 1, stderr: 'offline' };
  const result = await runAutoUpdate(options(env, 'worker'), deps);
  assert.equal(componentsByName(result)['herdr-core'].reason, 'core_version_unverified');
  assert.ok(!deps.calls.some(([cmd, args]) => cmd === 'hc' && args.includes('update')));
});

test('fallback metadata lookup remains public and an invalid version cannot become a report or install target', async t => {
  const f = await boardFixture(t);
  f.deps.radarRunner = async () => ({ code: 127 });
  f.deps.env = { PATH: '/usr/bin', HOME: f.deps.homedir, BOARD_TOKEN: 'private', NPM_TOKEN: 'private' };
  const run = f.deps.runner;
  let probe;
  f.deps.runner = async (bin, args, options) => {
    if (bin === 'npm' && args.join(' ') === 'view @vercel/board version') {
      probe = options;
      return { code: 0, stdout: 'private diagnostic' };
    }
    return run(bin, args, options);
  };
  const result = await f.run({ dryRun: true });
  assert.equal(result.status, 'failed');
  assert.equal(result.error, 'registry_version_unavailable');
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.equal(probe.timeoutMs, 60_000);
  assert.equal(probe.env.HOME, probe.cwd);
  assert.notEqual(probe.cwd, f.deps.homedir);
  assert.doesNotMatch(JSON.stringify(probe.env), /private/);
  await assert.rejects(stat(probe.cwd), { code: 'ENOENT' });
  assert.ok(!f.calls.some(([bin, arg]) => bin === 'npm' && arg === 'install'));
});

test('a recovered Board lookup creates one durable minor-version proposal even when the first probe missed', async t => {
  const f = await boardFixture(t);
  const dir = join(f.deps.homedir, 'radars');
  f.latest('0.78.0');
  f.deps.env = { PATH: '/usr/bin', DF_TOOL_RADAR_DIR: dir };
  f.deps.radarRunner = async () => ({ code: 127 });
  for (let i = 0; i < 2; i++) {
    const result = await f.run();
    assert.equal(result.status, 'review_required');
    assert.equal(result.alert.type, 'minor_upgrade_available');
    assert.equal(result.alert.minorLag, 24);
  }
  const at = file => readFile(join(dir, file), 'utf8');
  const proposals = JSON.parse(await at('action-proposals.json')).filter(e => e.tool === '@vercel/board');
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].latest, '0.78.0');
  const row = JSON.parse(await at('tool-snapshots.json')).tools['@vercel/board'];
  assert.equal(row.latest, proposals[0].latest);
  assert.ok(!row.unavailable.includes('latest'));
  assert.ok(!f.calls.some(([bin, arg]) => bin === 'npm' && arg === 'install'));
});
