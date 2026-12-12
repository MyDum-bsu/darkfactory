import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_HTML_REPORT_BYTES, renderMobileHtmlReport } from './v1/html-report.mjs';
import { openStore } from './store.mjs';
import { publishProjectReport } from './v1/topic-publisher.mjs';

const group = -10067890;

function validDiagram() {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><rect x="1" y="1" width="118" height="38" fill="none" stroke="#4f8cff"/><text x="60" y="24" text-anchor="middle" font-size="12">Flow</text></svg>';
}

function baseReport(overrides = {}) {
  return {
    project: 'alpha',
    title: 'Milestone summary',
    subtitle: 'Sprint 12',
    generatedAt: '2026-01-02T03:04:05.000Z',
    metrics: [
      { label: 'Score', value: '94%', detail: 'L2 accepted', tone: 'good' },
      { label: 'Open risks', value: 1, tone: 'warn' },
    ],
    sections: [
      {
        title: 'Results',
        body: 'First paragraph.\nSecond line.\n\nNext paragraph.',
        items: ['Commit abc123', 'Zero open P1 findings'],
        table: {
          head: ['Metric', 'Value'],
          rows: [['Runtime', '12 min'], ['Cost', '0.42 EUR']],
        },
      },
    ],
    diagramSvg: validDiagram(),
    badges: ['accepted', { label: 'mobile', tone: 'primary' }],
    ...overrides,
  };
}

