import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import agyStream from './agy-stream.cjs';
import agyTools from './agy-tools.cjs';
import { hostAgyTransport } from './agy-transport.mjs';

const execFileAsync = promisify(execFile);
const streamModulePath = fileURLToPath(new URL('./agy-stream.cjs', import.meta.url));

const conversation_id = 'synthetic-review';
const initEvent = cwd => ({ event: 'init', conversation_id,
  init: { model: agyStream.NEON_CRITIC.model, cwd, permission_mode: 'request-review', tools: [] } });
const userEvent = { event: 'step_update', step_update: { conversation_id, step_index: 0,
  state: 'DONE', step_type: 'user_input' } };
const agentEvent = (index, state = 'DONE', text = 'ok') => ({ event: 'step_update', step_update: {
  conversation_id, step_index: index, state, step_type: 'agent_response', text_delta: text } });
const resultEvent = (response = 'done') => ({ event: 'result', result: { conversation_id,
  status: 'SUCCESS', num_turns: 1, response } });

function readSpec(input) {
  if (typeof input === 'string') return { name: 'read_file', parameters: { Path: input } };
  return { name: input.name ?? 'read_file', parameters: input.parameters };
}

function streamEvents(cwd, { reads = [], text = 'ok', response = 'done' } = {}) {
  return [
    initEvent(cwd), userEvent,
    ...reads.map((read, i) => {
      const spec = readSpec(read);
      return { event: 'step_update', step_update: { conversation_id, step_index: i + 1,
        state: 'DONE', step_type: 'tool', tool_name: spec.name,
        tool_info: { name: spec.name, parameters: spec.parameters } } };
    }),
    agentEvent(reads.length + 1, 'DONE', text),
    resultEvent(response),
  ];
}

const streamText = events => events.map(event => JSON.stringify(event)).join('\n');

function streamRejection(stream, cwd, options) {
  try {
    agyStream.parseAgyStream(stream, cwd, options);
  } catch (error) {
    assert.ok(error instanceof Error, 'expected a structured stream error');
    return error;
  }
  assert.fail('expected the stream to be rejected');
}

test('rejected lines preserve reason and expose schema only, including hostile keys and enum values', () => {
  const cwd = '/private/candidate';
  for (const secret of ['PRIVATE_KEY', '/private/candidate', 'prompt: π🚀', 'a'.repeat(1024)]) {
    const extra = agentEvent(1, 'ACTIVE', secret);
    Object.assign(extra.step_update, { [secret]: secret, response: secret });
    const badInit = initEvent(secret);
    badInit.init.tools = [secret];
    for (const [line, reason, eventType] of [
      [`!${secret}`, 'agy_stream_corrupt', null],
      [JSON.stringify(badInit), 'agy_init_unattested', 'init'],
      [JSON.stringify(agentEvent(1, secret, secret)), 'agy_stream_corrupt', 'step_update'],
      [JSON.stringify(extra), 'review_tool_use_forbidden', 'step_update'],
      [JSON.stringify({ event: secret, [secret]: secret }), 'review_tool_use_forbidden', 'unknown'],
    ]) {
      const e = streamRejection(streamText([initEvent(cwd)]) + '\n' + line, cwd);
      assert.equal(e.reason, reason);
      const d = e.diagnostic;
      assert.ok(d, 'missing schema-only diagnostic');
      assert.deepEqual(Object.keys(d).sort(), ['eventType', 'lineBytes', 'reason', 'stage', 'stepState', 'stepType', 'unexpectedKeys']);
      assert.equal(d.reason, reason);
      assert.equal(d.eventType, eventType);
      assert.equal(d.lineBytes, Buffer.byteLength(line));
      assert.equal(JSON.stringify(d).includes(secret), false);
      if (line === JSON.stringify(extra)) {
        assert.equal(d.stepType, 'agent_response');
        assert.equal(d.stepState, 'ACTIVE');
        assert.ok(d.unexpectedKeys.includes('response'));
      }
    }
  }
});

test('tool rejection cannot smuggle private data through argument names on the Error or its diagnostic', () => {
  const cwd = process.cwd();
  for (const key of ['PRIVATE_API_KEY', '/private/candidate', 'private prompt π']) {
    const events = streamEvents(cwd, { reads: [{ name: 'read_file', parameters: { Path: 'diff.patch', [key]: key } }] });
    const e = streamRejection(streamText(events), cwd, { snapshotTools: true });
    assert.equal(e.reason, 'review_tool_use_forbidden');
    assert.equal(JSON.stringify(e).includes(key), false);
    assert.deepEqual(e.diagnostic.unexpectedKeys, ['unknown']);
  }
});

