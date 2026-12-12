import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createHash as hash } from 'node:crypto';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildExecutorCommand, buildFollowUpMessage, buildResumeCommand, createWorkerRuntime,
  deterministicRuntimeId, ensureAgyTrustedWorkspace, isWorkerThreadId, recordQuotaCooldown,
  scrubbedWorkerChildEnv, workerProgress } from './worker-runtime.mjs';
import * as workerRuntimeModule from './worker-runtime.mjs';

const piGuard = ['--extension', new URL('./l0-pi-guard.mjs', import.meta.url).pathname];
const hcEnv = ['/usr/bin/env', ...['DF_QUOTA_STATE_PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'SSH_AUTH_SOCK', 'BOARD_TOKEN', 'VB_TOKEN', 'DF_PROJECT_MEMORY_HMAC_KEY', 'DF_CONTROL_ROOM_WRITE_TOKEN', 'OSC7577_TOKEN',
    'TELEGRAM_OPS_PORT_TOKEN', 'HERDR_OPS_PORT_TOKEN', 'DF_TELEGRAM_BOARD_TOKEN', 'DF_RADAR_BOARD_TOKEN'].flatMap(k => ['-u', k]),
  'SHELL=/bin/bash', 'SHLVL=1', `BASH_ENV=${new URL('./worker-pre-exec.bash', import.meta.url).pathname}`, 'DF_GUARD_WORKTREE=/tmp/worktree',
  `DF_GUARD_NODE=${process.execPath}`, 'DF_GUARD_MAX_COMPACTIONS=5'];
const SPAWN = {
  taskId: '3840', attemptId: 'attempt-1', worktree: '/tmp/worktree', promptFile: '/tmp/prompt.md',
  executor: { provider: 'acp-devin', model: 'swe-2-1-medium' },
  spaceLabel: 'Factory', tabLabel: 'Task 3840',
};

test('quota probe is model-specific, refuses before exec, and restores at exact expiry', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const quotaStatePath = join(dir, 'quota.json');
  const key = `${SPAWN.executor.provider}/${SPAWN.executor.model}`;
  const commands = [];
  const runtime = createWorkerRuntime({ kind: 'hc', env: {}, exec: async cmd => commands.push(cmd) });
  for (const reason of ['quota_exhausted', 'rate_limited']) {
    await writeFile(quotaStatePath, JSON.stringify({ [key]: { cooldownUntilMs: 1000, reason } }), { mode: 0o600 });
    commands.length = 0;
    for (const now of [0, 1, 999]) {
      assert.deepEqual(await runtime.probeAvailability(SPAWN.executor, { quotaStatePath, now }),
        { status: 'confirmed_refusal', activeBackgroundAgentCount: 0, reason });
    }
    assert.deepEqual(commands, []);
    for (const now of [1000, 1001]) assert.equal((await runtime.probeAvailability(SPAWN.executor,
      { quotaStatePath, now })).status, 'available');
  }
  await writeFile(quotaStatePath, '{');
  assert.equal((await runtime.probeAvailability(SPAWN.executor, { quotaStatePath })).status, 'unknown_outcome');
});

test('cooldown writes merge unrelated models, never shorten an active bound, and reject unsafe stores', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-cooldown-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'quota.json');
  const set = (spec, cooldownUntilMs) => recordQuotaCooldown(path, spec, { now: 10, cooldownUntilMs, reason: 'rate_limited' });
  const reserve = { provider: 'acp-devin', model: 'swe-2-1-high' };
  await Promise.all([set(SPAWN.executor, 100), set(reserve, 50)]);
  await set(SPAWN.executor, 99);
  assert.deepEqual(JSON.parse(await readFile(path)), {
    'acp-devin/swe-2-1-medium': { cooldownUntilMs: 100, reason: 'rate_limited' },
    'acp-devin/swe-2-1-high': { cooldownUntilMs: 50, reason: 'rate_limited' },
  });
  const stable = await readFile(path, 'utf8');
  for (const bound of [null, 9, 10, Number.MAX_SAFE_INTEGER, Infinity, 10.5]) await assert.rejects(set(reserve, bound));
  await writeFile(`${path}.lock`, '');
  await assert.rejects(set(reserve, 200));
  assert.equal(await readFile(path, 'utf8'), stable);
  await rm(`${path}.lock`);
  await rm(path);
  await writeFile(join(dir, 'other'), stable);
  await symlink(join(dir, 'other'), path);
  await assert.rejects(set(reserve, 200));
  assert.equal(await readFile(join(dir, 'other'), 'utf8'), stable);
  assert.deepEqual((await readdir(dir)).sort(), ['other', 'quota.json']);
});

test('L0 launch guards worker shell commands before any side effect on both transports', async t => {
  const worktree = await mkdtemp(join(tmpdir(), 'l0-guard-'));
  t.after(() => rm(worktree, { recursive: true, force: true }));
  for (const kind of ['hc', 'subproc']) {
    let launch;
    const runtime = createWorkerRuntime({ kind, env: { PATH: process.env.PATH, BOARD_TOKEN: 'fixture' }, readFile: async () => 'spec',
      exec: async (_, argv) => { launch = argv.slice(argv.indexOf('--') + 1); return { stdout: '{"address":"t1"}' }; },
      spawn: (cmd, argv, options) => { launch = [cmd, ...argv]; launch.env = options.env; return childProcess(123); } });
    await runtime.spawn({ ...SPAWN, worktree });
    const prefix = launch.slice(0, launch.indexOf('devin'));
    const run = command => spawnSync(prefix[0] ?? '/bin/bash', [...prefix.slice(1), ...(prefix.length ? ['/bin/bash'] : []), '-c', command],
      { cwd: worktree, env: launch.env ?? { PATH: process.env.PATH, BOARD_TOKEN: 'fixture' }, encoding: 'utf8' });
    for (const body of ['rm -rf valuable', ': http://169.254.169.254/', ': ../other/.env', ': ~/.ssh/id_ed25519']) {
      const result = run(`echo reached; ${body}`);
      assert.notEqual(result.status, 0, `${kind}: ${body}`);
      assert.equal(result.stdout, '');
    }
    assert.equal(run('printf "ok%s" "$BOARD_TOKEN"').stdout, 'ok');
  }
});

test('Pi worker extension denies native credential reads and emits hard breaker exits', async () => {
  let launch;
  const runtime = createWorkerRuntime({ kind: 'subproc', maxCompactions: 2, env: { PATH: process.env.PATH },
    readFile: async () => 'spec', spawn: (_, args, opts) => { launch = { args, opts }; return childProcess(123); } });
  await runtime.spawn({ ...SPAWN, executor: 'pi/test' });
  const extension = launch.args[launch.args.indexOf('--extension') + 1];
  const prelude = `import assert from 'node:assert/strict'; const handlers = {}; (await import(process.argv[1])).default({on(k,h){handlers[k]=h}});\n`;
  const run = code => spawnSync(process.execPath, ['--input-type=module', '-e', prelude + code, extension], { env: launch.opts.env });
  const checks = `for (const path of ['../private/.env', '~/.ssh/config']) assert.equal(handlers.tool_call({toolCallId:'id',toolName:'read',input:{path}}, {cwd:'/tmp/worktree'}).block, true);\n`;
  assert.equal(run(checks + `handlers.session_before_compact();`).status, 0);
  assert.equal(run(checks + `handlers.session_before_compact(); handlers.session_before_compact();`).status, 77);
  assert.equal(run(`for (let i=0;i<3;i++) { handlers.tool_call({toolCallId:i,toolName:'bash',input:{command:'false'}},{cwd:'/tmp/worktree'}); handlers.tool_execution_end({toolCallId:i,toolName:'bash',isError:true,result:{content:'failed'}}); }`).status, 76);
});

test('headless Agy writer stops on distinct completed checkpoint events, not ACTIVE or duplicate updates', async () => {
  const child = childProcess(123);
  const runtime = createWorkerRuntime({ kind: 'subproc', maxCompactions: 2, readFile: async () => 'spec', spawn: () => child });
  const { runtimeId } = await runtime.spawn({ ...SPAWN, executor: 'agy/test' });
  const emit = (step_index, state) => child.stdout.emit('data', JSON.stringify({ event: 'step_update', step_update: {
    conversation_id: 'one', step_type: 'checkpoint', step_index, state } }) + '\n');
  emit(1, 'ACTIVE'); emit(1, 'DONE'); emit(1, 'DONE');
  assert.equal(child.killed, undefined);
  emit(2, 'DONE');
  assert.equal(child.killed, 'SIGKILL');
  child.emit('exit', null, 'SIGKILL');
  assert.equal((await runtime.observe({ runtimeId })).reason, 'worker_compaction_limit');
});

function hcMock(respond) {
  const calls = [];
  const exec = async (command, argv, options) => {
    calls.push({ command, argv, options });
    return respond(command, argv, options);
  };
  return { calls, exec };
}

function childProcess(pid) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = pid;
  child.kill = signal => { child.killed = signal; return true; };
  return child;
}

