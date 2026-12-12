import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { extractWorkerSessionUsage } from './worker-session-usage.mjs';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'worker-session-usage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, home: join(dir, 'home') };
}

// Pi encodes the worktree absolute path with slashes as dashes, wrapped in
// dashes: /home/user/x -> --home-user-x-- (verified against real session dirs).
const encodePiWorktree = worktree => `--${worktree.replace(/\//g, '-').replace(/^-+/, '')}--`;

async function writePiSession(home, subdir, name, lines) {
  const dir = subdir === null ? join(home, '.pi/agent/sessions') : join(home, '.pi/agent/sessions', subdir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), lines.join('\n'));
}

const piRow = (id, usage, extra = {}) => JSON.stringify({ type: 'message', id, message: {
  role: 'assistant', usage, ...extra } });

const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ~= ${expected}`);

test('pi aggregates usage across assistant rows with cache, cost, and reasoning sums', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-aggregate';
  await writePiSession(home, '--some-worktree--', `2026-12-11T07-30-02-508Z_${sid}.jsonl`, [
    piRow('row-1', { input: 100, output: 10, cacheRead: 5, cacheWrite: 3, reasoning: 2, cost: { total: 0.5 } }),
    piRow('row-2', { input: 50, output: 7, cacheRead: 1, cacheWrite: 0, reasoning: 4, cost: { total: 0.25 } }),
    piRow('row-3', { input: 20, output: 3 }),
  ]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.source, 'pi_session_jsonl');
  assert.equal(usage.input, 170);
  assert.equal(usage.output, 20);
  // cached = (cacheRead ?? 0) + (cacheWrite ?? 0) summed per row: 8 + 1 + 0.
  assert.equal(usage.cached, 9);
  assert.equal(usage.reasoning, 6);
  closeTo(usage.cost_usd, 0.75);
});


test('pi regression: absent cacheRead/cacheWrite still yield cached 0, never null', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-cache-zero';
  await writePiSession(home, null, 'ts_' + sid + '.jsonl', [piRow('r1', { input: 8, output: 2 })]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.source, 'pi_session_jsonl');
  assert.equal(usage.input, 8);
  assert.equal(usage.output, 2);
  // cached = (cacheRead ?? 0) + (cacheWrite ?? 0) is 0 for cache-less rows, not null.
  assert.equal(usage.cached, 0);
});

test('pi regression: usage-less rows neither count nor consume dedupe ids', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-empty-usage';
  await writePiSession(home, null, `ts_${sid}.jsonl`, [
    piRow('m1', {}),
    piRow('m1', { input: 8, output: 2 }),
    piRow('m2', { input: 'bad', output: null }),
  ]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.deepEqual(usage, { input: 8, output: 2, cached: 0, source: 'pi_session_jsonl' });

  const { home: emptyHome } = await fixture(t);
  await writePiSession(emptyHome, null, `ts_${sid}.jsonl`, [piRow('empty', {})]);
  const empty = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: emptyHome });
  assert.deepEqual(empty, { unavailable: true, reason: 'usage_unavailable' });
});

test('pi deduplicates rows by id and falls back to line index for missing ids', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-dedupe';
  const rowWithoutId = usage => JSON.stringify({ type: 'message', message: { role: 'assistant', usage } });
  await writePiSession(home, null, `ts_${sid}.jsonl`, [
    piRow('dup', { input: 10, output: 1 }),
    piRow('dup', { input: 10, output: 1 }),
    piRow('other', { input: 20, output: 2 }),
    rowWithoutId({ input: 5, output: 1 }),
    rowWithoutId({ input: 7, output: 1 }),
  ]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.source, 'pi_session_jsonl');
  // duplicated id counted once; two anonymous rows live on distinct lines and both count.
  assert.equal(usage.input, 10 + 20 + 5 + 7);
  assert.equal(usage.output, 1 + 2 + 1 + 1);
});


test('pi regression: positional fallback keys never collide with explicit row ids', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-key-collision';
  // The first row carries an explicit id that mimics the positional scheme;
  // the anonymous second row is a distinct message and must count too.
  await writePiSession(home, null, 'ts_' + sid + '.jsonl', [
    piRow('line:0:1', { input: 3, output: 1 }),
    JSON.stringify({ type: 'message', message: { role: 'assistant', usage: { input: 5, output: 2 } } }),
  ]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.input, 8);
  assert.equal(usage.output, 3);
});

test('pi prefers the encoded worktree directory before scanning anywhere else', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-worktree';
  const worktree = '/home/test/project';
  await writePiSession(home, encodePiWorktree(worktree), `ts_${sid}.jsonl`, [piRow('wt', { input: 10, output: 1 })]);
  await writePiSession(home, '--other-place--', `ts_${sid}.jsonl`, [piRow('other', { input: 999, output: 9 })]);
  const primary = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home, worktree });
  assert.equal(primary.input, 10);
  assert.equal(primary.output, 1);

  // Encoded directory absent: fall back to scanning direct subdirectories and
  // flat files, aggregating every match of the same session.
  const { home: home2 } = await fixture(t);
  await writePiSession(home2, '--alpha--', `ts_${sid}.jsonl`, [piRow('a', { input: 3, output: 1 })]);
  await writePiSession(home2, '--beta--', `ts_${sid}.jsonl`, [piRow('b', { input: 4, output: 1 })]);
  await writePiSession(home2, null, `ts_${sid}.jsonl`, [piRow('c', { input: 5, output: 1 })]);
  await writePiSession(home2, '--alpha--', 'unrelated.jsonl', [piRow('noise', { input: 1000, output: 1 })]);
  const fallback = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home2, worktree });
  assert.equal(fallback.input, 3 + 4 + 5);
  assert.equal(fallback.output, 3);
});

test('pi matches only exact or underscore-suffixed session file names', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-names';
  await writePiSession(home, null, `prefix_${sid}.jsonl`, [piRow('hit', { input: 11, output: 1 })]);
  await writePiSession(home, null, `${sid}.jsonl.bak`, [piRow('miss-1', { input: 1000, output: 1 })]);
  await writePiSession(home, null, `x${sid}.jsonl`, [piRow('miss-2', { input: 1000, output: 1 })]);
  await writePiSession(home, null, 'other.jsonl', [piRow('miss-3', { input: 1000, output: 1 })]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.input, 11);

  const { home: home2 } = await fixture(t);
  await writePiSession(home2, null, `${sid}.jsonl`, [piRow('exact', { input: 22, output: 2 })]);
  const exact = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home2 });
  assert.equal(exact.input, 22);
});

test('pi skips malformed lines and non-assistant or usage-less rows', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-skips';
  await writePiSession(home, null, `ts_${sid}.jsonl`, [
    'not json at all',
    '{"broken":',
    piRow('user-row', undefined),
    JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', usage: { input: 1000, output: 1 } } }),
    JSON.stringify({ type: 'message', id: 't1', message: { role: 'tool', usage: { input: 1000, output: 1 } } }),
    JSON.stringify({ type: 'message', id: 'no-usage', message: { role: 'assistant' } }),
    piRow('good', { input: 8, output: 2 }),
    '',
    '   ',
  ]);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.input, 8);
  assert.equal(usage.output, 2);

  // Zero usable rows anywhere: explicit unavailability, never a zero-filled success.
  const { home: home2 } = await fixture(t);
  await writePiSession(home2, null, `ts_${sid}.jsonl`, [
    'garbage',
    JSON.stringify({ type: 'message', id: 'x', message: { role: 'user', usage: { input: 5, output: 1 } } }),
  ]);
  const empty = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home2 });
  assert.equal(empty.unavailable, true);
  assert.equal(typeof empty.reason, 'string');
  assert.equal(empty.input, undefined);
});

test('pi reports session_not_found for missing files or missing sessions root', async t => {
  const { home } = await fixture(t);
  const missing = await extractWorkerSessionUsage({ provider: 'pi', sessionId: 'nope', homeDir: home });
  assert.deepEqual(missing, { unavailable: true, reason: 'session_not_found' });
  await mkdir(join(home, '.pi/agent/sessions'), { recursive: true });
  const empty = await extractWorkerSessionUsage({ provider: 'pi', sessionId: 'nope', homeDir: home });
  assert.deepEqual(empty, { unavailable: true, reason: 'session_not_found' });
  const nowhere = await extractWorkerSessionUsage({
    provider: 'pi', sessionId: 'nope', homeDir: join(home, 'does-not-exist') });
  assert.equal(nowhere.unavailable, true);
});

test('pi handles CRLF line endings, blank tails, cost zero, and partial cache fields', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-crlf';
  const dir = join(home, '.pi/agent/sessions');
  await mkdir(dir, { recursive: true });
  const lines = [
    piRow('r1', { input: 10, output: 1, cacheRead: 4, cost: { total: 0 } }),
    piRow('r2', { input: 5, output: 1, cacheWrite: 2, reasoning: 0 }),
  ];
  await writeFile(join(dir, `ts_${sid}.jsonl`), `${lines.join('\r\n')}\r\n\r\n`);
  const usage = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(usage.input, 15);
  assert.equal(usage.cached, 6);
  // cost.total of zero everywhere stays omitted; non-positive reasoning omitted too.
  assert.equal(usage.cost_usd, undefined);
  assert.equal(usage.reasoning, undefined);
});

test('pi accepts case-insensitive provider names', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-case';
  await writePiSession(home, null, `ts_${sid}.jsonl`, [piRow('r', { input: 1, output: 1 })]);
  const usage = await extractWorkerSessionUsage({ provider: 'PI', sessionId: sid, homeDir: home });
  assert.equal(usage.input, 1);
});

test('devin export injection yields tokens with devin_session_export source', async t => {
  await fixture(t);
  const text = JSON.stringify({ type: 'result', usage: {
    input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 1 } });
  for (const result of [text, { stdout: text }]) {
    const usage = await extractWorkerSessionUsage({
      provider: 'devin', sessionId: 'devin-1', execDevinExport: async () => result });
    assert.deepEqual(usage, { input: 8, output: 3, cached: 1, source: 'devin_session_export' });
  }
  // acp-devin normalizes to the devin path; sync string returns work too.
  const aliased = await extractWorkerSessionUsage({
    provider: 'acp-devin', sessionId: 'devin-1', execDevinExport: () => text });
  assert.deepEqual(aliased, { input: 8, output: 3, cached: 1, source: 'devin_session_export' });
});

test('devin export failures and usage-less output degrade to unavailable', async t => {
  await fixture(t);
  const throwing = await extractWorkerSessionUsage({
    provider: 'devin', sessionId: 'devin-2', execDevinExport: async () => { throw new Error('boom'); } });
  assert.deepEqual(throwing, { unavailable: true, reason: 'export_failed' });
  const empty = await extractWorkerSessionUsage({
    provider: 'devin', sessionId: 'devin-2', execDevinExport: async () => 'plain text without usage' });
  assert.equal(empty.unavailable, true);
  assert.equal(typeof empty.reason, 'string');
});

test('the default devin export implementation exists without invoking it', async () => {
  // Injection covers behavior; the default must simply exist and stay offline here.
  const mod = await import('./worker-session-usage.mjs');
  assert.equal(typeof mod.extractWorkerSessionUsage, 'function');
});

test('agy transcript parsing yields tokens with agy_transcript source', async t => {
  const { home } = await fixture(t);
  const sid = 'agy-session';
  const dir = join(home, '.gemini/antigravity-cli/brain', sid, '.system_generated/logs');
  await mkdir(dir, { recursive: true });
  const result = JSON.stringify({ event: 'result', result: { usage: {
    input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 } } });
  await writeFile(join(dir, 'transcript.jsonl'), `${result}\n`);
  for (const provider of ['agy', 'acp-antigravity-acp']) {
    const usage = await extractWorkerSessionUsage({ provider, sessionId: sid, homeDir: home });
    assert.deepEqual(usage, { input: 100, output: 20, cached: 40, source: 'agy_transcript' });
  }
  const missing = await extractWorkerSessionUsage({ provider: 'agy', sessionId: 'absent', homeDir: home });
  assert.deepEqual(missing, { unavailable: true, reason: 'session_not_found' });
  const unparsableDir = join(home, '.gemini/antigravity-cli/brain/unparsable', '.system_generated/logs');
  await mkdir(unparsableDir, { recursive: true });
  await writeFile(join(unparsableDir, 'transcript.jsonl'), 'nothing usable\n');
  const unparsable = await extractWorkerSessionUsage({ provider: 'agy', sessionId: 'unparsable', homeDir: home });
  assert.equal(unparsable.unavailable, true);
});

test('sessionId validation rejects traversal and control characters for every provider', async t => {
  const { home } = await fixture(t);
  let calls = 0;
  const execDevinExport = () => { calls += 1; return ''; };
  const invalid = [
    '../etc/passwd', 'a/b', 'a\\b', '', 'x'.repeat(129), 'a\nb', 'a\0b', 'a b', 'a;b', '.', '..',
    null, undefined, 42,
  ];
  for (const provider of ['pi', 'devin', 'agy']) {
    for (const sessionId of invalid) {
      const usage = await extractWorkerSessionUsage({ provider, sessionId, homeDir: home, execDevinExport });
      assert.deepEqual(usage, { unavailable: true, reason: 'invalid_session_id' }, `${provider}: ${String(sessionId)}`);
    }
  }
  // Validation precedes any injection: the export hook must never fire.
  assert.equal(calls, 0);
  // Exactly 128 characters remain valid and reach the provider path.
  const ok = await extractWorkerSessionUsage({ provider: 'pi', sessionId: 'x'.repeat(128), homeDir: home });
  assert.deepEqual(ok, { unavailable: true, reason: 'session_not_found' });
});

test('sessionId regression: three or more dots are ordinary valid path components', async () => {
  const text = JSON.stringify({ type: 'result', usage: {
    input_tokens: 8, output_tokens: 3, cache_read_input_tokens: 1 } });
  const calls = [];
  const usage = await extractWorkerSessionUsage({
    provider: 'devin', sessionId: '...', execDevinExport: async sessionId => {
      calls.push(sessionId);
      return text;
    } });
  assert.deepEqual(calls, ['...']);
  assert.deepEqual(usage, { input: 8, output: 3, cached: 1, source: 'devin_session_export' });
});

test('fail-open contract: unknown providers and missing arguments never throw', async () => {
  for (const args of [
    undefined, null, {}, { provider: null, sessionId: 'abc' }, { provider: 'unknown', sessionId: 'abc' },
    { provider: 'pi' }, { provider: 'pi', sessionId: 'abc', homeDir: '/nonexistent/deep/path' },
    { provider: 'agy', sessionId: 'abc', homeDir: null },
  ]) {
    const usage = await extractWorkerSessionUsage(args);
    assert.equal(typeof usage, 'object');
    if (args?.sessionId === 'abc' && args?.provider && args.provider !== 'pi' && args.provider !== 'agy') {
      assert.deepEqual(usage, { unavailable: true, reason: 'unsupported_provider' });
    } else {
      assert.equal(usage.unavailable, true);
    }
  }
});

test('repeated invocations are pure and independent', async t => {
  const { home } = await fixture(t);
  const sid = 'sess-purity';
  await writePiSession(home, null, `ts_${sid}.jsonl`, [piRow('r', { input: 3, output: 1 })]);
  const first = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  const second = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.deepEqual(first, second);
  first.input = 9999;
  const third = await extractWorkerSessionUsage({ provider: 'pi', sessionId: sid, homeDir: home });
  assert.equal(third.input, 3);
});

test('module purity: only node builtins and telemetry imports', async () => {
  const source = await readFile(new URL('./worker-session-usage.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^\s*import(?:\s[^'"]*\sfrom)?\s*['"]([^'"]+)['"]/gm)].map(match => match[1]);
  assert.ok(imports.length > 0, 'expected at least one import');
  for (const specifier of imports) {
    assert.ok(specifier.startsWith('node:') || specifier === './telemetry.mjs',
      `unexpected import: ${specifier}`);
  }
});

test('HC exact Pi session keeps partial counts visible without claiming a complete turn', async t => {
  const { home } = await fixture(t);
  const sessionId = 'session-window', worktree = '/work/unit';
  const read = () => extractWorkerSessionUsage({
    provider: 'pi', sessionId, homeDir: home, exactWorktree: true, worktree,
  });
  const row = piRow('first', { input: 18, output: 2, cacheRead: 5 });
  const write = lines => writePiSession(home, encodePiWorktree(worktree), `ts_${sessionId}.jsonl`, lines);
  for (const missing of ['{', piRow('second', {}), piRow('second', { output: 1, input: 12 })]) {
    await write([row, missing]);
    const result = await read();
    assert.equal(result.incomplete, true);
    assert.equal(result.cached, 5);
  }
  await write([piRow('first', undefined), row, row]);
  assert.deepEqual(await read(), { input: 18, output: 2, cached: 5, source: 'pi_session_jsonl' });
});
