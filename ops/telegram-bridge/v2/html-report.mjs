// A bounded, text-only projection shared by the Mini App and the standalone
// report. Never serialize source rows, prompts, URLs, receipts or port data.
import { readFileSync } from 'node:fs';
import { fleetAlerts } from './alerts-dedup.mjs';
import { boardRows } from './live-cockpit.mjs';
import { array, ops, token } from './ports.mjs';
import { releases } from './shipped-notifier.mjs';
import { short } from './html-cards.mjs';
import { renderDashboard } from '../../control-room/miniapp/dashboard.mjs';

const css = readFileSync(new URL('../../control-room/miniapp/dashboard.css', import.meta.url), 'utf8');
const pct = x => Number.isFinite(x) && x >= 0 && x <= 100 ? Math.round(x) : null;

export function mobileSnapshot(ctx, snapshot) {
  const { projects, token: botToken, portToken, asrToken } = ctx.config;
  const secrets = [botToken, portToken, asrToken].filter(Boolean);
  function label(value) {
    if (typeof value !== 'string' || value.length > 512 || secrets.some(x => value.includes(x))) return '—';
    const text = short(value, 144);
    if (!text || /\[скрыто\]|\/\/|www\.|(?:https?|mailto|data|javascript|file|tg):|bearer|token|secret|password|api[_-]?key|authorization|cookie|initdata|github_pat_|xox[baprs]-|AKIA|[\w-]{32,}|\d+:[\w-]{6,}/i.test(text)) return '—';
    return text;
  }
  const tasks = lane => {
    const rows = snapshot.boardStatus?.ok === true ? boardRows(snapshot, projects, lane) : null;
    return rows && { count: rows.length, items: rows.slice(0, 30).map(t => ({
      project: label(t.project), title: label(t.title),
    })) };
  };
  const fleet = snapshot.fleetTelemetry;
  const hosts = array(fleet?.hosts).filter(h => token(h?.host)).slice(0, 64).map(h => ({
    name: label(h.host), disk: h.stale === false ? pct(h.diskPct) : null,
    memory: h.stale === false ? pct(h.memPct) : null,
    health: h.stale !== false || !Array.isArray(h.alerts) ? 'unknown' : h.alerts.length ? 'warn' : 'ok',
  }));
  const quotas = snapshot.models?.ok === true ? array(snapshot.models.models)
    .filter(m => m && m.effectiveStatus !== 'disabled' && pct(m.quotaPct) !== null)
    .map(m => ({ name: label(m.id), percent: pct(m.quotaPct) }))
    .sort((a, b) => b.percent - a.percent).slice(0, 24) : [];
  const shipped = [...releases(ctx, snapshot).values()].filter(r => !r.conflict && r.completedAt)
    .sort((a, b) => b.completedAt - a.completedAt).slice(0, 10).map(r => ({
      project: label(r.subject.project), title: label(r.summary || r.plan?.change || r.title),
      at: new Date(r.completedAt).toISOString(),
    }));
  const alerts = [...fleetAlerts(fleet), ...array(ops(snapshot).incidents)
    .filter(a => projects.includes(a?.project) && a.status === 'open' && ['warn', 'bad'].includes(a.severity))]
    .slice(0, 32).map(a => ({ project: label(a.project), title: label(a.title), critical: a.severity === 'bad' }));
  return { at: new Date(snapshot.ts).toISOString(), paused: snapshot.killSwitch === true,
    running: tasks('running'), queued: tasks('ready'), hosts, quotas, shipped, alerts };
}

// Adapt the v1 report's single-document envelope and size ceiling. Native
// disclosure controls work even when the offline viewer disables JavaScript.
export function renderSnapshotHtml(ctx, snapshot) {
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Darkfactory Control Room · Срез</title><style>${css}</style></head>
<body><header class="masthead"><div class="brand"><span class="led"></span><h1>Control Room</h1></div><span class="mode-chip">Офлайн-срез</span></header>
<main>${renderDashboard(mobileSnapshot(ctx, snapshot))}</main></body></html>`;
  if (Buffer.byteLength(html) > 512 * 1024) throw Error('report_too_large');
  return html;
}
