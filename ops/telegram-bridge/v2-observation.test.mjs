import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './v2-fixture.mjs';
import { COOLDOWN, projectAlerts } from './v2/alerts-dedup.mjs';
import { loadOpsConfig } from './v2/config.mjs';

test('the optional cockpit URL accepts a private Serve root only and never becomes a callback', async t => {
  const url = 'https://room.synthetic.ts.net/';
  const f = await fixture(t, { TELEGRAM_OPS_COCKPIT_URL: url });
  for (const invalid of ['http://room.synthetic.ts.net/', 'https://public.example/', url + '?key=123',
    url + 'action', 'https://user@room.synthetic.ts.net/', url + '#token']) {
    assert.throws(() => loadOpsConfig({ ...f.source, TELEGRAM_OPS_COCKPIT_URL: invalid }));
  }
  await f.step(0);
  const b = f.message('cockpit').reply_markup.inline_keyboard.flat()[0];
  assert.equal(b.url, url);
  assert.equal(b.callback_data, undefined);
  assert.deepEqual(f.ctx.state.card('cockpit').actions, ['html']);
});

function cockpit(f) {
  f.snapshot.boardExplorer = { projects: [
    { id: 'alpha', lanes: {
      running: [{ id: 'r1', title: 'Сборка <i>*версии*</i>' }, { id: 'r2', title: 'Тесты' }],
      ready: [{ id: 'queued' }],
      completed: [{ id: 'historic', receiptSha: 'b'.repeat(40), updatedAt: new Date(f.now() - 3600_000).toISOString() }],
    } },
    { id: 'hilbert', lanes: { running: [{ id: 'p1', title: 'Personal' }], ready: [], completed: [] } },
  ] };
  const pass = { kind: 'l1_local', status: 'pass' };
  f.snapshot.activeTrees = [
    { repoId: 'alpha', taskId: 'r1', stages: [pass, { kind: 'l2_critic', status: 'fail' }] },
    { repoId: 'alpha', taskId: 'r2', stages: [pass, { kind: 'l2_critic', status: 'pass' }] },
  ];
  f.snapshot.fleetTelemetry = { hosts: [{ host: 'first', memPct: 18, diskPct: 74, stale: false, alerts: [] }], anomalies: [] };
  f.snapshot.models = { ok: true, models: [{ id: 'tier-a', quotaPct: 22, effectiveStatus: 'active' }] };
  f.snapshot.hilbert_telemetry = { token: 'NEVER_RENDER' };
}

test('one cockpit and pin, authenticated updates, no churn, scoped metrics and no fake zeroes', async t => {
  const f = await fixture(t);
  cockpit(f);
  await f.step(0);
  const m = f.message('cockpit');
  assert.match(m.text, /В работе 2.*Очередь 1.*Потоки 1/);
  assert.match(m.text, /L1 ▰{8} 2\/2/);
  assert.match(m.text, /L2 ▰{4}▱{4} 1\/2 · 🔴 1/);
  assert.match(m.text, /диск 74%/);
  assert.match(m.text, /22%[\s\S]*SHA bbbbbbb/);
  assert.doesNotMatch(m.text, /NEVER_RENDER|hilbert|Personal|<i>|\*/);
  assert.ok(m.disable_notification);
  await f.step();
  f.restart();
  for (let i = 0; i < 8; i++) await f.step(16_000);
  assert.equal(f.all('sendMessage').length, 1);
  assert.equal(f.all('pinChatMessage').length, 1);
  assert.equal(f.all('pinChatMessage')[0].body.message_id, m.message_id);
  assert.equal(f.all('editMessageText').length, 0);
  f.snapshot.boardExplorer.projects[0].lanes.ready.push({ id: 'second' });
  delete f.snapshot.activeTrees;
  await f.step(16_000);
  assert.match(f.message('cockpit').text, /Очередь 2/);
  assert.match(f.message('cockpit').text, /L1 нет данных/);
  f.snapshot.ts = new Date(f.now() - 60_000).toISOString();
  await f.step(16_000);
  assert.match(f.message('cockpit').text, /Нет свежего снимка/);
  delete f.snapshot.ts;
  await f.step(16_000);
  assert.equal(f.all('sendMessage').length, 1);
  assert.ok(f.all('editMessageText').every(c => c.body.message_id === m.message_id));
  assert.equal(f.all('getMe').length, 2);
  assert.equal(f.all('getChat').length, 2);
  assert.equal(f.all('setMyCommands').length, 0);
});