test('executor command builders map devin, pi and agy to safe argv arrays', () => {
  const prompt = 'fix it; $(rm -rf /) && stay literal\nsecond line';
  const devin = buildExecutorCommand({ provider: 'acp-devin', model: 'swe-2-1-medium' }, { prompt });
  assert.equal(devin.command, 'devin');
  assert.deepEqual(devin.argv, ['--model', 'swe-2-1-medium', '--', prompt]);
  const devinDirect = buildExecutorCommand({ provider: 'devin', model: 'claude-opus-5-5-high' }, { prompt, permissionMode: 'full' });
  assert.equal(devinDirect.command, 'devin');
  assert.deepEqual(devinDirect.argv, ['--model', 'claude-opus-5-5-high', '--permission-mode', 'dangerous',
    '--respect-workspace-trust', 'false', '--', prompt]);
  const pi = buildExecutorCommand({ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash', reasoningLevel: 'medium' },
    { prompt, interactive: false, followUp: true });
  assert.equal(pi.command, 'pi');
  assert.deepEqual(pi.argv, ['--model', 'opencode-go/deepseek-v4.1-flash', '--thinking', 'medium',
    '--continue', '--no-extensions', '--print', '--', prompt]);
  const agy = buildExecutorCommand({ provider: 'acp-antigravity-acp', model: 'gemini-4-neon', effort: 'high' }, { prompt });
  assert.equal(agy.command, 'agy');
  assert.deepEqual(agy.argv, ['--model', 'gemini-4-neon', '--effort', 'high', '--prompt-interactive', prompt]);
  const agyDash = buildExecutorCommand({ provider: 'acp-antigravity-acp', model: 'gemini-4-neon', effort: 'xhigh' },
    { prompt: '-leading-dash', interactive: false, permissionMode: 'full' });
  assert.deepEqual(agyDash.argv, ['--model', 'gemini-4-neon', '--effort', 'xhigh',
    '--dangerously-skip-permissions', '--print=-leading-dash']);
  const devinFile = buildExecutorCommand({ provider: 'acp-devin', model: 'swe-2-1-medium' },
    { prompt, promptFile: '/tmp/prompt.md', permissionMode: 'full' });
  assert.deepEqual(devinFile.argv, ['--model', 'swe-2-1-medium', '--permission-mode', 'dangerous',
    '--respect-workspace-trust', 'false', '--prompt-file', '/tmp/prompt.md']);
  const devinEdits = buildExecutorCommand({ provider: 'acp-devin', model: 'swe-2-1-medium' },
    { prompt, permissionMode: 'accept-edits' });
  assert.deepEqual(devinEdits.argv, ['--model', 'swe-2-1-medium', '--permission-mode', 'accept-edits',
    '--respect-workspace-trust', 'false', '--', prompt]);
  const agyFull = buildExecutorCommand({ provider: 'agy', model: 'gemini-4-neon' },
    { prompt, permissionMode: 'full' });
  assert.deepEqual(agyFull.argv, ['--model', 'gemini-4-neon', '--dangerously-skip-permissions',
    '--prompt-interactive', prompt]);
  // pi 1.6+ спрашивает "Trust project folder?" в интерактиве; --approve снимает
  // блокирующий промпт для автономного воркера, как --respect-workspace-trust false у devin.
  const piFull = buildExecutorCommand({ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
    { prompt, permissionMode: 'full' });
  assert.deepEqual(piFull.argv, ['--model', 'opencode-go/deepseek-v4.1-flash', '--approve',
    '--no-extensions', '--', prompt]);
  const piEdits = buildExecutorCommand({ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
    { prompt, permissionMode: 'accept-edits', interactive: false });
  assert.deepEqual(piEdits.argv, ['--model', 'opencode-go/deepseek-v4.1-flash', '--approve',
    '--no-extensions', '--print', '--', prompt]);
  assert.equal(pi.argv.includes('--approve'), false);
  assert.throws(() => buildExecutorCommand({ provider: 'pi', model: 'x' },
    { prompt, permissionMode: 'smart' }), /permission_mode_invalid/);
  assert.throws(() => buildExecutorCommand({ provider: 'acp-devin', model: 'swe-2-1-medium' },
    { prompt, permissionMode: 'smart' }), /permission_mode_invalid/);
  for (const built of [devin, pi, agy]) {
    assert.equal(built.argv.includes('sh'), false);
    assert.equal(built.argv.includes('bash'), false);
    assert.equal(built.argv.filter(arg => arg === prompt).length, 1);
  }
  assert.throws(() => buildExecutorCommand({ provider: 'bogus', model: 'x' }, { prompt }), /executor_unsupported/);
  assert.throws(() => buildExecutorCommand({ provider: 'pi', model: 'x' }, { prompt: '' }), /worker_prompt_invalid/);
  assert.throws(() => buildExecutorCommand({ provider: 'pi' }, { prompt }), /executor_model_invalid/);
});

test('resume command builders preserve executor flags and session continuation contracts', () => {
  const devin = buildResumeCommand({ provider: 'acp-devin', model: 'swe-2-1-medium' },
    { sessionId: 'ses-1', prompt: 'continue WIP', promptFile: '/tmp/follow-up.md', permissionMode: 'full' });
  assert.deepEqual(devin.argv, ['--model', 'swe-2-1-medium', '--permission-mode', 'dangerous',
    '--respect-workspace-trust', 'false', '-r', 'ses-1', '--prompt-file', '/tmp/follow-up.md']);
  const freshDevin = buildResumeCommand({ provider: 'acp-devin', model: 'swe-2-1-medium' },
    { prompt: 'continue WIP' });
  assert.deepEqual(freshDevin.argv, ['--model', 'swe-2-1-medium', '--', 'continue WIP']);
  const pi = buildResumeCommand({ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash', effort: 'medium' },
    { prompt: 'continue WIP', interactive: false });
  assert.deepEqual(pi.argv, ['--model', 'opencode-go/deepseek-v4.1-flash', '--thinking', 'medium',
    '--continue', '--no-extensions', '--print', '--', 'continue WIP']);
  const piApproved = buildResumeCommand({ provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' },
    { prompt: 'continue WIP', permissionMode: 'full', interactive: false });
  assert.deepEqual(piApproved.argv, ['--model', 'opencode-go/deepseek-v4.1-flash', '--approve',
    '--continue', '--no-extensions', '--print', '--', 'continue WIP']);
  const agy = buildResumeCommand({ provider: 'acp-antigravity-acp', model: 'gemini-4-neon', effort: 'high' },
    { sessionId: 'conv-1', prompt: 'continue WIP', permissionMode: 'full', interactive: false });
  assert.deepEqual(agy.argv, ['--model', 'gemini-4-neon', '--effort', 'high',
    '--dangerously-skip-permissions', '--resume', 'conv-1', '--print', 'continue WIP']);
  const agyLatest = buildResumeCommand({ provider: 'agy', model: 'gemini-4-neon' }, { prompt: 'continue WIP' });
  assert.deepEqual(agyLatest.argv, ['--model', 'gemini-4-neon', '--continue', '--prompt-interactive', 'continue WIP']);
});

test('zcode builds headless prompts and interactive turns for both provider aliases', () => {
  const prompt = 'review this; $(stay literal)\nsecond line';
  for (const [provider, model] of [
    ['zcode', 'account:zai-individual-coding-plan/GLM-5.3-Flash'],
    ['acp-zcode-start', 'account:zai-start-plan/GLM-5.3-Flash'],
  ]) {
    const spec = { provider, model: 'glm-5.3-flash', effort: 'high' };
    const built = buildExecutorCommand(spec, { prompt, interactive: false, permissionMode: 'full' });
    assert.equal(built.command, 'zcode');
    assert.deepEqual(built.argv, ['--model', model, '--effort', 'high', '--mode', 'yolo', '-p', prompt]);
    const tui = buildExecutorCommand(spec, { prompt, permissionMode: 'accept-edits' });
    assert.deepEqual(tui.argv, ['--model', model, '--effort', 'high', '--mode', 'edit']);
    assert.equal(tui.initialInput, prompt);
    assert.deepEqual(buildExecutorCommand(spec, { prompt, interactive: false }).argv,
      ['--model', model, '--effort', 'high', '--mode', 'guarded', '-p', prompt]);
    assert.deepEqual(buildExecutorCommand(spec, { prompt: '--help', interactive: false, followUp: true,
      permissionMode: 'accept-edits' }).argv.slice(-2), ['-c', '-p--help']);
  }
});

test('zcode bare models use provider-specific default account prefixes', () => {
  const prompt = 'route the model';
  assert.deepEqual(buildExecutorCommand({ provider: 'acp-zcode-start', model: 'glm-5.3-flash' },
    { prompt, interactive: false }).argv.slice(0, 2), ['--model', 'account:zai-start-plan/GLM-5.3-Flash']);
  assert.deepEqual(buildExecutorCommand({ provider: 'zcode', model: 'glm-5.3-flash' },
    { prompt, interactive: false }).argv.slice(0, 2), ['--model', 'account:zai-individual-coding-plan/GLM-5.3-Flash']);
});

test('zcode explicit account-qualified models are validated and canonicalized', () => {
  const prompt = 'route the explicit model';
  assert.deepEqual(buildExecutorCommand({ provider: 'acp-zcode-start', model: 'account:zai-start-plan/GLM-5.3-Flash' },
    { prompt, interactive: false }).argv.slice(0, 2), ['--model', 'account:zai-start-plan/GLM-5.3-Flash']);
  assert.deepEqual(buildExecutorCommand({ provider: 'zcode', model: 'account:zai-individual-coding-plan/glm-5.3' },
    { prompt, interactive: false }).argv.slice(0, 2), ['--model', 'account:zai-individual-coding-plan/GLM-5.3']);
  assert.throws(() => buildExecutorCommand({ provider: 'acp-zcode-start', model: 'account:untrusted/GLM-5.3-Flash' },
    { prompt, interactive: false }), /executor_model_invalid/);
  assert.throws(() => buildExecutorCommand({ provider: 'zcode', model: 'account:zai-start-plan/glm-unknown' },
    { prompt, interactive: false }), /executor_model_invalid/);
});

test('zcode resumes the named session or continues the latest in the worktree', () => {
  const spec = { provider: 'zcode', model: 'GLM-5.3' };
  const base = ['--model', 'account:zai-individual-coding-plan/GLM-5.3', '--mode', 'edit'];
  const prompt = 'continue WIP';
  assert.deepEqual(buildResumeCommand(spec, { sessionId: 'sess_123', prompt, permissionMode: 'accept-edits', interactive: false }).argv,
    [...base, '--resume', 'sess_123', '-p', prompt]);
  const resumed = buildResumeCommand(spec, { prompt, permissionMode: 'accept-edits' });
  assert.deepEqual(resumed.argv, [...base, '-c']);
  assert.equal(resumed.initialInput, prompt);
  assert.throws(() => buildResumeCommand(spec, { prompt, sessionId: 'bad session' }), /session_id_invalid/);
});

test('hc delivers the zcode TUI prompt on spawn and resume to the launched address', async () => {
  const prompt = 'implement the card\nwithout interpreting $HOME';
  for (const method of ['spawn', 'resume']) {
    const { calls, exec } = hcMock(async (_, argv) => ({ stdout: JSON.stringify(argv[0] === 'run' ? { address: 't7' } :
      argv[0] === 'get' ? { address: 't7', state: 'live', argv: ['zcode'],
        labels: { 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId, 'darkfactory.executor': 'zcode' } } : { started: true }) }));
    const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => prompt });
    const launched = await runtime[method]({ ...SPAWN, executor: { provider: 'zcode', model: 'GLM-5.3-Flash' }, permissionMode: 'accept-edits' });
    assert.equal(launched.terminalId, 't7');
    assert.equal(calls[0].argv.includes(prompt), false);
    assert.ok(calls[0].argv.includes('darkfactory.executor=zcode'));
    assert.deepEqual(calls[1].argv, ['get', '--json', '--', 't7']);
    assert.deepEqual(calls[2].argv, ['send', '--json', '--', 't7', prompt]);
    assert.deepEqual(calls[3].argv, ['label', '--json', '--', 't7', 'darkfactory.input=started']);
  }
});

test('hc refuses to deliver the zcode prompt to a terminal that is not the launched worker', async () => {
  const prompt = 'implement the card';
  for (const method of ['spawn', 'resume']) {
    const { calls, exec } = hcMock(async (_, argv) => ({ stdout: JSON.stringify(argv[0] === 'run' ? { address: 't7' } :
      argv[0] === 'get' ? { address: 't7', state: 'live', argv: ['/bin/bash'],
        labels: { 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId, 'darkfactory.executor': 'zcode' } } : { started: true }) }));
    const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => prompt });
    await assert.rejects(() => runtime[method]({ ...SPAWN, executor: { provider: 'zcode', model: 'GLM-5.3-Flash' },
      permissionMode: 'accept-edits' }), /hc_prompt_target_mismatch/);
    assert.equal(calls[0].argv[0], 'run');
    assert.deepEqual(calls.slice(1).map(c => c.argv), [['get', '--json', '--', 't7']]);
  }
});

for (const stage of ['get', 'send', 'label']) {
  test(`zcode launch preserves a ${stage} error without killing a possible writer`, async () => {
    const original = new Error(`${stage} failed`);
    const { calls, exec } = hcMock(async (_, [op]) => {
      if (op === stage) throw original;
      if (op === 'run') return { stdout: JSON.stringify({ address: 't7' }) };
      if (op === 'get') return { stdout: JSON.stringify({ address: 't7', state: 'live', argv: ['zcode'],
        labels: { 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId, 'darkfactory.executor': 'zcode' } }) };
      if (op === 'send') return { stdout: JSON.stringify({ started: true }) };
      assert.fail(op);
    });
    const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
    await assert.rejects(runtime.spawn({ ...SPAWN, executor: { provider: 'zcode', model: 'GLM-5.3' } }),
      error => error === original);
    const operations = ['run', 'get', 'send', 'label'];
    assert.deepEqual(calls.map(c => c.argv[0]), operations.slice(0, operations.indexOf(stage) + 1));
  });
}

test('hc retires only a confirmed live shell replacement for a labeled worker', async () => {
  const worker = (name, argv, foreground) => ({ state: 'live', keep: true, address: 't9', labels: { 'darkfactory.executor': name }, argv, foreground });
  for (const [terminal, respawned] of [
    [worker('devin', ['/bin/bash'], { name: 'bash', argv: ['/bin/bash'] }), true],
    [worker('pi', ['sh']), false], [worker('agy', ['/bin/zsh'], { name: 'zsh', argv: ['/bin/zsh'] }), true],
    [worker('zcode', ['bash'], null), false],
    [worker('devin', ['devin', '--model', 'x'], { name: 'bash' }), false],
    [worker('pi', ['/bin/bash'], { name: 'pi' }), false],
    [worker('zcode', ['zcode'], { name: 'git' }), false],
    [worker('agy', ['sh', '-c', 'agy'], { name: 'sh' }), false],
    [worker('devin', ['bash'], { name: 'node' }), false],
    [worker('pi', ['/tmp/bash'], null), false], [worker('bash', ['bash'], null), false],
    [worker(undefined, ['bash'], null), false], [worker('devin', undefined, null), false],
    [{ ...worker('pi', ['sh'], null), exit_code: 2 }, false],
  ]) {
    const { calls, exec } = hcMock(async (_, argv) => {
      if (argv[0] === 'kill' && terminal.labels['darkfactory.executor'] === 'pi') throw new Error('already gone');
      return { stdout: JSON.stringify(argv[0] === 'get' ? terminal : {}) };
    });
    const observed = await createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId: 'worker-name' });
    assert.deepEqual(observed, respawned ? { state: 'exited', exitCode: 137, missing: true, respawnedShell: true } :
      terminal.exit_code ? { state: 'exited', exitCode: 2 } : { state: 'working' }, JSON.stringify(terminal));
    assert.equal(calls.filter(c => c.argv[0] === 'kill').length, 0, 'unowned observation cannot signal a PTY');
    if (respawned) {
      const { taskId, attemptId } = SPAWN;
      terminal.labels['darkfactory.task'] = taskId;
      terminal.labels['darkfactory.attempt'] = attemptId;
      const runtimeId = deterministicRuntimeId('hc', taskId, attemptId);
      await createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId, taskId, attemptId });
      assert.deepEqual(calls.filter(c => c.argv[0] === 'kill').map(c => c.argv), [['kill', '--json', '--', 't9']]);
    }
  }
});

