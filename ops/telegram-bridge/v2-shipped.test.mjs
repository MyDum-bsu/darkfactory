import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { button, fixture } from './v2-fixture.mjs';
import { digest } from './v2/state.mjs';

function release(f, extra = {}) {
  const plan = { target: 'factory', change: 'Добавлена проверка очереди',
    smoke: 'Проверить /health', rollback: 'Вернуть предыдущий SHA' };
  const commit = 'a'.repeat(40);
  return { status: 'completed', source: 'board', project: 'alpha', taskId: '42', title: 'Проверка очереди',
    completedAt: f.now(), sha: commit, verified: true, tests: ['node --test · 12 из 12'],
    metrics: [{ name: 'Задержка', before: '80 мс', after: '35 мс' }], plan,
    planDigest: digest({ project: 'alpha', taskId: '42', sha: commit, plan }), ...extra };
}

function run(f, extra = {}) {
  return release(f, { source: 'worker', invocationId: 'inv-a', registeredInvocationId: 'inv-a',
    runId: 'run-a', artifactDigest: 'c'.repeat(64), exitCode: 0, turnCompleted: true,
    artifactsVerified: true, terminalFailure: false, ...extra });
}

async function boot(f) {
  await f.step(0);
  await f.step();
  await f.step();
}

const releases = f => f.all('sendMessage').filter(c => c.body.message_thread_id === f.config.topics.shipped);

test('Board receipt and verified worker unify by subject, details and defer edit in place, D-109 requests the gate once', async t => {
  const f = await fixture(t);
  const r = release(f);
  f.snapshot.telegramOps.releases = [r];
  f.snapshot.boardExplorer = { channels: [{ name: 'alpha', tasks: [{ repoId: r.project, state: 'completed',
    title: r.title, id: r.taskId, receiptSha: r.sha, updatedAt: new Date(f.now()).toISOString() }] }] };
  f.config.runsFile = join(f.dir, 'worker');
  writeFileSync(f.config.runsFile, JSON.stringify({ version: 2, runs: [run(f)] }), { mode: 0o600 });
  await boot(f);
  const first = f.message('shipped');
  assert.match(first.text, /80 мс → 35 мс/);
  assert.match(first.text, /Добавлена проверка очереди[\s\S]*<blockquote expandable>.*Проверка[\s\S]+Откат[\s\S]+12 из 12/);
  assert.ok(first.disable_notification);
  f.tap(first, button(first, 'Подробнее'));
  await f.step();
  assert.match(f.message('shipped').text.split('<blockquote')[0], /Проверить \/health/);
  const showing = f.message('shipped');
  f.tap(showing, button(showing, 'Отложить'));
  await f.step();
  assert.match(f.message('shipped').text, /Отложено/);
  f.restart();
  f.tap(first, button(first, 'Запросить выкатку'));
  await f.step(30 * 60_000);
  assert.equal(f.all('cutover').length, 0);
  const deferred = f.message('shipped');
  f.tap(deferred, button(deferred, 'Вернуть'));
  await f.step();
  const current = f.message('shipped');
  assert.equal(button(current, 'Запросить выкатку').text, 'Запросить выкатку');
  f.tap(current, button(current, 'Запросить выкатку'));
  f.tap(current, button(current, 'Запросить выкатку'));
  await f.step();
  assert.equal(f.all('cutover').length, 1);
  assert.deepEqual(f.all('cutover')[0].body.payload, { project: 'alpha', taskId: '42', action: 'request_cutover',
    sha: r.sha, planDigest: r.planDigest, target: 'factory' });
  const request = f.all('cutover')[0].body;
  const card = f.ctx.state.byMessage(first.message_id);
  assert.equal(card.intent.status, 'awaiting_signature');
  assert.equal(f.ctx.state.confirmUnsent(request.idempotencyKey), false);
  assert.match(f.message('shipped').text, /Нужна отдельная подпись · Запрос выкатки/);
  f.record(request, 'applied');
  await f.step(30_000);
  assert.match(f.message('shipped').text, /Запрос принят шлюзом · нужна подпись/);
  assert.doesNotMatch(f.message('shipped').text, /✅ Подтверждено/);
  assert.doesNotMatch(f.message('shipped').text, /прод не подтверждён/);
  assert.equal(f.all('cutover').length, 1);
  assert.equal(releases(f).length, 1);
  assert.equal(f.message('shipped').message_id, first.message_id);
});

