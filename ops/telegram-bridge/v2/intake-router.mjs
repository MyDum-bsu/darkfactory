import { factoryProject, positive } from './config.mjs';
import { ownMessage } from './delivery.mjs';
import { clean, escapeText, short } from './html-cards.mjs';
import { redStop } from './needs-you-v2.mjs';
import { claim, enabled, intentStatus, reconcile, waiting } from './ports.mjs';
import { digest } from './state.mjs';

const TTL = 24 * 60 * 60_000;
const MAX_VOICE = 20 * 1024 * 1024;
const title = { herdr: 'Herdr · Codex TUI', board: 'Board · карточка', backlog: 'Board · бэклог' };

async function memo(ctx, message) {
  if (!message.voice) return message.text;
  const v = message.voice;
  if (!ctx.config.TELEGRAM_ASR_URL || !positive(v.duration) || v.duration > 600
      || !positive(v.file_size) || v.file_size > MAX_VOICE || typeof v.file_id !== 'string'
      || !/^[\w-]{1,512}$/.test(v.file_id)) return null;
  const file = await ctx.tg.call('getFile', { file_id: v.file_id });
  if (file?.file_id !== v.file_id || file.file_size !== v.file_size ||
      !/^voice\/[\w-]+\.(?:oga|ogg)$/.test(file.file_path)) return null;
  const bytes = await ctx.tg.download(file.file_path);
  if (bytes.length !== v.file_size || bytes.toString('ascii', 0, 4) !== 'OggS') return null;
  return ctx.ports.transcribe(bytes);
}

