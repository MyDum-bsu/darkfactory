import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { loadFleet, launchProject, pollProject } from '../ops/factory-dispatch.mjs';
import { buildWorkerTransport, readSubmissionEnvelope } from './run-transport.mjs';
import { deterministicRuntimeId } from './worker-runtime.mjs';
import * as dispatcherModule from './dispatcher.mjs';
import { calculateSlotCapacity, createDispatcher, filterRunnableTasks, shouldQuarantineTask } from './dispatcher.mjs';
import { areScopesDisjoint, touchesHotCore } from './scope-disjoint.mjs';

const readyQueues = new Set(['a', 'b', 'c']);
const projects = [...readyQueues].map(repo_id => ({ repo_id }));
const host = (memoryMiB, cpuCount) => ({ availableMemoryBytes: memoryMiB * 2 ** 20, cpuCount });
const pool = { memoryPerSlotMiB: 512, minSlots: 1, maxSlots: 12 };

function withAssertTimeout(promise, label, ms = 500) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({ message: `timeout waiting for ${label}` })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

test('capacity tracks host RAM, CPU and explicit bounds, including zero safe slots', () => {
  assert.equal(calculateSlotCapacity(host(5120, 32), pool), 10);
  assert.equal(calculateSlotCapacity(host(5120, 2), { ...pool, cpuOversubscription: 1 }), 2);
  assert.equal(calculateSlotCapacity(host(511, 16), pool), 0);
  assert.equal(calculateSlotCapacity(host(8192, 16), pool), 12);
  assert.equal(calculateSlotCapacity({ ...host(5120, 8), cpuLoad: 7 }, { ...pool, minSlots: 3, cpuOversubscription: 1 }), 3);
  assert.equal(calculateSlotCapacity({ ...host(1024, 8), cpuLoad: 7 }, { ...pool, minSlots: 3 }), 2);
  assert.throws(() => calculateSlotCapacity(host(512, 1), { ...pool, memoryPerSlotMiB: 0 }));
});

test('polls each channel; rotates admissions and retains occupied slots across ticks and pressure', async () => {
  const polls = [], starts = [], finish = new Map(); let resources = host(512, 8);
  const d = createDispatcher({ projects: [{ repo_id: 'idle' }, ...projects], pool, resources: () => resources,
    poll: async p => { polls.push(p.repo_id); return readyQueues.has(p.repo_id); },
    launch: p => { starts.push(p.repo_id); return new Promise(r => finish.set(p.repo_id, r)); } });
  await d.tick(); assert.deepEqual(polls, ['idle','a','b','c']); assert.deepEqual(starts, ['a']);
  resources = host(1024, 8); await d.tick(); assert.deepEqual(starts, ['a','b']);
  finish.get('a')(); resources = host(0, 8); await d.tick(); assert.deepEqual(starts, ['a','b']);
  resources = host(1024, 8); await d.tick(); assert.deepEqual(starts, ['a','b','c']);
  finish.get('b')(); finish.get('c')(); await d.drain();
});

test('an observed limit defers only its route; ordinary errors do not imply exhausted quota', async () => {
  let now = 100; const starts = [], errors = []; const polls = new Map();
  const d = createDispatcher({ projects, pool, resources: () => host(4096, 8), now: () => now,
    poll: async p => {
      polls.set(p.repo_id, (polls.get(p.repo_id) ?? 0) + 1);
      if (polls.get(p.repo_id) === 1) {
        if (p.repo_id === 'a') throw Object.assign(new Error('429'), { status: 429, retryAfterMs: 500 });
        if (p.repo_id === 'b') throw new Error('unavailable');
      }
      return readyQueues.has(p.repo_id);
    }, onError: (p, e) => errors.push([p.repo_id, e.message]), launch: async p => { starts.push(p.repo_id); } });
  await d.tick(); await d.drain(); assert.deepEqual(starts, ['c']);
  now += 499; await d.tick(); await d.drain(); assert.equal(starts.includes('a'), false);
  assert.equal(starts.includes('b'), true); assert.equal(polls.get('a'), 1);
  now++; await d.tick(); await d.drain(); assert.equal(starts.includes('a'), true);
  assert.deepEqual(errors, [['a','429'], ['b','unavailable']]);
});

test('only failed launches back off exponentially up to a cap; a successful exit resets the delay', async () => {
  let now = 0, starts = 0, fail = true;
  const d = createDispatcher({ projects: [projects[0]], now: () => now, poll: () => true,
    resources: () => host(4096, 8), launch: () => { starts++; if (fail) throw Error('controller_exit_1'); } });
  async function tick() { await d.tick(); await new Promise(resolve => setImmediate(resolve)); }
  await tick();
  for (const [i, wait] of [10, 20, 40, 80, 160, 300, 300].entries()) {
    now += wait * 1000 - 1; await tick(); assert.equal(starts, i + 1);
    now++; fail = i !== 6; await tick(); assert.equal(starts, i + 2);
  }
  fail = true; await tick(); assert.equal(starts, 9);
  now += 10_000; await tick(); assert.equal(starts, 10);
  await d.drain();
});

test('managed watcher retries independently of ready polling and per-project healer deadlines', async () => {
  let now = 0, watches = 0, polls = 0; const heals = [];
  const managed = { repo_id: 'm', channel: 'optimization/tracker', policyData: { intake_mode: 'managed_dispatcher' } };
  const d = createDispatcher({ projects: [managed, projects[0]], now: () => now, ciHealerIntervalMs: 42_000,
    ciHealer: p => heals.push(p.repo_id), poll: () => { polls++; return false; }, launch: assert.fail,
    resources: () => host(4096, 8), watchRequests: (_, { signal }) => {
      if (++watches < 3) throw Error('offline');
      return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    } });
  for (const [at, count] of [[0, 1], [9999, 1], [10_000, 2], [29_999, 2], [30_000, 3], [42_000, 3]]) {
    now = at; await d.tick(); assert.equal(watches, count);
  }
  assert.deepEqual(heals, ['m', 'a', 'm', 'a']); assert.equal(polls, 12);
  await d.drain();
});

test('a completed watch restarts on the next tick and resets its failure backoff', async () => {
  let now = 0, watches = 0;
  const managed = { repo_id: 'm', policyData: { intake_mode: 'managed_dispatcher' } };
  const d = createDispatcher({ projects: [managed], now: () => now, resources: () => host(4096, 8),
    poll: () => false, ciHealer: () => {}, launch: assert.fail, watchRequests: async () => {
      if (++watches !== 2) throw new Error('feed offline');
    } });
  for (const [at, count] of [[0, 1], [9999, 1], [10_000, 2], [10_000, 3], [19_999, 3], [20_000, 4]]) {
    now = at;
    await d.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(watches, count);
  }
  await d.drain();
});