test('an unknown cutover without a payload TTL stops polling after one day and never resubmits', async t => {
  const f = await fixture(t);
  f.snapshot.telegramOps.releases = [release(f)];
  await boot(f);
  const m = f.message('shipped');
  f.intercept = ({ method }, reply) => {
    if (method !== 'cutover') return;
    reply({}, 503);
    return true;
  };
  f.tap(m, button(m, 'Запросить выкатку'));
  await f.step();
  assert.match(f.message('shipped').text, /Сверяю квитанцию/);
  const { idempotencyKey } = f.all('cutover')[0].body;
  f.restart();
  await f.step(86_400_000);
  await f.step();
  assert.match(f.message('shipped').text, /Не подтверждено · см. журнал порта/);
  assert.equal(f.ctx.state.active('shipped').length, 0);
  assert.equal(f.ctx.state.byMessage(m.message_id).intent.status, 'unconfirmed');
  await f.step(31_000);
  assert.equal(f.all('cutover').length, 1);
  assert.equal(f.all(idempotencyKey).length, 1);
  assert.equal(f.ctx.state.confirmUnsent(idempotencyKey), true);
  f.restart();
  await f.step();
  assert.ok(button(f.message('shipped'), 'Запросить выкатку'));
  assert.equal(f.all('cutover').length, 1);
});

test('worker requires final invocation, successful exit, turn and artifact validation, no status-only sends', async t => {
  const f = await fixture(t);
  f.config.runsFile = join(f.dir, 'worker');
  const record = run(f, { taskId: undefined, plan: null });
  function write(data) {
    writeFileSync(f.config.runsFile, JSON.stringify({ version: 2, runs: [data] }), { mode: 0o600 });
  }
  write(record);
  chmodSync(f.config.runsFile, 0o644);
  await boot(f);
  chmodSync(f.config.runsFile, 0o600);
  for (const invalid of [{ turnCompleted: false }, { terminalFailure: true }, { exitCode: 1 }, { status: 'running' },
    { artifactsVerified: false }, { artifactDigest: 'missing' }, { invocationId: 'stale' }]) {
    write({ ...record, ...invalid });
    await f.step(16_000);
  }
  assert.equal(releases(f).length, 0);
  write(record);
  await f.step(16_000);
  await f.step();
  f.restart();
  await f.step(16_000);
  assert.equal(releases(f).length, 1);
  assert.match(f.message('shipped').text, /Запуск завершён/);
  assert.match(f.message('shipped').text, /Артефакт/);
  assert.ok(!JSON.stringify(f.message('shipped')).includes('Запросить выкатку'));
});

test('no historic flood, no fake metrics, Board without a verified cutover plan remains inspectable', async t => {
  const f = await fixture(t);
  const tasks = [{ id: 'one', repoId: 'alpha', updatedAt: new Date(f.now() - 10000).toISOString(),
    receiptSha: 'b'.repeat(40), state: 'completed' }, { id: 'two', repoId: 'alpha', state: 'done' }];
  f.snapshot.boardExplorer = { channels: [{ tasks }] };
  await boot(f);
  assert.equal(releases(f).length, 0);
  tasks.push({ id: 'three', repoId: 'alpha', receiptSha: 'e'.repeat(40), title: 'Архив', state: 'completed' });
  await f.step(16_000);
  assert.equal(releases(f).length, 1);
  const m = f.message('shipped');
  assert.match(m.text, /Готово в Board/);
  assert.match(m.text, /<blockquote expandable>SHA · e{7}<\/blockquote>/);
  assert.ok(!JSON.stringify(m).includes('Запросить выкатку'));
});

test('fresh gate rejects a different build or mutated rollback, including after restart', async t => {
  const f = await fixture(t);
  const r = release(f);
  f.snapshot.telegramOps.releases = [r];
  await boot(f);
  const first = f.message('shipped');
  f.restart();
  r.plan.rollback = 'Другой план';
  f.tap(first, button(first, 'Запросить выкатку'));
  await f.step();
  assert.equal(f.all('cutover').length, 0);
  assert.match(f.message('shipped').text, /Условия изменились/);
  r.planDigest = digest({ project: r.project, taskId: r.taskId, sha: r.sha, plan: r.plan });
  await f.step(16_000);
  const fresh = f.message('shipped');
  assert.match(fresh.text, /Другой план/);
  assert.notEqual(button(fresh, 'Запросить выкатку').callback_data, button(first, 'Запросить выкатку').callback_data);
  assert.equal(f.all('cutover').length, 0);
});