test('incidents deduplicate across cooldown and restart, only confirmed recovery permits a new page', async t => {
  const f = await fixture(t);
  const incident = { project: 'alpha', id: 'disk', severity: 'bad', status: 'open',
    title: 'Заканчивается место', next: 'Проверьте кэш', proof: '92% & растёт' };
  const room = f.snapshot.telegramOps;
  room.incidents = [incident, incident];
  await f.step(0);
  const m = f.message('alerts');
  assert.match(m.text, /🔴 Инцидент/);
  assert.equal(m.disable_notification, false);
  await f.step();
  await f.step();
  f.restart();
  incident.proof = '94%';
  await f.step(20_000);
  assert.match(f.message('alerts').text, /92% &amp;/);
  await f.step(COOLDOWN);
  assert.match(f.message('alerts').text, /94%/);
  room.incidents = [];
  await f.step(20_000);
  assert.match(f.message('alerts').text, /🔴/);
  room.incidentsComplete = true;
  f.snapshot.boardStatus.ok = false;
  await f.step(20_000);
  assert.match(f.message('alerts').text, /🔴/);
  f.snapshot.boardStatus.ok = true;
  room.incidents = [null];
  await f.step(20_000);
  assert.match(f.message('alerts').text, /🔴/);
  room.incidents = [];
  await f.step(20_000);
  assert.match(f.message('alerts').text, /🟢 RESOLVED/);
  room.incidents = [incident];
  await f.step(20_000);
  const reopened = f.message('alerts');
  assert.match(reopened.text, /🔴/);
  assert.notEqual(reopened.message_id, m.message_id);
  assert.equal(reopened.disable_notification, false);
  assert.match(f.messages.get(m.message_id).text, /🟢 RESOLVED/);
  incident.status = 'resolved';
  await f.step(20_000);
  assert.match(f.message('alerts').text, /🟢 RESOLVED/);
  assert.equal(f.all('sendMessage').filter(c => c.body.message_thread_id === m.message_thread_id).length, 2);
  assert.equal(f.all('editMessageText').filter(c => c.body.message_id === m.message_id).length, 2);
  assert.equal(f.all('editMessageText').filter(c => c.body.message_id === reopened.message_id).length, 1);
});

test('warn → bad and RESOLVED → warn each notify once, even in the same minute and quiet hours', async t => {
  const f = await fixture(t, { TELEGRAM_OPS_QUIET_HOURS: '23-11' });
  const incident = { project: 'alpha', id: 'cpu', severity: 'warn', status: 'open',
    title: 'Нагрузка', next: 'Проверьте узел' };
  f.snapshot.telegramOps.incidents = [incident];
  await f.step(0);
  const warn = f.message('alerts');
  assert.equal(warn.disable_notification, true);
  incident.severity = 'bad';
  await f.step(15_000);
  const bad = f.message('alerts');
  assert.match(bad.text, /🔴 Инцидент/);
  assert.notEqual(bad.message_id, warn.message_id);
  assert.equal(bad.disable_notification, false);
  incident.status = 'resolved';
  await f.step(15_000);
  assert.match(f.messages.get(bad.message_id).text, /RESOLVED/);
  incident.severity = 'warn';
  incident.status = 'open';
  f.restart();
  await f.step(15_000);
  const again = f.message('alerts');
  assert.equal(again.text, warn.text);
  assert.equal(again.disable_notification, false);
  assert.notEqual(again.message_id, bad.message_id);
  assert.equal(f.ctx.state.active('alert')[0].previousMid, bad.message_id);
  f.restart();
  await f.step(15_000);
  assert.equal(f.all('sendMessage').filter(c => c.body.message_thread_id === warn.message_thread_id).length, 3);
});