test('missing PTY uses the attempt handoff only if a valid submission survived', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'df-handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const attempt_id = 'attempt-1', task_id = '42';
  const submission = { task_id, attempt_id, worker_thread_id: deterministicRuntimeId('hc', task_id, attempt_id),
    epoch: 1, candidate_sha: 'a'.repeat(40) };
  const runtime = { observe: () => ({ state: 'exited', exitCode: 137, missing: true }),
    probeAvailability: assert.fail, spawn: assert.fail, feedback: assert.fail };
  const transport = buildWorkerTransport({ kind: 'hc', runtime, prepareSpawn: assert.fail, prepareFeedback: assert.fail });
  const observed = await transport.observeTurn({ runtimeId: submission.worker_thread_id, after: 1 });
  assert.deepEqual(observed, { turnSeq: 2, completed: false, state: 'exited', exitCode: 137, missing: true });
  await mkdir(join(dir, attempt_id));
  const source = join(dir, attempt_id, 'submission.json');
  const read = () => readSubmissionEnvelope({ observed, source });
  assert.deepEqual(await read(), observed);
  for (const text of ['{', 'null', '{}', JSON.stringify({ ...submission, candidate_sha: 'short' }),
    JSON.stringify({ ...submission, epoch: 0 }), JSON.stringify({ ...submission, worker_thread_id: 'other' }),
    JSON.stringify({ ...submission, attempt_id: 'other' })]) {
    await writeFile(source, text); assert.deepEqual(await read(), observed);
  }
  await writeFile(source, JSON.stringify(submission));
  const recovered = await read(); assert.equal(recovered.completed, true); assert.equal(recovered.turnSeq, 2);
  assert.deepEqual(recovered.submission, submission);
});

test('a Board wake admits disjoint scope during managed intake and CI failure; drain waits for both lifetimes', async () => {
  const [writer, managed, overlap] = ['writer', 'managed', 'overlap'].map(worktree =>
    ({ repo_id: 'repo', channel: 'cards', worktree }));
  managed.policyData = { intake_mode: 'managed_dispatcher' };
  const page = Promise.withResolvers(), inPass = Promise.withResolvers(), continuePass = Promise.withResolvers();
  const admitted = Promise.withResolvers(), writersDone = Promise.withResolvers(), watchDone = Promise.withResolvers();
  const calls = [], launched = [], errors = [], subscriptions = [];
  let ready = false, passes = 0;
  const d = createDispatcher({ projects: [writer, managed, overlap], pool,
    maxDisjointWritersPerRepo: 2,
    feedFor: p => p === managed && { poll: q => q.last ? { cursor: 'initial' } : page.promise },
    watchRequests: (p, { signal }) => { subscriptions.push({ p, signal }); return watchDone.promise; },
    ciHealer: p => { calls.push(`heal:${p.worktree}`); if (p === managed) throw new Error('CI offline'); },
    onError: (p, e) => errors.push([p, e.message]),
    poll: p => {
      calls.push(`poll:${p.worktree}`);
      if (p === managed && !ready) return false;
      const taskId = p === writer ? '1' : p === managed ? '2' : '3';
      return { taskId, allowed_paths: p === managed ? 'docs/' : 'src/' };
    },
    resources: async () => {
      if (++passes === 2) { inPass.resolve(); await continuePass.promise; }
      return host(4096, 8);
    },
    launch: p => { launched.push(p.worktree); if (p.worktree === 'managed-t2') admitted.resolve(); return writersDone.promise; },
  });
  await d.tick();
  assert.deepEqual(launched, ['writer-t1']);
  const running = d.tick();
  await inPass.promise;
  assert.equal(d.tick(), running);
  ready = true;
  page.resolve({ cursor: 'ready', events: [{}] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(passes, 2, 'feed did not start a concurrent pass');
  continuePass.resolve();
  await running;
  await withAssertTimeout(admitted.promise, 'managed admission'); // no timer or manual third tick
  assert.deepEqual(launched, ['writer-t1', 'managed-t2']);
  assert.equal(passes, 3);
  assert.deepEqual(subscriptions.map(s => s.p), [managed]);
  assert.deepEqual(calls.filter(c => c.endsWith(':managed')), ['heal:managed', 'poll:managed', 'poll:managed', 'poll:managed']);
  assert.equal(errors.length, 1);
  assert.ok(errors.every(([p, reason]) => p === managed && reason === 'CI offline'));
  let drained = false;
  const draining = d.drain().then(() => { drained = true; });
  assert.ok(subscriptions[0].signal.aborted);
  assert.throws(() => d.tick(), /dispatch_draining/);
  writersDone.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, 'managed watcher still cleaning up');
  watchDone.resolve();
  await draining;
});

test('fleet adapters bind each read and accepted controller to its enrolled channel, worktree and native space', async t => {
  const root = await mkdtemp(join(tmpdir(), 'df-fleet-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = join(root, 'fleet.yaml'), docsPath = join(root, 'docs.json');
  const entries = [], spaces = [];
  for (const key of ['a', 'b']) {
    const p = { repo_id: key, channel: `channel-${key}`, herdr_space_name: `Project ${key}`,
      repo_dir: join(root, key), state: join(root, `state-${key}`), worktree: join(root, `slot-${key}`),
      policy: join(root, `${key}.json`) };
    const handoffDir = join(root, `inbox-${key}`);
    await Promise.all([p.repo_dir, p.state, handoffDir].map(dir => mkdir(dir)));
    const git = (...args) => execFileSync('git', ['-C', p.repo_dir, ...args], { stdio: 'pipe' });
    git('init', '-q'); git('-c', 'user.name=Fixture', '-c', 'user.email=t@example.org', 'commit', '-qm', 'base', '--allow-empty');
    git('worktree', 'add', '--detach', p.worktree);
    await writeFile(p.policy, JSON.stringify({ scope: 'pilot', channel: p.channel, owner: 'lead',
      boardUrl: 'http://127.0.0.1:12345/api/board', pilot: { enabled: true, killSwitch: join(root, 'switch') },
      label: { key: 'queue', value: 'v12' }, route: { repoId: key, worktree: p.worktree, checkProfile: 'test', finish: 'verified' },
      bb: { provider: 'pi', model: 'test' }, handoffDir }));
    entries.push(p); spaces.push({ id: `sp-${key}`, name: p.herdr_space_name, folder: p.repo_dir });
  }
  await writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces } } }));
  await writeFile(registry, JSON.stringify({ projects: entries, pool: { cpuOversubscription: 2, memoryPerSlotMiB: 512 } }));
  const fleet = await loadFleet(registry);
  assert.equal(fleet.pool.cpuOversubscription, 2, 'YAML pool cpuOversubscription key is parsed');
  const launched = [], reads = [];
  const dispatcher = createDispatcher({ ...fleet, feedFor: () => null, resources: () => host(8192, 8),
    poll: p => pollProject(p, { fetchImpl: async (url, req) => {
      reads.push([url.searchParams.get('channel'), url.searchParams.getAll('label'), req.headers['x-board-can']]);
      return new Response(JSON.stringify({ tasks: [{}] }));
    } }),
    launch: p => launchProject(p, { docsPath, factory: async (argv, { env }) => {
      const owner = JSON.parse(env.DF_HERDR_PROJECT);
      launched.push([owner.herdrSpaceId, owner.worktree, env.DF_PILOT_CHANNEL, argv]);
    } }), onError: (_, e) => { throw e; } });
  await dispatcher.tick(); await dispatcher.drain();
  for (const [i, p] of entries.entries()) {
    assert.deepEqual(reads.find(r => r[0] === p.channel), [p.channel, [`repo_id=${p.repo_id}`, 'queue=v12'], `${p.channel}=read`]);
    const call = launched.find(r => r[2] === p.channel);
    assert.deepEqual(call, [`sp-${p.repo_id}`, p.worktree, p.channel, ['--runtime', 'hc', '--daemon', '--provider', 'pi',
      '--model', 'test', '--policy', p.policy, '--worktree', p.worktree, '--state', p.state]]);
    // No ready card is required for recovery of an existing WAL.
    await writeFile(join(p.state, 'attempt.json'), '{}');
    assert.equal(await pollProject(fleet.projects[i], { fetchImpl: assert.fail }), true);
  }
  const [p] = fleet.projects;
  const slash = { ...p, channel: 'optimization/tracker' };
  await rm(join(slash.state, 'attempt.json'));
  const hierarchical = createDispatcher({ projects: [slash], feedFor: () => null, ciHealer: () => {},
    poll: project => pollProject(project, { fetchImpl: async (_, req) => {
      assert.equal(req.headers['x-board-can'], 'optimization/tracker=read'); return Response.json({ tasks: [] });
    } }), launch: assert.fail, onError: (_, e) => { throw e; } });
  await hierarchical.tick(); await hierarchical.drain();
  for (const channel of ['Optimization/tracker', 'repo.name', 'repo:name']) {
    assert.throws(() => createDispatcher({ projects: [{ ...p, channel }] }), /invalid_board_channel/);
    await writeFile(registry, JSON.stringify({ projects: [{ ...entries[0], channel }] }));
    await assert.rejects(loadFleet(registry), /invalid_board_channel/);
  }
  // Exercise the actual controller transport without contacting Board or hc:
  // a quota refusal is reported after graceful retirement, with its observed delay.
  const hold = { phase: 'hold', attemptId: 'attempt-a', epoch: 1 };
  await writeFile(join(p.state, 'attempt.json'), JSON.stringify({ ...hold, reason: 'quota_exhausted', retryAfterMs: 900 }));
  const summary = JSON.stringify({ ...hold, reason: 'see_private_attempt' });
  const program = `
    const watchdog = setTimeout(() => { throw new Error('controller did not retire'); }, 5000);
    process.once('SIGTERM', () => { clearTimeout(watchdog); process.exitCode = 143; });
    console.log(process.argv[1]);
  `;
  await assert.rejects(launchProject(p, { docsPath,
    factory: (_, { run, env }) => run(process.execPath, ['-e', program, summary], env) }),
  e => e.code === 'quota_exhausted' && e.retryAfterMs === 900);
  const started = Promise.withResolvers(), exits = [], errors = [];
  const d = createDispatcher({ projects: [p], feedFor: () => null, poll: () => true, ciHealer: () => {},
    resources: () => host(4096, 8), onError: (_, e) => errors.push(e),
    launch: (_, { signal }) => launchProject(p, { docsPath, signal, factory: async (_, { run, env }) => {
      const exit = run(process.execPath, ['-e', 'setTimeout(() => process.exit(79), 5000)'], env);
      started.resolve(); exits.push(await exit);
    } }) });
  await d.tick(); await started.promise; await d.drain();
  assert.deepEqual(exits, [{ code: null, signal: 'SIGTERM' }]); assert.deepEqual(errors, []);
  await assert.rejects(launchProject({ ...p, policyData: { ...p.policyData, route: { ...p.policyData.route, herdrSpaceId: 'sp-b' } } },
    { docsPath, factory: assert.fail }), /herdr_space_mismatch/);
  await writeFile(registry, JSON.stringify({ projects: [entries[0], { ...entries[1], state: entries[0].state }] }));
  await assert.rejects(loadFleet(registry), /fleet_paths_overlap/);
});

