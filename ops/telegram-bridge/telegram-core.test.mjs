import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

const token = '123456:synthetic_test_token';
const owner = 12345;
const group = -10067890;
const botId = '123456';
const identity = { botId, ownerId: owner, groupChatId: group };
const bridge = (...parts) => join(import.meta.dirname, ...parts);
const mod = name => import(bridge(`${name}.mjs`));

async function tempdir(t, prefix = 'telegram-core-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function rejectsConfig(fn) {
  await assert.rejects(fn, { code: 'config_insecure_or_missing' });
}

function redactedError(error, code) {
  const diagnostics = [error?.message, error?.stack, error?.cause?.message, error?.cause?.stack].join('\n');
  return error instanceof Error && error.code === code && !diagnostics.includes(token) && !diagnostics.includes('api.telegram.org');
}

function envText({ includeToken = true, includeOwner = true, includeGroup = true } = {}) {
  return [
    includeToken ? `TELEGRAM_BOT_TOKEN=${token}` : null,
    includeOwner ? `TELEGRAM_OWNER_USER_ID=${owner}` : null,
    includeGroup ? `TELEGRAM_GROUP_CHAT_ID=${group}` : null,
  ].filter(Boolean).join('\n') + '\n';
}

async function envFile(dir, text = envText(), mode = 0o600, name = 'telegram.env') {
  const file = join(dir, name);
  await writeFile(file, text, { mode });
  await chmod(file, mode);
  return file;
}

function reader(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

function rows(dbPath, sql, params = []) {
  const db = reader(dbPath);
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function message(updateId, { chatId = owner, userId = owner, type = 'private', text = 'hello' } = {}) {
  return { update_id: updateId, message: {
    message_id: updateId * 10,
    date: 1700000000,
    from: userId == null ? undefined : { id: userId, is_bot: false, first_name: 'U' },
    chat: chatId == null ? undefined : { id: chatId, type },
    text,
  } };
}

function callback(updateId, { chatId = owner, chatType = 'private', clicker = owner, messageFrom = Number(botId), id = `cb-${updateId}` } = {}) {
  return { update_id: updateId, callback_query: {
    id,
    from: clicker == null ? undefined : { id: clicker, is_bot: false, first_name: 'C' },
    message: {
      message_id: updateId * 10,
      date: 1700000000,
      from: messageFrom == null ? undefined : { id: messageFrom, is_bot: true, first_name: 'B' },
      chat: chatId == null ? undefined : { id: chatId, type: chatType },
    },
    data: 'go',
  } };
}

test('owner preview starts only at delivery, binds callbacks to the delivered message, and survives reopen', async t => {
  const { openStore } = await mod('store');
  const path = join(await tempdir(t), 'bridge.db');
  let store = openStore(path, identity);
  t.after(() => store.close());
  const subject = { window_id: 'f'.repeat(64), sha: 'a'.repeat(40), base_sha: 'b'.repeat(40), target: 'pilot',
    preview_url: 'https://preview.example/test', windowMs: 1800000 };
  assert.equal(typeof store.observePreview, 'function');
  assert.equal(store.observePreview(subject).receipt, null);
  const job = store.nextOutbox();
  assert.equal(job.params.chat_id, owner);
  assert.ok(job.params.text.includes(subject.sha));
  const buttons = job.params.reply_markup.inline_keyboard.flat();
  const click = (id, choice, msgId, clicker = owner) => {
    const update = callback(id, { clicker });
    update.callback_query.data = buttons.find(b => b.text.startsWith(choice)).callback_data;
    update.callback_query.message.message_id = msgId;
    store.ingest([update]);
  };
  const delivered = Math.floor(Date.now() / 1000);
  store.markSent(job, { message_id: 7, date: delivered, chat: { id: owner, type: 'private' } });
  store.close(); store = openStore(path, identity);
  assert.equal(store.observePreview(subject).receipt.expires_at, delivered * 1000 + subject.windowMs);
  click(1, 'Accept', 8); click(2, 'Accept', 7, owner + 1);
  assert.equal(store.observePreview(subject).decision, null);
  // A timer tick and owner return at the exact deadline, in either order:
  // the tick must not replace the decision, even after a process restart.
  let clock = delivered * 1000 + subject.windowMs;
  t.mock.method(Date, 'now', () => clock);
  assert.equal(store.observePreview(subject).decision, null);
  click(3, 'Return', 7); click(4, 'Accept', 7);
  clock++;
  assert.equal(store.observePreview(subject).decision, 'return');
  const next = { ...subject, window_id: 'e'.repeat(64), sha: 'c'.repeat(40) };
  assert.equal(store.observePreview(next).receipt, null);
  assert.throws(() => store.observePreview({ ...subject, target: 'other' }), /preview_subject_changed/);
});

function decodeHtml(text) {
  return text
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function apiFixture() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response(200, { ok: true, result: { echoed: true } });
  };
  return { calls, fetchImpl, sleep: async () => {} };
}

test('config rejects missing credentials, malformed ids, unsafe files and ambient fallbacks', async t => {
  const dir = await tempdir(t);
  const secure = await envFile(dir);
  const cases = [
    ['missing token', envText({ includeToken: false })],
    ['malformed token', envText().replace(token, 'not-a-bot-token')],
    ['missing owner', envText({ includeOwner: false })],
    ['malformed owner', envText().replace(String(owner), 'owner')],
    ['unsafe negative owner', envText().replace(String(owner), '-1')],
    ['unsafe positive group', envText().replace(String(group), '67890')],
    ['zero owner', envText().replace(String(owner), '0')],
  ];
  const { loadConfig } = await mod('config');
  for (const [label, text] of cases) {
    const file = await envFile(dir, text, 0o600, `${label.replaceAll(' ', '-')}.env`);
    await rejectsConfig(async () => loadConfig({ TELEGRAM_ENV_FILE: file }));
  }
  for (const mode of [0o640, 0o601]) {
    const file = await envFile(dir, envText(), mode, `mode-${mode.toString(8)}.env`);
    await rejectsConfig(async () => loadConfig({ TELEGRAM_ENV_FILE: file }));
  }
  await rejectsConfig(async () => loadConfig({ TELEGRAM_ENV_FILE: join(dir, 'missing.env') }));
  const unreadable = await envFile(dir, envText(), 0o000, 'unreadable.env');
  await rejectsConfig(async () => loadConfig({ TELEGRAM_ENV_FILE: unreadable }));
  const target = await envFile(dir, envText(), 0o600, 'target.env');
  const link = join(dir, 'linked.env');
  await symlink(target, link);
  await rejectsConfig(async () => loadConfig({ TELEGRAM_ENV_FILE: link }));
  const incomplete = await envFile(dir, envText({ includeOwner: false }), 0o600, 'incomplete.env');
  await rejectsConfig(async () => loadConfig({
    TELEGRAM_ENV_FILE: incomplete,
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_OWNER_USER_ID: String(owner),
    TELEGRAM_GROUP_CHAT_ID: String(group),
  }));
  assert.deepEqual(loadConfig({ TELEGRAM_ENV_FILE: secure }), { token, botId, ownerId: owner, groupChatId: group });
  assert.deepEqual(loadConfig({
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_OWNER_USER_ID: String(owner),
    TELEGRAM_GROUP_CHAT_ID: String(group),
  }), { token, botId, ownerId: owner, groupChatId: group });
  assert.deepEqual(loadConfig({ TELEGRAM_BOT_TOKEN: token, TELEGRAM_OWNER_USER_ID: String(owner) }),
    { token, botId, ownerId: owner, groupChatId: null });
});

test('config CLI rejects invalid settings without leaking the fixture token', async t => {
  const dir = await tempdir(t);
  const invalid = await envFile(dir, envText({ includeOwner: false }), 0o600, 'invalid.env');
  await mod('config');
  const cli = bridge('index.mjs');
  const result = spawnSync(process.execPath, [cli], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, TELEGRAM_ENV_FILE: invalid },
    timeout: 3000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /config_insecure_or_missing/);
  assert.equal(result.stdout.includes(token), false);
  assert.equal(result.stderr.includes(token), false);
});

