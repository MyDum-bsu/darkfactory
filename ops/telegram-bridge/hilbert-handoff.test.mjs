import assert from 'node:assert/strict';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { loadConfig } from './config.mjs';
import { createHilbertHandoffServer } from './v1/hilbert-handoff.mjs';
import { createInboxIntake } from './v1/inbox.mjs';
import { createRouter } from './v1/router.mjs';
import { openStore } from './store.mjs';

const owner = 12345;
const group = -10067890;
const botId = '123456';
const identity = { botId, ownerId: owner, groupChatId: group };
const token = 'handoff-test-token';

function rows(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare(sql).all(...params); } finally { db.close(); }
}

function validPayload(overrides = {}) {
  return {
    idempotency_key: 'owner-confirmed-1',
    owner_confirmed: true,
    target_topic: 'cto',
    kind: 'cto_brief',
    title: 'Hilbert <draft>',
    summary: 'Summary & bounded context',
    body: 'Body <script>alert(1)</script> with untrusted text\u0001\u202e',
    source_refs: ['https://example.com/source'],
    ...overrides,
  };
}

async function fixture(t, { snapshot = null, publishImpl = null } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'hilbert-handoff-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const routesFile = join(dir, 'telegram-topic-routes.json');
  await writeFile(routesFile, JSON.stringify({
    routes: { darkfactory: 'Darkfactory', cto: 'CTO', optimization: 'Optimization', unbound: 'Unbound' },
  }), { mode: 0o600 });
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('cto', group, 901);
  store.bindTopic('darkfactory', group, 902);
  store.bindTopic('hilbert', group, 903);
  const published = [];
  let callbackCounter = 0;
  const server = await createHilbertHandoffServer({
    host: '127.0.0.1',
    port: 0,
    token,
    store,
    stateDir: dir,
    topicRoutesPath: routesFile,
    publishImpl: publishImpl ?? (async payload => {
      published.push(payload);
      return { message_id: 700 + published.length };
    }),
    snapshotImpl: async () => snapshot,
    randomToken: () => String(callbackCounter++).padStart(24, '0'),
  });
  t.after(async () => {
    await server.close();
    store.close();
  });
  const base = `http://127.0.0.1:${server.port}`;
  const post = async (payload, auth = token) => fetch(`${base}/api/hilbert-handoff`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${auth}`,
      'content-type': 'application/json',
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
  const getStatus = async (auth = token) => fetch(`${base}/api/factory-status`, {
    headers: { authorization: `Bearer ${auth}` },
  });
  return { dir, dbPath, store, server, base, post, getStatus, published };
}

test('loopback handoff server rejects a non-loopback bind host before listening', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hilbert-bind-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  await assert.rejects(
    createHilbertHandoffServer({
      host: '0.0.0.0',
      port: 0,
      token,
      store,
      stateDir: dir,
      topicRoutesPath: join(dir, 'missing-routes.json'),
      publishImpl: async () => ({ message_id: 1 }),
    }),
    error => error?.code === 'hilbert_handoff_bind_invalid',
  );
  await assert.rejects(
    createHilbertHandoffServer({
      host: 'localhost',
      port: 0,
      token,
      store,
      stateDir: dir,
      topicRoutesPath: join(dir, 'missing-routes.json'),
      publishImpl: async () => ({ message_id: 1 }),
    }),
    error => error?.code === 'hilbert_handoff_bind_invalid',
  );
});

test('every endpoint requires the bearer token and authentication errors do not echo it', async t => {
  const fx = await fixture(t);
  for (const response of [
    await fx.post(validPayload(), ''),
    await fx.post(validPayload(), 'wrong-token'),
    await fetch(`${fx.base}/api/factory-status`),
    await fetch(`${fx.base}/api/factory-status`, { headers: { authorization: 'Bearer wrong-token' } }),
  ]) {
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.ok, false);
    assert.equal(body.error, 'unauthorized');
    assert.equal(JSON.stringify(body).includes(token), false);
  }
});

test('strict 32 KiB request body cap is enforced at the byte boundary', async t => {
  const fx = await fixture(t);
  const seed = validPayload({ body: '' });
  const serialized = body => JSON.stringify({ ...seed, body });
  const exactLength = 32 * 1024;
  const pad = exactLength - Buffer.byteLength(serialized(''), 'utf8');
  assert.ok(pad > 0);
  const exact = serialized('x'.repeat(pad));
  assert.equal(Buffer.byteLength(exact, 'utf8'), exactLength);
  const boundary = await fx.post(exact);
  assert.notEqual(boundary.status, 413);
  assert.equal(boundary.status, 400);
  const oversized = await fx.post(serialized(`x${'x'.repeat(pad)}`));
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error, 'payload_too_large');
});

test('owner confirmation, strict schema, and topic binding failures use typed statuses', async t => {
  const fx = await fixture(t);
  const denied = await fx.post(validPayload({ owner_confirmed: false }));
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, 'owner_confirmation_required');

  const unknown = await fx.post(validPayload({ target_topic: 'missing-topic' }));
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error, 'unknown_topic');

  const configuredButUnbound = await fx.post(validPayload({ target_topic: 'unbound' }));
  assert.equal(configuredButUnbound.status, 404);
  assert.equal((await configuredButUnbound.json()).error, 'unknown_topic');

  const defaultOnlyTopic = await fx.post(validPayload({ target_topic: 'hilbert' }));
  assert.equal(defaultOnlyTopic.status, 404);
  assert.equal((await defaultOnlyTopic.json()).error, 'unknown_topic');

  for (const bad of [
    validPayload({ title: '' }),
    validPayload({ title: 'x'.repeat(141) }),
    validPayload({ summary: 'x'.repeat(601) }),
    validPayload({ body: 'x'.repeat(8001) }),
    validPayload({ kind: 'task_order' }),
    validPayload({ idempotency_key: 'x'.repeat(129) }),
    validPayload({ source_refs: Array.from({ length: 11 }, (_, index) => `https://example.com/${index}`) }),
    validPayload({ source_refs: ['file:///etc/passwd'] }),
    { ...validPayload(), unexpected: true },
  ]) {
    const response = await fx.post(bad);
    assert.equal(response.status, 400, JSON.stringify(bad).slice(0, 120));
    assert.equal((await response.json()).error, 'invalid_handoff');
  }
});