function progressiveEvents(cwd, activeSteps = 5) {
  return [
    initEvent(cwd), userEvent,
    ...Array.from({ length: activeSteps }, (_, i) => agentEvent(i + 1, 'ACTIVE', `progress token ${i}`)),
    agentEvent(activeSteps + 1, 'DONE', 'final answer'),
    resultEvent(),
  ];
}

function spawnScriptedLines(lines, intervalMs, { hang = false } = {}) {
  const source = `
const lines = ${JSON.stringify(lines)};
let index = 0;
function writeNext() {
  if (index < lines.length) {
    process.stdout.write(lines[index++] + '\\n');
    setTimeout(writeNext, ${Number(intervalMs)});
  } else if (${hang ? 'true' : 'false'}) {
    setInterval(() => {}, 1000);
  }
}
writeNext();
`;
  return spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'ignore'] });
}

async function tempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('continuous valid stream progress resets the idle watchdog and reports progress', async () => {
  const cwd = process.cwd();
  const events = progressiveEvents(cwd, 6);
  const child = spawnScriptedLines(events.map(event => JSON.stringify(event)), 35);
  const settled = once(child, 'close');
  let progress = 0;
  try {
    const observed = await agyStream.superviseAgy(child, settled, { cwd,
      idleTimeoutMs: 110, maxWallMs: 1000, onInit: () => {}, emit: () => {},
      onProgress: () => { progress += 1; } });
    assert.equal(observed.text, 'done');
    assert.equal(progress, events.length);
  } finally {
    child.kill('SIGKILL');
    await settled.catch(() => {});
  }
});

test('stream silence fails fast with agy_idle_timeout', { timeout: 2000 }, async () => {
  const cwd = process.cwd();
  const lines = [initEvent(cwd), userEvent].map(event => JSON.stringify(event));
  const child = spawnScriptedLines(lines, 0, { hang: true });
  const settled = once(child, 'close');
  const failsafe = setTimeout(() => child.kill('SIGKILL'), 600);
  try {
    await assert.rejects(agyStream.superviseAgy(child, settled, { cwd,
      idleTimeoutMs: 70, maxWallMs: 1000, onInit: () => {}, emit: () => {} }),
      { reason: 'agy_idle_timeout' });
  } finally {
    clearTimeout(failsafe);
    child.kill('SIGKILL');
    await settled.catch(() => {});
  }
});

test('continuous progress cannot exceed the maxWallMs zombie ceiling', { timeout: 2000 }, async () => {
  const cwd = process.cwd();
  const source = `
const conversation_id = ${JSON.stringify(conversation_id)};
const write = event => process.stdout.write(JSON.stringify(event) + '\\n');
write(${JSON.stringify(initEvent(cwd))});
write(${JSON.stringify(userEvent)});
let index = 0;
setInterval(() => {
  index += 1;
  write({ event: 'step_update', step_update: { conversation_id, step_index: index,
    state: 'ACTIVE', step_type: 'agent_response', text_delta: 'unique progress ' + index } });
}, 15);
`;
  const child = spawn(process.execPath, ['-e', source], { stdio: ['ignore', 'pipe', 'ignore'] });
  const settled = once(child, 'close');
  let progress = 0;
  const failsafe = setTimeout(() => child.kill('SIGKILL'), 600);
  try {
    await assert.rejects(agyStream.superviseAgy(child, settled, { cwd,
      idleTimeoutMs: 1000, maxWallMs: 90, onInit: () => {}, emit: () => {},
      onProgress: () => { progress += 1; } }), { reason: 'agy_timeout' });
    assert.ok(progress >= 3, `expected live progress before the wall clock, got ${progress}`);
  } finally {
    clearTimeout(failsafe);
    child.kill('SIGKILL');
    await settled.catch(() => {});
  }
});

test('runaway breaker counts completed compactions independently of text loops', () => {
  const cwd = process.cwd();
  for (const limit of [1, 2, 5]) {
    const options = { loopMode: 'off', ...(limit === 5 ? {} : { maxCompactions: limit }) };
    const parse = n => {
      const events = streamEvents(cwd);
      events.splice(2, 0, ...Array.from({ length: n }, (_, i) => ({ event: 'step_update', step_update: {
        conversation_id, step_index: 20 + i, state: 'DONE', step_type: 'compaction' } })));
      return agyStream.parseAgyStream(streamText(events), cwd, options);
    };
    assert.doesNotThrow(() => parse(limit - 1));
    assert.throws(() => parse(limit), { reason: 'worker_compaction_limit' });
  }
});

