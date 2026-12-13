import { escapeText, short, utc } from './html-cards.mjs';
import { array, claim, enabled, hash, intentStatus, ops, reconcile, sha, token, waiting } from './ports.mjs';
import { digest, freshPost } from './state.mjs';
import { object, positive } from './config.mjs';
import { DEFAULT_MS, decisionKinds, technicalDefault } from '../../control-room/telegram-policy.mjs';

export { DEFAULT_MS };
const DAY = 86_400_000;
const keyFor = (project, id) => 'decision:' + digest([project, id]);
const exact = (o, keys) => object(o) && Object.keys(o).every(key => keys.includes(key));
const plain = (s, max) => typeof s === 'string' && s.length <= max && short(s, max) === s && !!s && !s.includes('[скрыто]');

// Stems include inflections (merging, rebased, deleted, etc.). Use Unicode
// letter boundaries for short words so "прод" blocks, but "продолжим" does not.
const english = [
  /(?<!\p{L})(?:(?:git|auto|re)?(?:push|merg|deploy|releas|delet|rebas|reset)|forc(?:e|ing)|publish|production)/u,
  /(?<!\p{L})(?:eras|destroy|destruct|purg|wip[ei]|drop|truncat|sudo|chmod|privacy|security|credential|access|scop[ei]|red.?stop)/u,
  /(?<!\p{L})(?:sign(?:ed|ing|ature|s)?|rm|rmdir|pii|prod)(?!\p{L})/u,
];
const russian = [
  /пуш|мер[дж]|слияни|слить|слеи|форс|ресет|реб[еэ]и[зс]|удал|стереть|стира|очист|снес[тим]|уничтож|обнул/u,
  /продак|(?<!\p{L})прод(?:[аеуы]|ом|ов\p{L}*)?(?!\p{L})|выкат|депло|залеи|зали[влт]|публик(?:ац|ов|у)|релиз|в паблик|на боевои/u,
  /доступ|персональн|приват|безопасн|расшир.*границ|секрет|парол/u,
];
const money = /(?:[$€£₽]|usd(?!\p{L})|доллар|платн|оплат|spend|spent|billed|billing|budget|бюджет)/u;
const lookalikes = { а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c',
  т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's', һ: 'h', ӏ: 'l', ԁ: 'd', υ: 'u', ρ: 'p', ο: 'o',
  0: 'o', 1: 'i', 3: 'e', 5: 's' };

// Normalize a comparison copy only. The scope shown to the owner and its
// digest stay unchanged. A match can revoke authority, never grant it.
export function redStop(text) {
  if (typeof text !== 'string') return true;
  // Decompose compatibility forms and accents before NFC (й → и, ё → е).
  const s = text.normalize('NFKD').toLowerCase()
    .replace(/[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '').normalize('NFC');
  for (const word of s.match(/[\p{L}\p{N}]+/gu) ?? []) {
    if (/\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word)) return true;
  }
  const compact = s.replace(/(?<=\p{L})[\p{P}\p{S}]+(?=\p{L})/gu, '')
    .replace(/(?<!\p{L})(?:\p{L}\s+){2,}\p{L}(?!\p{L})/gu, word => word.replace(/\s+/gu, ''));
  for (const form of new Set([s, compact])) {
    const folded = form.replace(/[\p{L}\p{N}]/gu, c => lookalikes[c] ?? c);
    if (english.some(re => re.test(form) || re.test(folded)) || russian.some(re => re.test(form))
        || money.test(form.replace(/(?<!\p{L})без доплат(?!\p{L})/gu, ''))) return true;
  }
  return false;
}