test('store initializes schema, WAL, permissions, cursor and poll ingestion parameters', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { pollOnce } = await mod('index');
  const store = openStore(dbPath, identity);
  try {
    assert.equal(typeof store.close, 'function');
    assert.equal(store.offset(), 0);
    for (const table of ['kv', 'inbound_queue', 'outbox_queue', 'topic_routes', 'callback_tokens', 'notified_needs_you']) {
      assert.ok(rows(dbPath, "SELECT name FROM sqlite_master WHERE type='table' AND name=?", [table]).length, table);
    }
    const columns = table => rows(dbPath, `PRAGMA table_info(${table})`).map(row => row.name);
    for (const column of ['key', 'value']) assert.ok(columns('kv').includes(column), `kv.${column}`);
    for (const column of ['update_id', 'payload']) assert.ok(columns('inbound_queue').includes(column), `inbound_queue.${column}`);
    for (const column of ['id', 'method', 'payload', 'status', 'result']) assert.ok(columns('outbox_queue').includes(column), `outbox_queue.${column}`);
    assert.equal((await stat(dbPath)).mode & 0o777, 0o600);
    assert.equal(rows(dbPath, 'PRAGMA journal_mode')[0].journal_mode, 'wal');
    assert.equal(rows(dbPath, 'SELECT value FROM kv').some(row => String(row.value).includes(token)), false);
    const calls = [];
    const api = { call: async (method, payload, signal) => {
      calls.push({ method, payload, signal });
      return [message(1)];
    } };
    const controller = new AbortController();
    await pollOnce(store, api, controller.signal);
    assert.deepEqual(calls, [{ method: 'getUpdates', payload: {
      offset: 0, timeout: 30, allowed_updates: ['message', 'callback_query'],
    }, signal: controller.signal }]);
    assert.equal(store.offset(), 2);
  } finally { store.close(); }
});

test('ingest atomically accepts only authorized messages and callbacks and advances denied updates', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const store = openStore(dbPath, identity);
  try {
    const allowed = [
      message(1),
      message(2, { chatId: group, type: 'supergroup' }),
      callback(3),
      callback(4, { chatId: group, chatType: 'supergroup' }),
    ];
    const denied = [
      message(5, { userId: owner + 1 }),
      message(6, { chatId: owner + 1 }),
      message(7, { chatId: group - 1, type: 'supergroup' }),
      message(8, { userId: null }),
      message(9, { chatId: null }),
      { update_id: 10, message: { ...message(10).message, from: { ...message(10).message.from, id: String(owner) } } },
      { update_id: 11, callback_query: { id: 'inline-only', from: { id: owner }, inline_message_id: 'x', data: 'go' } },
      { update_id: 12, edited_message: message(12).message },
      callback(13, { clicker: owner + 1, messageFrom: owner }),
      callback(14, { chatId: group - 1, chatType: 'supergroup' }),
      callback(15, { chatId: owner + 1, chatType: 'private' }),
      callback(16, { chatId: null }),
    ];
    store.ingest([...allowed, ...denied]);
    assert.equal(store.offset(), 17);
    assert.equal(rows(dbPath, 'SELECT payload FROM inbound_queue').length, 4);
    assert.equal(rows(dbPath, 'SELECT * FROM outbox_queue').length, 2);
    assert.deepEqual(rows(dbPath, 'SELECT method FROM outbox_queue ORDER BY id').map(row => row.method),
      ['answerCallbackQuery', 'answerCallbackQuery']);
    const payloads = rows(dbPath, 'SELECT payload FROM inbound_queue').map(row => JSON.parse(row.payload));
    assert.deepEqual(payloads.map(row => row.update_id), [1, 2, 3, 4]);
    for (const deniedId of [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]) {
      assert.equal(payloads.some(row => row.update_id === deniedId), false, `stored denied ${deniedId}`);
    }
  } finally { store.close(); }
});