test('capacity is oversubscribed by cpu with sustained five minute load as the pressure term', () => {
  assert.equal(calculateSlotCapacity(host(5120, 2), { ...pool, cpuOversubscription: 1 }), 2);
  assert.equal(calculateSlotCapacity(host(5120, 8), pool), 10, 'RAM remains the limit on a quiet host');
  assert.equal(calculateSlotCapacity(host(100_000, 8), { ...pool, maxSlots: 40 }), 32, '8 cores oversubscribe to 32 by default');
  assert.equal(calculateSlotCapacity({ ...host(100_000, 8), cpuLoad: 8, cpuLoad5: 1.5 }, { ...pool, maxSlots: 40 }), 26);
  assert.equal(calculateSlotCapacity({ ...host(100_000, 8), cpuLoad: 0.2, cpuLoad5: 8 }, { ...pool, maxSlots: 40 }), 1,
    'sustained load, not the one minute spike, is the pressure term');
  assert.equal(calculateSlotCapacity({ ...host(100_000, 0), cpuLoad5: 0 }, pool), 0, 'zero CPUs remain zero capacity');
  assert.equal(calculateSlotCapacity({ ...host(100_000, 8), cpuLoad5: 7.9 }, { ...pool, minSlots: 3, maxSlots: 40 }), 3,
    'minSlots applies under sustained pressure');
  assert.equal(calculateSlotCapacity({ ...host(256, 8), cpuLoad5: 0 }, { ...pool, minSlots: 3 }), 0,
    'minSlots never overrides RAM');
  for (const value of [null, NaN, Infinity, -1, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => calculateSlotCapacity({ ...host(1024, 8), cpuLoad5: value }, pool), /invalid/, `cpuLoad5 ${value}`);
  }
  for (const value of [null, NaN, 0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => calculateSlotCapacity(host(1024, 8), { ...pool, cpuOversubscription: value }), /invalid/, `oversub ${value}`);
  }
});

