import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createControlRoomAggregator } from '../control-room/aggregator.mjs';
import { miniappConfig, validInitData } from '../control-room/miniapp.mjs';
import { button, fixture } from './v2-fixture.mjs';
import { loadOpsConfig } from './v2/config.mjs';
import { mobileSnapshot, renderSnapshotHtml } from './v2/html-report.mjs';

const now = Date.UTC(2030, 1, 2);
const date = now / 1000;
const cfg = miniappConfig({ TELEGRAM_OWNER_USER_ID: '42', TELEGRAM_BOT_TOKEN: '11:synthetic',
  TELEGRAM_OPS_PROJECTS: 'alpha,hilbert' });
function sign(changes = {}, token = cfg.token) {
  const params = new URLSearchParams({ user: JSON.stringify({ id: 42, first_name: 'A+B & Я' }),
    query_id: 'test', auth_date: date, signature: 'signed-as-data', ...changes });
  const data = Array.from(params, ([k, v]) => k + '=' + v).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  params.set('hash', createHmac('sha256', secret).update(data).digest('hex'));
  return params.toString();
}

test('Telegram HMAC includes signature, sorted decoded fields, strict numeric identity and second boundaries', () => {
  assert.deepEqual(cfg.projects, ['alpha']);
  assert.ok(validInitData(sign(), cfg, now));
  assert.ok(validInitData(sign({ auth_date: date - 300 }), cfg, now));
  for (const data of ['', 'invalid', sign() + '&hash=00', sign() + '&user=42', sign() + '&auth_date=' + date,
    sign().replace('signed-as-data', 'forged'), sign().replace('test', 'hack'), sign().replace('hash=', 'hash=0'),
    sign().replace('test', '%ZZ'), sign().replace('hash=', 'missing='), sign({ user: 'null' }),
    sign({ user: '{"id":"42"}' }), sign({ user: '{"id":43}' }), sign({ user: '{' }), sign({ auth_date: date - 301 }),
    sign({ auth_date: date + 1 }), sign({ auth_date: date + '.0' }), sign({ query_id: 'x\nuser=42' }),
    sign({}, '11:other'), sign() + 'x'.repeat(8192)]) assert.equal(validInitData(data, cfg, now), false);
  for (const config of [{}, { ...cfg, ownerId: '42' }, { ...cfg, token: '' }, { ...cfg, ownerId: null }]) {
    assert.equal(validInitData(sign(), config, now), false);
  }
});

test('Control Room serves local assets and authenticates before collection, Funnel listener excludes private routes', async t => {
  let reads = 0, legacy = 0;
  const room = createControlRoomAggregator({ port: 0, miniappPort: 0, miniapp: cfg, now: () => now,
    bbThreadsProvider: async () => { legacy++; return []; },
    modelsProvider: null, finopsProvider: null, telemetryProvider: async () => null,
    hilbertTelemetryProvider: async () => ({ secret: 'hidden' }),
    boardTasksProvider: async () => { reads++; return { ok: true, tasks: [] }; } });
  await room.start();
  t.after(() => room.stop());
  const root = 'http://127.0.0.1:' + room.miniappPort;
  const api = '/api/miniapp/snapshot';
  const headers = { authorization: 'tma ' + sign() };
  for (const path of ['/', '/api/snapshot', '/api/events', '/api/telegram/receipts', '/api/health',
    '/miniapp/%2e%2e/api/snapshot', '/miniapp//api/snapshot', '/api/miniapp/snapshot?initData=bad']) {
    assert.equal((await fetch(root + path, { headers })).status, 404);
  }
  assert.equal((await fetch(root + api, { method: 'POST', headers })).status, 405);
  for (const data of ['', sign({ auth_date: date - 301 }), sign({ user: '{"id":1}' }), sign({}, '11:forged')]) {
    const res = await fetch(root + api, { headers: data ? { authorization: 'tma ' + data } : {} });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'forbidden' });
  }
  assert.equal(reads, 0);
  for (const base of [root, 'http://127.0.0.1:' + room.port]) {
    const page = await fetch(base + '/miniapp/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    assert.doesNotMatch(await page.text(), /https?:|synthetic|initData|hidden/);
    for (const file of ['client.mjs', 'dashboard.css', 'dashboard.mjs', 'telegram-web-app.js']) {
      const res = await fetch(base + '/miniapp/' + file);
      assert.equal(res.status, 200);
      if (file === 'telegram-web-app.js') assert.match(await res.text(), /Telegram.WebApp/);
    }
    const response = await fetch(base + api, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const data = await response.json();
    assert.deepEqual(Object.keys(data).sort(), ['alerts', 'at', 'hosts', 'paused', 'queued', 'quotas', 'running', 'shipped']);
    assert.doesNotMatch(JSON.stringify(data), /synthetic|hidden|telegramOps|token/i);
  }
  assert.ok(reads > 0);
  const privateUrl = 'http://127.0.0.1:' + room.port + '/api/snapshot';
  const ops = await fetch(privateUrl, { headers: { 'x-control-room-view': 'telegram-ops' } });
  assert.ok((await ops.json()).boardStatus.ok);
  assert.equal(legacy, 0);
  assert.equal((await fetch(privateUrl)).status, 200);
  assert.equal(legacy, 1);
});

