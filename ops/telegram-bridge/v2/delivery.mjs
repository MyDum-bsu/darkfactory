import { positive } from './config.mjs';
import { TelegramApi } from '../telegram-api.mjs';
import { telegramText } from './html-cards.mjs';
import { digest } from './state.mjs';

const emoji = { received: '👀', applied: '👍', blocked: '👎' };
const priority = { intake: 0, decision: 1, alert: 2, cockpit: 3, shipped: 4 };

export function inForum(m, config) {
  return m?.chat?.id === config.groupChatId && m.chat.type === 'supergroup'
    && m.chat.is_forum === true && m.is_topic_message === true && positive(m.message_thread_id)
    && positive(m.message_id) && positive(m.date) && !m.forward_origin && !m.forward_date
    && !m.forward_from && !m.forward_sender_name && !m.forward_from_chat && !m.sender_chat
    && !m.via_bot && !m.is_automatic_forward && !m.business_connection_id && !m.sender_business_bot;
}

export function ownMessage(m, config, card) {
  return inForum(m, config) && m.message_thread_id === card.thread
    && m.from?.id === Number(config.botId) && m.from.is_bot === true;
}

// Only editMessageText can inherit the optional topic flag from a previously
// verified post. Explicit false/null, a different thread or sender still fail.
function editReceipt(m, config, card) {
  return m?.message_id === card.mid && ownMessage({ is_topic_message: true, ...m }, config, card);
}

// Only a reply to the actual bot post is proof of delivery. Re-edit before
// trusting its keyboard. A recovered timed send stays manual for that offer.
export function recoverReply(ctx, message) {
  const reply = message.reply_to_message;
  if (typeof reply?.text !== 'string' || reply.message_thread_id !== message.message_thread_id
      || !positive(reply.message_id) || ctx.state.byMessage(reply.message_id)) return false;
  const proof = digest(reply.text);
  const matches = ctx.state.holds().filter(c => c.previousMid !== reply.message_id && c.sending.proof === proof
    && reply.date >= Math.floor(c.sending.at / 1000) && ownMessage(reply, ctx.config, c));
  if (matches.length !== 1) return false;
  const [card] = matches;
  card.mid = reply.message_id;
  card.deliveredAt = ctx.now();
  if (card.sending.clockFor) card.recoveredClockFor = card.sending.clockFor;
  delete card.sending;
  ctx.state.save(card);
  return true;
}

