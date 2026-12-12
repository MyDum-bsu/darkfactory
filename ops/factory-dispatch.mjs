// node ops/factory-dispatch.mjs --config /operator/fleet.yaml [--allow-live-pilot]
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseDocument } from 'yaml';
import { checkChannel } from '../board_pipeline/board-stigmergy.mjs';
import { applyRoleRoutingOverride, canonicalPolicyPath,
  validatePolicyContract } from '../board_pipeline/config-compiler.mjs';
import { calculateSlotCapacity, createDispatcher } from '../board_pipeline/dispatcher.mjs';
import { inside } from '../board_pipeline/fs-safe.mjs';
import { resolveHerdrSpace, worktreeRepoDir } from '../board_pipeline/herdr-spaces.mjs';
import { boardActivation } from '../board_pipeline/pilot-gate.mjs';
import { operatorReviewSetup } from '../board_pipeline/review-setup.mjs';
import { runFactory } from './factory-run.mjs';

const fail = code => { throw new Error(code); };
const id = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(v);
const overlaps = (a, b) => inside(a, b) || inside(b, a);
function fields(object, allowed) {
  if (!object || typeof object !== 'object' || Array.isArray(object) ||
      Object.keys(object).some(k => !allowed.includes(k))) fail('fleet_config_invalid');
}

export async function loadFleet(path, { allowLive = false } = {}) {
  await canonicalPolicyPath(path, 'file');
  const doc = parseDocument(await readFile(path, 'utf8'), { uniqueKeys: true });
  if (doc.errors.length || doc.warnings.length) fail('fleet_yaml_invalid');
  const cfg = doc.toJS({ maxAliasCount: 0 });
  fields(cfg, ['projects', 'pool', 'intervalMs']);
  const { projects, pool = {}, intervalMs = 5000 } = cfg;
  fields(pool, ['minSlots', 'maxSlots', 'memoryPerSlotMiB', 'cpuOversubscription']);
  calculateSlotCapacity({ availableMemoryBytes: 0, cpuCount: 0 }, pool);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 250 || intervalMs > 2 ** 31 - 1 ||
      !Array.isArray(projects) || !projects.length) fail('fleet_config_invalid');
  const enrolled = [];
  for (const p of projects) {
    fields(p, ['repo_id', 'repo_dir', 'herdr_space_name', 'channel', 'policy', 'state', 'worktree']);
    checkChannel(p.channel);
    if (!id(p.repo_id) || typeof p.herdr_space_name !== 'string' || !p.herdr_space_name.trim()) {
      fail('fleet_project_invalid');
    }
    for (const k of ['repo_dir', 'worktree', 'state', 'policy']) await canonicalPolicyPath(p[k], k === 'policy' ? 'file' : 'dir');
    const bytes = await readFile(p.policy, 'utf8');
    const policy = JSON.parse(bytes);
    if (policy.channel !== p.channel || policy.route?.repoId !== p.repo_id || policy.route.taskId !== undefined ||
        policy.route.worktree !== p.worktree || !policy.bb?.provider || !policy.bb.model || !policy.pilot?.killSwitch) {
      fail('fleet_policy_mismatch');
    }
    boardActivation(policy, { allowLive, pilotChannel: p.channel });
    await canonicalPolicyPath(policy.handoffDir, 'dir');
    if (p.worktree === p.repo_dir || await worktreeRepoDir(p.worktree) !== p.repo_dir) fail('fleet_worktree_mismatch');
    let roleRoutingBytes = null;
    let effectivePolicy = policy;
    if (policy.roleRoutingPath !== undefined) {
      await canonicalPolicyPath(policy.roleRoutingPath, 'file');
      roleRoutingBytes = await readFile(policy.roleRoutingPath, 'utf8');
      let override;
      try { override = JSON.parse(roleRoutingBytes); } catch { fail('fleet_policy_invalid'); }
      effectivePolicy = applyRoleRoutingOverride(policy, override);
    }
    enrolled.push({ ...p, bytes, policyData: policy, effectivePolicy, roleRoutingBytes });
  }
  // No aliasing across registrations, including controller state or submission
  // inboxes placed under another project's writable checkout.
  const reserved = enrolled.flatMap(p => [p.worktree, p.state, p.policyData.handoffDir]);
  const allWritable = [...reserved, ...enrolled.map(p => p.repo_dir)];
  const operatorFiles = [path, ...enrolled.flatMap(p => [
    p.policy, ...(p.policyData.roleRoutingPath ? [p.policyData.roleRoutingPath] : []),
  ])];
  if (new Set(enrolled.map(p => p.repo_id)).size !== enrolled.length ||
      new Set(enrolled.map(p => p.repo_dir)).size !== enrolled.length ||
      reserved.some((dir, i) => reserved.slice(i + 1).some(other => overlaps(dir, other)) ||
        enrolled.some(p => overlaps(dir, p.repo_dir))) ||
      allWritable.some(dir => operatorFiles.some(file => inside(dir, file)))) {
    fail('fleet_paths_overlap');
  }
  const fleetReservedDirs = Object.freeze([...new Set(allWritable)]);
  for (const p of enrolled) p.fleetReservedDirs = fleetReservedDirs;
  return { projects: enrolled, intervalMs, pool };
}