test('dispatcher quarantines failing task and dependents while independent queued tasks continue running', async () => {
  const slots = [
    { repo_id: 'repo-q-1', worktree: '/wt/t1' },
    { repo_id: 'repo-q-2', worktree: '/wt/t2' },
    { repo_id: 'repo-q-3', worktree: '/wt/t3' },
  ];
  const hintsByWorktree = {
    '/wt/t1': { taskId: 'T-1', allowed_paths: 'src/a/' },
    '/wt/t2': { taskId: 'T-2', needs: ['T-1'], allowed_paths: 'src/b/' },
    '/wt/t3': { taskId: 'T-3', allowed_paths: 'src/c/' },
  };
  const launched = [];
  const d = createDispatcher({
    projects: slots,
    pool,
    resources: () => host(8192, 8),
    poll: async p => hintsByWorktree[p.worktree],
    launch: async p => { launched.push(hintsByWorktree[p.worktree].taskId); },
  });

  const hardHoldVerdict = d.recordTaskFailure({ taskId: 'T-1', reason: 'tamper_detected' });
  assert.equal(hardHoldVerdict.quarantine, true);
  assert.deepEqual(d.getQuarantinedIds(), ['T-1']);

  await d.tick();
  await d.drain();
  assert.deepEqual(launched, ['T-3']);

  assert.equal(d.releaseQuarantine('T-1'), true);
  assert.deepEqual(d.getQuarantinedIds(), []);
  launched.length = 0;

  await d.tick();
  await d.drain();
  assert.deepEqual([...launched].sort(), ['T-1', 'T-2', 'T-3']);
});

test('dispatcher enforces transient retry budget and filters multi-task queue hints with transitive needs', async () => {
  const launchedTasks = [];
  const queue = [
    { id: 'T-10', allowed_paths: 'a/' },
    { id: 'T-11', needs: ['T-10'], allowed_paths: 'b/' },
    { id: 'T-12', needs: ['T-11'], allowed_paths: 'c/' },
    { id: 'T-13', allowed_paths: 'd/' },
  ];
  const d = createDispatcher({
    projects: [{ repo_id: 'repo-multi', worktree: '/wt/multi' }],
    pool,
    resources: () => host(4096, 8),
    poll: async () => ({ tasks: queue }),
    launch: async (_p, opts) => { launchedTasks.push(opts.task.id); },
  });

  // Two transient retries stay runnable; the third (retryCount === 2) quarantines T-10.
  assert.equal(d.recordTaskFailure({ taskId: 'T-10', reason: 'http_429' }).quarantine, false);
  assert.equal(d.recordTaskFailure({ taskId: 'T-10', reason: 'http_429' }).quarantine, false);
  assert.equal(d.recordTaskFailure({ taskId: 'T-10', reason: 'http_429' }).quarantine, true);

  await d.tick();
  await d.drain();
  assert.deepEqual(launchedTasks, ['T-13']);

  const directFilter = filterRunnableTasks({ tasks: queue, quarantinedIds: d.getQuarantinedIds() });
  assert.deepEqual(directFilter.runnable.map(t => t.id), ['T-13']);
  assert.deepEqual(directFilter.blocked.map(t => t.id), ['T-11', 'T-12']);
  assert.deepEqual(directFilter.blockedBy['T-12'], ['T-10']);
  assert.equal(shouldQuarantineTask({ taskId: 'T-10', reason: 'http_429', retryCount: 2 }).quarantine, true);
});

test('L2 P2: dispatcher preserves task_id entries in hint.tasks and single hints instead of producing undefined', async () => {
  const launchedIds = [];
  const queue = [
    { task_id: 'T-90', allowed_paths: 'a/' },
    { task_id: 'T-91', needs: ['T-90'], allowed_paths: 'b/' },
    { task_id: 'T-92', allowed_paths: 'c/' },
  ];
  const d = createDispatcher({
    projects: [{ repo_id: 'repo-tid', worktree: '/wt/tid' }],
    pool,
    resources: () => host(4096, 8),
    poll: async () => ({ tasks: queue }),
    launch: async (_p, opts) => {
      launchedIds.push(opts.task.id);
      if (opts.task.id === 'T-90') {
        const err = new Error('tamper');
        err.failureReason = 'tamper_detected';
        throw err;
      }
    },
  });

  await d.tick();
  await d.drain();
  assert.deepEqual(launchedIds, ['T-90']);
  assert.deepEqual(d.getQuarantinedIds(), ['T-90']);

  // On next tick, T-90 is quarantined and T-91 depends on T-90, so T-92 runs.
  const d2 = createDispatcher({
    projects: [{ repo_id: 'repo-tid-2', worktree: '/wt/tid-2' }],
    pool,
    resources: () => host(4096, 8),
    quarantinedIds: ['T-90'],
    poll: async () => ({ tasks: queue }),
    launch: async (_p, opts) => { launchedIds.push(opts.task.id); },
  });
  await d2.tick();
  await d2.drain();
  assert.deepEqual(launchedIds, ['T-90', 'T-92']);

  // Single-task hints using task_id also respect quarantine and dependencies.
  const singleLaunched = [];
  const d3 = createDispatcher({
    projects: [
      { repo_id: 'repo-tid-3', worktree: '/wt/tid-a' },
      { repo_id: 'repo-tid-3', worktree: '/wt/tid-b' },
    ],
    pool,
    resources: () => host(4096, 8),
    quarantinedIds: ['T-90'],
    poll: async p => (p.worktree === '/wt/tid-a'
      ? { task_id: 'T-93', needs: ['T-90'], allowed_paths: 'x/' }
      : { task_id: 'T-94', allowed_paths: 'y/' }),
    launch: async p => { singleLaunched.push(p.worktree); },
  });
  await d3.tick();
  await d3.drain();
  assert.deepEqual(singleLaunched, ['/wt/tid-b']);
});

