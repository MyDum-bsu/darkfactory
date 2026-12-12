import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createAlertsRouter, extractSeedThreadRoutes, loadTopicRoutes, resolveBoundTopic, seedTopicRoutes, snapshotAlerts } from './v1/alerts-router.mjs';
import { automationPass } from './index.mjs';
import { createInboxIntake } from './v1/inbox.mjs';
import { MISSION_PROJECTS, createMissionPin, missionDigest, renderMissionAnchor } from './v1/mission-pin.mjs';
import { createRouter } from './v1/router.mjs';
import { openStore } from './store.mjs';
import { TelegramApi } from './telegram-api.mjs';

const owner = 12345;
const group = -10067890;
const botId = '123456';
const token = '123456:synthetic_test_token';
const identity = { botId, ownerId: owner, groupChatId: group };
const fixedNow = 1700000000000;

async function tempdir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'telegram-intake-'));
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

function message(updateId, { thread, text = null, caption = undefined, extra = {} }) {
  const body = {
    message_id: updateId * 10,
    date: 1700000000,
    from: { id: owner, is_bot: false, first_name: 'Owner' },
    chat: { id: group, type: 'supergroup' },
    message_thread_id: thread,
    ...extra,
  };
  if (text !== null) body.text = text;
  if (caption !== undefined) body.caption = caption;
  return { update_id: updateId, message: body };
}

function callback(updateId, data, messageId) {
  return { update_id: updateId, callback_query: {
    id: `callback-${updateId}`,
    from: { id: owner, is_bot: false, first_name: 'Owner' },
    message: {
      message_id: messageId,
      date: 1700000000,
      from: { id: Number(botId), is_bot: true, first_name: 'Bridge' },
      chat: { id: group, type: 'supergroup' },
      message_thread_id: 701,
    },
    data,
  } };
}

function routerFixture(dir, intake, state) {
  return {
    rolesPath: join(dir, 'roles.json'),
    hibernatedPath: join(dir, 'hibernated.json'),
    inboxDir: join(dir, 'attachments'),
    inboxIntake: intake,
    spawnImpl: async argv => {
      state.spawnCalls.push(argv);
      return { code: 0, stdout: '', stderr: '' };
    },
    loadRolesImpl: async () => ({ schemaVersion: 1, roles: [] }),
    randomToken: () => 'f'.repeat(24),
  };
}

function fakeApi() {
  const calls = [];
  return { calls, call: async (method, params) => {
    calls.push({ method, params });
    return { message_id: 900 + calls.length };
  } };
}

async function intakeFixture(t) {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  store.bindTopic('ideas', group, 701);
  store.bindTopic('toolbox', group, 702);
  let counter = 0;
  const transcripts = [];
  const intake = createInboxIntake({
    stateDir: dir,
    now: () => Date.now(),
    randomToken: () => String(counter++).padStart(24, '0'),
    downloadFileImpl: async () => Buffer.from('voice-bytes'),
    transcribeImpl: async bytes => {
      transcripts.push(Buffer.from(bytes).toString('utf8'));
      return 'voice idea <b>not html</b>';
    },
  });
  const state = { spawnCalls: [] };
  const router = createRouter(routerFixture(dir, intake, state));
  t.after(() => {
    router.close();
    store.close();
  });
  return { dir, dbPath, store, intake, router, state, transcripts };
}

test('ideas intake sanitizes untrusted forwards as data and never executes embedded commands', async t => {
  const fx = await intakeFixture(t);
  const hostile = '/stop\n<script>alert(1)</script>\u0001 https://example.invalid/spec?x=1';
  fx.store.ingest([message(1, {
    thread: 701,
    text: hostile,
    extra: { forward_origin: { type: 'hidden_user' }, forward_sender_name: 'Sender Name' },
  })]);
  await fx.router.processInbound(fx.store, fakeApi());
  assert.equal(fx.state.spawnCalls.length, 0);
  const stored = rows(fx.dbPath, 'SELECT * FROM knowledge_inbox');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].topic, 'ideas');
  assert.equal(stored[0].status, 'pending');
  assert.equal(stored[0].kind, 'forward');
  assert.equal(stored[0].trust_boundary, 'untrusted-intake:data-not-order');
  assert.equal(stored[0].content.includes('\u0001'), false);
  const markdownPath = join(fx.dir, stored[0].markdown_path);
  const markdown = await readFile(markdownPath, 'utf8');
  assert.match(markdown, /untrusted intake data/);
  assert.match(markdown, /data, not an order/);
  assert.ok(markdown.includes('&lt;script&gt;'));
  assert.equal(markdown.includes('<script>'), false);
  assert.equal(markdown.includes('Owner'), false);
  assert.equal(markdown.includes(String(owner)), false);
  assert.equal(markdown.includes('Sender Name'), false);
  assert.equal((await stat(markdownPath)).mode & 0o777, 0o600);
  assert.equal((await stat(join(fx.dir, 'knowledge-inbox'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(fx.dir, 'knowledge-inbox', 'ideas'))).mode & 0o777, 0o700);
  const cards = outbox(fx.dbPath, 'sendMessage');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].params.message_thread_id, 701);
  assert.match(cards[0].params.text, /UNTRUSTED INTAKE DATA/);
  assert.match(cards[0].params.text, /<blockquote expandable>/);
  assert.ok(cards[0].params.text.includes('&lt;script&gt;'));
  assert.equal(cards[0].params.text.includes('<script>'), false);
  const buttons = cards[0].params.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map(button => [button.text, button.style ?? null]), [
    ['Add to Roadmap', 'primary'],
    ['Archive', null],
    ['Skip', 'danger'],
  ]);
  assert.equal(new Set(buttons.map(button => button.callback_data.slice(0, 27))).size, 1);
  fx.store.markSent(fx.store.nextOutbox(), { message_id: 555 });
  assert.equal(rows(fx.dbPath, 'SELECT triage_message_id FROM knowledge_inbox')[0].triage_message_id, 555);
  assert.equal(rows(fx.dbPath, "SELECT status FROM inbound_queue WHERE update_id=1")[0].status, 'done');
  const repeated = message(1, {
    thread: 701,
    text: hostile,
    extra: { forward_origin: { type: 'hidden_user' }, forward_sender_name: 'Sender Name' },
  }).message;
  await fx.intake.handleMessage(fx.store, fakeApi(), repeated, 1);
  assert.equal(rows(fx.dbPath, 'SELECT * FROM knowledge_inbox').length, 1);
  assert.equal(outbox(fx.dbPath, 'sendMessage').length, 1);
  const reread = await readFile(markdownPath, 'utf8');
  assert.equal(reread.split('untrusted intake data').length - 1, 1);
});

