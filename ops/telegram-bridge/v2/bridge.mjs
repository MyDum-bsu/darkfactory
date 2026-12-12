import { setTimeout as delay } from 'node:timers/promises';
import { positive } from './config.mjs';
import { createDelivery, inForum, ownMessage } from './delivery.mjs';
import { createPorts } from './ports.mjs';
import { projectAlerts } from './alerts-dedup.mjs';
import { projectCockpit } from './live-cockpit.mjs';
import { answer, projectDecisions } from './needs-you-v2.mjs';
import { intake, intakeChoice, intakeTopic, projectIntake } from './intake-router.mjs';
import { projectShipped, shippedChoice } from './shipped-notifier.mjs';

const handlers = { decision: answer, intake: intakeChoice, shipped: shippedChoice };
const owner = (ctx, user) => user?.id === ctx.config.ownerId && user.is_bot === false;

async function callback(ctx, q) {
  const m = q.message;
  if (!owner(ctx, q.from) || !inForum(m, ctx.config) || typeof q.id !== 'string' || q.inline_message_id) return false;
  const match = typeof q.data === 'string' && /^v2\.([\w-]{22})\.(0|[1-9]\d?)$/.exec(q.data);
  const card = match && ctx.state.byNonce(match[1]);
  if (!card || !ownMessage(m, ctx.config, card) || card.mid !== m.message_id || card.done
      || card.posted !== card.desired || !card.actions[match[2]]
      || !handlers[card.kind]?.(ctx, card, card.actions[match[2]])) {
    await ctx.tg.toast(q.id, '🛑 Недоступно или уже принято');
    return false;
  }
  await ctx.tg.toast(q.id, card.intent ? '👀 Принято на сверку' : '✅ Принято');
  return true;
}

async function handle(ctx, update) {
  if (update.callback_query && !update.message) return callback(ctx, update.callback_query);
  const m = update.message;
  if (!owner(ctx, m?.from) || !inForum(m, ctx.config) || !positive(m.date)
      || m.date < Math.floor(ctx.state.get('since') / 1000) || m.edit_date || m.forward_date
      || (!m.voice && typeof m.text !== 'string')) return false;
  const topic = intakeTopic(ctx.config, m.message_thread_id);
  if (!topic || (m.text?.startsWith('/') && !/^\/(board|tui) /.test(m.text))) return false;
  return intake(ctx, m, topic);
}

export async function project(ctx, s, allowDefaults = false) {
  projectAlerts(ctx, s);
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
    if (!Array.isArray(updates)) throw new Error('invalid poll');
    let next = offset;
    for (const update of updates) {
      if (!Number.isSafeInteger(update?.update_id) || update.update_id < next) continue;
      if (await handle(ctx, update)) nextProjection = 0;
      next = update.update_id + 1;
      state.set('cursor', { next, at: now() });
    }
    // Never race an owner click still waiting in a full Telegram batch.
    if (now() >= nextProjection) {
      lastSnapshot = await ctx.ports.snapshot();
      await project(ctx, lastSnapshot, updates.length < 25);
      nextProjection = now() + (updates.length === 25 ? 0 : 15_000);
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
        await step(state.dirty().length ? 1 : 5);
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