test('hc spawn uses run --bg, non-kept labels and a shell-free argv tail', async () => {
  const prompt = 'worker prompt with spaces; $(not_shell) `literal`';
  const { calls, exec } = hcMock(async () => ({ stdout: JSON.stringify({ address: 't7', pid: 123 }) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, env: { MARKER: '1' }, readFile: async () => prompt });
  const spawned = await runtime.spawn({ ...SPAWN, permissionMode: 'full' });
  assert.deepEqual(spawned, { runtimeId: 'df-3840-d0d63638ee', transport: 'hc', terminalId: 't7', pid: 123 });
  assert.equal(calls.length, 1);
  const { command, argv, options } = calls[0];
  assert.equal(command, 'hc');
  assert.deepEqual(argv.slice(0, 7), ['run', '--bg', '--no-parent', '--no-notify', '--json', '--cwd', '/tmp/worktree']);
  assert.deepEqual(argv.slice(7, 9), ['--name', 'df-3840-d0d63638ee']);
  assert.equal(argv.includes('--keep'), false);
  assert.equal(options.env.MARKER, '1');
  const labels = argv.filter((arg, i) => argv[i - 1] === '--label');
  assert.ok(labels.includes('darkfactory.task=3840'));
  assert.ok(labels.includes('darkfactory.attempt=attempt-1'));
  assert.ok(labels.includes('darkfactory.executor=devin'));
  assert.ok(labels.includes('herdr.space=Factory'));
  assert.ok(labels.includes('herdr.tab=Task 3840'));
  const separator = argv.indexOf('--');
  assert.deepEqual(argv.slice(separator + 1),
    [...hcEnv, 'devin', '--process-model', 'in-process', '--model', 'swe-2-1-medium', '--permission-mode', 'dangerous',
      '--respect-workspace-trust', 'false', '--prompt-file', '/tmp/prompt.md']);
  assert.equal(argv.includes(prompt), false);
  assert.equal(argv.includes('sh'), false);
  assert.equal(argv.includes('bash'), false);
});

test('hc spawns pi with extensions disabled independently of effort and permissions', async () => {
  const prompt = 'implement the card';
  const { calls, exec } = hcMock(async () => ({ stdout: JSON.stringify({ address: 't7' }) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => prompt });
  for (const permissionMode of [undefined, 'full', 'accept-edits']) {
    for (const effort of [undefined, 'high']) {
      await runtime.spawn({ ...SPAWN, executor: { provider: 'pi', model: 'x', effort }, permissionMode });
      const { argv } = calls.at(-1);
      assert.deepEqual(argv.slice(argv.indexOf('--') + 1), [...hcEnv, 'pi', ...piGuard, '--model', 'x',
        ...(effort ? ['--thinking', effort] : []), ...(permissionMode ? ['--approve'] : []),
        '--no-extensions', '--', prompt]);
    }
  }
});

test('hc spawn requires a top-level attested terminal address', async () => {
  const { exec } = hcMock(async () => ({ stdout: JSON.stringify({ terminal: { address: 'nested-t7' } }) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  await assert.rejects(() => runtime.spawn(SPAWN), /hc_spawn_unattested/);
});

test('hc feedback, observe and stop map CLI results to the runtime contract', async () => {
  const { calls, exec } = hcMock(async (command, argv) => {
    if (argv[0] === 'send') return { stdout: JSON.stringify({ turn: 3, started: true, status: 'idle' }) };
    if (argv[0] === 'get') return { stdout: JSON.stringify({ state: 'live', turn: 3, status: { state: 'blocked' } }) };
    if (argv[0] === 'read') return { stdout: JSON.stringify({ text: 'line 1\nline 2\n' }) };
    if (argv[0] === 'kill') return { stdout: JSON.stringify({ state: 'finished', exit_code: 0, reason: 'killed' }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec });
  assert.deepEqual(await runtime.feedback({ runtimeId: 't7', message: 'fix the red test' }),
    { delivered: true, turn: 3, started: true, status: 'idle' });
  assert.deepEqual(await runtime.observe({ runtimeId: 't7' }), { state: 'blocked', turn: 3, tail: 'line 1\nline 2\n' });
  assert.deepEqual(await runtime.stop({ runtimeId: 't7' }), { stopped: false, reason: 'hc_stop_unproved' });
  assert.deepEqual(calls[0].argv, ['send', '--json', '--', 't7', 'fix the red test']);
  assert.deepEqual(calls[1].argv, ['get', '--json', '--', 't7']);
  assert.deepEqual(calls[2].argv, ['read', '--json', '--lines', '40', '--', 't7']);
  assert.equal(calls.length, 3);
});

test('hc observe treats a finished terminal as exited even when its exit code is non-zero', async () => {
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify({ state: 'finished', exit_code: 2, reason: 'exited' }) }
    : { stdout: JSON.stringify({ text: 'failure tail' }) });
  const runtime = createWorkerRuntime({ kind: 'hc', exec });
  assert.deepEqual(await runtime.observe({ runtimeId: 't9' }),
    { state: 'exited', exitCode: 2, usage: { unavailable: true, reason: 'usage_unavailable' }, tail: 'failure tail' });
});

test('hc observe reports a vanished terminal only for an explicit negative get response', async () => {
  const runtimeId = 'df-gone';
  for (const stderr of ['{"error":{"kind":"not_found"}}', 'not_found', 'hc: no terminal "df-gone"']) {
    const { calls, exec } = hcMock(() => { throw Object.assign(new Error('hc get exited 3'), { code: 3, stderr }); });
    const observed = await createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId });
    assert.deepEqual(observed, { state: 'exited', exitCode: 137, missing: true });
    assert.ok(Object.isFrozen(observed));
    assert.deepEqual(calls.map(c => c.argv), [['get', '--json', '--', runtimeId]]);
  }
  for (const error of [new Error('connection refused'), new Error('no terminal response from daemon'),
    Object.assign(new Error('get timed out'), { killed: true, signal: 'SIGTERM', stderr: 'no terminal' }),
    Object.assign(new Error('unknown hc failure'), { stderr: '{"error":{"kind":"transport","detail":"not_found"}}' })]) {
    const { exec } = hcMock(() => { throw error; });
    await assert.rejects(createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId }), e => e === error);
  }
});

test('hc observe keeps a valid hc get result when hc read fails transiently', async () => {
  const { calls, exec } = hcMock(async (command, argv) => {
    if (argv[0] === 'get') return { stdout: JSON.stringify({ state: 'finished', exit_code: 137, turn: 2 }) };
    if (argv[0] === 'read') throw new Error('transient read failure');
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec });
  assert.deepEqual(await runtime.observe({ runtimeId: 't10' }), { state: 'exited', turn: 2, exitCode: 137 });
  assert.deepEqual(calls.map(call => call.argv[0]), ['get', 'read']);
});

test('probeAvailability probes hc plus the executor and classifies missing tools', async () => {
  const missing = Object.assign(new Error('spawn hc ENOENT'), { code: 'ENOENT' });
  const { calls, exec } = hcMock(async command => {
    if (command === 'hc') throw missing;
    return { stdout: 'devin 1' };
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec });
  assert.deepEqual(await runtime.probeAvailability({ provider: 'acp-devin', model: 'swe-2-1-medium' }),
    { status: 'confirmed_refusal', activeBackgroundAgentCount: 0, reason: 'hc_not_found' });
  assert.deepEqual(calls.map(call => [call.command, call.argv]), [['hc', ['--version']]]);
  assert.deepEqual(await runtime.probeAvailability({ provider: 'bogus', model: 'x' }),
    { status: 'confirmed_refusal', activeBackgroundAgentCount: 0, reason: 'executor_unsupported' });

  const nonzero = Object.assign(new Error('devin --version exited 1'), { code: 1 });
  const failingExec = async command => {
    if (command === 'hc') return { stdout: 'hc 1' };
    throw nonzero;
  };
  const failingRuntime = createWorkerRuntime({ kind: 'hc', exec: failingExec });
  assert.deepEqual(await failingRuntime.probeAvailability({ provider: 'acp-devin', model: 'swe-2-1-medium' }),
    { status: 'confirmed_refusal', activeBackgroundAgentCount: 0, reason: 'devin_probe_failed' });

  const ambiguousRuntime = createWorkerRuntime({ kind: 'subproc', exec: async () => {
    throw Object.assign(new Error('probe timed out'), { code: 'ETIMEDOUT' });
  } });
  assert.deepEqual(await ambiguousRuntime.probeAvailability({ provider: 'pi', model: 'openai/gpt-6.2-sol' }),
    { status: 'unknown_outcome', reason: 'pi_probe_unknown' });
});

test('subproc spawn runs a print-mode turn directly and observes its deterministic tail', async () => {
  const children = [];
  const launches = [];
  const spawn = (command, argv, options) => {
    const child = childProcess(4321 + children.length);
    children.push(child);
    launches.push({ command, argv, options });
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: 'unused' }),
    env: { SUBPROC_TEST: '1' }, spawn, readFile: async () => 'initial prompt' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'openai/gpt-6.2-sol', reasoningLevel: 'medium' } });
  assert.deepEqual(spawned, { runtimeId: 'subproc-d0d63638ee89', transport: 'subproc', pid: 4321 });
  assert.equal(launches[0].command, 'pi');
  assert.deepEqual(launches[0].argv, [...piGuard, '--model', 'openai/gpt-6.2-sol', '--thinking', 'medium',
    '--no-extensions', '--print', '--', 'initial prompt']);
  assert.equal(launches[0].options.cwd, '/tmp/worktree');
  assert.equal(launches[0].options.env.SUBPROC_TEST, '1');
  assert.deepEqual(await runtime.observe({ runtimeId: spawned.runtimeId }), { state: 'working' });
  children[0].stdout.emit('data', 'worker output');
  children[0].emit('exit', 0, null);
  const terminal = await runtime.observe({ runtimeId: spawned.runtimeId });
  assert.equal(terminal.state, 'done');
  assert.equal(terminal.turn, 1);
  assert.equal(terminal.exitCode, 0);
  assert.equal(terminal.tail, 'worker output');
  assert.equal(Number.isFinite(terminal.durationMs), true);
  assert.deepEqual(terminal.usage, { unavailable: true, reason: 'usage_unavailable' });
  assert.deepEqual(await runtime.observe({ runtimeId: 'missing' }), { state: 'exited' });
});

test('subproc devin spawn uses prompt files and permission flags instead of argv prompts', async () => {
  const launches = [];
  const spawn = (command, argv, options) => {
    launches.push({ command, argv, options });
    return childProcess(4700);
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'large worker prompt' });
  await runtime.spawn({ ...SPAWN, permissionMode: 'accept-edits' });
  assert.equal(launches[0].command, 'devin');
  assert.deepEqual(launches[0].argv, ['--process-model', 'in-process', '--model', 'swe-2-1-medium', '--permission-mode', 'accept-edits',
    '--respect-workspace-trust', 'false', '--print', '--prompt-file', '/tmp/prompt.md']);
  assert.equal(launches[0].argv.includes('large worker prompt'), false);
});

const oldHcTerminal = { state: 'finished', address: 't-old', labels: {
  'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };

test('runtime.resume launches an hc continuation with resume labels and a fresh runtime id', async () => {
  const { calls, exec } = hcMock(async (_, [op]) => ({ stdout: JSON.stringify(op === 'get' ? oldHcTerminal : { address: 't-resume', pid: 3210 }) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'resume the WIP' });
  const resumed = await runtime.resume({ ...SPAWN, sessionId: 'ses-9', permissionMode: 'full' });
  assert.equal(resumed.transport, 'hc');
  assert.equal(resumed.terminalId, 't-resume');
  assert.notEqual(resumed.runtimeId, deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId));
  assert.equal(isWorkerThreadId(resumed.runtimeId), true);
  const argv = calls[0].argv;
  assert.deepEqual(argv.slice(0, 7), ['run', '--bg', '--no-parent', '--no-notify', '--json', '--cwd', '/tmp/worktree']);
  assert.equal(argv.includes('--keep'), false);
  const labels = argv.filter((arg, i) => argv[i - 1] === '--label');
  assert.ok(labels.includes('darkfactory.resumed=true'));
  const separator = argv.indexOf('--');
  assert.deepEqual(argv.slice(separator + 1), [...hcEnv, 'devin', '--process-model', 'in-process', '--model', 'swe-2-1-medium',
    '--permission-mode', 'dangerous', '--respect-workspace-trust', 'false', '-r', 'ses-9',
    '--prompt-file', '/tmp/prompt.md']);
  const specifiedId = 'df-specified-abcdef1234';
  const specified = await runtime.resume({ ...SPAWN, runtimeId: specifiedId, sessionId: 'ses-9' });
  assert.equal(specified.runtimeId, specifiedId);
  // Remove the bound finished terminal, then run under the same name.
  const runCalls = calls.filter(call => call.argv[0] === 'run');
  assert.equal(runCalls.length, 2);
  assert.deepEqual(runCalls[1].argv.slice(7, 9), ['--name', specifiedId]);
});

test('subproc resume continues in the worktree after a crashed terminal turn', async () => {
  const children = [];
  const launches = [];
  const spawn = (command, argv, options) => {
    const child = childProcess(5200 + children.length);
    children.push(child);
    launches.push({ command, argv, options });
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'continue after crash' });
  const executor = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash', reasoningLevel: 'medium' };
  const spawned = await runtime.spawn({ ...SPAWN, executor });
  children[0].emit('exit', 9, null);
  const crashed = await runtime.observe({ runtimeId: spawned.runtimeId });
  assert.equal(crashed.state, 'exited');
  assert.equal(crashed.turn, 1);
  assert.equal(crashed.exitCode, 9);
  assert.equal(Number.isFinite(crashed.durationMs), true);
  const resumed = await runtime.resume({ ...SPAWN, executor, runtimeId: spawned.runtimeId });
  assert.equal(resumed.runtimeId, spawned.runtimeId);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].options.cwd, '/tmp/worktree');
  assert.deepEqual(launches[1].argv, [...piGuard, '--model', 'opencode-go/deepseek-v4.1-flash', '--thinking', 'medium',
    '--continue', '--no-extensions', '--print', '--', 'continue after crash']);
});

test('subproc terminal session eviction is bounded without losing the latest exit', async () => {
  const children = [];
  const spawn = () => {
    const child = childProcess(7000 + children.length);
    children.push(child);
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'prompt' });
  const executor = { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' };
  const runtimeIds = [];
  for (let i = 0; i < 33; i += 1) {
    const runtimeId = `subproc-${String(i).padStart(12, '0')}`;
    runtimeIds.push(runtimeId);
    await runtime.spawn({ ...SPAWN, executor, runtimeId });
  }
  for (const child of children) child.emit('exit', 1, null);
  assert.deepEqual(await runtime.observe({ runtimeId: runtimeIds[0] }), { state: 'exited' });
  const latest = await runtime.observe({ runtimeId: runtimeIds.at(-1) });
  assert.equal(latest.state, 'exited');
  assert.equal(latest.turn, 1);
  assert.equal(latest.exitCode, 1);
  assert.equal(Number.isFinite(latest.durationMs), true);
});

test('subproc feedback starts a structured continuation turn and stop signals an active child', async () => {
  const children = [];
  const launches = [];
  const spawn = (command, argv) => {
    const child = childProcess(5000 + children.length);
    children.push(child);
    launches.push({ command, argv });
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'initial' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'medium' } });
  children[0].emit('exit', 0, null);
  const sent = await runtime.feedback({ runtimeId: spawned.runtimeId, message: 'address L2 finding' });
  assert.deepEqual(sent, { delivered: true, turn: 1, pid: 5001 });
  assert.equal(launches[1].command, 'agy');
  assert.deepEqual(launches[1].argv.slice(0, 6), ['--model', 'gemini-4-neon', '--effort', 'medium', '--continue', '--print']);
  const followUp = launches[1].argv.at(-1);
  assert.equal(followUp, buildFollowUpMessage({ taskId: '3840', attemptId: 'attempt-1', message: 'address L2 finding' }));
  assert.match(followUp, /task_id: 3840/);
  assert.match(followUp, /address L2 finding/);
  // stop дожидается фактического выхода: SIGTERM отправлен, exit подтверждён —
  // только тогда stopped: true. Состояние 'working' из отправки сигнала —
  // недоказанная остановка и так не отчитывается никогда.
  children[1].kill = signal => {
    children[1].killed = signal;
    setTimeout(() => children[1].emit('exit', null, 'SIGTERM'), 2);
  };
  assert.deepEqual(await runtime.stop({ runtimeId: spawned.runtimeId }),
    { stopped: true, state: 'exited', signal: 'SIGTERM' });
  assert.equal(children[1].killed, 'SIGTERM');
  // Повторный stop терминальной сессии идемпотентно подтверждает выход:
  // событие exit уже наблюдено в этом процессе.
  assert.deepEqual(await runtime.stop({ runtimeId: spawned.runtimeId }),
    { stopped: true, state: 'exited', signal: 'SIGTERM' });
});

