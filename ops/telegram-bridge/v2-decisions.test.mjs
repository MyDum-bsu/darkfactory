import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, button } from './v2-fixture.mjs';
import { digest } from './v2/state.mjs';
import { DEFAULT_MS } from './v2/needs-you-v2.mjs';
import { telegramText } from './v2/html-cards.mjs';

function question(f, patch = {}, metadata = {}) {
  const q = {
    schema: 'darkfactory.operational.v1', kind: 'routing', question_id: 'q1', task_id: '8', attempt_id: 'a1',
    epoch: 3, respondent: 'owner', created_at: f.now(), expires_at: f.now() + 3600_000,
    checkpoint: { sha: 'a'.repeat(40), turn_seq: 2 },
    prompt: 'Квота исчерпана. Что делать с задачей?', evidence: 'Очередь из трёх задач',
    options: [{ id: 'hold', label: 'Отложить', tradeoff: 'Очередь подождёт до утра' },
      { id: 'wait', label: 'Ждать квоту', tradeoff: 'Продолжим через час' }],
    recommend: 'wait', policy: { reversible: true, max_cost_cents: 0, side_effects: [],
      phase: 'pre_admission', delegation: 'D-108', policy_digest: 'f'.repeat(64), basis: 'Профиль без доплат' },
    ...patch,
  };
  return { project: 'alpha', itemId: 'board:q1', version: 1, status: 'open', question: q, digest: digest(q), ...metadata };
}

async function show(f, row = question(f)) {
  f.snapshot.telegramOps.questions = [row];
  await f.step(0);
  const m = f.message('decisions');
  assert.ok(m);
  return m;
}

const writes = f => f.all('owner-answer-port');

test('owner click immediately after send is accepted while the countdown edit is still queued', async t => {
  const f = await fixture(t);
  const m = await show(f);
  f.tap(m, button(m, 'Отложить'));
  await f.step(100);
  assert.equal(writes(f).length, 1);
  assert.equal(writes(f)[0].body.payload.choice, 'hold');
  assert.equal(writes(f)[0].body.actor, 'owner');
});

test('a full poll batch cannot overtake an owner answer queued at the deadline', async t => {
  const f = await fixture(t);
  const m = await show(f);
  for (let i = 0; i < 25; i++) f.send(f.inbound(99, 'шум'), { ...f.owner, id: 1 });
  f.tap(m, button(m, 'Отложить'));
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
  await f.step();
  assert.equal(writes(f).length, 1);
  assert.equal(writes(f)[0].body.actor, 'owner');
});

test('a projection at 04:59 schedules the exact deadline even without a restart', async t => {
  const f = await fixture(t);
  await show(f);
  await f.step(1200);
  await f.step(DEFAULT_MS - 2200);
  assert.equal(writes(f).length, 0);
  await f.step(1000);
  assert.equal(writes(f).length, 1);
  assert.equal(writes(f)[0].body.requestedAt, f.now());
});

test('degraded snapshots revoke buttons and a fresh offer requires a new confirmed clock', async t => {
  const f = await fixture(t);
  const m = await show(f);
  f.snapshot.boardStatus.ok = false;
  await f.step(16_000);
  assert.match(f.message('decisions').text, /выбор на паузе/);
  assert.deepEqual(f.message('decisions').reply_markup.inline_keyboard, []);
  f.tap(m, button(m, 'Ждать'));
  f.snapshot.boardStatus.ok = true;
  await f.step(DEFAULT_MS);
  assert.notEqual(button(f.message('decisions'), 'Ждать').callback_data, button(m, 'Ждать').callback_data);
  assert.equal(writes(f).length, 0);
  const [card] = f.ctx.state.active('decision');
  assert.equal(card.offered.at, f.now());
});

