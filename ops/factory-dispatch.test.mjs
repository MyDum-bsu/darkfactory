import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { completedRounds, createProviderCircuitBreaker, createProviderDispatchHooks,
  launchProject, loadFleet, pollProject, probeProviderAndClearQuarantine } from './factory-dispatch.mjs';

const execFileAsync = promisify(execFile);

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

async function healthFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'provider-health-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'provider-health.json') };
}

test('provider circuit breaker quarantines only the failed provider and emits one owner event', async t => {
  const { dir, path } = await healthFixture(t);
  const events = [];
  const probes = [];
  let probeResult = { ok: false };
  const breaker = createProviderCircuitBreaker({ path, now: () => 1000,
    probe: async provider => { probes.push(provider); return probeResult; },
    emit: async event => { events.push(event); } });

  assert.equal(await breaker.recordFailure('agy', 'provider_auth_or_billing'), true);
  assert.equal(await breaker.recordFailure('agy', 'review_error:provider_auth_or_billing'), false);
  assert.equal(await breaker.recordFailure('devin', 'provider_transient'), false);
  assert.equal(events.length, 1);
  assert.equal(events[0].channel, '#Needs-You');
  assert.equal(events[0].action, 'probe_and_resume_provider');
  assert.equal(events[0].provider, 'agy');
  assert.equal(events[0].reason, 'provider_auth_or_billing');
  assert.equal(await breaker.isQuarantined('agy'), true);
  assert.equal(await breaker.isQuarantined('devin'), false);

  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.schema, 'df-provider-health.v1');
  assert.equal(saved.providers.agy.status, 'quarantined');
  assert.equal(saved.providers.agy.reason, 'provider_auth_or_billing');
  assert.equal(saved.providers.devin, undefined);
  const first = await stat(path);
  assert.equal(first.mode & 0o777, 0o600);

  assert.equal(await breaker.probeProviderAndClearQuarantine('agy'), false);
  assert.deepEqual(probes, ['agy']);
  assert.equal(await breaker.isQuarantined('agy'), true);
  assert.notEqual((await stat(path)).ino, first.ino);
  assert.deepEqual((await readdir(dir)).filter(name => name.includes('.tmp')), []);

  probeResult = { ok: true };
  assert.equal(await breaker.probeProviderAndClearQuarantine('agy'), true);
  assert.deepEqual(probes, ['agy', 'agy']);
  assert.equal(await breaker.isQuarantined('agy'), false);
  const cleared = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(cleared.providers.agy.status, 'healthy');
  assert.equal(cleared.providers.agy.probeAttempts, 2);

  const concurrentA = createProviderCircuitBreaker({ path });
  const concurrentB = createProviderCircuitBreaker({ path });
  await Promise.all([
    concurrentA.recordFailure('google', 'provider_auth_or_billing'),
    concurrentB.recordFailure('devin', 'review_error:provider_auth_or_billing'),
  ]);
  const merged = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(merged.providers.google.status, 'quarantined');
  assert.equal(merged.providers.devin.status, 'quarantined');
  assert.equal(merged.providers.agy.status, 'healthy');
});

test('top-level probe runs once and a running dispatcher observes a cross-process clear immediately', async t => {
  const { path } = await healthFixture(t);
  const running = createProviderCircuitBreaker({ path });
  await running.recordFailure('google', 'provider_auth_or_billing');
  assert.equal(await running.isQuarantined('google'), true);
  let calls = 0;
  const cleared = await probeProviderAndClearQuarantine({ path, provider: 'google',
    probe: async provider => { calls += 1; assert.equal(provider, 'google'); return { ok: true }; } });
  assert.equal(cleared, true);
  assert.equal(calls, 1);
  assert.equal(await running.isQuarantined('google'), false);

  const missingCallsBefore = calls;
  assert.equal(await probeProviderAndClearQuarantine({ path, provider: 'missing',
    probe: async () => { calls += 1; return { ok: true }; } }), false);
  assert.equal(calls, missingCallsBefore, 'a provider that is not quarantined is not probed');
});

