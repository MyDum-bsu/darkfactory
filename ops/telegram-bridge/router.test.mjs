import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { renderChunks } from './format.mjs';
import { dispatchOnce, rolesLoader } from './index.mjs';
import { createRouter, STANDARD_TOPICS } from './v1/router.mjs';
import { openStore } from './store.mjs';
import { TelegramApi } from './telegram-api.mjs';

const owner = 12345;
const group = -10067890;
const botId = '123456';
const token = '123456:synthetic_test_token';
const identity = { botId, ownerId: owner, groupChatId: group };

async function tempdir(t, prefix = 'telegram-router-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function rows(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function outbox(dbPath, method = null) {
  const selected = method
    ? rows(dbPath, 'SELECT * FROM outbox_queue WHERE method=? ORDER BY id', [method])
    : rows(dbPath, 'SELECT * FROM outbox_queue ORDER BY id');
  return selected.map(row => ({ ...row, params: JSON.parse(row.payload) }));
}

function inboundStatus(dbPath, updateId) {
  return rows(dbPath, 'SELECT status FROM inbound_queue WHERE update_id=?', [updateId])[0]?.status;
}

function registry() {
  return { schemaVersion: 1, roles: [
    { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-hub', prompt: 'You are CTO.', hibernateAfterMin: null },
    { id: 'darkfactory', label: 'Darkfactory Lead', tabName: 'Darkfactory', spaces: ['Darkfactory'], machine: 'cloud-worker', folder: '/workspace/darkfactory', prompt: 'You are the Darkfactory lead.', hibernateAfterMin: 45 },
    { id: 'autoresearcher', label: 'Autoresearcher Lead', tabName: 'Autoresearcher', spaces: ['Autoresearcher'], machine: 'cloud-worker', folder: '/workspace/autoresearcher', prompt: 'You are the Autoresearcher lead.', hibernateAfterMin: 45 },
    { id: 'project-lead', label: 'Project Lead', tabName: 'Project Lead', spaces: ['Legacy Project'], machine: 'cloud-worker', folder: '/workspace/legacy', prompt: 'You are Project Lead.', hibernateAfterMin: 45 },
    { id: 'optimization-lead', label: 'Optimization Lead', tabName: 'Optimization Lead', spaces: ['Optimization'], machine: 'cloud-worker', folder: '/workspace/optimization', prompt: 'You are Optimization Lead.', hibernateAfterMin: 45 },
  ] };
}

function message(updateId, {
  chatId = group,
  type = 'supergroup',
  thread = undefined,
  text = 'hello',
  caption = undefined,
  extra = {},
} = {}) {
  const body = {
    message_id: updateId * 10,
    date: 1700000000,
    from: { id: owner, is_bot: false, first_name: 'Owner' },
    chat: { id: chatId, type },
    ...extra,
  };
  if (thread !== undefined) body.message_thread_id = thread;
  if (text !== null) body.text = text;
  if (caption !== undefined) body.caption = caption;
  return { update_id: updateId, message: body };
}

function callback(updateId, data, { chatId = group, type = 'supergroup', thread = undefined, fromId = owner } = {}) {
  const body = {
    message_id: updateId * 10,
    date: 1700000000,
    from: { id: Number(botId), is_bot: true, first_name: 'Bridge' },
    chat: { id: chatId, type },
  };
  if (thread !== undefined) body.message_thread_id = thread;
  return { update_id: updateId, callback_query: {
    id: `callback-${updateId}`,
    from: { id: fromId, is_bot: false, first_name: 'Owner' },
    message: body,
    data,
  } };
}

function voiceMessage(updateId, { fileId = `voice-${updateId}`, size = 256, thread = 101 } = {}) {
  return message(updateId, {
    thread,
    text: null,
    extra: { voice: { file_id: fileId, file_size: size, mime_type: 'audio/ogg', duration: 1 } },
  });
}

function fakeApi({ topicIds = {} } = {}) {
  const calls = [];
  let nextThread = 700;
  return { calls, call: async (method, params) => {
    calls.push({ method, params });
    if (method === 'createForumTopic') return { message_thread_id: topicIds[params.name] ?? nextThread++ };
    return { message_id: calls.length };
  } };
}

async function drainOutbox(store, api, limit = 100) {
  let pending = true;
  for (let i = 0; i < limit && pending; i += 1) {
    pending = await dispatchOnce(store, api);
  }
  assert.equal(pending, false, 'outbox did not drain');
}

function fixture(dir, overrides = {}) {
  const state = {
    spawnCalls: [],
    probeCalls: 0,
    wakeCalls: 0,
    downloads: [],
    fetchCalls: [],
    probeResult: true,
    snapshot: null,
  };
  let tokenCounter = 0;
  const deps = {
    rolesPath: join(dir, 'roles.json'),
    hibernatedPath: join(dir, 'hibernated-sessions.json'),
    inboxDir: join(dir, 'inbox'),
    asrUrl: 'http://127.0.0.1:44130/v1/audio/transcriptions',
    fetchImpl: async (url, init) => {
      state.fetchCalls.push({ url, init });
      throw new Error('asr offline');
    },
    spawnImpl: async (argv, options) => {
      state.spawnCalls.push({ argv, options });
      return { code: 0, stdout: '{"type":"text","text":"done"}\n', stderr: '' };
    },
    probeWorker: async () => {
      state.probeCalls += 1;
      return state.probeResult;
    },
    wakeWorker: async () => { state.wakeCalls += 1; },
    snapshotImpl: () => state.snapshot,
    downloadFileImpl: async (_api, fileId) => {
      state.downloads.push(fileId);
      return Buffer.from('downloaded-file');
    },
    loadRolesImpl: async () => registry(),
    now: () => Date.now(),
    randomToken: () => String(tokenCounter++).padStart(24, '0'),
  };
  Object.assign(deps, overrides);
  return { deps, state };
}

async function eventually(check, label = 'condition') {
  let met = false;
  for (let i = 0; i < 100 && !met; i += 1) {
    met = await check();
    if (!met) await delay(5);
  }
  assert.ok(met, `timed out waiting for ${label}`);
}

test('setup in a supergroup creates and binds standard topics idempotently', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps } = fixture(dir);
  const router = createRouter(deps);
  const api = fakeApi({ topicIds: {
    '#Needs-You': 501,
    '#CTO': 502,
    '#Darkfactory': 503,
    '#Optimization': 504,
    '#Generator': 505,
  } });
  try {
    assert.deepEqual(STANDARD_TOPICS.map(topic => [topic.slug, topic.title]), [
      ['needs-you', '#Needs-You'],
      ['cto', '#CTO'],
      ['darkfactory', '#Darkfactory'],
      ['optimization', '#Optimization'],
      ['generator', '#Generator'],
      ['autoresearcher', '#Autoresearcher'],
      ['music-restoration', '#Music Restoration'],
      ['armwrestling', '#Armwrestling'],
      ['ideas', '#Ideas'],
      ['toolbox', '#Toolbox'],
      ['alerts', '#Alerts'],
      ['hilbert', '#Hilbert'],
      ['lh-coach', '#LH Coach'],
      ['personal-intel', '#Personal Intel'],
    ]);
    store.ingest([message(1, { text: '/setup' })]);
    await router.processInbound(store, api);
    assert.equal(outbox(dbPath, 'createForumTopic').length, 14);
    assert.deepEqual(outbox(dbPath, 'createForumTopic').map(row => row.params.name), STANDARD_TOPICS.map(topic => topic.title));
    assert.equal(outbox(dbPath, 'setMySettings').length, 0);
    await drainOutbox(store, api);
    await router.processInbound(store, api);
    assert.deepEqual(rows(dbPath, 'SELECT route,message_thread_id FROM topic_routes ORDER BY route')
      .map(row => ({ route: row.route, message_thread_id: row.message_thread_id })), [
      { route: 'alerts', message_thread_id: 705 },
      { route: 'armwrestling', message_thread_id: 702 },
      { route: 'autoresearcher', message_thread_id: 700 },
      { route: 'cto', message_thread_id: 502 },
      { route: 'darkfactory', message_thread_id: 503 },
      { route: 'generator', message_thread_id: 505 },
      { route: 'hilbert', message_thread_id: 706 },
      { route: 'ideas', message_thread_id: 703 },
      { route: 'lh-coach', message_thread_id: 707 },
      { route: 'music-restoration', message_thread_id: 701 },
      { route: 'needs-you', message_thread_id: 501 },
      { route: 'optimization', message_thread_id: 504 },
      { route: 'personal-intel', message_thread_id: 708 },
      { route: 'toolbox', message_thread_id: 704 },
    ]);
    store.ingest([message(2, { text: '/setup' })]);
    await router.processInbound(store, api);
    assert.equal(outbox(dbPath, 'createForumTopic').length, 14);
    assert.equal(rows(dbPath, 'SELECT * FROM topic_routes').length, 14);
  } finally {
    router.close();
    store.close();
  }
});

