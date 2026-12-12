import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, button } from './v2-fixture.mjs';
import { propose } from './v2/intake-router.mjs';

const voice = { file_id: 'voice_id', file_size: 11, duration: 8 };
const sent = f => f.all('intake');
const reactions = f => f.all('setMessageReaction').map(c => c.body.reaction[0]);

test('one-handed edits cycle only enrolled projects, priority and model tier without launching', async t => {
  const f = await fixture(t);
  f.send(f.inbound(f.config.topics.intake, 'Сравнить задержку'));
  await f.step(0);
  for (const label of ['Уточнить', 'Проект', 'Приоритет', 'Стандартный', 'К подтверждению', 'В Board']) {
    const m = f.message('intake');
    f.tap(m, button(m, label));
    await f.step();
    assert.equal(sent(f).length, 0);
  }
  const review = f.message('intake');
  assert.match(review.text, /darkfactory/);
  assert.match(review.text, /P3 · усиленный · Board/);
  f.tap(review, button(review, 'Запустить'));
  await f.step();
  assert.equal(sent(f)[0].body.payload.project, 'darkfactory');
  assert.equal(sent(f)[0].body.payload.tier, 'heavy');
  assert.equal(sent(f)[0].body.payload.priority, 'P3');
});

test('text intake is inert until a bound owner click, with explicit Herdr target and DATA_ONLY scope', async t => {
  const f = await fixture(t);
  const m = f.inbound(f.config.topics.intake, '#alpha P1 ~heavy /tui Подготовить <i>обзор</i> A & B');
  f.send(m);
  await f.step(0);
  assert.equal(sent(f).length, 0);
  const card = f.message('intake');
  assert.match(card.text, /обзор A &amp; B/);
  assert.match(card.text, /P1 · усиленный · Herdr · Codex TUI/);
  assert.deepEqual(reactions(f), [{ type: 'emoji', emoji: '👀' }]);
  for (const label of ['🚀 Запустить', '✏️ Уточнить', '📋 Только в бэклог', '🗑 Отмена']) {
    const b = button(card, label);
    assert.ok(Buffer.byteLength(b.callback_data) <= 64);
    assert.doesNotMatch(b.callback_data, /alpha|обзор/);
  }
  f.restart();
  f.tap(card, button(card, 'Запустить'));
  f.tap(card, button(card, 'бэклог'));
  await f.step();
  assert.equal(sent(f).length, 1);
  const { payload, actor } = sent(f)[0].body;
  assert.equal(actor, 'owner');
  assert.equal(payload.type, 'DATA_ONLY');
  assert.equal(payload.scope, 'Подготовить обзор A & B');
  assert.equal(payload.tier, 'heavy');
  assert.equal(payload.priority, 'P1');
  assert.equal(payload.project, 'alpha');
  assert.equal(payload.route, 'herdr');
  assert.equal(payload.create, false);
  assert.equal(f.message('intake').message_id, card.message_id);
  assert.deepEqual(f.message('intake').reply_markup.inline_keyboard, []);
  assert.equal(reactions(f).at(-1).emoji, '👍');
  assert.equal(f.all('setMessageReaction').at(-1).body.message_id, m.message_id);
  assert.equal(f.all('sendMessage').length, 1);
});

test('refine requires reply to the correct proposal, rotates nonces and preserves the source thread', async t => {
  const f = await fixture(t);
  const thread = f.config.topics.projects.alpha;
  f.send(f.inbound(thread, 'Сделать отчёт'));
  await f.step(0);
  const initial = [...f.messages.values()][0];
  assert.equal(initial.message_thread_id, thread);
  f.tap(initial, button(initial, 'Уточнить'));
  await f.step();
  const refining = f.messages.get(initial.message_id);
  assert.match(refining.text, /Ответьте/);
  f.tap(initial, button(initial, 'Запустить'));
  f.send({ ...f.inbound(thread, 'Чужой ответ'), reply_to_message: { ...refining, from: f.owner } });
  f.send({ ...f.inbound(thread, 'P0 /board Проверить очередь'), reply_to_message: refining });
  await f.step();
  const corrected = f.messages.get(initial.message_id);
  assert.match(corrected.text, /Проверить очередь/);
  assert.match(corrected.text, /P0 · стандартный · Board/);
  assert.notEqual(button(corrected, 'Запустить').callback_data, button(initial, 'Запустить').callback_data);
  assert.equal(sent(f).length, 0);
  f.tap(initial, button(initial, 'Запустить'));
  f.tap(corrected, button(corrected, 'Запустить'));
  await f.step();
  assert.equal(sent(f).length, 1);
  assert.equal(sent(f)[0].body.payload.route, 'board');
  assert.equal(sent(f)[0].body.payload.scope, 'Проверить очередь');
  assert.equal(f.all('sendMessage').filter(c => c.body.message_thread_id === thread).length, 1);
});

