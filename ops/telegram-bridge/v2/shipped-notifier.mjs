import { readSecureFile } from '../config.mjs';
import { githubLink, publications, workerSource } from '../../control-room/telegram-policy.mjs';
import { positive } from './config.mjs';
import { escapeText, short } from './html-cards.mjs';
import { boardRows } from './live-cockpit.mjs';
import { array, claim, enabled, hash, intentStatus, ops, reconcile, sha, token, waiting } from './ports.mjs';
import { digest } from './state.mjs';

const DAY = 86_400_000;
const action = 'request_cutover';

function workerRuns(ctx) {
  if (!ctx.config.runsFile) return [];
  try {
    const doc = JSON.parse(readSecureFile(ctx.config.runsFile, 1024 * 1024));
    if (doc.version === 2 && Array.isArray(doc.runs)) return doc.runs.filter(r => workerSource(r?.source));
  } catch { /* Do not forward a path, private transcript or exception. */ }
  ctx.log('runs_feed_unavailable');
  return [];
}

function release(ctx, raw, canonical) {
  if (!ctx.config.projects.includes(raw?.project) || raw.status !== 'completed'
      || (raw.source !== 'board' && !workerSource(raw.source))) return;
  const isRun = workerSource(raw.source);
  if (isRun && (!token(raw.runId) || !token(raw.invocationId) || raw.invocationId !== raw.registeredInvocationId
      || raw.exitCode !== 0 || raw.turnCompleted !== true || raw.artifactsVerified !== true
      || raw.terminalFailure !== false || !hash(raw.artifactDigest))) return;
  const task = positive(raw.taskId) ? String(raw.taskId) : raw.taskId ?? null;
  if ((!task && !isRun) || (task !== null && !token(task))) return;
  const subject = { project: raw.project, ...(task ? { taskId: task } : { runId: raw.runId, invocationId: raw.invocationId }) };
  const key = 'shipped:' + digest(subject);
  const completedAt = positive(raw.completedAt) && raw.completedAt <= ctx.now() + 5000 ? raw.completedAt : null;
  const commit = sha(raw.sha) ? raw.sha : null;
  const metrics = array(raw.metrics).slice(0, 4)
    .filter(m => short(m?.name) && short(m.before) && short(m.after))
    .map(m => `${short(m.name, 24)}  ${short(m.before, 28)} → ${short(m.after, 28)}`);
  const tests = array(raw.tests).slice(0, 8).filter(x => typeof x === 'string')
    .map(x => short(x, 120)).filter(s => s && !s.includes('[скрыто]'));
  const plan = raw.plan;
  const fields = ['target', 'change', 'smoke', 'rollback'];
  const validPlan = commit && raw.verified === true && completedAt && tests.length > 0
    && token(plan?.target) && Object.keys(plan).length === fields.length
    && fields.every(k => typeof plan[k] === 'string' && !!plan[k] && short(plan[k], 128) === plan[k]
      && escapeText(plan[k]).length <= 240 && !plan[k].includes('[скрыто]'))
    && raw.planDigest === digest({ ...subject, sha: commit, plan });
  const verified = !!commit && !!completedAt && raw.verified === true && (canonical || isRun);
  const publication = verified && typeof raw.publication === 'string' && Object.hasOwn(publications, raw.publication)
    ? raw.publication : null;
  return { key, subject, isRun, completedAt, sha: commit, title: short(raw.title, 136), metrics, tests,
    summary: short(raw.summary, 160), takeaway: short(raw.takeaway, 120), publication,
    githubUrl: verified ? githubLink(raw.githubUrl, commit) : null,
    artifact: isRun ? raw.artifactDigest : null, plan: validPlan ? plan : null,
    binding: canonical && validPlan ? { ...subject, sha: commit, target: plan.target, planDigest: raw.planDigest } : null };
}

export function releases(ctx, s) {
  const entries = new Map();
  for (const task of s ? (boardRows(s, ctx.config.projects, 'completed') ?? []) : []) {
    const r = release(ctx, { project: task.project, taskId: task.id, title: task.title, status: 'completed',
      source: 'board', sha: task.receiptSha, completedAt: Date.parse(task.updatedAt) }, false);
    if (r) entries.set(r.key, r);
  }
  const canonical = new Set();
  for (const [list, bound] of [[workerRuns(ctx), false], [array(ops(s).releases), true]]) {
    for (const raw of list) {
      const r = release(ctx, raw, bound);
      if (!r) continue;
      const prior = entries.get(r.key);
      // Different builds claiming the same completion must never share a gate.
      if (prior?.conflict || (prior?.sha && prior.sha !== r.sha) || canonical.has(r.key)) {
        prior.binding = null;
        prior.conflict = true;
        continue;
      }
      if (bound) canonical.add(r.key);
      entries.set(r.key, r);
    }
  }
  return entries;
}