// Astra P1-4: subproc stop подтверждает фактический выход процесса — ожидание
// после SIGTERM, fallback SIGKILL, stopped: false без подтверждения и для
// неизвестных сессий (post-restart amnesia не выдаётся за exited).
test('subproc stop falls back to SIGKILL when SIGTERM is ignored', async () => {
  const children = [];
  const spawn = () => {
    const child = childProcess(6100 + children.length);
    children.push(child);
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'prompt' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  const child = children[0];
  const signals = [];
  child.kill = signal => {
    signals.push(signal);
    if (signal === 'SIGKILL') setTimeout(() => child.emit('exit', null, 'SIGKILL'), 2);
  };
  const outcome = await runtime.stop({ runtimeId: spawned.runtimeId });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL'], 'SIGKILL только после игнорированного SIGTERM');
  assert.deepEqual(outcome, { stopped: true, state: 'exited', signal: 'SIGKILL' });
});

test('subproc stop reports stopped false when the child never exits', async t => {
  const children = [];
  const spawn = () => {
    const child = childProcess(6200 + children.length);
    children.push(child);
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'prompt' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  const signals = [];
  children[0].kill = signal => { signals.push(signal); };
  const outcome = await runtime.stop({ runtimeId: spawned.runtimeId });
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(outcome.stopped, false, 'неподтверждённый выход — stopped: false, а не отправка сигнала');
  assert.equal(outcome.state, 'working');
});

test('subproc stop of an unknown session is stopped false without an exited claim', async () => {
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn: () => childProcess(1), readFile: async () => 'prompt' });
  const outcome = await runtime.stop({ runtimeId: 'subproc-000000000000' });
  assert.deepEqual(outcome, { stopped: false });
  assert.equal(Object.hasOwn(outcome, 'state'), false,
    'неизвестная сессия не декларирует exited: писатель может жить после рестарта контроллера');
  // Повторный вызов детерминирован и не бросает.
  assert.deepEqual(await runtime.stop({ runtimeId: 'subproc-000000000000' }), { stopped: false });
});

test('subproc stop of an already terminal session confirms the observed exit', async () => {
  const children = [];
  const spawn = () => {
    const child = childProcess(6300 + children.length);
    children.push(child);
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn, readFile: async () => 'prompt' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  children[0].emit('exit', 0, null);
  assert.deepEqual(await runtime.stop({ runtimeId: spawned.runtimeId }),
    { stopped: true, state: 'done', exitCode: 0 });
  assert.equal(children[0].killed, undefined, 'сигнал завершённому процессу не отправляется');
});

test('subproc probe does not require hc and invalid input fails before a process starts', async () => {
  const probes = [];
  let launches = 0;
  const runtime = createWorkerRuntime({ kind: 'subproc',
    exec: async command => { probes.push(command); return { stdout: '1.0' }; },
    spawn: () => { launches++; return childProcess(1); },
    readFile: async () => '' });
  assert.deepEqual(await runtime.probeAvailability({ provider: 'pi', model: 'openai/gpt-6.2-sol' }),
    { status: 'available' });
  assert.deepEqual(probes, ['pi']);
  await assert.rejects(() => runtime.spawn(SPAWN), /worker_prompt_invalid/);
  assert.equal(launches, 0);
  assert.throws(() => createWorkerRuntime({ kind: 'pty' }), /worker_runtime_kind_invalid/);
});

test('hc option separator protects positional ids and markdown rework text', async () => {
  const rework = '- Fix line 10\n- Add test';
  const { calls, exec } = hcMock(async (command, argv) => {
    if (argv[0] === 'send') return { stdout: JSON.stringify({ started: true }) };
    if (argv[0] === 'get') return { stdout: JSON.stringify({ state: 'live', status: { state: 'working' } }) };
    if (argv[0] === 'read') return { stdout: JSON.stringify({ text: '' }) };
    if (argv[0] === 'kill') return { stdout: JSON.stringify({ state: 'finished' }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec });
  await runtime.feedback({ runtimeId: 'df-task-0123456789', message: rework });
  await runtime.observe({ runtimeId: 'df-task-0123456789' });
  await runtime.stop({ runtimeId: 'df-task-0123456789' });
  assert.deepEqual(calls[0].argv, ['send', '--json', '--', 'df-task-0123456789', rework]);
  assert.deepEqual(calls[1].argv, ['get', '--json', '--', 'df-task-0123456789']);
  assert.deepEqual(calls[2].argv, ['read', '--json', '--lines', '40', '--', 'df-task-0123456789']);
  assert.equal(calls.length, 3, 'unowned stop is refused before any HC effect');
});

test('deterministic runtime ids round-trip through hc --name and subproc sessions', async () => {
  assert.equal(deterministicRuntimeId('hc', '3840', 'attempt-1'), 'df-3840-d0d63638ee');
  assert.equal(deterministicRuntimeId('subproc', '3840', 'attempt-1'), 'subproc-d0d63638ee89');
  assert.equal(deterministicRuntimeId('hc', 'Task/4049!', 'attempt-2'),
    deterministicRuntimeId('hc', 'Task/4049!', 'attempt-2'));
  assert.throws(() => deterministicRuntimeId('bb', '3840', 'attempt-1'), /worker_runtime_kind_invalid/);

  const hcId = 'df-explicit-0123456789';
  const { calls, exec } = hcMock(async () => ({ stdout: JSON.stringify({ address: 'terminal-address' }) }));
  const hcRuntime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  await assert.rejects(() => hcRuntime.spawn({ ...SPAWN, runtimeId: 'Bad Name' }), /runtime_id_invalid/);
  const hcSpawned = await hcRuntime.spawn({ ...SPAWN, runtimeId: hcId });
  assert.equal(hcSpawned.runtimeId, hcId);
  assert.equal(hcSpawned.terminalId, 'terminal-address');
  assert.deepEqual(calls[0].argv.slice(7, 9), ['--name', hcId]);

  const children = [];
  const subRuntime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn: () => { const child = childProcess(6100 + children.length); children.push(child); return child; },
    readFile: async () => 'prompt' });
  const subId = deterministicRuntimeId('subproc', '3840', 'attempt-1');
  const subSpawned = await subRuntime.spawn({ ...SPAWN, runtimeId: subId,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  assert.equal(subSpawned.runtimeId, subId);
  assert.deepEqual(await subRuntime.observe({ runtimeId: subId }), { state: 'working' });
});

// --- P0/P1 cross-review regressions: hc crash-resume collision, env scrubbing ---

test('hc resume under an existing runtimeId removes the dead terminal before re-running', async () => {
  const { calls, exec } = hcMock(async (command, argv) => {
    if (argv[0] === 'get') return { stdout: JSON.stringify({ ...oldHcTerminal, exit_code: 9, reason: 'exited' }) };
    if (argv[0] === 'kill') return { stdout: JSON.stringify({ state: 'finished', exit_code: 9 }) };
    if (argv[0] === 'rm') return { stdout: JSON.stringify({ removed: 't-dead' }) };
    if (argv[0] === 'run') return { stdout: JSON.stringify({ address: 't-new', pid: 42 }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'resume prompt' });
  const runtimeId = 'df-3840-d0d63638ee';
  const resumed = await runtime.resume({ ...SPAWN, runtimeId, sessionId: 'ses-7' });
  assert.equal(resumed.runtimeId, runtimeId);
  assert.equal(resumed.terminalId, 't-new');
  assert.deepEqual(calls.map(call => call.argv[0]), ['get', 'rm', 'run']);
  assert.deepEqual(calls[0].argv, ['get', '--json', '--', runtimeId]);
  assert.deepEqual(calls[1].argv, ['rm', '--json', '--', 't-old']);
  assert.deepEqual(calls[2].argv.slice(7, 9), ['--name', runtimeId]);
  const separator = calls[2].argv.indexOf('--');
  assert.deepEqual(calls[2].argv.slice(separator + 1), [...hcEnv, 'devin', '--process-model', 'in-process', '--model', 'swe-2-1-medium',
    '-r', 'ses-7', '--prompt-file', '/tmp/prompt.md']);
});

test('hc resume stops and removes a live replacement shell before reusing the worker name', async () => {
  const runtimeId = 'df-3840-d0d63638ee';
  const { calls, exec } = hcMock(async (_, [op]) => ({ stdout: JSON.stringify(op === 'get' ?
    { state: 'live', keep: true, address: 't-old', argv: ['/bin/bash'],
      foreground: { name: 'bash', argv: ['/bin/bash'] }, labels: oldHcTerminal.labels } : op === 'run' ? { address: 't-new' } : {}) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  const resumed = await runtime.resume({ ...SPAWN, runtimeId });
  assert.equal(resumed.terminalId, 't-new');
  assert.deepEqual(calls.slice(0, 3).map(c => c.argv), [['get', '--json', '--', runtimeId],
    ['kill', '--json', '--', 't-old'], ['rm', '--json', '--', 't-old']]);
  assert.deepEqual(calls.map(c => c.argv[0]), ['get', 'kill', 'rm', 'run']);
  assert.deepEqual(calls[3].argv.slice(7, 9), ['--name', runtimeId]);
});

test('hc resume never clobbers a live terminal under the same name', async () => {
  for (const liveTerminal of [
    { state: 'live', status: { state: 'working' } },
    { state: 'live', status: { state: 'idle' } },
    { state: 'live', status: { state: 'done' } },
  ]) {
    const { calls, exec } = hcMock(async (command, argv) => {
      if (argv[0] === 'get') return { stdout: JSON.stringify(liveTerminal) };
      if (argv[0] === 'run') return { stdout: JSON.stringify({ address: 't-x' }) };
      if (argv[0] === 'kill') return { stdout: JSON.stringify({ state: 'finished' }) };
      throw new Error(`unexpected ${argv[0]}`);
    });
    const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
    await assert.rejects(() => runtime.resume({ ...SPAWN, runtimeId: 'df-live-0123456789' }),
      /worker_runtime_exists/);
    assert.equal(calls.some(call => call.argv[0] === 'run'), false, 'run must never start');
    assert.equal(calls.some(call => call.argv[0] === 'kill'), false, 'a live worker is never killed');
  }
});

test('hc resume proceeds without removal when no terminal exists under the runtime id', async () => {
  const { calls, exec } = hcMock(async (command, argv) => {
    if (argv[0] === 'get') {
      throw Object.assign(new Error('hc get exited 3'), {
        code: 3, stderr: '{"error":{"kind":"not_found","message":"no terminal \\"df-gone\\""}}' });
    }
    if (argv[0] === 'run') return { stdout: JSON.stringify({ address: 't-fresh' }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  const resumed = await runtime.resume({ ...SPAWN, runtimeId: 'df-gone-0123456789' });
  assert.equal(resumed.terminalId, 't-fresh');
  assert.deepEqual(calls.map(call => call.argv[0]), ['get', 'run']);
});

test('hc resume fails closed on an unconfirmed terminal probe instead of duplicating the name', async () => {
  const { calls, exec } = hcMock(async (command, argv) => {
    if (argv[0] === 'get') throw Object.assign(new Error('hc server unavailable'), { code: 'ETIMEDOUT' });
    if (argv[0] === 'run') return { stdout: JSON.stringify({ address: 't-dup' }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  await assert.rejects(() => runtime.resume({ ...SPAWN, runtimeId: 'df-probe-0123456789' }),
    /hc server unavailable/);
  assert.deepEqual(calls.map(call => call.argv[0]), ['get']);
});

test('hc resume skips the kill on a finished terminal but requires the removal', async () => {
  const tolerate = hcMock(async (command, argv) => {
    if (argv[0] === 'get') return { stdout: JSON.stringify({ ...oldHcTerminal, exit_code: 1 }) };
    if (argv[0] === 'kill') throw new Error('kill unsupported');
    if (argv[0] === 'rm') return { stdout: JSON.stringify({ removed: 't-dead' }) };
    if (argv[0] === 'run') return { stdout: JSON.stringify({ address: 't-new' }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec: tolerate.exec, readFile: async () => 'prompt' });
  const resumed = await runtime.resume({ ...SPAWN, runtimeId: 'df-dead-0123456789' });
  assert.equal(resumed.terminalId, 't-new');

  const rmFails = hcMock(async (command, argv) => {
    if (argv[0] === 'get') return { stdout: JSON.stringify({ ...oldHcTerminal, exit_code: 1 }) };
    if (argv[0] === 'kill') return { stdout: JSON.stringify({ state: 'finished' }) };
    if (argv[0] === 'rm') throw new Error('rm refused');
    if (argv[0] === 'run') return { stdout: JSON.stringify({ address: 't-dup' }) };
    throw new Error(`unexpected ${argv[0]}`);
  });
  const strict = createWorkerRuntime({ kind: 'hc', exec: rmFails.exec, readFile: async () => 'prompt' });
  await assert.rejects(() => strict.resume({ ...SPAWN, runtimeId: 'df-dead-0123456789' }), /rm refused/);
  assert.equal(rmFails.calls.some(call => call.argv[0] === 'run'), false);
});

test('hc resume without a runtimeId mints a fresh id and never probes the dead-terminal path', async () => {
  const { calls, exec } = hcMock(async () => ({ stdout: JSON.stringify({ address: 't-resume' }) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  await runtime.resume({ ...SPAWN });
  assert.deepEqual(calls.map(call => call.argv[0]), ['run']);
});

test('subproc child env scrubs sensitive controller variables as defense-in-depth', async () => {
  const launches = [];
  const spawn = (command, argv, options) => {
    launches.push({ command, argv, options });
    return childProcess(8800);
  };
  const env = {
    PATH: '/usr/bin', HOME: '/home/op', EDITOR: 'vi',
    SSH_AUTH_SOCK: '/run/agent.sock', BOARD_TOKEN: 'secret-board', VB_TOKEN: 'secret-vb',
    DF_PROJECT_MEMORY_HMAC_KEY: 'secret-hmac', DF_CONTROL_ROOM_WRITE_TOKEN: 'secret-cr', OSC7577_TOKEN: 'ephemeral',
    TELEGRAM_OPS_PORT_TOKEN: 't', HERDR_OPS_PORT_TOKEN: 'h', DF_TELEGRAM_BOARD_TOKEN: 'b', DF_RADAR_BOARD_TOKEN: 'r',
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    env, spawn, readFile: async () => 'prompt' });
  await runtime.spawn({ ...SPAWN, executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  const childEnv = launches[0].options.env;
  assert.equal(childEnv.PATH, '/usr/bin');
  assert.equal(childEnv.HOME, '/home/op');
  assert.equal(childEnv.EDITOR, 'vi');
  for (const key of ['SSH_AUTH_SOCK', 'BOARD_TOKEN', 'VB_TOKEN',
    'DF_PROJECT_MEMORY_HMAC_KEY', 'DF_CONTROL_ROOM_WRITE_TOKEN', 'OSC7577_TOKEN',
    'TELEGRAM_OPS_PORT_TOKEN', 'HERDR_OPS_PORT_TOKEN', 'DF_TELEGRAM_BOARD_TOKEN', 'DF_RADAR_BOARD_TOKEN']) {
    assert.equal(Object.hasOwn(childEnv, key), false, key);
  }
});

test('subproc feedback continuation env is scrubbed on every launch', async () => {
  const launches = [];
  const children = [];
  const spawn = (command, argv, options) => {
    const child = childProcess(9100 + children.length);
    children.push(child);
    launches.push({ command, argv, options });
    return child;
  };
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    env: { PATH: '/usr/bin', BOARD_TOKEN: 'secret', SSH_AUTH_SOCK: '/sock' },
    spawn, readFile: async () => 'initial' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  children[0].emit('exit', 0, null);
  await runtime.feedback({ runtimeId: spawned.runtimeId, message: 'rework' });
  assert.equal(launches.length, 2);
  for (const launch of launches) {
    assert.equal(launch.options.env.PATH, '/usr/bin');
    assert.equal(Object.hasOwn(launch.options.env, 'BOARD_TOKEN'), false);
    assert.equal(Object.hasOwn(launch.options.env, 'SSH_AUTH_SOCK'), false);
  }
});

test('scrubbedWorkerChildEnv is total on empty and minimal input and deterministic on repetition', () => {
  assert.deepEqual(scrubbedWorkerChildEnv({}), {});
  assert.deepEqual(scrubbedWorkerChildEnv(null), {});
  assert.deepEqual(scrubbedWorkerChildEnv(undefined), {});
  const input = { A: '1', BOARD_TOKEN: 'x', VB_TOKEN: 'y', DF_PROJECT_MEMORY_HMAC_KEY: 'z',
    DF_CONTROL_ROOM_WRITE_TOKEN: 'w', SSH_AUTH_SOCK: 's' };
  const first = scrubbedWorkerChildEnv(input);
  assert.deepEqual(first, { A: '1' });
  assert.deepEqual(scrubbedWorkerChildEnv(input), first);
  assert.equal(Object.hasOwn(input, 'BOARD_TOKEN'), true, 'input object is never mutated');
  // Одноимённые lowercase/похожие ключи не затрагиваются — точное совпадение.
  const near = { board_token: 'keep', BOARD_TOKEN2: 'keep', DF_PROJECT_MEMORY_HMAC_KEY_FILE: 'keep' };
  assert.deepEqual(scrubbedWorkerChildEnv(near), near);
});

test('guarded exited HC worker recovers only a session flag on the bound executable', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  for (const [argv, expected] of [
    [[...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-9', '--prompt-file', '/fixture/prompt'], 'ses-9'],
    [[...hcEnv, 'devin', '--', '-r', 'from-prompt'], undefined],
    [[...hcEnv, 'other', 'devin', '-r', 'wrong-program'], undefined],
    [['/usr/bin/env', '-S', 'devin', '-r', 'wrong-prefix'], undefined],
  ]) {
    const terminal = { state: 'finished', foreground: null, exit_code: 1, argv, labels: {
      'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
    const { exec } = hcMock(async () => ({ stdout: JSON.stringify(terminal) }));
    const observed = await createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId });
    assert.equal(observed.sessionId, expected);
  }
});

test('hc trusted recovery evidence requires exact owner labels and typed provider status', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'live', status: { state: 'blocked', code: 'quota_exhausted', msg: 'quota_exhausted' },
    labels: { 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId,
      'darkfactory.executor': 'devin' },
    argv: ['devin'], foreground: { name: 'devin', argv: ['devin'] } };
  for (const [mutate, reason] of [
    [value => value, 'provider_quota_exhausted'],
    [value => { value.labels['darkfactory.attempt'] = 'other'; return value; }, undefined],
  ]) {
    const candidate = mutate(structuredClone(terminal));
    const { exec } = hcMock(async () => ({ stdout: JSON.stringify(candidate) }));
    const observed = await createWorkerRuntime({ kind: 'hc', exec }).observe({
      runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId });
    assert.equal(observed.reason, reason);
    assert.equal(observed.workerBoundEvidence, reason === 'provider_quota_exhausted');
  }
});

test('hc never treats pi argv or unknown exited state as trusted recovery proof', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const base = { labels: { 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId,
    'darkfactory.executor': 'pi' }, argv: ['pi', '--resume', 'safe-session'],
    foreground: { name: 'pi', argv: ['pi', '--resume', 'safe-session'] } };
  for (const terminal of [
    { ...base, state: 'mystery' },
    { ...base, state: 'finished', exit_code: 137 },
  ]) {
    const { exec } = hcMock(async () => ({ stdout: JSON.stringify(terminal) }));
    const runtime = createWorkerRuntime({ kind: 'hc', exec });
    const observed = await runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId });
    assert.equal(observed.sessionId, undefined);
    assert.equal(observed.workerStoppedEvidence, terminal.state === 'finished');
  }
});

test('worktree progress helper digests only bounded tail evidence and valid monotone turns', () => {
  assert.deepEqual(workerProgress({ tail: 'abc', turn: 2 }), {
    tail: hash('sha256').update('abc').digest('hex'), turn: 2 });
  assert.deepEqual(workerProgress({ tail: '', turn: -1 }), {});
  assert.deepEqual(workerProgress({ tail: 'abc', turn: 1.5 }), {
    tail: hash('sha256').update('abc').digest('hex') });
});

test('ensureAgyTrustedWorkspace atomically adds resolved worktree and fails open on errors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-trust-'));
  const settingsPath = join(dir, 'settings.json');
  try {
    // Missing settings file returns false without throwing or creating a file.
    assert.equal(await ensureAgyTrustedWorkspace('/tmp/slot-a', { settingsPath }), false);

    // Existing settings keys are preserved and resolved path is appended once.
    await writeFile(settingsPath, JSON.stringify({
      model: 'Gemini 4 Neon (XHigh)',
      toolPermission: 'always-proceed',
      trustedWorkspaces: ['/existing/ws'],
    }, null, 2));
    assert.equal(await ensureAgyTrustedWorkspace('/tmp/slot-a/../slot-b', { settingsPath }), true);
    const afterFirst = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.equal(afterFirst.model, 'Gemini 4 Neon (XHigh)');
    assert.equal(afterFirst.toolPermission, 'always-proceed');
    assert.deepEqual(afterFirst.trustedWorkspaces, ['/existing/ws', resolve('/tmp/slot-b')]);

    // Idempotent second call does not duplicate entries.
    assert.equal(await ensureAgyTrustedWorkspace('/tmp/slot-b', { settingsPath }), true);
    const afterSecond = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.deepEqual(afterSecond.trustedWorkspaces, ['/existing/ws', resolve('/tmp/slot-b')]);

    // Read-only directory fails open without throwing.
    await chmod(dir, 0o500);
    assert.equal(await ensureAgyTrustedWorkspace('/tmp/slot-c', { settingsPath }), false);
  } finally {
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});

test('subproc observe exposes turn wall duration and parsed worker usage', async () => {
  const child = childProcess(7001);
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn: () => child, readFile: async () => 'prompt' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  const message = (responseId, usage) => JSON.stringify({ type: 'message_end', message: {
    role: 'assistant', responseId, usage } });
  child.stdout.emit('data', `${message('resp-1', { input: 12, output: 4, cacheRead: 3 })}\n`);
  child.stderr.emit('data', `${message('resp-1', { input: 12, output: 4, cacheRead: 3 })}\n`);
  child.emit('exit', 0, null);
  const observed = await runtime.observe({ runtimeId: spawned.runtimeId });
  assert.equal(Number.isFinite(observed.durationMs), true);
  assert.equal(observed.durationMs >= 0, true);
  assert.deepEqual(observed.usage, { input: 12, output: 4, cached: 3, source: 'pi_stream' });
});

test('subproc observe reports unavailable usage explicitly when the provider emits no usage', async () => {
  const child = childProcess(7002);
  const runtime = createWorkerRuntime({ kind: 'subproc', exec: async () => ({ stdout: '' }),
    spawn: () => child, readFile: async () => 'prompt' });
  const spawned = await runtime.spawn({ ...SPAWN,
    executor: { provider: 'pi', model: 'opencode-go/deepseek-v4.1-flash' } });
  child.stdout.emit('data', 'plain completion text');
  child.emit('exit', 0, null);
  const observed = await runtime.observe({ runtimeId: spawned.runtimeId });
  assert.deepEqual(observed.usage, { unavailable: true, reason: 'usage_unavailable' });
});

test('hc observe falls back to session usage when terminal output has no usage', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-usage', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: 'plain completion text' }) });
  const calls = [];
  const extracted = { input: 101, output: 23, cached: 7, source: 'devin_session_export' };
  const runtime = createWorkerRuntime({ kind: 'hc', exec, homeDir: '/tmp/usage-home',
    extractSessionUsage: async args => { calls.push(args); return extracted; } });
  const observed = await runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
    worktree: '/tmp/worktree', executor: { provider: 'acp-devin' } });
  assert.deepEqual(calls, [{ provider: 'devin', sessionId: 'ses-usage', worktree: '/tmp/worktree', homeDir: '/tmp/usage-home' }]);
  assert.deepEqual(observed.usage, extracted);
});

test('hc observe falls back to session usage when terminal output evidence is absent', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-empty-tail', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: '' }) });
  const extracted = { input: 12, output: 4, cached: 2, source: 'devin_session_export' };
  const runtime = createWorkerRuntime({ kind: 'hc', exec, extractSessionUsage: async () => extracted });
  const observed = await runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
    worktree: '/tmp/worktree' });
  assert.deepEqual(observed.usage, extracted);
});

test('hc observe keeps valid inline usage ahead of the session fallback', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-inline', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  const line = JSON.stringify({ type: 'result', usage: { input: 20, output: 6, cached: 8 } });
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: `${line}\n` }) });
  const calls = [];
  const runtime = createWorkerRuntime({ kind: 'hc', exec,
    extractSessionUsage: async args => { calls.push(args); return { input: 1, output: 1, cached: 1, source: 'wrong' }; } });
  const observed = await runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
    worktree: '/tmp/worktree' });
  assert.deepEqual(observed.usage, { input: 20, output: 6, cached: 8, source: 'devin_output' });
  assert.deepEqual(calls, []);
});

test('hc observe session usage fallback fails open on errors and invalid results', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-fail-open', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  for (const extractSessionUsage of [
    async () => { throw new Error('export failed'); },
    async () => ({ unavailable: true, reason: 'export_failed' }),
    async () => ({}),
    async () => ({ input: Number.NaN }),
    async () => ({ input: -1 }),
    // A valid sibling counter must not whitewash a corrupt negative one.
    async () => ({ input: -1, output: 6, cached: 0, source: 'devin_session_export' }),
    async () => ({ input: 5, output: Number.POSITIVE_INFINITY, cached: 0, source: 'devin_session_export' }),
    async () => ({ input: 5, output: 6, cached: 'corrupt', source: 'devin_session_export' }),
    async () => ({ input: null, output: null, cached: null, source: 'devin_session_export' }),
    async () => ({ unavailable: true, input: 1, output: 1, cached: 1, source: 'devin_session_export' }),
  ]) {
    const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
      ? { stdout: JSON.stringify(terminal) }
      : { stdout: JSON.stringify({ text: 'plain completion text' }) });
    const runtime = createWorkerRuntime({ kind: 'hc', exec, extractSessionUsage });
    const observed = await runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
      worktree: '/tmp/worktree' });
    assert.equal(observed.state, 'exited');
    assert.deepEqual(observed.usage, { unavailable: true, reason: 'usage_unavailable' });
  }
});

