import { setTimeout as delay } from 'node:timers/promises';
import { createDelivery, inForum, ownMessage, recoverReply } from './delivery.mjs';
import { createPorts } from './ports.mjs';
import { projectAlerts } from './alerts-dedup.mjs';
import { renderSnapshotHtml } from './html-report.mjs';
import { projectCockpit } from './live-cockpit.mjs';
import { answer, DEFAULT_MS, projectDecisions } from './needs-you-v2.mjs';
import { intake, intakeChoice, intakeTopic, projectIntake } from './intake-router.mjs';
import { projectShipped, shippedChoice } from './shipped-notifier.mjs';

const handlers = { decision: answer, intake: intakeChoice, shipped: shippedChoice };
const owner = (ctx, user) => user?.id === ctx.config.ownerId && user.is_bot === false;

function sendHtml(ctx) {
  return ctx.tg.document(async () => {
    const snapshot = await ctx.ports.snapshot();
    return snapshot && renderSnapshotHtml(ctx, snapshot);
  });
}

async function callback(ctx, q) {
  const m = q.message;
  if (!owner(ctx, q.from) || !inForum(m, ctx.config) || typeof q.id !== 'string' || q.inline_message_id) return false;
  const match = typeof q.data === 'string' && /^v2\.([\w-]{22})\.(0|[1-9]\d?)$/.exec(q.data);
  const card = match && ctx.state.byNonce(match[1]);
  const action = card?.actions?.[match[2]];
  const html = card?.kind === 'cockpit' && action === 'html';
  if (!card || !ownMessage(m, ctx.config, card) || card.mid !== m.message_id || card.done
      || !card.binding || card.shownBinding !== card.binding || !action
      || (!html && !handlers[card.kind]?.(ctx, card, action))) {
    await ctx.tg.toast(q.id, '🛑 Недоступно или уже принято');
    return false;
  }
  if (html) {
    const result = await sendHtml(ctx);
    await ctx.tg.toast(q.id, result === 'sent' ? '' : result === 'limit'
      ? 'Лимит отправки. Повторите через минуту' : 'Не удалось подтвердить отправку');
    return false;
  }
  const decision = card.kind === 'decision' || (card.kind === 'shipped' && action === 'cutover');
  await ctx.tg.toast(q.id, decision ? '👀 Принято на сверку' : '');
  return true;
}

async function handle(ctx, update) {
  if (update.callback_query && !update.message) return callback(ctx, update.callback_query);
  const m = update.message;
  if (!owner(ctx, m?.from) || !inForum(m, ctx.config)
      || m.date < Math.floor(ctx.state.get('since') / 1000) || m.edit_date
      || (m.voice ? m.text !== undefined : typeof m.text !== 'string')) return false;
  if (m.text === '/html' || m.text?.toLowerCase() === '/html@' + ctx.config.username) {
    const result = await sendHtml(ctx);
    await ctx.tg.react(m.message_id, result === 'sent' ? 'applied' : 'blocked');
    return false;
  }
  if (m.text === '/recover') {
    const matched = recoverReply(ctx, m);
    await ctx.tg.react(m.message_id, matched ? 'applied' : 'blocked');
    return matched;
  }
  const topic = intakeTopic(ctx.config, m.message_thread_id);
  if (!topic || (m.text?.startsWith('/') && !/^\/(board|tui) /.test(m.text))) return false;
  return intake(ctx, m, topic);
}

export async function project(ctx, s, allowDefaults = false) {
  ctx.state.batch(() => projectAlerts(ctx, s));
  await projectDecisions(ctx, s, allowDefaults);
  await projectIntake(ctx, s);
  await projectShipped(ctx, s);
  projectCockpit(ctx, s);
}

// Single serial consumer: no background topic producers, no parallel callbacks
// and no writes until both identities and an owner-scoped capability agree.
export function bridge({ config, state, signal, now = Date.now, fetchImpl, log = console.error }) {
  const ctx = { config, state, signal, now, fetchImpl, log };
  ctx.tg = createDelivery(ctx);
  ctx.ports = createPorts(ctx);
  let verified = false;
  let nextProjection = 0;
  let lastSnapshot;
  async function step(timeout = 0) {
    if (ctx.tg.paused()) return;
    if (!verified) {
      await ctx.tg.verify();
      verified = true;
      if (!state.get('since')) state.set('since', now());
    }
    const cursor = state.get('cursor');
    const offset = cursor && now() - cursor.at < 48 * 3600_000 ? cursor.next : 0;
    const updates = await ctx.tg.call('getUpdates', {
      offset, timeout, limit: 25, allowed_updates: ['message', 'callback_query'],
    });
    if (!Array.isArray(updates) || updates.length > 25 || updates.some((u, i) =>
      !Number.isSafeInteger(u?.update_id) || u.update_id < 0 || u.update_id >= Number.MAX_SAFE_INTEGER
      || (i && u.update_id <= updates[i - 1].update_id))) throw new Error('invalid poll');
    let next = offset;
    for (const update of updates) {
      if (update.update_id < next) continue;
      if (await handle(ctx, update)) nextProjection = 0;
      next = update.update_id + 1;
      state.set('cursor', { next, at: now() });
    }
    // Never race an owner click still waiting in a full Telegram batch.
    if (now() >= nextProjection) {
      lastSnapshot = await ctx.ports.snapshot();
      if (signal?.aborted) return;
      await project(ctx, lastSnapshot, updates.length < 25);
      nextProjection = now() + (updates.length === 25 ? 0 : 15_000);
      // A refresh just before the deadline must not postpone it a full cycle.
      for (const card of state.active('decision')) {
        if (card.intent) continue;
        for (const due of [card.offered?.at + DEFAULT_MS, card.decision.bound.expiresAt]) {
          if (due > now()) nextProjection = Math.min(due, nextProjection);
        }
      }
    }
    const posted = await ctx.tg.flush();
    if (posted?.kind === 'decision' && posted.clockFor && posted.offered && !posted.intent) {
      await projectDecisions(ctx, lastSnapshot);
    }
    return posted;
  }
  async function run() {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        const pause = ctx.tg.paused();
        if (pause) {
          await delay(Math.min(pause, 60_000), undefined, { signal });
          continue;
        }
        const seconds = Math.max(0, Math.ceil((nextProjection - now()) / 1000));
        await step(Math.min(state.dirty().length ? 1 : 5, seconds));
        backoff = 1000;
      } catch (e) {
        if (signal.aborted) break;
        if (['identity_mismatch', 'telegram_unauthorized'].includes(e.code)) throw e;
        log('ops_cycle_deferred');
        await delay(backoff, undefined, { signal }).catch(() => {});
        backoff = Math.min(60_000, backoff * 2);
      }
    }
  }
  return { step, run };
}