test('default maxDisjointWritersPerRepo=1 stays strictly single-writer per project and rejects invalid values', async () => {
  const finish = new Map();
  const launched = [];
  const queue = [
    { id: '101', allowed_paths: 'src/a/' },
    { id: '102', allowed_paths: 'src/b/' },
  ];
  const d = createDispatcher({
    projects: [{ repo_id: 'repo-single', worktree: '/wt/repo-single' }],
    pool,
    resources: () => host(8192, 8),
    poll: async () => ({ tasks: queue.filter(t => !launched.includes(t.id)) }),
    launch: (_p, opts) => {
      launched.push(opts.task.id);
      return new Promise(resolve => finish.set(opts.task.id, resolve));
    },
  });

  await d.tick();
  await d.tick();
  assert.deepEqual(launched, ['101'], 'default maxDisjointWritersPerRepo=1 must not launch a second writer concurrently');

  finish.get('101')();
  await new Promise(resolve => setImmediate(resolve));
  await d.tick();
  assert.deepEqual(launched, ['101', '102']);
  finish.get('102')();
  await d.drain();

  // Default maxDisjointWritersPerRepo=1 (when omitted) also caps multiple project entries sharing one canonical repo.
  const defaultMultiEntryStarts = [];
  const defaultMultiEntryFinish = [];
  const dDefaultOne = createDispatcher({
    projects: [
      { repo_id: 'Repo-Default-Cap', worktree: '/wt/def-cap-1' },
      { repo_id: 'repo-default-cap', worktree: '/wt/def-cap-2' },
    ],
    pool,
    resources: () => host(8192, 8),
    poll: async p => ({
      taskId: p.worktree === '/wt/def-cap-1' ? '211' : '212',
      allowed_paths: p.worktree === '/wt/def-cap-1' ? 'src/a/' : 'src/b/',
    }),
    launch: p => {
      defaultMultiEntryStarts.push(p.worktree);
      return new Promise(resolve => defaultMultiEntryFinish.push(resolve));
    },
  });
  await dDefaultOne.tick();
  await dDefaultOne.tick();
  assert.deepEqual(defaultMultiEntryStarts, ['/wt/def-cap-1']);
  for (const done of defaultMultiEntryFinish) done();
  await dDefaultOne.drain();

  // Explicit maxDisjointWritersPerRepo=1 also caps multiple project entries sharing one canonical repo.
  const multiEntryStarts = [];
  const multiEntryFinish = [];
  const dExplicitOne = createDispatcher({
    projects: [
      { repo_id: 'Repo-Cap', worktree: '/wt/cap-1' },
      { repo_id: 'repo-cap', worktree: '/wt/cap-2' },
    ],
    pool,
    maxDisjointWritersPerRepo: 1,
    resources: () => host(8192, 8),
    poll: async p => ({
      taskId: p.worktree === '/wt/cap-1' ? '201' : '202',
      allowed_paths: p.worktree === '/wt/cap-1' ? 'src/a/' : 'src/b/',
    }),
    launch: p => {
      multiEntryStarts.push(p.worktree);
      return new Promise(resolve => multiEntryFinish.push(resolve));
    },
  });
  await dExplicitOne.tick();
  assert.deepEqual(multiEntryStarts, ['/wt/cap-1']);
  for (const done of multiEntryFinish) done();
  await dExplicitOne.drain();

  for (const bad of [0, -1, 1.5, NaN, Infinity, '2', null]) {
    assert.throws(
      () => createDispatcher({ projects: [{ repo_id: 'r', worktree: '/wt/r' }], maxDisjointWritersPerRepo: bad }),
      /max_disjoint_writers_invalid/,
      `top-level maxDisjointWritersPerRepo=${String(bad)}`,
    );
    assert.throws(
      () => createDispatcher({
        projects: [{ repo_id: 'r', worktree: '/wt/r' }],
        pool: { ...pool, maxDisjointWritersPerRepo: bad },
      }),
      /max_disjoint_writers_invalid/,
      `pool maxDisjointWritersPerRepo=${String(bad)}`,
    );
  }
});

test('maxDisjointWritersPerRepo > 1 dispatches disjoint non-hot-core tasks with distinct ephemeral worktrees', async () => {
  const activeRuns = new Map();
  const launched = [];
  const remaining = [
    { id: '101', allowed_paths: 'src/a/' },
    { id: '102', allowed_paths: 'src/a/file.mjs' },
    { id: '103', allowed_paths: 'src/b/' },
    { id: '104', allowed_paths: 'docs/' },
  ];
  let pollCount = 0;
  const d = createDispatcher({
    projects: [{ repo_id: 'repo-par', worktree: '/wt/repo-par' }],
    pool,
    maxDisjointWritersPerRepo: 2,
    resources: () => host(8192, 8),
    poll: async () => { pollCount += 1; return { tasks: remaining }; },
    launch: (p, opts) => {
      launched.push({
        taskId: opts.task.id,
        projectWorktree: p.worktree,
        optionWorktree: opts.worktree,
        hasHeavyGate: typeof opts.heavyGate?.acquire === 'function',
      });
      return new Promise(resolve => activeRuns.set(opts.task.id, resolve));
    },
  });

  const tick1 = await d.tick();
  assert.equal(tick1.active, 2);
  assert.equal(pollCount, 1);
  assert.deepEqual(launched, [
    { taskId: '101', projectWorktree: '/wt/repo-par-t101', optionWorktree: '/wt/repo-par-t101', hasHeavyGate: true },
    { taskId: '103', projectWorktree: '/wt/repo-par-t103', optionWorktree: '/wt/repo-par-t103', hasHeavyGate: true },
  ]);

  // While 101 and 103 are active, another tick skips polling because cap=2 is reached.
  const tick2 = await d.tick();
  assert.equal(tick2.active, 2);
  assert.equal(pollCount, 1, 'must not poll repo when active count reached maxDisjointWritersPerRepo');
  assert.equal(launched.length, 2);

  // Finish 103 (removing it from queue); 104 is disjoint from active 101, while 102 overlaps 101.
  remaining.splice(remaining.findIndex(t => t.id === '103'), 1);
  activeRuns.get('103')();
  await new Promise(resolve => setImmediate(resolve));

  const tick3 = await d.tick();
  assert.equal(tick3.active, 2);
  assert.equal(launched.length, 3);
  assert.deepEqual(launched[2], {
    taskId: '104',
    projectWorktree: '/wt/repo-par-t104',
    optionWorktree: '/wt/repo-par-t104',
    hasHeavyGate: true,
  });

  // Finish 101 and 104 so 102 can finally run.
  remaining.splice(remaining.findIndex(t => t.id === '101'), 1);
  remaining.splice(remaining.findIndex(t => t.id === '104'), 1);
  activeRuns.get('101')();
  activeRuns.get('104')();
  await new Promise(resolve => setImmediate(resolve));

  const tick4 = await d.tick();
  assert.equal(tick4.active, 1);
  assert.equal(launched[3].taskId, '102');
  assert.equal(launched[3].optionWorktree, '/wt/repo-par-t102');
  activeRuns.get('102')();
  await d.drain();
});