test('historical cards leave the active scan, keep buttons and wake for an enriched receipt', async t => {
  const f = await fixture(t);
  const old = release(f, { completedAt: f.now() - 10_000, sha: 'c'.repeat(40), plan: null });
  f.snapshot.telegramOps.releases = [old];
  await boot(f);
  assert.equal(releases(f).length, 0);
  const current = release(f, { plan: null, tests: [] });
  f.snapshot.telegramOps.releases = [current];
  await f.step(16_000);
  await f.step();
  const m = f.message('shipped');
  assert.ok(m);
  assert.equal(f.ctx.state.active('shipped').length, 0);
  f.restart();
  f.tap(m, button(m, 'Подробнее'));
  await f.step();
  assert.ok(button(f.message('shipped'), 'Кратко'));
  f.snapshot.telegramOps.releases = [release(f, { completedAt: current.completedAt })];
  await f.step(16_000);
  assert.ok(button(f.message('shipped'), 'Запросить выкатку'));
  assert.equal(releases(f).length, 1);
  assert.equal(f.ctx.state.active('shipped').length, 1);
});

test('conflicting Board and worker SHAs block even when a later feed agrees with the first SHA', async t => {
  const f = await fixture(t);
  const r = release(f);
  f.config.runsFile = join(f.dir, 'worker-conflict');
  writeFileSync(f.config.runsFile, JSON.stringify({ version: 2, runs: [run(f, { sha: 'f'.repeat(40) })] }), { mode: 0o600 });
  f.snapshot.boardExplorer = { channels: [{ tasks: [{ repoId: r.project, state: 'completed',
    id: r.taskId, receiptSha: r.sha, updatedAt: new Date(f.now()).toISOString() }] }] };
  f.snapshot.telegramOps.releases = [r];
  await boot(f);
  const m = f.message('shipped');
  assert.match(m.text, /Расхождение квитанций/);
  assert.ok(!JSON.stringify(m).includes('Запросить выкатку'));
  assert.equal(f.all('cutover').length, 0);
});

test('D-115 delivers releases and alerts around the clock even with a legacy quiet window', async t => {
  const f = await fixture(t, { TELEGRAM_OPS_QUIET_HOURS: '23-11' });
  f.snapshot.telegramOps.releases = [release(f)];
  f.snapshot.telegramOps.incidents = [{ project: 'alpha', id: 'gate', severity: 'bad', status: 'open',
    title: 'Отказ', next: 'Проверить' }];
  await boot(f);
  assert.ok(f.message('alerts'));
  f.restart();
  await f.step(10_000);
  assert.equal(releases(f).length, 1);
  await f.step(3600_000);
  await f.step();
  assert.equal(releases(f).length, 1);
});

test('verified updates separate human summary, outcome, publication and a single short proof', async t => {
  const f = await fixture(t);
  const r = run(f, { source: 'astra', summary: 'Очередь обновляется без перезагрузки',
    takeaway: 'Задачи видны сразу', metrics: [], publication: 'github_branch',
    githubUrl: 'https://github.com/example/demo/tree/feature/queue' });
  f.snapshot.telegramOps.releases = [r];
  await boot(f);
  const first = f.message('shipped');
  assert.match(first.text, /Очередь обновляется без перезагрузки\nЗадачи видны сразу\nВетка на GitHub/);
  assert.equal(button(first, 'GitHub').url, r.githubUrl);
  for (const action of ['Подробнее', 'Кратко']) {
    const card = f.message('shipped');
    const [body, proof] = card.text.split('<blockquote expandable>');
    assert.doesNotMatch(body, /aaaaaaa|SHA ·/);
    assert.match(proof, /SHA · a{7}\n/);
    assert.equal(card.text.match(/SHA ·/g).length, 1);
    assert.equal(card.text.match(/Проверить \/health/g).length, 1);
    assert.doesNotMatch(card.text, /[a-f0-9]{40}|astra|цель не указана|прод не подтверждён|Нет подтверждённого плана/i);
    f.tap(card, button(card, action));
    await f.step();
    assert.equal(f.all('answerCallbackQuery').at(-1).body.text, '');
  }
  r.publication = 'local_main';
  r.githubUrl = 'https://github.com/example/demo/commit/' + r.sha;
  await f.step(16_000);
  assert.match(f.message('shipped').text, /В локальной main/);
  assert.equal(button(f.message('shipped'), 'GitHub').url, r.githubUrl);
  r.publication = 'live_prod';
  r.githubUrl = 'https://github.com.example/demo/tree/main';
  await f.step(16_000);
  assert.match(f.message('shipped').text, /Работает в проде/);
  assert.ok(!f.message('shipped').reply_markup.inline_keyboard.flat().some(b => b.url));
});