test('runaway breaker stops at the third consecutive identical tool failure', () => {
  const cwd = process.cwd();
  const parse = errors => {
    const events = streamEvents(cwd, { reads: ['good', ...errors.map(() => 'bad')] });
    errors.forEach((error, i) => { events[3 + i].step_update.tool_info.error = error; });
    return agyStream.parseAgyStream(streamText(events), cwd, { snapshotTools: true, loopMode: 'off' });
  };
  assert.doesNotThrow(() => parse(['err', 'err', null]));
  assert.doesNotThrow(() => parse(['err', 'err', 'different']));
  assert.throws(() => parse(['err', 'err', 'err']), { reason: 'worker_runaway_loop' });
});

test('repeating one normalized snapshot read four times fails as a tool loop', () => {
  const cwd = process.cwd();
  const stream = streamText(streamEvents(cwd, { reads: Array(4).fill('diff.patch') }));
  assert.throws(() => agyStream.parseAgyStream(stream, cwd, { snapshotTools: true, loopMode: 'off' }),
    { reason: 'agy_tool_loop_detected' });
});

test('a repeated two-step read cycle fails while thirty distinct files succeed', () => {
  const cwd = process.cwd();
  const parseReads = reads => agyStream.parseAgyStream(streamText(streamEvents(cwd, { reads })), cwd,
    { snapshotTools: true, loopMode: 'off' });
  const cycle = ['alpha.js', 'beta.js', 'alpha.js', 'beta.js', 'alpha.js', 'beta.js'];
  assert.throws(() => parseReads(cycle), { reason: 'agy_tool_loop_detected' });
  assert.doesNotThrow(() => parseReads(Array(3).fill('diff.patch')));
  assert.doesNotThrow(() => parseReads(cycle.slice(0, 4)));
  assert.doesNotThrow(() => parseReads(['alpha.js', 'beta.js', 'alpha.js', 'gamma.js',
    'alpha.js', 'beta.js']));
  const distinct = Array.from({ length: 30 }, (_, i) => `candidate/file-${i}.js`);
  const observed = parseReads(distinct);
  assert.equal(observed.reads.length, 30);
  assert.equal(observed.verifiedReads.length, 30);
});

test('timeout resolution honors defaults, environment, explicit values, and the legacy seam', () => {
  assert.deepEqual(agyStream.resolveAgyTimeouts({ env: {} }),
    { idleTimeoutMs: 180_000, maxWallMs: 1_800_000 });
  assert.deepEqual(agyStream.resolveAgyTimeouts({ timeoutMs: 75, env: {} }),
    { idleTimeoutMs: 75, maxWallMs: 75 });
  assert.deepEqual(agyStream.resolveAgyTimeouts({ timeoutMs: 480_000, env: {} }),
    { idleTimeoutMs: 180_000, maxWallMs: 1_800_000 });
  assert.deepEqual(agyStream.resolveAgyTimeouts({ timeoutMs: 2_000_000, env: {} }),
    { idleTimeoutMs: 180_000, maxWallMs: 2_000_000 });
  assert.deepEqual(agyStream.resolveAgyTimeouts({ timeoutMs: 75, idleTimeoutMs: 33, maxWallMs: 44, env: {} }),
    { idleTimeoutMs: 33, maxWallMs: 44 });
  assert.deepEqual(agyStream.resolveAgyTimeouts({ env: { DF_AGY_IDLE_TIMEOUT_MS: '123',
    DF_AGY_MAX_WALL_MS: '456' } }), { idleTimeoutMs: 123, maxWallMs: 456 });
  for (const invalid of [0, null, -1, 2_147_483_648]) {
    assert.throws(() => agyStream.resolveAgyTimeouts({ idleTimeoutMs: invalid, env: {} }),
      { reason: 'agy_timeout_config_invalid' });
  }
});