test('hc observe session usage fallback reports unavailable when no inline evidence seeds usage', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-empty-fail', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  for (const extractSessionUsage of [
    async () => { throw new Error('export failed'); },
    async () => ({ unavailable: true, reason: 'session_not_found' }),
  ]) {
    const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
      ? { stdout: JSON.stringify(terminal) }
      : { stdout: JSON.stringify({ text: '' }) });
    const runtime = createWorkerRuntime({ kind: 'hc', exec, extractSessionUsage });
    const observed = await runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
      worktree: '/tmp/worktree' });
    assert.equal(observed.state, 'exited');
    assert.deepEqual(observed.usage, { unavailable: true, reason: 'usage_unavailable' });
  }
});

test('hc observe treats null recovered usage counters as unreported', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-null-usage', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: 'plain completion text' }) });
  const extracted = { input: 100, output: 20, cached: null, source: 'devin_session_export' };
  const observed = await createWorkerRuntime({ kind: 'hc', exec,
    extractSessionUsage: async () => extracted }).observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
    worktree: '/tmp/worktree' });
  assert.deepEqual(observed.usage, extracted);
});

test('hc observe accepts zero-valued session usage counters', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '-r', 'ses-zero-usage', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: 'plain completion text' }) });
  const extracted = { input: 0, output: 0, cached: 0, source: 'devin_session_export' };
  const observed = await createWorkerRuntime({ kind: 'hc', exec,
    extractSessionUsage: async () => extracted }).observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
    worktree: '/tmp/worktree' });
  assert.deepEqual(observed.usage, extracted);
});

test('hc observe does not recover session usage without a trusted session id', async () => {
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const terminal = { state: 'finished', exit_code: 0,
    argv: [...hcEnv, 'devin', '--process-model', 'in-process', '--prompt-file', '/fixture/prompt'],
    labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId } };
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: 'plain completion text' }) });
  const calls = [];
  const observed = await createWorkerRuntime({ kind: 'hc', exec,
    extractSessionUsage: async args => { calls.push(args); return { input: 1, output: 1, cached: 1, source: 'wrong' }; } })
    .observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId, worktree: '/tmp/worktree' });
  assert.deepEqual(calls, []);
  assert.deepEqual(observed.usage, { unavailable: true, reason: 'usage_unavailable' });
});

test('hc observe exposes terminal duration and parses worker usage without double-counting output copies', async () => {
  const piLine = JSON.stringify({ type: 'message_end', message: { role: 'assistant', responseId: 'resp-9',
    usage: { input: 20, output: 6, cacheRead: 8 } } });
  const terminal = { state: 'finished', started_ms: 1000, finished_ms: 1650, exit_code: 0,
    labels: { 'darkfactory.executor': 'pi' } };
  const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
    ? { stdout: JSON.stringify(terminal) }
    : { stdout: JSON.stringify({ text: `${piLine}\n${piLine}\n` }) });
  const observed = await createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId: 'df-duration' });
  assert.equal(observed.durationMs, 650);
  assert.deepEqual(observed.usage, { input: 20, output: 6, cached: 8, source: 'pi_stream' });
});