test('renders a deterministic self-contained responsive mobile HTML report', () => {
  const first = renderMobileHtmlReport(baseReport());
  const second = renderMobileHtmlReport(baseReport());
  assert.equal(first, second);
  assert.match(first, /^<!doctype html>/i);
  assert.match(first, /<html lang="en">/);
  assert.match(first, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(first, /prefers-color-scheme:\s*dark/);
  assert.match(first, /overflow-x:\s*auto/);
  assert.match(first, /<table>/);
  assert.match(first, /<svg[ >]/);
  assert.match(first, /Content-Security-Policy/);
  assert.doesNotMatch(first, /<script[\s>]/i);
  assert.doesNotMatch(first, /<link[\s>]/i);
  assert.doesNotMatch(first, /https?:\/\//i);
  assert.ok(Buffer.byteLength(first, 'utf8') <= MAX_HTML_REPORT_BYTES);
});

test('escapes every untrusted text field against script and HTML injection', () => {
  const html = renderMobileHtmlReport(baseReport({
    project: { id: 'alpha', name: '<img src=x onerror=alert(1)>' },
    title: '<script>alert("title")</script>',
    subtitle: '</main><script>alert(1)</script>',
    metrics: [{ label: '<svg onload=alert(1)>', value: '<script>alert(2)</script>' }],
    sections: [{
      title: '<script>alert(3)</script>',
      body: '<b>not markup</b>',
      items: ['<img src=x onerror=alert(4)>'],
      table: { head: ['<script>alert(5)</script>'], rows: [['<script>alert(6)</script>']] },
    }],
    badges: ['<script>alert(7)</script>'],
  }));
  assert.doesNotMatch(html, /<script[\s>]/i);
  assert.doesNotMatch(html, /<img[\s>]/i);
  assert.match(html, /&lt;script&gt;alert\(&quot;title&quot;\)&lt;\/script&gt;/);
  assert.match(html, /&lt;b&gt;not markup&lt;\/b&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('object metrics are canonicalized by key for deterministic output', () => {
  const left = renderMobileHtmlReport(baseReport({ metrics: { zeta: 1, alpha: 2 }, sections: [], badges: [] }));
  const right = renderMobileHtmlReport(baseReport({ metrics: { alpha: 2, zeta: 1 }, sections: [], badges: [] }));
  assert.equal(left, right);
  assert.ok(left.indexOf('alpha') < left.indexOf('zeta'));
});

test('renders minimal input without clock-dependent output', () => {
  const first = renderMobileHtmlReport({ project: 'alpha', title: 'Minimal' });
  const second = renderMobileHtmlReport({ project: 'alpha', title: 'Minimal' });
  assert.equal(first, second);
  assert.match(first, /Minimal/);
  assert.doesNotMatch(first, /Generated at/);
});

test('rejects unsafe SVG markup fail-closed', () => {
  assert.throws(() => renderMobileHtmlReport(baseReport({
    diagramSvg: '<svg><script>alert(1)</script></svg>',
  })), { code: 'diagram_svg_invalid' });
  assert.throws(() => renderMobileHtmlReport(baseReport({
    diagramSvg: '<svg><image href="javascript:alert(1)"/></svg>',
  })), { code: 'diagram_svg_invalid' });
});

test('enforces the 512 KiB document size guard', () => {
  assert.throws(() => renderMobileHtmlReport(baseReport({
    sections: [{ title: 'Large', body: 'x'.repeat(MAX_HTML_REPORT_BYTES) }],
  })), { code: 'html_report_too_large' });
});

function harness({ failFirstDocument = false, existingThread = null } = {}) {
  const kv = new Map();
  const bindings = new Map();
  if (existingThread !== null) bindings.set('alpha', { chatId: group, threadId: existingThread });
  const calls = [];
  let documentAttempts = 0;
  const topicStore = {
    groupChatId: group,
    routesForChat(chatId) {
      return [...bindings.entries()]
        .filter(([, binding]) => binding.chatId === chatId)
        .map(([route, binding]) => ({ route, message_thread_id: binding.threadId }));
    },
    bindTopic(route, chatId, threadId) {
      bindings.set(route, { chatId, threadId });
    },
    kvGet(key) {
      return kv.get(key);
    },
    kvSet(key, value) {
      kv.set(key, structuredClone(value));
    },
  };
  const transport = {
    calls,
    async call(method, payload) {
      calls.push({ method, payload: structuredClone(payload) });
      if (method === 'createForumTopic') return { message_thread_id: 701 };
      if (method === 'sendDocument') {
        documentAttempts += 1;
        if (failFirstDocument && documentAttempts === 1) {
          throw Object.assign(new Error('temporary telegram failure'), { code: 'telegram_unavailable' });
        }
      }
      return { message_id: 900 + calls.length };
    },
  };
  return { topicStore, transport, calls, bindings, kv };
}

function publishInput(overrides = {}) {
  return {
    project: { id: 'alpha', name: 'Alpha', chatId: group },
    summaryText: 'Alpha report\nScore: 94% <safe>',
    htmlDoc: renderMobileHtmlReport(baseReport()),
    buttons: [
      [
        { text: 'Approve', callback_data: 'approve:alpha', style: 'success' },
        { text: 'Defer', callback_data: 'defer:alpha', style: 'danger' },
      ],
      [{ text: 'Open Details', callback_data: 'details:alpha', style: 'primary' }],
    ],
    ...overrides,
  };
}

test('resolves an existing project topic without provisioning a duplicate', async () => {
  const { topicStore, transport, calls } = harness({ existingThread: 444 });
  const result = await publishProjectReport({ topicStore, transport, ...publishInput() });
  assert.equal(result.status, 'published');
  assert.equal(result.messageThreadId, 444);
  assert.deepEqual(calls.map(call => call.method), ['sendMessage', 'sendDocument']);
});

test('lazily provisions a forum topic and dedupes a repeated restart-safe publish', async () => {
  const { topicStore, transport, calls } = harness();
  const first = await publishProjectReport({ topicStore, transport, ...publishInput() });
  assert.equal(first.status, 'published');
  assert.equal(first.messageThreadId, 701);
  assert.deepEqual(calls.map(call => call.method), ['createForumTopic', 'sendMessage', 'sendDocument']);
  assert.equal(calls[0].payload.chat_id, group);
  assert.equal(calls[0].payload.name, '#Alpha');

  const before = calls.length;
  const second = await publishProjectReport({ topicStore, transport, ...publishInput() });
  assert.equal(second.status, 'duplicate');
  assert.equal(calls.length, before, 'a retry with the same digest must not double-post');
});

test('serializes concurrent identical publishes and posts only once', async () => {
  const { topicStore, transport, calls } = harness();
  const input = publishInput();
  const results = await Promise.all([
    publishProjectReport({ topicStore, transport, ...input }),
    publishProjectReport({ topicStore, transport, ...input }),
  ]);
  assert.deepEqual(results.map(result => result.status).sort(), ['duplicate', 'published']);
  assert.deepEqual(calls.map(call => call.method), ['createForumTopic', 'sendMessage', 'sendDocument']);
});

test('retries a failed document without double-posting the confirmed summary card', async () => {
  const { topicStore, transport, calls } = harness({ failFirstDocument: true });
  await assert.rejects(
    publishProjectReport({ topicStore, transport, ...publishInput() }),
    { code: 'telegram_unavailable' },
  );
  assert.deepEqual(calls.map(call => call.method), ['createForumTopic', 'sendMessage', 'sendDocument']);

  const result = await publishProjectReport({ topicStore, transport, ...publishInput() });
  assert.equal(result.status, 'published');
  assert.deepEqual(calls.map(call => call.method), ['createForumTopic', 'sendMessage', 'sendDocument', 'sendDocument']);
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, 1);
});

test('assembles sendDocument with message_thread_id, html content, and inline buttons', async () => {
  const { topicStore, transport, calls } = harness({ existingThread: 555 });
  await publishProjectReport({ topicStore, transport, ...publishInput() });
  const summary = calls.find(call => call.method === 'sendMessage');
  const document = calls.find(call => call.method === 'sendDocument');
  assert.equal(summary.payload.chat_id, group);
  assert.equal(summary.payload.message_thread_id, 555);
  assert.equal(summary.payload.parse_mode, 'HTML');
  assert.match(summary.payload.text, /&lt;safe&gt;/);
  assert.equal(summary.payload.reply_markup.inline_keyboard.length, 2);
  assert.equal(summary.payload.reply_markup.inline_keyboard[0][0].text, 'Approve');

  assert.equal(document.payload.chat_id, group);
  assert.equal(document.payload.message_thread_id, 555);
  assert.equal(document.payload.document.contentType, 'text/html; charset=utf-8');
  assert.match(document.payload.document.filename, /^alpha-report-[0-9a-f]{16}\.html$/);
  assert.match(document.payload.document.content, /^<!doctype html>/i);
});

test('uses the durable telegram store across restart and reads its configured group chat', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-report-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'telegram.db');
  const identity = { botId: '123456', ownerId: 12345, groupChatId: group };
  const calls = [];
  const transport = {
    async call(method, payload) {
      calls.push({ method, payload: structuredClone(payload) });
      if (method === 'createForumTopic') return { message_thread_id: 777 };
      return { message_id: 1000 + calls.length };
    },
  };
  const input = publishInput({ project: { id: 'alpha', name: 'Alpha' } });
  const firstStore = openStore(dbPath, identity);
  try {
    const first = await publishProjectReport({ topicStore: firstStore, transport, ...input });
    assert.equal(first.status, 'published');
    assert.equal(first.messageThreadId, 777);
    assert.deepEqual(calls.map(call => call.method), ['createForumTopic', 'sendMessage', 'sendDocument']);
  } finally {
    firstStore.close();
  }
  const reopenedStore = openStore(dbPath, identity);
  try {
    const second = await publishProjectReport({ topicStore: reopenedStore, transport, ...input });
    assert.equal(second.status, 'duplicate');
    assert.equal(calls.length, 3);
  } finally {
    reopenedStore.close();
  }
});

test('fails closed when durable delivery state is unavailable', async () => {
  const { topicStore, transport } = harness({ existingThread: 555 });
  delete topicStore.kvGet;
  await assert.rejects(
    publishProjectReport({ topicStore, transport, ...publishInput() }),
    { code: 'topic_store_incomplete' },
  );
});

test('rejects malformed buttons and oversize html documents before network use', async () => {
  const { topicStore, transport, calls } = harness({ existingThread: 555 });
  await assert.rejects(
    publishProjectReport({ topicStore, transport, ...publishInput({ buttons: [[{ text: 'Approve' }]] }) }),
    TypeError,
  );
  await assert.rejects(
    publishProjectReport({ topicStore, transport, ...publishInput({ htmlDoc: `<!doctype html>${'x'.repeat(MAX_HTML_REPORT_BYTES)}` }) }),
    { code: 'html_report_too_large' },
  );
  assert.equal(calls.length, 0);
});