test('voice intake persists transcripts without file metadata or automatic execution', async t => {
  const fx = await intakeFixture(t);
  fx.store.ingest([message(1, {
    thread: 702,
    extra: { voice: { file_id: 'voice-file', file_size: 128, mime_type: 'audio/ogg' } },
  })]);
  await fx.router.processInbound(fx.store, fakeApi());
  assert.deepEqual(fx.transcripts, ['voice-bytes']);
  assert.equal(fx.state.spawnCalls.length, 0);
  const stored = rows(fx.dbPath, 'SELECT * FROM knowledge_inbox');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].kind, 'voice transcript');
  assert.equal(stored[0].content, 'voice idea <b>not html</b>');
  const markdown = await readFile(join(fx.dir, stored[0].markdown_path), 'utf8');
  assert.equal(markdown.includes('voice-file'), false);
  assert.ok(markdown.includes('&lt;b&gt;not html&lt;/b&gt;'));
});

test('triage buttons are owner-bound single-use atomic roadmap archive and skip transitions', async t => {
  const fx = await intakeFixture(t);
  fx.store.ingest([
    message(1, { thread: 701, text: 'roadmap candidate' }),
    message(2, { thread: 701, text: 'archive candidate' }),
    message(3, { thread: 701, text: 'skip candidate' }),
  ]);
  await fx.router.processInbound(fx.store, fakeApi());
  assert.equal(rows(fx.dbPath, 'SELECT * FROM knowledge_inbox').length, 3);
  const clicks = [
    [11, `ki:${'0'.repeat(24)}:r`, 'roadmap'],
    [12, `ki:${'0'.repeat(23)}1:a`, 'archived'],
    [13, `ki:${'0'.repeat(23)}2:s`, 'skipped'],
  ];
  for (const [updateId, data, expected] of clicks) {
    fx.store.ingest([callback(updateId, data, 500 + updateId)]);
    await fx.router.processInbound(fx.store, fakeApi());
    assert.equal(rows(fx.dbPath, 'SELECT status FROM knowledge_inbox WHERE id=?', [updateId - 10])[0].status, expected);
    assert.ok(rows(fx.dbPath, 'SELECT decided_at FROM knowledge_inbox WHERE id=?', [updateId - 10])[0].decided_at > 0);
  }
  assert.equal(rows(fx.dbPath, 'SELECT * FROM callback_tokens').length, 0);
  assert.equal(outbox(fx.dbPath, 'editMessageText').length, 3);
  fx.store.ingest([callback(14, `ki:${'0'.repeat(24)}:r`, 511)]);
  await fx.router.processInbound(fx.store, fakeApi());
  assert.equal(outbox(fx.dbPath, 'editMessageText').length, 3);
  assert.deepEqual(rows(fx.dbPath, 'SELECT status FROM knowledge_inbox ORDER BY id').map(row => row.status), ['roadmap', 'archived', 'skipped']);
});

test('topic route defaults map project channels and use Alerts only for fallback or host scope', async t => {
  const dir = await tempdir(t);
  const routes = loadTopicRoutes(join(dir, 'missing.json'));
  assert.equal(routes.darkfactory.topic, 'darkfactory');
  assert.equal(routes['iva-bot'].topic, 'hilbert');
  assert.equal(routes.hilbert.topic, 'hilbert');
  assert.equal(routes['personal-intel'].topic, 'personal-intel');
  const routesFile = join(dir, 'telegram-topic-routes.json');
  await writeFile(routesFile, JSON.stringify({
    routes: { darkfactory: 'Darkfactory', 'iva-bot': 'Hilbert', 'personal-intel': 'Personal Intel' },
  }));
  const displayRoutes = loadTopicRoutes(routesFile);
  assert.equal(displayRoutes.darkfactory.topic, 'darkfactory');
  assert.equal(displayRoutes['personal-intel'].topic, 'personal-intel');
  const configuredRouter = createAlertsRouter({ routesPath: routesFile, now: () => fixedNow });
  assert.equal(configuredRouter.resolveTopic({ project: 'iva-bot' }), 'hilbert');
  const router = createAlertsRouter({ routesPath: join(dir, 'missing.json'), now: () => fixedNow });
  assert.equal(router.resolveTopic({ channel: 'darkfactory/friction' }), 'darkfactory');
  assert.equal(router.resolveTopic({ project: 'iva-bot' }), 'hilbert');
  assert.equal(router.resolveTopic({ project: 'personal-intel' }), 'personal-intel');
  assert.throws(() => router.resolveTopic({ project: 'unknown-project' }), { code: 'alert_project_unrouted' });
  assert.equal(router.resolveTopic({ scope: 'host', host: 'cloud-worker' }), 'alerts');
  const merged = snapshotAlerts({
    needsYou: [{ taskId: '9', state: 'owner_decision', title: 'same decision' }],
    needsOwner: [{ taskId: '9', epoch: 4, state: 'owner_decision', title: 'same decision' }],
  });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].epochKey, '4');
});