test('hc observe uses duration_ms when terminal start or finish is absent', async () => {
  for (const terminal of [
    { state: 'finished', duration_ms: 450, exit_code: 0 },
    { state: 'finished', started_ms: 1000, duration_ms: 450, exit_code: 0 },
  ]) {
    const { exec } = hcMock(async (command, argv) => argv[0] === 'get'
      ? { stdout: JSON.stringify(terminal) }
      : { stdout: JSON.stringify({ text: '' }) });
    const observed = await createWorkerRuntime({ kind: 'hc', exec }).observe({ runtimeId: 'df-duration' });
    assert.equal(observed.durationMs, 450);
  }
});

test("hc feedback returns delivered:false when hc send explicitly reports started:false", async () => {
  const { exec } = hcMock(async (command, argv) => {
    if (argv[0] === "send") return { stdout: JSON.stringify({ turn: 1, started: false, status: "idle" }) };
    return { stdout: JSON.stringify({}) };
  });
  const runtime = createWorkerRuntime({ kind: "hc", exec });
  const result = await runtime.feedback({ runtimeId: "df-1-abcdef0123", message: "rework" });
  assert.deepEqual(result, {
    delivered: false,
    reason: "hc_send_start_unconfirmed",
    turn: 1,
    started: false,
    status: "idle",
  });
});

test('resolveGitIdentity and workerGuardEnv validate policy and env operator identity fail-closed', async () => {
  const { resolveGitIdentity, workerGuardEnv } = await import('./cmd-guard.mjs');
  assert.equal(typeof resolveGitIdentity, 'function');

  for (const empty of [
    undefined,
    null,
    {},
    { env: undefined },
    { env: null },
    { env: {} },
    { env: { DF_GIT_COMMITTER_NAME: 'Bot' } },
    { env: { DF_GIT_COMMITTER_EMAIL: 'bot@example.org' } },
    { env: { DF_GIT_COMMITTER_NAME: 'Bot', DF_GIT_COMMITTER_EMAIL: 'bot@example.org' } },
  ]) {
    assert.equal(resolveGitIdentity(empty), null);
  }
  assert.equal(resolveGitIdentity(), null);

  const policyInput = { name: '  Дмитрий Иванов  ', email: '  dmitry@example.org  ' };
  const fromPolicy = resolveGitIdentity({
    gitAuthor: policyInput,
    env: {
      DF_GIT_AUTHOR_NAME: 'Env Ignored',
      DF_GIT_AUTHOR_EMAIL: 'env@ignored.test',
      DF_GIT_COMMITTER_NAME: 'Env Committer',
      DF_GIT_COMMITTER_EMAIL: 'envc@ignored.test',
    },
  });
  assert.deepEqual(fromPolicy, {
    name: 'Дмитрий Иванов',
    email: 'dmitry@example.org',
    committerName: 'Дмитрий Иванов',
    committerEmail: 'dmitry@example.org',
  });
  assert.deepEqual(policyInput, { name: '  Дмитрий Иванов  ', email: '  dmitry@example.org  ' });
  assert.deepEqual(resolveGitIdentity({ gitAuthor: fromPolicy }), fromPolicy);

  const explicitCommitter = resolveGitIdentity({
    gitAuthor: { name: 'Author', email: 'a@example.org', committerName: 'Committer', committerEmail: 'c@example.org' },
  });
  assert.deepEqual(explicitCommitter, {
    name: 'Author',
    email: 'a@example.org',
    committerName: 'Committer',
    committerEmail: 'c@example.org',
  });

  const fromEnvDefault = resolveGitIdentity({
    env: { DF_GIT_AUTHOR_NAME: 'Env Author', DF_GIT_AUTHOR_EMAIL: 'env@example.org' },
  });
  assert.deepEqual(fromEnvDefault, {
    name: 'Env Author',
    email: 'env@example.org',
    committerName: 'Env Author',
    committerEmail: 'env@example.org',
  });

  const fromEnvCommitter = resolveGitIdentity({
    env: {
      DF_GIT_AUTHOR_NAME: 'Env Author',
      DF_GIT_AUTHOR_EMAIL: 'env@example.org',
      DF_GIT_COMMITTER_NAME: 'Release Bot',
      DF_GIT_COMMITTER_EMAIL: 'bot@example.org',
    },
  });
  assert.deepEqual(fromEnvCommitter, {
    name: 'Env Author',
    email: 'env@example.org',
    committerName: 'Release Bot',
    committerEmail: 'bot@example.org',
  });

  const fromEnvPartialCommitter = resolveGitIdentity({
    env: {
      DF_GIT_AUTHOR_NAME: 'Env Author',
      DF_GIT_AUTHOR_EMAIL: 'env@example.org',
      DF_GIT_COMMITTER_NAME: 'Only Name Bot',
    },
  });
  assert.deepEqual(fromEnvPartialCommitter, {
    name: 'Env Author',
    email: 'env@example.org',
    committerName: 'Only Name Bot',
    committerEmail: 'env@example.org',
  });

  const malformedAuthors = [
    null,
    [],
    Object.assign([], { name: 'Alice', email: 'a@b' }),
    'Alice <alice@example.org>',
    42,
    {},
    { name: '', email: 'a@b' },
    { name: '   ', email: 'a@b' },
    { name: 'Alice', email: '' },
    { name: 'Alice', email: '   ' },
    { name: 'Alice\nBob', email: 'a@b' },
    { name: 'Alice\n', email: 'a@b' },
    { name: 'Alice\r', email: 'a@b' },
    { name: 'Alice\0', email: 'a@b' },
    { name: 'Alice\x1b', email: 'a@b' },
    { name: 'Alice\x7f', email: 'a@b' },
    { name: 'Alice\u0080Bob', email: 'a@b' },
    { name: 'Alice\u0085Bob', email: 'a@b' },
    { name: 'Operator\u009bName', email: 'op@example.org' },
    { name: 'Alice\u009fBob', email: 'a@b' },
    { name: 'Alice\u2028Bob', email: 'a@b' },
    { name: 'Alice\u2029Bob', email: 'a@b' },
    { name: 123, email: 'a@b' },
    { name: 'Alice', email: 123 },
    { name: 'Alice', email: 'a\nb@example.org' },
    { name: 'Alice', email: 'a\u0085b@example.org' },
    { name: 'Alice', email: 'a\u2028b@example.org' },
    { name: 'Alice', email: 'a@b', committerName: '' },
    { name: 'Alice', email: 'a@b', committerEmail: 'bot\0@b' },
  ];
  for (const bad of malformedAuthors) {
    assert.throws(
      () => resolveGitIdentity({ gitAuthor: bad }),
      error => error.message === 'git_author_invalid' && error.code === 'git_author_invalid',
      JSON.stringify(bad),
    );
  }

  const malformedEnvs = [
    { DF_GIT_AUTHOR_NAME: 'Only Name' },
    { DF_GIT_AUTHOR_EMAIL: 'only@example.org' },
    { DF_GIT_AUTHOR_NAME: '', DF_GIT_AUTHOR_EMAIL: 'a@b' },
    { DF_GIT_AUTHOR_NAME: 'A', DF_GIT_AUTHOR_EMAIL: 'bad\n@b' },
    { DF_GIT_AUTHOR_NAME: 'A\u0085B', DF_GIT_AUTHOR_EMAIL: 'a@b' },
    { DF_GIT_AUTHOR_NAME: 'A\u2028B', DF_GIT_AUTHOR_EMAIL: 'a@b' },
    { DF_GIT_AUTHOR_NAME: 'A', DF_GIT_AUTHOR_EMAIL: 'a@b', DF_GIT_COMMITTER_NAME: 'bad\0bot' },
    { DF_GIT_AUTHOR_NAME: 'A', DF_GIT_AUTHOR_EMAIL: 'a@b', DF_GIT_COMMITTER_NAME: 'bad\u009bbot' },
  ];
  for (const badEnv of malformedEnvs) {
    assert.throws(
      () => resolveGitIdentity({ env: badEnv }),
      error => error.message === 'git_author_invalid' && error.code === 'git_author_invalid',
      JSON.stringify(badEnv),
    );
  }

  const defaultGuard = workerGuardEnv('/tmp/worktree', 5);
  assert.equal(Object.hasOwn(defaultGuard, 'GIT_AUTHOR_NAME'), false);
  assert.equal(Object.hasOwn(defaultGuard, 'GIT_COMMITTER_EMAIL'), false);
  const withAuthorGuard = workerGuardEnv('/tmp/worktree', 5, fromEnvCommitter);
  assert.equal(withAuthorGuard.GIT_AUTHOR_NAME, 'Env Author');
  assert.equal(withAuthorGuard.GIT_AUTHOR_EMAIL, 'env@example.org');
  assert.equal(withAuthorGuard.GIT_COMMITTER_NAME, 'Release Bot');
  assert.equal(withAuthorGuard.GIT_COMMITTER_EMAIL, 'bot@example.org');
  assert.throws(() => workerGuardEnv('/tmp/worktree', 5, null), /git_author_invalid/);
});

test('hc and subproc worker launches propagate operator git identity, scrub secrets, and preserve sessionFromArgv', async t => {
  const worktree = await mkdtemp(join(tmpdir(), 'df-git-author-'));
  t.after(() => rm(worktree, { recursive: true, force: true }));

  const policyAuthor = { name: 'MyDum Owner', email: 'owner@example.org' };
  const gitTail = [
    'GIT_AUTHOR_NAME=MyDum Owner',
    'GIT_AUTHOR_EMAIL=owner@example.org',
    'GIT_COMMITTER_NAME=MyDum Owner',
    'GIT_COMMITTER_EMAIL=owner@example.org',
  ];

  // HC spawn via policy.gitAuthor
  const hcPolicy = hcMock(async () => ({ stdout: JSON.stringify({ address: 't-auth', pid: 55 }) }));
  const hcRuntime = createWorkerRuntime({
    kind: 'hc',
    exec: hcPolicy.exec,
    env: { PATH: process.env.PATH, SSH_AUTH_SOCK: '/tmp/ssh.sock', VB_TOKEN: 'secret-vb', GIT_AUTHOR_NAME: 'stale' },
    gitAuthor: policyAuthor,
    readFile: async () => 'implement task',
  });
  await hcRuntime.spawn({ ...SPAWN, worktree });
  const hcLaunch = hcPolicy.calls[0];
  const tail = hcLaunch.argv.slice(hcLaunch.argv.indexOf('--') + 1);
  const expectedPrefix = [
    ...hcEnv.map(arg => arg.startsWith('DF_GUARD_WORKTREE=') ? `DF_GUARD_WORKTREE=${worktree}` : arg),
    ...gitTail,
  ];
  assert.deepEqual(tail.slice(0, expectedPrefix.length), expectedPrefix);
  assert.equal(tail[expectedPrefix.length], 'devin');
  assert.equal(hcLaunch.options.env.GIT_AUTHOR_NAME, 'MyDum Owner');
  assert.equal(hcLaunch.options.env.GIT_AUTHOR_EMAIL, 'owner@example.org');
  assert.equal(hcLaunch.options.env.GIT_COMMITTER_NAME, 'MyDum Owner');
  assert.equal(hcLaunch.options.env.GIT_COMMITTER_EMAIL, 'owner@example.org');
  assert.equal(Object.hasOwn(hcLaunch.options.env, 'SSH_AUTH_SOCK'), false);
  assert.equal(Object.hasOwn(hcLaunch.options.env, 'VB_TOKEN'), false);

  // Execute the real /usr/bin/env guard prefix to confirm child process receives all four GIT_* vars.
  const probe = spawnSync(
    expectedPrefix[0],
    [...expectedPrefix.slice(1), '/bin/bash', '-c',
      'printf "%s|%s|%s|%s|%s" "$GIT_AUTHOR_NAME" "$GIT_AUTHOR_EMAIL" "$GIT_COMMITTER_NAME" "$GIT_COMMITTER_EMAIL" "${VB_TOKEN:-}"'],
    { cwd: worktree, env: { PATH: process.env.PATH, VB_TOKEN: 'secret-vb' }, encoding: 'utf8' },
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, 'MyDum Owner|owner@example.org|MyDum Owner|owner@example.org|');

  // sessionFromArgv parsing succeeds for matching gitAuthor prefix and rejects mismatches or forged wrappers.
  const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
  const withSessionArgv = [...hcEnv, ...gitTail, 'devin', '--process-model', 'in-process', '-r', 'ses-42', '--prompt-file', '/fixture/prompt'];
  const mismatchedAuthorArgv = [
    ...hcEnv,
    'GIT_AUTHOR_NAME=Other', 'GIT_AUTHOR_EMAIL=owner@example.org',
    'GIT_COMMITTER_NAME=Other', 'GIT_COMMITTER_EMAIL=owner@example.org',
    'devin', '-r', 'ses-42',
  ];
  for (const [argv, expected] of [
    [withSessionArgv, 'ses-42'],
    [[...hcEnv, ...gitTail, 'devin', '--', '-r', 'from-prompt'], undefined],
    [mismatchedAuthorArgv, undefined],
    [[...hcEnv, 'devin', '-r', 'ses-42'], undefined],
  ]) {
    const terminal = {
      state: 'finished',
      foreground: null,
      exit_code: 1,
      argv,
      labels: { 'darkfactory.executor': 'devin', 'darkfactory.task': SPAWN.taskId, 'darkfactory.attempt': SPAWN.attemptId },
    };
    const { exec } = hcMock(async () => ({ stdout: JSON.stringify(terminal) }));
    const observed = await createWorkerRuntime({ kind: 'hc', exec, gitAuthor: policyAuthor })
      .observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId });
    assert.equal(observed.sessionId, expected);
  }

  // Subproc spawn, feedback, and resume propagate DF_GIT_* env identity while scrubbing sensitive keys.
  const subprocLaunches = [];
  const subprocChildren = [];
  const subprocRuntime = createWorkerRuntime({
    kind: 'subproc',
    exec: async () => ({ stdout: '' }),
    env: {
      PATH: '/usr/bin',
      SSH_AUTH_SOCK: '/tmp/ssh.sock',
      DF_CONTROL_ROOM_WRITE_TOKEN: 'secret-token',
      DF_GIT_AUTHOR_NAME: 'Env Author',
      DF_GIT_AUTHOR_EMAIL: 'author@example.org',
      DF_GIT_COMMITTER_NAME: 'Env Committer',
      DF_GIT_COMMITTER_EMAIL: 'committer@example.org',
      GIT_AUTHOR_NAME: 'stale-author',
    },
    spawn: (command, argv, options) => {
      const child = childProcess(9500 + subprocChildren.length);
      subprocChildren.push(child);
      subprocLaunches.push({ command, argv, options });
      return child;
    },
    readFile: async () => 'subproc prompt',
  });
  const spawned = await subprocRuntime.spawn({ ...SPAWN, worktree, executor: { provider: 'pi', model: 'openai/gpt-6.2-sol' } });
  subprocChildren[0].emit('exit', 0, null);
  await subprocRuntime.feedback({ runtimeId: spawned.runtimeId, message: 'follow up' });
  subprocChildren[1].emit('exit', 1, null);
  await subprocRuntime.resume({ ...SPAWN, worktree, runtimeId: spawned.runtimeId, executor: { provider: 'pi', model: 'openai/gpt-6.2-sol' } });
  assert.equal(subprocLaunches.length, 3);
  for (const launch of subprocLaunches) {
    assert.equal(launch.options.env.GIT_AUTHOR_NAME, 'Env Author');
    assert.equal(launch.options.env.GIT_AUTHOR_EMAIL, 'author@example.org');
    assert.equal(launch.options.env.GIT_COMMITTER_NAME, 'Env Committer');
    assert.equal(launch.options.env.GIT_COMMITTER_EMAIL, 'committer@example.org');
    assert.equal(Object.hasOwn(launch.options.env, 'SSH_AUTH_SOCK'), false);
    assert.equal(Object.hasOwn(launch.options.env, 'DF_CONTROL_ROOM_WRITE_TOKEN'), false);
  }

  // scrubbedWorkerChildEnv direct unit coverage for policy override, env resolution, and fail-closed rejection.
  const scrubbedEnv = scrubbedWorkerChildEnv(
    { PATH: '/usr/bin', SSH_AUTH_SOCK: '/sock', DF_GIT_AUTHOR_NAME: 'Env', DF_GIT_AUTHOR_EMAIL: 'env@example.org' },
  );
  assert.equal(scrubbedEnv.GIT_AUTHOR_NAME, 'Env');
  assert.equal(scrubbedEnv.GIT_COMMITTER_EMAIL, 'env@example.org');
  assert.equal(Object.hasOwn(scrubbedEnv, 'SSH_AUTH_SOCK'), false);

  const scrubbedPolicy = scrubbedWorkerChildEnv(
    { PATH: '/usr/bin', DF_GIT_AUTHOR_NAME: 'Env', DF_GIT_AUTHOR_EMAIL: 'env@example.org' },
    policyAuthor,
  );
  assert.equal(scrubbedPolicy.GIT_AUTHOR_NAME, 'MyDum Owner');
  assert.equal(scrubbedPolicy.GIT_COMMITTER_EMAIL, 'owner@example.org');
  assert.throws(() => scrubbedWorkerChildEnv({ PATH: '/usr/bin' }, { name: '', email: 'a@b' }), /git_author_invalid/);

  // Committer override env alone (without DF_GIT_AUTHOR_*) preserves unconfigured launch behavior.
  const committerOnlyHc = hcMock(async () => ({ stdout: JSON.stringify({ address: 't-unconf' }) }));
  const committerOnlyRuntime = createWorkerRuntime({
    kind: 'hc',
    exec: committerOnlyHc.exec,
    env: { PATH: process.env.PATH, DF_GIT_COMMITTER_NAME: 'Bot' },
    readFile: async () => 'implement task',
  });
  await committerOnlyRuntime.spawn({ ...SPAWN, worktree });
  const unconfTail = committerOnlyHc.calls[0].argv.slice(committerOnlyHc.calls[0].argv.indexOf('--') + 1);
  assert.equal(unconfTail.some(arg => arg.startsWith('GIT_AUTHOR_') || arg.startsWith('GIT_COMMITTER_')), false);
  assert.equal(Object.hasOwn(committerOnlyHc.calls[0].options.env, 'GIT_AUTHOR_NAME'), false);
  assert.equal(Object.hasOwn(committerOnlyHc.calls[0].options.env, 'GIT_COMMITTER_NAME'), false);

  // Malformed gitAuthor fails closed at createWorkerRuntime construction on both transports.
  for (const kind of ['hc', 'subproc']) {
    for (const bad of [null, { name: '', email: 'a@b' }, { name: 'Bad\nName', email: 'a@b' }, { name: 'Bad\u0085Name', email: 'a@b' }]) {
      assert.throws(
        () => createWorkerRuntime({ kind, gitAuthor: bad, env: {} }),
        error => error.message === 'git_author_invalid' && error.code === 'git_author_invalid',
      );
    }
  }
});