function present(ctx, card, s) {
  const r = card.release;
  const p = r.plan;
  const postponed = card.until > ctx.now();
  const writable = !postponed && r.binding && enabled(ctx, s, 'cutover');
  const rows = [];
  if (writable && !card.intent) rows.push([{ label: 'Запросить выкатку', action: 'cutover', style: 'primary' }]);
  rows.push([{ label: card.details ? '↩️ Кратко' : '🔍 Подробнее', action: 'details' }]);
  if (!card.intent) rows.at(-1).push(postponed
    ? { label: 'Вернуть', action: 'resume' } : { label: '⏸ Отложить', action: 'defer' });
  const status = card.intent ? intentStatus(card) : postponed ? '⏸ Отложено на сутки'
    : r.conflict ? '🛑 Расхождение квитанций' : null;
  const summary = r.summary || (/[а-яё]/i.test(p?.change) ? p.change : r.title) || 'Задача завершена';
  const takeaway = r.metrics[0] || r.takeaway || (r.artifact ? 'Артефакты проверены'
    : p ? 'Проверки пройдены · ' + r.tests.length : null);
  const location = publications[r.publication] ?? (r.githubUrl?.includes('/tree/') ? 'Ветка на GitHub'
    : r.githubUrl ? 'Коммит на GitHub' : p ? 'Сборка проверена' : r.isRun ? 'Запуск завершён' : 'Готово в Board');
  const details = [p && p.change !== summary && 'Изменение · ' + p.change,
    p && 'Проверка · ' + p.smoke, p && 'Откат · ' + p.rollback, ...r.metrics.slice(1)].filter(Boolean);
  const proof = [r.sha && 'SHA · ' + r.sha.slice(0, 7),
    r.artifact && takeaway !== 'Артефакты проверены' && 'Артефакты проверены', ...r.tests, card.previous];
  // Only the separately bound cutover request may reach the approval port.
  if (writable) proof.push('D-109 · для выпуска нужна отдельная подпись');
  // A historical read-only card can still be opened by nonce. It needs no
  // periodic rendering unless the feed changes, a gate is open or a timer runs.
  card.dormant = !postponed && !waiting(card) && (!r.binding || !!card.intent);
  ctx.state.present(card, {
    title: '📦 ' + r.subject.project + (r.subject.taskId ? ' · #' + r.subject.taskId : ''),
    lead: summary,
    lines: [takeaway, r.conflict ? null : location, ...(card.details ? details : [])],
    clock: postponed ? { label: 'Вернётся', at: card.until } : null,
    status, proof: [...(card.details ? [] : details), ...proof],
    githubUrl: !r.conflict && githubLink(r.githubUrl, r.sha),
  }, rows, { guard: { binding: r.binding, revision: card.revision } });
}

export function shippedChoice(ctx, card, choice) {
  card.dormant = false;
  if (choice === 'details') card.details = !card.details;
  else if (card.intent) return false;
  else if (choice === 'defer') card.until = ctx.now() + DAY;
  else if (choice === 'resume') card.until = 0;
  else if (choice === 'cutover' && card.release.binding && !(card.until > ctx.now())) {
    return claim(ctx, card, 'cutover', { action, ...card.release.binding }, 'Запрос выкатки');
  } else return false;
  card.revision = (card.revision ?? 0) + 1;
  delete card.binding;
  card.nonce = null;
  ctx.state.save(card);
  return true;
}

export async function projectShipped(ctx, s) {
  const { state } = ctx;
  const start = state.get('since') ?? ctx.now();
  if (!state.get('since')) state.set('since', start);
  const current = releases(ctx, s);
  let last = state.get('lastShipped');
  const active = state.active('shipped');
  state.batch(() => {
    const seeded = state.get('boardSeeded');
    for (const r of current.values()) {
      if (r.completedAt && r.sha && !r.conflict && (!last || last.at < r.completedAt)) {
        last = { at: r.completedAt, project: r.subject.project, sha: r.sha };
        state.set('lastShipped', last);
      }
      const prior = state.card(r.key);
      if (prior) {
        if (prior.dormant && prior.observed !== digest(r)) active.push(prior);
        if (!prior.done || !r.sha || r.sha === prior.baseline || !(r.completedAt >= start)) continue;
      }
      // Bootstrap quietly. Untimed rows on the first complete read are history.
      if (r.completedAt ? r.completedAt < start : !seeded) {
        state.save({ key: r.key, kind: 'shipped', done: true, baseline: r.sha });
        continue;
      }
      active.push({ key: r.key, kind: 'shipped', thread: ctx.config.topics.shipped, release: r });
    }
    const boardCompleted = s ? (boardRows(s, ctx.config.projects, 'completed') ?? []) : [];
    if (s && !seeded && boardCompleted.length > 0) state.set('boardSeeded', true);
  });
  for (const card of active) {
    const r = current.get(card.key);
    card.observed = r ? digest(r) : null;
    if (card.intent?.status === 'stale' && r?.binding && digest(r.binding) !== digest(card.release.binding)) {
      card.previous = 'Предыдущий план · запрос не отправлен';
      delete card.intent;
    }
    if (card.intent) {
      const valid = r?.binding && digest(r.binding) === digest(card.release.binding) && enabled(ctx, s, 'cutover');
      await reconcile(ctx, card, s ? !!valid : undefined);
    } else if (r) {
      const previous = card.release;
      if (r.sha && r.sha === previous.sha && !r.plan && !r.conflict && previous.plan) {
        // Preserve the proof, but revoke the gate on a partial feed.
        card.release = { ...previous, binding: null };
      } else card.release = r;
    } else {
      card.release.binding = null;
    }
    present(ctx, card, s);
  }
}
