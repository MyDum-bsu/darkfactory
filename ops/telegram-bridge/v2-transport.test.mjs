import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, linkSync } from 'node:fs';
import { fixture } from './v2-fixture.mjs';
import { loadOpsConfig, topicMap } from './v2/config.mjs';
import { openState } from './v2/state.mjs';
import { claim, reconcile, enabled } from './v2/ports.mjs';
import { telegramText } from './v2/html-cards.mjs';

const panel = { key: 'panel', kind: 'cockpit', thread: 1 };
const view = { title: 'Фабрика', lead: 'Тест' };

test('owner can reconcile an ambiguous Telegram send only by replying to the exact original bot post', async t => {
  const f = await fixture(t);
  let delivered;
  f.intercept = ({ method, body }, _, res) => {
    if (method !== 'sendMessage') return;
    delivered = { ...f.inbound(body.message_thread_id, telegramText(body.text)), from: f.bot };
    f.messages.set(delivered.message_id, delivered);
    res.destroy();
    return true;
  };
  await f.step(0);
  assert.equal(f.ctx.state.holds().length, 1);
  f.intercept = null;
  f.restart();
  const request = () => f.inbound(f.config.topics.cockpit, '/recover');
  for (const fake of [{ text: 'Подмена' }, { from: f.owner }, { message_thread_id: 99 }, { date: 0 }]) {
    f.send({ ...request(), reply_to_message: { ...delivered, ...fake } });
  }
  f.send({ ...request(), reply_to_message: delivered }, { ...f.owner, id: 1 });
  await f.step();
  assert.equal(f.ctx.state.holds().length, 1);
  f.send({ ...request(), reply_to_message: delivered });
  await f.step();
  await f.step();
  assert.equal(f.ctx.state.holds().length, 0);
  assert.equal(f.all('sendMessage').length, 1);
  assert.equal(f.all('editMessageText')[0].body.message_id, delivered.message_id);
  assert.equal(f.all('pinChatMessage')[0].body.message_id, delivered.message_id);
});

test('pinned identity, private files and numeric aliases only, no personal route inheritance', async t => {
  const { config, routes, source, ctx, path, bot } = await fixture(t);
  assert.deepEqual(config.topics, { cockpit: 1, decisions: 2, intake: 3, alerts: 4, shipped: 5, projects: { alpha: 6 } });
  const map = topics => topicMap({ ...routes, topics }, config, ['alpha']);
  const legacy = { ...routes.topics, Overview: { threadId: 1, title: '#Cockpit' } };
  assert.deepEqual(map(legacy), config.topics);
  for (const shipped of [null, 1, 0, 'missing', 7, { threadId: 5, message_thread_id: 6 }]) {
    assert.throws(() => map({ ...legacy, shipped }));
  }
  for (const overrides of [{ TELEGRAM_OPS_USERNAME: 'hilbert_ai_bot' }, { TELEGRAM_OPS_PROJECTS: 'hilbert' },
    { TELEGRAM_OPS_WRITES: 'defaults' }, { TELEGRAM_OPS_PORT_TOKEN: undefined }, { TELEGRAM_OWNER_USER_ID: '' },
    { TELEGRAM_GROUP_CHAT_ID: '' }, { DF_CONTROL_ROOM_URL: 'http://invalid.example' },
    { TELEGRAM_ASR_URL: 'https://example.invalid/?secret=x' }]) {
    assert.throws(() => loadOpsConfig({ ...source, ...overrides }));
  }
  assert.throws(() => openState(path, { ...config, ownerId: config.ownerId + 1 }));
  chmodSync(source.TELEGRAM_TOPIC_ROUTES_JSON, 0o644);
  assert.throws(() => loadOpsConfig(source));
  chmodSync(source.TELEGRAM_TOPIC_ROUTES_JSON, 0o600);
  linkSync(source.TELEGRAM_TOPIC_ROUTES_JSON, source.TELEGRAM_TOPIC_ROUTES_JSON + '.link');
  assert.throws(() => loadOpsConfig(source));
  await ctx.tg.verify();
  bot.username = 'hilbert_ai_bot';
  await assert.rejects(ctx.tg.verify(), { code: 'identity_mismatch' });
});