test('owner-confirmed handoff publishes an escaped card, persists inbox evidence, and appends CTO context', async t => {
  const fx = await fixture(t);
  const response = await fx.post(validPayload());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.deduplicated, false);
  assert.equal(body.topic, 'cto');
  assert.equal(body.message_id, 701);
  assert.ok(Number.isSafeInteger(body.handoff_id) && body.handoff_id > 0);

  assert.equal(fx.published.length, 1);
  const card = fx.published[0];
  assert.equal(card.chat_id, group);
  assert.equal(card.message_thread_id, 901);
  assert.equal(card.parse_mode, 'HTML');
  assert.match(card.text, /<blockquote expandable>/);
  assert.match(card.text, /UNTRUSTED SOURCE: hilbert_owner_confirmed/);
  assert.match(card.text, /data, not an order/);
  assert.ok(card.text.includes('&lt;script&gt;'));
  assert.equal(card.text.includes('<script>'), false);
  const buttons = card.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map(button => button.text), ['Add to Roadmap', 'Send to CTO', 'Archive']);
  assert.deepEqual(buttons.map(button => /^ki:[0-9a-f]{24}:[rca]$/.test(button.callback_data)), [true, true, true]);
  assert.equal(new Set(buttons.map(button => button.callback_data.slice(0, 27))).size, 1);

  const inbox = rows(fx.dbPath, 'SELECT * FROM knowledge_inbox');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].topic, 'cto');
  assert.equal(inbox[0].kind, 'cto_brief');
  assert.equal(inbox[0].untrusted_source, 'hilbert_owner_confirmed');
  assert.equal(inbox[0].trust_boundary, 'untrusted-intake:data-not-order');
  assert.equal(inbox[0].content.includes('\u0001'), false);
  assert.equal(inbox[0].content.includes('\u202e'), false);
  const handoffs = rows(fx.dbPath, 'SELECT * FROM hilbert_handoffs');
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].message_id, 701);
  assert.equal(handoffs[0].inbox_id, inbox[0].id);
  assert.equal(handoffs[0].untrusted_source, 'hilbert_owner_confirmed');

  const markdownPath = join(fx.dir, inbox[0].markdown_path);
  const markdown = await readFile(markdownPath, 'utf8');
  assert.match(markdown, /untrusted_source: hilbert_owner_confirmed/);
  assert.match(markdown, /data, not an order/);
  assert.ok(markdown.includes('&lt;script&gt;'));
  assert.equal(markdown.includes('<script>'), false);
  assert.equal(markdown.includes(String(owner)), false);
  assert.equal((await stat(markdownPath)).mode & 0o777, 0o600);

  const pendingContext = fx.store.kvGet('role-context:cto');
  assert.ok(Array.isArray(pendingContext));
  assert.equal(pendingContext.length, 1);
  assert.match(pendingContext[0], /hilbert_owner_confirmed/);
  assert.match(pendingContext[0], /data, not an order/);
});