test('alerts dedupe per task epoch state, route per project, and emit one resolved update', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  for (const [route, thread] of [['hilbert', 801], ['personal-intel', 802], ['alerts', 899]]) {
    store.bindTopic(route, group, thread);
  }
  store.enqueue(`topic:create:${group}:optimization:optimization-lead`, 'createForumTopic', { chat_id: group, name: '#Optimization' });
  store.markSent(store.nextOutbox(), { message_thread_id: 803 });
  store.bindTopic('optimization-lead', group, 803);
  assert.deepEqual(resolveBoundTopic(store, 'optimization'), { chatId: group, threadId: 803, route: 'optimization-lead' });
  const router = createAlertsRouter({ now: () => fixedNow });
  const active = [
    { taskId: '42', epoch: 4, state: 'blocked', project: 'iva-bot', title: 'Hilbert blocked <x>', message: 'Need owner input' },
    { taskId: '77', epoch: 1, state: 'blocked', project: 'personal-intel', title: 'Personal blocked', message: 'Review evidence' },
  ];
  assert.deepEqual(router.syncAlerts(store, active), { sent: 2, resolved: 0, active: 2, errors: [] });
  assert.deepEqual(router.syncAlerts(store, active), { sent: 0, resolved: 0, active: 2, errors: [] });
  let sends = outbox(dbPath, 'sendMessage');
  assert.equal(sends.length, 2);
  assert.deepEqual(sends.map(row => row.params.message_thread_id).sort(), [801, 802]);
  assert.ok(sends[0].params.text.includes('&lt;x&gt;'));
  assert.equal(rows(dbPath, "SELECT * FROM alert_dedupe WHERE status='active'").length, 2);
  assert.deepEqual(router.syncAlerts(store, []), { sent: 0, resolved: 2, active: 0, errors: [] });
  assert.deepEqual(router.syncAlerts(store, []), { sent: 0, resolved: 0, active: 0, errors: [] });
  sends = outbox(dbPath, 'sendMessage');
  assert.equal(sends.length, 4);
  const resolved = sends.slice(2);
  assert.deepEqual(resolved.map(row => row.params.message_thread_id).sort(), [801, 802]);
  assert.ok(resolved.every(row => row.params.text.startsWith('Resolved: #')));
  assert.equal(rows(dbPath, "SELECT * FROM alert_dedupe WHERE status='resolved'").length, 2);
  const hostAlert = { scope: 'host', host: 'cloud-worker', code: 'disk_pressure', title: 'Host disk pressure', message: 'Free disk is low' };
  assert.equal(router.syncAlerts(store, [hostAlert], { complete: false }).sent, 1);
  assert.equal(router.syncAlerts(store, [hostAlert], { complete: false }).sent, 0);
  const hostSends = outbox(dbPath, 'sendMessage').slice(4);
  assert.equal(hostSends.length, 1);
  assert.equal(hostSends[0].params.message_thread_id, 899);
  const mixed = router.syncAlerts(store, [
    { taskId: '88', epoch: 1, state: 'blocked', project: 'unknown-project', title: 'Unrouted', message: 'No route' },
    { taskId: '89', epoch: 1, state: 'blocked', project: 'personal-intel', title: 'Routed', message: 'Still delivered' },
  ], { complete: false });
  assert.equal(mixed.sent, 1);
  assert.equal(mixed.active, 1);
  assert.deepEqual(mixed.errors, [{ taskId: '88', code: 'alert_project_unrouted' }]);
  const mixedSends = outbox(dbPath, 'sendMessage');
  assert.equal(mixedSends.at(-1).params.message_thread_id, 802);
});




test('snapshot board alert rows merge project epoch and state across control-room shapes', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  const snapshot = {
    needsYou: [{ taskId: '42', project: 'darkfactory', title: 'Fix build', prompt: 'L2 failed' }],
    needsOwner: [{ task_id: '42', state: 'blocked', epoch: 4, title: 'Fix build', labels: { repo_id: 'darkfactory' }, evidence: 'L2 failed' }],
    boardExplorer: { projects: [{ id: 'darkfactory', lanes: {
      running: [], ready: [], needsOwner: [],
      blocked: [{ id: '42', channel: 'darkfactory', state: 'blocked', repoId: 'darkfactory', title: 'Fix build' }],
    } }] },
  };
  const merged = snapshotAlerts(snapshot);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].taskId, '42');
  assert.equal(merged[0].epochKey, '4');
  assert.equal(merged[0].state, 'blocked');
  assert.equal(merged[0].project, 'darkfactory');
  const router = createAlertsRouter({ now: () => fixedNow });
  assert.deepEqual(router.processSnapshot(store, snapshot), { sent: 1, resolved: 0, active: 1, errors: [] });
  const sends = outbox(dbPath, 'sendMessage');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].params.message_thread_id, 901);
  assert.equal(rows(dbPath, 'SELECT epoch_key,state,project FROM alert_dedupe')[0].epoch_key, '4');
});

test('awaiting owner answers keep their real state instead of splitting into a phantom blocked alert', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  const snapshot = {
    needsYou: [{ taskId: '43', project: 'darkfactory', title: 'Decision needed', prompt: 'Choose an option' }],
    needsOwner: [{ task_id: '43', state: 'awaiting_answer', epoch: 5, title: 'Decision needed', labels: { repo_id: 'darkfactory' }, question: 'Choose an option' }],
    boardExplorer: { projects: [{ id: 'darkfactory', lanes: {
      running: [], ready: [], blocked: [],
      needsOwner: [{ id: '43', channel: 'darkfactory', state: 'blocked', repoId: 'darkfactory', title: 'Decision needed' }],
    } }] },
  };
  const merged = snapshotAlerts(snapshot);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].epochKey, '5');
  assert.equal(merged[0].state, 'awaiting_answer');
  assert.equal(merged[0].project, 'darkfactory');
  const routed = createAlertsRouter({ now: () => fixedNow }).processSnapshot(store, snapshot);
  assert.deepEqual(routed, { sent: 1, resolved: 0, active: 1, errors: [] });
  assert.equal(outbox(dbPath, 'sendMessage').length, 1);
  assert.equal(rows(dbPath, 'SELECT * FROM alert_dedupe').length, 1);
  assert.equal(rows(dbPath, 'SELECT state FROM alert_dedupe')[0].state, 'awaiting_answer');
});