test('normalized read signatures include line bounds and search patterns', () => {
  const cwd = process.cwd();
  const grep = { name: 'grep_search', parameters: { SearchPath: 'diff.patch', Query: 'sum' } };
  const stream = streamText(streamEvents(cwd, { reads: Array(4).fill(grep) }));
  assert.throws(() => agyStream.parseAgyStream(stream, cwd, { snapshotTools: true, loopMode: 'off' }),
    { reason: 'agy_tool_loop_detected' });
  const ranged = { name: 'read_file', parameters: { Path: 'diff.patch', StartLine: 2, EndLine: 9 } };
  const rangedStream = streamText(streamEvents(cwd, { reads: Array(4).fill(ranged) }));
  assert.throws(() => agyStream.parseAgyStream(rangedStream, cwd, { snapshotTools: true, loopMode: 'off' }),
    { reason: 'agy_tool_loop_detected' });
});

test('the loop gate defaults to abort and remains explicitly overridable', t => {
  const saved = process.env.DF_LOOP_GATE_MODE;
  delete process.env.DF_LOOP_GATE_MODE;
  t.after(() => {
    if (saved === undefined) delete process.env.DF_LOOP_GATE_MODE;
    else process.env.DF_LOOP_GATE_MODE = saved;
  });
  const cwd = process.cwd();
  const phrase = Array.from({ length: 32 }, (_, i) => `cycle${i}`).join(' ');
  const looping = Array.from({ length: 140 }, () => phrase).join(' ');
  const stream = streamText(streamEvents(cwd, { text: looping }));
  assert.throws(() => agyStream.parseAgyStream(stream, cwd), { reason: 'loop_detected' });
  const observed = agyStream.parseAgyStream(stream, cwd, { loopMode: 'observe' });
  assert.equal(observed.text, 'done');
  assert.equal(observed.loopGuard.looped, true);
});

