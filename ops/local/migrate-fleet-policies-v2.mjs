#!/usr/bin/env node
// Offline cutover. No Board, agent or service operations. The same nine
// controller locks exclude writers for the entire install or restore.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { canonicalPolicyPath, parseJson, policyFileDigests, validatePolicyContract } from '../../board_pipeline/config-compiler.mjs';
import { inside } from '../../board_pipeline/fs-safe.mjs';
import { retiredModelViolation } from '../../board_pipeline/model-retirement.mjs';
import { planHcPanel } from '../../board_pipeline/review-panel.mjs';
import { operatorReviewSetup } from '../../board_pipeline/review-setup.mjs';
import { kernelLock, syncDir } from '../../board_pipeline/slot.mjs';
import { attemptStatus } from '../policy-migrate.mjs';
import { fleetReservedPaths, matchesRegistration, parseFleetRegistration } from '../fleet-registration.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const fail = code => { throw new Error(code); };
const optional = path => lstat(path).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e));
const count = 9;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const migrationFile = '.df-v2-rollback.json';

async function checked(path, type) {
  await canonicalPolicyPath(path, type);
  const st = await lstat(path);
  if (st.uid !== process.getuid() || (st.mode & 0o022) || (type === 'file' && (st.nlink !== 1 || st.size > 16 * 1024 * 1024))) {
    fail('migration_unsafe_file');
  }
  return path;
}

async function read(path) {
  return readFile(await checked(path, 'file'), 'utf8');
}

async function discover(root, stateRoot) {
  const slots = [];
  for (const name of (await readdir(root)).sort()) {
    if (!idPattern.test(name)) continue;
    const dir = join(root, name);
    const stat = await lstat(dir);
    if (stat.isSymbolicLink()) fail('migration_symlink');
    if (!stat.isDirectory()) continue;
    const files = [];
    for (const filename of [join(dir, 'policy.json'), join(dir, 'operator', 'policy.json')]) {
      if (await optional(filename)) files.push(filename);
    }
    if (!files.length) continue;
    if (files.length !== 1) fail('migration_ambiguous_policy');
    const state = stateRoot ? join(stateRoot, 'daemon-state-fleet-' + name) : join(dir, 'state');
    slots.push({ id: name, policy: files[0], state });
  }
  return slots;
}

async function inventory({ root, manifest, stateRoot, fleetConfig }) {
  await checked(root, 'dir');
  const layouts = [manifest, stateRoot, fleetConfig].filter(x => x !== undefined);
  if (layouts.length > 1 || layouts.some(x => typeof x !== 'string' || !isAbsolute(x))) fail('migration_conflicting_layout');
  const registration = fleetConfig && await read(fleetConfig);
  const projects = fleetConfig && parseFleetRegistration(registration).projects;
  const list = projects ? projects.map(p => ({ id: p.repo_id, policy: p.policy, state: p.state }))
    : manifest ? parseJson(await read(manifest)) : await discover(root, stateRoot);
  if (!Array.isArray(list) || list.length !== count) fail('migration_requires_nine_slots');
  for (const s of list) {
    if (typeof s?.id !== 'string' || !idPattern.test(s.id) || !isAbsolute(s.policy ?? '') ||
        !inside(root, s.policy) || basename(s.policy) !== 'policy.json') fail('migration_invalid_slot');
    await checked(dirname(s.policy), 'dir');
    await checked(s.policy, 'file');
    await checked(s.state, 'dir');
  }
  for (const key of ['id', 'policy', 'state']) {
    if (new Set(list.map(s => s[key])).size !== count) fail('migration_duplicate_slot');
  }
  const slots = list.map(({ id, policy, state }) => ({ id, policy, state }))
    .sort((a, b) => a.id < b.id ? -1 : 1);
  if (projects) {
    const enrolled = [];
    for (const p of projects) {
      const policyData = parseJson(await read(p.policy));
      if (!matchesRegistration(p, policyData)) fail('migration_registration_mismatch');
      for (const d of [p.repo_dir, p.worktree, policyData.handoffDir]) await canonicalPolicyPath(d, 'dir');
      if (policyData.roleRoutingPath !== undefined) await canonicalPolicyPath(policyData.roleRoutingPath, 'file');
      enrolled.push({ ...p, policyData });
    }
    fleetReservedPaths(fleetConfig, enrolled);
  }
  // Re-read under the slot locks and after installation. A changed registration
  // could otherwise move a controller onto a different state lock.
  return { slots, enrollment: fleetConfig ? hash(registration) : null };
}