test('a silent read-only card needs a fresh notifying send before D-108 gets its full 5 minutes', async t => {
  const f = await fixture(t);
  const caps = f.snapshot.telegramOps.capabilities;
  caps.answers = false;
  const locked = await show(f);
  assert.equal(locked.disable_notification, true);
  assert.deepEqual(locked.reply_markup.inline_keyboard, []);
  caps.answers = true;
  f.intercept = ({ method }, reply) => {
    if (method !== 'sendMessage') return;
    reply({ ok: false, error_code: 429, parameters: { retry_after: 301 } }, 429);
    return true;
  };
  await f.step(15_000);
  const [pending] = f.ctx.state.active('decision');
  assert.equal(pending.offered, undefined);
  assert.equal(pending.mid, undefined);
  assert.equal(pending.previousMid, locked.message_id);
  assert.equal(f.all('editMessageText').length, 0);
  f.intercept = null;
  f.restart();
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
  assert.equal(f.ctx.state.card(pending.key).offered, undefined);
  await f.step(1000);
  const live = f.message('decisions');
  const deliveredAt = f.now();
  assert.notEqual(live.message_id, locked.message_id);
  assert.equal(live.disable_notification, false);
  assert.match(live.text, /через 5 мин после доставки/);
  assert.equal(f.ctx.state.card(pending.key).offered.mid, live.message_id);
  f.tap(locked, button(live, 'Ждать'));
  await f.step(DEFAULT_MS - 1);
  assert.equal(writes(f).length, 0);
  await f.step(1);
  assert.equal(writes(f).length, 1);
  assert.equal(writes(f)[0].body.actor, 'owner_twin');
  assert.equal(writes(f)[0].body.payload.defaultAudit.deliveredAt, deliveredAt);
});

test('a legacy clock without notification proof cannot fire after upgrade', async t => {
  const f = await fixture(t);
  const first = await show(f);
  const [card] = f.ctx.state.active('decision');
  delete card.offered.mid;
  f.ctx.state.save(card);
  f.restart();
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
  const next = f.message('decisions');
  assert.notEqual(next.message_id, first.message_id);
  assert.notEqual(button(next, 'Ждать').callback_data, button(first, 'Ждать').callback_data);
  assert.equal(next.disable_notification, false);
  assert.equal(f.ctx.state.card(card.key).offered.at, f.now());
});

test('a replay of the prior message ID cannot prove a new timed offer, even on recovery', async t => {
  const f = await fixture(t);
  f.snapshot.telegramOps.capabilities.defaults = false;
  const manual = await show(f);
  f.snapshot.telegramOps.capabilities.defaults = true;
  let replay;
  f.intercept = ({ method, body }, reply) => {
    if (method !== 'sendMessage') return;
    replay = { ...manual, ...body, date: Math.floor(f.now() / 1000), text: telegramText(body.text) };
    reply({ ok: true, result: replay });
    return true;
  };
  await f.step(15_000);
  assert.equal(f.ctx.state.holds().length, 1);
  f.intercept = null;
  f.send({ ...f.inbound(manual.message_thread_id, '/recover'), reply_to_message: replay });
  await f.step(DEFAULT_MS);
  const [held] = f.ctx.state.holds();
  assert.equal(held.previousMid, manual.message_id);
  assert.equal(held.offered, undefined);
  assert.equal(writes(f).length, 0);
});

test('recovering an ambiguous timed send enables a manual choice without duplicating or arming it', async t => {
  const f = await fixture(t);
  f.snapshot.telegramOps.questions = [question(f)];
  let delivered;
  f.intercept = ({ method, body }, _, res) => {
    if (method !== 'sendMessage') return;
    delivered = { ...f.inbound(body.message_thread_id, telegramText(body.text)), from: f.bot };
    f.messages.set(delivered.message_id, delivered);
    res.destroy();
    return true;
  };
  await f.step(0);
  f.intercept = null;
  f.restart();
  f.send({ ...f.inbound(delivered.message_thread_id, '/recover'), reply_to_message: delivered });
  await f.step();
  assert.match(f.message('decisions').text, /Только ваш выбор/);
  assert.equal(f.ctx.state.active('decision')[0].offered, undefined);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
  assert.equal(f.all('sendMessage').filter(c => c.body.message_thread_id === delivered.message_thread_id).length, 1);
  const m = f.message('decisions');
  f.tap(m, button(m, 'Отложить'));
  await f.step();
  assert.equal(writes(f)[0].body.actor, 'owner');
});

