import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main, selectConfig } from './index.mjs';
import { fixture } from './v2-fixture.mjs';
import { openState } from './v2/state.mjs';

test('explicit rollout selects only private v2 configuration and fails closed on unknown or conflicting settings', async t => {
  const f = await fixture(t);
  const path = join(f.dir, 'bot.env');
  function write(source) {
    writeFileSync(path, Object.entries(source).map(([k, v]) => k + '=' + v).join('\n'), { mode: 0o600 });
  }
  const env = { TELEGRAM_ENV_FILE: path, TELEGRAM_OWNER_USER_ID: '1', TELEGRAM_OPS_WRITES: 'answers' };
  write({ ...f.source, TELEGRAM_OPS_VERSION: '2', TELEGRAM_OPS_WRITES: '', DF_HILBERT_HANDOFF_TOKEN: 'ignored' });
  const chosen = await selectConfig(env);
  assert.equal(chosen.version, '2');
  assert.equal(chosen.config.ownerId, f.owner.id);
  assert.deepEqual(chosen.config.writes, []);
  assert.equal(chosen.config.DF_HILBERT_HANDOFF_TOKEN, undefined);
  await assert.rejects(selectConfig({ ...env, TELEGRAM_OPS_VERSION: '1' }));
  await assert.rejects(selectConfig({ ...f.source, TELEGRAM_OPS_VERSION: '2' }));
  write({ ...f.source, TELEGRAM_OPS_VERSION: 'typo' });
  await assert.rejects(selectConfig(env));
  write(f.source);
  await assert.rejects(selectConfig(env));
  assert.equal((await selectConfig({ ...env, TELEGRAM_OPS_VERSION: '2' })).version, '2');
  write({ TELEGRAM_BOT_TOKEN: f.source.TELEGRAM_BOT_TOKEN, TELEGRAM_OWNER_USER_ID: f.source.TELEGRAM_OWNER_USER_ID });
  assert.equal((await selectConfig(env)).version, '1');
  assert.equal(f.calls.length, 0);
});

test('forum and bot proof precede all polling, intake, writes and publication', async t => {
  for (const defect of ['bot', 'forum', 'chat', 'badBoolean']) {
    const f = await fixture(t);
    f.send(f.inbound(f.config.topics.intake, 'Задача'));
    if (defect === 'bot') f.bot.id++;
    if (defect === 'forum') f.chat.is_forum = false;
    if (defect === 'chat') f.chat.id--;
    if (defect === 'badBoolean') f.chat.is_forum = 'false';
    await assert.rejects(f.step(), { code: 'identity_mismatch' });
    assert.deepEqual(f.calls.map(c => c.method), defect === 'bot' ? ['getMe'] : ['getMe', 'getChat']);
    assert.deepEqual(f.ctx.state.dirty(), []);
  }
});

test('operator preflight and confirmed-absent recovery never enter the network runtime', async t => {
  const f = await fixture(t);
  const path = join(f.dir, 'private.env');
  writeFileSync(path, Object.entries(f.source).map(([k, v]) => k + '=' + v).join('\n'), { mode: 0o600 });
  const env = { TELEGRAM_ENV_FILE: path, TELEGRAM_OPS_VERSION: '2', TELEGRAM_DB_PATH: join(f.dir, 'bridge.sqlite') };
  const statePath = env.TELEGRAM_DB_PATH + '.ops-v2.sqlite';
  const output = [];
  t.mock.method(console, 'log', line => output.push(line));
  await main(env, ['--check-config']);
  assert.equal(output.pop(), 'telegram_ops_v2_config_ok');
  const state = openState(statePath, f.config);
  state.save({ key: 'cockpit', kind: 'cockpit', thread: 1, sending: { at: f.now(), hash: 'fixture' },
    desired: 'fixture', message: { text: 'private' } });
  state.close();
  await main(env, ['--holds']);
  const line = output.pop();
  assert.doesNotMatch(line, /private|fixture/);
  const [{ id }] = JSON.parse(line);
  await main(env, ['--confirm-absent', id]);
  assert.equal(output.pop(), 'telegram_ops_v2_requeued');
  const verified = openState(statePath, f.config);
  assert.equal(verified.dirty().length, 1);
  assert.equal(verified.holds().length, 0);
  verified.close();
  assert.equal(f.calls.length, 0);
});
