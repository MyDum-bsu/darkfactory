// Pure renderer for browser and Node. Only fixed markup, escaped text and
// numeric meter values cross the HTML boundary. Zero scripts, external URLs or data URIs.
const text = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const clamp = n => Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
const percent = n => clamp(n) !== null ? clamp(n) + '%' : '—';
const meterTone = n => n === null ? '' : n >= 88 ? 'bad' : n >= 75 ? 'warn' : '';
const time = iso => typeof iso === 'string' && iso.length >= 16
  ? text(iso.slice(8, 10) + '.' + iso.slice(5, 7) + ' · ' + iso.slice(11, 16))
  : '—';

function kpi(label, value, tone = '') {
  return `<div class="kpi ${tone}"><dt>${label}</dt><dd class="${tone}">${text(value ?? '—')}</dd></div>`;
}

function meterBar(label, n) {
  return n === null
    ? `<span class="meter-empty" role="img" aria-label="${text(label)}: нет данных"></span>`
    : `<progress class="meter-bar ${meterTone(n)}" max="100" value="${n}" aria-label="${text(label)}"></progress>`;
}

function meter(label, value) {
  const n = clamp(value);
  return `<div class="meter-row"><span class="meter-label">${label}</span>` +
    meterBar(label, n) +
    `<span class="meter-val">${percent(n)}</span></div>`;
}

function hostCard(h) {
  const led = h.health === 'ok' ? '' : h.health === 'warn' ? 'warn' : 'muted';
  const stateLabel = h.health === 'ok' ? 'Норма' : h.health === 'warn' ? 'Внимание' : 'Нет сигнала';
  const meters = h.health === 'unknown'
    ? '<p class="empty-note">Нет свежего сигнала телеметрии</p>'
    : meter('Диск', h.disk) + meter('ОЗУ', h.memory);
  return `<article class="host-card"><div class="host-head"><span class="host-name"><span class="led ${led}"></span>${text(h.name)}</span>` +
    `<span class="host-state ${led}">${stateLabel}</span></div>${meters}</article>`;
}

function feedCard(project, title, right = '', tone = '') {
  const cleanTitle = title === '—' ? 'Служебная задача (чувствительные поля скрыты)' : title;
  const muted = title === '—' ? ' muted' : '';
  return `<li class="feed-item ${tone}"><div class="feed-meta"><span class="proj-tag">${text(project)}</span>` +
    (right ? `<span class="feed-time">${right}</span>` : '') +
    `</div><div class="feed-title${muted}">${text(cleanTitle)}</div></li>`;
}

function panel(title, count, body, { open = true, pillTone = '', cls = '' } = {}) {
  const sumCls = cls ? ` class="${cls}"` : '';
  return `<details${open ? ' open' : ''}><summary${sumCls}>${title}` +
    `<span class="count-pill ${pillTone}">${text(count ?? '—')}</span></summary>` +
    `<div class="panel-body">${body}</div></details>`;
}

export function renderDashboard(data) {
  const { hosts = [], running, queued, quotas = [], shipped = [], alerts = [] } = data;
  const healthy = hosts.filter(h => h.health === 'ok').length;
  const allOk = hosts.length > 0 && healthy === hosts.length;
  const statusLed = data.paused ? 'bad' : alerts.some(a => a.critical) ? 'bad' : alerts.length || !allOk ? 'warn' : '';
  const statusText = data.paused ? 'Запись на паузе' : alerts.length ? `Инциденты · ${alerts.length}` : 'Контур активен';

  const metaBar = `<div class="meta-bar"><span class="status-pill${data.paused ? ' paused' : ''}">` +
    `<span class="led ${statusLed}"></span>${statusText}</span>` +
    `<span>Снимок · ${time(data.at)} UTC</span></div>`;

  const kpis = `<dl class="kpi-grid">` +
    kpi('Узлы в норме', hosts.length ? `${healthy}/${hosts.length}` : '—', allOk ? 'ok' : hosts.length ? 'warn' : '') +
    kpi('В работе', running?.count ?? '—', (running?.count ?? 0) > 0 ? 'warn' : '') +
    kpi('Очередь Board', queued?.count ?? '—', '') +
    kpi('Выпуски', shipped.length, shipped.length ? 'ok' : '') +
    `</dl>`;

  const alertsBlock = alerts.length
    ? panel('Оповещения', alerts.length,
        `<ul class="feed">${alerts.map(a => feedCard(a.project, a.title, a.critical ? 'CRITICAL' : 'WARN', a.critical ? 'bad' : 'warn')).join('')}</ul>`,
        { open: true, pillTone: 'bad', cls: 'alert-panel' })
    : `<div class="all-clear"><span class="led"></span>Активных инцидентов нет</div>`;

  const hostsBody = hosts.length
    ? `<div class="host-grid">${hosts.map(hostCard).join('')}</div>`
    : '<p class="empty-note">Нет телеметрии узлов</p>';
  const hostsBlock = panel('Инфраструктура · Узлы', hosts.length ? `${healthy}/${hosts.length}` : 0, hostsBody,
    { open: true, pillTone: allOk ? 'ok' : '' });

  const shippedBody = shipped.length
    ? `<ul class="feed">${shipped.map(r => feedCard(r.project, r.title, time(r.at))).join('')}</ul>`
    : '<p class="empty-note">Нет свежих подтверждённых выпусков</p>';
  const shippedBlock = panel('Последние выпуски', shipped.length, shippedBody,
    { open: shipped.length > 0, pillTone: shipped.length ? 'ok' : '' });

  const runningItems = running?.items ?? [];
  const runningBody = runningItems.length
    ? `<ul class="feed">${runningItems.map(t => feedCard(t.project, t.title, 'в работе', 'warn')).join('')}</ul>`
    : `<p class="empty-note">${running ? 'Сейчас активных задач нет' : 'Board недоступен'}</p>`;
  const runningBlock = panel('Активные задачи', running?.count ?? '—', runningBody,
    { open: runningItems.length > 0 });

  const queuedItems = queued?.items ?? [];
  const queuedBody = queuedItems.length
    ? `<ul class="feed">${queuedItems.map(t => feedCard(t.project, t.title, 'в очереди')).join('')}</ul>`
    : `<p class="empty-note">${queued ? 'Очередь Board пуста' : 'Board недоступен'}</p>`;
  const queuedBlock = panel('Очередь Board', queued?.count ?? '—', queuedBody,
    { open: queuedItems.length > 0 && !runningItems.length });

  const quotasBody = quotas.length
    ? `<ul class="feed">${quotas.map(q => {
        const n = clamp(q.percent);
        return `<li class="quota-item"><span class="quota-name">${text(q.name)}</span>` +
          meterBar(q.name, n) +
          `<span class="meter-val">${percent(n)}</span></li>`;
      }).join('')}</ul>`
    : '<p class="empty-note">Числовых замеров квот пока нет</p>';
  const quotasBlock = panel('Квоты моделей', quotas.length, quotasBody, { open: quotas.length > 0 });

  return metaBar + kpis + alertsBlock + hostsBlock + runningBlock + shippedBlock + queuedBlock + quotasBlock;
}