test('setup in the owner private chat also enables bot topic settings', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { chatId: owner, type: 'private', text: '/setup' })]);
    await router.processInbound(store, fakeApi());
    assert.deepEqual(outbox(dbPath, 'setMySettings').map(row => row.params), [{ has_topics_enabled: true, has_topic_sidebar: true }]);
    assert.equal(outbox(dbPath, 'createForumTopic').length, 14);
  } finally {
    router.close();
    store.close();
  }
});

test('topic add validates the role registry and rejects pathological identifiers', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { text: '/topic add project-lead' }),
      message(2, { text: '/topic add missing-role' }),
      message(3, { text: '/topic add ../x' }),
    ]);
    await router.processInbound(store, fakeApi());
    const creations = outbox(dbPath, 'createForumTopic');
    assert.equal(creations.length, 1);
    assert.equal(creations[0].params.name, '#Project Lead');
    const replies = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(replies, /usage: \/topic add/i);
    assert.equal(replies.includes('../x'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('voice messages are transcribed, rendered with transcript blocks, and routed as text', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const longTranscript = 'line one\nline two\nline three\nline four';
  const shortTranscript = 'short transcript';
  const transcripts = [longTranscript, shortTranscript];
  const { deps, state } = fixture(dir, {
    fetchImpl: async (url, init) => {
      const transcript = transcripts.shift();
      state.fetchCalls.push({ url, init, transcript });
      return { status: 200, ok: true, json: async () => ({ text: transcript }) };
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([voiceMessage(1), voiceMessage(2)]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.downloads.length, 2);
    assert.equal(state.fetchCalls.length, 2);
    for (const call of state.fetchCalls) {
      assert.equal(call.url, deps.asrUrl);
      assert.equal(call.init.method, 'POST');
      assert.ok(call.init.body instanceof FormData);
      assert.equal(call.init.body.get('model'), 'gigaam');
      assert.equal(call.init.body.get('response_format'), 'json');
      const file = call.init.body.get('file');
      assert.equal(file?.name, 'audio.ogg');
      assert.equal(file?.type, 'audio/ogg');
    }
    const texts = outbox(dbPath, 'sendMessage').map(row => row.params.text);
    assert.ok(texts.some(text => text.includes(`<blockquote expandable>${longTranscript}</blockquote>`)));
    assert.ok(texts.some(text => text.includes(`<blockquote>${shortTranscript}</blockquote>`)));
    assert.equal(texts.some(text => text.includes(`<blockquote expandable>${shortTranscript}</blockquote>`)), false);
    assert.equal(state.spawnCalls.length, 2);
    for (const [index, call] of state.spawnCalls.entries()) {
      assert.ok(Array.isArray(call.argv));
      assert.equal(call.argv[0], 'agy');
      assert.ok(call.argv.includes('-p'));
      assert.ok(call.argv.at(-1).includes(index === 0 ? longTranscript : shortTranscript));
      assert.equal(call.argv.some(part => part.includes('/bin/sh') || part.includes('&&')), false);
    }
  } finally {
    router.close();
    store.close();
  }
});

test('voice transcription degradation and oversize voice fail gracefully without spawning', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([
      voiceMessage(1, { fileId: 'small-voice', size: 100 }),
      voiceMessage(2, { fileId: 'huge-voice', size: 25 * 1024 * 1024 + 1 }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.deepEqual(state.downloads, ['small-voice']);
    assert.equal(state.spawnCalls.length, 0);
    assert.equal(inboundStatus(dbPath, 1), 'done');
    assert.equal(inboundStatus(dbPath, 2), 'done');
    const replies = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(replies, /voice transcription is temporarily unavailable/);
  } finally {
    router.close();
    store.close();
  }
});

test('cto executes locally with the exact fresh argv and never probes the worker', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'hello cto' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.probeCalls, 0);
    assert.equal(state.spawnCalls.length, 1);
    assert.deepEqual(state.spawnCalls[0].argv, [
      'agy', '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p', 'You are CTO.\n\nOwner message:\nhello cto',
    ]);
    assert.equal(inboundStatus(dbPath, 1), 'done');
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text === 'done'), 'turn reply');
  } finally {
    router.close();
    store.close();
  }
});

test('an existing kv session uses resume argv and a rotated session persists across reopen', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  let store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  store.kvSet('session:cto', 'session-1');
  const { deps, state } = fixture(dir, {
    spawnImpl: async argv => {
      state.spawnCalls.push({ argv, options: undefined });
      return { code: 0, stdout: '{"type":"session","id":"session-2"}\n{"type":"text","text":"resumed"}\n', stderr: '' };
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'continue this' })]);
    await router.processInbound(store, fakeApi());
    assert.deepEqual(state.spawnCalls[0].argv, ['agy', '--resume', 'session-1', '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p', 'continue this']);
    await eventually(() => store.kvGet('session:cto') === 'session-2', 'session rotation');
    store.close();
    store = openStore(dbPath, identity);
    assert.equal(store.kvGet('session:cto'), 'session-2');
  } finally {
    router.close();
    store.close();
  }
});

test('hibernated agy sessions are adopted for matching roles and persisted to kv', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const hibernatedPath = join(dir, 'hibernated-sessions.json');
  await writeFile(hibernatedPath, JSON.stringify({ version: 1, entries: [
    { spaceId: 'space-1', roleId: 'cto', harness: 'agy', sessionId: 'hibernated-1' },
  ] }), { mode: 0o600 });
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const { deps, state } = fixture(dir);
  deps.hibernatedPath = hibernatedPath;
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'wake the session' })]);
    await router.processInbound(store, fakeApi());
    assert.deepEqual(state.spawnCalls[0].argv, ['agy', '--resume', 'hibernated-1', '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p', 'wake the session']);
    assert.equal(store.kvGet('session:cto'), 'hibernated-1');
  } finally {
    router.close();
    store.close();
  }
});