function eligible(row) {
  const q = row.question;
  const p = q.policy;
  return exact(row, ['itemId', 'version', 'digest', 'project', 'status', 'question'])
    && exact(q, ['schema', 'kind', 'question_id', 'task_id', 'attempt_id', 'epoch', 'respondent',
      'created_at', 'expires_at', 'checkpoint', 'prompt', 'evidence', 'options', 'recommend', 'policy'])
    && q.schema === 'darkfactory.operational.v1' && decisionKinds.includes(q.kind)
    && exact(q.checkpoint, ['sha', 'turn_seq']) && exact(p, ['reversible', 'max_cost_cents',
      'side_effects', 'phase', 'delegation', 'policy_digest', 'basis'])
    && p.reversible === true && Array.isArray(p.side_effects) && p.side_effects.length === 0
    && Number.isSafeInteger(p.max_cost_cents) && p.max_cost_cents >= 0 && p.max_cost_cents <= 500
    && p.phase === 'pre_admission' && ['D-108', 'manual'].includes(p.delegation)
    && hash(p.policy_digest) && plain(p.basis, 130) && plain(q.prompt, 175) && plain(q.evidence, 160)
    && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 4
    && q.options.every(o => exact(o, ['id', 'label', 'tradeoff']) && token(o.id)
      && plain(o.label, 38) && plain(o.tradeoff, 86))
    && escapeText(q.prompt).length <= 430
    && q.options.every(o => escapeText(o.label + o.tradeoff).length <= 390)
    && new Set(q.options.map(o => o.id)).size === q.options.length
    && new Set(q.options.map(o => o.label)).size === q.options.length
    && q.options.some(o => o.id === q.recommend)
    && !redStop([q.prompt, q.evidence, p.basis, ...q.options.flatMap(o => [o.id, o.label, o.tradeoff])].join(' '));
}

function normalize(row, projects, now) {
  const q = row?.question;
  if (!projects.includes(row?.project) || !token(row.itemId) || !positive(row.version)
      || !hash(row.digest) || !object(q) || row.digest !== digest(q)
      || !token(q.question_id) || !token(q.task_id) || !token(q.attempt_id) || !positive(q.epoch)
      || !token(q.respondent) || !positive(q.created_at) || q.created_at > now + 5000
      || !positive(q.expires_at) || q.expires_at <= q.created_at || q.expires_at - q.created_at > DAY
      || !sha(q.checkpoint?.sha) || !positive(q.checkpoint.turn_seq)) return;
  const bound = { itemId: row.itemId, project: row.project, expectedVersion: row.version,
    expectedDigest: row.digest, questionId: q.question_id, taskId: q.task_id, attemptId: q.attempt_id,
    epoch: q.epoch, respondent: q.respondent, expiresAt: q.expires_at,
    checkpoint: { sha: q.checkpoint.sha, turn_seq: q.checkpoint.turn_seq } };
  const confirmed = row.status === 'answered' && token(row.resolution?.ref)
    && ['owner', 'owner_twin'].includes(row.resolution.actor);
  const winner = confirmed && array(q.options).find(o => token(o?.id) && o.id === row.resolution.choice);
  const resolution = winner ? ` · ${short(winner.label, 38)}` : '';
  const reason = confirmed ? `✅ Уже решено · ${row.resolution.actor} · ${row.resolution.ref}${resolution}`
    : q.expires_at <= now || row.status === 'expired' ? '🛑 Срок истёк · решение удержано'
    : q.schema === 'darkfactory.question.v1' || row.status === 'awaiting_signature' ? '🔐 Нужна подпись вне Telegram'
    : row.status !== 'open' || !eligible(row) ? '🛑 Red Stop · только через владельца' : null;
  const choices = array(q.options).slice(0, 4).map(o => ({
    id: token(o?.id) ? o.id : '', label: short(o?.label ?? o, 38), tradeoff: short(o?.tradeoff, 86),
  })).filter(o => o.label).sort((a, b) => Number(b.id === q.recommend) - Number(a.id === q.recommend));
  return { bound, reason, choices, prompt: short(q.prompt, 175), evidence: short(q.evidence, 160),
    basis: short(q.policy?.basis, 130), createdAt: q.created_at,
    technical: !reason && technicalDefault(q),
    delegated: !reason && q.policy.delegation === 'D-108',
    finished: confirmed || row.status === 'expired' || q.expires_at <= now };
}

function decisions(ctx, s) {
  const map = new Map();
  const items = new Set();
  const projects = ctx.config.projects;
  const rows = array(ops(s).questions);
  const counts = new Map();
  for (const r of rows) counts.set(r?.itemId, (counts.get(r?.itemId) ?? 0) + 1);
  for (const r of rows) {
    if (!projects.includes(r?.project) || !token(r.question?.question_id)) continue;
    const key = keyFor(r.project, r.question.question_id);
    const d = normalize(r, projects, ctx.now());
    if (token(r.itemId)) items.add(r.itemId);
    map.set(key, map.has(key) || counts.get(r.itemId) !== 1 ? undefined : d);
  }
  // The current observer's unbound "action.cli" can never be invoked.
  for (const row of array(s?.needsYou)) {
    if (row?.kind !== 'question' || !projects.includes(row.project) || !token(row.id) || items.has(row.id)) continue;
    const id = token(row.action?.questionId) ? row.action.questionId : row.id;
    const key = keyFor(row.project, id);
    if (!map.has(key)) map.set(key, {
      bound: { itemId: row.id, project: row.project, questionId: id, taskId: short(row.taskId, 22) },
      prompt: short(row.prompt, 175), evidence: short(row.evidence, 160),
      choices: array(row.options).slice(0, 4).map(o => ({ label: short(o, 42) })),
      reason: '🔎 Только чтение · нет привязки Herdr',
    });
  }
  return map;
}