test('runAgy passes --print-timeout 0s to the enrolled binary', async t => {
  const dir = await tempDir(t, 'df-agy-stream-test-');
  const capture = join(dir, 'argv.json');
  const cwd = join(dir, 'cwd');
  await mkdir(cwd);
  const binary = join(dir, 'fake-agy.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  process.stdout.write('1.5.14\\n');
} else {
  fs.writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(process.argv.slice(2)));
  const conversation_id = ${JSON.stringify(conversation_id)};
  const write = event => process.stdout.write(JSON.stringify(event) + '\\n');
  write(${JSON.stringify(initEvent('__CWD__')).replace('__CWD__', '" + process.cwd() + "')});
  process.stdin.resume();
  process.stdin.on('end', () => {
    write(${JSON.stringify(userEvent)});
    write(${JSON.stringify(agentEvent(1))});
    write(${JSON.stringify(resultEvent())});
  });
}
`, { mode: 0o500 });
  const result = await agyStream.runAgy({ binary, cwd, prompt: 'synthetic prompt',
    env: { ...process.env, CAPTURE_ARGS: capture }, timeoutMs: 1000,
    sealBootstrap: async () => {} });
  assert.equal(result.code, 0, result.stderr);
  const args = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(args[args.indexOf('--print-timeout') + 1], '0s');
});

test('stream security invariants remain fail-closed', () => {
  const cwd = process.cwd();
  const valid = streamEvents(cwd);
  const withTool = streamEvents(cwd, { reads: ['diff.patch'] });
  assert.throws(() => agyStream.parseAgyStream(streamText(withTool), cwd, { loopMode: 'off' }),
    { reason: 'review_tool_use_forbidden' });
  const wrongInit = streamEvents('/definitely-not-the-cwd');
  assert.throws(() => agyStream.parseAgyStream(streamText(wrongInit), cwd, { loopMode: 'off' }),
    { reason: 'agy_init_unattested' });
  assert.throws(() => agyStream.parseAgyStream(streamText(valid), cwd, { snapshotTools: true, loopMode: 'off' }),
    { reason: 'agy_snapshot_unread' });
});

test('tool step ERROR with tool_info.error is recorded without counting as a verified read', () => {
  const cwd = process.cwd();
  const erroredThenValid = [
    initEvent(cwd),
    userEvent,
    { event: 'step_update', step_update: { conversation_id, step_index: 1, state: 'ACTIVE',
      step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'candidate/missing.py' } } } },
    { event: 'step_update', step_update: { conversation_id, step_index: 1, state: 'ERROR',
      step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file',
        parameters: { Path: 'candidate/missing.py' }, error: { type: 'TOOL_ERROR', message: 'file does not exist' } } } },
    { event: 'step_update', step_update: { conversation_id, step_index: 2, state: 'DONE',
      step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'diff.patch' } } } },
    agentEvent(3, 'DONE', 'ok'),
    resultEvent('done'),
  ];
  const observed = agyStream.parseAgyStream(streamText(erroredThenValid), cwd, { snapshotTools: true, loopMode: 'off' });
  assert.equal(observed.reads.length, 2);
  assert.equal(observed.verifiedReads.length, 1);
  assert.equal(observed.verifiedReads[0].path, 'diff.patch');

  const onlyErrored = [
    initEvent(cwd),
    userEvent,
    { event: 'step_update', step_update: { conversation_id, step_index: 1, state: 'ERROR',
      step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file',
        parameters: { Path: 'candidate/missing.py' }, error: { type: 'TOOL_ERROR', message: 'file does not exist' } } } },
    agentEvent(2, 'DONE', 'ok'),
    resultEvent('done'),
  ];
  assert.throws(() => agyStream.parseAgyStream(streamText(onlyErrored), cwd, { snapshotTools: true, loopMode: 'off' }),
    { reason: 'agy_snapshot_unread' });

  const errorWithoutPayload = [
    initEvent(cwd),
    userEvent,
    { event: 'step_update', step_update: { conversation_id, step_index: 1, state: 'ERROR',
      step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: 'diff.patch' } } } },
    agentEvent(2, 'DONE', 'ok'),
    resultEvent('done'),
  ];
  assert.throws(() => agyStream.parseAgyStream(streamText(errorWithoutPayload), cwd, { snapshotTools: true, loopMode: 'off' }),
    { reason: 'agy_stream_corrupt' });

  const nonToolError = [
    initEvent(cwd),
    userEvent,
    agentEvent(1, 'ERROR', 'boom'),
    resultEvent('done'),
  ];
  assert.throws(() => agyStream.parseAgyStream(streamText(nonToolError), cwd, { loopMode: 'off' }),
    { reason: 'agy_stream_corrupt' });
});

test('hostAgyTransport remains fail-closed when the snapshot cwd metadata mutates', async t => {
  const dir = await tempDir(t, 'df-agy-cwd-mutation-');
  const binary = join(dir, 'agy');
  const token = join(dir, 'token');
  await writeFile(binary, '', { mode: 0o500 });
  await writeFile(token, 'synthetic-token', { mode: 0o600 });
  const cwd = join(dir, 'review');
  await mkdir(cwd, { mode: 0o500 });
  t.after(async () => chmod(cwd, 0o700).catch(() => {}));
  const env = { PATH: process.env.PATH, DF_AGY_BINARY: binary, DF_AGY_OAUTH_TOKEN_FILE: token,
    DF_MODEL_PROXY_DIRECT: '1' };
  await assert.rejects(hostAgyTransport({ prompt: 'synthetic prompt', snapshot: cwd,
    publishSnapshot: async () => {}, timeoutMs: 100, env,
    launch: async () => {
      await chmod(cwd, 0o700);
      return { code: 0, cwd };
    } }), { reason: 'agy_cwd_mutated' });
});

test('provider error events classify typed bounded failures without raw upstream text', () => {
  const cwd = process.cwd();
  for (const [text, reason, status, retryAfterMs] of [
    ['HTTP 401 unauthorized', 'provider_auth_or_billing', 401, undefined],
    ['HTTP 429 quota retry_after=30', 'provider_quota_exhausted', 429, 30_000],
    ['HTTP 503 overloaded', 'provider_transient', 503, undefined],
  ]) {
    const failure = { event: 'step_update', step_update: { conversation_id, step_index: 1,
      state: 'DONE', step_type: 'error_message', text_delta: text } };
    const events = [initEvent(cwd), userEvent, failure];
    const error = streamRejection(streamText(events), cwd);
    assert.equal(error.reason, reason);
    assert.equal(error.status, status);
    assert.equal(error.retryAfterMs, retryAfterMs);
    assert.equal(error.message.includes('HTTP'), false);
  }
});

async function runAgyInChildWithBoundary(t, { boundaryAgent, launcherSource, expectFailure = false }) {
  const dir = await tempDir(t, 'df-agy-boundary-test-');
  const cwd = join(dir, 'cwd');
  const control = join(dir, 'control');
  const events = join(dir, 'events');
  const capture = join(dir, 'argv.json');
  await Promise.all([cwd, control, events].map(p => mkdir(p)));
  const binary = join(dir, 'fake-agy.cjs');
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes('--version')) {
  process.stdout.write('1.5.25\\n');
}
`, { mode: 0o500 });
  const launcher = join(dir, 'launcher.cjs');
  await writeFile(launcher, launcherSource, { mode: 0o600 });
  const preload = join(dir, 'preload.cjs');
  await writeFile(preload, `
const cp = require('node:child_process');
const origSpawn = cp.spawn;
cp.spawn = (cmd, args, opts) => origSpawn(
  cmd === '/usr/bin/python3' && args[0] === ${JSON.stringify(launcher)} ? process.execPath : cmd,
  args,
  opts,
);
`, { mode: 0o600 });
  const runner = join(dir, 'runner.cjs');
  const boundary = {
    control,
    events,
    launcher,
    ...(boundaryAgent !== undefined ? { agent: boundaryAgent } : {}),
  };
  await writeFile(runner, `
const agyStream = require(${JSON.stringify(streamModulePath)});
(async () => {
  const result = await agyStream.runAgy({
    binary: ${JSON.stringify(binary)},
    cwd: ${JSON.stringify(cwd)},
    env: { ...process.env, CAPTURE_ARGS: ${JSON.stringify(capture)} },
    prompt: 'synthetic prompt',
    timeoutMs: 3000,
    boundary: ${JSON.stringify(boundary)},
    sealBootstrap: async () => {},
    publishSnapshot: async () => {},
  });
  process.stdout.write(JSON.stringify(result) + '\\n');
})().catch(err => {
  process.stderr.write(String(err?.stack ?? err) + '\\n');
  process.exit(1);
});
`, { mode: 0o600 });
  const { stdout } = await execFileAsync(process.execPath, ['--require', preload, runner], {
    env: process.env,
    timeout: 10_000,
  });
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  const capturedArgs = await readFile(capture, 'utf8').then(raw => JSON.parse(raw), () => []);
  if (!expectFailure) assert.equal(result.code, 0, result.stderr);
  return { result, capturedArgs, dir, cwd, control, events };
}