test('ingest rolls back an entire batch when sqlite aborts and retry commits cleanly', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const store = openStore(dbPath, identity);
  store.close();
  const setup = new DatabaseSync(dbPath);
  setup.exec(`CREATE TRIGGER fail_second_insert BEFORE INSERT ON inbound_queue
    WHEN (SELECT COUNT(*) FROM inbound_queue) >= 1 BEGIN SELECT RAISE(ABORT,'test-trigger'); END;`);
  setup.close();
  const failing = openStore(dbPath, identity);
  assert.throws(() => failing.ingest([message(1), message(2)]), /test-trigger/);
  assert.equal(failing.offset(), 0);
  failing.close();
  assert.equal(rows(dbPath, 'SELECT * FROM inbound_queue').length, 0);
  const cleanup = new DatabaseSync(dbPath);
  cleanup.exec('DROP TRIGGER fail_second_insert');
  cleanup.close();
  const retry = openStore(dbPath, identity);
  retry.ingest([message(1), message(2)]);
  assert.equal(retry.offset(), 3);
  assert.equal(rows(dbPath, 'SELECT * FROM inbound_queue').length, 2);
  assert.equal(rows(dbPath, "SELECT value FROM kv WHERE key='last_update_id'")[0].value, 2);
  assert.equal(rows(dbPath, "SELECT value FROM kv WHERE key='group_chat_id'")[0].value, group);
  retry.close();
});

test('store persists jobs and results across replay and reopen and rejects identity rebinding', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  let store = openStore(dbPath, identity);
  store.ingest([message(1)]);
  store.enqueue('stable-key', 'sendMessage', { chat_id: owner, text: 'queued' });
  const beforeJobs = rows(dbPath, 'SELECT * FROM outbox_queue').length;
  const beforeInbound = rows(dbPath, 'SELECT * FROM inbound_queue').length;
  const beforeOffset = store.offset();
  store.ingest([message(1)]);
  assert.equal(rows(dbPath, 'SELECT * FROM inbound_queue').length, beforeInbound);
  store.close();
  store = openStore(dbPath, identity);
  assert.equal(store.offset(), beforeOffset);
  assert.equal(rows(dbPath, 'SELECT * FROM outbox_queue').length, beforeJobs);
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE status='pending'").length, beforeJobs);
  assert.deepEqual(rows(dbPath, "SELECT * FROM outbox_queue WHERE result IS NOT NULL"), []);
  store.close();
  for (const changed of [
    { ...identity, botId: '654321' },
    { ...identity, ownerId: owner + 1 },
  ]) {
    assert.throws(() => openStore(dbPath, changed), /bound|identity|owner|bot/i);
  }
});

test('removing configured group authorization is enforced after reopen', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  let store = openStore(dbPath, identity);
  store.ingest([message(1, { chatId: group, type: 'supergroup' })]);
  store.enqueue('group-send', 'sendMessage', { chat_id: group, blocks: [{ kind: 'text', text: 'group' }] });
  store.enqueue('group-ack', 'answerCallbackQuery', { callback_query_id: 'group-cb', chat_id: group });
  assert.equal(rows(dbPath, 'SELECT * FROM inbound_queue').length, 1);
  store.close();
  store = openStore(dbPath, { ...identity, groupChatId: null });
  store.ingest([message(2, { chatId: group, type: 'supergroup' })]);
  const calls = [];
  const api = { call: async (method, params) => { calls.push({ method, params }); return { ok: true }; } };
  await dispatchOnce(store, api);
  await dispatchOnce(store, api);
  store.close();
  assert.deepEqual(rows(dbPath, 'SELECT payload FROM inbound_queue ORDER BY update_id').map(row => JSON.parse(row.payload).update_id), [1]);
  assert.equal(rows(dbPath, 'SELECT * FROM topic_routes').length, 0);
  assert.deepEqual(calls, []);
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE status='sent'").length, 0);
});

test('TelegramApi posts HTTPS JSON, exposes result, and supports required methods', async () => {
  const { TelegramApi } = await mod('telegram-api');
  const fixture = apiFixture();
  const api = new TelegramApi(token, fixture);
  const methods = [
    ['getUpdates', { offset: 0, timeout: 30 }],
    ['sendMessage', { chat_id: owner, text: 'x' }],
    ['editMessageText', { chat_id: owner, message_id: 1, text: 'x' }],
    ['answerCallbackQuery', { callback_query_id: 'cb' }],
    ['getFile', { file_id: 'file' }],
    ['createForumTopic', { chat_id: group, name: 'topic' }],
    ['setMySettings', { has_topics_enabled: true, has_topic_sidebar: true }],
  ];
  for (const [method, payload] of methods) {
    assert.deepEqual(await api.call(method, payload), { echoed: true });
  }
  assert.equal(fixture.calls.length, methods.length);
  for (const [index, [method, payload]] of methods.entries()) {
    const { url, init } = fixture.calls[index];
    const parsed = new URL(url);
    assert.equal(parsed.protocol, 'https:');
    assert.equal(parsed.host, 'api.telegram.org');
    assert.equal(parsed.pathname, `/bot${token}/${method}`);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.match(init.headers['content-type'] ?? init.headers['Content-Type'], /application\/json/);
    assert.deepEqual(JSON.parse(init.body), payload);
  }
});

test('TelegramApi rejects redirects and disallowed methods before fetch', async () => {
  const { TelegramApi } = await mod('telegram-api');
  let calls = 0;
  const api = new TelegramApi(token, {
    fetchImpl: async () => { calls += 1; return response(302, { ok: false }); },
    sleep: async () => {},
  });
  await assert.rejects(api.call('getUpdates', {}), error => {
    assert.notEqual(String(error.message).includes(token), true);
    return /redirect/i.test(error.message);
  });
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(api.call('deleteWebhook', {}), /not allowed|unsupported/i);
  assert.equal(calls, 0);
});