function offer(ctx, card, s, d) {
  const unlocked = !d.reason && enabled(ctx, s, 'answers');
  const automatic = unlocked && d.delegated && enabled(ctx, s, 'defaults')
    && card.confirmedUnsent?.expectedVersion !== d.bound.expectedVersion;
  const guard = digest({ bound: d.bound, automatic, window: DEFAULT_MS });
  // Legacy offers lack mid and might have been armed by a silent edit.
  const since = automatic && card.mid && card.offered?.mid === card.mid && card.offered.binding === guard
    ? card.offered.at : null;
  const deadline = since && since + DEFAULT_MS;
  return { unlocked, automatic, guard, since, deadline };
}

function present(ctx, card, s, d, override) {
  const { state } = ctx;
  const { bound, choices } = d;
  const { unlocked, automatic, guard, since, deadline } = offer(ctx, card, s, d);
  const canAnswer = unlocked && !override && !card.intent;
  const timed = canAnswer && automatic && card.recoveredClockFor !== guard
    && (deadline || ctx.now() + DEFAULT_MS) < bound.expiresAt;
  if (timed && !since) freshPost(card);
  const rows = canAnswer ? choices.map((o, n) => [{
    label: n === 0 ? `${o.label} (Recommended)` : o.label,
    style: n === 0 ? 'primary' : undefined, action: o.id,
  }]) : [];
  const label = timed ? 'D-108 · автовыбор' : 'Срок';
  const at = timed ? deadline : bound.expiresAt;
  const action = card.intent;
  const status = action ? intentStatus(card) : override ?? d.reason ?? (!unlocked
    ? '🔎 Только чтение · порт ответов закрыт'
    : timed ? `★ ${choices[0].label} · ${deadline ? 'D-108' : 'через 5 мин после доставки'}`
    : 'Только ваш выбор');
  const audit = action?.request.payload.defaultAudit;
  card.decision = d;
  card.clockFor = timed ? guard : null;
  if (!card.clockFor && !action) delete card.offered;
  card.done = action ? !waiting(card) : !!d.finished;
  state.present(card, {
    title: `${action || d.finished ? 'Решение' : 'Нужен выбор'} · ${bound.project} #${bound.taskId}`,
    lead: d.prompt || 'Нужна сверка с владельцем',
    lines: choices.map((o, n) => `${n + 1}. ${o.label}${o.tradeoff ? ' · ' + o.tradeoff : ''}`),
    proof: [d.evidence, d.basis && `Основание · ${d.basis}`,
      d.createdAt && `Данные от ${utc(d.createdAt)} · срок ${utc(bound.expiresAt)}`,
      bound.checkpoint && `${bound.checkpoint.sha.slice(0, 7)} · ход ${bound.checkpoint.turn_seq} · эпоха ${bound.epoch}`,
      (audit || (timed && since)) && `Доставка ${utc(audit?.deliveredAt ?? since)} · автовыбор ${utc(audit?.dueAt ?? deadline)}`,
      card.previous && `Предыдущий выбор · ${card.previous}`,
      action?.ref && `Квитанция ${action.ref} · ${utc(action.confirmedAt)}`],
    clock: at && !action && !d.finished && !override ? { label, at } : null,
    status,
  }, rows, { guard, silent: !canAnswer });
}

function choose(ctx, card, option, audit) {
  const d = card.decision;
  const o = d.choices.find(o => o.id === option);
  if (!o || d.reason) return false;
  return claim(ctx, card, 'answers', { ...d.bound, choice: o.id, ...(audit ? { defaultAudit: audit } : {}) },
    o.label, audit ? 'owner_twin' : 'owner');
}

export function answer(ctx, card, option) {
  return choose(ctx, card, option);
}