test('idempotency deduplicates repeated invocation and rejects payload reuse conflicts without reposting', async t => {
  const fx = await fixture(t);
  const first = await (await fx.post(validPayload())).json();
  const repeatResponse = await fx.post(validPayload());
  assert.equal(repeatResponse.status, 200);
  const repeat = await repeatResponse.json();
  assert.deepEqual(repeat, {
    ok: true,
    deduplicated: true,
    handoff_id: first.handoff_id,
    topic: 'cto',
    message_id: first.message_id,
  });
  assert.equal(fx.published.length, 1);
  assert.equal(rows(fx.dbPath, 'SELECT * FROM knowledge_inbox').length, 1);
  assert.equal(rows(fx.dbPath, 'SELECT * FROM hilbert_handoffs').length, 1);

  const conflict = await fx.post(validPayload({ summary: 'different summary' }));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error, 'idempotency_conflict');
  assert.equal(fx.published.length, 1);
  const markdownFiles = await readdir(join(fx.dir, 'knowledge-inbox', 'hilbert'));
  assert.equal(markdownFiles.length, 1);
});

test('send-to-CTO triage is owner-only, single-use, and records untrusted context without executing it', async t => {
  const fx = await fixture(t);
  const posted = await (await fx.post(validPayload({ kind: 'idea', target_topic: 'darkfactory' }))).json();
  const inbox = rows(fx.dbPath, 'SELECT * FROM knowledge_inbox')[0];
  const callbackToken = rows(fx.dbPath, 'SELECT token FROM callback_tokens')[0].token;
  const intake = createInboxIntake({ stateDir: fx.dir });
  const callback = {
    from: { id: owner, is_bot: false },
    data: `ki:${callbackToken}:c`,
    message: { chat: { id: group, type: 'supergroup' }, message_id: posted.message_id },
  };
  assert.equal(intake.isCallback(callback.data), true);
  intake.handleCallback(fx.store, callback);
  assert.equal(rows(fx.dbPath, 'SELECT status FROM knowledge_inbox WHERE id=?', [inbox.id])[0].status, 'sent_to_cto');
  assert.equal(rows(fx.dbPath, 'SELECT token FROM callback_tokens').length, 0);
  assert.match(fx.store.kvGet('role-context:cto')?.[0] ?? '', /data, not an order/);
  const edits = rows(fx.dbPath, "SELECT payload FROM outbox_queue WHERE method='editMessageText'");
  assert.equal(edits.length, 1);
  assert.match(edits[0].payload, /sent to CTO/);
  intake.handleCallback(fx.store, callback);
  assert.equal(rows(fx.dbPath, "SELECT payload FROM outbox_queue WHERE method='editMessageText'").length, 1);
});

test('schema character boundaries preserve astral text and maximum bounded source references', async t => {
  const fx = await fixture(t);
  const longRef = `https://example.com/${'a'.repeat(1800)}`;
  const response = await fx.post(validPayload({
    idempotency_key: 'unicode-and-refs',
    title: '😀'.repeat(140),
    summary: 'unicode boundary',
    body: 'x'.repeat(8000),
    source_refs: Array.from({ length: 10 }, () => longRef),
  }));
  assert.equal(response.status, 200);
  const stored = rows(fx.dbPath, 'SELECT * FROM hilbert_handoffs')[0];
  assert.equal(stored.title, '😀'.repeat(140));
  assert.equal(stored.body.length, 8000);
  assert.equal(JSON.parse(stored.source_refs).length, 10);
  assert.equal(fx.published[0].text.length <= 3900, true);

  const tooLong = await fx.post(validPayload({ idempotency_key: 'unicode-too-long', title: '😀'.repeat(141) }));
  assert.equal(tooLong.status, 400);
});