test('voice memo travels via getFile and bounded download to the configured multipart ASR only', async t => {
  const f = await fixture(t, { TELEGRAM_ASR_TOKEN: 'asr-fixture', TELEGRAM_REACTION_APPLIED_ID: '231' });
  f.transcript = '+atlas P1 Сравнить качество расшифровок';
  const m = { ...f.inbound(f.config.topics.intake), voice };
  f.send(m);
  await f.step(0);
  assert.equal(f.all('getFile').length, 1);
  assert.equal(f.all('fixture.oga').length, 1);
  const asr = f.all('asr')[0];
  assert.equal(asr.headers.authorization, 'Bearer asr-fixture');
  assert.match(asr.headers['content-type'], /multipart\/form-data/);
  assert.match(asr.raw.toString(), /name="model"[\s\S]*fixture-model/);
  assert.match(asr.raw.toString(), /OggSfixture/);
  const card = f.message('intake');
  assert.match(card.text, /🎙 Новый проект · atlas/);
  assert.match(card.text, /Сравнить качество/);
  assert.equal(sent(f).length, 0);
  f.tap(card, button(card, 'бэклог'));
  await f.step();
  const request = sent(f)[0].body;
  assert.equal(request.payload.create, true);
  assert.equal(request.payload.route, 'backlog');
  assert.doesNotMatch(JSON.stringify(request), /voice_id|fixture-model|OggS/);
  assert.deepEqual(reactions(f).at(-1), { type: 'custom_emoji', custom_emoji_id: '231' });
});

test('outsiders, DMs, private topics, forwarded voice and unapproved project crossovers cannot dispatch', async t => {
  const f = await fixture(t);
  const base = { ...f.inbound(f.config.topics.intake), voice };
  f.send(base, { ...f.owner, id: 1 });
  f.send(base, { id: String(f.owner.id), is_bot: false });
  for (const overrides of [{ chat: { ...f.chat, type: 'private' } }, { chat: { ...f.chat, id: -1 } },
    { message_thread_id: f.routes.topics.hilbert }, { message_thread_id: f.config.topics.alerts },
    { via_bot: f.bot }, { forward_origin: {} }, { sender_chat: {} }, { is_topic_message: false }]) {
    f.send({ ...base, ...overrides });
  }
  await f.step(0);
  assert.equal(f.all('getFile').length, 0);
  assert.equal(f.all('asr').length, 0);
  assert.deepEqual(reactions(f), []);
  assert.equal(f.message('intake'), undefined);
  f.send(f.inbound(f.config.topics.projects.alpha, '#darkfactory Изменить проект'));
  await f.step();
  assert.deepEqual(reactions(f).map(r => r.emoji), ['👀', '👎']);
  for (const input of ['#unknown Работа', '+alpha Задача', '+hilbert Проект', 'token=secret', 'x'.repeat(721)]) {
    assert.equal(propose(input, f.config), undefined);
  }
  assert.equal(sent(f).length, 0);
});

test('bad voice paths and oversized media stop before ASR', async t => {
  const f = await fixture(t);
  f.send({ ...f.inbound(f.config.topics.intake), voice: { ...voice, file_size: 21 * 1024 * 1024 } });
  f.send({ ...f.inbound(f.config.topics.intake), voice });
  f.intercept = ({ method }, reply) => {
    if (method !== 'getFile') return;
    reply({ ok: true, result: { ...voice, file_path: 'voice/%2e%2e/file.oga' } });
    return true;
  };
  await f.step(0);
  assert.equal(f.all('getFile').length, 1);
  assert.equal(f.all('asr').length, 0);
  assert.deepEqual(reactions(f).map(r => r.emoji), ['👀', '👎', '👀', '👎']);
  assert.equal(sent(f).length, 0);
});

test('cancellation, expiry and lost capabilities are final without a dispatch', async t => {
  for (const mode of ['cancel', 'expiry', 'disabled', 'red']) {
    const f = await fixture(t);
    f.send(f.inbound(f.config.topics.intake, mode === 'red' ? 'Удалить все данные' : 'Проверить сборку'));
    await f.step(0);
    const m = f.message('intake');
    if (mode === 'red') {
      assert.match(m.text, /Red Stop/);
      assert.ok(!m.reply_markup.inline_keyboard.flat().some(b => b.text.includes('Запустить')));
      continue;
    }
    if (mode === 'expiry') f.advance(86_400_001);
    if (mode === 'disabled') f.snapshot.telegramOps.capabilities.intake = false;
    f.tap(m, button(m, mode === 'cancel' ? 'Отмена' : 'Запустить'));
    await f.step();
    f.restart();
    f.tap(m, button(m, 'Запустить'));
    await f.step(16_000);
    assert.equal(sent(f).length, 0, mode);
  }
});