test('a reactivated alert is emitted again without colliding with the first incident key', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  const router = createAlertsRouter({ now: () => fixedNow });
  const alert = { taskId: '60', epoch: 3, state: 'blocked', project: 'darkfactory', title: 'Repeatable block', message: 'Recurred' };
  assert.equal(router.syncAlerts(store, [alert], { complete: false }).sent, 1);
  assert.equal(router.syncAlerts(store, [], { complete: true }).resolved, 1);
  assert.equal(router.syncAlerts(store, [alert], { complete: false }).sent, 1);
  const keys = rows(dbPath, "SELECT job_key FROM outbox_queue WHERE method='sendMessage' ORDER BY id").map(row => row.job_key);
  assert.equal(keys.length, 3);
  assert.notEqual(keys[0], keys[2]);
  assert.equal(rows(dbPath, 'SELECT incident FROM alert_dedupe')[0].incident, 2);
});

test('board outage is a cross-project alert without clearing project dedupe state', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  store.bindTopic('alerts', group, 899);
  const router = createAlertsRouter({ now: () => fixedNow });
  const projectAlert = { taskId: '50', epoch: 2, state: 'blocked', project: 'darkfactory', title: 'Project blocked', message: 'Needs owner' };
  assert.equal(router.syncAlerts(store, [projectAlert], { complete: false }).sent, 1);
  const outage = { boardStatus: { ok: false, code: 'board_down', status: 'unavailable' }, boardExplorer: { projects: [] } };
  assert.equal(router.processSnapshot(store, outage).sent, 1);
  assert.equal(rows(dbPath, "SELECT * FROM alert_dedupe WHERE status='active'").length, 2);
  let sends = outbox(dbPath, 'sendMessage');
  assert.equal(sends.at(-1).params.message_thread_id, 899);
  assert.match(sends.at(-1).params.text, /Board unavailable/);
  const healthy = { boardStatus: { ok: true }, boardExplorer: { projects: [] }, needsYou: [], needsOwner: [] };
  const cleared = router.processSnapshot(store, healthy);
  assert.equal(cleared.resolved, 2);
  sends = outbox(dbPath, 'sendMessage');
  assert.equal(sends.filter(row => row.params.text.startsWith('Resolved: #50')).length, 1);
  assert.equal(sends.filter(row => row.params.text.startsWith('Resolved: #board:control-room')).length, 1);
});

function missionSnapshot(extraReady = false) {
  return {
    missions: { darkfactory: 'Ship the owner-verified factory cockpit' },
    boardExplorer: { projects: [{
      id: 'darkfactory',
      mission: 'ignored when explicit mission exists',
      lanes: {
        running: [{ id: '2', title: 'Active <card>', state: 'running' }],
        needsOwner: [],
        ready: extraReady
          ? [{ id: '3', title: 'Ready card', state: 'ready' }, { id: '4', title: 'Second ready', state: 'ready' }]
          : [{ id: '3', title: 'Ready card', state: 'ready' }],
        blocked: [{ id: '5', title: 'Blocked card', state: 'blocked', epoch: 1, blocked: { kind: 'dependency', dependency: '3' } }],
        completed: [],
      },
    }] },
  };
}

test('mission anchor render is deterministic compact escaped and summarizes the task DAG', () => {
  const first = renderMissionAnchor('darkfactory', missionSnapshot(), {});
  const second = renderMissionAnchor('darkfactory', missionSnapshot(), {});
  assert.equal(first, second);
  assert.match(first, /Mission anchor · Darkfactory/);
  assert.match(first, /active 1 · ready 1 · blocked 1/);
  assert.match(first, /#5 depends on #3/);
  assert.ok(first.includes('Active &lt;card&gt;'));
  assert.equal(first.includes('Active <card>'), false);
  assert.equal(missionDigest(first).length, 64);
});

test('mission pin sends one quiet pinned anchor then edits it in place only on digest change', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  const calls = [];
  const api = { call: async (method, params) => {
    calls.push({ method, params });
    return method === 'sendMessage' ? { message_id: 77 } : true;
  } };
  const pin = createMissionPin({ now: () => fixedNow });
  const created = await pin.refreshProject(store, api, missionSnapshot(), 'darkfactory');
  assert.equal(created.status, 'pinned');
  assert.equal(calls.map(call => call.method).join(','), 'sendMessage,pinChatMessage');
  assert.equal(calls[1].params.disable_notification, true);
  assert.equal(calls[1].params.message_id, 77);
  const before = calls.length;
  assert.equal((await pin.refreshProject(store, api, missionSnapshot(), 'darkfactory')).status, 'unchanged');
  assert.equal(calls.length, before);
  assert.equal((await pin.refreshProject(store, api, missionSnapshot(true), 'darkfactory')).status, 'edited');
  assert.deepEqual(calls.slice(before).map(call => call.method), ['editMessageText']);
  assert.equal(calls.at(-1).params.message_id, 77);
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, 1);
  assert.equal(calls.filter(call => call.method === 'pinChatMessage').length, 1);
  store.bindTopic('hilbert', group, 902);
  await pin.refreshProject(store, api, { missions: { 'iva-bot': 'Hilbert mission' }, boardExplorer: { projects: [] } }, 'iva-bot');
  const sendsAfterIva = calls.filter(call => call.method === 'sendMessage').length;
  await pin.refreshProject(store, api, { missions: { hilbert: 'Hilbert mission' }, boardExplorer: { projects: [] } }, 'hilbert');
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, sendsAfterIva);
  await assert.rejects(pin.refreshProject(store, api, missionSnapshot(), 'personal-intel'), { code: 'mission_topic_unbound' });
});




