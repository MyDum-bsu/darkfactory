import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { describe } from 'node:test';
import { advance } from '../../board_pipeline/controller.mjs';
import { createEventBus } from '../../board_pipeline/event-bus.mjs';
import { memoryBoard } from '../../board_pipeline/board-test-fixture.mjs';
import { nativeBoardPort } from '../../board_pipeline/native-board.mjs';
import { mandatoryProof, verifyMandatoryProof } from '../../board_pipeline/mandatory-proof.mjs';
import { resolveL1Profile } from '../../board_pipeline/l1-profiles.mjs';
import { validateTrace } from './trace-validate.mjs';
import { runTlc, tlcSlots } from './check.mjs';

test('tla-node is an attested offline L1 profile', () => {
  const profile = resolveL1Profile({ l1Profile: 'tla-node' });
  assert.equal(profile.network, 'none');
  assert.equal(profile.readOnlyCandidate, true);
  assert.equal(profile.user, '65534:65534');
  assert.equal(profile.dockerfile, 'ops/l1-profiles/tla-node/Dockerfile');
});

// Additional image integration gate: pass the LOCAL image ID after building
// ops/l1-profiles/tla-node. No registry pull, operator data or writable checkout.
const image = process.env.TLA_NODE_TEST_IMAGE;
// The offline image and Board replay use independent trees and journals.
// Keep the mutations inside each case in order and obey the same CPU/RAM cap.
describe('independent TLC profiles', { concurrency: Math.min(2, tlcSlots()) }, () => {
  test('image discovers product models before the original recipe, even from a subdirectory',
    { skip: !image && 'set TLA_NODE_TEST_IMAGE to a built image ID' }, imageGate);
  test('replay controller + Board + event-bus journal, including a rejected round', replayJournal);
});

