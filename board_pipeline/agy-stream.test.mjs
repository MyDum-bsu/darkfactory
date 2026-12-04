import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import agyStream from './agy-stream.cjs';
import { hostAgyTransport } from './agy-transport.mjs';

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