test('owner-only, exact thread, original bot message, nonce and ID required before any effect', async t => {
  const f = await fixture(t);
  const m = await show(f);
  await f.step();
  const current = f.message('decisions');
  const b = button(current, 'Отложить');
  for (const from of [{ ...f.owner, id: 1 }, { ...f.owner, is_bot: true }, { id: String(f.owner.id) }, {}]) {
    f.tap(m, b, from);
  }
  for (const fake of [{ chat: { ...m.chat, type: 'private' } }, { chat: { ...m.chat, id: 1 } },
    { chat: { ...m.chat, is_forum: false } }, { from: f.owner }, { via_bot: f.bot },
    { message_id: m.message_id + 1 }, { message_thread_id: 4 }, { is_topic_message: false }]) {
    f.tap({ ...m, ...fake }, b);
  }
  for (const fake of ['allow', 'v2.forged.0', b.callback_data + '0', b.callback_data.replace(/1$/, '9')]) f.tap(m, fake);
  await f.step();
  assert.equal(writes(f).length, 0);
  assert.ok(f.all('answerCallbackQuery').every(c => c.body.text.startsWith('🛑')));
  f.tap(current, b);
  f.tap(current, button(current, 'Ждать'));
  await f.step();
  assert.equal(writes(f).length, 1);
  const { payload, actor } = writes(f)[0].body;
  assert.equal(actor, 'owner');
  assert.deepEqual(payload, { itemId: 'board:q1', questionId: 'q1', project: 'alpha', taskId: '8',
    expectedVersion: 1, expectedDigest: f.snapshot.telegramOps.questions[0].digest, choice: 'hold',
    attemptId: 'a1', epoch: 3, respondent: 'owner', expiresAt: f.snapshot.telegramOps.questions[0].question.expires_at,
    checkpoint: { sha: 'a'.repeat(40), turn_seq: 2 } });
  assert.match(f.message('decisions').text, /✅ Подтверждено · Отложить/);
  f.restart();
  f.tap(m, b);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 1);
  assert.equal(f.all('sendMessage').filter(c => c.body.message_thread_id === m.message_thread_id).length, 1);
});

test('D-108 starts at confirmed delivery, countdown is native, restart keeps the deadline', async t => {
  const f = await fixture(t);
  const row = question(f);
  f.snapshot.telegramOps.questions = [row];
  f.intercept = ({ method }, reply) => {
    if (method !== 'sendMessage') return;
    reply({ ok: false, error_code: 429, parameters: { retry_after: 180 } }, 429);
    return true;
  };
  await f.step(0);
  assert.equal(f.messages.size, 0);
  f.intercept = null;
  await f.step(180_000);
  const delivered = f.now();
  const m = f.message('decisions');
  assert.equal(m.reply_markup.inline_keyboard[0][0].text, 'Ждать квоту (Recommended)');
  assert.match(m.text, /Очередь подождёт до утра/);
  await f.step();
  assert.match(f.message('decisions').text, new RegExp(`<tg-time unix="${(delivered + DEFAULT_MS) / 1000}" format="r">`));
  await f.step(DEFAULT_MS - 1201);
  assert.equal(writes(f).length, 0);
  f.restart();
  await f.step(1);
  assert.equal(writes(f).length, 1);
  const request = writes(f)[0].body;
  assert.equal(request.actor, 'owner_twin');
  assert.equal(request.payload.choice, 'wait');
  assert.deepEqual(request.payload.defaultAudit, { deliveredAt: delivered, dueAt: f.now(),
    basis: 'Профиль без доплат', policy: 'D-108' });
  await f.step(1200);
  assert.match(f.message('decisions').text, /owner_twin · D-108/);
  assert.match(f.message('decisions').text, /Доставка 10:03 UTC · автовыбор 10:08 UTC/);
  f.restart();
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 1);
});

