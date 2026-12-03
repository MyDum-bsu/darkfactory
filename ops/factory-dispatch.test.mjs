import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completedRounds } from './factory-dispatch.mjs';

test('only a returned scheduler pass atomically advances the completed-round receipt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'round-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'dispatcher-round.json');
  const rounds = completedRounds(dir, 3);
  const first = await rounds.run(async () => ({ active: 2 }));
  assert.deepEqual(JSON.parse(await readFile(path)), first);
  assert.deepEqual([first.schema, first.tick, first.checkedSlots, first.activeSlots, first.outcome],
    ['df-dispatch-round.v1', 1, 3, 2, 'ok']);
  const initial = await stat(path);
  assert.equal(initial.mode & 0o777, 0o600);
  let finish;
  const pending = rounds.run(() => new Promise(resolve => { finish = resolve; }));
  rounds.error();
  assert.deepEqual(JSON.parse(await readFile(path)), first);
  finish({ active: 0 });
  const second = await pending;
  assert.equal(second.tick, 2);
  assert.equal(second.outcome, 'degraded');
  assert.notEqual((await stat(path)).ino, initial.ino);
  await assert.rejects(rounds.run(async () => { throw Error('interrupted'); }), /interrupted/);
  const drain = new AbortController();
  await rounds.run(async () => { drain.abort(); return { active: 0 }; }, drain.signal);
  assert.deepEqual(JSON.parse(await readFile(path)), second);
  await rm(dir, { recursive: true });
  await assert.rejects(rounds.run(async () => ({ active: 0 })), /ENOENT/);
});