const PROVIDER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

function validProviderHealth(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    value.schema === 'df-provider-health.v1' && value.providers && typeof value.providers === 'object' &&
    !Array.isArray(value.providers);
}

async function withProviderHealthLock(path, operation) {
  const lockPath = `${path}.lock`;
  const started = Date.now();
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      await handle.close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() - started > 5000) fail('provider_health_locked');
      await delay(10);
    }
  }
  try {
    return await operation();
  } finally {
    await rm(lockPath, { force: true });
  }
}

// Small per-provider circuit breaker. The JSON document is the only durable
// state; it is atomically replaced with private permissions after every mutation.
export function createProviderCircuitBreaker({ path, now = () => Date.now(), probe, emit } = {}) {
  if (typeof path !== 'string' || !path) fail('provider_health_path_invalid');
  let chain = Promise.resolve();
  const serialize = operation => {
    const run = chain.then(operation);
    chain = run.then(() => {}, () => {});
    return run;
  };
  // Reads are intentionally fresh on every operation: an external probe process
  // can clear quarantine while this dispatcher keeps running.
  const load = async () => {
    let value;
    try { value = JSON.parse(await readFile(path, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      value = { schema: 'df-provider-health.v1', providers: {} };
    }
    if (!validProviderHealth(value)) fail('provider_health_invalid');
    return value;
  };
  const save = async state => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const pending = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(pending, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600, flush: true });
      await rename(pending, path);
    } finally {
      await rm(pending, { force: true });
    }
  };
  const entry = async provider => {
    if (!PROVIDER_NAME.test(provider ?? '')) fail('provider_name_invalid');
    return (await load()).providers[provider];
  };
  return {
    isQuarantined(provider) {
      return serialize(async () => (await entry(provider))?.status === 'quarantined');
    },
    recordFailure(provider, code) {
      return serialize(() => withProviderHealthLock(path, async () => {
        if (!PROVIDER_NAME.test(provider ?? '')) fail('provider_name_invalid');
        if (code !== 'provider_auth_or_billing' && code !== 'review_error:provider_auth_or_billing') return false;
        const state = await load();
        const current = state.providers[provider];
        if (current?.status === 'quarantined') return false;
        state.providers[provider] = { status: 'quarantined', reason: 'provider_auth_or_billing',
          quarantinedAt: new Date(now()).toISOString(), probeAttempts: 0 };
        await save(state);
        await emit?.({ channel: '#Needs-You', action: 'probe_and_resume_provider', provider,
          reason: 'provider_auth_or_billing', dedupeKey: `provider-auth-billing:${provider}` });
        return true;
      }));
    },
    probeProviderAndClearQuarantine(provider) {
      return serialize(() => withProviderHealthLock(path, async () => {
        if (!PROVIDER_NAME.test(provider ?? '')) fail('provider_name_invalid');
        const state = await load();
        const current = state.providers[provider];
        if (current?.status !== 'quarantined') return false;
        current.probeAttempts = (Number.isSafeInteger(current.probeAttempts) ? current.probeAttempts : 0) + 1;
        let result;
        try { result = await probe?.(provider); } catch { result = null; }
        if (result !== true && result?.ok !== true) {
          current.lastProbeAt = new Date(now()).toISOString();
          await save(state);
          return false;
        }
        state.providers[provider] = { status: 'healthy', reason: null, clearedAt: new Date(now()).toISOString(),
          probeAttempts: current.probeAttempts };
        await save(state);
        return true;
      }));
    },
    snapshot() {
      return serialize(async () => JSON.parse(JSON.stringify((await load()).providers)));
    },
  };
}