async function settle(ctx, card, s, d) {
  const req = card.intent.request;
  const auto = req.actor === 'owner_twin';
  const current = d && offer(ctx, card, s, d);
  const ok = current?.unlocked && digest(d.bound) === digest(card.decision.bound)
    && d.bound.expiresAt > ctx.now() && d.choices.some(o => o.id === req.payload.choice)
    && (!auto || (d.technical && current.automatic && req.payload.defaultAudit.policy === 'D-115'
      && d.choices[0].id === req.payload.choice) || (current.deadline && current.deadline <= ctx.now()
      && current.deadline === req.payload.defaultAudit.dueAt && d.choices[0].id === req.payload.choice));
  const retryable = !s && card.decision.bound.expiresAt > ctx.now();
  await reconcile(ctx, card, retryable ? undefined : !!ok);
  if (card.decision.technical) {
    card.done = !waiting(card);
    ctx.state.save(card);
    if (card.done) ctx.log('technical_default_' + card.intent.status);
    return;
  }
  // A closed canonical question may win before our request leaves this process.
  if (d?.finished && card.intent.status === 'stale') {
    card.previous = intentStatus(card);
    delete card.intent;
    present(ctx, card, s, d);
  } else present(ctx, card, s, card.decision);
}

export async function projectDecisions(ctx, snapshot, allowDefaults = false) {
  const map = decisions(ctx, snapshot);
  const active = ctx.state.active('decision');
  for (const card of active) {
    const d = map.get(card.key);
    if (card.intent) {
      await settle(ctx, card, snapshot, d);
      map.delete(card.key);
    } else if (!d && card.decision.technical) {
      if (snapshot) ctx.state.save({ ...card, done: true });
    } else if (!d) {
      present(ctx, card, snapshot, card.decision, snapshot
        ? '🛑 Нет актуального вопроса · выбор закрыт' : '🔎 Нет свежего снимка · выбор на паузе');
    }
  }
  for (const [key, d] of map) {
    if (!d) continue;
    const previous = ctx.state.card(key);
    if (previous?.decision?.finished || (!previous && d.finished)) continue;
    if (previous?.decision?.technical && d.finished && !previous.mid) {
      if (!previous.done) ctx.state.save({ ...previous, done: true });
      continue;
    }
    const card = previous ?? { key, kind: 'decision', thread: ctx.config.topics.decisions };
    const prior = card.decision?.bound;
    if (card.intent) {
      // Only a new, higher version can replace a definitively unsent choice.
      if (card.intent.status !== 'stale' || !(d.bound.expectedVersion > prior.expectedVersion)) continue;
      card.previous = intentStatus(card);
      delete card.intent;
    }
    if (prior?.expectedVersion && (!d.bound.expectedVersion || d.bound.expectedVersion < prior.expectedVersion
        || (d.bound.expectedVersion === prior.expectedVersion && digest(prior) !== digest(d.bound)))) {
      present(ctx, card, snapshot, card.decision, '🛑 Нарушена версия вопроса · выбор закрыт');
      continue;
    }
    if (d.technical) {
      // Never infer delegation from free text or a legacy observer row.
      if (card.mid) present(ctx, card, snapshot, d, 'Вопрос закрыт');
      else if (!previous) ctx.log('technical_default_observed');
      card.decision = d;
      card.done = false;
      if (!card.mid) {
        card.desired = card.posted;
        card.nonce = null;
        delete card.binding;
        delete card.offered;
      }
      ctx.state.save(card);
      if (!allowDefaults || !offer(ctx, card, snapshot, d).automatic) continue;
      const fresh = await ctx.ports.snapshot();
      const current = decisions(ctx, fresh).get(key);
      if (!current?.technical || digest(current.bound) !== digest(d.bound)
          || !offer(ctx, card, fresh, current).automatic) continue;
      const audit = { basis: current.basis, policy: 'D-115' };
      if (choose(ctx, card, current.choices[0].id, audit)) await settle(ctx, card, fresh, current);
      continue;
    }
    present(ctx, card, snapshot, d);
    const { since, deadline } = offer(ctx, card, snapshot, d);
    if (!allowDefaults || !deadline || deadline > ctx.now() || deadline >= d.bound.expiresAt
        || !card.mid || card.shownBinding !== card.binding) continue;
    const fresh = await ctx.ports.snapshot();
    const current = decisions(ctx, fresh).get(key);
    if (!current || current.reason || digest(current.bound) !== digest(d.bound)
        || !enabled(ctx, fresh, 'defaults') || !enabled(ctx, fresh, 'answers')) continue;
    const audit = { deliveredAt: since, dueAt: deadline, basis: d.basis, policy: 'D-108' };
    if (choose(ctx, card, current.choices[0].id, audit)) await settle(ctx, card, fresh, current);
  }
}
