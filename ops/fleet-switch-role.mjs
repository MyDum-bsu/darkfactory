// Operator CLI for role switching and v2 policy_digest upgrade:
//   node ops/fleet-switch-role.mjs --policy FILE
//     [--worker SPEC] [--critic SPEC] [--arbiter SPEC]
//     [--upgrade-v2] [--routing-file FILE] [--dry-run] [--json]
import { randomUUID } from 'node:crypto';
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  applyRoleRoutingOverride,
  canonicalPolicyPath,
  policyDigestFor,
  policySkillPaths,
  validatePolicyContract,
} from '../board_pipeline/config-compiler.mjs';
import { inside } from '../board_pipeline/fs-safe.mjs';
import { isDevinArbiter, isDevinReview } from '../board_pipeline/review-policy.mjs';
import { l2CriticSpec, runnerReviewSpec } from '../board_pipeline/review-runner.mjs';
import { operatorReviewSetup } from '../board_pipeline/review-setup.mjs';
import { syncDir } from '../board_pipeline/slot.mjs';
import { assertTriadIndependent } from '../board_pipeline/worker-selector.mjs';

const fail = code => { throw new Error(code); };
const isRecord = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = v => typeof v === 'string' && v.trim() !== '';
const overlaps = (a, b) => inside(a, b) || inside(b, a);

function defaultReasoningFor(role, spec) {
  if (role === 'worker' || spec.reasoningLevel !== undefined) return spec;
  const criticNorm = l2CriticSpec(spec);
  if (criticNorm?.provider === 'devin' && criticNorm.reasoningLevel) {
    return { provider: 'devin', model: criticNorm.model, reasoningLevel: criticNorm.reasoningLevel };
  }
  if (role === 'critic') {
    if (criticNorm?.reasoningLevel) {
      return { provider: criticNorm.provider, model: criticNorm.model, reasoningLevel: criticNorm.reasoningLevel };
    }
    if (spec.provider === 'openai' && (spec.model === 'gpt-6.2-sol' || spec.model === 'gpt-6.2-astra')) {
      return { ...spec, reasoningLevel: 'medium' };
    }
    if (spec.provider === 'zcode' && spec.model === 'glm-5.3-flash') return { ...spec, reasoningLevel: 'medium' };
    if (spec.provider === 'opencode-go' && spec.model === 'deepseek-v4.1-flash') return { ...spec, reasoningLevel: 'high' };
    return spec;
  }
  if (spec.provider === 'openai' && spec.model === 'gpt-6.2-sol') return { ...spec, reasoningLevel: 'medium' };
  if (spec.provider === 'agy' && spec.model === 'claude-opus-5.5') return { ...spec, reasoningLevel: 'medium' };
  if (spec.provider === 'google' && spec.model === 'gemini-4-neon') return { ...spec, reasoningLevel: 'high' };
  return spec;
}

export function parseRoleSpec(raw, role) {
  if (!nonempty(raw)) fail('role_spec_invalid');
  const trimmed = raw.trim();
  let spec;
  if (trimmed.startsWith('{')) {
    try { spec = JSON.parse(trimmed); } catch { fail('role_spec_invalid'); }
    if (!isRecord(spec) || Object.keys(spec).some(k => !['provider', 'model', 'reasoningLevel'].includes(k))) {
      fail('role_spec_invalid');
    }
  } else {
    const slash = trimmed.indexOf('/');
    if (slash < 1 || slash === trimmed.length - 1) fail('role_spec_invalid');
    const provider = trimmed.slice(0, slash);
    const rest = trimmed.slice(slash + 1);
    const at = rest.lastIndexOf('@');
    if (at >= 0) {
      spec = { provider, model: rest.slice(0, at), reasoningLevel: rest.slice(at + 1) };
    } else {
      spec = { provider, model: rest };
    }
  }
  if (!nonempty(spec.provider) || !nonempty(spec.model)) fail('role_spec_invalid');
  if (spec.reasoningLevel !== undefined && !nonempty(spec.reasoningLevel)) fail('role_spec_invalid');
  return defaultReasoningFor(role, spec);
}