test('provider dispatch hooks pause only quarantined bindings while healthy providers continue', async t => {
  const { path } = await healthFixture(t);
  const breaker = createProviderCircuitBreaker({ path });
  await breaker.recordFailure('agy', 'provider_auth_or_billing');
  const project = provider => ({ repo_id: `repo-${provider}`, policyData: {
    bb: { provider, model: 'worker-model' }, route: { checkProfile: 'check' },
    profiles: { check: { review: { provider: 'google', model: 'review-model' } } } } });
  const affected = project('agy');
  const healthy = project('devin');
  const polled = [];
  const launched = [];
  const hooks = createProviderDispatchHooks({ providerBreaker: breaker,
    pollProjectImpl: async p => (polled.push(p.repo_id), true),
    launchProjectImpl: async p => { launched.push(p.repo_id); return { code: 0 }; } });

  assert.equal(await hooks.poll(affected), false);
  assert.equal(await hooks.poll(healthy), true);
  assert.deepEqual(polled, ['repo-devin']);
  await assert.rejects(hooks.launch(affected, {}), error => error?.code === 'provider_quarantined' && error.provider === 'agy');
  await hooks.launch(healthy, {});
  assert.deepEqual(launched, ['repo-devin']);

  const external = createProviderCircuitBreaker({ path, probe: async () => ({ ok: true }) });
  assert.equal(await external.probeProviderAndClearQuarantine('agy'), true);
  assert.equal(await hooks.poll(affected), true);
  assert.deepEqual(polled, ['repo-devin', 'repo-agy']);
});

test('review provider auth failure quarantines the review provider rather than the worker provider', async t => {
  const { path } = await healthFixture(t);
  const events = [];
  const breaker = createProviderCircuitBreaker({ path, emit: async event => { events.push(event); } });
  const p = { repo_id: 'repo-x', policyData: {
    bb: { provider: 'agy', model: 'worker-model' }, route: { checkProfile: 'check' },
    profiles: { check: { review: { provider: 'google', model: 'review-model' } } } } };
  const hooks = createProviderDispatchHooks({ providerBreaker: breaker,
    launchProjectImpl: async () => {
      throw Object.assign(new Error('provider_auth_or_billing'), {
        reason: 'provider_auth_or_billing', provider: { reason_code: 'provider_auth_or_billing' } });
    } });
  await assert.rejects(hooks.launch(p, {}), /provider_auth_or_billing/);
  assert.equal(await breaker.isQuarantined('google'), true);
  assert.equal(await breaker.isQuarantined('agy'), false);
  assert.equal(events.length, 1);
  assert.equal(events[0].provider, 'google');
});

async function hotReloadFixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dispatch-reload-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoDir = join(dir, 'repo');
  const worktree = join(dir, 'wt');
  const state = join(dir, 'state');
  const handoff = join(dir, 'handoff');
  const opsDir = join(dir, 'ops');
  const swDir = join(dir, 'switch');
  for (const d of [repoDir, state, handoff, opsDir]) await mkdir(d, { recursive: true });
  await mkdir(swDir, { mode: 0o700 });
  const git = (cwd, ...args) => execFileAsync('git', ['-C', cwd, ...args], { timeout: 15_000 });
  await git(repoDir, 'init', '-q', '-b', 'main');
  await git(repoDir, 'config', 'user.email', 't@l');
  await git(repoDir, 'config', 'user.name', 't');
  await writeFile(join(repoDir, 'README.md'), 'init\n');
  await git(repoDir, 'add', 'README.md');
  await git(repoDir, 'commit', '-qm', 'init');
  await git(repoDir, 'worktree', 'add', '-q', '-b', 'feat', worktree, 'HEAD');
  const sha = (await git(worktree, 'rev-parse', 'HEAD')).stdout.trim();
  const brief = join(opsDir, 'brief.md');
  const reviewPrompt = join(opsDir, 'review.md');
  const reviewGate = join(opsDir, 'gate.json');
  const routes = join(opsDir, 'routes.json');
  const killSwitch = join(swDir, 'pilot.switch');
  await writeFile(brief, 'brief\n');
  await writeFile(reviewPrompt, 'review\n');
  await writeFile(reviewGate, '{}\n');
  await writeFile(routes, '{"routes":[]}\n');
  await writeFile(killSwitch, 'run\n', { mode: 0o600 });
  const docsPath = join(opsDir, 'docs.json');
  await writeFile(docsPath, JSON.stringify({
    'herdr-app': { value: { spaces: [{ id: 'sp-1', name: 'Demo', folder: repoDir, repo_id: 'demo' }] } },
  }));
  const makePolicy = (extra = {}) => ({
    version: 1,
    scope: 'pilot',
    channel: 'pilot-demo',
    boardUrl: 'http://127.0.0.1:44200/api/board',
    owner: 'owner',
    label: { key: 'queue', value: 'demo' },
    workerRuntime: 'hc',
    waitMs: 5000,
    policyDigestVersion: 2,
    handoffDir: handoff,
    brief,
    reviewPrompt,
    reviewGate,
    pilot: { enabled: true, killSwitch },
    bb: { provider: 'acp-devin', model: 'swe-2-1-high', project: 'proj_demo' },
    arbiter: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
    route: { worktree, base: sha, repoId: 'demo', policyVersion: 1, checkProfile: 'unit', finish: 'verified' },
    profiles: {
      unit: {
        branch: 'feat',
        review: { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' },
        checks: [{ image: `sha256:${'b'.repeat(64)}`, argv: ['true'], cwd: '.', timeoutMs: 10 }],
      },
    },
    ...extra,
  });
  const policyPath = join(opsDir, 'policy.json');
  const initialPolicy = makePolicy();
  const initialBytes = JSON.stringify(initialPolicy, null, 2);
  await writeFile(policyPath, initialBytes, { mode: 0o600 });
  const project = {
    repo_id: 'demo',
    repo_dir: repoDir,
    herdr_space_name: 'Demo',
    channel: 'pilot-demo',
    policy: policyPath,
    state,
    worktree,
    bytes: initialBytes,
    policyData: initialPolicy,
  };
  return { dir, opsDir, policyPath, docsPath, project, makePolicy };
}