test('mission refresh aggregates iva-bot tasks and mission metadata into the shared Hilbert anchor', async t => {
  const dir = await tempdir(t);
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  store.bindTopic('hilbert', group, 902);
  const calls = [];
  const api = { call: async (method, params) => {
    calls.push({ method, params });
    return method === 'sendMessage' ? { message_id: 91 } : true;
  } };
  const snapshot = {
    missions: { 'iva-bot': 'Hilbert mission' },
    boardExplorer: { projects: [{ id: 'iva-bot', lanes: {
      running: [{ id: '1', title: 'Active task' }],
      ready: [], blocked: [], needsOwner: [],
    } }] },
  };
  const result = await createMissionPin({ now: () => fixedNow }).refresh(store, api, snapshot);
  const hilbert = result.results.find(row => row.project === 'hilbert');
  assert.equal(hilbert.status, 'pinned');
  const sent = calls.find(call => call.method === 'sendMessage');
  assert.equal(sent.params.message_thread_id, 902);
  assert.match(sent.params.text, /Mission: Hilbert mission/);
  assert.match(sent.params.text, /active 1 · ready 0 · blocked 0/);
  assert.match(sent.params.text, /Active #1 Active task/);
});

test('mission pin retries the same sent anchor after a pin failure instead of spamming a new message', async t => {
  const dir = await tempdir(t);
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  const calls = [];
  let failPin = true;
  const api = { call: async (method, params) => {
    calls.push({ method, params });
    if (method === 'pinChatMessage' && failPin) throw Object.assign(new Error('offline'), { code: 'telegram_unavailable' });
    return method === 'sendMessage' ? { message_id: 78 } : true;
  } };
  const pin = createMissionPin({ now: () => fixedNow });
  await assert.rejects(pin.refreshProject(store, api, missionSnapshot(), 'darkfactory'), { code: 'telegram_unavailable' });
  failPin = false;
  const retried = await pin.refreshProject(store, api, missionSnapshot(), 'darkfactory');
  assert.equal(retried.status, 'pinned');
  assert.equal(retried.messageId, 78);
  assert.equal(calls.filter(call => call.method === 'sendMessage').length, 1);
  assert.equal(calls.filter(call => call.method === 'pinChatMessage').length, 2);
});


test('mission pin records a successful edit before retrying a failed pin', async t => {
  const dir = await tempdir(t);
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  const snapshot = missionSnapshot(true);
  const digest = missionDigest(renderMissionAnchor('darkfactory', snapshot, {}));
  store.upsertMissionPin({
    project: 'darkfactory', chatId: group, threadId: 901, messageId: 88,
    digest: '0'.repeat(64), pinned: false, updatedAt: fixedNow,
  });
  const calls = [];
  let failPin = true;
  const api = { call: async (method, params) => {
    calls.push(method);
    if (method === 'pinChatMessage' && failPin) throw Object.assign(new Error('offline'), { code: 'telegram_unavailable' });
    return method === 'sendMessage' ? { message_id: 88 } : true;
  } };
  const pin = createMissionPin({ now: () => fixedNow });
  await assert.rejects(pin.refreshProject(store, api, snapshot, 'darkfactory'), { code: 'telegram_unavailable' });
  assert.equal(store.missionPin('darkfactory').digest, digest);
  assert.equal(store.missionPin('darkfactory').pinned, false);
  failPin = false;
  const retried = await pin.refreshProject(store, api, snapshot, 'darkfactory');
  assert.equal(retried.status, 'pinned');
  assert.equal(calls.filter(method => method === 'editMessageText').length, 1);
  assert.equal(calls.filter(method => method === 'pinChatMessage').length, 2);
});

test('index automation pass consumes one control-room snapshot through alerts and mission wiring', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  store.bindTopic('alerts', group, 899);
  const calls = [];
  const api = { call: async (method, params) => {
    calls.push({ method, params });
    return method === 'sendMessage' ? { message_id: 88 } : true;
  } };
  const snapshot = { ...missionSnapshot(), needsYou: [], needsOwner: [], alerts: [],
    fleetTelemetry: { anomalies: [{ kind: 'disk_pressure', severity: 'warn', host: 'worker-1', message: 'worker-1 disk usage 90% >= 85%' }] } };
  const alertsRouter = createAlertsRouter({ now: () => fixedNow });
  const missionPin = createMissionPin({ now: () => fixedNow });
  const wired = await automationPass(store, api, alertsRouter, missionPin, async () => snapshot);
  assert.equal(wired, true);
  assert.deepEqual(calls.map(call => call.method), ['sendMessage', 'pinChatMessage']);
  assert.equal(calls[0].params.message_thread_id, 901);
  const alertSends = outbox(dbPath, 'sendMessage');
  assert.equal(alertSends.length, 2);
  assert.equal(alertSends[0].params.message_thread_id, 899);
  assert.match(alertSends[0].params.text, /disk_pressure/);
  assert.equal(alertSends[1].params.message_thread_id, 901);
  const cleared = { ...snapshot, fleetTelemetry: { anomalies: [] } };
  assert.equal(await automationPass(store, api, alertsRouter, missionPin, async () => cleared), true);
  const resolved = outbox(dbPath, 'sendMessage');
  assert.equal(resolved.length, 3);
  assert.equal(resolved[2].params.message_thread_id, 899);
  assert.match(resolved[2].params.text, /^Resolved: /);
});

test('TelegramApi allows pinChatMessage with disable_notification payload', async () => {
  const calls = [];
  const api = new TelegramApi(token, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { status: 200, json: async () => ({ ok: true, result: true }) };
    },
    sleep: async () => {},
  });
  assert.equal(await api.call('pinChatMessage', { chat_id: group, message_id: 77, disable_notification: true }), true);
  assert.match(calls[0].url, /pinChatMessage$/);
  assert.deepEqual(JSON.parse(calls[0].init.body), { chat_id: group, message_id: 77, disable_notification: true });
});

