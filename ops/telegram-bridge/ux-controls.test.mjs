import assert from 'node:assert/strict';
import test from 'node:test';
import { appendReplyContext, extractReplyContext } from './v1/context.mjs';
import {
  formatExecutionFailure,
  formatNewContext,
  formatStatusLines,
  messageSnippet,
} from './v1/commands.mjs';
import { parseExecutionOutput, posixShellQuote, remoteExecutionArgv } from './v1/router.mjs';

test('reply context prefers a selected quote over the replied message and renders the exact suffix', () => {
  const message = {
    quote: { text: '  selected\n\nquote  ' },
    reply_to_message: { text: 'full original message' },
  };
  const extracted = extractReplyContext(message);
  assert.equal(extracted.kind, 'quote');
  assert.equal(extracted.text, 'selected quote');
  assert.equal(extracted.suffix, '\n\n(reply quoting: «selected quote»)');
  assert.equal(appendReplyContext('owner text', message), 'owner text\n\n(reply quoting: «selected quote»)');
});

test('reply context falls back to replied text or caption and control/escape unsafe input', () => {
  const captionMessage = {
    quote: { text: '   ' },
    reply_to_message: { caption: 'line one\nline\u0000 two \t a\\«x»(y)' },
  };
  const extracted = extractReplyContext(captionMessage);
  assert.equal(extracted.kind, 'reply');
  assert.equal(extracted.text, 'line one line two a\\«x»(y)');
  assert.equal(extracted.text.includes('\u0000'), false);
  assert.equal(extracted.suffix, '\n\n(reply to message: «line one line two a\\\\\\«x\\»(y)»)');
  const textMessage = { reply_to_message: { text: 'reply text' } };
  assert.equal(extractReplyContext(textMessage).suffix, '\n\n(reply to message: «reply text»)');
  assert.equal(extractReplyContext({}), null);
  assert.equal(appendReplyContext('plain', {}), 'plain');
});

test('reply context is bounded without splitting surrogate pairs', () => {
  const extracted = extractReplyContext({ quote: { text: `1234${'😀'.repeat(10)}` } }, { limit: 5 });
  assert.equal(extracted.text, '1234');
  assert.equal(extracted.truncated, true);
  assert.equal(extracted.text.length <= 5, true);
  assert.equal((extracted.text.charCodeAt(extracted.text.length - 1) & 0xfc00) === 0xd800, false);
  const long = extractReplyContext({ reply_to_message: { text: 'x'.repeat(2000) } });
  assert.equal(long.text.length, 1500);
});

test('new context formatting follows the pi-durable owner-facing wording', () => {
  assert.equal(formatNewContext(), 'New context. Old history is kept.');
  assert.equal(formatNewContext({ running: true }), [
    'New context. Old history is kept.',
    'The request in progress was stopped.',
  ].join('\n'));
  const dropped = [
    'first\nquestion',
    'second question that is definitely longer than forty characters',
    '',
    'four',
    'five',
    'six',
    'seven',
  ];
  const text = formatNewContext({ running: true, dropped });
  assert.match(text, /^New context\. Old history is kept\./);
  assert.match(text, /The request in progress was stopped\./);
  assert.match(text, /Dropped without an answer \(7\):/);
  assert.ok(text.includes('«first question»'));
  assert.ok(text.includes('«[attachment]»'));
  assert.equal(text.includes('seven'), false);
  assert.ok(text.includes(', ... . Send again what still matters.'));
  const snippets = dropped.map(item => messageSnippet({ text: item }));
  assert.equal(snippets[1].length <= 40, true);
});