test('runAgy passes --agent when boundary.agent is set and omits --agent when boundary is omitted or lacks agent', async t => {
  const dir = await tempDir(t, 'df-agy-no-agent-');
  const capture = join(dir, 'argv.json');
  const cwd = join(dir, 'cwd');
  await mkdir(cwd);
  const binary = join(dir, 'fake-agy.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv.includes('--version')) {
  process.stdout.write('1.5.25\\n');
} else {
  fs.writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(process.argv.slice(2)));
  const write = event => process.stdout.write(JSON.stringify(event) + '\\n');
  write({ event: 'init', conversation_id: ${JSON.stringify(conversation_id)},
    init: { model: ${JSON.stringify(agyStream.NEON_CRITIC.model)}, cwd: process.cwd(), permission_mode: 'request-review', tools: [] } });
  process.stdin.resume();
  process.stdin.on('end', () => {
    write(${JSON.stringify(userEvent)});
    write(${JSON.stringify(agentEvent(1))});
    write(${JSON.stringify(resultEvent())});
  });
}
`, { mode: 0o500 });
  const standalone = await agyStream.runAgy({
    binary,
    cwd,
    prompt: 'synthetic prompt',
    env: { ...process.env, CAPTURE_ARGS: capture },
    timeoutMs: 2000,
    sealBootstrap: async () => {},
  });
  assert.equal(standalone.code, 0, standalone.stderr);
  const standaloneArgs = JSON.parse(await readFile(capture, 'utf8'));
  assert.equal(standaloneArgs.includes('--agent'), false, 'standalone runAgy without boundary must omit --agent');

  const withAgentLauncher = `
const fs = require('node:fs');
const path = require('node:path');
const spec = JSON.parse(process.argv[2]);
const agyArgs = process.argv.slice(3);
fs.writeFileSync(process.env.CAPTURE_ARGS, JSON.stringify(agyArgs));
const write = event => process.stdout.write(JSON.stringify(event) + '\\n');
write({ event: 'init', conversation_id: ${JSON.stringify(conversation_id)},
  init: { model: ${JSON.stringify(agyStream.NEON_CRITIC.model)}, cwd: process.cwd(),
    permission_mode: 'request-review', tools: ['read_file'], agent: 'snapshot-reviewer' } });
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(spec.events, 'reads.ndjson'),
    JSON.stringify({ stepIdx: 1, name: 'read_file', path: 'diff.patch' }) + '\\n');
  write(${JSON.stringify(userEvent)});
  write({ event: 'step_update', step_update: { conversation_id: ${JSON.stringify(conversation_id)}, step_index: 1,
    state: 'DONE', step_type: 'tool', tool_name: 'read_file',
    tool_info: { name: 'read_file', parameters: { Path: 'diff.patch' } } } });
  write(${JSON.stringify(agentEvent(2))});
  write(${JSON.stringify(resultEvent())});
});
`;
  const withAgent = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    launcherSource: withAgentLauncher,
  });
  const agentFlagIndex = withAgent.capturedArgs.indexOf('--agent');
  assert.notEqual(agentFlagIndex, -1, 'runAgy with boundary.agent must pass --agent');
  assert.equal(withAgent.capturedArgs[agentFlagIndex + 1], 'snapshot-reviewer');

  const withoutAgentLauncher = withAgentLauncher.replace(", agent: 'snapshot-reviewer'", '');
  const withoutAgent = await runAgyInChildWithBoundary(t, {
    boundaryAgent: undefined,
    launcherSource: withoutAgentLauncher,
  });
  assert.equal(withoutAgent.capturedArgs.includes('--agent'), false, 'boundary without agent must omit --agent');

  const mismatchLauncher = withAgentLauncher.replace("agent: 'snapshot-reviewer'", "agent: 'default'");
  const mismatch = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    launcherSource: mismatchLauncher,
    expectFailure: true,
  });
  assert.equal(mismatch.result.code, 1);
  assert.equal(mismatch.result.reason, 'agy_init_unattested');
});

test('monitorAgy and parseAgyStream enforce init.agent attestation when agent is explicitly supplied', () => {
  assert.equal(typeof agyStream.monitorAgy, 'function', 'monitorAgy must be exported');
  const cwd = process.cwd();
  const buildStream = initAgent => {
    const events = streamEvents(cwd);
    if (initAgent !== undefined) events[0].init.agent = initAgent;
    return streamText(events);
  };

  assert.doesNotThrow(() => agyStream.parseAgyStream(buildStream('snapshot-reviewer'), cwd, { agent: 'snapshot-reviewer' }));
  assert.doesNotThrow(() => agyStream.parseAgyStream(buildStream(undefined), cwd));
  assert.doesNotThrow(() => agyStream.parseAgyStream(buildStream('snapshot-reviewer'), cwd));

  for (const badInitAgent of [undefined, 'default', 'other-agent', '', null]) {
    const err = streamRejection(buildStream(badInitAgent), cwd, { agent: 'snapshot-reviewer' });
    assert.equal(err.reason, 'agy_init_unattested');
    assert.deepEqual(Object.keys(err.diagnostic).sort(),
      ['eventType', 'lineBytes', 'reason', 'stage', 'stepState', 'stepType', 'unexpectedKeys']);
  }

  for (const badExpected of ['', '   ', null]) {
    const err = streamRejection(buildStream('snapshot-reviewer'), cwd, { agent: badExpected });
    assert.equal(err.reason, 'agy_init_unattested');
  }

  const monitor = agyStream.monitorAgy(cwd, { agent: 'snapshot-reviewer' });
  const badInit = initEvent(cwd);
  badInit.init.agent = 'wrong-agent';
  assert.throws(() => monitor.push(JSON.stringify(badInit)), { reason: 'agy_init_unattested' });
});

test('runAgy preserves bounded schema-only forbidden diagnostics and fails closed on untrusted or malformed files', async t => {
  const launcherFor = bodyCode => `