test('hot-core and invalid tasks run exclusively and two active writers never share a worktree path', async () => {
  const runs = new Map();
  const launched = [];
  let queue = [
    { id: '301', allowed_paths: 'package.json' },
    { id: '302', allowed_paths: 'src/clean/' },
  ];
  let excPolls = 0;
  const d = createDispatcher({
    projects: [{ repo_id: 'repo-exc', worktree: '/wt/repo-exc' }],
    pool,
    maxDisjointWritersPerRepo: 3,
    resources: () => host(8192, 8),
    poll: async () => { excPolls += 1; return { tasks: queue }; },
    launch: (p, opts) => {
      launched.push({ id: opts.task.id, worktree: p.worktree });
      return new Promise(resolve => runs.set(opts.task.id, resolve));
    },
  });

  // Hot-core task first when idle runs alone on base worktree; clean task waits.
  await d.tick();
  assert.deepEqual(launched, [{ id: '301', worktree: '/wt/repo-exc' }]);
  assert.equal(excPolls, 1);
  await d.tick();
  assert.equal(excPolls, 1, 'must not poll repo while an exclusive hot-core writer is active');
  assert.equal(launched.length, 1, 'no concurrent writer may join an active hot-core task');

  runs.get('301')();
  await new Promise(resolve => setImmediate(resolve));

  // Now clean task is first, followed by hot-core, invalid traversal, missing scope, and second clean task.
  queue = [
    { id: '302', allowed_paths: 'src/clean/' },
    { id: '303', allowed_paths: 'board_pipeline/dispatcher.mjs' },
    { id: '304', allowed_paths: '../escape' },
    { id: '305' },
    { id: '306', allowed_paths: 'docs/' },
  ];
  await d.tick();
  assert.deepEqual(launched.slice(1), [
    { id: '302', worktree: '/wt/repo-exc-t302' },
    { id: '306', worktree: '/wt/repo-exc-t306' },
  ]);

  // While 302 and 306 are active, hot-core and invalid candidates remain deferred.
  queue = [
    { id: '303', allowed_paths: 'board_pipeline/dispatcher.mjs' },
    { id: '304', allowed_paths: '../escape' },
  ];
  await d.tick();
  assert.equal(launched.length, 3);

  runs.get('302')();
  runs.get('306')();
  await d.drain();

  // Non-numeric IDs on one project entry cannot synthesize ephemeral worktrees, so second writer cannot reuse base worktree.
  const nonNumericStarts = [];
  const nonNumericDone = [];
  const dNonNum = createDispatcher({
    projects: [{ repo_id: 'repo-nonnum', worktree: '/wt/repo-nonnum' }],
    pool,
    maxDisjointWritersPerRepo: 2,
    resources: () => host(8192, 8),
    poll: async () => ({
      tasks: [
        { id: 'T-1', allowed_paths: 'src/a/' },
        { id: 'T-2', allowed_paths: 'src/b/' },
      ],
    }),
    launch: (p, opts) => {
      nonNumericStarts.push({ id: opts.task.id, worktree: p.worktree });
      return new Promise(resolve => nonNumericDone.push(resolve));
    },
  });
  await dNonNum.tick();
  assert.deepEqual(nonNumericStarts, [{ id: 'T-1', worktree: '/wt/repo-nonnum' }]);
  for (const done of nonNumericDone) done();
  await dNonNum.drain();

  // Valid numeric task followed by malformed non-numeric ID must NEVER admit the malformed ID on base worktree concurrently.
  const mixedRuns = new Map();
  const mixedStarts = [];
  let mixedQueue = [
    { id: '1', allowed_paths: 'src/a/' },
    { id: 'T-2', allowed_paths: 'src/b/' },
  ];
  const dMixed = createDispatcher({
    projects: [{ repo_id: 'repo-mixed', worktree: '/wt/repo-mixed' }],
    pool,
    maxDisjointWritersPerRepo: 2,
    resources: () => host(8192, 8),
    poll: async () => ({ tasks: mixedQueue }),
    launch: (p, opts) => {
      mixedStarts.push({ id: opts.task.id, worktree: p.worktree });
      return new Promise(resolve => mixedRuns.set(opts.task.id, resolve));
    },
  });
  await dMixed.tick();
  assert.deepEqual(mixedStarts, [{ id: '1', worktree: '/wt/repo-mixed-t1' }]);
  // Even on a subsequent tick while task 1 is active, T-2 remains deferred.
  await dMixed.tick();
  assert.equal(mixedStarts.length, 1);

  // Once task 1 finishes, T-2 runs exclusively on the base worktree and blocks numeric task 3 until done.
  mixedRuns.get('1')();
  await new Promise(resolve => setImmediate(resolve));
  mixedQueue = [
    { id: 'T-2', allowed_paths: 'src/b/' },
    { id: '3', allowed_paths: 'src/c/' },
  ];
  await dMixed.tick();
  assert.deepEqual(mixedStarts, [
    { id: '1', worktree: '/wt/repo-mixed-t1' },
    { id: 'T-2', worktree: '/wt/repo-mixed' },
  ]);
  await dMixed.tick();
  assert.equal(mixedStarts.length, 2, 'numeric task must not join an active exclusive non-numeric task');
  mixedRuns.get('T-2')();
  await dMixed.drain();

  // Invalid base worktree in concurrent mode fails closed instead of falling back to the invalid base path.
  const badBaseStarts = [];
  const dBadBase = createDispatcher({
    projects: [{ repo_id: 'repo-bad-base', worktree: '/wt/../escape' }],
    pool,
    maxDisjointWritersPerRepo: 2,
    resources: () => host(8192, 8),
    poll: async () => ({ tasks: [{ id: '1', allowed_paths: 'src/a/' }] }),
    launch: p => { badBaseStarts.push(p.worktree); },
  });
  await dBadBase.tick();
  assert.deepEqual(badBaseStarts, []);
  await dBadBase.drain();
});

