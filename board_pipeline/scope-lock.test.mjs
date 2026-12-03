import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scopeLockedBoard } from './daemon.mjs';
import { createWorkerRuntime, deterministicRuntimeId } from './worker-runtime.mjs';

const taskId = 'old', attemptId = 'first', runtimeId = deterministicRuntimeId('hc', taskId, attemptId);

async function claimFixture(t, { state, hc, workerStoppedEvidence, epoch = 1 }) {
  const slot = await mkdtemp(join(tmpdir(), 'scope-reap-'));
  t.after(() => rm(slot, { recursive: true, force: true }));
  const row = { taskId, attemptId, epoch: 1, runtimeId, runtimeKind: 'hc', namespace: 'ns',
    slot, repoId: 'repo', allowedPaths: 'src/' };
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
    lookup: async id => id === taskId ? { state, epoch } : null,
    workerStoppedEvidence: workerStoppedEvidence(runtime, slot), onExpire: async expired => events.push(expired) });
  await locked.handle.thread('next');
  return { claim: () => locked.handle.tasks.claim('next'), row, events, claims, probes,
    rows: async () => JSON.parse(await readFile(file, 'utf8')) };
}

// No launch receipt: only Board-confirmed terminal ownership may make an
// exact hc not-found count as stopped evidence for this reservation.
const noReceipt = runtime => async (row, confirmTerminal) => runtime.stoppedEvidence({
  runtimeId: row.runtimeId, taskId: row.taskId, attemptId: row.attemptId,
  allowMissing: await confirmTerminal?.() === true,
});

for (const state of ['canceled', 'completed', 'claimed', 'ready', 'blocked', 'uncertain']) {
  for (const hc of ['missing', 'running', 'unknown']) {
    test(`overlapping claim after uncertain launch: Board ${state}, hc ${hc}`, async t => {
      const x = await claimFixture(t, { state, hc, workerStoppedEvidence: noReceipt });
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