async function imageGate(t) {
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  const root = await mkdtemp(join(tmpdir(), 'tlc-product-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o755);
  const dir = join(root, 'specs/tla');
  await mkdir(dir, { recursive: true, mode: 0o755 });
  const run = () => promisify(execFile)('docker', ['run', '--rm', '--pull=never', '--network=none',
    '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--user=65534:65534',
    '--tmpfs=/tmp:rw,nosuid,nodev,size=64m,mode=1777', '--mount', `type=bind,src=${root},dst=/candidate,readonly`,
    '-w', '/candidate/specs', image, 'node', '-e', 'console.log("recipe_ok")'], { timeout: 30_000 });
  assert.match((await run()).stdout, /^recipe_ok\s*$/);
  await writeFile(join(dir, 'Counter.tla'), '---- MODULE Counter ----\nVARIABLE n\nInit == n = 0\n' +
    "Next == n' = 1\nBad == n = 0\nGood == n \\in {0, 1}\n====\n");
  await assert.rejects(run(), /no same-name TLC configuration/);
  for (const invariant of ['Bad', 'Good']) {
    await writeFile(join(dir, 'Counter.cfg'), `INIT Init\nNEXT Next\nINVARIANT ${invariant}\n`);
    if (invariant === 'Good') assert.match((await run()).stdout, /No error has been found[\s\S]*recipe_ok/);
    else await assert.rejects(run(), e => e.code === 12 && e.stdout.includes('Invariant Bad is violated.') &&
      !e.stdout.includes('recipe_ok'));
  }

  // The real proof port must also check the exact changed module, not just
  // accept a successful image entrypoint or a candidate-supplied script.
  const git = async (...args) => (await promisify(execFile)('git', ['-C', root, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', ...args])).stdout.trim();
  await git('init', '-q'); await git('add', '.'); await git('commit', '-qm', 'base');
  const base_sha = await git('rev-parse', 'HEAD');
  const journal = await mkdtemp(join(tmpdir(), 'tlc-proof-journal-'));
  t.after(() => rm(journal, { recursive: true, force: true }));
  const source = await readFile(join(dir, 'Counter.tla'), 'utf8');
  const profile = { checks: [{ image, l1Profile: 'tla-node', timeoutMs: 20000 }] };
  for (const value of [1, 2]) {
    await writeFile(join(dir, 'Counter.tla'), source.replace("n' = 1", `n' = ${value} \\* submitted change`));
    await git('add', '.'); await git('commit', '-qm', `candidate ${value}`);
    const binding = { worktree: root, task_id: '10', base_sha, candidate_sha: await git('rev-parse', 'HEAD') };
    const run = () => mandatoryProof(binding, profile, { git, journal });
    if (value === 2) await assert.rejects(run(), /tlc_runner_failed/);
    else {
      const receipt = await run();
      assert.deepEqual(receipt.required, ['tlc']);
      assert.equal(verifyMandatoryProof(receipt, binding), true);
    }
  }
}

async function replayJournal(t) {
  const dir = await mkdtemp(join(tmpdir(), 'controller-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bus = createEventBus({ stateDir: dir, socketPath: null });
  t.after(() => bus.close());
  const handle = memoryBoard();
  await handle.createChannel('lab');
  const { task } = await handle.tasks.create('lab', { text: 'trace', noSync: true });
  const board = nativeBoardPort(handle, { channel: 'lab', lease: 30 });
  let stored;
  const route = { taskId: task.id, base: 'a'.repeat(40), worktree: dir,
    finish: 'verified', checkProfile: 'lab', policyVersion: 'v1' };
  const tick = () => advance({ route, board, eventBus: bus, authorize: async () => true,
    state: { load: () => structuredClone(stored), save: value => { stored = structuredClone(value); } },
    bb: { spawn: () => ({ threadId: 'df-task-0123456789' }), feedback: async () => ({ confirmed: true }) },
    submissions: { read: (a, after) => ({ turnSeq: after + 1, submission: { task_id: a.task_id,
      attempt_id: a.attempt_id, epoch: a.epoch, worker_thread_id: a.bb_thread_id,
      candidate_sha: (after === 0 ? 'b' : 'c').repeat(40) } }) },
    verify: async (a, s) => {
      if (s.candidate_sha.startsWith('b')) return { outcome: 'rework', reason: 'red' };
      await board.complete(a.task_id, a.epoch, { sha: s.candidate_sha, subject_digest: 'a'.repeat(64) });
      return { outcome: 'verified', receipt: { settle: 'completed' } };
    },
  });
  assert.equal((await tick()).phase, 'working');
  assert.equal((await tick()).phase, 'working');
  assert.equal((await tick()).phase, 'done');
  await bus.close();
  const journal = await readFile(join(dir, 'events.ndjson'), 'utf8');
  const rows = journal.trim().split('\n').map(s => JSON.parse(s)).filter(e => e.kind !== 'checkpoint');
  const [claim, launch, working] = rows;
  const done = rows.at(-1);
  const configured = process.env.TLA_TOOLS_JAR !== undefined;
  // Plain Node L1 must actually replay the trace, not skip this test. The
  // formal gate checks exactly the same cases against the TLA definitions.
  for (const engine of configured ? ['node', 'tlc'] : ['node']) {
    await t.test(engine, async () => {
      const options = engine === (configured ? 'tlc' : 'node') ? undefined : { engine };
      const result = await validateTrace(journal, options);
      assert.equal(result.engine, engine);
      assert.ok(result.states > 0);
      const replay = events => validateTrace(events.map((e, i) => JSON.stringify({ ...e, seq: i + 1 })).join('\n'), options);
      await assert.rejects(replay([claim, launch, launch]), /NoDuplicateSpawn/);
      await assert.rejects(replay(rows.map(e => e === done ? { ...e, detail: { ...e.detail,
        threadId: 'thr_other' } } : e)), /SingleLiveWriter/);
      await assert.rejects(replay([...rows.slice(0, -1),
        { ...claim, attempt_id: 'new' }, { ...launch, attempt_id: 'new', epoch: done.epoch + 1 }, done]), /NoStaleCommit/);
      await assert.rejects(replay([claim, working]), /without worker receipt/);
      await assert.rejects(replay([...rows.slice(0, -1), { ...done, detail: { ...done.detail,
        sha: 'b'.repeat(40) } }]), /NoStaleCommit/);
      await assert.rejects(replay([...rows.slice(0, -2), done]), /NoBlindRoundClose/);
      await assert.rejects(replay(rows.map(e => e === done ? { ...e, epoch: e.epoch + 1 } : e)), /epoch|NoStaleCommit/);
    });
  }
  if (!configured) await assert.rejects(validateTrace(journal, { engine: 'tlc' }), /TLA_TOOLS_JAR/);
}

test('empty, malformed and unrelated journals are not conformance evidence', async () => {
  for (const input of ['', '\n', '{', 'null', '{}', '{"role":"daemon","kind":"tick"}']) {
    await assert.rejects(validateTrace(input));
  }
});

test('cooldown replay bounds recoveries across reclaim and rejects an unproved restart', async () => {
  const common = { kind: 'phase', role: 'controller', task_id: '1', attempt_id: 'old' };
  const claim = { ...common, phase: 'claiming' };
  const launch = { ...common, phase: 'launching', epoch: 1 };
  const working = { ...launch, phase: 'working', detail: { threadId: 'writer' } };
  const wait = { ...working, phase: 'cooldown_wait', detail: { ...working.detail,
    workerStoppedEvidence: true, transientRecoveries: 1 } };
  const intent = { ...wait, phase: 'resuming' };
  const next = [claim, launch, working].map(e => ({ ...e, attempt_id: 'new',
    ...(e.epoch ? { epoch: 2 } : {}) }));
  const replay = (list, engine = 'node') => validateTrace(
    list.map((e, i) => JSON.stringify({ ...e, seq: i + 1 })).join('\n'), { engine });
  const pre = [claim, launch, working, wait];
  await replay([...pre, intent, working]);
  await assert.rejects(replay([...pre.slice(0, -1), { ...wait, detail: { ...wait.detail,
    workerStoppedEvidence: false } }]), /BoundedTransientRecovery/);
  await assert.rejects(replay([...pre, launch]), /NoDuplicateSpawn/);
  const reclaim = [...pre, { ...intent, phase: 'reclaiming' }, ...next];
  const again = { ...wait, attempt_id: 'new', epoch: 2, detail: { ...wait.detail, transientRecoveries: 2 } };
  await replay([...reclaim, again]);
  await assert.rejects(replay([...reclaim, { ...again, detail: wait.detail }]), /recovery counter/);
  const third = [...reclaim, again, { ...again, phase: 'resuming' }, next.at(-1),
    { ...again, detail: { ...again.detail, transientRecoveries: 3 } }];
  await assert.rejects(replay(third), /BoundedTransientRecovery/);
  if (process.env.TLA_TOOLS_JAR) {
    await replay([...reclaim, again], 'tlc');
    await assert.rejects(replay(third, 'tlc'), /Invariant TraceBoundedTransientRecovery is violated/);
  }
});

test('CooldownDoubleSpawn is a reachable same-epoch counterexample', async () => {
  const base = await readFile(new URL('ControllerProtocol.cfg', import.meta.url), 'utf8');
  const model = new URL('ControllerProtocol.tla', import.meta.url);
  assert.ok(/^CooldownDoubleSpawn ==/m.test(await readFile(model, 'utf8')), 'missing Mutant #12 action');
  if (process.env.TLA_TOOLS_JAR) {
    const result = await runTlc(fileURLToPath(model), `${base}CONSTANT ProductionFault = "CooldownDoubleSpawn"\n`);
    assert.equal(result.code, 12);
    assert.match(result.out, /Invariant NoDuplicateSpawn is violated\./);
    assert.match(result.out, /ctrlPhase = "cooldown_wait"/);
  }
});

test('a real cooldown reclaim journal replays without a synthetic launch or counter reset', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'cooldown-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bus = createEventBus({ stateDir: dir, socketPath: null });
  t.after(() => bus.close());
  const handle = memoryBoard();
  await handle.createChannel('lab');
  const { task } = await handle.tasks.create('lab', { text: 'synthetic', noSync: true });
  const base = 'a'.repeat(40);
  let now = 1_000, record;
  const tick = () => advance({
    route: { taskId: task.id, base, worktree: dir, finish: 'verified', checkProfile: 'lab', policyVersion: 'v1' },
    now: () => now, board: nativeBoardPort(handle, { channel: 'lab' }), eventBus: bus, authorize: async () => true,
    state: { load: () => structuredClone(record), save: next => { record = structuredClone(next); } },
    bb: { spawn: async a => ({ threadId: `thr_epoch${a.epoch}` }), inspectWorktree: async () => ({ clean: true, head: base }) },
    submissions: { read: async (_, after) => ({ turnSeq: after + 1, state: 'exited', exitCode: 143,
      completed: false, workerStoppedEvidence: true }) },
  });
  assert.equal((await tick()).phase, 'working');
  assert.equal((await tick()).phase, 'cooldown_wait');
  now += 30_000;
  for (let i = 0; i < 4 && (record.epoch !== 2 || record.phase !== 'working'); i++) await tick();
  assert.equal(record.epoch, 2);
  assert.equal((await tick()).phase, 'cooldown_wait');
  assert.equal(record.transientRecoveries, 2);
  await bus.close();
  const journal = await readFile(join(dir, 'events.ndjson'), 'utf8');
  const phases = journal.trim().split('\n').map(line => JSON.parse(line))
    .filter(e => e.kind === 'phase').map(e => [e.phase, e.epoch ?? null]);
  assert.deepEqual(phases, [
    ['claiming', null], ['launching', 1], ['working', 1], ['cooldown_wait', 1], ['reclaiming', 1],
    ['claiming', null], ['launching', 2], ['working', 2], ['cooldown_wait', 2],
  ]);
  assert.equal((await validateTrace(journal)).states, phases.filter(([phase]) => phase !== 'claiming').length);
});

test('checkpoint stutters: no synthetic writer/subject, sequence gap or post-terminal observation', async () => {
  const base = { role: 'controller', task_id: '1', attempt_id: 'a', kind: 'phase' };
  const claim = { ...base, phase: 'claiming' };
  const launch = { ...base, phase: 'launching', epoch: 1 };
  const cp = { ...launch, kind: 'checkpoint', checkpoint: { source: 'controller', text: 'Launching', phase: 'launching',
    updatedAt: new Date(0).toISOString() }, detail: { threadId: 'not-a-writer', sha: 'a'.repeat(40) } };
  const replay = list => validateTrace(list.map((e, i) => JSON.stringify({ seq: i + 1, ...e })).join('\n'), { engine: 'node' });
  assert.deepEqual(await replay([claim, launch, cp]), await replay([claim, launch]));
  await assert.rejects(replay([claim, launch, { ...cp, seq: 4 }]), /reordered/);
  await assert.rejects(replay([claim, launch, { ...cp, epoch: 2 }]), /epoch/);
  for (const end of ['hold', 'uncertain', 'lease_lost']) {
    await assert.rejects(replay([claim, launch, { ...launch, phase: end, kind: end }, cp]), /after terminal/);
  }
  await assert.rejects(replay([claim, launch, cp, { ...launch, kind: 'completed', phase: 'done',
    detail: { threadId: 'real', sha: 'a'.repeat(40) } }]), /NoBlindRoundClose/);
});