test('Red Stops, unproven authority, signed questions, stale TTL and manual-only policy never default', async t => {
  const f = await fixture(t);
  const policy = question(f).question.policy;
  const patches = [
    { prompt: 'git push origin main' }, { prompt: 'Merge to production' }, { prompt: 'Запушить ветку' },
    { evidence: 'Удалить данные' }, { prompt: 'Запросить доступ' }, { prompt: 'Budget $6' },
    { policy: { ...policy, max_cost_cents: 501 } }, { policy: { ...policy, reversible: false } },
    { policy: { ...policy, side_effects: ['delete'] } }, { redStop: true }, { schema: 'darkfactory.question.v1' },
    { kind: 'release' }, { kind: 'scope_expansion' }, { kind: 'product' }, { kind: 'unknown' },
  ];
  f.snapshot.telegramOps.questions = patches.map((p, i) => question(f, { question_id: 'q' + i, ...p }, { itemId: 'board:' + i }));
  await f.step(0);
  for (let i = 1; i < patches.length; i++) await f.step();
  assert.equal(f.messages.size, patches.length);
  for (const m of f.messages.values()) {
    assert.match(m.text, /Red Stop|подпись/);
    assert.deepEqual(m.reply_markup.inline_keyboard, []);
  }
  f.snapshot.telegramOps.questions.push(question(f, { question_id: 'manual',
    policy: { ...policy, delegation: 'manual' } }, { itemId: 'manual' }));
  f.snapshot.telegramOps.questions.push(question(f, { question_id: 'expired',
    expires_at: f.now() + 500 }, { itemId: 'expired' }));
  await f.step(60_000);
  await f.step(DEFAULT_MS + 1);
  assert.equal(writes(f).length, 0);
  assert.ok([...f.messages.values()].some(m => m.text.includes('Только ваш выбор')));
});

test('a disguised Red Stop in any owner choice field vetoes both manual and D-108 answers', async t => {
  const f = await fixture(t);
  const { policy, options } = question(f).question;
  const patches = [
    { prompt: 'рush to main' }, { evidence: 'merged into main' },
    { policy: { ...policy, basis: 'задеплоить на прод' } },
    ...Object.entries({ id: 'force-pushed', label: 'залей в прод', tradeoff: 'dеploying' })
      .map(([key, value]) => ({ options: [{ ...options[0], [key]: value }, options[1]] })),
  ];
  f.snapshot.telegramOps.questions = patches.map((patch, i) =>
    question(f, { ...patch, question_id: 'q' + i }, { itemId: 'board:' + i }));
  await f.step(0);
  const cards = f.ctx.state.active('decision');
  assert.equal(cards.length, patches.length);
  for (const card of cards) {
    assert.match(card.message.text, /Red Stop/);
    assert.deepEqual(card.actions, []);
    assert.equal(card.clockFor, null);
  }
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
});