test('multi-writer dispatcher honors capacity cap, custom hotCorePaths, custom heavyGate, single hints, and derived worktrees', async () => {
  const { createHeavyGateSemaphore } = dispatcherModule;

  // Custom heavyGateSemaphore is wired through; invalid semaphore fails closed.
  const customGate = createHeavyGateSemaphore({ maxConcurrent: 2 });
  assert.throws(
    () => createDispatcher({ projects: [{ repo_id: 'r', worktree: '/wt/r' }], heavyGateSemaphore: null }),
    /heavy_gate_semaphore_invalid/,
  );
  assert.throws(
    () => createDispatcher({ projects: [{ repo_id: 'r', worktree: '/wt/r' }], heavyGateSemaphore: {} }),
    /heavy_gate_semaphore_invalid/,
  );

  // Capacity (2 slots) caps multi-writer batch even when maxDisjointWritersPerRepo=4.
  const capStarts = [];
  const capDone = [];
  const dCap = createDispatcher({
    projects: [
      { repo_id: 'repo-a', worktree: '/wt/ra' },
      { repo_id: 'repo-b', worktree: '/wt/rb' },
    ],
    pool,
    maxDisjointWritersPerRepo: 4,
    hotCorePaths: ['src/custom-core/'],
    heavyGateSemaphore: customGate,
    resources: () => host(1024, 8), // 1024 / 512 = capacity 2
    poll: async p => (p.repo_id === 'repo-a'
      ? {
        tasks: [
          { id: '401', allowedPaths: ['src/x/'] },
          { id: '402', labels: { allowed_paths: 'src/custom-core/main.mjs' } },
          { id: '403', labels: { allowedPaths: ['src/y/'] } },
          { id: '404', allowed_paths: 'src/z/' },
        ],
      }
      : { taskId: '501', allowed_paths: 'docs/' }),
    launch: (p, opts) => {
      assert.equal(opts.heavyGate, customGate);
      capStarts.push({ repo: p.repo_id, id: opts.task?.id ?? 'single', worktree: p.worktree });
      return new Promise(resolve => capDone.push(resolve));
    },
  });
  assert.equal(dCap.heavyGate, customGate);
  const resCap = await dCap.tick();
  assert.equal(resCap.capacity, 2);
  assert.equal(resCap.active, 2);
  assert.deepEqual(capStarts, [
    { repo: 'repo-a', id: '401', worktree: '/wt/ra-t401' },
    { repo: 'repo-a', id: '403', worktree: '/wt/ra-t403' },
  ]);
  for (const done of capDone) done();
  await dCap.drain();

  // Single-task hints with quarantine, active dedupe, boolean exclusive hint, and omitted worktree.
  const singleRuns = new Map();
  const singleStarts = [];
  let hintMode = 'single';
  const singleHints = {
    quarantined: { taskId: '600', allowed_paths: 'src/a/' },
    single: { taskId: '601', allowed_paths: 'src/a/' },
    second: { taskId: '602', allowed_paths: 'src/b/' },
    'bad-id': { taskId: 'T-bad', allowed_paths: 'src/c/' },
    bool: true,
  };
  const dSingle = createDispatcher({
    projects: [{ repo_id: 'repo-nowt' }],
    pool,
    maxDisjointWritersPerRepo: 2,
    quarantinedIds: ['600'],
    resources: () => host(8192, 8),
    poll: async () => singleHints[hintMode],
    launch: (p, opts) => {
      singleStarts.push({ worktree: p.worktree, optWorktree: opts.worktree });
      return new Promise(resolve => singleRuns.set(singleStarts.length, resolve));
    },
  });

  hintMode = 'quarantined';
  await dSingle.tick();
  assert.equal(singleStarts.length, 0);

  hintMode = 'single';
  await dSingle.tick();
  assert.deepEqual(singleStarts, [{ worktree: 'repo-nowt-t601', optWorktree: 'repo-nowt-t601' }]);
  // Same active taskId is not re-launched on next tick.
  await dSingle.tick();
  assert.equal(singleStarts.length, 1);

  // Non-numeric ID with omitted base worktree fails closed instead of sharing undefined worktree.
  hintMode = 'bad-id';
  await dSingle.tick();
  assert.equal(singleStarts.length, 1);

  // Distinct disjoint numeric task gets distinct derived worktree.
  hintMode = 'second';
  await dSingle.tick();
  assert.equal(singleStarts.length, 2);
  assert.deepEqual(singleStarts[1], { worktree: 'repo-nowt-t602', optWorktree: 'repo-nowt-t602' });

  for (const done of singleRuns.values()) done();
  await new Promise(resolve => setImmediate(resolve));

  // Boolean hint in multi-writer mode runs exclusively without worktree mutation.
  hintMode = 'bool';
  await dSingle.tick();
  assert.equal(singleStarts.length, 3);
  assert.deepEqual(singleStarts[2], { worktree: undefined, optWorktree: undefined });
  singleRuns.get(3)();
  await dSingle.drain();
});

test('createHeavyGateSemaphore enforces maxConcurrent, FIFO order, idempotent release, and AbortSignal', async () => {
  assert.equal(typeof dispatcherModule.createHeavyGateSemaphore, 'function');
  const { createHeavyGateSemaphore } = dispatcherModule;

  // Invalid config fails closed.
  for (const badOpts of [null, [], 'bad', 42]) {
    assert.throws(() => createHeavyGateSemaphore(badOpts), /heavy_gate_semaphore_invalid/);
  }
  for (const badMax of [0, -1, 1.5, NaN, Infinity, -Infinity, '1', null, false]) {
    assert.throws(() => createHeavyGateSemaphore({ maxConcurrent: badMax }), /heavy_gate_max_concurrent_invalid/);
  }

  // Default maxConcurrent = 1 with strict FIFO and idempotent release().
  const sem = createHeavyGateSemaphore();
  assert.equal(sem.maxConcurrent, 1);
  assert.equal(sem.active, 0);
  assert.equal(sem.queued, 0);

  const order = [];
  const r1 = await sem.acquire();
  assert.equal(sem.active, 1);
  order.push('a1');

  const p2 = sem.acquire().then(r => { order.push('a2'); return r; });
  const p3 = sem.acquire().then(r => { order.push('a3'); return r; });
  assert.equal(sem.queued, 2);

  // Idempotent double release on r1 must wake ONLY p2, never p3.
  assert.equal(r1(), true);
  assert.equal(r1(), false);
  assert.equal(r1.release(), false);
  const r2 = await withAssertTimeout(p2, 'p2 acquire');
  assert.equal(sem.active, 1);
  assert.equal(sem.queued, 1);
  assert.deepEqual(order, ['a1', 'a2']);

  assert.equal(r2(), true);
  const r3 = await withAssertTimeout(p3, 'p3 acquire');
  assert.equal(sem.active, 1);
  assert.equal(sem.queued, 0);
  assert.deepEqual(order, ['a1', 'a2', 'a3']);
  assert.equal(r3(), true);
  assert.equal(sem.active, 0);

  // Pre-aborted signal never acquires even when semaphore is idle.
  const preAc = new AbortController();
  const customReason = new Error('pre_aborted');
  preAc.abort(customReason);
  await assert.rejects(() => sem.acquire({ signal: preAc.signal }), err => err === customReason);
  assert.equal(sem.active, 0);
  assert.equal(sem.queued, 0);

  // Aborting a queued waiter removes it cleanly while preserving FIFO for remaining waiters.
  const hold = await sem.acquire();
  const ac2 = new AbortController();
  const abortReason = new Error('waiter_cancelled');
  const w1 = sem.acquire();
  const w2 = sem.acquire({ signal: ac2.signal });
  const w3 = sem.acquire();
  assert.equal(sem.queued, 3);
  ac2.abort(abortReason);
  await assert.rejects(() => withAssertTimeout(w2, 'w2 abort'), err => err === abortReason);
  assert.equal(sem.queued, 2);

  hold();
  const g1 = await withAssertTimeout(w1, 'w1 acquire');
  assert.equal(sem.active, 1);
  g1();
  const g3 = await withAssertTimeout(w3, 'w3 acquire');
  assert.equal(sem.active, 1);
  g3();
  assert.equal(sem.active, 0);

  // Invalid signal argument and run() error handling.
  await assert.rejects(() => sem.acquire('not-a-signal'), /heavy_gate_signal_invalid/);
  await assert.rejects(() => sem.acquire({ signal: {} }), /heavy_gate_signal_invalid/);
  await assert.rejects(() => sem.run('not-a-fn'), /heavy_gate_fn_invalid/);

  const value = await sem.run(async () => {
    assert.equal(sem.active, 1);
    return 'ok';
  });
  assert.equal(value, 'ok');
  assert.equal(sem.active, 0);

  await assert.rejects(() => sem.run(async () => { throw new Error('boom'); }), /boom/);
  assert.equal(sem.active, 0);
});