// No model parses instructions. Only the displayed envelope crosses the port.
// Prefix grammar is deliberately small and deterministic for voice and text.
export function propose(raw, config, project, previous) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096) return;
  const text = clean(raw).replace(/\s+/gu, ' ');
  const prefix = /^(?:([#+])([a-z0-9-]+)\s+)?(?:(P[0-3])\s+)?(?:(~standard|~heavy)\s+)?(?:(\/board|\/tui)\s+)?(.+)$/u.exec(text);
  if (!prefix || text.includes('[скрыто]') || /hilbert_ai_bot/i.test(text)) return;
  const [, sign, explicit, priority, tier, route, scope] = prefix;
  const target = explicit ?? project ?? previous?.project ?? config.projects[0];
  const create = sign ? sign === '+' : !!previous?.create;
  if (!factoryProject(target) || (project && project !== target) || config.projects.includes(target) === create
      || (create && project) || /^[#+/~]/.test(scope) || scope.length > 720
      || escapeText(scope).length > 1100) return;
  return { type: 'DATA_ONLY', project: target, create, scope, priority: priority ?? previous?.priority ?? 'P2',
    tier: tier?.slice(1) ?? previous?.tier ?? 'standard',
    route: create || route === '/board' ? 'board' : route === '/tui' ? 'herdr' : previous?.route ?? 'herdr' };
}

function present(ctx, card, s) {
  const p = card.proposal;
  const expired = ctx.now() >= card.expiresAt;
  const write = enabled(ctx, s, 'intake');
  const held = redStop(p.scope);
  const open = !card.intent && !expired && !card.cancelled;
  const rows = [];
  if (open) {
    if (card.editing) {
      if (!p.create && card.thread === ctx.config.topics.intake && ctx.config.projects.length > 1) {
        rows.push([{ label: 'Проект · ' + p.project + ' ›', action: 'project' }]);
      }
      rows.push([{ label: 'Приоритет · ' + p.priority + ' ›', action: 'priority' },
        { label: p.tier === 'heavy' ? 'Усиленный ›' : 'Стандартный ›', action: 'tier' }]);
      rows.push([{ label: 'К подтверждению', action: 'review', style: 'primary' }]);
    } else {
      if (write && !held) rows.push([{ label: '🚀 Запустить', style: 'success', action: 'launch' }]);
      const refine = [{ label: '✏️ Уточнить', action: 'refine' }];
      if (!p.create) refine.push({ label: p.route === 'herdr' ? '⇄ В Board' : '⇄ В Herdr', action: 'route' });
      rows.push(refine);
      if (write) rows.push([{ label: '📋 Только в бэклог', action: 'backlog' }]);
    }
    rows.push([{ label: '🗑 Отмена', style: 'danger', action: 'cancel' }]);
  }
  const status = card.intent ? intentStatus(card) : card.cancelled ? 'Отменено' : expired ? 'Срок истёк'
    : card.editing ? '↩️ Ответьте полным новым описанием или измените параметры'
    : held ? '🛑 Red Stop · запуск заблокирован' : !write ? '🔎 Только чтение · порт запуска закрыт'
    : p.create ? 'Запрос на регистрацию · без создания инфраструктуры' : 'Проверьте план перед запуском';
  card.done = !open && !waiting(card);
  ctx.state.present(card, {
    title: `${card.voice ? '🎙' : '📥'} ${p.create ? 'Новый проект' : 'Задача'} · ${p.project}`,
    lead: short(p.scope, 120),
    lines: [`${p.priority} · ${p.tier === 'heavy' ? 'усиленный' : 'стандартный'} · ${title[card.intent?.request.payload.route ?? p.route]}`],
    status,
    clock: open ? { label: 'До закрытия', at: card.expiresAt } : null,
    proof: [`Объём · ${p.scope}`, 'DATA_ONLY · приём через Board и контроль полномочий',
      card.previous, card.intent?.ref && `Квитанция · ${card.intent.ref}`],
  }, rows, { guard: digest({ p, revision: card.revision, editing: card.editing }) });
}

export function intakeTopic(config, thread) {
  if (thread === config.topics.intake) return { project: null };
  const project = Object.keys(config.topics.projects).find(k => config.topics.projects[k] === thread);
  return project ? { project } : null;
}

export async function intake(ctx, m, topic) {
  const { state, tg, config } = ctx;
  const key = 'intake:' + m.message_id;
  let card;
  const reply = m.reply_to_message;
  // Telegram may include the topic service message as the reply root.
  if (reply && reply.message_id !== m.message_thread_id) {
    if (!positive(reply.message_id)) return false;
    card = state.byMessage(reply.message_id);
    if (!card?.editing || card.kind !== 'intake' || card.thread !== m.message_thread_id
        || card.done || card.intent || card.expiresAt <= ctx.now() || !ownMessage(reply, config, card)) return false;
  }
  if (state.card(key)) return false;
  await tg.react(m.message_id, 'received');
  let proposal;
  try { proposal = propose(await memo(ctx, m), config, topic.project, card?.proposal); }
  catch { ctx.log('memo_unavailable'); }
  if (!proposal) {
    await tg.react(m.message_id, 'blocked');
    return false;
  }
  card ??= { key, thread: m.message_thread_id, kind: 'intake', revision: 0, sourceId: m.message_id };
  Object.assign(card, { proposal, voice: !!m.voice, editing: false, revision: card.revision + 1,
    expiresAt: ctx.now() + TTL });
  // Persist the proposal before acknowledging the update. One fresh snapshot
  // per poll batch then determines which controls can be displayed.
  present(ctx, card, null);
  return true;
}

export function intakeChoice(ctx, card, action) {
  const p = card.proposal;
  if (card.cancelled || card.intent || card.expiresAt <= ctx.now()) return false;
  if (action === 'cancel') card.cancelled = true;
  else if (card.editing) {
    const projects = ctx.config.projects;
    if (action === 'review') card.editing = false;
    else if (action === 'priority') p.priority = 'P' + ((Number(p.priority[1]) + 1) % 4);
    else if (action === 'tier') p.tier = p.tier === 'standard' ? 'heavy' : 'standard';
    else if (action === 'project' && !p.create && card.thread === ctx.config.topics.intake) {
      p.project = projects[(projects.indexOf(p.project) + 1) % projects.length];
    } else return false;
  } else if (action === 'refine') card.editing = true;
  else if (action === 'route' && !p.create) p.route = p.route === 'board' ? 'herdr' : 'board';
  else if (action === 'backlog' || (action === 'launch' && !redStop(p.scope))) {
    const route = action === 'backlog' ? 'backlog' : p.route;
    return claim(ctx, card, 'intake', { ...p, route, expiresAt: card.expiresAt,
      proposal: digest({ key: card.key, revision: card.revision, p }) }, title[route]);
  } else return false;
  card.revision++;
  // Invalidate the old keyboard before acknowledging even a local transition.
  delete card.binding;
  card.nonce = null;
  ctx.state.save(card);
  return true;
}

export async function projectIntake(ctx, s) {
  for (const card of ctx.state.active('intake')) {
    if (card.intent) {
      const { route, scope } = card.intent.request.payload;
      const valid = card.expiresAt > ctx.now() && scope === card.proposal.scope
        && (route === 'backlog' || !redStop(scope));
      await reconcile(ctx, card, valid && !s ? undefined : valid && enabled(ctx, s, 'intake'));
    }
    present(ctx, card, s);
    // An expired readback says nothing about the effect at the port.
    if (card.done && card.intent && card.intent.status !== 'unconfirmed') {
      await ctx.tg.react(card.sourceId, card.intent.status === 'applied' ? 'applied' : 'blocked');
    }
  }
}