test('launchProject hot-reloads valid between-card policy and roleRoutingPath updates, and fails closed on invalid edits', async t => {
  const { opsDir, policyPath, docsPath, project, makePolicy } = await hotReloadFixture(t);
  const logs = [];
  const launches = [];
  const fakeFactory = async argv => { launches.push(argv); return { code: 0 }; };

  // Switch roles in policy.json between cards (no longer stalls with fleet_policy_changed).
  const switched = makePolicy({
    bb: { provider: 'devin', model: 'claude-opus-5-5-high', project: 'proj_demo' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
    profiles: {
      unit: {
        branch: 'feat',
        review: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
        checks: [{ image: `sha256:${'b'.repeat(64)}`, argv: ['true'], cwd: '.', timeoutMs: 10 }],
      },
    },
  });
  await writeFile(policyPath, JSON.stringify(switched, null, 2), { mode: 0o600 });
  await launchProject(project, { factory: fakeFactory, docsPath, log: line => logs.push(line) });
  assert.ok(logs.includes('demo: fleet_policy_reloaded'));
  assert.equal(launches.length, 1);
  assert.equal(launches[0][launches[0].indexOf('--provider') + 1], 'devin');
  assert.equal(launches[0][launches[0].indexOf('--model') + 1], 'claude-opus-5-5-high');
  assert.equal(project.policyData.bb.model, 'claude-opus-5-5-high');

  // roleRoutingPath override supplies effective bb without mutating policy.json base roles.
  const routingFile = join(opsDir, 'roles.json');
  await writeFile(routingFile, JSON.stringify({
    worker: { provider: 'devin', model: 'gpt-6-2-astra-high' },
    critic: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' },
  }), { mode: 0o600 });
  await writeFile(policyPath, JSON.stringify(makePolicy({ roleRoutingPath: routingFile }), null, 2), { mode: 0o600 });
  await launchProject(project, { factory: fakeFactory, docsPath, log: line => logs.push(line) });
  assert.equal(launches.length, 2);
  assert.equal(launches[1][launches[1].indexOf('--provider') + 1], 'devin');
  assert.equal(launches[1][launches[1].indexOf('--model') + 1], 'gpt-6-2-astra-high');

  // Invalid policy edit (e.g., same-family triad or mismatched repoId) fails with fleet_policy_invalid.
  const prevBytes = project.bytes;
  await writeFile(policyPath, JSON.stringify(makePolicy({
    route: { ...project.policyData.route, repoId: 'foreign-repo' },
  })), { mode: 0o600 });
  await assert.rejects(
    launchProject(project, { factory: fakeFactory, docsPath, log: line => logs.push(line) }),
    /fleet_policy_invalid/,
  );
  assert.equal(project.bytes, prevBytes, 'invalid reload must not overwrite cached policy bytes');
  assert.equal(launches.length, 2);

  // Restore valid policy pointing at routingFile, then update ONLY routingFile (policy.json unchanged).
  await writeFile(policyPath, prevBytes, { mode: 0o600 });
  const logsBeforeRoutingOnly = logs.length;
  await writeFile(routingFile, JSON.stringify({
    worker: { provider: 'devin', model: 'swe-2-1-high' },
    critic: { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
  }), { mode: 0o600 });
  await launchProject(project, { factory: fakeFactory, docsPath, log: line => logs.push(line) });
  assert.equal(launches.length, 3);
  assert.equal(launches[2][launches[2].indexOf('--model') + 1], 'swe-2-1-high');
  assert.ok(logs.slice(logsBeforeRoutingOnly).includes('demo: fleet_policy_reloaded'));

  // Corrupted routingFile fails closed with fleet_policy_invalid.
  await writeFile(routingFile, '{broken', { mode: 0o600 });
  await assert.rejects(
    launchProject(project, { factory: fakeFactory, docsPath, log: line => logs.push(line) }),
    /fleet_policy_invalid/,
  );
  assert.equal(launches.length, 3);
});

test('launchProject reload rejects roleRoutingPath placed inside another enrolled project writable directory', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'df-fleet-cross-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const opsDir = join(dir, 'ops');
  const swDir = join(dir, 'switch');
  await mkdir(opsDir, { recursive: true });
  await mkdir(swDir, { mode: 0o700 });
  const brief = join(opsDir, 'brief.md');
  const reviewPrompt = join(opsDir, 'review.md');
  const reviewGate = join(opsDir, 'gate.json');
  const routes = join(opsDir, 'routes.json');
  const killSwitch = join(swDir, 'pilot.switch');
  const docsPath = join(dir, 'herdr-spaces.json');
  await writeFile(brief, 'brief\n');
  await writeFile(reviewPrompt, 'review\n');
  await writeFile(reviewGate, '{}\n');
  await writeFile(routes, '{"routes":[]}\n');
  await writeFile(killSwitch, 'run\n', { mode: 0o600 });

  const makeEnrolledProject = async name => {
    const repoDir = join(dir, `${name}-repo`);
    const worktree = join(dir, `${name}-wt`);
    const handoffDir = join(dir, `${name}-handoff`);
    const state = join(dir, `${name}-state`);
    await mkdir(repoDir, { recursive: true });
    await mkdir(handoffDir, { recursive: true });
    await mkdir(state, { mode: 0o700 });
    await execFileAsync('git', ['init', '-b', 'main', repoDir]);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    await writeFile(join(repoDir, 'f.txt'), `${name}\n`);
    await execFileAsync('git', ['-C', repoDir, 'add', 'f.txt']);
    await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    const sha = (await execFileAsync('git', ['-C', repoDir, 'rev-parse', 'HEAD'])).stdout.trim();
    await execFileAsync('git', ['-C', repoDir, 'worktree', 'add', '-b', 'feat', worktree, 'main']);
    const makePolicy = (extra = {}) => ({
      version: 1,
      scope: 'pilot',
      channel: `pilot-${name}`,
      owner: 'owner',
      label: { key: 'queue', value: name },
      boardUrl: 'http://127.0.0.1:44200/api/board',
      pilot: { enabled: true, live: false, channel: `pilot-${name}`, killSwitch },
      brief,
      reviewPrompt,
      reviewGate,
      handoffDir,
      bb: { provider: 'acp-devin', model: 'swe-2-1-high', project: `proj_${name}` },
      arbiter: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
      route: { worktree, base: sha, repoId: name, policyVersion: 1, checkProfile: 'unit', finish: 'verified' },
      profiles: {
        unit: {
          branch: 'feat',
          review: { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' },
          checks: [{ image: `sha256:${'b'.repeat(64)}`, argv: ['true'], cwd: '.', timeoutMs: 10 }],
        },
      },
      ...extra,
    });
    const policyPath = join(opsDir, `policy-${name}.json`);
    await writeFile(policyPath, JSON.stringify(makePolicy(), null, 2), { mode: 0o600 });
    return { name, repoDir, worktree, handoffDir, state, policyPath, makePolicy };
  };

  const projA = await makeEnrolledProject('alpha');
  const projB = await makeEnrolledProject('beta');
  await writeFile(docsPath, JSON.stringify({
    'herdr-app': { value: { spaces: [
      { id: 'sp-alpha', name: 'alpha', folder: projA.repoDir, repo_id: 'alpha' },
      { id: 'sp-beta', name: 'beta', folder: projB.repoDir, repo_id: 'beta' },
    ] } },
  }));
  const fleetYaml = join(opsDir, 'fleet.yaml');
  await writeFile(fleetYaml, [
    'intervalMs: 1000',
    'projects:',
    ...[projA, projB].flatMap(p => [
      `  - repo_id: ${p.name}`,
      `    repo_dir: ${p.repoDir}`,
      `    herdr_space_name: ${p.name}`,
      `    channel: pilot-${p.name}`,
      `    policy: ${p.policyPath}`,
      `    state: ${p.state}`,
      `    worktree: ${p.worktree}`,
    ]),
  ].join('\n'));

  const fleet = await loadFleet(fleetYaml);
  const alpha = fleet.projects.find(p => p.repo_id === 'alpha');
  const launches = [];
  const fakeFactory = async argv => { launches.push(argv); return { code: 0 }; };

  // Valid routing file in beta's worktree, handoffDir, state, or repoDir must be rejected on reload of alpha.
  const validOverride = JSON.stringify({
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
  });
  for (const [label, targetDir] of [
    ['beta worktree', projB.worktree],
    ['beta handoffDir', projB.handoffDir],
    ['beta state', projB.state],
    ['beta repoDir', projB.repoDir],
  ]) {
    const evilRoles = join(targetDir, 'roles.json');
    await writeFile(evilRoles, validOverride, { mode: 0o600 });
    const prevBytes = alpha.bytes;
    await writeFile(projA.policyPath, JSON.stringify(projA.makePolicy({ roleRoutingPath: evilRoles }), null, 2), { mode: 0o600 });
    await assert.rejects(
      launchProject(alpha, { factory: fakeFactory, docsPath, log: () => {} }),
      /fleet_policy_invalid/,
      `must reject roleRoutingPath inside ${label}`,
    );
    assert.equal(alpha.bytes, prevBytes, `cached bytes must stay intact on rejected ${label}`);
  }
  assert.equal(launches.length, 0);

  // Control: a sibling routing file outside every enrolled project's writable directories reloads cleanly.
  const safeRoles = join(dir, 'alpha-roles.json');
  await writeFile(safeRoles, validOverride, { mode: 0o600 });
  await writeFile(projA.policyPath, JSON.stringify(projA.makePolicy({ roleRoutingPath: safeRoles }), null, 2), { mode: 0o600 });
  await launchProject(alpha, { factory: fakeFactory, docsPath, log: () => {} });
  assert.equal(launches.length, 1);
  assert.equal(launches[0][launches[0].indexOf('--model') + 1], 'claude-opus-5-5-high');
});

test('terminal uncertainty reports one bounded diagnostic without claiming, relaunching or changing the WAL', async t => {
  const state = await mkdtemp(join(tmpdir(), 'dispatch-uncertain-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const path = join(state, 'attempt.json');
  const known = ['feedback_delivery_unconfirmed', 'split_post_unconfirmed', 'completed_sha_not_confirmed',
    'transient_stop_interrupted', 'question_resume_claim_unconfirmed'];
  for (const reason of [...known, 'private provider text', 'split_private_payload', 'secret', null]) {
    const original = JSON.stringify({ phase: 'uncertain', reason });
    await writeFile(path, original);
    await assert.rejects(pollProject({ state }, { fetchImpl: assert.fail }), {
      code: 'controller_quarantined',
      message: 'controller_quarantined:' + (known.includes(reason) ? reason : 'see_private_attempt'),
    });
    assert.equal(await readFile(path, 'utf8'), original);
  }
  await writeFile(path, '{broken WAL, private');
  await assert.rejects(pollProject({ state }), { message: 'controller_wal_invalid' });
  for (const phase of ['working', 'claiming', 'checking', 'returning', 'hold', 'lease_lost']) {
    await writeFile(path, JSON.stringify({ phase }));
    assert.equal(await pollProject({ state }, { fetchImpl: assert.fail }), true);
  }
});

test('managed subscription can reload policy with no ready task or worker launch', async t => {
  const { project, makePolicy, policyPath } = await hotReloadFixture(t);
  const calls = [], logs = [];
  const hooks = createProviderDispatchHooks({ providerBreaker: {}, launchProjectImpl: assert.fail,
    launchOptions: { log: line => logs.push(line) },
    watchRequestsImpl: async p => calls.push(p.policyData.waitMs) });
  await writeFile(policyPath, JSON.stringify(makePolicy({ waitMs: 8000 })));
  await hooks.watchRequests(project, {});
  assert.deepEqual(calls, [8000]);
  assert.deepEqual(logs, ['demo: fleet_policy_reloaded']);
  await writeFile(policyPath, JSON.stringify(makePolicy({ channel: 'other' })));
  await assert.rejects(hooks.watchRequests(project, {}), /fleet_policy_invalid/);
  assert.deepEqual(calls, [8000]);
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(hooks.watchRequests(project, { signal: stop.signal }), { name: 'AbortError' });
});
