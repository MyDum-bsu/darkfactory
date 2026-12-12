import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadConfig } from './config.mjs';
import { dispatchOnce } from './index.mjs';
import { createRouter } from './v1/router.mjs';
import { openStore } from './store.mjs';

const owner = 12;
const group = -10067890;
const botId = '123456';
const needsThread = 501;
const baseUrl = 'http://127.0.0.1:44110';
const writeToken = 'synthetic-test';
const identity = { botId, ownerId: owner, groupChatId: group };

async function tempdir(t, prefix = 'needs-you-sync-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function rows(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function questionRow(overrides = {}) {
  return {
    id: 'board:q1',
    kind: 'question',
    project: 'sample',
    taskId: 'T1',
    severity: 'warning',
    title: 'Release <candidate>',
    prompt: 'Choose <now>',
    evidence: 'trace <unsafe>',
    diff: 'diff <x>',
    logs: 'log <x>',
    options: ['Review', 'Approve', 'Merge', 'Cancel', 'Reject', 'Push', 'Paid', 'Delete'],
    recommendedOption: 'Review',
    action: { type: 'answer', questionId: 'Q1' },
    ...overrides,
  };
}

function advisoryRow(overrides = {}) {
  return {
    id: 'release:drift',
    kind: 'release_ready',
    project: 'sample',
    taskId: null,
    severity: 'warning',
    title: 'Review release drift',
    prompt: 'Unmerged release drift is ready for review',
    evidence: 'branch evidence',
    action: { type: 'review' },
    ...overrides,
  };
}

function snapshotFor(items, clock, overrides = {}) {
  return {
    ts: new Date(clock).toISOString(),
    boardStatus: { ok: true },
    ownerWriteEnabled: true,
    needsYouCount: items.length,
    needsYou: items,
    ...overrides,
  };
}

function fakeTelegramApi() {
  const calls = [];
  let nextMessageId = 900;
  return {
    calls,
    call: async (method, params) => {
      let result = true;
      if (method === 'sendMessage') result = { message_id: nextMessageId++ };
      if (method === 'editMessageText') result = { message_id: params.message_id };
      calls.push({ method, params: structuredClone(params), result });
      return result;
    },
  };
}

function controlRoom(initialSnapshot) {
  const state = {
    snapshot: initialSnapshot,
    calls: [],
    getResponder: null,
    postResponder: async call => Response.json({
      ok: true,
      results: [{ id: call.body.items[0].id, status: 'applied' }],
    }),
  };
  const fetchImpl = async (url, init = {}) => {
    const parsed = new URL(url);
    let body;
    if (typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const headers = {};
    for (const [key, value] of new Headers(init.headers ?? {})) headers[key] = value;
    const call = {
      method: String(init.method ?? 'GET').toUpperCase(),
      path: parsed.pathname,
      body,
      headers,
      url: parsed.toString(),
    };
    state.calls.push(call);
    if (call.method === 'GET' && call.path === '/api/snapshot') {
      if (state.getResponder) return state.getResponder(call);
      return Response.json(state.snapshot);
    }
    if (call.method === 'POST' && call.path === '/api/owner/answer-batch') {
      return state.postResponder(call);
    }
    return Response.json({ ok: false, error: 'unexpected_endpoint' }, { status: 404 });
  };
  return { state, fetchImpl };
}

function callbackUpdate(updateId, data, {
  chatId = group,
  thread = needsThread,
  messageId,
  fromId = owner,
} = {}) {
  const message = {
    message_id: messageId,
    date: 1700000000,
    from: { id: Number(botId), is_bot: true, first_name: 'Bridge' },
    chat: { id: chatId, type: 'supergroup' },
  };
  if (thread !== undefined) message.message_thread_id = thread;
  return {
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      from: { id: fromId, is_bot: false, first_name: 'Owner' },
      message,
      data,
    },
  };
}

function ownerMessage(updateId, {
  chatId = group,
  thread = needsThread,
  text = null,
  replyTo = undefined,
  voice = false,
  fileId = `voice-${updateId}`,
  fromId = owner,
} = {}) {
  const message = {
    message_id: updateId * 10,
    date: 1700000000,
    from: { id: fromId, is_bot: false, first_name: 'Owner' },
    chat: { id: chatId, type: 'supergroup' },
  };
  if (thread !== undefined) message.message_thread_id = thread;
  if (text !== null) message.text = text;
  if (voice) message.voice = { file_id: fileId, file_size: 256, mime_type: 'audio/ogg', duration: 1 };
  if (replyTo !== undefined) {
    message.reply_to_message = {
      message_id: replyTo,
      date: 1700000000,
      from: { id: Number(botId), is_bot: true, first_name: 'Bridge' },
      chat: { id: chatId, type: 'supergroup' },
      message_thread_id: thread,
    };
  }
  return { update_id: updateId, message };
}

function flattenedButtons(call) {
  return call?.params?.reply_markup?.inline_keyboard?.flat() ?? [];
}

function posts(control) {
  return control.state.calls.filter(call => call.method === 'POST');
}

function sentCards(api) {
  return api.calls.filter(call => call.method === 'sendMessage' && call.params.message_thread_id === needsThread);
}

function edits(api) {
  return api.calls.filter(call => call.method === 'editMessageText');
}

async function drainOutbox(store, api, limit = 100) {
  let pending = true;
  for (let i = 0; i < limit && pending; i += 1) pending = await dispatchOnce(store, api);
  assert.equal(pending, false, 'outbox did not drain');
}

async function loadCreateNeedsYouSync() {
  const imported = await import('./v1/needs-you-sync.mjs');
  assert.equal(typeof imported.createNeedsYouSync, 'function');
  return imported.createNeedsYouSync;
}