test('property invariant: concurrent dispatcher scopes/worktrees and semaphore bounds hold across random trials', async () => {
  assert.equal(typeof dispatcherModule.createHeavyGateSemaphore, 'function');
  const { createHeavyGateSemaphore } = dispatcherModule;

  let seed = 0x5eed2102;
  const rng = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const scopePool = [
    'src/a/', 'src/a/x.mjs', 'src/b/', 'src/c/', 'docs/', 'tests/unit.mjs',
    'package.json', 'board_pipeline/dispatcher.mjs', '../escape', '', null,
  ];

  for (let trial = 0; trial < 80; trial++) {
    const maxPerRepo = [1, 2, 3, 4][Math.floor(rng() * 4)];
    const taskCount = 1 + Math.floor(rng() * 6);
    const queue = Array.from({ length: taskCount }, (_, idx) => ({
      id: String(1000 + trial * 10 + idx),
      allowed_paths: scopePool[Math.floor(rng() * scopePool.length)],
    }));
    const activeEntries = [];
    const resolvers = [];
    const d = createDispatcher({
      projects: [{ repo_id: 'prop-repo', worktree: '/wt/prop' }],
      pool,
      maxDisjointWritersPerRepo: maxPerRepo,
      resources: () => host(16_384, 16),
      poll: async () => ({ tasks: queue }),
      launch: (p, opts) => {
        activeEntries.push({
          id: opts.task.id,
          scope: opts.task.allowed_paths,
          worktree: p.worktree,
        });
        return new Promise(resolve => resolvers.push(resolve));
      },
    });
    await d.tick();

    assert.ok(activeEntries.length <= maxPerRepo, `trial ${trial}: exceeded maxDisjointWritersPerRepo`);
    const worktrees = new Set(activeEntries.map(e => e.worktree));
    assert.equal(worktrees.size, activeEntries.length, `trial ${trial}: duplicate worktree path assigned`);

    if (activeEntries.length >= 2) {
      for (let i = 0; i < activeEntries.length; i++) {
        assert.equal(touchesHotCore(activeEntries[i].scope), false, `trial ${trial}: hot-core in parallel`);
        for (let j = i + 1; j < activeEntries.length; j++) {
          assert.equal(
            areScopesDisjoint(activeEntries[i].scope, activeEntries[j].scope),
            true,
            `trial ${trial}: overlapping concurrent scopes`,
          );
        }
      }
    }
    for (const done of resolvers) done();
    await d.drain();
  }

  // Randomized heavy-gate semaphore concurrency and FIFO property across 40 trials.
  for (let trial = 0; trial < 40; trial++) {
    const cap = 1 + Math.floor(rng() * 3);
    const sem = createHeavyGateSemaphore({ maxConcurrent: cap });
    let observedMax = 0;
    const tasks = [];
    const acquiredOrder = [];
    const expectedNonAborted = [];

    for (let i = 0; i < 8; i++) {
      const ac = new AbortController();
      const willAbort = i >= cap && rng() < 0.3;
      if (!willAbort) expectedNonAborted.push(i);
      const p = sem.acquire({ signal: ac.signal }).then(async release => {
        observedMax = Math.max(observedMax, sem.active);
        assert.ok(sem.active <= cap, `trial ${trial}: semaphore exceeded maxConcurrent`);
        acquiredOrder.push(i);
        await new Promise(resolve => setImmediate(resolve));
        release();
        release(); // idempotent double release under concurrency
      }).catch(err => {
        if (!willAbort) throw err;
      });
      if (willAbort) ac.abort(new Error(`abort-${i}`));
      tasks.push(p);
    }
    await withAssertTimeout(Promise.all(tasks), `semaphore trial ${trial}`);
    assert.ok(observedMax <= cap);
    assert.equal(sem.active, 0);
    assert.equal(sem.queued, 0);
    assert.deepEqual(acquiredOrder, expectedNonAborted, `trial ${trial}: FIFO order violated`);
  }
});

test('quarantined controller WAL backs off the affected poll and resumes when the controller clears it', async () => {
  let now = 0, failed = true, starts = 0, polls = 0;
  const errors = [];
  const d = createDispatcher({ projects: [projects[0]], now: () => now, resources: () => host(4096, 8),
    poll() {
      polls++;
      if (failed) throw Object.assign(Error('see_private_attempt'), { code: 'controller_quarantined' });
      return true;
    },
    onError: (_, e) => errors.push(e.code), launch: async () => { starts++; } });
  await d.tick();
  now = 9999; await d.tick();
  assert.equal(polls, 1);
  now++; await d.tick();
  assert.equal(polls, 2);
  failed = false;
  now += 19999; await d.tick();
  assert.equal(starts, 0);
  now++; await d.tick(); await d.drain();
  assert.equal(starts, 1);
  assert.deepEqual(errors, ['controller_quarantined', 'controller_quarantined']);
});

test('ambiguous effects fence an explicit task despite a retryable nested cause', async () => {
  for (const mode of [{ phase: 'uncertain' }, { outcome: 'lease_lost' }, { quarantine: true },
    { code: 'controller_quarantined' }]) {
    const d = createDispatcher({
      projects: [{ repo_id: 'lab', worktree: '/wt/unit' }], pool, resources: () => host(4096, 8),
      poll: async () => ({ tasks: [{ id: 'task', allowed_paths: 'a/' }] }),
      launch: async () => { throw Object.assign(new Error('lost response'), { failureReason: 'http_503', ...mode }); },
    });
    await d.tick();
    await d.drain();
    assert.deepEqual(d.getQuarantinedIds(), ['task']);
    const result = filterRunnableTasks({ quarantinedIds: d.getQuarantinedIds(), tasks: [
      { id: 'task' }, { id: 'follows', needs: ['task'] }, { id: 'independent' },
    ] });
    assert.deepEqual(result.runnable.map(task => task.id), ['independent']);
  }
});