test('cloud-worker buffering wake and cancel callbacks control delivery exactly once', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('project-lead', group, 202);
  const { deps, state } = fixture(dir, { workerSshHost: 'owner@worker.example' });
  state.probeResult = false;
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 202, text: 'worker task' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(inboundStatus(dbPath, 1), 'buffered');
    assert.equal(state.spawnCalls.length, 0);
    const bufferedReplies = outbox(dbPath, 'sendMessage');
    assert.equal(bufferedReplies.length, 1);
    assert.equal(bufferedReplies[0].params.text, 'cloud-worker is asleep — message buffered');
    const buttons = bufferedReplies[0].params.reply_markup.inline_keyboard[0];
    assert.equal(buttons[0].text, '⚡ Wake cloud-worker & send');
    assert.equal(buttons[0].style, 'success');
    assert.equal(buttons[1].text, 'Cancel');
    assert.equal(buttons[1].style, 'danger');
    assert.match(buttons[0].callback_data, /^w:[0-9a-f]{24}$/);
    assert.match(buttons[1].callback_data, /^c:[0-9a-f]{24}$/);

    store.ingest([callback(2, buttons[0].callback_data, { thread: 202 })]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.wakeCalls, 1);
    assert.equal(inboundStatus(dbPath, 1), 'wake-pending');
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'wake requested — delivering when reachable'));

    const promptsWhileAsleep = outbox(dbPath, 'sendMessage')
      .filter(row => row.params.text === 'cloud-worker is asleep — message buffered').length;
    await router.processInbound(store, fakeApi());
    assert.equal(inboundStatus(dbPath, 1), 'wake-pending');
    assert.equal(outbox(dbPath, 'sendMessage')
      .filter(row => row.params.text === 'cloud-worker is asleep — message buffered').length, promptsWhileAsleep);
    assert.equal(state.spawnCalls.length, 0);

    state.probeResult = true;
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 1);
    assert.ok(state.spawnCalls[0].argv.at(-1).includes('worker task'));
    await eventually(() => inboundStatus(dbPath, 1) === 'done', 'buffered delivery');

    state.probeResult = false;
    store.ingest([message(3, { thread: 202, text: 'cancel this' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(inboundStatus(dbPath, 3), 'buffered');
    const cancelButton = outbox(dbPath, 'sendMessage')
      .map(row => row.params.reply_markup?.inline_keyboard?.[0]?.[1])
      .filter(Boolean).at(-1);
    store.ingest([callback(4, cancelButton.callback_data, { thread: 202 })]);
    await router.processInbound(store, fakeApi());
    assert.equal(inboundStatus(dbPath, 3), 'done');
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'cancelled — buffered message dropped'));
    state.probeResult = true;
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 1);
  } finally {
    router.close();
    store.close();
  }
});

test('new clears the stored session so the next turn starts fresh', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  store.kvSet('session:cto', 'old-session');
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 101, text: '/new' }),
      message(2, { thread: 101, text: 'fresh start' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(store.kvGet('session:cto'), null);
    assert.equal(state.spawnCalls.length, 1);
    assert.equal(state.spawnCalls[0].argv.includes('--resume'), false);
    assert.deepEqual(state.spawnCalls[0].argv, ['agy', '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p', 'You are CTO.\n\nOwner message:\nfresh start']);
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'New context. Old history is kept.'));
  } finally {
    router.close();
    store.close();
  }
});

test('stop aborts an active turn and reports when no turn is active', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const spawnCalls = [];
  const { deps } = fixture(dir, {
    spawnImpl: (argv, options) => {
      spawnCalls.push({ argv, options });
      return new Promise(resolve => {
        options.signal.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr: '' }), { once: true });
      });
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'long running' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(router.activeTurns().length, 1);
    store.ingest([message(2, { thread: 101, text: '/stop' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(spawnCalls[0].options.signal.aborted, true);
    await eventually(() => router.activeTurns().length === 0, 'turn completion');
    const stoppedReplies = outbox(dbPath, 'sendMessage').filter(row => row.params.text === 'turn stopped');
    assert.equal(stoppedReplies.length, 1);
    store.ingest([message(3, { thread: 101, text: '/stop' })]);
    await router.processInbound(store, fakeApi());
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'no active turn'));
  } finally {
    router.close();
    store.close();
  }
});

test('nonzero execution replies do not leak raw stdout or stderr', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const { deps } = fixture(dir, {
    spawnImpl: async () => ({ code: 7, stdout: 'raw-stdout-secret', stderr: 'raw-stderr-secret' }),
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'fail' })]);
    await router.processInbound(store, fakeApi());
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text?.includes('execution failed: error_code=exit_nonzero exit_code 7')), 'failure reply');
    const rendered = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.equal(rendered.includes('raw-stdout-secret'), false);
    assert.equal(rendered.includes('raw-stderr-secret'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('a busy role leaves the next inbound row pending without duplicate execution', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const spawnCalls = [];
  const { deps } = fixture(dir, {
    spawnImpl: argv => {
      spawnCalls.push(argv);
      return gate.then(() => ({ code: 0, stdout: '{"type":"text","text":"finished"}\n', stderr: '' }));
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 101, text: 'first' }),
      message(2, { thread: 101, text: 'second' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(spawnCalls.length, 1);
    assert.equal(inboundStatus(dbPath, 1), 'done');
    assert.equal(inboundStatus(dbPath, 2), 'pending');
    release();
    await eventually(() => router.activeTurns().length === 0, 'first turn completion');
    await eventually(() => spawnCalls.length === 2, 'queued turn starts after the active turn');
    await eventually(() => inboundStatus(dbPath, 2) === 'done', 'queued inbound completion');
  } finally {
    router.close();
    store.close();
  }
});

test('status reports queue counts and a defensive control-room snapshot', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { text: '/status' })]);
    await router.processInbound(store, fakeApi());
    let text = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(text, /pending inbound: 1/);
    assert.match(text, /control room snapshot unavailable/);
    state.snapshot = {
      running: [
        { task_id: 'T-1', checkpoint: { text: 'implementing router', phase: 'working', source: 'worker', updatedAt: '2026-01-01T00:00:00Z' } },
        { task_id: 'T-2', checkpoint: { text: 'reviewing candidate', phase: 'working', source: 'worker', updatedAt: '2026-01-01T00:01:00Z' } },
        { task_id: 'T-3' },
      ],
      needsYouCount: 3,
      slots: [{ id: 'slot-a' }],
      secret: 'hidden',
    };
    store.ingest([message(2, { text: '/status' })]);
    await router.processInbound(store, fakeApi());
    text = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(text, /control room: 3 running, needs-you 3, slots 1/);
    assert.match(text, /active checkpoints/);
    assert.match(text, /T-1 \[working\]: implementing router/);
    assert.match(text, /T-2 \[working\]: reviewing candidate/);
    assert.ok(text.includes('<blockquote expandable>active checkpoints'));
    assert.equal(text.includes('hidden'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('attachments are saved under the role inbox with sanitized names and private modes', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const content = Buffer.from('attachment-content');
  const { deps, state } = fixture(dir, {
    downloadFileImpl: async (_api, fileId) => {
      state.downloads.push(fileId);
      return content;
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(55, {
      thread: 101,
      text: null,
      caption: 'please inspect',
      extra: { document: { file_id: 'document-file', file_name: '../../etc/passwd', file_size: content.length, mime_type: 'text/plain' } },
    })]);
    await router.processInbound(store, fakeApi());
    assert.deepEqual(state.downloads, ['document-file']);
    const files = await readdir(join(dir, 'inbox', 'cto'));
    assert.equal(files.length, 1);
    assert.ok(files[0].startsWith('55-'));
    assert.equal(files[0].includes('..'), false);
    assert.equal(files[0].includes('/'), false);
    assert.match(files[0], /^[A-Za-z0-9._-]+$/);
    const filePath = join(dir, 'inbox', 'cto', files[0]);
    assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.deepEqual(await readFile(filePath), content);
    assert.equal(state.spawnCalls.length, 1);
    assert.ok(state.spawnCalls[0].argv.at(-1).includes('please inspect'));
  } finally {
    router.close();
    store.close();
  }
});

test('empty whitespace unknown and unbound messages degrade without crashes or spawns', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 999, text: '' }),
      message(2, { thread: 999, text: '   \n  ' }),
      message(3, { thread: 999, text: '/bogus' }),
      message(4, { thread: 999, text: 'hello nobody' }),
    ]);
    await router.processInbound(store, fakeApi());
    for (const updateId of [1, 2, 3, 4]) assert.equal(inboundStatus(dbPath, updateId), 'done');
    assert.equal(state.spawnCalls.length, 0);
    const replies = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(replies, /valid commands/i);
    assert.match(replies, /no role bound to this topic/);
  } finally {
    router.close();
    store.close();
  }
});