test('fresh snapshot rejects changed checkpoint and missing capability, never sends to legacy batch', async t => {
  for (const change of ['checkpoint', 'write', 'expiry', 'malformed', 'closed', 'duplicate', 'kill', 'board']) {
    const f = await fixture(t);
    await show(f);
    await f.step();
    const m = f.message('decisions');
    const row = f.snapshot.telegramOps.questions[0];
    if (change === 'checkpoint') {
      row.question.checkpoint.turn_seq++;
      row.digest = digest(row.question);
    }
    if (change === 'write') f.snapshot.ownerWriteEnabled = false;
    if (change === 'expiry') f.advance(3600_001);
    if (change === 'malformed') row.question.options[0].label = 'Скрытая подмена';
    if (change === 'closed') row.status = 'answered';
    if (change === 'duplicate') f.snapshot.telegramOps.questions.push(row);
    if (change === 'kill') f.snapshot.killSwitch = true;
    if (change === 'board') f.snapshot.boardStatus.ok = false;
    f.tap(m, button(m, 'Ждать'));
    await f.step();
    assert.equal(writes(f).length, 0, change);
    assert.equal(f.all('answer-batch').length, 0);
  }
});

test('Herdr resolves the same card and a legacy row is useful but read-only', async t => {
  const f = await fixture(t);
  const row = question(f);
  const m = await show(f, row);
  row.status = 'answered';
  row.resolution = { ref: 'herdr-4', actor: 'owner' };
  await f.step(16_000);
  assert.match(f.message('decisions').text, /Уже решено · owner · herdr-4/);
  f.tap(m, button(m, 'Ждать'));
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
  const ro = await fixture(t);
  ro.snapshot.needsYou = [{ id: 'row', project: 'alpha', taskId: '1', kind: 'question', prompt: 'Выбрать окно?',
    options: ['Ночью', 'Утром'], action: { type: 'answer', questionId: 'q', cli: 'private-command' } }];
  delete ro.snapshot.telegramOps;
  await ro.step(0);
  const readonly = ro.message('decisions');
  assert.match(readonly.text, /Только чтение/);
  assert.doesNotMatch(readonly.text, /private-command/);
  assert.deepEqual(readonly.reply_markup.inline_keyboard, []);
});

test('TTL at or below 5 minutes stays manual through repeated snapshots without countdown churn', async t => {
  const f = await fixture(t);
  const row = question(f, { expires_at: f.now() + DEFAULT_MS });
  const m = await show(f, row);
  assert.match(m.text, /Только ваш выбор/);
  assert.doesNotMatch(m.text, /автовыбор|D-108|через 5 мин/);
  for (let i = 0; i < 8; i++) await f.step(16_000);
  assert.equal(f.all('editMessageText').filter(c => c.body.message_id === m.message_id).length, 0);
  await f.step(DEFAULT_MS);
  assert.match(f.message('decisions').text, /Срок истёк/);
  assert.equal(writes(f).length, 0);
});

test('a digest drift without a version bump locks the card, a new version starts a fresh offer', async t => {
  const f = await fixture(t);
  const row = question(f);
  const old = await show(f, row);
  await f.step();
  row.question.epoch++;
  row.digest = digest(row.question);
  await f.step(17_000);
  assert.match(f.message('decisions').text, /Нарушена версия/);
  row.version++;
  await f.step(17_000);
  const changed = f.message('decisions');
  assert.notEqual(button(changed, 'Ждать').callback_data, button(old, 'Ждать').callback_data);
  f.tap(old, button(old, 'Ждать'));
  await f.step();
  await f.step(4 * 60_000);
  assert.equal(writes(f).length, 0);
  f.tap(changed, button(changed, 'Отложить'));
  await f.step();
  assert.equal(writes(f).length, 1);
  assert.equal(writes(f)[0].body.payload.expectedVersion, 2);
  assert.equal(writes(f)[0].body.payload.epoch, 4);
});

test('a question too large after HTML escaping has no hidden actionable consequence', async t => {
  const f = await fixture(t);
  const row = question(f, { prompt: '&'.repeat(125) + ' Подтвердить?' });
  const m = await show(f, row);
  assert.deepEqual(m.reply_markup.inline_keyboard, []);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
});