async function fixture(t, options = {}) {
  const {
    items = [],
    bindNeedsYou = true,
    snapshotOverrides = {},
  } = options;
  const ownerWriteToken = Object.hasOwn(options, 'ownerWriteToken') ? options.ownerWriteToken : writeToken;
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  if (bindNeedsYou) store.bindTopic('needs-you', group, needsThread);
  let clock = 1700000000000;
  const control = controlRoom(snapshotFor(items, clock, snapshotOverrides));
  const createNeedsYouSync = await loadCreateNeedsYouSync();
  const sleepRequests = [];
  const sleep = (ms, signal) => new Promise((resolve, reject) => {
    const request = { ms, signal, resolve, reject };
    sleepRequests.push(request);
    if (signal?.aborted) {
      reject(new DOMException('aborted', 'AbortError'));
    } else {
      signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }
  });
  const makeSync = (storeInstance, syncOverrides = {}) => createNeedsYouSync({
    store: storeInstance,
    baseUrl,
    ownerWriteToken,
    ownerId: owner,
    ...(Object.hasOwn(options, 'questionsOnly') ? { questionsOnly: options.questionsOnly } : {}),
    fetchImpl: control.fetchImpl,
    now: () => clock,
    sleep,
    ...syncOverrides,
  });
  const sync = makeSync(store);
  const api = fakeTelegramApi();
  const asrCalls = [];
  const downloads = [];
  const asrFetch = async (url, init) => {
    asrCalls.push({ url, init });
    return Response.json({ text: 'spoken answer' });
  };
  const downloadFileImpl = async (_api, fileId) => {
    downloads.push(fileId);
    return Buffer.from('synthetic voice');
  };
  const router = createRouter({
    needsYouSync: sync,
    rolesPath: join(dir, 'roles.json'),
    hibernatedPath: join(dir, 'hibernated-sessions.json'),
    inboxDir: join(dir, 'inbox'),
    fetchImpl: asrFetch,
    downloadFileImpl,
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [] }),
  });
  let storeOpen = true;
  t.after(() => {
    router.close();
    if (storeOpen) {
      try { store.close(); } catch {}
    }
  });
  const fx = {
    dbPath,
    store,
    sync,
    makeSync,
    control,
    api,
    router,
    sleepRequests,
    asrCalls,
    downloads,
    inboxDir: join(dir, 'inbox'),
    closeStore: () => {
      if (storeOpen) {
        store.close();
        storeOpen = false;
      }
    },
    drain: async () => drainOutbox(store, api),
    advanceClock: delta => { clock += delta; },
    getClock: () => clock,
    snapshot: (nextItems, overrides = {}) => snapshotFor(nextItems, clock, overrides),
  };
  return fx;
}

async function publishedFixture(t, items, options = {}) {
  const fx = await fixture(t, { ...options, items });
  await fx.sync.pollOnce();
  await fx.drain();
  return fx;
}

function firstPostItem(post) {
  assert.deepEqual(Object.keys(post.body), ['items']);
  assert.equal(post.body.items.length, 1);
  return post.body.items[0];
}

function assertWriteRequest(post) {
  assert.equal(post.path, '/api/owner/answer-batch');
  assert.equal(post.headers.authorization, `Bearer ${writeToken}`);
  assert.match(post.headers['content-type'], /^application\/json(?:;|$)/);
}

function consumedAtValues(dbPath) {
  return rows(dbPath, 'SELECT consumed_at FROM callback_tokens');
}

test('empty snapshot and unbound needs-you route send nothing; the loop waits exactly fifteen seconds', async t => {
  const fx = await fixture(t, { items: [], bindNeedsYou: false });
  await fx.sync.pollOnce();
  assert.equal(fx.api.calls.length, 0);
  assert.equal(fx.control.state.calls.length, 1);
  assert.equal(fx.control.state.calls[0].method, 'GET');
  assert.equal(fx.control.state.calls[0].path, '/api/snapshot');
  assert.equal(fx.control.state.calls[0].headers.authorization, undefined);

  fx.control.state.snapshot = fx.snapshot([questionRow()]);
  const controller = new AbortController();
  const running = fx.sync.run(controller.signal);
  for (let i = 0; i < 100 && fx.sleepRequests.length === 0; i += 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(fx.sleepRequests.length, 1);
  assert.equal(fx.sleepRequests[0].ms, 15000);
  assert.equal(fx.sleepRequests[0].signal, controller.signal);
  controller.abort();
  await running.catch(() => {});
  assert.equal(fx.api.calls.length, 0);
  assert.equal(posts(fx.control).length, 0);

  const boundEmpty = await fixture(t, { items: [], bindNeedsYou: true });
  await boundEmpty.sync.pollOnce();
  await boundEmpty.drain();
  assert.equal(boundEmpty.api.calls.length, 0, 'bound but empty needs-you snapshot sends nothing');
  assert.equal(posts(boundEmpty.control).length, 0);
});

test('first poll durably sends one escaped card per id only to the bound needs-you topic and never writes during poll', async t => {
  const question = questionRow();
  const advisory = advisoryRow({ options: ['Merge', 'Push', 'Paid', 'Delete'], action: { type: 'review', cli: 'git push --force' } });
  const fx = await publishedFixture(t, [question, advisory]);

  const cards = sentCards(fx.api);
  assert.equal(cards.length, 2);
  assert.equal(new Set(cards.map(call => call.result.message_id)).size, 2);
  for (const card of cards) {
    assert.equal(card.params.chat_id, group);
    assert.equal(card.params.message_thread_id, needsThread);
    assert.equal(card.params.parse_mode, 'HTML');
    assert.ok(card.params.text.length <= 3900);
  }
  assert.equal(posts(fx.control).length, 0, 'poll must never POST, even for merge/push/paid/delete-looking options');
  assert.ok(fx.control.state.calls.every(call => call.method === 'GET' && call.path === '/api/snapshot'));

  const questionCard = cards.find(call => call.params.text.includes('Release &lt;candidate&gt;'));
  assert.ok(questionCard, 'missing escaped question card');
  assert.equal(questionCard.params.text.includes('Release <candidate>'), false);
  assert.equal(questionCard.params.text.includes('Choose <now>'), false);
  assert.match(questionCard.params.text, /Choose &lt;now&gt;/);
  assert.match(questionCard.params.text, /warning/i);
  assert.equal(questionCard.params.text.includes('<unsafe>'), false);
  assert.match(questionCard.params.text, /<blockquote expandable>[\s\S]*trace &lt;unsafe&gt;[\s\S]*<\/blockquote>/);
  assert.match(questionCard.params.text, /<blockquote expandable>[\s\S]*diff &lt;x&gt;[\s\S]*<\/blockquote>/);
  assert.match(questionCard.params.text, /<blockquote expandable>[\s\S]*log &lt;x&gt;[\s\S]*<\/blockquote>/);

  const buttons = flattenedButtons(questionCard);
  const labels = buttons.map(button => button.text);
  for (const label of [...question.options, 'Reply custom']) assert.ok(labels.includes(label), `missing ${label}`);
  const callbackData = buttons.map(button => button.callback_data);
  assert.equal(new Set(callbackData).size, callbackData.length);
  for (const data of callbackData) assert.match(data, /^q:[0-9a-f]{12}$/);
  const byLabel = new Map(buttons.map(button => [button.text, button]));
  assert.equal(byLabel.get('Review').style, 'primary', 'recommended option style');
  assert.equal(byLabel.get('Approve').style, 'success');
  assert.equal(byLabel.get('Merge').style, 'success');
  assert.equal(byLabel.get('Cancel').style, 'danger');
  assert.equal(byLabel.get('Reject').style, 'danger');
  assert.equal(typeof byLabel.get('Reply custom').callback_data, 'string');

  const advisoryCard = cards.find(call => call.params.text.includes('Review release drift'));
  assert.ok(advisoryCard, 'missing advisory card');
  assert.equal(flattenedButtons(advisoryCard).length, 0, 'advisory cards are notification-only');
});

test('repeat polls and a reopened database do not re-send an already notified id', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  assert.equal(sentCards(fx.api).length, 1);

  await fx.sync.pollOnce();
  await fx.drain();
  assert.equal(sentCards(fx.api).length, 1);

  fx.closeStore();
  const reopened = openStore(fx.dbPath, identity);
  t.after(() => { try { reopened.close(); } catch {} });
  const replacement = fx.makeSync(reopened);
  await replacement.pollOnce();
  let pending = true;
  for (let i = 0; i < 100 && pending; i += 1) pending = await dispatchOnce(reopened, fx.api);
  assert.equal(sentCards(fx.api).length, 1);
  assert.equal(posts(fx.control).length, 0);
});