export function createDelivery({ config, state, now, signal, fetchImpl, log }) {
  const api = new TelegramApi(config.token, { fetchImpl, retry: false });
  const chat_id = config.groupChatId;
  function paused() { return Math.max(0, (state.get('retryAt') ?? 0) - now()); }
  async function call(method, payload) {
    if (paused()) throw Object.assign(new Error('rate limited'), { retryAfter: paused() });
    try {
      return await api.call(method, payload, signal);
    } catch (e) {
      if (e.retryAfter) state.set('retryAt', now() + e.retryAfter);
      throw e;
    }
  }
  async function verify() {
    const bot = await call('getMe');
    if (bot?.is_bot !== true || bot.id !== Number(config.botId) || typeof bot.username !== 'string'
        || bot.username.toLowerCase() !== config.username) {
      throw Object.assign(new Error('wrong bot'), { code: 'identity_mismatch' });
    }
    const forum = await call('getChat', { chat_id });
    if (forum?.id !== chat_id || forum.type !== 'supergroup' || forum.is_forum !== true) {
      throw Object.assign(new Error('wrong forum'), { code: 'identity_mismatch' });
    }
    return bot;
  }
  async function react(message_id, kind) {
    const id = config.emoji[kind];
    const reaction = id ? { type: 'custom_emoji', custom_emoji_id: id } : { type: 'emoji', emoji: emoji[kind] };
    try {
      await call('setMessageReaction', { chat_id, message_id, reaction: [reaction] });
    } catch (e) {
      if (id && e.code === 'telegram_rejected') {
        try {
          await call('setMessageReaction', { chat_id, message_id, reaction: [{ type: 'emoji', emoji: emoji[kind] }] });
          return;
        } catch { /* Reactions do not control the operation. */ }
      }
      log('reaction_unavailable');
    }
  }
  async function toast(id, text) {
    try { await call('answerCallbackQuery', { callback_query_id: id, text, cache_time: 0 }); }
    catch { log('callback_ack_unavailable'); }
  }

  function forumMessage(card) {
    if (card.kind !== 'cockpit') return card.message;
    // Telegram only accepts inline web_app in DMs. In a supergroup launch
    // the same Main Mini App registered in BotFather via its native link.
    const message = structuredClone(card.message);
    for (const button of message.reply_markup.inline_keyboard.flat()) {
      if (!button.web_app) continue;
      delete button.web_app;
      button.url = 'https://t.me/' + config.username + '?startapp';
    }
    return message;
  }

  function writeBudget(t) {
    const recent = (state.get('writes') ?? []).filter(at => at > t - 60_000);
    if (signal?.aborted || paused() || recent.length >= 16 || t - recent.at(-1) < 1100) return null;
    return recent;
  }

  async function document(makeContent) {
    const t = now();
    const recent = writeBudget(t);
    if (!recent || state.get('documentUntil') > t) return 'limit';
    // Reserve before any I/O. An ambiguous send must not be retried.
    state.set('documentUntil', t + 60_000);
    try {
      const content = await makeContent();
      if (!content || signal?.aborted) return 'unavailable';
      state.set('documentUntil', now() + 60_000);
      state.set('writes', [...recent, now()]);
      const thread = config.topics.cockpit;
      const sent = await call('sendDocument', { chat_id, message_thread_id: thread,
        document: { content, contentType: 'text/html', filename: 'control-room-snapshot.html' } });
      if (!ownMessage(sent, config, { thread }) || !sent.document?.file_id) throw Error('unbound document');
      return 'sent';
    } catch (e) {
      if (e.code === 'telegram_unauthorized') throw e;
      log('document_unconfirmed');
      return 'unavailable';
    }
  }

  // Do not queue a series of intermediate edits. Pick the latest projection
  // at send time and leave headroom below the group rate limit across restarts.
  async function flush() {
    if (signal?.aborted) return;
    const t = now();
    const recent = writeBudget(t);
    if (!recent) return;
    const card = state.dirty()
      .filter(c => !(c.retryAt > t))
      .sort((a, b) => priority[a.kind] - priority[b.kind])[0];
    if (!card) return;
    state.set('writes', [...recent, t]);
    const create = !card.mid;
    const pin = !create && card.posted === card.desired && card.pin && !card.pinned;
    if (create) {
      // Telegram has no idempotency key for sendMessage. A crash after this
      // point requires reconciliation, never a blind second copy.
      card.sending = { at: t, hash: card.desired, proof: digest(telegramText(card.message.text)) };
      if (card.clockFor) card.sending.clockFor = card.clockFor;
      state.save(card);
    }
    try {
      if (pin) {
        const ok = await call('pinChatMessage', { chat_id, message_id: card.mid, disable_notification: true });
        if (ok !== true) throw new Error('pin unconfirmed');
        card.pinned = true;
      } else {
        const sent = create
          ? await call('sendMessage', { chat_id, message_thread_id: card.thread,
            disable_notification: card.silent, ...forumMessage(card) })
          : await call('editMessageText', { chat_id, message_id: card.mid, ...forumMessage(card) });
        const bound = create ? ownMessage(sent, config, card) && sent.message_id !== card.previousMid
          : editReceipt(sent, config, card);
        if (!bound) throw new Error('unbound Telegram receipt');
        if (create) {
          card.mid = sent.message_id;
          card.deliveredAt = now();
          // Edits (including "not modified") never prove a notification.
          if (card.clockFor && card.silent === false) {
            card.offered = { binding: card.clockFor, at: card.deliveredAt, mid: card.mid };
          }
          delete card.sending;
        }
        card.posted = card.desired;
      }
      delete card.retryAt;
    } catch (e) {
      if (!create && !pin && e.code === 'telegram_not_modified') card.posted = card.desired;
      else if (e.retryAfter || e.code === 'telegram_rejected' || e.code === 'telegram_unauthorized' || !create) {
        delete card.sending;
        card.retryAt = now() + (e.retryAfter || 60_000);
        log(pin ? 'pin_unavailable' : 'delivery_deferred');
      } else {
        log('delivery_unknown');
      }
    }
    if (card.posted === card.desired) card.shownBinding = card.binding;
    state.save(card);
    return card;
  }
  return { call, document, flush, verify, react, toast, paused,
    download: path => api.download(path, signal, 20 * 1024 * 1024) };
}