function withProbeTimeoutEnv(value, fn) {
  const prev = process.env.DF_WORKER_PROBE_TIMEOUT_MS;
  if (value === undefined) delete process.env.DF_WORKER_PROBE_TIMEOUT_MS;
  else process.env.DF_WORKER_PROBE_TIMEOUT_MS = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.DF_WORKER_PROBE_TIMEOUT_MS;
    else process.env.DF_WORKER_PROBE_TIMEOUT_MS = prev;
  }
}

test('probe timeout constants are exported with bounded cold-disk defaults', () => {
  assert.equal(workerRuntimeModule.DEFAULT_PROBE_TIMEOUT_MS, 15_000);
  assert.equal(workerRuntimeModule.MIN_PROBE_TIMEOUT_MS, 5_000);
  assert.equal(workerRuntimeModule.MAX_PROBE_TIMEOUT_MS, 30_000);
});

test('resolveProbeTimeoutMs handles defaults, env overrides, boundaries, explicit precedence, and invalid fallbacks', () => {
  assert.equal(typeof workerRuntimeModule.resolveProbeTimeoutMs, 'function');
  const {
    DEFAULT_PROBE_TIMEOUT_MS,
    MIN_PROBE_TIMEOUT_MS,
    MAX_PROBE_TIMEOUT_MS,
    resolveProbeTimeoutMs,
  } = workerRuntimeModule;

  // Missing, null, undefined, and blank values fall back to default 15_000 ms.
  assert.equal(resolveProbeTimeoutMs({}), 15_000);
  assert.equal(resolveProbeTimeoutMs(null), 15_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: undefined }), 15_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: null }), 15_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '' }), 15_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '   \t\n ' }), 15_000);

  // Default env argument reads process.env cleanly.
  withProbeTimeoutEnv(undefined, () => {
    assert.equal(resolveProbeTimeoutMs(), 15_000);
  });
  withProbeTimeoutEnv('20000', () => {
    assert.equal(resolveProbeTimeoutMs(), 20_000);
  });
  withProbeTimeoutEnv('4999', () => {
    assert.equal(resolveProbeTimeoutMs(), 15_000);
  });

  // Valid env overrides and exact boundaries 5000 and 30000 are accepted.
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '20000' }), 20_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: ' 20000 ' }), 20_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '5000' }), 5_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '30000' }), 30_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: 12_500 }), 12_500);

  // Explicit timeout takes precedence over env, including boundaries; explicit null returns default.
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '10000' }, 25_000), 25_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '10000' }, '25000'), 25_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '10000' }, 5_000), 5_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '10000' }, 30_000), 30_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '20000' }, undefined), 20_000);
  assert.equal(resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '20000' }, null), 15_000);

  // Invalid, non-integer, non-finite, and out-of-range values fall back safely without throwing.
  const invalidValues = [
    4999,
    30001,
    0,
    -1,
    -5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    12.5,
    15000.5,
    '4999',
    '30001',
    '0',
    '-1',
    '-5',
    'NaN',
    'Infinity',
    '12.5',
    '15000.5',
    '15000.0',
    '1e4',
    '0x2710',
    '+15000',
    'foo',
    'abc',
    '',
    '   ',
    true,
    false,
    {},
    ['20000'],
    Object.create(null),
    Symbol('timeout'),
    15000n,
  ];
  for (const invalid of invalidValues) {
    assert.equal(
      resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: invalid }),
      DEFAULT_PROBE_TIMEOUT_MS,
      `env fallback failed for ${typeof invalid === 'symbol' ? invalid.toString() : Object.prototype.toString.call(invalid)}`,
    );
    assert.equal(
      resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: '20000' }, invalid),
      DEFAULT_PROBE_TIMEOUT_MS,
      `explicit fallback failed for ${typeof invalid === 'symbol' ? invalid.toString() : Object.prototype.toString.call(invalid)}`,
    );
  }

  // Invariant check: deterministic output is always a safe integer in [MIN_PROBE_TIMEOUT_MS, MAX_PROBE_TIMEOUT_MS].
  const domain = [undefined, null, '', '   ', '5000', '15000', '20000', '30000', '4999', '30001',
    '0', '-5', 'NaN', '12.5', 'foo', 5000, 15000, 30000, 4999, 30001, 0, -1, NaN, 15000.5, {}, true];
  for (const envVal of domain) {
    for (const explicitVal of domain) {
      const first = resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: envVal }, explicitVal);
      const second = resolveProbeTimeoutMs({ DF_WORKER_PROBE_TIMEOUT_MS: envVal }, explicitVal);
      assert.equal(first, second);
      assert.equal(Number.isSafeInteger(first), true);
      assert.equal(first >= MIN_PROBE_TIMEOUT_MS && first <= MAX_PROBE_TIMEOUT_MS, true);
    }
  }
});

test('probeAvailability forwards resolved probe timeout to exec for hc and executor CLI', async () => {
  const spec = { provider: 'acp-antigravity-acp', model: 'gemini-4-neon' };

  // Default 15_000 ms on hc transport probes both hc and executor CLI.
  const defaultMock = hcMock(async () => ({ stdout: 'ok 1.0' }));
  const defaultRuntime = createWorkerRuntime({ kind: 'hc', env: {}, exec: defaultMock.exec });
  assert.deepEqual(await defaultRuntime.probeAvailability(spec), { status: 'available' });
  assert.deepEqual(defaultMock.calls.map(c => [c.command, c.argv, c.options.timeout]), [
    ['hc', ['--version'], 15_000],
    ['agy', ['--version'], 15_000],
  ]);

  // Custom DF_WORKER_PROBE_TIMEOUT_MS env override is forwarded to both probes.
  const envMock = hcMock(async () => ({ stdout: 'ok 1.0' }));
  const envRuntime = createWorkerRuntime({
    kind: 'hc',
    env: { DF_WORKER_PROBE_TIMEOUT_MS: '22000' },
    exec: envMock.exec,
  });
  assert.deepEqual(await envRuntime.probeAvailability(spec), { status: 'available' });
  assert.deepEqual(envMock.calls.map(c => [c.command, c.argv, c.options.timeout]), [
    ['hc', ['--version'], 22_000],
    ['agy', ['--version'], 22_000],
  ]);

  // Explicit probeTimeoutMs option takes precedence over DF_WORKER_PROBE_TIMEOUT_MS.
  const explicitMock = hcMock(async () => ({ stdout: 'ok 1.0' }));
  const explicitRuntime = createWorkerRuntime({
    kind: 'hc',
    env: { DF_WORKER_PROBE_TIMEOUT_MS: '22000' },
    probeTimeoutMs: 27_500,
    exec: explicitMock.exec,
  });
  assert.deepEqual(await explicitRuntime.probeAvailability(spec), { status: 'available' });
  assert.deepEqual(explicitMock.calls.map(c => [c.command, c.argv, c.options.timeout]), [
    ['hc', ['--version'], 27_500],
    ['agy', ['--version'], 27_500],
  ]);

  // Explicit probeTimeoutMs: null returns default 15_000 ms rather than falling through to env.
  const explicitNullMock = hcMock(async () => ({ stdout: 'ok 1.0' }));
  const explicitNullRuntime = createWorkerRuntime({
    kind: 'hc',
    env: { DF_WORKER_PROBE_TIMEOUT_MS: '22000' },
    probeTimeoutMs: null,
    exec: explicitNullMock.exec,
  });
  assert.deepEqual(await explicitNullRuntime.probeAvailability(spec), { status: 'available' });
  assert.deepEqual(explicitNullMock.calls.map(c => c.options.timeout), [15_000, 15_000]);

  // Invalid DF_WORKER_PROBE_TIMEOUT_MS falls back cleanly to 15_000 ms.
  const invalidMock = hcMock(async () => ({ stdout: 'ok 1.0' }));
  const invalidRuntime = createWorkerRuntime({
    kind: 'hc',
    env: { DF_WORKER_PROBE_TIMEOUT_MS: '4999' },
    exec: invalidMock.exec,
  });
  assert.deepEqual(await invalidRuntime.probeAvailability(spec), { status: 'available' });
  assert.deepEqual(invalidMock.calls.map(c => c.options.timeout), [15_000, 15_000]);

  // Subproc transport forwards resolved timeout to executor CLI probe without invoking hc.
  const subprocMock = hcMock(async () => ({ stdout: 'ok 1.0' }));
  const subprocRuntime = createWorkerRuntime({
    kind: 'subproc',
    env: { DF_WORKER_PROBE_TIMEOUT_MS: '30000' },
    exec: subprocMock.exec,
  });
  assert.deepEqual(await subprocRuntime.probeAvailability(spec), { status: 'available' });
  assert.deepEqual(subprocMock.calls.map(c => [c.command, c.argv, c.options.timeout]), [
    ['agy', ['--version'], 30_000],
  ]);
});

async function meteredHc(t, executor) {
  const usageRoot = await mkdtemp(join(tmpdir(), 'worker-accounting-'));
  t.after(() => rm(usageRoot, { recursive: true, force: true }));
  const terminal = { state: 'finished', exit_code: 0 };
  const runtime = createWorkerRuntime({ kind: 'hc', usageRoot, homeDir: usageRoot, env: {}, readFile: async () => 'test',
    exec: async (cmd, argv) => {
      assert.equal(cmd, 'hc');
      if (argv[0] === 'run') {
        terminal.argv = argv.slice(argv.indexOf('--') + 1);
        terminal.labels = Object.fromEntries(argv.flatMap((v, i) => v === '--label' ? [argv[i + 1].split('=')] : []));
        return { stdout: '{"address":"terminal"}' };
      }
      if (argv[0] === 'get') return { stdout: JSON.stringify(terminal) };
      assert.equal(argv[0], 'read');
      return { stdout: JSON.stringify({ text: JSON.stringify({ usage: { input: 999999 } }) }) };
    } });
  const { runtimeId } = await runtime.spawn({ ...SPAWN, executor });
  const observe = over => runtime.observe({ runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId,
    worktree: SPAWN.worktree, ...over });
  return { terminal, usageRoot, observe };
}