test('mixed-schema topic routes parse numeric string and object entries with exact seed output', async t => {
  const dir = await tempdir(t);
  for (const container of ['topics', 'routes', 'projects']) {
    const routesFile = join(dir, `${container}.json`);
    await writeFile(routesFile, JSON.stringify({
      version: 1,
      chat_id: String(group),
      bot_id: botId,
      missions: { darkfactory: 'Owner mission' },
      [container]: {
        Darkfactory: 11,
        Ideas: 2,
        'LH Interview Coach': 88,
        'Iva Bot': 99,
        'Toolbox/Archive': 66,
        'Double  Space': 67,
        coach_alias: '#LH Coach',
        object_lane: { message_thread_id: 44 },
        explicit: { topic: '#Darkfactory', threadId: 11, mission: 'Explicit mission' },
      },
    }), { mode: 0o600 });
    const routes = loadTopicRoutes(routesFile);
    assert.deepEqual(routes.darkfactory, { topic: 'darkfactory', threadId: 11, mission: 'Owner mission' });
    assert.deepEqual(routes.ideas, { topic: 'ideas', threadId: 2 });
    assert.deepEqual(routes['lh-interview-coach'], { topic: 'lh-coach', threadId: 88 });
    assert.deepEqual(routes['lh-coach'], { topic: 'lh-coach' });
    assert.deepEqual(routes['iva-bot'], { topic: 'hilbert', threadId: 99 });
    assert.deepEqual(routes.hilbert, { topic: 'hilbert' });
    assert.deepEqual(routes.toolbox, { topic: 'toolbox', threadId: 66 });
    assert.deepEqual(routes['double-space'], { topic: 'double-space', threadId: 67 });
    assert.deepEqual(routes['coach-alias'], { topic: 'lh-coach' });
    assert.deepEqual(routes['object-lane'], { topic: 'object-lane', threadId: 44 });
    assert.deepEqual(routes.explicit, { topic: 'darkfactory', threadId: 11, mission: 'Explicit mission' });
    assert.equal(routes['lh-interview-coach'].topic, 'lh-coach');
    assert.equal(routes['lh-coach'].topic, 'lh-coach');
    assert.equal(routes['iva-bot'].topic, 'hilbert');
    assert.deepEqual(extractSeedThreadRoutes(routesFile), {
      chatId: group,
      entries: [
        { route: 'darkfactory', threadId: 11 },
        { route: 'ideas', threadId: 2 },
        { route: 'lh-coach', threadId: 88 },
        { route: 'hilbert', threadId: 99 },
        { route: 'toolbox', threadId: 66 },
        { route: 'double-space', threadId: 67 },
        { route: 'object-lane', threadId: 44 },
      ],
    });
  }
  assert.deepEqual(extractSeedThreadRoutes(join(dir, 'missing.json')), { chatId: null, entries: [] });
});

test('mixed-schema topic routes reject malformed entries and unsafe seeding input', async t => {
  const dir = await tempdir(t);
  const invalidDocuments = [
    { topics: { Bad: '' } },
    { topics: { Bad: 0 } },
    { topics: { Bad: -1 } },
    { topics: { Bad: 1.5 } },
    { topics: { Bad: [11] } },
    { topics: { Bad: { topic: 'valid', mission: '' } } },
    { topics: { Bad: { topic: 'valid', mission: 7 } } },
    { topics: { Bad: { threadId: 11, message_thread_id: 12 } } },
    { topics: { Bad: { message_thread_id: 0 } } },
    { topics: { Bad: { topic: '' } } },
  ];
  for (const [index, document] of invalidDocuments.entries()) {
    const path = join(dir, `invalid-${index}.json`);
    await writeFile(path, JSON.stringify(document), { mode: 0o600 });
    assert.throws(() => loadTopicRoutes(path), error => error?.code === 'topic_routes_invalid');
    assert.throws(() => extractSeedThreadRoutes(path), error => error?.code === 'topic_routes_invalid');
  }
  const malformed = join(dir, 'malformed.json');
  await writeFile(malformed, '{not-json', { mode: 0o600 });
  assert.throws(() => loadTopicRoutes(malformed), error => error?.code === 'topic_routes_invalid');

  const conflict = join(dir, 'conflict.json');
  await writeFile(conflict, JSON.stringify({
    chat_id: group,
    topics: { Darkfactory: 11, explicit: { topic: '#Darkfactory', threadId: 12 } },
  }), { mode: 0o600 });
  assert.throws(() => extractSeedThreadRoutes(conflict), error => error?.code === 'topic_routes_invalid');

  const missingChat = join(dir, 'missing-chat.json');
  await writeFile(missingChat, JSON.stringify({ topics: { Darkfactory: 11 } }), { mode: 0o600 });
  const zeroChat = join(dir, 'zero-chat.json');
  await writeFile(zeroChat, JSON.stringify({ chat_id: 0, topics: { Darkfactory: 11 } }), { mode: 0o600 });
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  assert.throws(() => seedTopicRoutes(store, missingChat), error => error?.code === 'topic_routes_invalid');
  assert.throws(() => seedTopicRoutes(store, zeroChat), error => error?.code === 'topic_routes_invalid');
  assert.equal(store.topicForThread(group, 11), null);
});