test('TelegramApi retries 429 once after retry_after with the exact original payload', async () => {
  const { TelegramApi } = await mod('telegram-api');
  const attempts = [];
  const sleeps = [];
  const controller = new AbortController();
  const api = new TelegramApi(token, {
    fetchImpl: async (url, init) => {
      attempts.push({ url, init });
      return attempts.length === 1
        ? response(429, { ok: false, error_code: 429, description: 'too many', parameters: { retry_after: 2 } })
        : response(200, { ok: true, result: 'done' });
    },
    sleep: async (ms, signal) => { sleeps.push([ms, signal]); },
  });
  assert.equal(await api.call('sendMessage', { chat_id: owner, text: 'again' }, controller.signal), 'done');
  assert.equal(attempts.length, 2);
  assert.deepEqual(sleeps, [[2000, controller.signal]]);
  assert.equal(attempts[0].url, attempts[1].url);
  assert.equal(attempts[0].init.body, attempts[1].init.body);
});

test('TelegramApi retries styled-button 400 once without style and icon while preserving callbacks', async () => {
  const { TelegramApi } = await mod('telegram-api');
  const original = {
    chat_id: owner,
    text: 'x',
    reply_markup: { inline_keyboard: [[
      { text: 'Go', callback_data: 'go', style: 'success', icon_custom_emoji_id: '5312345678901234567' },
      { text: 'Plain', callback_data: 'plain' },
    ], [
      { text: 'No', callback_data: 'no', style: 'danger', icon_custom_emoji_id: '5312345678901234568' },
    ]] },
  };
  const payload = structuredClone(original);
  const bodies = [];
  const api = new TelegramApi(token, {
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return bodies.length === 1
        ? response(400, { ok: false, error_code: 400, description: 'BUTTON_STYLE_INVALID' })
        : response(200, { ok: true, result: 'sent' });
    },
    sleep: async () => {},
  });
  assert.equal(await api.call('sendMessage', payload), 'sent');
  assert.equal(bodies.length, 2);
  assert.deepEqual(payload, original);
  const retried = bodies[1].reply_markup.inline_keyboard.flat();
  assert.deepEqual(retried.map(button => [button.text, button.callback_data]), [['Go', 'go'], ['Plain', 'plain'], ['No', 'no']]);
  assert.equal(retried.some(button => 'style' in button || 'icon_custom_emoji_id' in button), false);
});

test('TelegramApi does not fallback for unrelated 400s, bounds repeated 400s, and sanitizes failures', async () => {
  const { TelegramApi } = await mod('telegram-api');
  let forbiddenCalls = 0;
  const forbidden = new TelegramApi(token, {
    fetchImpl: async () => { forbiddenCalls += 1; return response(400, { ok: false, error_code: 400, description: 'Forbidden: chat not found' }); },
    sleep: async () => {},
  });
  await assert.rejects(forbidden.call('sendMessage', { reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: 'x', style: 'primary' }]] } }),
    error => error?.code === 'telegram_rejected' || /forbidden/i.test(error.message));
  assert.equal(forbiddenCalls, 1);
  let repeated = 0;
  const always400 = new TelegramApi(token, {
    fetchImpl: async () => { repeated += 1; return response(400, { ok: false, error_code: 400, description: 'BUTTON_STYLE_INVALID' }); },
    sleep: async () => {},
  });
  await assert.rejects(always400.call('sendMessage', { reply_markup: { inline_keyboard: [[{ text: 'x', callback_data: 'x', style: 'primary' }]] } }));
  assert.equal(repeated, 2);
  const throwing = new TelegramApi(token, {
    fetchImpl: async () => { throw new Error(`network failure for https://api.telegram.org/bot${token}/sendMessage`); },
    sleep: async () => {},
  });
  await assert.rejects(throwing.call('sendMessage', {}), error => redactedError(error, 'telegram_unavailable'));
  const badEnvelope = new TelegramApi(token, {
    fetchImpl: async () => response(200, { ok: false, error_code: 500, description: `bad ${token}` }),
    sleep: async () => {},
  });
  await assert.rejects(badEnvelope.call('sendMessage', {}), error => String(error.message).includes(token) === false);
});

test('escapeHtml and styledButton produce safe plain API objects', async () => {
  const { escapeHtml, styledButton } = await mod('format');
  assert.equal(escapeHtml('<&\">\'\u{1F600}'), '&lt;&amp;&quot;&gt;&#39;\u{1F600}');
  assert.deepEqual(styledButton({ text: 'Go', callback_data: 'go' }), { text: 'Go', callback_data: 'go' });
  for (const style of ['primary', 'success', 'danger']) {
    assert.deepEqual(styledButton({ text: style, callback_data: style, style, icon_custom_emoji_id: '5312345678901234569' }),
      { text: style, callback_data: style, style, icon_custom_emoji_id: '5312345678901234569' });
  }
  assert.throws(() => styledButton({ text: 'x', callback_data: 'x', style: 'purple' }), /style/i);
});