// Operator probe seam: create an independent reader so a probe process sees
// the current durable state rather than any dispatcher-local cache.
export async function probeProviderAndClearQuarantine({ path, provider, probe, now } = {}) {
  const breaker = createProviderCircuitBreaker({ path, now, probe });
  return breaker.probeProviderAndClearQuarantine(provider);
}

// Expose only known reason codes. A controller error may carry provider
// output, paths or a private Board message. Never relay arbitrary WAL text.
const uncertaintyReasons = new Set([
  'claim_target_unknown', 'claim_outcome_unconfirmed', 'worker_launch_outcome_unknown',
  'spawn_outcome_unconfirmed_quarantine', 'feedback_delivery_unconfirmed', 'fresh_rework_unconfirmed',
  'verify_interrupted', 'block_outcome_unconfirmed', 'blocking_reason_mismatch',
  'reclaim_outcome_unconfirmed', 'resume_outcome_unconfirmed', 'scope_receipt_unconfirmed',
  'completed_sha_not_confirmed', 'pilot_stopped', 'pilot_route_revoked',
]);

export async function pollProject(p, { fetchImpl = fetch } = {}) {
  // Recovery must not depend on a fresh ready card. Only the controller may
  // interpret or advance its WAL; never delete it to free a slot.
  const wal = await readFile(join(p.state, 'attempt.json'), 'utf8').catch(e => {
    if (e.code === 'ENOENT') return 'null'; throw e;
  });
  let record;
  try { record = JSON.parse(wal); } catch { fail('controller_wal_invalid'); }
  if (record?.phase === 'uncertain') {
    // advance() cannot progress a terminal uncertain WAL. Spawning another
    // controller would only bill startup and record the same outcome again.
    const reason = uncertaintyReasons.has(record.reason) ? record.reason : 'see_private_attempt';
    throw Object.assign(new Error('controller_quarantined:' + reason), { code: 'controller_quarantined' });
  }
  if (record !== null) return true;
  const policy = p.policyData;
  const url = new URL(`${policy.boardUrl}/tasks`);
  url.search = new URLSearchParams({ channel: p.channel, state: 'ready', owner: policy.owner, limit: '1' });
  url.searchParams.append('label', `repo_id=${p.repo_id}`);
  url.searchParams.append('label', `${policy.label.key}=${policy.label.value}`);
  const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(5000), headers: {
    'x-board-profile': 'control-room-observer', 'x-board-can': `${checkChannel(p.channel)}=read`, accept: 'application/json',
    ...(process.env.BOARD_TOKEN ? { authorization: `Bearer ${process.env.BOARD_TOKEN}` } : {}),
  } });
  if (!res.ok) {
    const retry = res.headers.get('retry-after');
    const retryAfterMs = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    throw Object.assign(new Error(`board_http_${res.status}`), { status: res.status, retryAfterMs });
  }
  const body = await res.json();
  if (!Array.isArray(body.tasks)) fail('board_tasks_invalid');
  return body.tasks.length !== 0;
}

async function quotaObservation(result, state) {
  let observation = result;
  if (result.reason === 'see_private_attempt' && result.attemptId && result.phase === 'hold') {
    // Live pilots redact reasons on stdout. Only trust the matching WAL, not
    // a previous card's log line, a prompt substring or generic exit code.
    try { observation = JSON.parse(await readFile(join(state, 'attempt.json'), 'utf8')); } catch { return; }
    if (observation?.attemptId !== result.attemptId || observation.epoch !== result.epoch ||
        observation.phase !== result.phase) return;
  }
  if (['quota_exhausted', 'rate_limit', 'rate_limited'].includes(observation.reason)) {
    return Object.assign(new Error(observation.reason), { code: observation.reason, retryAfterMs: observation.retryAfterMs });
  }
  const reviewReason = observation.provider?.reason_code === 'provider_auth_or_billing'
    ? 'review_error:provider_auth_or_billing'
    : observation.provider?.reason_code === 'review_error:provider_auth_or_billing'
      ? observation.provider.reason_code
      : null;
  const providerReason = reviewReason ??
    (observation.reason === 'provider_auth_or_billing' || observation.reason === 'review_error:provider_auth_or_billing'
      ? observation.reason : null);
  if (providerReason) return Object.assign(new Error(providerReason), { code: providerReason });
}