test('status lines degrade to exact N/A values and use honest snapshot/session data', () => {
  assert.deepEqual(formatStatusLines({}), [
    'topic route: N/A',
    'role: N/A',
    'active model: N/A',
    'context: N/A',
    'memory: N/A',
    'cost today: N/A',
    'cost month: N/A',
  ]);
  const lines = formatStatusLines({
    route: 'darkfactory',
    role: { id: 'darkfactory', machine: 'cloud-worker', spaces: ['Darkfactory'] },
    sessionMeta: { model: 'gemini-worker', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
    snapshot: {
      fleetTelemetry: { hosts: [{ host: 'cloud-worker', memPct: 63 }] },
      finops: { totals: { spentTodayCostEur: 1.5, spentMonthCostEur: 12, projectedMonthCostEur: 20, currency: 'EUR' } },
    },
  });
  assert.deepEqual(lines, [
    'topic route: darkfactory',
    'role: darkfactory',
    'active model: gemini-worker',
    'context: N/A',
    'memory: 63%',
    'cost today: 1.5 EUR',
    'cost month: 12 EUR (projected 20 EUR)',
  ]);
  const active = formatStatusLines({
    role: { id: 'cto', machine: 'cloud-hub', spaces: ['CTO'] },
    snapshot: { activeTrees: [{ channel: 'CTO', worker: { provider: 'agy', model: 'live-model', contextPct: 47 } }] },
  });
  assert.equal(active[2], 'active model: agy/live-model');
  assert.equal(active[3], 'context: 47%');
});

test('failure formatting is sanitized actionable and never echoes process output', () => {
  assert.equal(
    formatExecutionFailure({ errorCode: 'worker_transport_unconfigured' }),
    'execution failed: error_code=worker_transport_unconfigured — set TELEGRAM_WORKER_SSH_HOST to the worker ssh target and retry',
  );
  assert.equal(
    formatExecutionFailure({ exitCode: 255 }),
    'execution failed: error_code=exit_nonzero exit_code 255 — check worker ssh connectivity and retry',
  );
  assert.equal(
    formatExecutionFailure({ errorCode: 'spawn_enoent' }),
    'execution failed: error_code=spawn_enoent — verify the agy installation and retry',
  );
  assert.equal(
    formatExecutionFailure({ errorCode: 'BAD; rm -rf /', exitCode: 7 }),
    'execution failed: error_code=bad_rm_rf exit_code 7 — inspect bridge/service logs and retry',
  );
});

test('posix quoting and remote argv construction resist injection and reject NUL bytes', () => {
  assert.equal(posixShellQuote("a'b c"), `'a'"'"'b c'`);
  const remote = remoteExecutionArgv('owner@worker.example', '/srv/work dir', ['agy', '-p', "run 'this'"]);
  assert.deepEqual(remote.slice(0, 4), ['ssh', '-o', 'BatchMode=yes', '-T']);
  assert.equal(remote[4], 'owner@worker.example');
  assert.equal(remote[5], `cd '/srv/work dir' && exec 'agy' '-p' 'run '"'"'this'"'"''`);
  assert.throws(() => posixShellQuote('bad\0value'), /NUL/);
  assert.throws(() => remoteExecutionArgv('owner@worker', '/ok', ['agy', 'bad\0value']), /NUL/);
});

test('stream-json parsing supports the real agy schema with final response model usage and session', () => {
  const stdout = [
    JSON.stringify({ event: 'init', conversation_id: 'uuid-1', init: { cwd: '/x', model: 'gemini-worker', tools: [] } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'uuid-1', step_type: 'agent_response', text_delta: 'partial ', usage: { input_tokens: 1, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 3 } } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'uuid-1', step_type: 'agent_response', text_delta: 'ignored' } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'uuid-1', status: 'SUCCESS', response: 'final answer', usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } } }),
  ].join('\n');
  const parsed = parseExecutionOutput(stdout);
  assert.equal(parsed.parsedAny, true);
  assert.equal(parsed.sessionId, 'uuid-1');
  assert.equal(parsed.model, 'gemini-worker');
  assert.equal(parsed.text, 'final answer');
  assert.deepEqual(parsed.usage, { input_tokens: 4, output_tokens: 5, total_tokens: 9 });
  assert.equal(parsed.status, 'SUCCESS');
});

test('stream-json parsing keeps legacy events compaction markers and plain-text fallback metadata', () => {
  const legacy = parseExecutionOutput('{"type":"session","id":"legacy-1"}\n{"type":"text","text":"old"}\n{"type":"text","text":" output"}\n');
  assert.equal(legacy.sessionId, 'legacy-1');
  assert.equal(legacy.text, 'old output');
  assert.equal(legacy.parsedAny, true);
  const compacted = parseExecutionOutput('{"event":"result","result":{"conversation_id":"uuid-2","status":"SUCCESS","response":"","compacted":true}}\n');
  assert.equal(compacted.compacted, true);
  const plain = parseExecutionOutput('plain answer\nnot json');
  assert.equal(plain.parsedAny, false);
  assert.equal(plain.text, '');
});