test('seedTopicRoutes binds configured numeric topics once and mission pin skips a frozen unbound topic', async t => {
  const dir = await tempdir(t);
  const routesFile = join(dir, 'telegram-topic-routes.json');
  await writeFile(routesFile, JSON.stringify({
    chat_id: group,
    topics: { Darkfactory: 11, Ideas: 2, 'LH Interview Coach': 88 },
  }), { mode: 0o600 });
  const store = openStore(join(dir, 'bridge.db'), identity);
  t.after(() => store.close());
  assert.deepEqual(seedTopicRoutes(store, routesFile), {
    chatId: group,
    entries: [
      { route: 'darkfactory', threadId: 11 },
      { route: 'ideas', threadId: 2 },
      { route: 'lh-coach', threadId: 88 },
    ],
  });
  assert.equal(store.topicForThread(group, 11), 'darkfactory');
  assert.equal(store.topicForThread(group, 2), 'ideas');
  assert.equal(store.topicForThread(group, 88), 'lh-coach');
  assert.equal(store.routesForChat(group).length, 3);
  seedTopicRoutes(store, routesFile);
  assert.equal(store.routesForChat(group).length, 3);
  assert.equal(MISSION_PROJECTS.includes('lh-coach'), true);

  const calls = [];
  const api = { call: async (method, params) => {
    calls.push({ method, params });
    return method === 'sendMessage' ? { message_id: 99 } : true;
  } };
  const frozenStore = openStore(join(dir, 'frozen.db'), identity);
  t.after(() => frozenStore.close());
  const pin = createMissionPin({ routesPath: routesFile, now: () => fixedNow });
  const skipped = await pin.refreshProject(frozenStore, api, missionSnapshot(), 'darkfactory');
  assert.deepEqual(skipped, { project: 'darkfactory', status: 'skipped', reason: 'mission_topic_unbound' });
  const aliasSkipped = await pin.refreshProject(frozenStore, api, missionSnapshot(), 'lh-interview-coach');
  assert.deepEqual(aliasSkipped, { project: 'lh-coach', status: 'skipped', reason: 'mission_topic_unbound' });
  assert.equal(calls.length, 0);
  const refreshed = await pin.refresh(frozenStore, api, missionSnapshot());
  assert.deepEqual(refreshed.results.find(row => row.project === 'darkfactory'), {
    project: 'darkfactory', status: 'skipped', reason: 'mission_topic_unbound',
  });
  assert.deepEqual(refreshed.results.find(row => row.project === 'lh-coach'), {
    project: 'lh-coach', status: 'skipped', reason: 'mission_topic_unbound',
  });
  assert.equal(refreshed.errors.some(row => ['darkfactory', 'lh-coach'].includes(row.project)), false);
});

test('snapshotAlerts filters waiting and unrun parked tasks while preserving active and owner-question alerts', () => {
  const snapshot = {
    needsYou: [
      { taskId: '105', state: 'waiting', project: 'darkfactory', title: 'Waiting in needsYou' },
      {
        id: 'board:501',
        kind: 'blocked_task',
        severity: 'warning',
        project: 'darkfactory',
        taskId: '501',
        title: 'Production parked task',
        prompt: 'Review the blocked task.',
        options: [],
        evidence: 'Waiting on dependency #500',
        action: { type: 'review' },
      },
      {
        id: 'board:501b',
        kind: 'blocked_task',
        project: 'darkfactory',
        taskId: '501b',
        title: 'Production parked null epoch',
        prompt: 'Review the blocked task.',
        options: ['   '],
        action: { type: 'review' },
      },
      {
        id: 'board:301p',
        kind: 'blocked_task',
        project: 'darkfactory',
        taskId: '301p',
        title: 'Production active blocked epoch 2',
        prompt: 'Review the blocked task.',
        options: [],
        action: { type: 'review' },
      },
      { taskId: '306', kind: 'question', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'NeedsYou kind question' },
      { taskId: '307', kind: 'needs_input', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'NeedsYou kind needs_input' },
      { taskId: '308', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'NeedsYou answer action', action: { type: 'answer' } },
      { taskId: '309', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'NeedsYou action questionId', action: { type: 'review', questionId: 'q-309' } },
      { taskId: '310', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'NeedsYou options', options: ['Approve', 'Reject'] },
    ],
    needsOwner: [
      { task_id: '104', state: 'waiting', epoch: 1, project: 'darkfactory', title: 'Waiting in needsOwner' },
      { task_id: '501', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'Production parked task', question: null, evidence: 'Waiting on dependency #500', cli: null },
      { task_id: '501b', state: 'blocked', epoch: null, project: 'darkfactory', title: 'Production parked null epoch', question: null, evidence: null, cli: null },
      { task_id: '301p', state: 'blocked', epoch: 2, project: 'darkfactory', title: 'Production active blocked epoch 2', question: null, evidence: 'Gate failed', cli: null },
      { task_id: '305', state: 'awaiting_answer', epoch: null, project: 'darkfactory', title: 'Owner question' },
      { task_id: '311', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'NeedsOwner cli question', cli: 'question-gate answer q-311' },
    ],
    fleetTelemetry: {
      anomalies: [{ kind: 'disk_pressure', host: 'worker-1', message: 'Disk above threshold' }],
    },
    finops: {
      alerts: [{ resourceId: 'vm-1', code: 'idle_vm', message: 'Idle VM detected' }],
    },
    boardExplorer: {
      projects: [{
        id: 'darkfactory',
        lanes: {
          running: [],
          ready: [],
          completed: [],
          blocked: [
            { id: '101', state: 'waiting', epoch: 0, title: 'DAG waiting epoch 0' },
            { id: '102', state: ' WAITING ', epoch: 2, title: 'Uppercase waiting with epoch' },
            { id: '201', state: 'blocked', epoch: 0, title: 'Parked epoch 0' },
            { id: '202', state: 'blocked', epoch: '0', title: 'Parked string zero' },
            { id: '203', state: 'blocked', epoch: null, title: 'Parked null epoch' },
            { id: '204', state: 'blocked', title: 'Parked undefined epoch' },
            { id: '205', state: 'blocked', epoch: '', title: 'Parked empty epoch' },
            { id: '206', state: 'blocked', epoch: 'none', title: 'Parked none epoch' },
            { id: '207', state: 'BLOCKED', epoch: 'NONE', title: 'Parked uppercase NONE' },
            { id: '208', epoch: 0, title: 'Parked implicit blocked state' },
            { id: '209', state: 'blocked', epoch: 0, title: 'Parked dependency block', blocked: { kind: 'dependency', dependency: '100' }, question: '   ' },
            { id: '210', state: 'blocked', epoch: 0, title: 'Parked empty json question', blocked: '[]', question: '{}' },
            { id: '211', state: 'blocked', epoch: 0, title: 'Parked malformed json blocked', blocked: 'not-json' },
            { id: '501', state: 'blocked', title: 'Production parked task' },
            { id: '501b', state: 'blocked', title: 'Production parked null epoch' },
            { id: '301', state: 'blocked', epoch: 1, title: 'Active blocked epoch 1' },
            { id: '301p', state: 'blocked', title: 'Production active blocked epoch 2' },
            { id: '302', state: 'blocked', epoch: 3, title: 'Active blocked epoch 3' },
            { id: '303', state: 'awaiting_answer', epoch: 0, title: 'Awaiting answer in blocked lane' },
            { id: '502', state: 'blocked', epoch: 0, title: 'Decision needed', question: 'Choose an option', blocked: { kind: 'needs_input' } },
            { id: '503', state: 'blocked', epoch: 0, title: 'Needs input kind only', blocked: { kind: 'needs_input' } },
            { id: '504', state: 'blocked', epoch: 0, title: 'Needs input json string', blocked: '{"kind":"needs_input"}' },
            { id: '505', state: 'blocked', epoch: 0, title: 'Blocked prompt evidence', blocked: { prompt: 'Pick a path' } },
            { id: '506', state: 'blocked', epoch: 0, title: 'Blocked reason json evidence', blocked: { reason: '{"question":"Confirm release"}' } },
            { id: '507', state: 'blocked', epoch: 0, title: 'Plain question string only', question: 'Pick a branch' },
            { id: '508', state: 'blocked', epoch: 0, title: 'Structured question object', question: { prompt: 'Select target' } },
          ],
          needsOwner: [
            { id: '103', state: 'waiting', epoch: 1, title: 'Waiting in needsOwner lane' },
            { id: '304', state: 'blocked', epoch: 0, title: 'Needs owner lane epoch 0' },
          ],
        },
      }],
    },
  };

  const alerts = snapshotAlerts(snapshot);
  const byId = new Map(alerts.map(alert => [alert.taskId, alert]));

  for (const ignoredId of [
    '101', '102', '103', '104', '105',
    '201', '202', '203', '204', '205', '206', '207', '208', '209', '210', '211',
    '501', '501b',
  ]) {
    assert.equal(byId.has(ignoredId), false, `expected task ${ignoredId} to be filtered out`);
  }

  assert.deepEqual([...byId.keys()].sort(), [
    '301', '301p', '302', '303', '304', '305', '306', '307', '308', '309', '310', '311',
    '502', '503', '504', '505', '506', '507', '508',
    'finops:vm-1', 'host:worker-1',
  ]);
  assert.equal(byId.get('301').epochKey, '1');
  assert.equal(byId.get('301').state, 'blocked');
  assert.equal(byId.get('301p').epochKey, '2');
  assert.equal(byId.get('302').epochKey, '3');
  assert.equal(byId.get('303').state, 'awaiting_answer');
  assert.equal(byId.get('304').state, 'blocked');
  assert.equal(byId.get('305').state, 'awaiting_answer');
  assert.equal(byId.get('502').state, 'blocked');
  assert.equal(byId.get('502').epochKey, '0');
  assert.equal(byId.get('502').message, 'Choose an option');
  assert.equal(byId.get('508').message, 'Select target');
});