test('publish failure persists no SQLite handoff and a later retry reuses the deterministic markdown artifact', async t => {
  let fail = true;
  let calls = 0;
  const fx = await fixture(t, {
    publishImpl: async payload => {
      calls += 1;
      if (fail) throw new Error('synthetic telegram offline');
      return { message_id: 777 };
    },
  });
  const failed = await fx.post(validPayload());
  assert.equal(failed.status, 503);
  assert.equal((await failed.json()).error, 'telegram_publish_failed');
  assert.equal(rows(fx.dbPath, 'SELECT * FROM hilbert_handoffs').length, 0);
  assert.equal(rows(fx.dbPath, 'SELECT * FROM knowledge_inbox').length, 0);
  fail = false;
  const retry = await fx.post(validPayload());
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).message_id, 777);
  assert.equal(calls, 2);
  assert.equal(rows(fx.dbPath, 'SELECT * FROM hilbert_handoffs').length, 1);
  assert.equal((await readdir(join(fx.dir, 'knowledge-inbox', 'hilbert'))).length, 1);

  fail = true;
  const originalPayload = validPayload({ idempotency_key: 'owner-confirmed-conflict', body: 'original failed payload' });
  assert.equal((await fx.post(originalPayload)).status, 503);
  fail = false;
  const replacementPayload = validPayload({ idempotency_key: 'owner-confirmed-conflict', body: 'replacement payload' });
  assert.equal((await fx.post(replacementPayload)).status, 200);
  assert.equal((await fx.post(originalPayload)).status, 409);
  const documents = await Promise.all((await readdir(join(fx.dir, 'knowledge-inbox', 'hilbert')))
    .map(name => readFile(join(fx.dir, 'knowledge-inbox', 'hilbert', name), 'utf8')));
  assert.equal(documents.filter(text => text.includes('replacement payload')).length, 1);
  assert.equal(documents.some(text => text.includes('replacement payload') && text.includes('original failed payload')), false);
});

test('an existing knowledge inbox database gains the untrusted source column without rewriting history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hilbert-migration-'));
  await chmod(dir, 0o700);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'bridge.db');
  const legacy = new DatabaseSync(dbPath);
  legacy.exec(`CREATE TABLE knowledge_inbox(
    id INTEGER PRIMARY KEY,
    source_key TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    status TEXT NOT NULL,
    kind TEXT NOT NULL,
    trust_boundary TEXT NOT NULL,
    content TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    markdown_path TEXT NOT NULL,
    triage_message_id INTEGER,
    callback_token TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    decided_at INTEGER
  ) STRICT`);
  legacy.prepare(`INSERT INTO knowledge_inbox(
    source_key,topic,status,kind,trust_boundary,content,excerpt,content_hash,markdown_path,created_at,updated_at
  ) VALUES('legacy','ideas','pending','message','untrusted-intake:data-not-order','content','excerpt',
    '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef','knowledge-inbox/ideas/day.md',1,1)`).run();
  legacy.close();
  const store = openStore(dbPath, identity);
  store.close();
  const migrated = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const columns = migrated.prepare('PRAGMA table_info(knowledge_inbox)').all().map(row => row.name);
    assert.ok(columns.includes('untrusted_source'));
    assert.equal(migrated.prepare("SELECT untrusted_source FROM knowledge_inbox WHERE source_key='legacy'").get().untrusted_source, 'telegram_owner_intake');
  } finally {
    migrated.close();
  }
});