test('callback tokens expire after twenty-four hours by the injected clock without any owner write', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  fx.advanceClock(24 * 60 * 60 * 1000 + 1);
  fx.control.state.snapshot = fx.snapshot([questionRow()]);
  fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0);
  assert.equal(edits(fx.api).length, 0);
});

test('question callbacks reject wrong owner chat topic message and invalid token without writes', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  const updates = [
    callbackUpdate(20, review.callback_data, { messageId: card.result.message_id, fromId: owner + 1 }),
    callbackUpdate(21, review.callback_data, { messageId: card.result.message_id, chatId: group - 1 }),
    callbackUpdate(22, review.callback_data, { messageId: card.result.message_id, thread: needsThread + 1 }),
    callbackUpdate(23, review.callback_data, { messageId: card.result.message_id + 999 }),
    callbackUpdate(24, 'q:ffffffffffff', { messageId: card.result.message_id }),
  ];
  fx.store.ingest(updates);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0);
  assert.equal(edits(fx.api).length, 0);
});

test('missing control-room write token keeps cards read-only', async t => {
  const fx = await publishedFixture(t, [questionRow()], { ownerWriteToken: undefined });
  const card = sentCards(fx.api)[0];
  assert.equal(flattenedButtons(card).length, 0, 'read-only cards must not offer actionable buttons');
  assert.equal(posts(fx.control).length, 0);
  assert.equal(edits(fx.api).length, 0);
});

test('concurrent owner taps on sibling options cause exactly one exact batch write and one applied edit', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const buttons = flattenedButtons(card);
  const review = buttons.find(button => button.text === 'Review');
  const approve = buttons.find(button => button.text === 'Approve');
  let releasePost;
  const gate = new Promise(resolve => { releasePost = resolve; });
  fx.control.state.postResponder = async call => {
    await gate;
    return Response.json({ ok: true, results: [{ id: call.body.items[0].id, status: 'applied' }] });
  };
  fx.store.ingest([
    callbackUpdate(20, review.callback_data, { messageId: card.result.message_id }),
    callbackUpdate(21, approve.callback_data, { messageId: card.result.message_id }),
  ]);
  const processing = Promise.all([
    fx.router.processInbound(fx.store, fx.api),
    fx.router.processInbound(fx.store, fx.api),
  ]);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.equal(posts(fx.control).length, 1, 'concurrent taps must overlap on one deferred write');
  } finally {
    releasePost();
  }
  await processing;

  const writes = posts(fx.control);
  assert.equal(writes.length, 1);
  assertWriteRequest(writes[0]);
  const item = firstPostItem(writes[0]);
  assert.deepEqual(Object.keys(item).sort(), ['answer', 'choice', 'id', 'idempotencyKey', 'taskId']);
  assert.equal(item.id, 'board:q1');
  assert.equal(item.taskId, 'T1');
  assert.ok(['Review', 'Approve'].includes(item.choice));
  assert.equal(item.answer, item.choice);
  assert.equal(typeof item.idempotencyKey, 'string');
  assert.ok(item.idempotencyKey.length > 0 && item.idempotencyKey.length <= 128);
  assert.match(item.idempotencyKey, /^\S+$/);

  await fx.drain();
  const appliedEdits = edits(fx.api);
  assert.equal(appliedEdits.length, 1);
  assert.equal(appliedEdits[0].params.message_id, card.result.message_id);
  assert.match(appliedEdits[0].params.text, /Choose &lt;now&gt;/);
  assert.match(appliedEdits[0].params.text, /applied/i);
  assert.deepEqual(appliedEdits[0].params.reply_markup, { inline_keyboard: [] });

  fx.store.ingest([callbackUpdate(22, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 1, 'repeated tap must not write again');
});

test('id-matched duplicate is shown as duplicate without another write', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  fx.control.state.postResponder = async call => Response.json({
    ok: true,
    results: [{ id: call.body.items[0].id, status: 'duplicate' }],
  });
  fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 1);
  await fx.drain();
  const edit = edits(fx.api).at(-1);
  assert.ok(edit, 'missing duplicate edit');
  assert.match(edit.params.text, /duplicate/i);
  assert.deepEqual(edit.params.reply_markup, { inline_keyboard: [] });
});

