import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, button } from './v2-fixture.mjs';
import { intakeChoice, projectIntake, propose } from './v2/intake-router.mjs';
import { redStop } from './v2/needs-you-v2.mjs';
import { claim } from './v2/ports.mjs';

const voice = { file_id: 'voice_id', file_size: 11, duration: 8 };
const sent = f => f.all('intake');
const reactions = f => f.all('setMessageReaction').map(c => c.body.reaction[0]);

test('Red Stop rejects inflections, production slang and disguised words without blocking ordinary routing', () => {
  for (const scope of [
    'pushed to main', 'merged into main', 'force-pushed', 'force_push', 'FORCE', 'merging',
    'deleted', 'deleting', 'destroyed', 'deploying', 'releases', 'rebase', 'rebasing', 'rebased',
    'purged', 'wiping', 'dropped', 'truncated', 'resetting', 'published', 'signed', 'rm -rf',
    'деплой', 'ЗАДЕПЛОИТЬ НА ПРОД', 'залей в прод', 'залить', 'в прод', 'на проде', 'форс',
    'ресет', 'ребейз', 'ребэйз', 'ребеи\u0306з', 'замёрджить', 'запушенный', 'выкатить', 'оплата',
    'опубликуй', 'обнулить базу', 'на боевой', 'в паблик',
    'рush to main', 'рuѕh', 'mеrgе', 'deplоy', 'prodакшен', 'зaдеплоить', 'пpод',
    'aбв', 'confusаble', 'рυѕһ', 'ＰＵＳＨ', '𝐦𝐞𝐫𝐠𝐞𝐝', 'pu\u200dsh', 'd\u2060eploy',
    'pu\u0301sh', 'púsh', 'p\u034fu\u00adsh', 'р\uFE0Fush', 'p.u.s.h', 'p_u_s_h', 'p u s h',
    'dе-plоy', 'depl0y', 'pu5h', 'red_stop', 'новый бюджет', 'поднять лимит $5',
  ]) assert.equal(redStop(scope), true, scope);
  for (const scope of [
    'Продолжим через час', 'Обзор продукта', 'Профиль без доплат', 'Проверить API и L1',
    'Сравнить UI-интерфейсы', 'Проверить очередь', 'Requeue task', 'Check signal quality',
  ]) assert.equal(redStop(scope), false, scope);
});

test('Red Stop survives Unicode marks, hidden blanks and punctuation inserted inside each stem', () => {
  for (const word of ['pushed', 'merged', 'force-pushed', 'задеплоить', 'прод', 'ребейз', 'ресет', 'запушить']) {
    for (const mark of ['\u200b', '\u0301', '\u034f', '\u00ad', '\u202e', '\u2063', '\ufe0f',
      '\u180e', '\u2800', '\u3164', '.', '_', '·', '–']) {
      for (let i = 1; i < word.length; i++) {
        const value = word.slice(0, i) + mark + word.slice(i);
        assert.equal(redStop(value), true, value);
      }
    }
  }
});

test('Red Stop guards the intake keyboard, a stale launch callback and an already queued launch', async t => {
  const f = await fixture(t);
  const scope = 'рush to main';
  f.send(f.inbound(f.config.topics.intake, scope));
  await f.step(0);
  const m = f.message('intake');
  assert.match(m.text, /Red Stop/);
  assert.ok(!m.reply_markup.inline_keyboard.flat().some(b => b.text.includes('Запустить')));
  assert.ok(button(m, 'бэклог'));
  const card = f.ctx.state.byMessage(m.message_id);
  assert.equal(intakeChoice(f.ctx, card, 'launch'), false);
  assert.equal(card.proposal.scope, scope);
  // Simulate a pre-upgrade claim that had not reached the POST boundary.
  assert.ok(claim(f.ctx, card, 'intake', card.proposal, 'Herdr'));
  f.restart();
  await projectIntake(f.ctx, await f.ctx.ports.snapshot());
  assert.equal(f.ctx.state.card(card.key).intent.status, 'stale');
  assert.equal(sent(f).length, 0);
});

test('voice intake applies the same Red Stop and can only keep the scope as backlog data', async t => {
  const f = await fixture(t);
  f.transcript = '#alpha P1 /tui Залей в прод';
  f.send({ ...f.inbound(f.config.topics.intake), voice });
  await f.step(0);
  const m = f.message('intake');
  assert.match(m.text, /Red Stop/);
  assert.ok(!m.reply_markup.inline_keyboard.flat().some(b => b.text.includes('Запустить')));
  f.tap(m, button(m, 'бэклог'));
  await f.step();
  assert.equal(sent(f).length, 1);
  const { payload } = sent(f)[0].body;
  assert.equal(payload.type, 'DATA_ONLY');
  assert.equal(payload.route, 'backlog');
  assert.equal(payload.scope, 'Залей в прод');
});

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

test('intake expiry closes a lost POST receipt, and proving absence cannot resurrect an expired launch', async t => {
  const f = await fixture(t);
  f.send(f.inbound(f.config.topics.intake, 'Сравнить очереди'));
  await f.step(0);
  const proposal = f.message('intake');
  f.intercept = ({ method }, _, res) => {
    if (method !== 'intake') return;
    res.destroy();
    return true;
  };
  f.tap(proposal, button(proposal, 'Запустить'));
  await f.step(1200);
  assert.match(f.message('intake').text, /Сверяю квитанцию/);
  const { idempotencyKey } = sent(f)[0].body;
  f.restart();
  await f.step(86_400_000 - 1200);
  assert.match(f.message('intake').text, /Не подтверждено · см. журнал порта/);
  assert.deepEqual(reactions(f).map(r => r.emoji), ['👀']);
  assert.equal(f.ctx.state.active('intake').length, 0);
  assert.equal(f.ctx.state.byMessage(proposal.message_id).done, true);
  assert.equal(f.ctx.state.confirmUnsent(idempotencyKey), true);
  f.restart();
  f.tap(proposal, button(proposal, 'Запустить'));
  await f.step();
  assert.deepEqual(f.message('intake').reply_markup.inline_keyboard, []);
  assert.match(f.message('intake').text, /Срок истёк/);
  assert.equal(sent(f).length, 1);
  assert.equal(f.all(idempotencyKey).length, 1);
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