test('unknown and expired callback tokens are single-use safe no-ops', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps } = fixture(dir);
  const router = createRouter(deps);
  const expiredToken = 'abcdef0123456789abcdef01';
  store.putCallbackToken(expiredToken, JSON.stringify({ kind: 'cancel', update: 99 }), 1);
  try {
    store.ingest([
      callback(1, 'w:000000000000000000000000', { thread: 202 }),
      callback(2, `w:${expiredToken}`, { thread: 202 }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(outbox(dbPath, 'answerCallbackQuery').length, 2);
    assert.equal(outbox(dbPath, 'sendMessage').length, 0);
    assert.equal(inboundStatus(dbPath, 1), 'done');
    assert.equal(inboundStatus(dbPath, 2), 'done');
  } finally {
    router.close();
    store.close();
  }
});

test('repeated processing is idempotent and malformed inbound payloads are skipped', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const writable = new DatabaseSync(dbPath);
  writable.prepare("INSERT INTO inbound_queue(update_id,payload,status) VALUES(2,'not-json','pending')").run();
  writable.close();
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([message(3, { thread: 101, text: 'run once' })]);
    await router.processInbound(store, fakeApi());
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 1);
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text === 'done'), 'single turn reply');
    assert.equal(outbox(dbPath, 'sendMessage').filter(row => row.params.text === 'done').length, 1);
    assert.equal(inboundStatus(dbPath, 2), 'pending');
    assert.equal(inboundStatus(dbPath, 3), 'done');
  } finally {
    router.close();
    store.close();
  }
});


test('real agy stream-json drives argv session rotation and honest session metadata', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const stdout = [
    JSON.stringify({ event: 'init', conversation_id: 'conversation-1', init: { cwd: '/workspace', model: 'gemini-worker', tools: [] } }),
    JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-1', step_type: 'agent_response', text_delta: 'partial', usage: { input_tokens: 1, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 3 } } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-1', status: 'SUCCESS', response: 'final', usage: { input_tokens: 4, output_tokens: 5, total_tokens: 9 } } }),
  ].join('\n');
  const { deps, state } = fixture(dir, {
    spawnImpl: async argv => {
      state.spawnCalls.push({ argv, options: undefined });
      return { code: 0, stdout, stderr: '' };
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'use real schema' })]);
    await router.processInbound(store, fakeApi());
    assert.deepEqual(state.spawnCalls[0].argv.slice(0, 5), ['agy', '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p']);
    await eventually(() => store.kvGet('session:cto') === 'conversation-1', 'real session capture');
    const meta = store.kvGet('session-meta:cto');
    assert.equal(meta.model, 'gemini-worker');
    assert.deepEqual(meta.usage, { input_tokens: 4, output_tokens: 5, total_tokens: 9 });
    assert.equal(typeof meta.updatedAt, 'string');
  } finally {
    router.close();
    store.close();
  }
});

test('cloud-worker execution uses fail-closed quoted ssh transport and no local worker cwd', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('darkfactory', group, 202);
  const { deps, state } = fixture(dir, { workerSshHost: 'owner@worker.example' });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 202, text: 'remote work' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 1);
    const call = state.spawnCalls[0];
    assert.deepEqual(call.argv.slice(0, 5), ['ssh', '-o', 'BatchMode=yes', '-T', 'owner@worker.example']);
    assert.equal(call.options.cwd, undefined);
    assert.equal(call.argv[5].startsWith(`cd '/workspace/darkfactory' && exec 'agy' `), true);
    assert.ok(call.argv[5].includes(`'--output-format' 'stream-json'`));
    assert.equal(call.argv[5].includes(';'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('cloud-worker without ssh transport fails closed with an actionable owner reply', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('darkfactory', group, 202);
  const { deps, state } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 202, text: 'remote work' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 0);
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text?.includes('error_code=worker_transport_unconfigured')), 'transport failure');
    const text = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.ok(text.includes('TELEGRAM_WORKER_SSH_HOST'));
  } finally {
    router.close();
    store.close();
  }
});