test('rejected action_failed malformed and wrong-id acknowledgements never display applied', async t => {
  const cases = [
    ['rejected', async call => Response.json({ ok: false, results: [{ id: call.body.items[0].id, status: 'rejected', error: 'action_failed' }] })],
    ['malformed', async () => Response.json({ ok: true })],
    ['wrong id', async () => Response.json({ ok: true, results: [{ id: 'board:other', status: 'applied' }] })],
  ];
  for (const [label, responder] of cases) {
    const fx = await publishedFixture(t, [questionRow()]);
    const card = sentCards(fx.api)[0];
    const review = flattenedButtons(card).find(button => button.text === 'Review');
    fx.control.state.postResponder = responder;
    fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
    await fx.router.processInbound(fx.store, fx.api);
    await fx.drain();
    assert.equal(posts(fx.control).length, 1, label);
    for (const edit of edits(fx.api)) {
      assert.equal(/\b(applied|duplicate)\b/i.test(edit.params.text), false, `${label}: must not display success`);
    }
    fx.closeStore();
  }
});

test('a transient 503 leaves consumed_at null and a fresh tap retries with the same bounded idempotency key', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  fx.control.state.postResponder = async () => Response.json({ ok: false, error: 'unavailable' }, { status: 503 });
  fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 1);
  const firstKey = firstPostItem(posts(fx.control)[0]).idempotencyKey;
  const consumedAfterFailure = consumedAtValues(fx.dbPath);
  assert.ok(consumedAfterFailure.length > 0, 'expected a claim row after the attempted write');
  assert.ok(consumedAfterFailure.every(row => row.consumed_at === null), '503 must not consume the idempotency claim');

  const approve = flattenedButtons(card).find(button => button.text === 'Approve');
  fx.store.ingest([callbackUpdate(21, approve.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 1, 'sibling option must not replace an ambiguous pinned payload');

  fx.control.state.postResponder = async call => Response.json({
    ok: true,
    results: [{ id: call.body.items[0].id, status: 'applied' }],
  });
  fx.store.ingest([callbackUpdate(22, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 2, 'fresh tap after 503 must retry');
  const retryKey = firstPostItem(posts(fx.control)[1]).idempotencyKey;
  assert.equal(retryKey, firstKey);
  assert.ok(retryKey.length <= 128);
});

test('outage malformed count mismatch and unhealthy board do not resolve; authoritative disappearance edits once only', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  fx.store.bindTopic('cto', group, 101);
  const card = sentCards(fx.api)[0];
  assert.equal(edits(fx.api).length, 0);

  const invalidPolls = [
    () => Response.json({ ok: false }, { status: 503 }),
    () => Response.json(null),
    () => Response.json(snapshotFor([], fx.getClock(), { needsYouCount: 1 })),
    () => Response.json(snapshotFor([], fx.getClock(), { boardStatus: { ok: false } })),
    () => Response.json({ ts: new Date(fx.getClock()).toISOString(), boardStatus: { ok: true }, ownerWriteEnabled: true, needsYouCount: 0 }),
  ];
  for (const responder of invalidPolls) {
    fx.control.state.getResponder = responder;
    await fx.sync.pollOnce().catch(() => {});
    await fx.drain();
    assert.equal(edits(fx.api).length, 0, 'invalid or unhealthy snapshot must never be treated as disappearance');
  }

  fx.control.state.getResponder = null;
  fx.control.state.snapshot = snapshotFor([], fx.getClock());
  await fx.sync.pollOnce();
  await fx.drain();
  assert.equal(edits(fx.api).length, 1, 'authoritative disappearance must produce exactly one edit');
  assert.equal(edits(fx.api)[0].params.message_id, card.result.message_id);
  assert.match(edits(fx.api)[0].params.text, /Resolved in Herdr/);
  assert.deepEqual(edits(fx.api)[0].params.reply_markup, { inline_keyboard: [] });
  assert.equal(sentCards(fx.api).length, 1, 'resolution is edit-only, not a fallback send');
  assert.equal(fx.api.calls.some(call => call.method === 'sendMessage' && call.params.message_thread_id === 101), false, 'no fallback to another topic');

  const reviewToken = flattenedButtons(card).find(button => button.text === 'Review').callback_data;
  fx.store.ingest([callbackUpdate(30, reviewToken, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0, 'stale click after resolution writes nothing');
});

test('large HTML-heavy cards remain one bounded message and their resolution edit also fits', async t => {
  const heavy = questionRow({
    title: `Release <script>${'very long title '.repeat(160)}</script>`,
    prompt: `Choose <b>${'html heavy prompt '.repeat(180)}</b>`,
    evidence: `trace <unsafe>\n${'evidence '.repeat(900)}`,
    diff: `diff <x>\n${'diff '.repeat(900)}`,
    logs: `log <x>\n${'log '.repeat(900)}`,
  });
  const fx = await publishedFixture(t, [heavy]);
  const cards = sentCards(fx.api);
  assert.equal(cards.length, 1, 'large card must not split into multiple Telegram messages');
  assert.ok(cards[0].params.text.length <= 3900);
  assert.equal(cards[0].params.text.includes('<script>'), false);

  fx.control.state.snapshot = snapshotFor([], fx.getClock());
  await fx.sync.pollOnce();
  await fx.drain();
  assert.equal(edits(fx.api).length, 1);
  assert.ok(edits(fx.api)[0].params.text.length <= 3900);
});

test('custom replies require a tap, exact reply target, owner and topic; voice transcribes without file save or transcript broadcast', async t => {
  const first = questionRow();
  const second = questionRow({
    id: 'board:q2',
    taskId: 'T2',
    title: 'Second decision',
    prompt: 'Choose second',
    action: { type: 'answer', questionId: 'Q2' },
  });
  const fx = await publishedFixture(t, [first, second]);
  const initialCards = sentCards(fx.api);
  assert.equal(initialCards.length, 2);
  const firstCard = initialCards.find(call => call.params.text.includes('Release &lt;candidate&gt;'));
  const secondCard = initialCards.find(call => call.params.text.includes('Second decision'));
  const firstCustom = flattenedButtons(firstCard).find(button => button.text === 'Reply custom');
  const secondCustom = flattenedButtons(secondCard).find(button => button.text === 'Reply custom');

  fx.store.ingest([ownerMessage(10, { text: 'free text before tapping' })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0, 'free text before tapping Reply custom must not write');

  fx.store.ingest([
    callbackUpdate(11, firstCustom.callback_data, { messageId: firstCard.result.message_id }),
    callbackUpdate(12, secondCustom.callback_data, { messageId: secondCard.result.message_id }),
  ]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0, 'tapping Reply custom only arms a reply; it is not an answer write');

  fx.store.ingest([
    ownerMessage(13, { text: 'still free text after tapping' }),
    ownerMessage(14, { text: 'wrong target', replyTo: 999999 }),
    ownerMessage(15, { text: 'wrong topic', thread: needsThread + 1, replyTo: firstCard.result.message_id }),
    ownerMessage(16, { text: 'non owner', replyTo: firstCard.result.message_id, fromId: owner + 1 }),
  ]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0, 'missing/wrong reply target, wrong topic or non-owner must not write');

  fx.store.ingest([
    ownerMessage(17, { text: 'typed answer', replyTo: firstCard.result.message_id }),
    ownerMessage(18, { voice: true, fileId: 'voice-custom', replyTo: secondCard.result.message_id }),
  ]);
  await fx.router.processInbound(fx.store, fx.api);

  const writes = posts(fx.control);
  assert.equal(writes.length, 2);
  for (const write of writes) assertWriteRequest(write);
  const answers = new Map(writes.map(write => {
    const item = firstPostItem(write);
    return [item.id, item];
  }));
  assert.equal(answers.get('board:q1')?.answer, 'typed answer');
  assert.equal(answers.get('board:q1')?.taskId, 'T1');
  assert.equal(Object.hasOwn(answers.get('board:q1'), 'choice'), false, 'custom answer must not include a choice');
  assert.equal(answers.get('board:q2')?.answer, 'spoken answer');
  assert.equal(answers.get('board:q2')?.taskId, 'T2');
  assert.equal(Object.hasOwn(answers.get('board:q2'), 'choice'), false, 'two pending custom cards must not crosswire');
  assert.deepEqual(fx.downloads, ['voice-custom']);
  assert.equal(fx.asrCalls.length, 1);
  await fx.drain();
  assert.ok(fx.api.calls.every(call => !call.params?.text?.includes('spoken answer')), 'voice transcript must not be broadcast');
  const inboxEntries = await readdir(fx.inboxDir).catch(error => error?.code === 'ENOENT' ? [] : Promise.reject(error));
  assert.deepEqual(inboxEntries, [], 'custom voice transcription must not save the voice file');
});

test('an ambiguous claimed card send is never replayed and ordinary outbox jobs continue', async t => {
  const fx = await fixture(t, { items: [questionRow()] });
  await fx.sync.pollOnce();
  fx.store.enqueue('ordinary-regression', 'sendMessage', {
    chat_id: group,
    message_thread_id: needsThread,
    text: 'ordinary bridge message',
  });
  const originalCall = fx.api.call;
  let failCardSend = true;
  fx.api.call = async (method, params) => {
    if (failCardSend && method === 'sendMessage' && params.text.includes('Release')) {
      failCardSend = false;
      throw Object.assign(new Error('synthetic ambiguous telegram failure'), { code: 'telegram_unavailable' });
    }
    return originalCall(method, params);
  };

  assert.equal(await dispatchOnce(fx.store, fx.api), true);
  const afterFailure = rows(fx.dbPath, 'SELECT method,payload,status FROM outbox_queue ORDER BY id');
  assert.equal(afterFailure[0].status, 'failed', 'ambiguous card send leaves no replayable pending job');
  assert.equal(afterFailure[1].status, 'pending');

  assert.equal(await dispatchOnce(fx.store, fx.api), true);
  const sends = fx.api.calls.filter(call => call.method === 'sendMessage');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].params.text, 'ordinary bridge message');
  const finalRows = rows(fx.dbPath, 'SELECT status FROM outbox_queue ORDER BY id');
  assert.deepEqual(finalRows.map(row => row.status), ['failed', 'sent']);
});

test('authoritative disappearance cancels an unsent card and resolves an in-flight send after delivery', async t => {
  const pendingFx = await fixture(t, { items: [questionRow()] });
  await pendingFx.sync.pollOnce();
  pendingFx.control.state.snapshot = pendingFx.snapshot([]);
  await pendingFx.sync.pollOnce();
  assert.equal(rows(pendingFx.dbPath, 'SELECT status FROM outbox_queue')[0].status, 'cancelled');
  assert.equal(pendingFx.api.calls.length, 0, 'unsent disappeared card must not be delivered');

  const fx = await fixture(t, { items: [questionRow()] });
  await fx.sync.pollOnce();
  const originalCall = fx.api.call;
  let releaseSend;
  const sendGate = new Promise(resolve => { releaseSend = resolve; });
  let firstSend = true;
  fx.api.call = async (method, params) => {
    if (firstSend && method === 'sendMessage') {
      firstSend = false;
      await sendGate;
    }
    return originalCall(method, params);
  };
  const dispatching = dispatchOnce(fx.store, fx.api);
  for (let i = 0; i < 100 && firstSend; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstSend, false, 'card send did not enter its in-flight window');
  fx.control.state.snapshot = fx.snapshot([]);
  await fx.sync.pollOnce();
  releaseSend();
  assert.equal(await dispatching, true);
  await fx.drain();
  assert.equal(sentCards(fx.api).length, 1);
  assert.equal(edits(fx.api).length, 1);
  assert.match(edits(fx.api)[0].params.text, /Resolved in Herdr/);
});

test('an interrupted claim is fail-closed then explicitly retryable after claim expiry without an automatic write', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  const db = new DatabaseSync(fx.dbPath);
  try {
    db.prepare('UPDATE callback_tokens SET consumed_at=? WHERE token=?').run(fx.getClock(), review.callback_data);
    db.prepare(`UPDATE notified_needs_you SET state='claiming',claim_token=?,claim_type='option',
      claim_started_at=?,updated_at=? WHERE item_id=?`).run(review.callback_data, fx.getClock(), fx.getClock(), 'board:q1');
  } finally {
    db.close();
  }

  fx.advanceClock(11 * 60 * 1000);
  fx.control.state.snapshot = fx.snapshot([questionRow()]);
  await fx.sync.pollOnce();
  assert.equal(posts(fx.control).length, 0, 'recovery must not automatically POST');
  assert.ok(consumedAtValues(fx.dbPath).every(row => row.consumed_at === null));
  await fx.drain();
  assert.equal(edits(fx.api).length, 1);
  assert.match(edits(fx.api)[0].params.text, /tap the same option to retry/);
});

test('pre-existing needs-you tables migrate additively without breaking legacy callback tokens', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const seed = new DatabaseSync(dbPath);
  seed.exec(`CREATE TABLE notified_needs_you(notification_key TEXT PRIMARY KEY,notified_at INTEGER NOT NULL) STRICT;
    CREATE TABLE callback_tokens(token TEXT PRIMARY KEY,action TEXT NOT NULL,expires_at INTEGER NOT NULL) STRICT;`);
  seed.prepare('INSERT INTO callback_tokens(token,action,expires_at) VALUES(?,?,?)')
    .run('0123456789abcdef01234567', '{"kind":"wake","update":1}', Date.now() + 60 * 60 * 1000);
  seed.close();

  const store = openStore(dbPath, identity);
  try {
    const callbackColumns = rows(dbPath, 'PRAGMA table_info(callback_tokens)').map(row => row.name);
    const cardColumns = rows(dbPath, 'PRAGMA table_info(notified_needs_you)').map(row => row.name);
    for (const column of ['item_key', 'option_index', 'consumed_at']) assert.ok(callbackColumns.includes(column), column);
    for (const column of ['origin', 'item_id', 'blocks_json', 'delivery_message_id', 'state']) assert.ok(cardColumns.includes(column), column);
    assert.equal(store.takeCallbackToken('0123456789abcdef01234567'), '{"kind":"wake","update":1}');
  } finally {
    store.close();
  }
});