test('a remote answer that wins just before validation closes the card permanently', async t => {
  const f = await fixture(t);
  const row = question(f);
  const m = await show(f, row);
  f.tap(m, button(m, 'Отложить'));
  row.status = 'answered';
  row.resolution = { ref: 'winner', actor: 'owner', choice: 'wait' };
  await f.step();
  assert.match(f.message('decisions').text, /Уже решено · owner · winner · Ждать квоту/);
  f.restart();
  row.status = 'open';
  delete row.resolution;
  await f.step(17_000);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
  assert.deepEqual(f.message('decisions').reply_markup.inline_keyboard, []);
});

test('unknown decisions expire even during receipt backoff, without a token or fresh snapshot', async t => {
  const f = await fixture(t);
  const m = await show(f, question(f, { expires_at: f.now() + 20_000 }));
  f.intercept = ({ method }, reply) => {
    if (method !== 'owner-answer-port') return;
    reply({}, 503);
    return true;
  };
  f.tap(m, button(m, 'Отложить'));
  await f.step(1200);
  assert.match(f.message('decisions').text, /Сверяю квитанцию/);
  const { idempotencyKey } = writes(f)[0].body;
  f.config.portToken = undefined;
  f.snapshot.boardStatus.ok = false;
  f.restart();
  await f.step(18_800);
  const terminal = f.ctx.state.byMessage(m.message_id);
  assert.equal(terminal.intent.status, 'unconfirmed');
  assert.ok(terminal.done);
  assert.match(f.message('decisions').text, /⌛ Не подтверждено · см. журнал порта/);
  assert.deepEqual(f.message('decisions').reply_markup.inline_keyboard, []);
  assert.equal(f.ctx.state.listIntents()[0].status, 'unconfirmed');
  f.restart();
  await f.step(60_000);
  assert.equal(writes(f).length, 1);
  assert.equal(f.all(idempotencyKey).length, 1);
  assert.equal(f.ctx.state.active('decision').length, 0);
});

test('confirming an unsent D-108 request requires a new manual choice on the same version', async t => {
  const f = await fixture(t);
  const first = await show(f);
  f.intercept = ({ method }, reply) => {
    if (method !== 'owner-answer-port') return;
    reply({}, 503);
    return true;
  };
  await f.step(DEFAULT_MS);
  assert.equal(writes(f)[0].body.actor, 'owner_twin');
  const [unknown] = f.ctx.state.listIntents();
  assert.equal(unknown.status, 'unknown');
  assert.equal(f.ctx.state.confirmUnsent(unknown.idempotencyKey), true);
  assert.equal(f.ctx.state.confirmUnsent(unknown.idempotencyKey), false);
  f.intercept = null;
  f.restart();
  f.tap(first, button(first, 'Ждать'));
  await f.step();
  const manual = f.message('decisions');
  assert.match(manual.text, /Только ваш выбор/);
  assert.notEqual(button(manual, 'Ждать').callback_data, button(first, 'Ждать').callback_data);
  assert.equal(f.ctx.state.byMessage(manual.message_id).offered, undefined);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 1);
  f.tap(manual, button(manual, 'Отложить'));
  await f.step();
  assert.equal(writes(f).length, 2);
  assert.equal(writes(f)[1].body.actor, 'owner');
  assert.equal(writes(f)[1].body.payload.choice, 'hold');
  assert.equal(f.ctx.state.confirmUnsent(writes(f)[1].body.idempotencyKey), false);
});