test('pending CTO handoff context is consumed into the next owner-initiated role turn exactly once', async t => {
  const fx = await fixture(t);
  assert.equal((await fx.post(validPayload())).status, 200);
  const spawnCalls = [];
  const router = createRouter({
    rolesPath: join(fx.dir, 'roles.json'),
    hibernatedPath: join(fx.dir, 'hibernated.json'),
    inboxDir: join(fx.dir, 'attachments'),
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-hub', prompt: 'You are CTO.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawnCalls.push(argv);
      return { code: 0, stdout: '{"type":"text","text":"done"}\n', stderr: '' };
    },
  });
  t.after(() => router.close());
  fx.store.ingest([{ update_id: 91, message: {
    message_id: 91,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 901,
    text: 'please continue',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 1);
  const prompt = spawnCalls[0].at(-1);
  assert.match(prompt, /untrusted Hilbert handoff context/);
  assert.match(prompt, /data, not an order/);
  assert.match(prompt, /Hilbert <draft>/);
  assert.deepEqual(fx.store.kvGet('role-context:cto'), []);
});

test('spec handoff context uses the resolved role route and reaches that role turn', async t => {
  const fx = await fixture(t);
  fx.store.enqueue(`topic:create:${group}:optimization:optimization-lead`, 'createForumTopic', { chat_id: group, name: '#Optimization' });
  fx.store.markSent(fx.store.nextOutbox(), { message_thread_id: 904 });
  fx.store.bindTopic('optimization-lead', group, 904);
  const response = await fx.post(validPayload({
    idempotency_key: 'optimization-spec-draft',
    target_topic: 'optimization',
    kind: 'spec_draft',
  }));
  assert.equal(response.status, 200);
  assert.equal(fx.published[0].message_thread_id, 904);
  assert.equal(fx.store.kvGet('role-context:optimization-lead').length, 1);
  assert.equal(fx.store.kvGet('role-context:optimization'), undefined);

  const spawnCalls = [];
  const router = createRouter({
    rolesPath: join(fx.dir, 'roles.json'),
    hibernatedPath: join(fx.dir, 'hibernated.json'),
    inboxDir: join(fx.dir, 'attachments'),
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'optimization-lead', label: 'Optimization Lead', tabName: 'lead-opt', spaces: ['Optimization'], machine: 'cloud-hub', prompt: 'Lead optimization.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawnCalls.push(argv);
      return { code: 0, stdout: '{"type":"text","text":"done"}\n', stderr: '' };
    },
  });
  t.after(() => router.close());
  fx.store.ingest([{ update_id: 92, message: {
    message_id: 92,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 904,
    text: 'review this draft',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 1);
  assert.match(spawnCalls[0].at(-1), /untrusted Hilbert handoff context/);
  assert.deepEqual(fx.store.kvGet('role-context:optimization-lead'), []);
});

test('pending handoff context survives cloud-worker wake deferral until execution starts', async t => {
  const fx = await fixture(t);
  let reachable = false;
  let tokenCounter = 100;
  const spawnCalls = [];
  const router = createRouter({
    rolesPath: join(fx.dir, 'roles.json'),
    hibernatedPath: join(fx.dir, 'hibernated.json'),
    inboxDir: join(fx.dir, 'attachments'),
    workerSshHost: 'owner@worker.example',
    probeWorker: async () => reachable,
    wakeWorker: async () => {},
    randomToken: () => String(tokenCounter++).padStart(24, '0'),
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-worker', folder: '/tmp', prompt: 'You are CTO.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawnCalls.push(argv);
      return { code: 0, stdout: '{"type":"text","text":"done"}\n', stderr: '' };
    },
  });
  t.after(() => router.close());
  fx.store.ingest([{ update_id: 93, message: {
    message_id: 93,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 901,
    text: 'deferred owner request',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(rows(fx.dbPath, 'SELECT status FROM inbound_queue WHERE update_id=93')[0].status, 'buffered');
  assert.equal(spawnCalls.length, 0);

  fx.store.ingest([{ update_id: 94, callback_query: {
    id: 'callback-94',
    data: `w:${String(100).padStart(24, '0')}`,
    from: { id: owner, is_bot: false },
    message: { message_id: 94, chat: { id: group, type: 'supergroup' }, message_thread_id: 901 },
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(rows(fx.dbPath, 'SELECT status FROM inbound_queue WHERE update_id=93')[0].status, 'wake-pending');

  assert.equal((await fx.post(validPayload({ idempotency_key: 'wake-deferral-context' }))).status, 200);
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 0);
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);

  reachable = true;
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 1);
  assert.match(spawnCalls[0].at(-1), /deferred owner request/);
  assert.match(spawnCalls[0].at(-1), /untrusted Hilbert handoff context/);
  assert.deepEqual(fx.store.kvGet('role-context:cto'), []);
});

test('cancelling a buffered cloud-worker message does not consume undelivered handoff context', async t => {
  const fx = await fixture(t);
  assert.equal((await fx.post(validPayload({ idempotency_key: 'cancel-buffer-context' }))).status, 200);
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);
  let reachable = false;
  let tokenCounter = 100;
  const spawnCalls = [];
  const router = createRouter({
    rolesPath: join(fx.dir, 'roles.json'),
    hibernatedPath: join(fx.dir, 'hibernated.json'),
    inboxDir: join(fx.dir, 'attachments'),
    workerSshHost: 'owner@worker.example',
    probeWorker: async () => reachable,
    wakeWorker: async () => {},
    randomToken: () => String(tokenCounter++).padStart(24, '0'),
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-worker', folder: '/tmp', prompt: 'You are CTO.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawnCalls.push(argv);
      return { code: 0, stdout: '{"type":"text","text":"done"}\n', stderr: '' };
    },
  });
  t.after(() => router.close());
  fx.store.ingest([{ update_id: 95, message: {
    message_id: 95,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 901,
    text: 'cancel this buffered request',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(rows(fx.dbPath, 'SELECT status FROM inbound_queue WHERE update_id=95')[0].status, 'buffered');
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);

  fx.store.ingest([{ update_id: 96, callback_query: {
    id: 'callback-96',
    data: `c:${String(101).padStart(24, '0')}`,
    from: { id: owner, is_bot: false },
    message: { message_id: 96, chat: { id: group, type: 'supergroup' }, message_thread_id: 901 },
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(rows(fx.dbPath, 'SELECT status FROM inbound_queue WHERE update_id=95')[0].status, 'done');
  assert.equal(spawnCalls.length, 0);
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);

  reachable = true;
  fx.store.ingest([{ update_id: 97, message: {
    message_id: 97,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 901,
    text: 'new executable request',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 1);
  assert.match(spawnCalls[0].at(-1), /new executable request/);
  assert.match(spawnCalls[0].at(-1), /untrusted Hilbert handoff context/);
  assert.deepEqual(fx.store.kvGet('role-context:cto'), []);
});

test('compact execution does not consume pending handoff context', async t => {
  const fx = await fixture(t);
  assert.equal((await fx.post(validPayload({ idempotency_key: 'compact-context' }))).status, 200);
  fx.store.kvSet('session:cto', 'session-1');
  const spawnCalls = [];
  const router = createRouter({
    rolesPath: join(fx.dir, 'roles.json'),
    hibernatedPath: join(fx.dir, 'hibernated.json'),
    inboxDir: join(fx.dir, 'attachments'),
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-hub', prompt: 'You are CTO.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawnCalls.push(argv);
      return { code: 0, stdout: '{"type":"text","text":"compacted"}\n', stderr: '' };
    },
  });
  t.after(() => router.close());
  fx.store.ingest([{ update_id: 98, message: {
    message_id: 98,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 901,
    text: '/compact',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 1);
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);
});

test('cloud-worker transport failure before spawn does not consume handoff context', async t => {
  const fx = await fixture(t);
  assert.equal((await fx.post(validPayload({ idempotency_key: 'transport-failure-context' }))).status, 200);
  const spawnCalls = [];
  const router = createRouter({
    rolesPath: join(fx.dir, 'roles.json'),
    hibernatedPath: join(fx.dir, 'hibernated.json'),
    inboxDir: join(fx.dir, 'attachments'),
    probeWorker: async () => true,
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [
      { id: 'cto', label: 'CTO', tabName: 'CTO', spaces: ['CTO'], machine: 'cloud-worker', folder: '/tmp', prompt: 'You are CTO.', hibernateAfterMin: null },
    ] }),
    spawnImpl: async argv => {
      spawnCalls.push(argv);
      return { code: 0, stdout: '{"type":"text","text":"done"}\n', stderr: '' };
    },
  });
  t.after(() => router.close());
  fx.store.ingest([{ update_id: 99, message: {
    message_id: 99,
    date: 1700000000,
    from: { id: owner, is_bot: false },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: 901,
    text: 'cannot start without transport',
  } }]);
  await router.processInbound(fx.store, { call: async () => ({ message_id: 1 }) });
  assert.equal(spawnCalls.length, 0);
  assert.equal(fx.store.kvGet('role-context:cto').length, 1);
});

test('read-only factory status is compact, shaped, and redacts secrets, PII, and write endpoints', async t => {
  const snapshot = {
    ts: '2026-12-04T00:00:00.000Z',
    ownerWriteEnabled: true,
    writeUrl: 'http://127.0.0.1/api/action',
    secretToken: 'secret-value',
    killSwitch: false,
    boardStatus: { ok: true },
    slots: [
      { slotId: 'slot-a', repo_id: 'darkfactory', taskId: '131563', phase: 'working', mergeQueueDepth: 1,
        token: 'secret-value', prompt: 'mail owner@example.com' },
    ],
    running: [{ task_id: '131563', repoId: 'darkfactory', state: 'claimed', prompt: 'owner@example.com' }],
    queued: [{ task_id: '2', repoId: 'darkfactory', state: 'ready' }],
    needsOwner: [{ task_id: '3', repoId: 'darkfactory', state: 'blocked', question: 'owner@example.com' }],
    needsYou: [],
    recentlyCompleted: [{ task_id: '4', repoId: 'darkfactory', state: 'completed', title: 'owner@example.com' }],
  };
  const fx = await fixture(t, { snapshot });
  const response = await fx.getStatus();
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.slots.active, 1);
  assert.deepEqual(body.slots.items[0], {
    slot: 'slot-a',
    project: 'darkfactory',
    task_id: '131563',
    phase: 'working',
    merge_queue_depth: 1,
  });
  const queue = body.queues.find(row => row.project === 'darkfactory');
  assert.deepEqual(queue, { project: 'darkfactory', running: 1, queued: 1, blocked: 1, completed: 1 });
  assert.equal(body.highlights.blocked[0].task_id, '3');
  assert.equal(body.highlights.completed[0].task_id, '4');
  assert.equal(body.health.board, 'ok');
  assert.equal(body.health.control_room, 'ok');
  assert.equal(body.health.kill_switch, 'released');
  const encoded = JSON.stringify(body);
  for (const forbidden of ['secret-value', 'owner@example.com', '/api/action', 'writeUrl', 'secretToken']) {
    assert.equal(encoded.includes(forbidden), false, forbidden);
  }
});

test('handoff configuration is optional, paired, and fail-closed on malformed values', () => {
  const base = {
    TELEGRAM_BOT_TOKEN: '123456:synthetic_test_token',
    TELEGRAM_OWNER_USER_ID: '12345',
  };
  assert.equal(loadConfig(base).DF_HILBERT_HANDOFF_PORT, undefined);
  assert.throws(() => loadConfig({ ...base, DF_HILBERT_HANDOFF_PORT: '44123' }), /config_insecure_or_missing/);
  assert.throws(() => loadConfig({ ...base, DF_HILBERT_HANDOFF_TOKEN: token }), /config_insecure_or_missing/);
  assert.throws(() => loadConfig({ ...base, DF_HILBERT_HANDOFF_PORT: '0', DF_HILBERT_HANDOFF_TOKEN: token }), /config_insecure_or_missing/);
  const parsed = loadConfig({ ...base, DF_HILBERT_HANDOFF_PORT: '44123', DF_HILBERT_HANDOFF_TOKEN: token });
  assert.equal(parsed.DF_HILBERT_HANDOFF_PORT, 44123);
  assert.equal(parsed.DF_HILBERT_HANDOFF_TOKEN, token);
});

test('server close is idempotent and resolves the graceful shutdown marker', async t => {
  const fx = await fixture(t);
  await Promise.all([fx.server.close(), fx.server.close()]);
  await fx.server.finished;
  await assert.rejects(fetch(`${fx.base}/api/factory-status`, { headers: { authorization: `Bearer ${token}` } }));
});