// Change identity fields only. Never rewrite commands, free text, paths,
// historical notes, provider, effort or model-like substrings in other IDs.
function upgrade(source) {
  let replacements = 0;
  function visit(node, key) {
    if (Array.isArray(node)) return node.map(v => visit(v, key));
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, visit(v, k)]));
    if (typeof node !== 'string' || !['model', 'worker', 'critic', 'arbiter', 'workerFallbacks', 'executor'].includes(key)) return node;
    const next = node.replace(/^((?:pi\/)?(?:openai\/)?)gpt-6[.]2-astra$/, '$1gpt-6.3-astra')
      .replace(/^((?:(?:acp-)?devin\/)?(?:fusion-)?)gpt-6[.-]2-astra-(medium|high|xhigh)(-sidekick-swe-2(?:-1)?-medium)?$/,
        '$1gpt-6-3-astra-$2$3');
    if (retiredModelViolation(next)) fail('migration_retired_model_needs_policy_decision');
    if (node !== next) replacements++;
    return next;
  }
  const policy = visit(source);
  // A literal override would hide the new computed fingerprint indefinitely.
  delete policy.policyDigest;
  policy.policyDigestVersion = 2;
  return { policy, replacements };
}

async function plan(slot, env) {
  const original = await read(slot.policy);
  const previous = parseJson(original);
  const { policy, replacements } = upgrade(previous);
  const { effectivePolicy = policy } = await validatePolicyContract(policy, {
    // Match daemon preflight for a registered switch. Validate the
    // private binding without requiring open admission during cutover.
    policyFile: slot.policy, cli: { state: slot.state, daemon: policy.pilot?.killSwitch !== undefined }, env,
  });
  const setup = await operatorReviewSetup(effectivePolicy, { env });
  const profile = effectivePolicy.profiles[effectivePolicy.route.checkProfile];
  planHcPanel({ executor: effectivePolicy.bb, primary: setup.critic, arbiter: setup.arbiter,
    policy: profile.reviewPanel, experiment: Boolean(effectivePolicy.abPilot) });
  const after = await policyFileDigests(effectivePolicy, setup);
  if (after.version !== 'v2') fail('migration_digest_not_computed');
  // The old executable may already be retired. Only fingerprint its data.
  // The invariant v2 view excludes role overrides. A v1 digest may also
  // incorporate an inferred field from the resolved review setup.
  const oldReview = previous.profiles[previous.route.checkProfile].review;
  const oldSetup = { ...setup, critic: { ...setup.critic, ...(oldReview?.model ? { model: oldReview.model } : {}) },
    arbiter: previous.arbiter ?? setup.arbiter };
  const before = await policyFileDigests(previous, oldSetup);
  const candidate = replacements || previous.policyDigestVersion !== 2 || Object.hasOwn(previous, 'policyDigest')
    ? JSON.stringify(policy, null, 2) + '\n' : original;
  const result = { id: slot.id, replacements, changed: candidate !== original,
    removedOverride: before.version === 'pinned', beforeDigest: before.primary, afterDigest: after.primary,
    digestVersion: after.version, beforeSha256: hash(original), afterSha256: hash(candidate) };
  return { slot, original, candidate, result };
}

async function atomic(path, bytes) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, bytes, { flag: 'wx', flush: true, mode: 0o600 });
    await rename(tmp, path);
    await syncDir(dirname(path));
  } finally {
    await unlink(tmp).catch(e => { if (e.code !== 'ENOENT') throw e; });
  }
}

async function idle(slots) {
  for (const { state } of slots) {
    const wal = join(state, 'attempt.json');
    if (await optional(wal)) await checked(wal, 'file');
    if ((await attemptStatus(state)).active) fail('migration_slot_active');
  }
}