test('cards redact secrets email home paths and bidi controls and never expose unsafe exact options', async t => {
  const row = questionRow({
    options: ['Review', 'Approve\u202e'],
    evidence: [
      'owner@example.test and owner%40example.test',
      '/home/alice/private/trace',
      `literal credential ${writeToken}`,
      'authorization: Bearer abcdef1234567890',
      'bidi \u202e control',
    ].join('\n'),
  });
  const fx = await publishedFixture(t, [row]);
  const text = sentCards(fx.api)[0].params.text;
  for (const forbidden of ['owner@example.test', 'owner%40example.test', '/home/alice', writeToken, 'abcdef1234567890', '\u202e']) {
    assert.equal(text.includes(forbidden), false, `unredacted ${forbidden}`);
  }
  assert.match(text, /\[redacted-email\]/);
  assert.match(text, /\[redacted-home\]/);
  assert.match(text, /\[REDACTED\]/);
  const labels = flattenedButtons(sentCards(fx.api)[0]).map(button => button.text);
  assert.ok(labels.includes('Review'));
  assert.equal(labels.includes('Approve\u202e'), false);
});

test('a tap revalidates the current snapshot and a changed option cannot write', async t => {
  const original = questionRow();
  const fx = await publishedFixture(t, [original]);
  const card = sentCards(fx.api)[0];
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  fx.control.state.snapshot = fx.snapshot([questionRow({ options: ['Approve'] })]);
  await fx.sync.pollOnce();
  fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 0);
  assert.ok(consumedAtValues(fx.dbPath).every(row => row.consumed_at === null), 'failed revalidation must release the claim');
});

