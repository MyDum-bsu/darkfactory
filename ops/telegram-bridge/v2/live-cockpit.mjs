import { progress, short } from './html-cards.mjs';
import { array, enabled, ops, sha, token } from './ports.mjs';
import { digest } from './state.mjs';

const pct = n => Number.isFinite(n) && n >= 0 && n <= 100;
const percent = n => pct(n) ? Math.round(n) + '%' : '—';
const projectOf = t => t?.repoId ?? t?.labels?.repo_id ?? t?.labels?.project
  ?? (typeof t?.channel === 'string' ? t.channel.split('/')[0] : null);
const taskId = t => t?.id ?? t?.task_id;
const identified = t => token(taskId(t)) || (Number.isSafeInteger(taskId(t)) && taskId(t) > 0);

export function boardRows(snapshot, projects, lane) {
  const explorer = snapshot.boardExplorer;
  if (Array.isArray(explorer?.projects)) {
    const boards = explorer.projects.filter(b => projects.includes(b?.id));
    if (boards.some(b => !Array.isArray(b.lanes?.[lane]))) return null;
    return boards.flatMap(b => b.lanes[lane].filter(identified).map(t => ({ ...t, id: String(taskId(t)), project: b.id })));
  }
  const field = { running: 'running', ready: 'queued', completed: 'recentlyCompleted' }[lane];
  const fromChannels = lane === 'completed' && Array.isArray(explorer?.channels);
  const tasks = fromChannels ? explorer.channels.flatMap(c => array(c?.tasks)
    .filter(t => ['completed', 'done'].includes(t?.state))) : snapshot[field];
  if (!Array.isArray(tasks)) return null;
  return tasks.filter(t => identified(t) && projects.includes(projectOf(t))).map(t => ({
    ...t, id: String(taskId(t)), project: projectOf(t),
  }));
}

function stages(s, running, kind) {
  const measured = ops(s).progress?.[kind];
  if (measured) return progress(measured.done, measured.total);
  const nodes = (running ?? []).map(t => {
    const match = array(s.activeTrees).filter(a => String(a?.taskId) === String(t.id) && projectOf(a) === t.project);
    return match.length === 1 && array(match[0].stages).find(node => node?.kind === kind)?.status;
  });
  if (!nodes.every(n => ['pass', 'fail', 'running', 'pending'].includes(n))) return 'нет данных';
  const failed = nodes.filter(n => n === 'fail').length;
  return progress(nodes.filter(n => n === 'pass').length, nodes.length) + (failed ? ` · 🔴 ${failed}` : '');
}

function view(ctx, s) {
  const { projects } = ctx.config;
  const active = boardRows(s, projects, 'running');
  const queued = boardRows(s, projects, 'ready');
  const hosts = array(s.fleetTelemetry?.hosts).filter(h => token(h?.host));
  const health = hosts.length && hosts.every(h => Array.isArray(h.alerts) && typeof h.stale === 'boolean')
    ? `${hosts.filter(h => !h.stale && !h.alerts.length).length}/${hosts.length} в норме` : 'нет данных';
  const disks = hosts.filter(h => h.stale === false && pct(h.diskPct)).map(h => h.diskPct);
  const quotas = s.models?.ok === true ? array(s.models.models).filter(m => m && m.effectiveStatus !== 'disabled' && pct(m.quotaPct)) : [];
  const quota = percent(quotas.reduce((max, m) => Math.max(max, m.quotaPct), -1));
  const streams = new Map();
  for (const task of active ?? []) streams.set(task.project, (streams.get(task.project) ?? 0) + 1);
  const flows = Array.from(streams, ([name, count]) => `${name} ×${count}`).sort();
  const last = ctx.state.get('lastShipped');
  const blocked = ctx.state.active('alert').length;
  const title = s.killSwitch === true ? '🛑 Включена блокировка'
    : blocked ? `🟠 Фабрика · инциденты ${blocked}` : '🏭 Фабрика · обзор';
  return {
    title, lead: `В работе ${active?.length ?? '—'}   ·   Очередь ${queued?.length ?? '—'}   ·   Потоки ${active ? streams.size : '—'}`,
    lines: [short(flows.join('  /  '), 72),
      `L1   ${stages(s, active, 'l1_local')}`, `L2   ${stages(s, active, 'l2_critic')}`,
      `Узлы ${health} · диск ${percent(disks.reduce((max, p) => Math.max(max, p), -1))}`,
      `Квоты · пик ${quota}`],
    status: ['answers', 'intake', 'cutover'].some(k => enabled(ctx, s, k)) ? null : '🔎 Только чтение',
    proof: [
      ...hosts.slice(0, 12).map(h => `${h.stale ? '⚪' : h.alerts?.length ? '🟠' : '·'} ${h.host} · ${h.stale ? 'устарело' : 'диск ' + percent(h.diskPct) + ' · ОЗУ ' + percent(h.memPct)}`),
      ...quotas.slice(0, 8).map(m => `Квота · ${short(m.id, 42)} · ${percent(m.quotaPct)}`),
      ...array(active).slice(0, 16).map(t => `${t.project} #${short(t.id, 16)} · ${short(t.title, 94)}`),
      sha(last?.sha) && `${last.project} · SHA ${last.sha.slice(0, 7)}`,
    ],
  };
}

// Update the timestamp only on a material change or periodic heartbeat. The
// relative timestamp on the pinned message exposes even a dead polling loop.
export function projectCockpit(ctx, snapshot) {
  const card = ctx.state.card('cockpit') ?? { key: 'cockpit', kind: 'cockpit', thread: ctx.config.topics.cockpit };
  const content = snapshot ? view(ctx, snapshot) : {
    title: '🟠 Нет свежего снимка', lead: 'Control Room недоступен · действия приостановлены',
    status: 'Проверяю связь автоматически',
  };
  const hash = digest(content);
  if (hash !== card.contentHash || (snapshot && ctx.now() - card.asOf >= 15 * 60_000)) {
    card.contentHash = hash;
    if (snapshot) card.asOf = Date.parse(snapshot.ts);
  }
  if (card.asOf) content.clock = { label: snapshot ? 'Снимок' : 'Последний снимок', at: card.asOf };
  ctx.state.present(card, content, [[{ label: '📄 HTML-срез', action: 'html' }]], { pin: true });
}