test('quote context is appended to normal text and voice transcripts but not commands', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const transcripts = ['voice transcript'];
  const { deps, state } = fixture(dir, {
    fetchImpl: async () => ({ status: 200, ok: true, json: async () => ({ text: transcripts.shift() }) }),
  });
  const router = createRouter(deps);
  try {
    const quoted = message(1, {
      thread: 101,
      text: 'answer this',
      extra: {
        quote: { text: 'selected quote' },
        reply_to_message: { text: 'fallback full message' },
      },
    });
    const voice = voiceMessage(2, { thread: 101 });
    voice.message.reply_to_message = { text: 'voice\ncontext' };
    store.ingest([quoted, voice, message(3, { thread: 101, text: '/status' })]);
    await router.processInbound(store, fakeApi());
    await eventually(() => state.spawnCalls.length === 2, 'two executions');
    assert.ok(state.spawnCalls[0].argv.at(-1).includes('answer this\n\n(reply quoting: «selected quote»)'));
    assert.equal(state.spawnCalls[0].argv.at(-1).includes('fallback full message'), false);
    assert.ok(state.spawnCalls[1].argv.at(-1).includes('voice transcript\n\n(reply to message: «voice context»)'));
    const status = outbox(dbPath, 'sendMessage').map(row => row.params.text ?? '').join('\n');
    assert.equal(status.includes('reply quoting'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('compact reports empty sessions queues behind active turns and resumes with live compaction', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const calls = [];
  const { deps } = fixture(dir, {
    spawnImpl: argv => {
      calls.push(argv);
      if (calls.length === 1) {
        return gate.then(() => ({ code: 0, stdout: '{"event":"init","conversation_id":"compact-session","init":{}}\n{"event":"result","result":{"conversation_id":"compact-session","status":"SUCCESS","response":"first done"}}\n', stderr: '' }));
      }
      return Promise.resolve({ code: 0, stdout: '{"event":"result","result":{"conversation_id":"compact-session","status":"SUCCESS","response":"","compacted":true}}\n', stderr: '' });
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: '/compact tidy up' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(calls.length, 0);
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'nothing to compact — no conversation has started'));

    store.ingest([
      message(2, { thread: 101, text: 'long first turn' }),
      message(3, { thread: 101, text: '/compact keep decisions' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(calls.length, 1);
    assert.equal(inboundStatus(dbPath, 3), 'pending');
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'compaction queued — current turn will finish first'));
    release();
    await eventually(() => router.activeTurns().length === 0, 'first turn completion');
    await router.processInbound(store, fakeApi());
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ['agy', '-p', '/compact keep decisions', '--conversation', 'compact-session', '--output-format', 'stream-json']);
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text === 'context compacted'), 'compaction report');
  } finally {
    router.close();
    store.close();
  }
});

test('new aborts the active turn archives the session and drops only queued same-topic noncommands', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  store.kvSet('session:cto', 'old-session');
  const spawnCalls = [];
  const { deps } = fixture(dir, {
    spawnImpl: (argv, options) => {
      spawnCalls.push({ argv, options });
      return new Promise(resolve => {
        options.signal.addEventListener('abort', () => resolve({ code: null, stdout: '', stderr: '' }), { once: true });
      });
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 101, text: 'long running' }),
      message(2, { thread: 101, text: 'first queued\nquestion' }),
      message(3, { thread: 101, text: null, caption: '', extra: { document: { file_id: 'doc', file_size: 10, file_name: 'a.txt' } } }),
      message(4, { thread: 101, text: '/new' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(spawnCalls[0].options.signal.aborted, true);
    assert.equal(inboundStatus(dbPath, 2), 'done');
    assert.equal(inboundStatus(dbPath, 3), 'done');
    assert.equal(store.kvGet('session:cto'), null);
    const archive = store.kvGet('session-archive:cto');
    assert.ok(Array.isArray(archive));
    assert.ok(archive.some(entry => entry === 'old-session' || entry?.sessionId === 'old-session'));
    await eventually(() => router.activeTurns().length === 0, 'stopped turn completion');
    const reply = outbox(dbPath, 'sendMessage').map(row => row.params.text).find(text => text?.startsWith('New context. Old history is kept.'));
    assert.ok(reply.includes('The request in progress was stopped.'));
    assert.ok(reply.includes('Dropped without an answer (2):'));
    assert.ok(reply.includes('«first queued question»'));
    assert.ok(reply.includes('«[attachment]»'));
    assert.equal(reply.includes('/new'), false);
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'turn stopped'));
  } finally {
    router.close();
    store.close();
  }
});

test('live typing progress stop button is owner-verified single-use and queued rows survive stop', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  let aborts = 0;
  const spawnCalls = [];
  const { deps } = fixture(dir, {
    typingIntervalMs: 100,
    spawnImpl: (argv, options) => {
      spawnCalls.push(argv);
      if (spawnCalls.length > 1) return Promise.resolve({ code: 0, stdout: '{"type":"text","text":"follow-up done"}\n', stderr: '' });
      return new Promise(resolve => {
        options.signal.addEventListener('abort', () => {
          aborts += 1;
          resolve({ code: null, stdout: '', stderr: '' });
        }, { once: true });
      });
    },
  });
  const router = createRouter(deps);
  const api = fakeApi();
  try {
    store.ingest([
      message(1, { thread: 101, text: 'long running' }),
      message(2, { thread: 101, text: 'queued follow-up' }),
    ]);
    await router.processInbound(store, api);
    assert.equal(router.activeTurns().length, 1);
    assert.equal(inboundStatus(dbPath, 2), 'pending');
    assert.equal(api.calls[0].method, 'sendChatAction');
    assert.equal(api.calls[0].params.action, 'typing');
    const progress = api.calls.find(call => call.method === 'sendMessage' && call.params.text === '⏳ Working…');
    assert.ok(progress);
    const button = progress.params.reply_markup.inline_keyboard[0][0];
    assert.equal(button.style, 'danger');
    assert.match(button.callback_data, /^s:[0-9a-f]{24}$/);
    await delay(230);
    assert.ok(api.calls.filter(call => call.method === 'sendChatAction').length >= 2);

    store.ingest([callback(3, button.callback_data, { thread: 101, fromId: owner + 1 })]);
    await router.processInbound(store, api);
    assert.equal(aborts, 0);
    store.ingest([callback(4, button.callback_data, { thread: 101 })]);
    await router.processInbound(store, api);
    assert.equal(aborts, 1);
    await eventually(() => spawnCalls.length === 2, 'queued follow-up executes after stop');
    assert.ok(spawnCalls[1].at(-1).includes('queued follow-up'));
    const edit = api.calls.find(call => call.method === 'editMessageText');
    assert.equal(edit.params.text, '■ Stopped');
    assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [] });

    store.ingest([callback(5, button.callback_data, { thread: 101 })]);
    await router.processInbound(store, api);
    await delay(10);
    assert.equal(aborts, 1);
    assert.equal(api.calls.filter(call => call.method === 'editMessageText' && call.params.text === '■ Stopped').length, 1);
  } finally {
    router.close();
    store.close();
  }
});

test('actionable failures distinguish ssh connectivity missing agy and generic exits without leaks', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  store.bindTopic('darkfactory', group, 202);
  const outcomes = [
    Object.assign(new Error('spawn agy ENOENT'), { code: 'ENOENT' }),
    { code: 255, stdout: '', stderr: 'ssh stderr secret' },
    { code: 7, stdout: 'stdout secret', stderr: 'stderr secret' },
  ];
  const { deps } = fixture(dir, {
    workerSshHost: 'owner@worker.example',
    spawnImpl: async () => {
      const outcome = outcomes.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'missing agy' })]);
    await router.processInbound(store, fakeApi());
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text?.includes('error_code=spawn_enoent')), 'enoent failure');
    store.ingest([message(2, { thread: 202, text: 'ssh failure' })]);
    await router.processInbound(store, fakeApi());
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text?.includes('exit_code 255')), 'ssh failure');
    store.ingest([message(3, { thread: 101, text: 'generic failure' })]);
    await router.processInbound(store, fakeApi());
    await eventually(() => outbox(dbPath, 'sendMessage').some(row => row.params.text?.includes('exit_code 7')), 'generic failure');
    const replies = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.ok(replies.includes('verify the agy installation'));
    assert.ok(replies.includes('worker ssh connectivity'));
    assert.ok(replies.includes('inspect bridge/service logs'));
    assert.equal(replies.includes('stdout secret'), false);
    assert.equal(replies.includes('stderr secret'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('status includes concise route role model context memory and finops lines with N/A degradation', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  store.kvSet('session:cto', 'session-1');
  store.kvSet('session-meta:cto', { model: 'gemini-worker', usage: { total_tokens: 15 }, updatedAt: '2026-01-01T00:00:00Z' });
  const { deps, state } = fixture(dir);
  state.snapshot = {
    fleetTelemetry: { hosts: [{ host: 'cloud-hub', memPct: 63 }] },
    finops: { totals: { spentTodayCostEur: 1.5, spentMonthCostEur: 12, projectedMonthCostEur: 20, currency: 'EUR' } },
  };
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: '/status' })]);
    await router.processInbound(store, fakeApi());
    const text = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(text, /topic route: cto/);
    assert.match(text, /role: cto/);
    assert.match(text, /active model: gemini-worker/);
    assert.match(text, /context: N\/A/);
    assert.match(text, /memory: 63%/);
    assert.match(text, /cost today: 1\.5 EUR/);
    assert.match(text, /cost month: 12 EUR \(projected 20 EUR\)/);
    assert.match(text, /pending inbound: 0/);

    store.ingest([message(2, { text: '/status' })]);
    state.snapshot = null;
    await router.processInbound(store, fakeApi());
    const degraded = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.match(degraded, /topic route: N\/A/);
    assert.match(degraded, /memory: N\/A/);
    assert.match(degraded, /cost today: N\/A/);
  } finally {
    router.close();
    store.close();
  }
});

test('roles example defines isolated cloud-worker project leads and no generic project lead coverage', async t => {
  const loader = rolesLoader({ DF_WORKER_HOME: '/worker-home', DF_HUB_HOME: '/hub-home' });
  const registry = await loader(join(process.cwd(), 'config', 'roles.example.json'));
  const byId = new Map(registry.roles.map(role => [role.id, role]));
  for (const [id, suffix] of [
    ['darkfactory', '/worker-home/projects/darkfactory'],
    ['autoresearcher', '/worker-home/projects/autoresearcher'],
    ['music-restoration', '/worker-home/projects/music-restoration'],
    ['armwrestling', '/worker-home/projects/armwrestling-world-model'],
  ]) {
    assert.ok(byId.has(id), id);
    assert.equal(byId.get(id).machine, 'cloud-worker');
    assert.equal(byId.get(id).folder, suffix);
  }
  assert.equal(byId.has('project-lead'), false);
  for (const id of ['cto', 'optimization-lead', 'generator', 'tracker', 'grader']) assert.ok(byId.has(id), id);
});