const fs = require('node:fs');
const path = require('node:path');
const spec = JSON.parse(process.argv[2]);
const forbiddenPath = path.join(spec.events, 'forbidden');
${bodyCode}
process.exit(1);
`;

  const known = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    expectFailure: true,
    launcherSource: launcherFor(
      `fs.writeFileSync(forbiddenPath, 'review_tool_use_forbidden ' + JSON.stringify({ tool: 'run_command', keys: ['toolSummary', 'CommandLine', 'WaitMsBeforeAsync', 'CommandLine'] }) + '\\n');`,
    ),
  });
  assert.equal(known.result.code, 1);
  assert.equal(known.result.stderr, 'review_tool_use_forbidden');
  assert.equal(known.result.reason, 'review_tool_use_forbidden');
  assert.deepEqual(known.result.forbidden, {
    tool: 'run_command',
    keys: ['CommandLine', 'WaitMsBeforeAsync', 'toolSummary'],
  });

  const secret = 'PRIVATE_SECRET_KEY_VALUE';
  const unrecognized = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    expectFailure: true,
    launcherSource: launcherFor(
      `fs.writeFileSync(forbiddenPath, 'review_tool_use_forbidden ' + JSON.stringify({ tool: ${JSON.stringify(`evil_${secret}`)}, keys: [${JSON.stringify(secret)}, 'CommandLine', 'ANOTHER_SECRET'] }) + '\\n');`,
    ),
  });
  assert.equal(unrecognized.result.code, 1);
  assert.equal(unrecognized.result.stderr, 'review_tool_use_forbidden');
  assert.equal(unrecognized.result.reason, 'review_tool_use_forbidden');
  assert.deepEqual(unrecognized.result.forbidden, {
    tool: 'unknown',
    keys: ['CommandLine', 'unknown'],
  });
  assert.equal(JSON.stringify(unrecognized.result).includes(secret), false);

  const absentTool = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    expectFailure: true,
    launcherSource: launcherFor(
      `fs.writeFileSync(forbiddenPath, 'review_tool_use_forbidden ' + JSON.stringify({ tool: null, keys: [] }) + '\\n');`,
    ),
  });
  assert.equal(absentTool.result.reason, 'review_tool_use_forbidden');
  assert.deepEqual(absentTool.result.forbidden, { tool: null, keys: [] });

  const manyKnownKeys = agyTools.KNOWN_TOOL_KEYS instanceof Set ? [...agyTools.KNOWN_TOOL_KEYS].slice(0, 40) : [];
  assert.ok(manyKnownKeys.length > 32, 'KNOWN_TOOL_KEYS must have > 32 entries to test the 32-key bound');
  const capped = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    expectFailure: true,
    launcherSource: launcherFor(
      `fs.writeFileSync(forbiddenPath, 'review_tool_use_forbidden ' + JSON.stringify({ tool: 'run_command', keys: ${JSON.stringify([...manyKnownKeys].reverse())} }) + '\\n');`,
    ),
  });
  assert.equal(capped.result.reason, 'review_tool_use_forbidden');
  assert.equal(capped.result.forbidden.keys.length, 32);
  assert.deepEqual(capped.result.forbidden.keys, [...manyKnownKeys].sort().slice(0, 32));

  const oversized = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    expectFailure: true,
    launcherSource: launcherFor(
      `fs.writeFileSync(forbiddenPath, 'review_tool_use_forbidden ' + JSON.stringify({ tool: 'run_command', keys: ['CommandLine'], pad: 'x'.repeat(5000) }) + '\\n');`,
    ),
  });
  assert.equal(oversized.result.code, 1);
  assert.equal(oversized.result.stderr, 'review_tool_use_forbidden');
  assert.equal(oversized.result.reason, 'review_tool_use_forbidden');
  assert.equal(oversized.result.forbidden, undefined);

  for (const malformedContent of [
    'review_tool_use_forbidden {not-json}\n',
    'wrong_prefix {"tool":"run_command","keys":["CommandLine"]}\n',
    'review_tool_use_forbidden ["not-an-object"]\n',
    'review_tool_use_forbidden {"tool":"run_command","keys":"not-an-array"}\n',
    'review_tool_use_forbidden {"tool":"run_command","keys":[]}\nextra-line\n',
  ]) {
    const malformed = await runAgyInChildWithBoundary(t, {
      boundaryAgent: 'snapshot-reviewer',
      expectFailure: true,
      launcherSource: launcherFor(`fs.writeFileSync(forbiddenPath, ${JSON.stringify(malformedContent)});`),
    });
    assert.equal(malformed.result.code, 1);
    assert.equal(malformed.result.stderr, 'review_tool_use_forbidden');
    assert.equal(malformed.result.reason, 'review_tool_use_forbidden');
    assert.equal(malformed.result.forbidden, undefined);
  }

  const symlinked = await runAgyInChildWithBoundary(t, {
    boundaryAgent: 'snapshot-reviewer',
    expectFailure: true,
    launcherSource: launcherFor(`
      const target = path.join(spec.events, 'secret-target');
      fs.writeFileSync(target, 'review_tool_use_forbidden {"tool":"run_command","keys":["CommandLine"]}\\n');
      fs.symlinkSync(target, forbiddenPath);
    `),
  });
  assert.equal(symlinked.result.code, 1);
  assert.equal(symlinked.result.reason, 'review_tool_use_forbidden');
  assert.equal(symlinked.result.forbidden, undefined);
});