// In daemon mode the accepted controller, unlike a one-shot run, stops the
// writer, resets the queue worktree and clears its WAL on done/hold. Request
// graceful retirement after one card so a hot queue cannot monopolize a slot.
async function runOneCard(cmd, argv, env, state, signal) {
  signal?.throwIfAborted(); // drain may have started during policy/worktree checks
  let observation, retiring = false;
  const exit = await new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { env, stdio: ['ignore', 'pipe', 'inherit'] });
    const retire = () => { if (!retiring) retiring = child.kill('SIGTERM'); };
    signal?.addEventListener('abort', retire, { once: true });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let result;
      try { result = JSON.parse(line); } catch { return; }
      if (observation || !['idle', 'done', 'hold'].includes(result?.phase)) return;
      observation = quotaObservation(result, state);
      retire();
    });
    child.once('error', reject);
    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', retire);
      resolve({ code, exitSignal });
    });
  });
  const limit = await observation;
  if (limit) throw limit;
  if (exit.code !== 0 && !(retiring && (exit.exitSignal === 'SIGTERM' || exit.code === 143))) {
    throw new Error(`controller_exit_${exit.code ?? exit.exitSignal}`);
  }
  return { code: exit.code, ...(exit.exitSignal ? { signal: exit.exitSignal } : {}) };
}

function projectProviders(p) {
  const pol = p.effectivePolicy ?? p.policyData;
  const review = pol.profiles?.[pol.route?.checkProfile]?.review;
  return [...new Set([pol.bb?.provider, review?.provider]
    .filter(provider => typeof provider === 'string' && PROVIDER_NAME.test(provider)))];
}

function failureProvider(p, code) {
  const pol = p.effectivePolicy ?? p.policyData;
  if (typeof code === 'string' && code.startsWith('review_error:')) {
    const provider = pol.profiles?.[pol.route?.checkProfile]?.review?.provider;
    return typeof provider === 'string' && PROVIDER_NAME.test(provider) ? provider : null;
  }
  const provider = pol.bb?.provider;
  return typeof provider === 'string' && PROVIDER_NAME.test(provider) ? provider : null;
}

async function quarantinedProvider(p, providerBreaker) {
  if (!providerBreaker) return null;
  for (const provider of projectProviders(p)) {
    if (await providerBreaker.isQuarantined(provider)) return provider;
  }
  return null;
}

async function recordProviderFailure(p, error, providerBreaker) {
  const reviewCode = error?.provider?.reason_code === 'provider_auth_or_billing' ? 'review_error:provider_auth_or_billing' : null;
  const code = reviewCode ?? [error?.code, error?.reason, error?.message, error?.provider?.reason_code]
    .find(value => ['provider_auth_or_billing', 'review_error:provider_auth_or_billing'].includes(value));
  if (!code) return;
  const provider = failureProvider(p, code);
  if (provider) await providerBreaker.recordFailure(provider, code);
}

function projectReservedDirs(p, extraReserved, handoffDir) {
  const allReserved = [...new Set([
    ...(extraReserved ?? []),
    ...(p.fleetReservedDirs ?? []),
    p.worktree,
    p.state,
    p.policyData?.handoffDir,
    handoffDir,
    p.repo_dir,
  ].filter(Boolean))];
  const contractAliases = allReserved.filter(dir => dir !== p.worktree && dir !== handoffDir);
  return { allReserved, contractAliases };
}

function assertOperatorFilesOutside(files, reservedDirs) {
  for (const file of files) {
    if (file && reservedDirs.some(dir => inside(dir, file))) fail('fleet_policy_invalid');
  }
}