test('processSnapshot emits neither Alert nor Resolved noise for waiting or unrun parked blocked tasks', async t => {
  const dir = await tempdir(t);
  const dbPath = join(dir, 'bridge.db');
  const store = openStore(dbPath, identity);
  t.after(() => store.close());
  store.bindTopic('darkfactory', group, 901);
  store.bindTopic('alerts', group, 899);

  const router = createAlertsRouter({ now: () => fixedNow });
  const parkedSnapshot = {
    needsYou: [
      {
        id: 'board:405',
        kind: 'blocked_task',
        severity: 'warning',
        project: 'darkfactory',
        taskId: '405',
        title: 'Production parked task',
        prompt: 'Review the blocked task.',
        options: [],
        evidence: 'Waiting on dependency',
        action: { type: 'review' },
      },
    ],
    needsOwner: [
      { task_id: '405', state: 'blocked', epoch: 0, project: 'darkfactory', title: 'Production parked task', question: null, evidence: 'Waiting on dependency', cli: null },
    ],
    boardExplorer: {
      projects: [{
        id: 'darkfactory',
        lanes: {
          running: [],
          ready: [],
          needsOwner: [],
          completed: [],
          blocked: [
            { id: '401', state: 'waiting', epoch: 0, title: 'Waiting task' },
            { id: '402', state: 'blocked', epoch: 0, title: 'Unrun parked zero' },
            { id: '403', state: 'blocked', epoch: null, title: 'Unrun parked null' },
            { id: '404', state: 'blocked', epoch: 'none', title: 'Unrun parked none' },
            { id: '405', state: 'blocked', title: 'Production parked task' },
          ],
        },
      }],
    },
  };

  assert.deepEqual(router.processSnapshot(store, parkedSnapshot), { sent: 0, resolved: 0, active: 0, errors: [] });
  const clearedSnapshot = {
    needsYou: [],
    needsOwner: [],
    boardExplorer: { projects: [{ id: 'darkfactory', lanes: { running: [], ready: [], needsOwner: [], blocked: [], completed: [] } }] },
  };
  assert.deepEqual(router.processSnapshot(store, clearedSnapshot), { sent: 0, resolved: 0, active: 0, errors: [] });
  assert.equal(outbox(dbPath, 'sendMessage').length, 0);
  assert.equal(rows(dbPath, 'SELECT * FROM alert_dedupe').length, 0);

  const questionSnapshot = {
    needsYou: [],
    needsOwner: [],
    boardExplorer: {
      projects: [{
        id: 'darkfactory',
        lanes: {
          running: [],
          ready: [],
          needsOwner: [],
          completed: [],
          blocked: [
            { id: '502', state: 'blocked', epoch: 0, title: 'Decision needed', question: 'Choose an option', blocked: { kind: 'needs_input' } },
          ],
        },
      }],
    },
  };
  assert.deepEqual(router.processSnapshot(store, questionSnapshot), { sent: 1, resolved: 0, active: 1, errors: [] });
  assert.equal(outbox(dbPath, 'sendMessage').length, 1);
  assert.match(outbox(dbPath, 'sendMessage')[0].params.text, /Choose an option/);
});