test('Mini App config, forum deep link, HTTPS safety and deprecated feed fallback', async t => {
  const url = 'https://room.example:8443/miniapp/';
  const f = await fixture(t, { TELEGRAM_OPS_MINIAPP_URL: url });
  for (const bad of ['http://room.example/', url + '?', url + '#', url + '?key=x', url + '#test',
    'https://user:pw@room.example/', 'https://@room.example/', 'https://room.example/../', 'https://room.example/\n']) {
    assert.throws(() => loadOpsConfig({ ...f.source, TELEGRAM_OPS_MINIAPP_URL: bad }));
  }
  const legacy = { ...f.source, TELEGRAM_OPS_ASTRA_FILE: '/old' };
  assert.equal(loadOpsConfig(legacy).runsFile, '/old');
  assert.equal(loadOpsConfig({ ...legacy, TELEGRAM_OPS_RUNS_FILE: '/current' }).runsFile, '/current');
  assert.throws(() => loadOpsConfig({ ...legacy, TELEGRAM_OPS_RUNS_FILE: './runs' }));
  await f.step(0);
  const card = f.ctx.state.card('cockpit');
  assert.deepEqual(button(card.message, '📱'), { text: '📱 Control Room', web_app: { url } });
  assert.deepEqual(button(f.message('cockpit'), '📱'), { text: '📱 Control Room', url: 'https://t.me/fixture_ops_bot?startapp' });
  assert.equal(f.config.quiet, null);
});