async function canonicalTargetFile(path, forbiddenDirs) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('path_not_absolute');
  if (normalize(path) !== path || path.endsWith('/')) fail('non_canonical_or_symlink_path');
  const parent = await canonicalPolicyPath(dirname(path), 'dir');
  if (forbiddenDirs.some(dir => dir && (inside(dir, parent) || overlaps(dir, path)))) {
    fail('path_inside_worktree');
  }
  const st = await lstat(path).catch(err => (err.code === 'ENOENT' ? null : fail('non_canonical_or_symlink_path')));
  if (st) {
    if (st.isSymbolicLink()) fail('non_canonical_or_symlink_path');
    if (!st.isFile()) fail('path_not_file');
  }
  return path;
}

async function loadExistingRoutingFile(path) {
  let raw;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    fail('role_routing_invalid');
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail('role_routing_invalid');
  }
  if (!isRecord(parsed)) fail('role_routing_invalid');
  return parsed;
}

async function atomicWriteJson(path, value) {
  const pending = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(pending, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx', flush: true });
    await rename(pending, path);
    await syncDir(dirname(path));
  } finally {
    await rm(pending, { force: true });
  }
}

function roleSummary(policy, setup) {
  const pick = s => ({
    provider: s.provider,
    model: s.model,
    ...(s.reasoningLevel !== undefined ? { reasoningLevel: s.reasoningLevel } : {}),
  });
  return {
    worker: pick(policy.bb),
    critic: pick(setup.critic),
    arbiter: pick(setup.arbiter),
  };
}

async function computeDigestInfo(policy, setup) {
  const skillFiles = policySkillPaths(policy, setup);
  const routesPath = join(dirname(policy.reviewGate), 'routes.json');
  const [brief, reviewPrompt, reviewGate, routesRaw, ...skills] = await Promise.all(
    [policy.brief, policy.reviewPrompt, policy.reviewGate, routesPath, ...skillFiles].map(p => readFile(p)),
  );
  return policyDigestFor({
    policy,
    reviewSetup: setup,
    brief,
    reviewPrompt,
    reviewGate,
    routes: JSON.parse(routesRaw.toString('utf8')),
    skills,
  });
}

function updatePolicyRoles(policy, overrides, upgradeV2) {
  const next = structuredClone(policy);
  if (upgradeV2) next.policyDigestVersion = 2;
  if (overrides.worker) {
    const { provider: _p, model: _m, reasoningLevel: _r, ...bbMeta } = next.bb ?? {};
    next.bb = { ...bbMeta, ...overrides.worker };
  }
  if (overrides.critic) {
    const name = next.route?.checkProfile;
    if (!nonempty(name) || !isRecord(next.profiles?.[name])) fail('profile_required');
    const existing = isRecord(next.profiles[name].review) ? next.profiles[name].review : {};
    const { provider: _p, model: _m, reasoningLevel: _r, ...reviewMeta } = existing;
    next.profiles[name].review = { ...reviewMeta, ...overrides.critic };
  }
  if (overrides.arbiter) {
    next.arbiter = { ...overrides.arbiter };
  }
  return next;
}

function assertRunnableRoles(critic, arbiter) {
  const normCritic = l2CriticSpec(critic);
  if (normCritic === null) fail('route_critic_not_runnable');
  if (normCritic.provider === 'devin' && !isDevinReview(normCritic)) fail('review_profile_not_approved');
  const normArbiter = runnerReviewSpec(arbiter);
  if (normArbiter === null) fail('route_arbiter_not_runnable');
  if (normArbiter.provider === 'devin' && !isDevinArbiter(arbiter)) fail('arbiter_profile_not_approved');
}

