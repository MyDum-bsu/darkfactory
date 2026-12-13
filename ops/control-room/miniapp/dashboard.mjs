// Pure renderer for browser and Node. Only fixed markup, escaped text and
// numeric meter values cross the HTML boundary.
const text = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const percent = n => Number.isFinite(n) ? n + '%' : '—';
const time = iso => text(iso.slice(8, 10) + '.' + iso.slice(5, 7) + ' · ' + iso.slice(11, 16));
const row = (name, note, tone = '') => `<li><span>${text(name)}</span><small class="${tone}">${text(note)}</small></li>`;
const metric = (name, n, tone = '') => `<div><dt>${name}</dt><dd class="${tone}">${text(n ?? '—')}</dd></div>`;
function section(name, items, count, empty) {
  return `<details open><summary>${name}<small>${text(count ?? '—')}</small></summary>
    ${items.length ? '<ul>' + items.join('') + '</ul>' : '<p>' + empty + '</p>'}</details>`;
}

export function renderDashboard(data) {
  const { hosts, running, queued, quotas, shipped, alerts } = data;
  const healthy = hosts.filter(h => h.health === 'ok').length;
  const good = hosts.length && healthy === hosts.length;
  const tasks = (title, group) => section(title, group?.items.map(t => row(t.title, t.project)) ?? [],
    group?.count, group ? 'Задач нет' : 'Board недоступен');
  const fleet = hosts.map(h => row(h.name, h.health === 'unknown' ? 'Нет сигнала'
    : (h.health === 'warn' ? 'Сбой · ' : '') + 'Диск ' + percent(h.disk) + ' · ОЗУ ' + percent(h.memory),
    h.health === 'ok' ? '' : 'warn'));
  const usage = quotas.map(q => `<li><span>${text(q.name)}</span>
    <progress aria-label="Квота" max="100" value="${Number(q.percent)}"></progress>
    <small>${percent(q.percent)}</small></li>`);
  const incidents = alerts.map(a => row(a.title, a.project, a.critical ? 'bad' : 'warn'));
  return `<p class="stamp">Снимок на ${time(data.at)} UTC</p>
    ${data.paused ? '<strong class="bad">Запись заблокирована</strong>' : ''}
    <dl>${metric('Узлы в норме', hosts.length ? healthy + '/' + hosts.length : null, good ? 'ok' : 'warn')}
    ${metric('В работе', running?.count)}${metric('В очереди', queued?.count)}</dl>
    ${section('Оповещения', incidents, alerts.length, 'Активных инцидентов нет')}
    ${section('Узлы', fleet, hosts.length, 'Нет телеметрии')}
    ${tasks('Активные задачи', running)}${tasks('Очередь Board', queued)}
    ${section('Квоты', usage, usage.length, 'Нет замеров')}
    ${section('Последние выпуски', shipped.map(r => row(r.title, r.project + ' · ' + time(r.at))), shipped.length, 'Нет свежих квитанций')}`;
}