test('dashboard and offline document escape hostile fields and omit secrets, links and unrelated data', async t => {
  const f = await fixture(t);
  const s = { ...f.snapshot, ts: new Date(f.now()).toISOString(),
    running: [{ id: 1, repoId: 'alpha', title: '<img src=x onerror=evil()> & "тест"' },
      { id: 2, repoId: 'hilbert', title: 'NEVER' }],
    queued: [f.config.token, f.config.portToken, 'secret=value', 'https://bad.example', '//bad.example',
      'data:text/html', 'Bearer NEVER', 'tg://test', 'ghp_' + 'z'.repeat(32)]
      .map((title, i) => ({ id: i + 1, repoId: 'alpha', title })),
    recentlyCompleted: [{ id: 4, repoId: 'alpha', title: 'Готово', updatedAt: new Date(f.now()).toISOString() }],
    models: { ok: true, models: [{ id: 'quota', quotaPct: 35, token: 'NEVER' }] },
    fleetTelemetry: { hosts: [{ host: 'host-a', alerts: [], stale: false, diskPct: 70, memPct: 42 }] },
    eventsTail: [{ token: 'NEVER' }] };
  s.telegramOps.incidents = [{ project: 'alpha', status: 'open', title: '<script>x()</script>', severity: 'bad' }];
  const html = renderSnapshotHtml(f.ctx, s);
  const data = mobileSnapshot(f.ctx, s);
  assert.equal(data.running.count, 1);
  assert.equal(data.queued.count, 9);
  assert.match(html, /&lt;img src=x onerror=evil\(\)&gt; &amp; &quot;тест&quot;/);
  assert.match(html, /&lt;script&gt;x\(\)&lt;\/script&gt;/);
  assert.match(html, /<details open>/);
  assert.match(html, /Готово/);
  assert.match(html, /35%/);
  assert.match(html, /host-a/);
  assert.doesNotMatch(html, /<script|<img|<link|href=|url\(|https?:|\/\/|data:|tg:|NEVER|fixture|secret|ghp_|bad\.example/i);
  assert.doesNotMatch(JSON.stringify(data), /NEVER|fixture|secret|ghp_|bad\.example|token/i);
});

test('owner-only HTML callback and command share a durable limit and fresh multipart send to Cockpit', async t => {
  const f = await fixture(t);
  await f.step(0);
  const cockpit = f.message('cockpit');
  const html = button(cockpit, '📄 HTML-срез');
  const other = { id: 33, is_bot: false };
  f.tap(cockpit, html, other);
  f.tap({ ...cockpit, message_thread_id: 5 }, html);
  f.send(f.inbound(1, '/html'), other);
  f.send({ ...f.inbound(1, '/html'), forward_date: 1 });
  await f.step();
  assert.equal(f.all('sendDocument').length, 0);
  f.intercept = ({ method }, reply) => {
    if (method !== 'sendDocument') return;
    reply({ ok: true, result: { ...cockpit, document: { file_id: 'file' } } });
    return true;
  };
  f.snapshot.running = [{ id: 1, repoId: 'alpha', title: 'Только что' }];
  f.tap(cockpit, html);
  f.tap(cockpit, html);
  await f.step();
  const calls = () => f.all('sendDocument');
  assert.equal(calls().length, 1);
  assert.match(f.all('answerCallbackQuery').at(-1).body.text, /Лимит/);
  assert.match(calls()[0].headers['content-type'], /multipart\/form-data/);
  const body = calls()[0].raw.toString();
  assert.match(body, /name="chat_id"\r\n\r\n-12\r\n/);
  assert.match(body, /name="message_thread_id"\r\n\r\n1\r\n/);
  assert.match(body, /filename="control-room-snapshot.html"/);
  assert.match(body, /Только что/);
  f.restart();
  f.send(f.inbound(5, '/html'));
  await f.step(59_999);
  assert.equal(calls().length, 1);
  f.send(f.inbound(1, '/html'));
  await f.step(1200);
  assert.equal(calls().length, 2);
  f.snapshot.boardStatus.ok = false;
  f.send(f.inbound(1, '/html'));
  await f.step(60_000);
  assert.equal(calls().length, 2);
});

test('delivery and dashboard docs are worker-neutral', () => {
  for (const name of ['TELEGRAM_OPS_OS_V2', 'TELEGRAM_OPS_OS_V2_CUTOVER', 'TELEGRAM_MINIAPP_AND_HTML_CUTOVER', 'CONTROL_ROOM_TELEGRAM_PORT']) {
    const text = readFileSync(new URL('../../docs/' + name + '.md', import.meta.url), 'utf8');
    assert.doesNotMatch(text, /astra|1,?200,?000|20 минут|19:59/i);
  }
});

test('Telegram 429 on a document pauses the entire bridge and never replays the upload', async t => {
  const f = await fixture(t);
  await f.step(0);
  f.intercept = ({ method }, reply) => {
    if (method !== 'sendDocument') return;
    reply({ ok: false, error_code: 429, parameters: { retry_after: 90 } }, 429);
    return true;
  };
  f.send(f.inbound(1, '/html'));
  await f.step();
  assert.equal(f.ctx.tg.paused(), 90_000);
  assert.equal(f.all('sendDocument').length, 1);
  f.restart();
  const polls = f.all('getUpdates').length;
  await f.step(89_999);
  assert.equal(f.all('getUpdates').length, polls);
  await f.step(1);
  assert.equal(f.all('sendDocument').length, 1);
  assert.equal(f.all('getUpdates').length, polls + 1);
});
