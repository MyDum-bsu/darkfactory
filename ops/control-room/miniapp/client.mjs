import { renderDashboard } from './dashboard.mjs';

const app = window.Telegram?.WebApp;
const button = document.querySelector('#refresh');
const status = document.querySelector('#status');
const dashboard = document.querySelector('main');
const accent = app?.themeParams?.button_color;
if (/^#[a-f0-9]{6}$/i.test(accent)) document.documentElement.style.setProperty('--accent', accent);
app?.ready();
app?.expand();
try {
  if (app?.isVersionAtLeast?.('6.9')) {
    app.setHeaderColor?.('#121316');
    app.setBackgroundColor?.('#121316');
  }
} catch {}

async function refresh() {
  const denied = 'Откройте Control Room заново в Telegram с аккаунта владельца.';
  button.disabled = true;
  status.textContent = 'Обновление…';
  try {
    if (!app?.initData) throw Error('denied');
    const result = await fetch('/api/miniapp/snapshot', {
      headers: { Authorization: 'tma ' + app.initData }, credentials: 'omit', redirect: 'error',
      cache: 'no-store', signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) throw Error(result.status === 403 ? 'denied' : 'unavailable');
    const closed = [...dashboard.querySelectorAll('details')].map(d => !d.open);
    dashboard.innerHTML = renderDashboard(await result.json());
    dashboard.querySelectorAll('details').forEach((d, i) => { if (closed[i]) d.open = false; });
    status.textContent = '';
  } catch (error) {
    dashboard.replaceChildren();
    status.textContent = error.message === 'denied' ? denied : 'Нет свежего снимка. Повторите позже.';
  } finally {
    button.disabled = false;
  }
}

button.addEventListener('click', refresh);
refresh();