test('simulated Herdr wins after revalidation, persistent server receipt survives a lost response and restart', async t => {
  const f = await fixture(t);
  const m = await show(f);
  const { DatabaseSync } = await import('node:sqlite');
  const file = f.dir + '/contract.db';
  let server = new DatabaseSync(file);
  t.after(() => server.close());
  server.exec(`CREATE TABLE resolutions(question TEXT PRIMARY KEY, choice TEXT);
    CREATE TABLE receipts(key TEXT PRIMARY KEY, receipt TEXT)`);
  const answer = (id, choice) => server.prepare('INSERT OR IGNORE INTO resolutions VALUES (?,?)').run(id, choice).changes;
  let online = false;
  f.intercept = ({ method, path, body }, reply, res) => {
    if (method === 'owner-answer-port') {
      const { payload, actor, idempotencyKey, payloadDigest } = body;
      assert.equal(payloadDigest, digest({ operation: 'answers', actor, payload }));
      server.exec('BEGIN IMMEDIATE');
      assert.equal(answer(payload.questionId, 'wait'), 1); // The other authorized client.
      const won = answer(payload.questionId, payload.choice);
      const receipt = { schema: 'darkfactory.ops.receipt.v1', actor, idempotencyKey, payloadDigest,
        status: won ? 'applied' : 'conflict', ref: 'port-1' };
      server.prepare('INSERT INTO receipts VALUES (?,?)').run(idempotencyKey, JSON.stringify(receipt));
      server.exec('COMMIT');
      res.destroy();
      return true;
    }
    if (path.startsWith('/api/telegram/receipts/')) {
      if (!online) reply({}, 503);
      else reply(JSON.parse(server.prepare('SELECT receipt FROM receipts WHERE key=?').get(method).receipt));
      return true;
    }
  };
  f.tap(m, button(m, 'Отложить'));
  await f.step();
  assert.match(f.message('decisions').text, /Сверяю квитанцию/);
  server.close();
  server = new DatabaseSync(file);
  f.restart();
  online = true;
  f.tap(m, button(m, 'Ждать'));
  await f.step(31_000);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 1);
  assert.match(f.message('decisions').text, /Другой ответ принят/);
  assert.deepEqual(server.prepare('SELECT choice FROM resolutions').all().map(r => r.choice), ['wait']);
});

test('D-115 technical defaults are audited immediately without a post, including after restart', async t => {
  assert.equal(DEFAULT_MS, 300_000);
  const f = await fixture(t);
  f.snapshot.telegramOps.questions = [question(f, { kind: 'technical' })];
  await f.step(0);
  assert.equal(f.message('decisions'), undefined);
  assert.equal(writes(f).length, 1);
  const { actor, payload } = writes(f)[0].body;
  assert.equal(actor, 'owner_twin');
  assert.equal(payload.choice, 'wait');
  assert.deepEqual(payload.defaultAudit, { policy: 'D-115', basis: 'Профиль без доплат' });
  assert.ok(f.events.includes('technical_default_applied'));
  f.restart();
  await f.step(DEFAULT_MS);
  assert.equal(f.message('decisions'), undefined);
  assert.equal(writes(f).length, 1);
});

test('technical labels cannot override revocation or a Red Stop', async t => {
  const f = await fixture(t);
  f.snapshot.telegramOps.capabilities.defaults = false;
  f.snapshot.telegramOps.questions = [question(f, { kind: 'technical' })];
  await f.step(0);
  assert.equal(f.message('decisions'), undefined);
  assert.equal(writes(f).length, 0);
  f.snapshot.telegramOps.capabilities.defaults = true;
  f.snapshot.telegramOps.questions = [question(f, { kind: 'technical', prompt: 'git push main' }, { version: 2 })];
  await f.step(16_000);
  assert.match(f.message('decisions').text, /Red Stop/);
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 0);
});

test('a timer offered under the previous policy must be reissued before the shorter deadline', async t => {
  const f = await fixture(t);
  await show(f);
  const [old] = f.ctx.state.active('decision');
  old.offered.binding = digest({ bound: old.decision.bound, automatic: true });
  f.ctx.state.save(old);
  f.restart();
  await f.step(DEFAULT_MS + 1);
  const fresh = f.ctx.state.card(old.key);
  assert.equal(writes(f).length, 0);
  assert.notEqual(fresh.mid, old.mid);
  assert.equal(fresh.offered.at, f.now());
  await f.step(DEFAULT_MS);
  assert.equal(writes(f).length, 1);
});
