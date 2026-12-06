import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scopeLockedBoard } from './scope-lock.mjs';
import { scopeWorkerStoppedEvidence } from './run-isolated.mjs';
import { createWorkerRuntime, deterministicRuntimeId } from './worker-runtime.mjs';

const taskId = 'old', attemptId = 'first', runtimeId = deterministicRuntimeId('hc', taskId, attemptId);

async function claimFixture(t, { state, hc, wal, epoch = 1, metadata, lookup }) {
  const slot = await mkdtemp(join(tmpdir(), 'scope-reap-'));
  t.after(() => rm(slot, { recursive: true, force: true }));
  const row = { taskId, attemptId, epoch: 1, runtimeId, runtimeKind: 'hc', namespace: 'ns',
    slot, repoId: 'repo', allowedPaths: 'src/', ...metadata };
  if (wal !== undefined) await writeFile(join(slot, 'attempt.json'), JSON.stringify(wal));
  const file = join(slot, `scope-${createHash('sha256').update('repo').digest('hex')}.json`);
  await writeFile(file, JSON.stringify([row]));
  const events = [], probes = [], claims = [];
  const runtime = createWorkerRuntime({ kind: 'hc', exec: async (bin, argv) => {
    probes.push([bin, ...argv]);
    if (hc === 'missing') throw Object.assign(new Error('hc get failed'), { code: 1, stderr: `no terminal ${runtimeId}` });
    if (hc === 'unknown') throw new Error('hc unavailable');
    return { stdout: JSON.stringify({ status: 'running', foreground: { argv: ['pi'] }, labels: {
      'darkfactory.task': taskId, 'darkfactory.attempt': attemptId, 'darkfactory.executor': 'pi' } }) };
  } });
  const board = { thread: async id => ({ message: { id, labels: { allowed_paths: 'src/file' } } }),
    tasks: { claim: async id => { claims.push(id); return { epoch: 1 }; } } };
  const locked = scopeLockedBoard(board, { registry: slot, slot, repoId: 'repo',
    lookup: lookup ?? (async id => id === taskId ? { state, epoch } : null),
    workerStoppedEvidence: scopeWorkerStoppedEvidence({ workerRuntimeKind: 'hc', portableRuntime: runtime,
      scopeNamespace: 'ns', root: slot, route: {} }), onExpire: async expired => events.push(expired) });
  await locked.handle.thread('next');
  return { claim: () => locked.handle.tasks.claim('next'), row, events, claims, probes,
    rows: async () => JSON.parse(await readFile(file, 'utf8')) };
}

const uncertain = { taskId, attemptId, phase: 'uncertain', reason: 'worker_launch_outcome_unknown' };

for (const state of ['canceled', 'completed', 'claimed', 'ready', 'blocked', 'uncertain']) {
  for (const hc of ['missing', 'running', 'unknown']) {
    test(`overlapping claim after uncertain launch: Board ${state}, hc ${hc}`, async t => {
      const x = await claimFixture(t, { state, hc, wal: uncertain });
      if (['canceled', 'completed'].includes(state) && hc === 'missing') {
        await x.claim();
        assert.deepEqual(x.claims, ['next']);
        assert.deepEqual(x.events, [x.row]);
        assert.deepEqual(x.probes, [['hc', 'get', '--json', '--', runtimeId]]);
        assert.deepEqual((await x.rows()).map(row => row.taskId), ['next']);
      } else {
        await assert.rejects(x.claim, { code: 'claim_conflict' });
        assert.deepEqual(x.events, []);
        assert.deepEqual(x.claims, []);
        assert.deepEqual(await x.rows(), [x.row]);
      }
    });
  }
}

for (const [name, wal] of [['archived', undefined], ['cleared', null],
  ['replaced', { attemptId: 'second', phase: 'claiming' }]]) {
  test(`terminal owner with a ${name} WAL can expire once on exact hc absence`, async t => {
    const x = await claimFixture(t, { state: 'canceled', hc: 'missing', wal });
    await x.claim();
    const probes = x.probes.length;
    assert.ok(probes > 0);
    for (const probe of x.probes) assert.deepEqual(probe, ['hc', 'get', '--json', '--', runtimeId]);
    await x.claim();
    assert.deepEqual(x.events, [x.row]);
    assert.equal(x.probes.length, probes);
    assert.deepEqual((await x.rows()).map(row => row.taskId), ['next']);
  });
}

test('absence is not proof when the Board owner changes before the hc exception', async t => {
  const states = ['canceled', 'claimed'];
  const x = await claimFixture(t, { hc: 'missing', lookup: async () => ({ state: states.shift(), epoch: 1 }) });
  await assert.rejects(x.claim, { code: 'claim_conflict' });
  assert.deepEqual(states, []);
  assert.deepEqual(x.probes, []);
  assert.deepEqual(x.events, []);
  assert.deepEqual(await x.rows(), [x.row]);
});

for (const [name, opts] of [
  ['epoch mismatch', { epoch: 2 }], ['foreign namespace', { metadata: { namespace: 'other' } }],
  ['runtime mismatch', { metadata: { runtimeId: 'wrong' } }],
  ['in-flight launch', { wal: { taskId, attemptId, phase: 'launching' } }],
  ['different uncertain thread', { wal: { ...uncertain, threadId: 'wrong' } }],
  ['Board lookup failure', { lookup: async () => { throw new Error('unavailable'); } }],
  ['noncanonical terminal spelling', { state: 'cancelled' }],
]) {
  test(`scope expiry retains reservation on ${name}`, async t => {
    const x = await claimFixture(t, { state: 'completed', hc: 'missing', ...opts });
    await assert.rejects(x.claim, { code: 'claim_conflict' });
    assert.deepEqual(x.events, []);
    assert.deepEqual(await x.rows(), [x.row]);
  });
}