test('missing or unreadable role registries degrade to a configured-role notice', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 101);
  const { deps, state } = fixture(dir, { loadRolesImpl: async () => null });
  const router = createRouter(deps);
  try {
    store.ingest([message(1, { thread: 101, text: 'hello' })]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 0);
    assert.equal(inboundStatus(dbPath, 1), 'done');
    assert.ok(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'role is not configured in roles.json'));
  } finally {
    router.close();
    store.close();
  }
});

test('setup-created darkfactory and optimization topics route to their configured roles', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps, state } = fixture(dir, { workerSshHost: 'owner@worker.example' });
  const router = createRouter(deps);
  const api = fakeApi({ topicIds: {
    '#Needs-You': 501,
    '#CTO': 502,
    '#Darkfactory': 503,
    '#Optimization': 504,
    '#Generator': 505,
  } });
  try {
    store.ingest([message(1, { text: '/setup' })]);
    await router.processInbound(store, api);
    await drainOutbox(store, api);
    await router.processInbound(store, api);
    state.probeResult = false;
    store.ingest([
      message(2, { thread: 503, text: 'darkfactory task' }),
      message(3, { thread: 504, text: 'optimization task' }),
      message(4, { thread: 502, text: 'cto task' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(inboundStatus(dbPath, 2), 'buffered');
    assert.equal(inboundStatus(dbPath, 3), 'buffered');
    const notices = outbox(dbPath, 'sendMessage').map(row => row.params.text).join('\n');
    assert.equal(notices.includes('role is not configured'), false);
    assert.equal(state.spawnCalls.length, 1);
    assert.ok(state.spawnCalls[0].argv.at(-1).includes('cto task'));
    state.probeResult = true;
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 3);
    assert.ok(state.spawnCalls.some(call => call.argv.at(-1).includes('darkfactory task')));
    assert.ok(state.spawnCalls.some(call => call.argv.at(-1).includes('optimization task')));
  } finally {
    router.close();
    store.close();
  }
});

test('rolesLoader resolves hub home markers without configured env overrides', async t => {
  const dir = await tempdir(t);
  const rolesPath = join(dir, 'roles.json');
  await writeFile(rolesPath, JSON.stringify({ schemaVersion: 1, roles: [
    { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-hub',
      folder: '__DF_HUB_HOME__/darkfactory-hub', prompt: 'You are CTO.', hibernateAfterMin: null },
  ] }));
  const loader = rolesLoader({});
  const registry = await loader(rolesPath);
  assert.equal(registry.roles.length, 1);
  assert.equal(registry.roles[0].id, 'cto');
  assert.ok(registry.roles[0].folder.endsWith('/darkfactory-hub'));
  assert.equal(registry.roles[0].folder.includes('__DF_'), false);
  const missing = await loader(join(dir, 'missing.json'));
  assert.deepEqual(missing, { schemaVersion: 1, roles: [] });
});

test('store extensions round trip kv null values topics callback tokens and sent topic results', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  try {
    assert.equal(store.kvGet('missing'), undefined);
    store.kvSet('nullable', null);
    assert.equal(store.kvGet('nullable'), null);
    store.kvSet('nullable', 'value');
    assert.equal(store.kvGet('nullable'), 'value');
    store.bindTopic('cto', group, 101);
    store.bindTopic('cto', group, 102);
    assert.equal(store.topicForThread(group, 102), 'cto');
    assert.deepEqual(store.routesForChat(group), [{ route: 'cto', message_thread_id: 102 }]);
    store.enqueue('topic:create:-10067890:cto', 'createForumTopic', { chat_id: group, name: '#CTO' });
    const api = fakeApi({ topicIds: { '#CTO': 102 } });
    await drainOutbox(store, api);
    assert.deepEqual(store.sentTopicCreations(), [{ jobKey: 'local:topic:create:-10067890:cto', chatId: group, threadId: 102 }]);
    store.putCallbackToken('0123456789abcdef01234567', '{"kind":"wake","update":1}', Date.now() + 1000);
    assert.equal(store.takeCallbackToken('0123456789abcdef01234567'), '{"kind":"wake","update":1}');
    assert.equal(store.takeCallbackToken('0123456789abcdef01234567'), null);
  } finally {
    store.close();
  }
});

test('long compact transcript blocks split without becoming expandable quotes', async () => {
  const chunks = renderChunks([{ kind: 'transcript', text: 'x'.repeat(4100) }]);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 3900);
    assert.match(chunk, /^<blockquote>/);
    assert.equal(chunk.startsWith('<blockquote expandable>'), false);
    assert.match(chunk, /<\/blockquote>$/);
  }
});

test('config accepts validated optional router paths and urls and rejects malformed values', async t => {
  const dir = await tempdir(t);
  const base = {
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_OWNER_USER_ID: String(owner),
    TELEGRAM_GROUP_CHAT_ID: String(group),
  };
  const valid = loadConfig({ ...base,
    TELEGRAM_ROLES_JSON: join(dir, 'roles.json'),
    TELEGRAM_ASR_URL: 'http://127.0.0.1:44130/v1/audio/transcriptions',
    TELEGRAM_WORKER_PROBE_URL: 'https://worker.example.test/health',
    TELEGRAM_WORKER_SSH_HOST: 'owner@worker.example.com',
    TELEGRAM_WORKER_GCE_INSTANCE: 'worker-1',
    TELEGRAM_WORKER_GCE_ZONE: 'europe-west1-b',
    TELEGRAM_CONTROL_SNAPSHOT: join(dir, 'snapshot.json'),
    TELEGRAM_INBOX_DIR: join(dir, 'inbox'),
  });
  assert.equal(valid.TELEGRAM_ROLES_JSON, join(dir, 'roles.json'));
  assert.equal(valid.TELEGRAM_ASR_URL, 'http://127.0.0.1:44130/v1/audio/transcriptions');
  assert.equal(valid.TELEGRAM_WORKER_PROBE_URL, 'https://worker.example.test/health');
  assert.equal(valid.TELEGRAM_WORKER_SSH_HOST, 'owner@worker.example.com');
  assert.equal(valid.TELEGRAM_WORKER_GCE_INSTANCE, 'worker-1');
  assert.equal(valid.TELEGRAM_WORKER_GCE_ZONE, 'europe-west1-b');
  assert.equal(valid.TELEGRAM_CONTROL_SNAPSHOT, join(dir, 'snapshot.json'));
  assert.equal(valid.TELEGRAM_INBOX_DIR, join(dir, 'inbox'));
  for (const [key, value] of [
    ['TELEGRAM_ROLES_JSON', 'relative.json'],
    ['TELEGRAM_ASR_URL', 'http://example.com/asr'],
    ['TELEGRAM_WORKER_PROBE_URL', 'http://192.168.1.10/health'],
    ['TELEGRAM_WORKER_SSH_HOST', 'owner@worker;rm'],
    ['TELEGRAM_WORKER_SSH_HOST', 'owner@worker example'],
    ['TELEGRAM_WORKER_GCE_INSTANCE', 'bad;instance'],
    ['TELEGRAM_CONTROL_SNAPSHOT', 'snapshot.json'],
    ['TELEGRAM_INBOX_DIR', 'inbox'],
  ]) {
    assert.throws(() => loadConfig({ ...base, [key]: value }), error => error?.code === 'config_insecure_or_missing');
  }
});