test('high escape-expansion cards and receipt edits remain within one Telegram message', async t => {
  const row = questionRow({
    title: '"'.repeat(420),
    prompt: '"'.repeat(900),
    evidence: 'Evidence\n' + '<&"'.repeat(700),
  });
  const fx = await publishedFixture(t, [row]);
  const card = sentCards(fx.api)[0];
  assert.ok(card.params.text.length <= 3900, `initial card too long: ${card.params.text.length}`);
  assert.match(card.params.text, /\[WARNING\]/);
  assert.match(card.params.text, /<blockquote expandable>/);
  const review = flattenedButtons(card).find(button => button.text === 'Review');
  fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  await fx.drain();
  const receipt = edits(fx.api).find(edit => edit.params.text.includes('Receipt: applied'));
  assert.ok(receipt, 'applied receipt edit missing');
  assert.ok(receipt.params.text.length <= 3900, `receipt edit too long: ${receipt.params.text.length}`);
});

test('malformed non-string question ids and non-question kinds never produce write buttons', async t => {
  const malformed = questionRow({ action: { type: 'answer', questionId: { toString: null } } });
  const blocked = questionRow({ id: 'board:blocked', kind: 'blocked_task' });
  const fx = await publishedFixture(t, [malformed, blocked]);
  assert.equal(sentCards(fx.api).length, 2);
  assert.equal(flattenedButtons(sentCards(fx.api)[0]).length, 0);
  assert.equal(flattenedButtons(sentCards(fx.api)[1]).length, 0);
});

test('queued card sends and edits are sinked when the active origin is disabled or different after reopen', async t => {
  const disabled = await fixture(t, { items: [questionRow()] });
  await disabled.sync.pollOnce();
  disabled.closeStore();
  const disabledStore = openStore(disabled.dbPath, identity);
  t.after(() => { try { disabledStore.close(); } catch {} });
  assert.equal(await dispatchOnce(disabledStore, disabled.api), true);
  assert.equal(disabled.api.calls.length, 0, 'disabled origin must not leak a queued card');
  assert.equal(rows(disabled.dbPath, 'SELECT status FROM outbox_queue')[0].status, 'failed');

  const fx = await publishedFixture(t, [questionRow()]);
  fx.control.state.snapshot = fx.snapshot([]);
  await fx.sync.pollOnce();
  assert.equal(rows(fx.dbPath, "SELECT status FROM outbox_queue WHERE method='editMessageText'")[0].status, 'pending');
  fx.closeStore();
  const reopened = openStore(fx.dbPath, identity);
  t.after(() => { try { reopened.close(); } catch {} });
  const createNeedsYouSync = await loadCreateNeedsYouSync();
  createNeedsYouSync({
    store: reopened,
    baseUrl: 'https://control.example.test',
    ownerWriteToken: writeToken,
    ownerId: owner,
    fetchImpl: fx.control.fetchImpl,
    now: fx.getClock,
    sleep: async () => {},
  });
  assert.equal(await dispatchOnce(reopened, fx.api), true);
  assert.equal(edits(fx.api).length, 0, 'foreign configured origin must not send a prior edit');
  assert.equal(rows(fx.dbPath, "SELECT status FROM outbox_queue WHERE method='editMessageText'")[0].status, 'failed');
});