async function validateReloadedPolicy(p, freshBytes, { allowLive, reservedDirs }) {
  try {
    await canonicalPolicyPath(p.policy, 'file');
    const policy = JSON.parse(freshBytes);
    if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
        policy.channel !== p.channel || policy.route?.repoId !== p.repo_id ||
        policy.route.taskId !== undefined || policy.route.worktree !== p.worktree ||
        !policy.bb?.provider || !policy.bb.model || !policy.pilot?.killSwitch) {
      fail('fleet_policy_invalid');
    }
    boardActivation(policy, { allowLive, pilotChannel: p.channel });
    await canonicalPolicyPath(policy.handoffDir, 'dir');
    if (p.policyData?.handoffDir !== undefined && policy.handoffDir !== p.policyData.handoffDir) {
      fail('fleet_policy_invalid');
    }
    const { allReserved, contractAliases } = projectReservedDirs(p, reservedDirs, policy.handoffDir);
    const contract = await validatePolicyContract(policy, {
      policyFile: p.policy,
      worktreeAliases: contractAliases,
      cli: { daemon: true, worktree: p.worktree },
      env: process.env,
    });
    const operatorFiles = [
      p.policy,
      policy.roleRoutingPath,
      policy.brief,
      policy.reviewPrompt,
      policy.reviewGate,
      ...(policy.reviewGate ? [join(dirname(policy.reviewGate), 'routes.json')] : []),
      ...Object.values(policy.reviewSkillFiles ?? {}),
    ];
    assertOperatorFilesOutside(operatorFiles, allReserved);
    const effective = contract.effectivePolicy ?? policy;
    await operatorReviewSetup(effective);
    const roleRoutingBytes = policy.roleRoutingPath !== undefined
      ? await readFile(policy.roleRoutingPath, 'utf8') : null;
    return { policy, effective, roleRoutingBytes };
  } catch {
    fail('fleet_policy_invalid');
  }
}

async function resolveEffectivePolicy(p, { allowLive, log, reservedDirs }) {
  let freshBytes;
  try {
    freshBytes = await readFile(p.policy, 'utf8');
  } catch {
    fail('fleet_policy_invalid');
  }
  if (freshBytes !== p.bytes) {
    const reloaded = await validateReloadedPolicy(p, freshBytes, { allowLive, reservedDirs });
    p.bytes = freshBytes;
    p.policyData = reloaded.policy;
    p.effectivePolicy = reloaded.effective;
    p.roleRoutingBytes = reloaded.roleRoutingBytes;
    log(`${p.repo_id}: fleet_policy_reloaded`);
    return reloaded.effective;
  }
  const current = p.policyData;
  if (current.roleRoutingPath === undefined) {
    p.effectivePolicy = current;
    return current;
  }
  try {
    await canonicalPolicyPath(current.roleRoutingPath, 'file');
    const { allReserved } = projectReservedDirs(p, reservedDirs, current.handoffDir);
    if (allReserved.some(dir => overlaps(dir, current.roleRoutingPath))) {
      fail('fleet_policy_invalid');
    }
    const freshRouting = await readFile(current.roleRoutingPath, 'utf8');
    const override = JSON.parse(freshRouting);
    const effective = applyRoleRoutingOverride(current, override);
    await operatorReviewSetup(effective);
    p.effectivePolicy = effective;
    if (p.roleRoutingBytes !== undefined && freshRouting !== p.roleRoutingBytes) {
      log(`${p.repo_id}: fleet_policy_reloaded`);
    }
    p.roleRoutingBytes = freshRouting;
    return effective;
  } catch {
    fail('fleet_policy_invalid');
  }
}

export async function launchProject(p, { allowLive = false, factory = runFactory, docsPath, signal,
  providerBreaker, reservedDirs, log = line => console.log(line) } = {}) {
  const effectivePolicy = await resolveEffectivePolicy(p, { allowLive, log, reservedDirs });
  const quarantined = await quarantinedProvider({ ...p, policyData: effectivePolicy }, providerBreaker);
  if (quarantined) throw Object.assign(new Error('provider_quarantined'), { code: 'provider_quarantined', provider: quarantined });
  if (await worktreeRepoDir(p.worktree) !== p.repo_dir) fail('fleet_worktree_mismatch');
  const { repo_id, repo_dir, herdr_space_name, worktree } = p;
  const { bb, route } = effectivePolicy;
  const owner = { repo_id, repo_dir, herdr_space_name, worktree };
  owner.herdrSpaceId = await resolveHerdrSpace({ ...owner, herdrSpaceId: route.herdrSpaceId }, { docsPath });
  return factory(['--runtime', 'hc', '--daemon', '--provider', bb.provider, '--model', bb.model,
    '--policy', p.policy, '--worktree', worktree, '--state', p.state, ...(allowLive ? ['--allow-live-pilot'] : [])], {
    env: { ...process.env, DF_HERDR_PROJECT: JSON.stringify(owner), DF_PILOT_CHANNEL: p.channel },
    run: (cmd, argv, env) => runOneCard(cmd, argv, env, p.state, signal),
  });
}