test('renderChunks empty, exact UTF-16 limits, entities and astral text', async () => {
  const { renderChunks } = await mod('format');
  assert.deepEqual(renderChunks([]), []);
  const exact = 'a'.repeat(3900);
  assert.deepEqual(renderChunks([{ kind: 'text', text: exact }]), [exact]);
  const over = 'a'.repeat(3901);
  const chunks = renderChunks([{ kind: 'text', text: over }]);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.join(''), over);
  for (const chunk of chunks) assert.ok(chunk.length <= 3900);
  const escaped = '<&"\'>\u{1F600}'.repeat(500);
  const escapedChunks = renderChunks([{ kind: 'text', text: escaped }]);
  assert.equal(escapedChunks.join('').includes('<&'), false);
  for (const chunk of escapedChunks) {
    assert.ok(chunk.length <= 3900);
    assert.ok(chunk.isWellFormed());
    assert.equal(/&[a-z#0-9]*$/.test(chunk.replace(/&#?[a-z0-9]+;/gi, '')), false);
  }
  assert.equal(decodeHtml(escapedChunks.join('')), escaped);
});

test('renderChunks wraps code and logs without implicit newlines and preserves reconstructed content', async () => {
  const { renderChunks } = await mod('format');
  assert.deepEqual(renderChunks([{ kind: 'code', text: 'x' }]), ['<pre><code>x</code></pre>']);
  assert.deepEqual(renderChunks([{ kind: 'text', text: 'a' }, { kind: 'text', text: 'b' }]), ['ab']);
  const three = '1\n2\n3';
  const four = '1\n2\n3\n4';
  assert.deepEqual(renderChunks([{ kind: 'log', text: three }]), [three]);
  assert.deepEqual(renderChunks([{ kind: 'log', text: four }]), [`<blockquote expandable>${four}</blockquote>`]);
  const fit = renderChunks([{ kind: 'text', text: 'intro' }, { kind: 'code', text: 'small' }]);
  assert.equal(fit.length, 1);
  assert.equal(fit[0], 'intro<pre><code>small</code></pre>');
  const packed = renderChunks([{ kind: 'text', text: 'p'.repeat(3890) }, { kind: 'code', text: 'small' }]);
  assert.equal(packed.length, 2);
  assert.equal(packed[0], 'p'.repeat(3890));
  assert.equal(packed[1], '<pre><code>small</code></pre>');
  const codeSource = 'const x = "<&>";\n'.repeat(240) + '\u{1F600}'.repeat(80);
  const codeChunks = renderChunks([{ kind: 'code', text: codeSource }]);
  assert.ok(codeChunks.length > 1);
  for (const chunk of codeChunks) {
    assert.ok(chunk.length <= 3900);
    assert.match(chunk, /^<pre><code>/);
    assert.match(chunk, /<\/code><\/pre>$/);
    assert.equal(/&#?[a-z0-9]*$/.test(chunk.replace(/&#?[a-z0-9]+;/gi, '')), false);
    assert.ok(chunk.isWellFormed());
  }
  const reconstructedCode = codeChunks.map(chunk => decodeHtml(chunk.replace(/^<pre><code>/, '').replace(/<\/code><\/pre>$/, ''))).join('');
  assert.equal(reconstructedCode, codeSource);
  const logSource = Array.from({ length: 410 }, (_, i) => `line ${i} <&>`).join('\n');
  const logChunks = renderChunks([{ kind: 'log', text: logSource }]);
  assert.ok(logChunks.length > 1);
  for (const chunk of logChunks) {
    assert.ok(chunk.length <= 3900);
    assert.match(chunk, /^<blockquote expandable>/);
    assert.match(chunk, /<\/blockquote>$/);
  }
  const reconstructedLog = logChunks.map(chunk => decodeHtml(chunk.replace(/^<blockquote expandable>/, '').replace(/<\/blockquote>$/, ''))).join('');
  assert.equal(reconstructedLog, logSource);
});

test('offline outbox renders once, survives reopen, and records sent result', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  let store = openStore(dbPath, identity);
  const params = { chat_id: owner, blocks: [{ kind: 'code', text: '<x>' }],
    buttons: [[{ text: 'OK', callback_data: 'go', style: 'success' }]] };
  store.enqueue('stable', 'sendMessage', params);
  store.enqueue('stable', 'sendMessage', params);
  store.close();
  store = openStore(dbPath, identity);
  const calls = [];
  const api = { call: async (method, sentParams, signal) => {
    calls.push({ method, sentParams, signal });
    return { message_id: 99 };
  } };
  const controller = new AbortController();
  await dispatchOnce(store, api, controller.signal);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'sendMessage');
  assert.equal(calls[0].signal, controller.signal);
  assert.equal(calls[0].sentParams.chat_id, owner);
  assert.equal(calls[0].sentParams.parse_mode, 'HTML');
  assert.equal(calls[0].sentParams.text, '<pre><code>&lt;x&gt;</code></pre>');
  assert.deepEqual(calls[0].sentParams.reply_markup, { inline_keyboard: [[{ text: 'OK', callback_data: 'go', style: 'success' }]] });
  assert.equal('blocks' in calls[0].sentParams, false);
  assert.equal('buttons' in calls[0].sentParams, false);
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE status='sent'").length, 1);
  assert.match(rows(dbPath, "SELECT result FROM outbox_queue WHERE status='sent'")[0].result, /message_id/);
  await dispatchOnce(store, api);
  assert.equal(calls.length, 1);
  store.close();
});

test('offline outbox survives transient failure and permanent rejection does not starve next job', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  const store = openStore(dbPath, identity);
  store.enqueue('transient', 'sendMessage', { chat_id: owner, blocks: [{ kind: 'text', text: 'first' }] });
  store.enqueue('permanent', 'sendMessage', { chat_id: owner, blocks: [{ kind: 'text', text: 'bad' }] });
  store.enqueue('next', 'sendMessage', { chat_id: owner, blocks: [{ kind: 'text', text: 'next' }] });
  const unavailable = Object.assign(new Error('offline'), { code: 'telegram_unavailable' });
  await assert.rejects(dispatchOnce(store, { call: async () => { throw unavailable; } }));
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE id=(SELECT id FROM outbox_queue ORDER BY id LIMIT 1) AND status='pending'").length, 1);
  store.close();
  const reopened = openStore(dbPath, identity);
  const rejected = Object.assign(new Error('rejected'), { code: 'telegram_rejected' });
  const sent = [];
  const api = { call: async (method, params) => {
    sent.push(params.text);
    if (params.text === 'bad') throw rejected;
    return { message_id: sent.length };
  } };
  await dispatchOnce(reopened, api);
  await dispatchOnce(reopened, api);
  await dispatchOnce(reopened, api);
  const statuses = rows(dbPath, 'SELECT status FROM outbox_queue ORDER BY id').map(row => row.status);
  assert.deepEqual(statuses, ['sent', 'failed', 'sent']);
  assert.deepEqual(sent, ['first', 'bad', 'next']);
  reopened.close();
});