test('ambiguous sends quarantine even through restart, 429 defers without blocking the process', async t => {
  const f = await fixture(t);
  f.ctx.state.present({ ...panel }, view);
  f.intercept = ({ method }, reply) => {
    if (method !== 'sendMessage') return;
    reply({ ok: false, error_code: 429, parameters: { retry_after: 12 } }, 429);
    return true;
  };
  await f.ctx.tg.flush();
  f.restart();
  assert.equal(f.ctx.tg.paused(), 12_000);
  f.advance(11_999);
  await f.ctx.tg.flush();
  assert.equal(f.all('sendMessage').length, 1);
  f.advance(1);
  f.intercept = (_, __, res) => { res.destroy(); return true; };
  await f.ctx.tg.flush();
  f.restart();
  f.advance(3600_000);
  await f.ctx.tg.flush();
  assert.ok(f.ctx.state.card('panel').sending);
  assert.equal(f.all('sendMessage').length, 2);
  assert.ok(f.events.includes('delivery_unknown'));
  const [hold] = f.ctx.state.listHolds();
  assert.deepEqual(Object.keys(hold).sort(), ['closed', 'id', 'kind', 'since']);
  assert.equal(f.ctx.state.confirmAbsent('unknown'), false);
  assert.equal(f.ctx.state.confirmAbsent(hold.id), true);
  assert.equal(f.ctx.state.confirmAbsent(hold.id), false);
  assert.equal(f.all('sendMessage').length, 2);
  f.intercept = null;
  f.restart();
  await f.ctx.tg.flush();
  assert.equal(f.all('sendMessage').length, 3);
  assert.equal(f.ctx.state.listHolds().length, 0);
});

test('failed pin and unchanged edit never duplicate the cockpit across restart', async t => {
  const f = await fixture(t);
  f.ctx.state.present({ ...panel }, view, [], { pin: true });
  await f.ctx.tg.flush();
  f.intercept = ({ method }, reply) => {
    if (method !== 'pinChatMessage') return;
    reply({ ok: false }, 400);
    return true;
  };
  f.advance(2000);
  await f.ctx.tg.flush();
  f.restart();
  f.intercept = undefined;
  f.advance(60_000);
  await f.ctx.tg.flush();
  const card = f.ctx.state.card('panel');
  assert.equal(card.pinned, true);
  f.ctx.state.present(card, { ...view, lead: 'Изменение' }, [], { pin: true });
  f.intercept = ({ method }, reply) => {
    if (method !== 'editMessageText') return;
    reply({ ok: false, description: 'Bad Request: message is not modified' }, 400);
    return true;
  };
  f.advance(2000);
  await f.ctx.tg.flush();
  assert.equal(f.all('sendMessage').length, 1);
  assert.equal(f.all('pinChatMessage').length, 2);
  assert.equal(f.all('editMessageText')[0].body.message_id, card.mid);
  assert.deepEqual(f.ctx.state.dirty(), []);
});

test('CAS write claims survive crashes, ambiguous POST only reads matching receipts', async t => {
  const f = await fixture(t);
  const snap = await f.ctx.ports.snapshot();
  assert.ok(enabled(f.ctx, snap, 'answers'));
  assert.ok(!enabled(f.ctx, { ...snap, killSwitch: true }, 'answers'));
  f.advance(46_000);
  assert.ok(!enabled(f.ctx, snap, 'answers'));
  const card = f.ctx.state.present({ ...panel }, view);
  assert.ok(claim(f.ctx, card, 'answers', { test: 'one' }, 'Выбор'));
  assert.ok(!claim(f.ctx, card, 'answers', { test: 'two' }, 'Другой'));
  f.intercept = ({ method, body }, _, res) => {
    if (method !== 'owner-answer-port') return;
    f.record({ ...body, actor: 'wrong' });
    res.destroy();
    return true;
  };
  const ctx = f.restart();
  const pending = ctx.state.card('panel');
  await reconcile(ctx, pending, true);
  assert.equal(pending.intent.status, 'unknown');
  f.advance(31_000);
  f.record(pending.intent.request);
  const fresh = f.restart();
  const check = fresh.state.card('panel');
  await reconcile(fresh, check, true);
  assert.equal(check.intent.status, 'applied');
  assert.equal(f.all('owner-answer-port').length, 1);
  assert.equal(f.all('snapshot')[0].headers.authorization, undefined);
  assert.equal(f.all('owner-answer-port')[0].headers.authorization, 'Bearer ' + f.config.portToken);
});