export async function switchFleetRole(values, { env = process.env } = {}) {
  if (!nonempty(values?.policy)) fail('policy_required');
  const policyPath = await canonicalPolicyPath(values.policy, 'file');
  const rawPolicy = JSON.parse(await readFile(policyPath, 'utf8'));
  const upgradeV2 = values['upgrade-v2'] === true;
  const dryRun = values['dry-run'] === true;
  const overrides = {};
  for (const role of ['worker', 'critic', 'arbiter']) {
    if (values[role] !== undefined) overrides[role] = parseRoleSpec(values[role], role);
  }
  if (!Object.keys(overrides).length && !upgradeV2 && values['routing-file'] === undefined) {
    fail('no_role_change_specified');
  }

  const beforeContract = await validatePolicyContract(rawPolicy, { policyFile: policyPath, env });
  const beforeEffective = beforeContract.effectivePolicy ?? rawPolicy;
  const beforeSetup = await operatorReviewSetup(beforeEffective, { env });
  const beforeDigests = await computeDigestInfo(beforeEffective, beforeSetup);

  let targetPath = policyPath;
  let afterPolicyForWrite = null;
  let routingPayload = null;
  let afterEffective;

  const effectiveRoutingFile = values['routing-file'] ??
    (Object.keys(overrides).length > 0 ? rawPolicy.roleRoutingPath : undefined);

  if (effectiveRoutingFile !== undefined) {
    targetPath = await canonicalTargetFile(effectiveRoutingFile, [beforeContract.worktree, beforeContract.handoff]);
    const existing = await loadExistingRoutingFile(targetPath);
    routingPayload = { ...existing, ...overrides };
    const needsPolicyLink = rawPolicy.roleRoutingPath !== targetPath ||
      (upgradeV2 && rawPolicy.policyDigestVersion !== 2);
    const candidateBase = {
      ...rawPolicy,
      ...(upgradeV2 ? { policyDigestVersion: 2 } : {}),
      roleRoutingPath: targetPath,
    };
    const baseWithoutPath = { ...candidateBase };
    delete baseWithoutPath.roleRoutingPath;
    afterEffective = applyRoleRoutingOverride(baseWithoutPath, routingPayload);
    afterEffective.roleRoutingPath = targetPath;
    if (needsPolicyLink) afterPolicyForWrite = candidateBase;
    const validateTarget = { ...afterEffective };
    delete validateTarget.roleRoutingPath;
    await validatePolicyContract(validateTarget, { policyFile: policyPath, env });
  } else {
    const updated = updatePolicyRoles(rawPolicy, overrides, upgradeV2);
    const afterContract = await validatePolicyContract(updated, { policyFile: policyPath, env });
    afterEffective = afterContract.effectivePolicy ?? updated;
    afterPolicyForWrite = updated;
  }

  const afterSetup = await operatorReviewSetup(afterEffective, { env });
  assertRunnableRoles(afterSetup.critic, afterSetup.arbiter);
  const families = assertTriadIndependent({
    executor: afterEffective.bb,
    critic: afterSetup.critic,
    arbiter: afterSetup.arbiter,
  });
  const afterDigests = await computeDigestInfo(afterEffective, afterSetup);
  const beforeDigest = beforeDigests.primary;
  const afterDigest = afterDigests.primary;
  const result = {
    before: roleSummary(beforeEffective, beforeSetup),
    after: roleSummary(afterEffective, afterSetup),
    families,
    digestVersion: afterDigests.version,
    beforeDigest,
    afterDigest,
    policyDigestChanged: beforeDigest !== afterDigest,
    targetPath,
    dryRun,
  };

  if (!dryRun) {
    if (routingPayload !== null) await atomicWriteJson(targetPath, routingPayload);
    if (afterPolicyForWrite !== null) await atomicWriteJson(policyPath, afterPolicyForWrite);
  }
  return result;
}

export async function runSwitchRole(argv, deps = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      policy: { type: 'string' },
      worker: { type: 'string' },
      critic: { type: 'string' },
      arbiter: { type: 'string' },
      'upgrade-v2': { type: 'boolean' },
      'routing-file': { type: 'string' },
      'dry-run': { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });
  return switchFleetRole(values, deps);
}

function formatHumanReport(result) {
  const fmt = s => `${s.provider}/${s.model}${s.reasoningLevel ? `@${s.reasoningLevel}` : ''}`;
  return [
    `target: ${result.targetPath}${result.dryRun ? ' (dry-run)' : ''}`,
    `worker:  ${fmt(result.before.worker)} -> ${fmt(result.after.worker)} (${result.families.executor})`,
    `critic:  ${fmt(result.before.critic)} -> ${fmt(result.after.critic)} (${result.families.critic})`,
    `arbiter: ${fmt(result.before.arbiter)} -> ${fmt(result.after.arbiter)} (${result.families.arbiter})`,
    `digest (${result.digestVersion}): ${result.beforeDigest} -> ${result.afterDigest} (changed=${result.policyDigestChanged})`,
    '',
  ].join('\n');
}

async function cli(argv) {
  try {
    const result = await runSwitchRole(argv);
    process.stdout.write(argv.includes('--json') ? `${JSON.stringify(result, null, 2)}\n` : formatHumanReport(result));
  } catch (error) {
    process.stderr.write(`fleet-switch-role: ${error.message}\n`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await cli(process.argv.slice(2));
}
