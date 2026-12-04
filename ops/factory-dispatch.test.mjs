import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completedRounds, createProviderCircuitBreaker, createProviderDispatchHooks,
  probeProviderAndClearQuarantine } from './factory-dispatch.mjs';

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
