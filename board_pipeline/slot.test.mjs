import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { link, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import * as slotModule from './slot.mjs';
import { kernelLock, reserveWorktree } from './slot.mjs';

async function paths(t) {
  const parent = await mkdtemp(join(tmpdir(), 'pilot-slot-test-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const [registry, tree, first, second] = ['registry', 'tree', 'first', 'second'].map(name => join(parent, name));
  await Promise.all([tree, first, second].map(path => mkdir(path, { mode: 0o700 })));
  return { registry, tree, first, second };
}

test('same worktree stays reserved even when another controller uses a different state directory', async t => {
  const x = await paths(t);
  const release = await reserveWorktree(x.registry, x.tree, x.first);
  try { await assert.rejects(reserveWorktree(x.registry, x.tree, x.second), /already running/); }
  finally { await release(); }
  await assert.rejects(reserveWorktree(x.registry, x.tree, x.second), /still reserved/);
});

test('a SIGKILL leaves the reservation but releases the kernel process lock', async t => {
  const x = await paths(t);
  const url = new URL('./slot.mjs', import.meta.url).href;
  const worker = spawn(process.execPath, ['--input-type=module', '-e',
    `import {reserveWorktree} from ${JSON.stringify(url)}; await reserveWorktree(...process.argv.slice(1)); process.stdin.resume(); console.log('ready')`,
    x.registry, x.tree, x.first], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = once(worker, 'exit');
  t.after(() => { if (worker.exitCode === null && worker.signalCode === null) worker.kill(); });
  const ready = await Promise.race([once(worker.stdout, 'data').then(([data]) => data.toString().trim()), exited.then(() => 'exit')]);
  assert.equal(ready, 'ready');
  await assert.rejects(reserveWorktree(x.registry, x.tree, x.first), /already running/);
  worker.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  let release;
  for (let i = 0; i < 10; i++) {
    try { release = await reserveWorktree(x.registry, x.tree, x.first); break; }
    catch (error) { if (!/already running/.test(error.message)) throw error; await delay(35); }
  }
  assert.equal(typeof release, 'function');
  await release();
  await assert.rejects(reserveWorktree(x.registry, x.tree, x.second), /still reserved/);
});

// --- Astra #13: canonical state directory exclusive lock ---------------------

test('stateDir option: two different worktrees sharing one state dir are mutually exclusive', async t => {
  const x = await paths(t);
  const parent = join(x.tree, '..');
  const tree2 = join(parent, 'tree2');
  await mkdir(tree2, { mode: 0o700 });
  const first = await reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.first });
  // Другое дерево с тем же state-каталогом: бронь обязана отклониться ещё до
  // любой записи — иначе оба писателя перетирают один attempt.json.
  await assert.rejects(reserveWorktree(x.registry, tree2, x.first, { stateDir: x.first }),
    /already locked by another writer/);
  await first();
  // После снятия брони state-каталог свободен для следующего писателя.
  const second = await reserveWorktree(x.registry, tree2, x.first, { stateDir: x.first });
  await second();
});

test('stateDir option: canonical realpath is locked, symlinks cannot evade it', async t => {
  const x = await paths(t);
  const parent = join(x.tree, '..');
  const tree2 = join(parent, 'tree2');
  const alias = join(parent, 'state-alias');
  await mkdir(tree2, { mode: 0o700 });
  await symlink(x.first, alias);
  const first = await reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.first });
  // Симлинк на тот же канонический каталог — та же бронь, обход невозможен.
  await assert.rejects(reserveWorktree(x.registry, tree2, x.first, { stateDir: alias }),
    /already locked by another writer/);
  await first();
});

test('stateDir option: distinct state dirs on distinct worktrees do not conflict', async t => {
  const x = await paths(t);
  const parent = join(x.tree, '..');
  const tree2 = join(parent, 'tree2');
  await mkdir(tree2, { mode: 0o700 });
  const first = await reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.first });
  const second = await reserveWorktree(x.registry, tree2, x.second, { stateDir: x.second });
  await first();
  await second();
});

test('stateDir option: failure to acquire the state lock releases the worktree lock too', async t => {
  const x = await paths(t);
  const parent = join(x.tree, '..');
  const tree2 = join(parent, 'tree2');
  await mkdir(tree2, { mode: 0o700 });
  const holder = await reserveWorktree(x.registry, tree2, x.first, { stateDir: x.first });
  // x.tree захватывает worktree-lock, затем падает на state-lock: после отказа
  // worktree-lock обязан быть свободен (нет утечки частичной брони).
  await assert.rejects(reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.first }),
    /already locked by another writer/);
  const retry = await reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.second });
  await retry();
  await holder();
});

test('journalDir option is locked too, stateDir and journalDir dedupe on the same canonical path', async t => {
  const x = await paths(t);
  const parent = join(x.tree, '..');
  const tree2 = join(parent, 'tree2');
  await mkdir(tree2, { mode: 0o700 });
  const first = await reserveWorktree(x.registry, x.tree, x.first, { journalDir: x.first });
  await assert.rejects(reserveWorktree(x.registry, tree2, x.first, { journalDir: x.first }),
    /already locked by another writer/);
  // Пересекающиеся stateDir/journalDir любой комбинации конфликтуют.
  await assert.rejects(reserveWorktree(x.registry, tree2, x.first, { stateDir: x.first }),
    /already locked by another writer/);
  await first();
  // Одинаковые stateDir и journalDir в одной брони — один lock, без самоблокировки.
  const both = await reserveWorktree(x.registry, x.tree, x.first,
    { stateDir: x.first, journalDir: x.first });
  await both();
});