test('an ambiguous warn stays held separately and never swallows a distinct escalation', async t => {
  const f = await fixture(t);
  const incident = { project: 'alpha', id: 'cpu', severity: 'warn', status: 'open',
    title: 'Нагрузка', next: 'Проверьте узел' };
  f.snapshot.telegramOps.incidents = [incident];
  f.intercept = ({ method }, _, res) => {
    if (method !== 'sendMessage') return;
    res.destroy();
    return true;
  };
  await f.step(0);
  assert.equal(f.ctx.state.holds().length, 1);
  f.intercept = null;
  incident.severity = 'bad';
  await f.step(15_000);
  assert.equal(f.message('alerts').disable_notification, false);
  assert.match(f.message('alerts').text, /🔴/);
  assert.equal(f.ctx.state.active('alert').length, 1);
  const [prior] = f.ctx.state.listHolds();
  assert.equal(prior.closed, true);
  assert.equal(f.ctx.state.confirmAbsent(prior.id), false);
});

test('real fleet anomaly recovers only from a fresh measurement of the same host', async t => {
  const f = await fixture(t);
  const fleet = f.snapshot.fleetTelemetry;
  fleet.anomalies = [{ kind: 'disk_pressure', host: 'first', severity: 'warn', metric: 91, threshold: 85 }];
  await f.step(0);
  assert.match(f.message('alerts').text, /Диск заполнен/);
  fleet.anomalies = [];
  fleet.hosts = [{ host: 'other', stale: false, diskPct: 12 }];
  await f.step(20_000);
  fleet.hosts.push({ host: 'first', stale: true, diskPct: 10 });
  await f.step(20_000);
  assert.match(f.message('alerts').text, /Диск заполнен/);
  fleet.hosts[1].stale = false;
  await f.step(20_000);
  assert.match(f.message('alerts').text, /🟢 RESOLVED/);
});

test('coalescing suppresses resolved backlogs, delivery budgets survive a restart', async t => {
  const f = await fixture(t);
  const room = f.snapshot.telegramOps;
  room.incidents = Array.from({ length: 22 }, (_, i) => ({ id: 'i' + i, project: 'alpha', title: 'Сбой',
    status: 'open', severity: 'warn', next: 'Проверить' }));
  projectAlerts(f.ctx, f.snapshot);
  room.incidents.at(-1).status = 'resolved';
  projectAlerts(f.ctx, f.snapshot);
  for (let i = 0; i < 22; i++) {
    if (i === 10) f.restart();
    f.advance(1200);
    await f.ctx.tg.flush();
  }
  assert.equal(f.all('sendMessage').length, 16);
  f.advance(60_000);
  for (let i = 0; i < 10; i++) {
    f.advance(1200);
    await f.ctx.tg.flush();
  }
  assert.equal(f.all('sendMessage').length, 21);
  assert.equal(f.ctx.state.dirty().length, 0);
});

test('aggregate incident recovery requires evidence rather than an empty anomaly list', async t => {
  const f = await fixture(t);
  const fleet = f.snapshot.fleetTelemetry;
  fleet.anomalies = [{ kind: 'burn_rate_high', host: null, severity: 'bad', metric: 3, threshold: 2 },
    { kind: 'high_rework_rate', host: null, severity: 'warn', metric: 0.8, threshold: 0.5 }];
  await f.step(0);
  await f.step();
  assert.equal(f.ctx.state.active('alert').length, 2);
  fleet.anomalies = [];
  fleet.summary = { hourlyBurnUsd: 0 };
  await f.step(16_000);
  assert.equal(f.ctx.state.active('alert').length, 2);
  f.snapshot.telemetry = { hourlyBurnUsd: 1, runs: 5, reworkRatio: 0.2 };
  await f.step(16_000);
  await f.step();
  assert.equal(f.ctx.state.active('alert').length, 0);
  const cards = [...f.messages.values()].filter(m => m.message_thread_id === f.config.topics.alerts);
  assert.equal(cards.length, 2);
  assert.ok(cards.every(m => m.text.includes('🟢 RESOLVED')));
});