test('valid needs-you edit completion stores only a minimal Telegram receipt', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  fx.control.state.snapshot = fx.snapshot([]);
  await fx.sync.pollOnce();
  const originalCall = fx.api.call;
  fx.api.call = async (method, params) => {
    const result = await originalCall(method, params);
    if (method === 'editMessageText') return { ...result, chat: { id: 'machine-chat' }, from: { id: 'machine-user' }, raw: 'sentinel' };
    return result;
  };
  await fx.drain();
  const editRow = rows(fx.dbPath, "SELECT status,result FROM outbox_queue WHERE method='editMessageText'")[0];
  assert.equal(editRow.status, 'sent');
  const receipt = JSON.parse(editRow.result);
  assert.equal(receipt.chat, undefined);
  assert.equal(receipt.from, undefined);
  assert.equal(receipt.raw, undefined);
  assert.ok(receipt.message_id !== undefined || receipt.ok === true);
});

test('a deferred preflight GET cannot write after authoritative disappearance or token expiry', async t => {
  for (const mode of ['disappearance', 'expiry']) {
    const fx = await publishedFixture(t, [questionRow()]);
    const card = sentCards(fx.api)[0];
    const review = flattenedButtons(card).find(button => button.text === 'Review');
    let releaseGet;
    const gate = new Promise(resolve => { releaseGet = resolve; });
    let firstRevalidation = true;
    fx.control.state.getResponder = async () => {
      if (!firstRevalidation) return Response.json(fx.control.state.snapshot);
      firstRevalidation = false;
      await gate;
      return Response.json(fx.snapshot([questionRow()]));
    };
    fx.store.ingest([callbackUpdate(20, review.callback_data, { messageId: card.result.message_id })]);
    const processing = fx.router.processInbound(fx.store, fx.api);
    for (let i = 0; i < 100 && fx.control.state.calls.filter(call => call.method === 'GET').length < 2; i += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    if (mode === 'disappearance') {
      fx.control.state.snapshot = fx.snapshot([]);
      await fx.sync.pollOnce();
    } else {
      fx.advanceClock(24 * 60 * 60 * 1000 + 1);
    }
    releaseGet();
    await processing;
    assert.equal(posts(fx.control).length, 0, `${mode} crossed the preflight GET boundary`);
  }
});

test('a transient custom write stays armed, wrong retry cannot burn it, and the original answer explicitly retries', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  const custom = flattenedButtons(card).find(button => button.text === 'Reply custom');
  fx.store.ingest([callbackUpdate(20, custom.callback_data, { messageId: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  await fx.drain();

  let failures = 1;
  fx.control.state.postResponder = async call => {
    if (failures > 0) {
      failures -= 1;
      return Response.json({ ok: false, error: 'synthetic outage' }, { status: 503 });
    }
    return Response.json({ ok: true, results: [{ id: call.body.items[0].id, status: 'applied' }] });
  };
  fx.store.ingest([ownerMessage(21, { text: 'right answer', replyTo: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 1);
  assert.notEqual(rows(fx.dbPath, 'SELECT consumed_at FROM callback_tokens WHERE token=?', [custom.callback_data])[0].consumed_at, null);
  await fx.drain();
  const retryEdit = edits(fx.api).at(-1);
  assert.deepEqual(retryEdit.params.reply_markup.inline_keyboard, [], 'armed custom retry must not re-offer sibling buttons');

  fx.store.ingest([ownerMessage(22, { text: 'wrong answer', replyTo: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 1, 'different ambiguous custom reply must not POST');
  assert.equal(rows(fx.dbPath, 'SELECT state FROM notified_needs_you')[0].state, 'delivered', 'wrong retry must not terminate the card');
  await fx.drain();
  assert.ok(edits(fx.api).some(edit => edit.params.text.includes('different reply cannot be retried safely')), 'conflict retry instruction must reach Telegram');

  fx.store.ingest([ownerMessage(23, { text: 'right answer', replyTo: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  assert.equal(posts(fx.control).length, 2, 'original custom answer must remain retryable');
  assert.equal(firstPostItem(posts(fx.control)[1]).answer, 'right answer');
  await fx.drain();
  assert.ok(edits(fx.api).some(edit => edit.params.text.includes('Receipt: applied')));
});

test('a transient resolution edit failure retries the same edit after reopen without another card or POST', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  fx.control.state.snapshot = fx.snapshot([]);
  await fx.sync.pollOnce();
  const originalCall = fx.api.call;
  let failFirstEdit = true;
  fx.api.call = async (method, params) => {
    if (failFirstEdit && method === 'editMessageText') {
      failFirstEdit = false;
      throw Object.assign(new Error('synthetic transient telegram failure'), { code: 'telegram_unavailable' });
    }
    return originalCall(method, params);
  };
  await assert.rejects(dispatchOnce(fx.store, fx.api), /synthetic transient/);
  assert.equal(rows(fx.dbPath, "SELECT status FROM outbox_queue WHERE method='editMessageText'")[0].status, 'pending');
  fx.closeStore();
  const reopened = openStore(fx.dbPath, identity);
  t.after(() => { try { reopened.close(); } catch {} });
  const createNeedsYouSync = await loadCreateNeedsYouSync();
  createNeedsYouSync({
    store: reopened,
    baseUrl,
    ownerWriteToken: writeToken,
    ownerId: owner,
    fetchImpl: fx.control.fetchImpl,
    now: fx.getClock,
    sleep: async () => {},
  });
  assert.equal(await dispatchOnce(reopened, fx.api), true);
  assert.equal(sentCards(fx.api).length, 1, 'edit retry must not send another card');
  assert.equal(edits(fx.api).length, 1, 'exactly one edit attempt reached Telegram');
  assert.match(edits(fx.api)[0].params.text, /Resolved in Herdr/);
  assert.deepEqual(edits(fx.api)[0].params.reply_markup, { inline_keyboard: [] });
  assert.equal(posts(fx.control).length, 0);
});

test('a reply to a known but resolved card is swallowed without ASR or fallback routing', async t => {
  const fx = await publishedFixture(t, [questionRow()]);
  const card = sentCards(fx.api)[0];
  fx.control.state.snapshot = fx.snapshot([]);
  await fx.sync.pollOnce();
  await fx.drain();
  const before = fx.api.calls.length;
  fx.store.ingest([ownerMessage(30, { text: '/new latex', replyTo: card.result.message_id })]);
  await fx.router.processInbound(fx.store, fx.api);
  await fx.drain();
  assert.equal(fx.api.calls.length, before, 'resolved card reply must not fall through to command routing');
  assert.equal(fx.asrCalls.length, 0);
  assert.equal(posts(fx.control).length, 0);
});

test('control-room sync configuration is opt-in, strict-origin, write-token separated and env-file scoped', async t => {
  const dir = await tempdir(t);
  const base = {
    TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token',
    TELEGRAM_OWNER_USER_ID: String(owner),
    TELEGRAM_GROUP_CHAT_ID: String(group),
  };
  const valid = loadConfig({
    ...base,
    DF_CONTROL_ROOM_URL: 'https://control.example.test/',
    DF_CONTROL_ROOM_WRITE_TOKEN: writeToken,
  });
  assert.equal(valid.DF_CONTROL_ROOM_URL, 'https://control.example.test/');
  assert.equal(valid.DF_CONTROL_ROOM_WRITE_TOKEN, writeToken);
  const loopback = loadConfig({ ...base, DF_CONTROL_ROOM_URL: 'http://127.0.0.1:44110/' });
  assert.equal(loopback.DF_CONTROL_ROOM_URL, 'http://127.0.0.1:44110/');
  const readOnly = loadConfig({ ...base, DF_CONTROL_ROOM_URL: 'https://control.example.test/' });
  assert.equal(readOnly.DF_CONTROL_ROOM_URL, 'https://control.example.test/');
  assert.equal(readOnly.DF_CONTROL_ROOM_WRITE_TOKEN, undefined, 'missing write token is valid read-only configuration');
  for (const value of [
    'https://control.example.test/some/path?x=1#fragment',
    'http://control.example.test',
    'http://192.168.1.10:44110',
    'https://user:pass@control.example.test',
  ]) {
    assert.throws(() => loadConfig({ ...base, DF_CONTROL_ROOM_URL: value }), error => error?.code === 'config_insecure_or_missing');
  }

  const envPath = join(dir, 'telegram.env');
  await writeFile(envPath, [
    'TELEGRAM_BOT_TOKEN=123456:synthetic_test_token',
    `TELEGRAM_OWNER_USER_ID=${owner}`,
    `TELEGRAM_GROUP_CHAT_ID=${group}`,
    '',
  ].join('\n'), { mode: 0o600 });
  await chmod(envPath, 0o600);
  const scoped = loadConfig({
    TELEGRAM_ENV_FILE: envPath,
    DF_CONTROL_ROOM_URL: 'https://ambient-attacker.example.test',
    DF_CONTROL_ROOM_WRITE_TOKEN: 'ambient-token',
  });
  assert.equal(scoped.DF_CONTROL_ROOM_URL, undefined, 'ambient control-room URL must not leak through TELEGRAM_ENV_FILE');
  assert.equal(scoped.DF_CONTROL_ROOM_WRITE_TOKEN, undefined, 'ambient write token must not leak through TELEGRAM_ENV_FILE');
});

test('questionsOnly mode creates cards only for question rows, ignores blocked_task rows, and resolves prior non-question cards when boardOk', async t => {
  const question = questionRow();
  const blocked = questionRow({
    id: 'board:blocked',
    kind: 'blocked_task',
    title: 'Blocked task warning',
    prompt: 'Worker waiting on dependency',
  });
  const advisory = advisoryRow();

  const filteredFx = await publishedFixture(t, [question, blocked, advisory], { questionsOnly: true });
  const cards = sentCards(filteredFx.api);
  assert.equal(cards.length, 1);
  assert.match(cards[0].params.text, /Release &lt;candidate&gt;/);
  assert.equal(cards[0].params.text.includes('Blocked task warning'), false);
  assert.equal(cards[0].params.text.includes('Review release drift'), false);
  assert.deepEqual(
    rows(filteredFx.dbPath, 'SELECT item_id FROM notified_needs_you ORDER BY item_id').map(row => row.item_id),
    ['board:q1'],
  );

  const transitionFx = await publishedFixture(t, [question, blocked]);
  const initialCards = sentCards(transitionFx.api);
  assert.equal(initialCards.length, 2);
  const blockedCard = initialCards.find(call => call.params.text.includes('Blocked task warning'));
  assert.ok(blockedCard, 'expected blocked_task card before enabling questionsOnly');

  const questionsOnlySync = transitionFx.makeSync(transitionFx.store, { questionsOnly: true });
  transitionFx.control.state.snapshot = transitionFx.snapshot([question, blocked], { boardStatus: { ok: false } });
  await questionsOnlySync.pollOnce();
  await transitionFx.drain();
  assert.equal(edits(transitionFx.api).length, 0, 'unhealthy board must not resolve existing non-question cards');

  transitionFx.control.state.snapshot = transitionFx.snapshot([question, blocked], { boardStatus: { ok: true } });
  await questionsOnlySync.pollOnce();
  await transitionFx.drain();
  assert.equal(edits(transitionFx.api).length, 1, 'previously active non-question card must resolve cleanly when boardOk');
  assert.equal(edits(transitionFx.api)[0].params.message_id, blockedCard.result.message_id);
  assert.match(edits(transitionFx.api)[0].params.text, /Resolved in Herdr/);
  const states = rows(transitionFx.dbPath, 'SELECT item_id, state FROM notified_needs_you ORDER BY item_id')
    .map(row => [row.item_id, row.state]);
  assert.deepEqual(states, [
    ['board:blocked', 'resolved'],
    ['board:q1', 'delivered'],
  ]);
});

test('snapshot freshness accepts snapshots up to 60 seconds old and rejects stale or future snapshots fail-closed', async t => {
  const fx = await fixture(t, { items: [questionRow()] });

  fx.control.state.snapshot = snapshotFor([questionRow()], fx.getClock() - 45_000);
  await fx.sync.pollOnce();
  await fx.drain();
  assert.equal(sentCards(fx.api).length, 1, '45-second-old snapshot must be accepted');

  fx.control.state.snapshot = snapshotFor([questionRow()], fx.getClock() - 60_000);
  await fx.sync.pollOnce();

  for (const ageMs of [60_001, 65_000, -1, -5_000]) {
    fx.control.state.snapshot = snapshotFor([questionRow()], fx.getClock() - ageMs);
    await assert.rejects(
      fx.sync.pollOnce(),
      { code: 'control_room_stale' },
      `expected control_room_stale for snapshot age ${ageMs}ms`,
    );
  }
});