test('plain text job sugar is rendered as an escaped text block', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  const store = openStore(dbPath, identity);
  store.enqueue('plain', 'sendMessage', { chat_id: owner, text: 'plain <&>' });
  const calls = [];
  await dispatchOnce(store, { call: async (method, params) => { calls.push(params); return { message_id: 1 }; } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].parse_mode, 'HTML');
  assert.equal(calls[0].text, 'plain &lt;&amp;&gt;');
  assert.equal('blocks' in calls[0], false);
  store.close();
});

test('enqueue rejects unauthorized targets before anything is sent', async t => {
  const dir = await tempdir(t);
  const { openStore } = await mod('store');
  const store = openStore(join(dir, 'bridge.db'), identity);
  assert.throws(() => store.enqueue('bad-target', 'sendMessage', { chat_id: owner + 1, text: 'x' }), /not allowed|unauthorized/i);
  assert.equal(store.nextOutbox(), null);
  store.close();
});

test('renderChunks capacity regression does not throw or create a tiny whitespace prefix', async () => {
  const { renderChunks } = await mod('format');
  const source = 'a ' + 'b'.repeat(3898) + '"';
  const chunks = renderChunks([{ kind: 'text', text: source }]);
  assert.deepEqual(chunks.map(chunk => chunk.length), [3900, 6]);
  assert.equal(decodeHtml(chunks.join('')), source);
  const codeChunks = renderChunks([{ kind: 'code', text: source }]);
  assert.ok(codeChunks.length > 1);
  for (const chunk of codeChunks) {
    assert.ok(chunk.length <= 3900);
    assert.match(chunk, /^<pre><code>/);
    assert.match(chunk, /<\/code><\/pre>$/);
    assert.ok(chunk.isWellFormed());
  }
  assert.equal(codeChunks.map(chunk => decodeHtml(chunk.replace(/^<pre><code>/, '').replace(/<\/code><\/pre>$/, ''))).join(''), source);
});

test('TelegramApi validates constructor token and retries icon-only button rejection once', async () => {
  const { TelegramApi } = await mod('telegram-api');
  for (const bad of ['../secret', 'abc:token', `${token}?x=1`, `${token}/x`, '']) {
    assert.throws(() => new TelegramApi(bad, { fetchImpl: async () => response(200, { ok: true, result: null }) }), /invalid token/);
  }
  const bodies = [];
  const api = new TelegramApi(token, {
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return bodies.length === 1
        ? response(400, { ok: false, error_code: 400, description: 'CUSTOM_EMOJI_NOT_ALLOWED' })
        : response(200, { ok: true, result: 'sent' });
    },
    sleep: async () => {},
  });
  assert.equal(await api.call('sendMessage', {
    chat_id: owner,
    text: 'x',
    reply_markup: { inline_keyboard: [[{ text: 'Icon', callback_data: 'go', icon_custom_emoji_id: '5312345678901234567' }]] },
  }), 'sent');
  assert.equal(bodies.length, 2);
  const retried = bodies[1].reply_markup.inline_keyboard[0][0];
  assert.equal(retried.icon_custom_emoji_id, undefined);
  assert.deepEqual([retried.text, retried.callback_data], ['Icon', 'go']);
});

test('telegram unauthorized credentials leave dispatch job pending without raw error output', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { TelegramApi } = await mod('telegram-api');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  const store = openStore(dbPath, identity);
  store.enqueue('unauthorized', 'sendMessage', { chat_id: owner, text: 'held' });
  const api = new TelegramApi(token, {
    fetchImpl: async () => response(401, { ok: false, error_code: 401, description: `unauthorized ${token}` }),
    sleep: async () => {},
  });
  await assert.rejects(dispatchOnce(store, api), error => redactedError(error, 'telegram_unauthorized'));
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE status='pending'").length, 1);
  store.close();
});

test('pollOnce rejects malformed poll result without ingesting', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { pollOnce } = await mod('index');
  const store = openStore(dbPath, identity);
  await assert.rejects(pollOnce(store, { call: async () => ({ not: 'an array' }) }), error => error?.code === 'telegram_unavailable');
  assert.equal(store.offset(), 0);
  assert.equal(rows(dbPath, 'SELECT * FROM inbound_queue').length, 0);
  store.close();
});

test('inaccessible-message owner callback is accepted while mixed unrelated envelopes fail closed', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const store = openStore(dbPath, identity);
  const inaccessible = callback(1);
  delete inaccessible.callback_query.message.from;
  inaccessible.callback_query.message.date = 0;
  const mixed = { update_id: 2, message: message(2).message, poll: { id: 'foreign' } };
  store.ingest([inaccessible, mixed]);
  assert.deepEqual(rows(dbPath, 'SELECT update_id FROM inbound_queue').map(row => row.update_id), [1]);
  assert.equal(rows(dbPath, "SELECT * FROM outbox_queue WHERE method='answerCallbackQuery'").length, 1);
  assert.equal(store.offset(), 3);
  store.close();
});

test('external job keys are namespaced away from automatic callback acknowledgements', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const store = openStore(dbPath, identity);
  const click = callback(1, { id: 'human' });
  store.ingest([click]);
  store.enqueue('telegram:callback:human', 'sendMessage', { chat_id: owner, text: 'separate' });
  assert.deepEqual(rows(dbPath, 'SELECT job_key FROM outbox_queue ORDER BY job_key').map(row => row.job_key),
    ['local:telegram:callback:human', 'telegram:callback:human']);
  store.close();
});