test('TelegramApi download validates paths caps bytes and redacts transport failures', async () => {
  const calls = [];
  const api = new TelegramApi(token, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        status: 200,
        ok: true,
        headers: { get: name => name.toLowerCase() === 'content-length' ? '5' : null },
        body: (async function* body() { yield new Uint8Array([104, 101, 108, 108, 111]); }()),
      };
    },
    sleep: async () => {},
  });
  assert.deepEqual(await api.download('voice/file_1.ogg'), Buffer.from('hello'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  for (const bad of ['/leading.ogg', 'voice/../secret', 'voice/\u0000x']) {
    await assert.rejects(api.download(bad), /file path|invalid/i);
  }
  const failing = new TelegramApi(token, {
    fetchImpl: async () => { throw new Error(`network exposed ${token}`); },
    sleep: async () => {},
  });
  const failure = await failing.download('voice/file.ogg').then(() => null, error => error);
  assert.equal(failure?.code, 'telegram_unavailable');
  assert.equal(String(failure?.message).includes(token), false);
  const oversized = new TelegramApi(token, {
    fetchImpl: async () => ({
      status: 200,
      ok: true,
      headers: { get: name => name.toLowerCase() === 'content-length' ? String(25 * 1024 * 1024 + 1) : null },
      body: (async function* body() { yield new Uint8Array([1]); }()),
    }),
    sleep: async () => {},
  });
  await assert.rejects(oversized.download('voice/file.ogg'), error => error?.code === 'telegram_unavailable');
});

test('seeded numeric topics suppress duplicate setup creation and shared spaces keep lane-isolated sessions', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const routesFile = join(dir, 'telegram-topic-routes.json');
  await writeFile(routesFile, JSON.stringify({
    chat_id: group,
    topics: { Darkfactory: 11, Ideas: 2, 'LH Coach': 88 },
  }), { mode: 0o600 });
  const store = openStore(dbPath, identity);
  const multiSpaceRegistry = { schemaVersion: 1, roles: [
    { id: 'project-lead', label: 'Project Lead', tabName: 'Project Lead',
      spaces: ['Darkfactory', 'Autoresearcher', 'Hilbert', 'LH Coach', 'Personal Intel'],
      machine: 'cloud-hub', prompt: 'You are the shared project lead.', hibernateAfterMin: null },
  ] };
  const completions = [];
  const { deps, state } = fixture(dir, {
    topicRoutesPath: routesFile,
    loadRolesImpl: async () => multiSpaceRegistry,
    spawnImpl: argv => new Promise(resolve => {
      completions.push({ argv, resolve });
    }),
  });
  const router = createRouter(deps);
  const api = fakeApi({ topicIds: { '#Autoresearcher': 201, '#Hilbert': 202, '#Personal Intel': 203 } });
  try {
    store.ingest([message(1, { text: '/setup' })]);
    await router.processInbound(store, api);
    assert.equal(store.topicForThread(group, 11), 'darkfactory');
    assert.equal(store.topicForThread(group, 2), 'ideas');
    assert.equal(store.topicForThread(group, 88), 'lh-coach');
    const createdNames = outbox(dbPath, 'createForumTopic').map(row => row.params.name);
    assert.equal(createdNames.length, STANDARD_TOPICS.length - 3);
    for (const seeded of ['#Darkfactory', '#Ideas', '#LH Coach']) assert.equal(createdNames.includes(seeded), false);
    assert.ok(createdNames.includes('#Autoresearcher'));
    assert.ok(createdNames.includes('#Hilbert'));
    await drainOutbox(store, api);
    await router.processInbound(store, api);
    assert.equal(store.topicForThread(group, 201), 'autoresearcher');
    assert.equal(store.topicForThread(group, 202), 'hilbert');
    assert.equal(store.topicForThread(group, 203), 'personal-intel');

    store.ingest([
      message(2, { thread: 11, text: 'darkfactory lane task' }),
      message(3, { thread: 88, text: 'coach lane task' }),
      message(4, { thread: 202, text: 'hilbert lane task' }),
    ]);
    await router.processInbound(store, api);
    assert.equal(completions.length, 3);
    assert.deepEqual(router.activeTurns().map(turn => turn.roleId).sort(), ['darkfactory', 'hilbert', 'lh-coach']);
    assert.ok(completions[0].argv.at(-1).includes('darkfactory lane task'));
    assert.ok(completions[1].argv.at(-1).includes('coach lane task'));
    assert.ok(completions[2].argv.at(-1).includes('hilbert lane task'));
    completions[0].resolve({ code: 0, stdout: '{"type":"session","id":"lane-session-darkfactory"}\n{"type":"text","text":"dark done"}\n', stderr: '' });
    completions[1].resolve({ code: 0, stdout: '{"type":"session","id":"lane-session-coach"}\n{"type":"text","text":"coach done"}\n', stderr: '' });
    completions[2].resolve({ code: 0, stdout: '{"type":"session","id":"lane-session-hilbert"}\n{"type":"text","text":"hilbert done"}\n', stderr: '' });
    await eventually(() => store.kvGet('session:darkfactory') === 'lane-session-darkfactory'
      && store.kvGet('session:lh-coach') === 'lane-session-coach'
      && store.kvGet('session:hilbert') === 'lane-session-hilbert', 'lane session persistence');
    assert.equal(store.kvGet('session:project-lead'), undefined);
    assert.equal(store.kvGet('session-meta:darkfactory') !== undefined, true);
    assert.equal(store.kvGet('session-meta:lh-coach') !== undefined, true);
  } finally {
    for (const completion of completions.splice(0)) {
      completion.resolve({ code: null, stdout: '', stderr: '', signal: 'SIGTERM' });
    }
    router.close();
    store.close();
  }
});

test('unbound topic guidance is quiet once per topic per twenty-four hours', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  let clock = 1_700_000_000_000;
  const { deps, state } = fixture(dir, { now: () => clock });
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 999, text: 'first unbound message' }),
      message(2, { thread: 999, text: 'immediate repeat' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 0);
    let hints = outbox(dbPath, 'sendMessage');
    assert.equal(hints.length, 1);
    assert.equal(hints[0].params.disable_notification, true);
    assert.match(hints[0].params.text, /no role bound to this topic/);
    assert.match(hints[0].params.text, /\/setup/);
    assert.match(hints[0].params.text, /\/topic add &lt;role&gt;/);
    const key = `unbound-hint:${group}:999`;
    assert.equal(store.kvGet(key), clock + 24 * 60 * 60 * 1000);

    clock += 24 * 60 * 60 * 1000;
    store.ingest([message(3, { thread: 999, text: 'after expiry boundary' })]);
    await router.processInbound(store, fakeApi());
    hints = outbox(dbPath, 'sendMessage');
    assert.equal(hints.length, 2);
    assert.equal(hints[1].params.disable_notification, true);
    assert.equal(store.kvGet(key), clock + 24 * 60 * 60 * 1000);
  } finally {
    router.close();
    store.close();
  }
});

test('topic command usage lists valid role ids without echoing hostile input', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  const { deps } = fixture(dir);
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { text: '/topic' }),
      message(2, { text: '/topic nonsense' }),
      message(3, { text: '/topic add missing-role' }),
      message(4, { text: '/topic add ../x' }),
    ]);
    await router.processInbound(store, fakeApi());
    const replies = outbox(dbPath, 'sendMessage').map(row => row.params.text);
    assert.equal(replies.length, 4);
    for (const reply of replies) {
      assert.match(reply, /usage: \/topic add &lt;role-id&gt;/i);
      assert.match(reply, /available roles:/i);
      assert.ok(reply.includes('project-lead'));
      assert.ok(reply.includes('optimization-lead'));
    }
    const joined = replies.join('\n');
    assert.equal(joined.includes('../x'), false);
    assert.equal(joined.includes('missing-role'), false);
    assert.equal(outbox(dbPath, 'createForumTopic').length, 0);
  } finally {
    router.close();
    store.close();
  }
});