async function restore(slots, backup, binding) {
  const saved = parseJson(await read(backup));
  if (saved.version !== 1 || saved.slots?.length !== count || saved.binding !== binding) fail('migration_backup_invalid');
  const pending = [];
  for (const [i, slot] of slots.entries()) {
    const item = saved.slots[i];
    if (item?.slot?.id !== slot.id || item.slot.policy !== slot.policy || item.slot.state !== slot.state ||
        hash(item.original) !== item.beforeSha256) fail('migration_backup_invalid');
    const current = hash(await read(slot.policy));
    if (current === item.beforeSha256) continue;
    if (current !== item.afterSha256) fail('migration_rollback_drift');
    pending.push(item);
  }
  for (const item of pending.reverse()) {
    if (hash(await read(item.slot.policy)) !== item.afterSha256) fail('migration_rollback_drift');
    await atomic(item.slot.policy, item.original);
  }
  await unlink(backup);
  await syncDir(dirname(backup));
  return { mode: 'rollback', restored: pending.length };
}

export async function migrateFleet(options, { env = process.env, install = atomic } = {}) {
  const { root, apply, rollback, expect } = options;
  if (!isAbsolute(root ?? '')) fail('migration_absolute_root_required');
  if (rollback && !apply) fail('migration_rollback_requires_apply');
  const { slots, enrollment } = await inventory(options);
  const registry = options.registry ?? join(env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'darkfactory-lab', 'slots');
  if (typeof registry !== 'string' || !isAbsolute(registry)) fail('migration_registry_not_absolute');
  const binding = hash(JSON.stringify({ registry, enrollment }));
  const verifyInventory = async () => {
    const current = await inventory(options);
    if (current.enrollment !== enrollment || JSON.stringify(current.slots) !== JSON.stringify(slots)) {
      fail('migration_inventory_changed');
    }
  };
  const backup = join(root, migrationFile);
  const releases = [];
  try {
    if (apply) {
      await checked(registry, 'dir');
      if ((await lstat(registry)).mode & 0o077) fail('migration_registry_not_private');
      releases.push(await kernelLock(root));
      for (const { state } of slots) releases.push(await kernelLock(join(registry, 'state-' + hash(state) + '.lock')));
    }
    if (apply) await verifyInventory();
    await idle(slots);
    if (rollback) return await restore(slots, backup, binding);
    const plans = [];
    for (const slot of slots) plans.push(await plan(slot, env));
    const results = plans.map(p => p.result);
    const digest = hash(JSON.stringify({ slots, results, binding }));
    if (expect !== undefined && digest !== expect) fail('migration_plan_changed');
    const changes = plans.filter(p => p.result.changed);
    const report = { mode: apply ? 'apply' : 'dry-run', planSha256: digest, changed: changes.length, slots: results };
    if (!apply || !changes.length) return report;
    await verifyInventory();
    if (await optional(backup)) fail('migration_rollback_pending');
    await atomic(backup, JSON.stringify({ version: 1, binding, slots: plans.map(({ slot, original, result }) =>
      ({ slot, original, beforeSha256: result.beforeSha256, afterSha256: result.afterSha256 })) }));
    try {
      for (const { slot, original, candidate } of changes) {
        if (await read(slot.policy) !== original) fail('migration_source_drift');
        await install(slot.policy, candidate);
      }
      await verifyInventory();
      for (const { slot, result } of plans) {
        const verified = await plan(slot, env);
        if (verified.result.beforeSha256 !== result.afterSha256 || verified.result.changed ||
            verified.result.afterDigest !== result.afterDigest) fail('migration_verification_failed');
      }
    } catch (error) {
      await restore(slots, backup, binding);
      throw error;
    }
    return report;
  } finally {
    for (const release of releases.reverse()) await release();
  }
}

export function runMigration(argv) {
  const { values } = parseArgs({ args: argv, options: {
    root: { type: 'string' }, manifest: { type: 'string' }, 'state-root': { type: 'string' },
    registry: { type: 'string' }, 'fleet-config': { type: 'string' }, 'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
    expect: { type: 'string' }, rollback: { type: 'boolean' },
  } });
  if (values['dry-run'] && values.apply) fail('migration_conflicting_modes');
  return migrateFleet({ ...values, stateRoot: values['state-root'], fleetConfig: values['fleet-config'] });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await runMigration(process.argv.slice(2)), null, 2)); }
  catch (error) {
    console.error(/^migration_[a-z_]+$/.test(error.message) ? error.message : 'migration_preflight_or_install_failed');
    process.exitCode = 2;
  }
}
