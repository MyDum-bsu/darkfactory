import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { selectConfig } from './index.mjs';
import { fixture } from './v2-fixture.mjs';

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
  for (const defect of ['bot', 'forum', 'chat']) {
    const f = await fixture(t);
    f.send(f.inbound(f.config.topics.intake, 'Задача'));
    if (defect === 'bot') f.bot.id++;
    if (defect === 'forum') f.chat.is_forum = false;
    if (defect === 'chat') f.chat.id--;
    await assert.rejects(f.step(), { code: 'identity_mismatch' });
    assert.deepEqual(f.calls.map(c => c.method), defect === 'bot' ? ['getMe'] : ['getMe', 'getChat']);
    assert.deepEqual(f.ctx.state.dirty(), []);
  }
});
