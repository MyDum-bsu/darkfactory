import { short, utc } from './html-cards.mjs';
import { array, ops, token } from './ports.mjs';
import { digest, freshPost } from './state.mjs';

export const COOLDOWN = 10 * 60_000;
const kinds = {
  disk_pressure: ['Диск заполнен', 'Проверьте свободное место и срок хранения артефактов'],
  memory_pressure: ['Мало памяти', 'Проверьте нагрузку перед новым запуском'],
  load_pressure: ['Перегрузка узла', 'Проверьте число параллельных задач'],
  host_stale: ['Нет сигнала', 'Проверьте сборщик телеметрии'],
  burn_rate_high: ['Высокий расход', 'Проверьте лимиты и активные запуски'],
  high_rework_rate: ['Много доработок', 'Сверьте причины непройденных проверок'],
};

export function fleetAlerts(fleet) {
  return array(fleet?.anomalies).filter(a => Object.hasOwn(kinds, a?.kind)
    && (!a.host || token(a.host)) && ['bad', 'warn'].includes(a.severity)).map(a => {
    const [title, next] = kinds[a.kind];
    return { id: a.kind, source: 'fleet', project: a.host || 'fleet', severity: a.severity, title,
      next, proof: Number.isFinite(a.metric) && Number.isFinite(a.threshold) ?
        `Замер ${a.metric} · порог ${a.threshold}` : '', status: 'open' };
  });
}

function recovered(snapshot, item) {
  const { fleetTelemetry: fleet, telemetry } = snapshot;
  if (!Array.isArray(fleet?.anomalies) || !Array.isArray(fleet.hosts)) return false;
  // A computed zero from an empty fleet is not evidence of cost recovery.
  if (item.id === 'burn_rate_high' && telemetry?.ok !== false) {
    const usd = telemetry?.burnRatePerHrUsd ?? telemetry?.hourlyBurnUsd
      ?? telemetry?.liveFactory?.burnRatePerHrUsd ?? telemetry?.liveFactoryBurnRatePerHrUsd;
    return Number.isFinite(usd) && usd >= 0 && usd <= 2;
  }
  if (item.id === 'high_rework_rate' && telemetry?.ok !== false) {
    const counts = array(telemetry?.attempts).slice(-32).map(a => a?.rounds?.rework)
      .filter(n => Number.isFinite(n) && n >= 0);
    const ratio = telemetry?.reworkRatio ?? telemetry?.reworkRate ?? telemetry?.rework_rate ?? telemetry?.recentReworkRatio;
    if (Number.isFinite(ratio) && Number.isFinite(telemetry?.runs) && telemetry.runs >= 3) {
      return ratio >= 0 && ratio <= 0.5;
    }
    return counts.length >= 3 && counts.filter(n => n > 0).length * 2 <= counts.length;
  }
  const h = fleet.hosts.find(h => h?.host === item.project);
  if (h?.stale !== false) return false;
  const below = (n, limit) => Number.isFinite(n) && n >= 0 && n < limit;
  switch (item.id) {
    case 'host_stale': return true;
    case 'disk_pressure': return below(h.diskPct, 85);
    case 'memory_pressure': return below(h.memPct, 85);
    case 'load_pressure': return below(h.load1m, h.cpuCores * 1.5);
    default: return false;
  }
}

function update(ctx, item, key) {
  const old = ctx.state.card(key);
  const resolved = item.status === 'resolved';
  if (resolved && (!old || old.done)) return;
  const now = ctx.now();
  const card = old ?? { kind: 'alert', key, thread: ctx.config.topics.alerts };
  const escalation = item.severity === 'bad' && card.item?.severity !== 'bad';
  if (!resolved && old && !card.done && !escalation &&
      (digest(card.item) === digest(item) || now - card.changed < COOLDOWN)) return;
  const notify = !resolved && (escalation || card.done);
  if (notify && old) {
    if (card.sending) {
      // Keep the old ambiguous send recoverable, without letting it suppress
      // a distinct escalation or recurrence. Both changes share the alert batch.
      ctx.state.present({ ...card, key: 'past:' + digest([key, card.sending]), done: true },
        { title: 'Инцидент обновлён', lead: 'См. новое сообщение · ' + card.item.id });
      delete card.sending;
    }
    freshPost(card);
  }
  if (!old || old.done) card.opened = now;
  if (!resolved) card.item = item;
  card.changed = now;
  card.done = resolved;
  const detail = card.item;
  const audible = notify || detail.severity === 'bad' || (!card.mid && card.silent === false);
  const header = resolved ? '🟢 RESOLVED' : detail.severity === 'bad' ? '🔴 Инцидент' : '🟠 Внимание';
  if (resolved && !card.mid && !card.sending) {
    // A short incident that cleared while backlogged shouldn't generate a page.
    card.desired = card.posted;
    ctx.state.save(card);
    return;
  }
  ctx.state.present(card, {
    title: `${header} · ${detail.project}`,
    lead: `${detail.title} · ${resolved ? 'норма восстановлена' : detail.next}`,
    proof: [`С ${utc(card.opened)}${resolved ? ' до ' + utc(now) : ''} · ${detail.id}`,
      detail.proof, resolved && item.proof !== detail.proof && item.proof],
  }, [], { silent: resolved || !audible });
}

export function projectAlerts(ctx, s) {
  if (!s) return;
  const ext = ops(s);
  const incidents = array(ext.incidents);
  let complete = ext.incidentsComplete === true && Array.isArray(ext.incidents);
  const items = new Map();
  const entries = [...incidents, ...fleetAlerts(s.fleetTelemetry)];
  for (const [index, raw] of entries.entries()) {
    const fleet = index >= incidents.length;
    if (!token(raw?.id) || (!fleet && !ctx.config.projects.includes(raw?.project))
        || !['open', 'resolved'].includes(raw.status) || (raw.status === 'open'
          && (!['warn', 'bad'].includes(raw.severity) || !short(raw.title) || !short(raw.next)))) {
      complete = false;
      continue;
    }
    const source = fleet ? 'fleet' : 'room';
    const key = 'incident:' + digest([source, raw.project, raw.id]);
    const item = { source, project: raw.project, id: raw.id, status: raw.status, severity: raw.severity,
      title: short(raw.title, 72), next: short(raw.next, 108), proof: short(raw.proof, 640) };
    if (items.has(key) && digest(items.get(key)) !== digest(item)) {
      complete = false;
      items.set(key, null);
    } else items.set(key, item);
  }
  for (const [key, item] of items) if (item) update(ctx, item, key);
  for (const { key, item } of ctx.state.active('alert')) {
    if (items.has(key)) continue;
    if (item.source === 'fleet' ? recovered(s, item) : complete) {
      update(ctx, { ...item, status: 'resolved' }, key);
    }
  }
}