test('backward compatibility: omitted stateDir keeps the historical behavior', async t => {
  const x = await paths(t);
  // Без опции state-каталог не блокируется: последовательная бронь того же
  // дерева после release работает ровно как раньше.
  const first = await reserveWorktree(x.registry, x.tree, x.first);
  await first();
  const second = await reserveWorktree(x.registry, x.tree, x.first);
  await second();
});

test('stateDir option: same tree and same state dir twice concurrently is rejected', async t => {
  const x = await paths(t);
  const first = await reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.first });
  // Даже worktree-lock отклоняет повторную бронь живого писателя.
  await assert.rejects(reserveWorktree(x.registry, x.tree, x.first, { stateDir: x.first }),
    /already running|already locked/);
  await first();
});

test('resolveTaskWorktreePath formats concurrent ephemeral paths and preserves base when non-concurrent', () => {
  assert.equal(typeof slotModule.resolveTaskWorktreePath, 'function');
  const { resolveTaskWorktreePath } = slotModule;
  assert.equal(resolveTaskWorktreePath('/wt/repo', '42'), '/wt/repo');
  assert.equal(resolveTaskWorktreePath('/wt/repo', '42', { concurrent: false }), '/wt/repo');
  assert.equal(resolveTaskWorktreePath('/wt/repo/', 42, { concurrent: false }), '/wt/repo');
  assert.equal(resolveTaskWorktreePath('/wt/repo', '42', { concurrent: true }), '/wt/repo-t42');
  assert.equal(resolveTaskWorktreePath('/wt/repo///', 7, { concurrent: true }), '/wt/repo-t7');
  assert.equal(resolveTaskWorktreePath('slot-a', '217686', { concurrent: true }), 'slot-a-t217686');

  // Distinct numeric task IDs always map to distinct ephemeral worktree paths.
  const seen = new Set();
  for (let id = 1; id <= 50; id++) {
    const resolved = resolveTaskWorktreePath('/wt/repo', String(id), { concurrent: true });
    assert.equal(resolved, `/wt/repo-t${id}`);
    assert.equal(seen.has(resolved), false);
    seen.add(resolved);
  }
});

test('resolveTaskWorktreePath rejects invalid taskId, baseWorktree, and options fail-closed', () => {
  assert.equal(typeof slotModule.resolveTaskWorktreePath, 'function');
  const { resolveTaskWorktreePath } = slotModule;

  for (const badId of [
    '', '0', 0, '01', '007', '-1', -1, '1.5', 1.5, NaN, Infinity, -Infinity,
    ' 42', '42 ', '42\n', 'T-1', '1/2', '../1', null, undefined, {}, [], true,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    assert.throws(
      () => resolveTaskWorktreePath('/wt/repo', badId, { concurrent: false }),
      /task_id_invalid/,
      `non-concurrent badId=${String(badId)}`,
    );
    assert.throws(
      () => resolveTaskWorktreePath('/wt/repo', badId, { concurrent: true }),
      /task_id_invalid/,
      `concurrent badId=${String(badId)}`,
    );
  }

  for (const badBase of [
    '', '   ', '/', '///', ' /wt/repo', '/wt/repo ', '/wt/\0repo', '/wt/repo\n',
    '/wt/repo\u2028', '/wt/../etc', '..', '../repo', null, undefined, 42, {}, [],
  ]) {
    assert.throws(
      () => resolveTaskWorktreePath(badBase, '1', { concurrent: true }),
      /worktree_base_invalid/,
      `badBase=${String(badBase)}`,
    );
  }

  for (const badOpts of [null, [], 'true', 123, { concurrent: 'true' }, { concurrent: 1 }, { concurrent: null }]) {
    assert.throws(
      () => resolveTaskWorktreePath('/wt/repo', '1', badOpts),
      /worktree_options_invalid/,
      `badOpts=${String(badOpts)}`,
    );
  }
});

test('descriptor locks conflict with external flock, serialize waiters, close once and reject aliases', async t => {
  const { first } = await paths(t);
  const file = join(first, 'state.lock');
  const external = path => promisify(execFile)('flock', ['--nonblock', path, 'true']);
  for (const path of [first, file]) {
    const unlock = await kernelLock(path);
    let second;
    try {
      await assert.rejects(external(path), { code: 1 });
      await assert.rejects(kernelLock(path), /already running/);
      const pending = kernelLock(path, { wait: true });
      await Promise.all([unlock(), unlock()]);
      second = await pending;
      await unlock(); // An old release cannot close a descriptor reused by another writer.
      await assert.rejects(external(path), { code: 1 });
    } finally {
      await unlock();
      await second?.();
    }
    await external(path);
  }
  await symlink(file, file + '.symlink');
  await assert.rejects(kernelLock(file + '.symlink'), { code: 'ELOOP' });
  await link(file, file + '.alias');
  await assert.rejects(kernelLock(file), /invalid_lock_file/);
});