test('multi-chunk job dispatches one part at a time across restart with buttons only on final part', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  let store = openStore(dbPath, identity);
  store.enqueue('multi', 'sendMessage', {
    chat_id: owner,
    text: 'x'.repeat(3901),
    buttons: [[{ text: 'Done', callback_data: 'done', style: 'primary' }]],
  });
  assert.equal(rows(dbPath, 'SELECT * FROM outbox_queue').length, 2);
  const calls = [];
  const api = { call: async (method, params) => { calls.push(params); return { message_id: calls.length }; } };
  await dispatchOnce(store, api);
  store.close();
  store = openStore(dbPath, identity);
  await dispatchOnce(store, api);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].text.length, 3900);
  assert.equal(calls[1].text, 'x');
  assert.equal(calls[0].reply_markup, undefined);
  assert.deepEqual(calls[1].reply_markup, { inline_keyboard: [[{ text: 'Done', callback_data: 'done', style: 'primary' }]] });
  assert.deepEqual(rows(dbPath, 'SELECT status FROM outbox_queue ORDER BY part').map(row => row.status), ['sent', 'sent']);
  store.close();
});

test('mismatched stored chat metadata fails permanently before egress', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const { openStore } = await mod('store');
  const { dispatchOnce } = await mod('index');
  let store = openStore(dbPath, identity);
  store.enqueue('tampered', 'sendMessage', { chat_id: owner, text: 'do not send' });
  store.close();
  const writable = new DatabaseSync(dbPath);
  writable.prepare('UPDATE outbox_queue SET payload=? WHERE job_key=?').run(JSON.stringify({ chat_id: owner + 1, text: 'do not send', parse_mode: 'HTML' }), 'local:tampered');
  writable.close();
  store = openStore(dbPath, identity);
  const calls = [];
  await dispatchOnce(store, { call: async (method, params) => { calls.push(params); return {}; } });
  assert.deepEqual(calls, []);
  assert.deepEqual(rows(dbPath, 'SELECT status FROM outbox_queue').map(row => row.status), ['failed']);
  store.close();
});

