import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOpsConfig } from './v2/config.mjs';
import { createDelivery } from './v2/delivery.mjs';
import { createPorts } from './v2/ports.mjs';
import { openState } from './v2/state.mjs';
import { bridge } from './v2/bridge.mjs';

export function validHtml(html) {
  assert.ok(html.isWellFormed() && html.length <= 4096 && html.length > 0);
  const stack = [];
  const text = html.replace(/<(b|blockquote expandable|tg-time unix="\d+" format="r")>|<\/(b|blockquote|tg-time)>/g,
    (_, open, close) => {
      if (open) stack.push(open.split(' ')[0]);
      else assert.equal(stack.pop(), close);
      return '';
    });
  assert.deepEqual(stack, []);
  assert.doesNotMatch(text, /[<>*]|&(?!amp;|lt;|gt;|quot;|#39;|#42;)/);
}

export async function fixture(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'df-ops-test-'));
  const botId = 11, ownerId = botId + 1, chatId = -ownerId;
  const chat = { id: chatId, type: 'supergroup', is_forum: true };
  const bot = { id: botId, is_bot: true, username: 'fixture_ops_bot' };
  const owner = { id: ownerId, is_bot: false };
  const calls = [], updates = [], events = [], messages = new Map(), receipts = new Map();
  let time = Date.UTC(2030, 0, 2, 10, 0), counter = 100, update = 0, state;
  const now = () => time;
  const snapshot = {
    boardStatus: { ok: true }, killSwitch: false, ownerWriteEnabled: true,
    running: [], queued: [], needsYou: [], fleetTelemetry: { hosts: [], anomalies: [] },
    telegramOps: { version: 2, capabilities: { answers: true, defaults: true, intake: true, cutover: true },
      questions: [], incidents: [], releases: [] },
  };
  const f = { now, dir, chat, bot, owner, events, calls, receipts, messages, snapshot,
    advance: n => { time += n; }, all: method => calls.filter(c => c.method === method),
    send: (message, from = owner) => updates.push({ update_id: ++update, message: { ...message, from } }),
    tap: (message, button, from = owner) => updates.push({ update_id: ++update, callback_query: {
      from, id: 'cb' + update, data: button?.callback_data ?? button, message: structuredClone(message),
    } }),
    inbound: (thread, text) => ({ chat, message_id: ++counter, message_thread_id: thread,
      date: Math.floor(time / 1000), is_topic_message: true, text }),
    record(request, status = 'applied') {
      const { idempotencyKey, payloadDigest, actor } = request;
      receipts.set(idempotencyKey, { schema: 'darkfactory.ops.receipt.v1', idempotencyKey, payloadDigest, actor, status, ref: 'ref-1' });
    },
  };
  const errors = [];
  const server = createServer(async (req, res) => {
    try {
      const buffers = [];
      for await (const part of req) buffers.push(part);
      const raw = Buffer.concat(buffers);
      const path = req.url;
      const method = path.split('/').at(-1);
      const body = req.headers['content-type']?.startsWith('application/json') ? JSON.parse(raw) : {};
      const call = { path, method, body, raw, verb: req.method, headers: req.headers };
      calls.push(call);
      function reply(value, code = 200) {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      }
      if (f.intercept && await f.intercept(call, reply, res)) return;
      if (path === '/api/snapshot') return reply({ ts: new Date(time).toISOString(), ...snapshot });
      if (path.startsWith('/api/telegram/receipts/')) return reply(receipts.get(method) ?? {}, receipts.has(method) ? 200 : 404);
      if (path.startsWith('/api/telegram/')) {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['idempotency-key'], body.idempotencyKey);
        f.record(body, body.operation === 'cutover' ? 'awaiting_signature' : 'applied');
        return reply({ accepted: true });
      }
      if (path === '/asr') return reply({ text: f.transcript });
      if (path.startsWith('/file/')) return res.end('OggSfixture');
      assert.equal(req.method, 'POST');
      let result = true;
      if (method === 'getMe') result = bot;
      else if (method === 'getChat') result = chat;
      else if (method === 'getFile') result = { file_id: body.file_id, file_size: 11, file_path: 'voice/fixture.oga' };
      else if (method === 'getUpdates') result = updates.filter(u => u.update_id >= body.offset).slice(0, body.limit);
      else if (['sendMessage', 'editMessageText'].includes(method)) {
        validHtml(body.text);
        assert.equal(body.chat_id, chatId);
        assert.equal(body.parse_mode, 'HTML');
        assert.equal(body.link_preview_options.is_disabled, true);
        const prior = messages.get(body.message_id);
        if (method === 'editMessageText') assert.ok(prior);
        const thread = prior?.message_thread_id ?? body.message_thread_id;
        assert.ok(thread > 0);
        result = { ...body, message_id: body.message_id ?? ++counter, message_thread_id: thread,
          is_topic_message: true, chat, from: bot, date: Math.floor(time / 1000) };
        messages.set(result.message_id, result);
      } else assert.ok(['pinChatMessage', 'setMessageReaction', 'answerCallbackQuery'].includes(method), method);
      reply({ ok: true, result });
    } catch (e) {
      errors.push(e);
      res.destroy();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    state?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
    if (errors.length) throw errors[0];
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const routes = { chat_id: chatId, bot_id: botId, topics: {
    Overview: 1, 'needs-you': { message_thread_id: 2 }, ideas: 3, alerts: 4, shipped: 5, alpha: 6, hilbert: 7,
  } };
  const source = { TELEGRAM_BOT_TOKEN: botId + ':' + 'fixture', TELEGRAM_OWNER_USER_ID: String(ownerId),
    TELEGRAM_GROUP_CHAT_ID: String(chatId), TELEGRAM_OPS_USERNAME: bot.username,
    TELEGRAM_TOPIC_ROUTES_JSON: join(dir, 'map'), DF_CONTROL_ROOM_URL: origin,
    TELEGRAM_ASR_URL: origin + '/asr', TELEGRAM_ASR_MODEL: 'fixture-model',
    TELEGRAM_OPS_PROJECTS: 'alpha,darkfactory', TELEGRAM_OPS_PORT_TOKEN: 'fixture-port',
    TELEGRAM_OPS_WRITES: 'answers,defaults,intake,cutover', ...env };
  writeFileSync(source.TELEGRAM_TOPIC_ROUTES_JSON, JSON.stringify(routes), { mode: 0o600 });
  const path = join(dir, 'test.db');
  const config = loadOpsConfig(source);
  function restart() {
    state?.close();
    state = openState(path, config);
    const ctx = { state, config, now, log: e => events.push(e), fetchImpl(url, options) {
      const parsed = new URL(url);
      assert.equal(parsed.origin, 'https://api.telegram.org');
      assert.equal(options.redirect, 'error');
      return fetch(origin + parsed.pathname, options);
    } };
    ctx.ports = createPorts(ctx);
    ctx.tg = createDelivery(ctx);
    f.ctx = ctx;
    const app = bridge(ctx);
    f.step = async (ms = 1200) => {
      f.advance(ms);
      return app.step();
    };
    f.message = name => [...messages.values()].findLast(m => m.message_thread_id === config.topics[name]);
    return ctx;
  }
  restart();
  return Object.assign(f, { config, source, routes, restart, path });
}

export function button(message, part) {
  const row = message.reply_markup.inline_keyboard.flat().find(b => b.text.includes(part));
  assert.ok(row, 'missing button ' + part);
  return row;
}