test('config and router validate the optional Hilbert bot username', async t => {
  const dir = await tempdir(t);
  const base = {
    TELEGRAM_BOT_TOKEN: token,
    TELEGRAM_OWNER_USER_ID: String(owner),
    TELEGRAM_GROUP_CHAT_ID: String(group),
  };
  assert.equal(loadConfig({ ...base, DF_HILBERT_BOT_USERNAME: 'hilbert_bot' }).DF_HILBERT_BOT_USERNAME, 'hilbert_bot');
  assert.equal(loadConfig(base).DF_HILBERT_BOT_USERNAME, undefined);
  for (const value of ['@hilbert_bot', 'Hilbert_bot', 'hilbert bot', 'hb', 'hilbert', 'hilbert-bot', 'hilbert_bot ', '1abc_bot', '_abc_bot']) {
    assert.throws(() => loadConfig({ ...base, DF_HILBERT_BOT_USERNAME: value }), error => error?.code === 'config_insecure_or_missing');
  }
  const { deps } = fixture(dir);
  assert.throws(() => createRouter({ ...deps, hilbertBotUsername: '@hilbert_bot' }), TypeError);
  assert.throws(() => createRouter({ ...deps, hilbertBotUsername: 'Hilbert_bot' }), TypeError);
});

test('Hilbert mention guard ignores group pings before all routing side effects', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  let intakeCalls = 0;
  const { deps, state } = fixture(dir, {
    hilbertBotUsername: 'hilbert_bot',
    inboxIntake: {
      isIntakeRoute: () => true,
      handleMessage: async () => {
        intakeCalls += 1;
        return 'handled';
      },
    },
  });
  const router = createRouter(deps);
  const api = { calls: [], call: async (method, params) => {
    api.calls.push({ method, params });
    return { message_id: 1 };
  } };
  try {
    store.ingest([
      message(1, { thread: 101, text: '@Hilbert_Bot please answer' }),
      message(2, {
        thread: 101,
        text: null,
        caption: '@hilbert_bot inspect this',
        extra: {
          caption_entities: [{ type: 'mention', offset: 0, length: 12 }],
          document: { file_id: 'guarded-document', file_size: 10, file_name: 'a.txt', mime_type: 'text/plain' },
        },
      }),
      message(3, {
        thread: 101,
        text: 'please inspect this',
        extra: { entities: [{ type: 'text_mention', offset: 0, length: 6, user: { id: 777, username: 'Hilbert_Bot' } }] },
      }),
      message(4, {
        thread: 101,
        text: 'owner follow-up',
        extra: { reply_to_message: { message_id: 50, from: { id: 777, username: 'HILBERT_BOT' }, text: 'bot output' } },
      }),
    ]);
    await router.processInbound(store, api);
    for (const updateId of [1, 2, 3, 4]) assert.equal(inboundStatus(dbPath, updateId), 'done');
    assert.equal(state.spawnCalls.length, 0);
    assert.equal(state.downloads.length, 0);
    assert.equal(intakeCalls, 0);
    assert.equal(api.calls.length, 0);
    assert.equal(outbox(dbPath, 'sendMessage').length, 0);
    assert.equal(rows(dbPath, 'SELECT * FROM knowledge_inbox').length, 0);
    assert.equal(router.activeTurns().length, 0);
  } finally {
    router.close();
    store.close();
  }
});

test('Hilbert guard token negatives private messages disabled and nonmatching configuration still route normally', async t => {
  for (const scenario of ['token-negative', 'private', 'disabled', 'nonmatching']) {
    const dir = await tempdir(t);
    const dbPath = join(dir, `${scenario}.db`);
    const store = openStore(dbPath, identity);
    store.bindTopic('cto', group, 101);
    const overrides = scenario === 'disabled' ? {} : { hilbertBotUsername: scenario === 'nonmatching' ? 'other_bot' : 'hilbert_bot' };
    const { deps, state } = fixture(dir, overrides);
    const router = createRouter(deps);
    try {
      const update = scenario === 'private'
        ? message(1, { chatId: owner, type: 'private', text: '@hilbert_bot hello' })
        : scenario === 'token-negative'
          ? message(1, { thread: 101, text: 'x@hilbert_bot и тест@hilbert_bot are only textual context' })
          : message(1, { thread: 101, text: '@hilbert_bot hello' });
      store.ingest([update]);
      await router.processInbound(store, fakeApi());
      if (scenario === 'private') {
        assert.equal(state.spawnCalls.length, 0);
        assert.equal(outbox(dbPath, 'sendMessage').some(row => /no role bound/.test(row.params.text)), true);
      } else {
        assert.equal(state.spawnCalls.length, 1);
        assert.equal(inboundStatus(dbPath, 1), 'done');
      }
    } finally {
      router.close();
      store.close();
    }
  }
});

test('space resolution uses the first configured role and exact role ids keep separate lanes', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('optimization', group, 504);
  store.bindTopic('tracker', group, 505);
  const { deps, state } = fixture(dir, {
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'optimization-lead', label: 'Optimization Lead', tabName: 'Optimization', spaces: ['Optimization', 'MO Tracker'], machine: 'cloud-hub', prompt: 'Lead prompt.', hibernateAfterMin: null },
      { id: 'tracker', label: 'Tracker', tabName: 'Tracker', spaces: ['Optimization', 'MO Tracker'], machine: 'cloud-hub', prompt: 'Tracker prompt.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      state.spawnCalls.push({ argv });
      const lane = argv.at(-1).includes('Lead prompt.') ? 'lead' : 'tracker';
      return { code: 0, stdout: `{"type":"session","id":"shared-space-${lane}"}\n{"type":"text","text":"done"}\n`, stderr: '' };
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 504, text: 'optimization lane task' }),
      message(2, { thread: 505, text: 'tracker lane task' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 2);
    assert.ok(state.spawnCalls[0].argv.at(-1).includes('Lead prompt.'));
    assert.ok(state.spawnCalls[1].argv.at(-1).includes('Tracker prompt.'));
    await eventually(() => store.kvGet('session:optimization') === 'shared-space-lead'
      && store.kvGet('session:tracker') === 'shared-space-tracker', 'shared-space lane sessions');
    assert.equal(outbox(dbPath, 'sendMessage').some(row => row.params.text === 'role is not configured in roles.json'), false);
  } finally {
    router.close();
    store.close();
  }
});

test('lane resolution treats LH coach and Hilbert project aliases as distinct lane bindings', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('lh-coach', group, 88);
  store.bindTopic('hilbert', group, 202);
  let spawned = 0;
  const { deps, state } = fixture(dir, {
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'lh-interview-coach', label: 'LH Coach', tabName: 'LH Coach', spaces: ['LH Interview Coach'], machine: 'cloud-hub', prompt: 'Coach lane.', hibernateAfterMin: null },
      { id: 'hilbert-helper', label: 'Hilbert Helper', tabName: 'Hilbert', spaces: ['Iva Bot'], machine: 'cloud-hub', prompt: 'Hilbert lane.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawned += 1;
      state.spawnCalls.push({ argv });
      return { code: 0, stdout: `{"type":"session","id":"alias-session-${spawned}"}\n{"type":"text","text":"done"}\n`, stderr: '' };
    },
  });
  const router = createRouter(deps);
  try {
    store.ingest([
      message(1, { thread: 88, text: 'coach alias task' }),
      message(2, { thread: 202, text: 'hilbert alias task' }),
    ]);
    await router.processInbound(store, fakeApi());
    assert.equal(state.spawnCalls.length, 2);
    await eventually(() => store.kvGet('session:lh-coach') === 'alias-session-1'
      && store.kvGet('session:hilbert') === 'alias-session-2', 'alias lane sessions');
    assert.equal(store.kvGet('session:lh-interview-coach'), undefined);
    assert.equal(store.kvGet('session:hilbert-helper'), undefined);
  } finally {
    router.close();
    store.close();
  }
});