test('first HC Devin turn counts its private ATIF export once, never trusting the terminal echo or a stray ID', async t => {
  const { terminal, usageRoot, observe } = await meteredHc(t, SPAWN.executor);
  const flag = terminal.argv.indexOf('--export');
  assert.ok(flag > 0 && flag < terminal.argv.indexOf('--prompt-file'));
  const file = terminal.argv[flag + 1];
  assert.ok(file.startsWith(usageRoot + '/'));
  const row = JSON.stringify({ schema_version: 'ATIF-v1.7', session_id: 'opaque', agent: { name: 'devin' },
    steps: [{ source: 'agent', metrics: { input: 1 } }], final_metrics: {
      total_prompt_tokens: 199, total_completion_tokens: 47, total_cached_tokens: 62 } });
  await writeFile(file, row);
  assert.equal((await observe({ attemptId: 'other' })).usage, undefined);
  assert.equal((await observe({ runtimeId: 'other' })).usage, undefined);
  const result = await observe();
  assert.equal(result.sessionId, undefined);
  assert.match(result.usageKey, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.usage, { input: 199, output: 47, cached: 62, source: 'devin_session_export' });
  assert.deepEqual(await readdir(usageRoot), []);
  assert.ok((await observe()).usage.unavailable);
  const other = join(usageRoot, 'another-file');
  await writeFile(other, row);
  await symlink(other, file);
  assert.ok((await observe()).usage.unavailable);
  assert.equal(await readFile(other, 'utf8'), row);
});

test('HC Pi counts only the newly named session in this checkout and never offers named recovery', async t => {
  const { terminal, usageRoot, observe } = await meteredHc(t, { provider: 'pi', model: 'fixture' });
  const id = terminal.labels['darkfactory.usage'];
  assert.equal(terminal.argv[terminal.argv.indexOf('--session-id') + 1], id);
  const root = join(usageRoot, '.pi/agent/sessions');
  const dir = join(root, '--tmp-worktree--');
  await mkdir(dir, { recursive: true });
  const row = input => JSON.stringify({ type: 'message', message: {
    role: 'assistant', usage: { input, output: 4, cacheRead: 55 } } });
  await writeFile(join(root, id + '.jsonl'), row(900));
  assert.ok((await observe()).usage.unavailable);
  await writeFile(join(dir, 'ts_' + id + '.jsonl'), row(44));
  const result = await observe();
  assert.equal(result.sessionId, undefined);
  assert.equal(result.usage.input, 44);
  assert.equal(result.usage.cached, 55);
  assert.notEqual(result.usageKey, id);
  terminal.labels['darkfactory.usage'] = 'other';
  assert.ok((await observe()).usage.unavailable);
});

test('bound AGY conversation metadata allows measurement only, never a named resume', async t => {
  const { terminal, usageRoot, observe } = await meteredHc(t, { provider: 'acp-antigravity-acp', model: 'fixture' });
  assert.ok((await observe()).usage.unavailable);
  terminal.conversation_id = 'opaque';
  const dir = join(usageRoot, '.gemini/antigravity-cli/brain/opaque/.system_generated/logs');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'transcript.jsonl'), JSON.stringify({ event: 'result',
    result: { usage: { input_tokens: 100, output_tokens: 27 } } }));
  const result = await observe();
  assert.equal(result.sessionId, undefined);
  assert.equal(result.usage.input, 100);
  assert.equal(result.usage.source, 'agy_transcript');
});

test('bound HC feedback uses the verified address and refuses a foreign owner or executor', async () => {
  const { taskId, attemptId } = SPAWN;
  const runtimeId = deterministicRuntimeId('hc', taskId, attemptId);
  const owner = { taskId, attemptId, runtimeId, expectedCommand: 'devin' };
  const terminal = { address: 'hc:42', state: 'live',
    labels: { 'darkfactory.task': taskId, 'darkfactory.attempt': attemptId, 'darkfactory.executor': 'devin' } };
  const { exec, calls } = hcMock(async (_, argv) => {
    if (argv[0] === 'get') return { stdout: JSON.stringify(terminal) };
    if (argv[0] === 'send') return { stdout: JSON.stringify({ started: true }) };
    assert.fail('read-only reconciliation cannot act on a different terminal');
  });
  const runtime = createWorkerRuntime({ kind: 'hc', exec });
  const packet = { ...owner, message: 'repair' };
  assert.equal((await runtime.feedback(packet)).delivered, true);
  assert.deepEqual(calls[1].argv, ['send', '--json', '--', 'hc:42', 'repair']);
  for (const key of ['darkfactory.task', 'darkfactory.attempt', 'darkfactory.executor']) {
    const original = terminal.labels[key];
    terminal.labels[key] = key.endsWith('executor') ? 'pi' : 'foreign';
    await assert.rejects(runtime.feedback(packet), /hc_feedback_target_mismatch/);
    assert.equal((await runtime.observe({ ...owner, reconcile: true })).workerBoundEvidence, false);
    terminal.labels[key] = original;
  }
  assert.equal(calls.filter(c => c.argv[0] === 'send').length, 1);
  assert.equal(calls.filter(c => c.argv[0] === 'read').length, 0);
});

test('HC stop verifies the exact owner, kills only the inspected address and independently proves exit', async () => {
  const { taskId, attemptId } = SPAWN;
  const runtimeId = deterministicRuntimeId('hc', taskId, attemptId);
  const owner = { taskId, attemptId, runtimeId, expectedCommand: 'devin' };
  const live = { address: '-inspected', state: 'live',
    labels: { 'darkfactory.task': taskId, 'darkfactory.attempt': attemptId, 'darkfactory.executor': 'devin' } };
  const finished = { ...live, state: 'finished', exit_code: 0 };
  const foreign = { ...live, labels: { ...live.labels, 'darkfactory.attempt': 'other' } };
  for (const [before, after, ok, kills, lost = false] of [
    [live, finished, true, 1], [live, finished, true, 1, true], [finished, finished, true, 0],
    [live, 'not_found', true, 1], ['not_found', 'not_found', true, 0],
    ['not_found', live, false, 0], [live, live, false, 1], [live, live, false, 1, true],
    [live, { ...finished, address: 'reused' }, false, 1],
    [live, { ...finished, labels: foreign.labels }, false, 1],
    [live, { ...live, state: 'other', exit_code: false, finished_ms: '' }, false, 1],
    [foreign, finished, false, 0], [{ ...live, address: '' }, finished, false, 0],
    [{ ...live, labels: { ...live.labels, 'darkfactory.executor': 'pi' } }, finished, false, 0],
  ]) {
    const snapshots = [before, after];
    const { exec, calls } = hcMock(async (_, argv) => {
      if (argv[0] === 'get') {
        assert.deepEqual(argv, ['get', '--json', '--', runtimeId]);
        const value = snapshots.shift();
        if (value === 'not_found') throw new Error(value);
        return { stdout: JSON.stringify(value) };
      }
      assert.deepEqual(argv, ['kill', '--json', '--', live.address]);
      if (lost) throw new Error('reply dropped');
      return { stdout: JSON.stringify(finished) };
    });
    const runtime = createWorkerRuntime({ kind: 'hc', exec });
    const result = await runtime.stop(owner);
    assert.equal(result.stopped, ok);
    if (ok && after === finished) assert.deepEqual(result, { stopped: true, state: 'exited', exitCode: 0 });
    assert.equal(calls.filter(c => c.argv[0] === 'kill').length, kills);
    if (ok || kills) assert.equal(snapshots.length, 0, 'probe the name again after stopping');
    const n = calls.length;
    assert.equal((await runtime.stop({ ...owner, attemptId: 'other' })).stopped, false);
    assert.equal(calls.length, n);
  }
});

test('plain and named HC resume cannot remove a finished terminal belonging to another executor or attempt', async () => {
  for (const sessionId of [undefined, 'session']) {
    for (const labels of [undefined, { ...oldHcTerminal.labels, 'darkfactory.executor': 'pi' },
      { ...oldHcTerminal.labels, 'darkfactory.attempt': 'other' }]) {
      const { exec, calls } = hcMock(async () => ({ stdout: JSON.stringify({ ...oldHcTerminal, labels }) }));
      const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
      const runtimeId = deterministicRuntimeId('hc', SPAWN.taskId, SPAWN.attemptId);
      await assert.rejects(runtime.resume({ ...SPAWN, runtimeId, sessionId }), /worker_runtime_exists/);
      await assert.rejects(runtime.retire({ ...SPAWN, runtimeId, expectedCommand: 'devin' }), /fresh_rework_identity_invalid/);
      assert.deepEqual(calls.map(c => c.argv[0]), ['get', 'get']);
    }
  }
});

test('HC status projection tracks a bound worker without becoming its send or stop target', async () => {
  const events = [];
  let status = { state: 'working' };
  const { calls, exec } = hcMock(async (_, [op]) => ({ stdout: JSON.stringify(
    op === 'run' ? { address: 't7' } : op === 'get'
      ? { address: 't7', state: 'live', ...status, labels: oldHcTerminal.labels }
      : op === 'send' ? { started: true } : { text: 'untrusted model output' }) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'private',
    statusView: ({ space, identity, initial }) => {
      events.push(space, identity, initial);
      return { update: value => events.push(value), end: value => events.push(value) };
    } });
  const { runtimeId } = await runtime.spawn(SPAWN);
  assert.ok(calls[0].argv.includes('darkfactory.space=Factory'));
  assert.ok(!calls[0].argv.some(arg => arg.startsWith('herdr.tab=')));
  const owner = { runtimeId, taskId: SPAWN.taskId, attemptId: SPAWN.attemptId };
  status = { status: { state: 'blocked', kind: 'auth', msg: 'private' } };
  await runtime.observe(owner);
  status = { status: { state: 'idle' } };
  await runtime.feedback({ ...owner, message: 'follow up' });
  status = { state: 'finished', exit_code: 0 };
  await runtime.observe(owner);
  assert.deepEqual(events, ['Factory', { role: 'worker', taskId: '3840' }, { state: 'working', phase: 'running' },
    { state: 'blocked', phase: 'auth' }, { state: 'working', phase: 'feedback' }, { state: 'done', phase: 'exit' }]);
  assert.ok(calls.find(c => c.argv[0] === 'send').argv.includes('t7'));
});

test('HC reconciles ambiguous send receipts and guards an idle interactive worker', async () => {
  const { taskId, attemptId } = SPAWN;
  const runtimeId = deterministicRuntimeId('hc', taskId, attemptId);
  const packet = { runtimeId, taskId, attemptId, expectedCommand: 'devin', message: 'repair' };
  const terminal = { address: 't19', state: 'live', status: { state: 'idle' },
    labels: { 'darkfactory.task': taskId, 'darkfactory.attempt': attemptId, 'darkfactory.executor': 'devin' } };
  for (const result of [null, {}, { turn: 3 }, { started: false }, { started: null }, { started: 'true' }]) {
    const { exec, calls } = hcMock(async (_, [op]) => ({ stdout: JSON.stringify(op === 'get' ? terminal : result) }));
    const runtime = createWorkerRuntime({ kind: 'hc', exec });
    const observed = await runtime.feedback(packet);
    assert.equal(observed.delivered, false);
    assert.equal(observed.reason, 'hc_send_start_unconfirmed');
    assert.equal(observed.unsent, undefined);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].argv, ['send', '--json', '--if', 'idle', '--', 't19', 'repair']);
    assert.ok(calls[1].options.timeout > 60_000);
  }
  for (const missing of [true, false]) {
    const { exec, calls } = hcMock(async () => {
      if (calls.length === 1) {
        if (missing) throw new Error('not_found');
        return { stdout: JSON.stringify({ ...terminal, state: 'finished' }) };
      }
      return { stdout: JSON.stringify({ ...terminal, address: 't20' }) };
    });
    const runtime = createWorkerRuntime({ kind: 'hc', exec });
    assert.deepEqual(await runtime.feedback(packet), { delivered: false, unsent: true, workerStoppedEvidence: true });
    await assert.rejects(runtime.retire({ ...packet, stoppedOnly: true }), /worker_runtime_exists/);
    assert.deepEqual(calls.map(c => c.argv[0]), ['get', 'get']);
  }
});

test('zcode recovery needs the post-send receipt before recognizing a fresh launch', async () => {
  const { taskId, attemptId } = SPAWN;
  const runtimeId = deterministicRuntimeId('hc', taskId, attemptId);
  const launchId = 'b'.repeat(32);
  const labels = { 'darkfactory.task': taskId, 'darkfactory.attempt': attemptId, 'darkfactory.executor': 'zcode' };
  const terminal = { address: 't7', state: 'live', labels, argv: ['zcode'] };
  const input = { ...SPAWN, executor: { provider: 'zcode', model: 'GLM-5.3' }, runtimeId, launchId };
  const owner = { taskId, attemptId, runtimeId, expectedCommand: 'zcode', reconcile: true };
  let started = null;
  const { exec, calls } = hcMock(async (_, [op]) => ({ stdout: JSON.stringify(
    op === 'run' || op === 'get' ? terminal : op === 'send' ? { started } : {}) }));
  const runtime = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  await assert.rejects(runtime.spawn(input), /hc_prompt_start_unconfirmed/);
  assert.deepEqual(calls.map(c => c.argv[0]), ['run', 'get', 'send']);
  assert.equal(calls[0].argv.includes('darkfactory.fresh=' + launchId), false);
  labels['darkfactory.fresh'] = launchId;
  const before = await runtime.observe(owner);
  assert.equal(before.promptStarted, false);
  assert.equal(before.launchId, undefined);
  started = true;
  const next = createWorkerRuntime({ kind: 'hc', exec, readFile: async () => 'prompt' });
  await next.spawn(input);
  assert.deepEqual(calls.at(-1).argv, ['label', '--json', '--', 't7',
    'darkfactory.input=started', 'darkfactory.fresh=' + launchId]);
  labels['darkfactory.input'] = 'started';
  const after = await next.observe(owner);
  assert.equal(after.promptStarted, true);
  assert.equal(after.launchId, launchId);
});