// Dispatcher seam used by main and tests. A quarantined provider is a clean
// pause (no ready claim and no launch), never a failure storm; a cross-process
// clear is visible on the next fresh health read.
export function createProviderDispatchHooks({ providerBreaker, pollProjectImpl = pollProject,
  launchProjectImpl = launchProject, launchOptions = {} } = {}) {
  if (!providerBreaker) fail('provider_breaker_required');
  return {
    async poll(p, options) {
      if (await quarantinedProvider(p, providerBreaker)) return false;
      return pollProjectImpl(p, options);
    },
    async launch(p, options) {
      try {
        const quarantined = await quarantinedProvider(p, providerBreaker);
        if (quarantined) {
          throw Object.assign(new Error('provider_quarantined'), { code: 'provider_quarantined', provider: quarantined });
        }
        return await launchProjectImpl(p, { ...launchOptions, ...options, providerBreaker });
      } catch (error) {
        await recordProviderFailure(p, error, providerBreaker);
        throw error;
      }
    },
  };
}

// One receipt per completed outer-loop pass. tick is process-local;
// checkedSlots counts eligibility checks (including active/backed-off slots),
// not HTTP requests. A failed poll still proves progress, but not health.
export function completedRounds(stateDir, checkedSlots) {
  let tick = 0, errors = 0;
  const path = join(stateDir, 'dispatcher-round.json');
  return {
    error() { errors++; },
    async run(pass, signal) {
      const { active } = await pass();
      if (signal?.aborted) return; // drain can interrupt admission mid-pass
      const receipt = { schema: 'df-dispatch-round.v1', tick: ++tick, timestamp: new Date().toISOString(),
        activeSlots: active, checkedSlots, outcome: errors ? 'degraded' : 'ok' };
      errors = 0;
      const pending = `${path}.${randomUUID()}`;
      try {
        await writeFile(pending, JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600, flush: true });
        await rename(pending, path);
      } finally { await rm(pending, { force: true }); }
      return receipt;
    },
  };
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: { config: { type: 'string' }, 'allow-live-pilot': { type: 'boolean' } } });
  const opts = { allowLive: values['allow-live-pilot'] === true };
  const fleet = await loadFleet(values.config, opts);
  const providerEventsPath = join(fleet.projects[0].state, 'provider-events.ndjson');
  const providerBreaker = createProviderCircuitBreaker({
    path: join(fleet.projects[0].state, 'provider-health.json'),
    emit: async event => writeFile(providerEventsPath, `${JSON.stringify(event)}\n`, { flag: 'a', mode: 0o600 }),
  });
  const rounds = completedRounds(fleet.projects[0].state, fleet.projects.length);
  const providerHooks = createProviderDispatchHooks({
    providerBreaker,
    launchOptions: { ...opts, reservedDirs: fleet.projects[0]?.fleetReservedDirs },
  });
  const d = createDispatcher({ ...fleet, poll: providerHooks.poll, launch: providerHooks.launch,
    onError: (p, e) => {
      rounds.error();
      console.error(`${p.repo_id}: ${e.message}`);
    } });
  const ac = new AbortController();
  let shutdown;
  const stop = () => { ac.abort(); shutdown ??= d.drain(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    while (!ac.signal.aborted) {
      await rounds.run(d.tick, ac.signal);
      await delay(fleet.intervalMs, null, { signal: ac.signal }).catch(e => { if (!ac.signal.aborted) throw e; });
    }
  } finally {
    stop();
    await shutdown;
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(e => { console.error(`factory-dispatch: ${e.message}`); process.exitCode = 2; });
}