test('service template invokes bridge index and points only to a secure env file', async () => {
  const text = await readFile(bridge('..', 'local', 'df-telegram-bridge.service.in'), 'utf8');
  assert.match(text, /ExecStart=.*index\.mjs/);
  assert.match(text, /Environment="?TELEGRAM_ENV_FILE=/);
  assert.match(text, /ProtectSystem=|NoNewPrivileges=|PrivateTmp=/);
  assert.equal(text.includes(token), false);
  assert.equal(/TELEGRAM_BOT_TOKEN\s*=\s*\S/.test(text), false);
});

test('config strictly parses TELEGRAM_ALERTS_ENABLED and TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY', async t => {
  const { loadConfig } = await mod('config');
  const base = {
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_OWNER_USER_ID: String(owner),
    TELEGRAM_GROUP_CHAT_ID: String(group),
  };
  const defaults = loadConfig(base);
  assert.equal(Object.hasOwn(defaults, 'TELEGRAM_ALERTS_ENABLED'), false);
  assert.equal(Object.hasOwn(defaults, 'TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY'), false);

  for (const key of ['TELEGRAM_ALERTS_ENABLED', 'TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY']) {
    for (const raw of ['1', 'true', 'yes', 'on', ' 1 ', ' TRUE ', ' Yes ', '\tOn\n']) {
      assert.equal(loadConfig({ ...base, [key]: raw })[key], true, `${key}=${JSON.stringify(raw)}`);
    }
    for (const raw of ['0', 'false', 'no', 'off', ' 0 ', ' FALSE ', ' No ', '\tOff\n']) {
      assert.equal(loadConfig({ ...base, [key]: raw })[key], false, `${key}=${JSON.stringify(raw)}`);
    }
    for (const bad of ['', '   ', '2', '-1', 'maybe', 'enabled', 'true1', 't', 'f', null, undefined, true, false, 1, 0]) {
      await rejectsConfig(async () => loadConfig({ ...base, [key]: bad }));
    }
  }

  const dir = await tempdir(t);
  const file = await envFile(dir, `${envText()}TELEGRAM_ALERTS_ENABLED=0\nTELEGRAM_NEEDS_YOU_QUESTIONS_ONLY=true\n`);
  const fromFile = loadConfig({
    TELEGRAM_ENV_FILE: file,
    TELEGRAM_ALERTS_ENABLED: '1',
    TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY: '0',
  });
  assert.equal(fromFile.TELEGRAM_ALERTS_ENABLED, false);
  assert.equal(fromFile.TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY, true);
});

test('automationPass and automationLoop skip alertsRouter when alertsEnabled is false while refreshing missionPin', async t => {
  const dir = await tempdir(t);
  const { openStore } = await mod('store');
  const { automationPass, automationLoop } = await mod('index');
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  const api = { call: async () => true };
  const snapshot = { ts: new Date().toISOString(), boardStatus: { ok: true } };
  let alertCalls = 0;
  let missionCalls = 0;
  const alertsRouter = {
    processSnapshot(passedStore, passedSnapshot) {
      assert.equal(passedStore, store);
      assert.equal(passedSnapshot, snapshot);
      alertCalls += 1;
      return { sent: 1, resolved: 0, active: 1, errors: [] };
    },
  };
  const missionPin = {
    async refresh(passedStore, passedApi, passedSnapshot) {
      assert.equal(passedStore, store);
      assert.equal(passedApi, api);
      assert.equal(passedSnapshot, snapshot);
      missionCalls += 1;
      return { results: [], errors: [] };
    },
  };

  assert.equal(await automationPass(store, api, alertsRouter, missionPin, async () => snapshot, { alertsEnabled: false }), true);
  assert.equal(alertCalls, 0);
  assert.equal(missionCalls, 1);

  assert.equal(await automationPass(store, api, alertsRouter, missionPin, async () => snapshot), true);
  assert.equal(alertCalls, 1);
  assert.equal(missionCalls, 2);

  assert.equal(await automationPass(store, api, alertsRouter, missionPin, async () => snapshot, { alertsEnabled: true }), true);
  assert.equal(alertCalls, 2);
  assert.equal(missionCalls, 3);

  const defaultController = new AbortController();
  let defaultLoopAlerts = 0;
  let defaultLoopMissions = 0;
  await automationLoop(
    store,
    api,
    { processSnapshot: () => { defaultLoopAlerts += 1; return { errors: [] }; } },
    { refresh: async () => { defaultLoopMissions += 1; defaultController.abort(); return { errors: [] }; } },
    async () => snapshot,
    defaultController.signal,
  );
  assert.equal(defaultLoopAlerts, 1);
  assert.equal(defaultLoopMissions, 1);

  const quietController = new AbortController();
  let quietLoopAlerts = 0;
  let quietLoopMissions = 0;
  await automationLoop(
    store,
    api,
    { processSnapshot: () => { quietLoopAlerts += 1; return { errors: [] }; } },
    { refresh: async () => { quietLoopMissions += 1; quietController.abort(); return { errors: [] }; } },
    async () => snapshot,
    quietController.signal,
    { alertsEnabled: false },
  );
  assert.equal(quietLoopAlerts, 0);
  assert.equal(quietLoopMissions, 1);
});

test('runBridge wires TELEGRAM_ALERTS_ENABLED and TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY into automationLoop and needsYouSync', async t => {
  const { loadConfig } = await mod('config');
  const { openStore } = await mod('store');
  const { runBridge } = await mod('index');

  const scenarios = [
    {
      label: 'quiet questions-only',
      envFlags: { TELEGRAM_ALERTS_ENABLED: '0', TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY: '1' },
      expectItems: ['board:q1'],
      expectAlerts: false,
    },
    {
      label: 'defaults',
      envFlags: {},
      expectItems: ['board:blocked', 'board:q1'],
      expectAlerts: true,
    },
    {
      label: 'explicit enabled and all rows',
      envFlags: { TELEGRAM_ALERTS_ENABLED: 'true', TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY: 'false' },
      expectItems: ['board:blocked', 'board:q1'],
      expectAlerts: true,
    },
  ];

  for (const scenario of scenarios) {
    const dir = await tempdir(t, 'telegram-bridge-wiring-');
    const dbPath = join(dir, 'bridge.db');
    const snapshotPath = join(dir, 'snapshot.json');
    const snapshot = {
      ts: new Date().toISOString(),
      boardStatus: { ok: true },
      ownerWriteEnabled: true,
      needsYouCount: 2,
      needsYou: [
        {
          id: 'board:q1',
          kind: 'question',
          project: 'darkfactory',
          taskId: 'T1',
          severity: 'warning',
          title: 'Owner decision',
          prompt: 'Pick one',
          options: ['Approve'],
          action: { type: 'answer', questionId: 'Q1' },
        },
        {
          id: 'board:blocked',
          kind: 'blocked_task',
          project: 'darkfactory',
          taskId: 'T2',
          severity: 'warning',
          title: 'Blocked task warning',
          prompt: 'Waiting on check',
          action: { type: 'review' },
        },
      ],
      needsOwner: [],
      alerts: [],
      fleetTelemetry: {
        anomalies: [{ kind: 'disk_pressure', severity: 'warn', host: 'worker-1', message: 'disk usage high' }],
      },
      missions: { darkfactory: 'Test mission' },
      boardExplorer: {
        projects: [{ id: 'darkfactory', lanes: { running: [], ready: [], blocked: [], needsOwner: [], completed: [] } }],
      },
    };
    await writeFile(snapshotPath, JSON.stringify(snapshot), { mode: 0o600 });

    const env = {
      TELEGRAM_BOT_TOKEN: token,
      TELEGRAM_OWNER_USER_ID: String(owner),
      TELEGRAM_GROUP_CHAT_ID: String(group),
      TELEGRAM_DB_PATH: dbPath,
      TELEGRAM_CONTROL_SNAPSHOT: snapshotPath,
      DF_CONTROL_ROOM_URL: 'http://127.0.0.1:44110/',
      XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_STATE_HOME: join(dir, 'state'),
      ...scenario.envFlags,
    };
    const config = loadConfig(env);
    const store = openStore(dbPath, config);
    store.bindTopic('needs-you', group, 501);
    store.bindTopic('darkfactory', group, 901);
    store.bindTopic('alerts', group, 899);

    let nextMessageId = 100;
    const mockFetch = t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
      const target = String(url);
      if (target.startsWith('http://127.0.0.1:44110/api/snapshot')) {
        return Response.json(snapshot);
      }
      if (target.endsWith('/getUpdates')) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
          if (init.signal?.aborted) onAbort();
          else init.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (target.endsWith('/sendMessage')) {
        return response(200, { ok: true, result: { message_id: nextMessageId++ } });
      }
      return response(200, { ok: true, result: true });
    });

    const controller = new AbortController();
    const running = runBridge(env, config, store, controller);
    try {
      let settled = false;
      for (let i = 0; i < 200; i += 1) {
        const syncedItems = rows(dbPath, 'SELECT item_id FROM notified_needs_you');
        const pins = rows(dbPath, 'SELECT project FROM mission_pins');
        if (syncedItems.length > 0 && pins.length > 0) {
          settled = true;
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(settled, true, `${scenario.label}: bridge did not finish initial sync and mission refresh`);
    } finally {
      controller.abort();
      await running;
      mockFetch.mock.restore();
      store.close();
    }

    const syncedIds = rows(dbPath, 'SELECT item_id FROM notified_needs_you ORDER BY item_id').map(row => row.item_id);
    assert.deepEqual(syncedIds, scenario.expectItems, scenario.label);
    const activeAlerts = rows(dbPath, 'SELECT * FROM alert_dedupe');
    assert.equal(activeAlerts.length > 0, scenario.expectAlerts, scenario.label);
    const pins = rows(dbPath, 'SELECT project FROM mission_pins').map(row => row.project);
    assert.ok(pins.includes('darkfactory'), `${scenario.label}: missionPin must still refresh`);
  }
});
