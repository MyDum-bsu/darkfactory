// Declarative config is compiled without filesystem access. The async contract
// check is deliberately separate: only the operator can validate host paths.
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import { admitsQueueLabels } from './native-board.mjs';
import { parseAllowedPaths, validateDerivedPaths } from './scope-fence.mjs';
import { inside } from './fs-safe.mjs';
import { effectiveL1ProfileId, resolveL1Profile } from './l1-profiles.mjs';
import { assertPolicyModelMatrix } from './model-registry.mjs';
import { boardActivation, createPilotSwitch } from './pilot-gate.mjs';
import { isDevinArbiter, isDevinReview, isReviewSkillList, reviewPanelPolicy } from './review-policy.mjs';
import { l2CriticSpec, runnerReviewSpec } from './review-runner.mjs';
import { isAllowedCandidateNodeModulesTarget } from './runtime.mjs';
import { assertTriadIndependent } from './worker-selector.mjs';
import { resolveWorkerRuntimeKind } from './run-transport.mjs';

function fail(code) { throw new Error(code); }
const record = v => v !== null && typeof v === 'object' &&
  [null, Object.prototype].includes(Object.getPrototypeOf(v));
const nonempty = v => typeof v === 'string' && v.trim() !== '';
const overlaps = (a, b) => inside(a, b) || inside(b, a);
const systemMounts = new Set(['/usr', '/etc/fonts', '/etc/texmf', '/var/lib/texmf', '/opt/google/chrome']);

// Preserve the established input/model tuple order; sort all other JSON keys.
// Arrays (notably the sequence of checks and selected skills) stay ordered.
const digestKeyOrder = new Map(['brief', 'reviewPrompt', 'reviewGate', 'route', 'profiles', 'provider', 'model', 'reasoningLevel']
  .map((key, rank) => [key, rank]));
function canonicalJson(value) {
  return JSON.stringify(value, (_, v) => !record(v) ? v : Object.fromEntries(Object.keys(v).sort((a, b) => {
    return (digestKeyOrder.get(a) ?? digestKeyOrder.size) - (digestKeyOrder.get(b) ?? digestKeyOrder.size) ||
      (a < b ? -1 : a > b ? 1 : 0);
  }).map(key => [key, v[key]])));
}
const digestBytes = bytes => createHash('sha256').update(bytes).digest('hex');
const ruleFields = entry => {
  if (!record(entry)) return entry;
  const { base, worktree, ...rules } = entry;
  return rules;
};

const JS_TEST_EXT = /[^/]\.[cm]?[jt]s$/;
const UNSAFE_PROOF_PATH = /[\x00-\x1f\x7f-\x9f\\*?[\]{}<>|;&`]|[^\S ]/;
const SHELL_UNSAFE = /[<>|;&$`()\\'"#!~]|[^\S \t]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const PACKAGE_TEST_GLOB = /^[\w./-]+\/\*\.test\.[cm]?[jt]s$/;

// Node CLI options that consume the immediately following argv token as their
// operand; accounted for so option values like `foo.js` are never miscounted as
// positional test paths. Long options are matched after normalizing `_` to `-`,
// matching Node's own CLI parser.
const NODE_VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-concurrency',
  '--test-timeout',
  '--test-isolation',
  '--test-global-setup',
  '--test-rerun-failures',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--experimental-test-isolation',
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
  '--conditions',
  '-C',
  '--env-file',
  '--env-file-if-exists',
  '--input-type',
  '--experimental-config-file',
  '--experimental-default-type',
  '--disable-warning',
  '--redirect-warnings',
  '--watch-path',
  '--watch-kill-signal',
  '--allow-fs-read',
  '--allow-fs-write',
  '--diagnostic-dir',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--title',
  '--dns-result-order',
  '--unhandled-rejections',
  '--trace-require-module',
  '--localstorage-file',
  '--openssl-config',
  '--icu-data-dir',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--max-http-header-size',
  '--max-old-space-size-percentage',
  '--v8-pool-size',
  '--disable-proto',
  '--inspect-port',
  '--debug-port',
  '--inspect-publish-uid',
  '--snapshot-blob',
  '--build-snapshot-config',
  '--experimental-sea-config',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--network-family-autoselection-attempt-timeout',
  '--secure-heap',
  '--secure-heap-min',
  '--use-largepages',
  '-e',
  '--eval',
  '-p',
  '--print',
  '--run',
]);

function hasSafeRelativeSegments(path) {
  return !path.startsWith('-') &&
    !path.split('/').some(s => !s || s === '.' || s === '..');
}

function isSafeProofTestPath(path) {
  return typeof path === 'string' &&
    path === path.trim() &&
    hasSafeRelativeSegments(path) &&
    !path.startsWith('~') &&
    !/^[A-Za-z]:/.test(path) &&
    !UNSAFE_PROOF_PATH.test(path) &&
    JS_TEST_EXT.test(path);
}

function hasValidProofTests(proofTests) {
  if (!Array.isArray(proofTests) || proofTests.length === 0) return false;
  for (let i = 0; i < proofTests.length; i += 1) {
    if (!Object.hasOwn(proofTests, i) || !isSafeProofTestPath(proofTests[i])) return false;
  }
  return true;
}

export function validateProofTests(proofTests) {
  if (!hasValidProofTests(proofTests)) fail('proof_tests_invalid');
  return [...proofTests];
}

function normalizeNodeFlag(token) {
  return token.startsWith('--') ? token.replaceAll('_', '-') : token;
}

function extractNodeTestPositionals(tokens) {
  const positionals = [];
  let afterDoubleDash = false;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (typeof token !== 'string') return [];
    if (!afterDoubleDash) {
      if (token === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (NODE_VALUE_FLAGS.has(normalizeNodeFlag(token))) {
        i += 1;
        continue;
      }
      if (token.startsWith('-')) continue;
    }
    positionals.push(token);
  }
  return positionals;
}

function hasExplicitNodeCheckArgv(argv) {
  if (!Array.isArray(argv) || argv[0] !== 'node' || argv[1] !== '--test') return false;
  const positionals = extractNodeTestPositionals(argv.slice(2));
  return positionals.length > 0 && positionals.every(isSafeProofTestPath);
}

function isSafePackageTestTarget(token) {
  if (isSafeProofTestPath(token)) return true;
  return PACKAGE_TEST_GLOB.test(token) && hasSafeRelativeSegments(token);
}

function hasExplicitPackageTestScript(script) {
  if (typeof script !== 'string' || !script.startsWith('node --test ') || SHELL_UNSAFE.test(script)) {
    return false;
  }
  const tail = script.slice('node --test '.length).replace(/^[ \t]+|[ \t]+$/g, '');
  if (!tail) return false;
  const positionals = extractNodeTestPositionals(tail.split(/[ \t]+/));
  return positionals.length > 0 && positionals.every(isSafePackageTestTarget);
}

/**
 * Returns true iff at least one trusted source supplies explicit Node proof
 * test paths/globs: validated profile.proofTests, explicit positional test
 * paths in a node check inside profile.checks (`node --test <files...>`),
 * or shell-safe literal test paths/globs in package.json scripts.test.
 */
export function hasExplicitNodeProofTests(input) {
  if (!record(input)) return false;
  const { profile, packageTestScript } = input;
  if (profile?.proofTests !== undefined) return hasValidProofTests(profile.proofTests);
  if (Array.isArray(profile?.checks) &&
      Array.from(profile.checks).some(r =>
        (r?.l1Profile ?? profile.l1Profile ?? 'node') === 'node' &&
        hasExplicitNodeCheckArgv(r?.argv))) {
    return true;
  }
  return hasExplicitPackageTestScript(packageTestScript);
}

function validatePolicyPaths(policy) {
  validateDerivedPaths(policy.derivedPaths);
  for (const profile of Object.values(policy.profiles ?? {})) {
    validateDerivedPaths(profile?.derivedPaths);
    if (profile?.proofTests !== undefined) validateProofTests(profile.proofTests);
  }
}

/** Card identity, not the controller's byte-exact WAL/input integrity pin. */
export function canonicalPolicyDigest({ policy, brief, reviewPrompt, reviewGate, routes, skills = [], reviewSetup }) {
  if (!record(policy) || (!record(routes) && !Array.isArray(routes))) fail('policy_inputs_invalid');
  validatePolicyPaths(policy);
  const normalizeEntries = entries => Array.isArray(entries) ? entries.map(ruleFields)
    : record(entries) ? Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, ruleFields(v)])) : entries;
  const reviewRoutes = Array.isArray(routes) ? normalizeEntries(routes)
    : { ...routes, routes: normalizeEntries(routes.routes) };
  const inputs = [canonicalJson({ ...policy, route: ruleFields(policy.route) }), brief, reviewPrompt,
    reviewGate, canonicalJson(reviewRoutes), ...skills];
  // The critic (including skill order) can be partly selected by host
  // enrollment. Bind its resolved setup when it isn't already explicit in
  // the policy. The default arbiter is determined by that critic.
  const declared = policy.profiles?.[policy.route?.checkProfile]?.review ?? {};
  if (reviewSetup && Object.keys(reviewSetup.critic).some(k => !Object.hasOwn(declared, k))) {
    inputs.push(canonicalJson({ critic: reviewSetup.critic, arbiter: reviewSetup.arbiter }));
  }
  return digestBytes(JSON.stringify(inputs.map(digestBytes)));
}

const HEX64 = /^[0-9a-f]{64}$/;
const INVARIANT_POLICY_EXCLUDED_TOP = new Set([
  'arbiter', 'workerFallbacks', 'routing', 'roleRouting', 'roleRoutingPath', 'policyDigestVersion',
]);
const INVARIANT_ROUTE_EXCLUDED = new Set(['base', 'worktree', 'critic', 'arbiter']);
const INVARIANT_MODEL_EXCLUDED = new Set(['provider', 'model', 'reasoningLevel']);
const INVARIANT_REVIEW_PANEL_EXCLUDED = new Set(['allowSameFamily', 'preferredSecondarySeats']);

function omitKeys(obj, excluded) {
  if (!record(obj)) return obj;
  return Object.fromEntries(Object.entries(obj).filter(([key]) => !excluded.has(key)));
}

function invariantProfile(profile) {
  if (!record(profile)) return profile;
  const out = { ...profile };
  if (record(out.review)) {
    const rest = omitKeys(out.review, INVARIANT_MODEL_EXCLUDED);
    if (Object.keys(rest).length === 0) delete out.review;
    else out.review = rest;
  }
  if (record(out.reviewPanel)) {
    const rest = omitKeys(out.reviewPanel, INVARIANT_REVIEW_PANEL_EXCLUDED);
    if (Object.keys(rest).length === 0) delete out.reviewPanel;
    else out.reviewPanel = rest;
  }
  return out;
}

function invariantPolicyView(policy) {
  const out = omitKeys(policy, INVARIANT_POLICY_EXCLUDED_TOP);
  if (record(out.route)) out.route = omitKeys(out.route, INVARIANT_ROUTE_EXCLUDED);
  if (record(out.bb)) out.bb = omitKeys(out.bb, INVARIANT_MODEL_EXCLUDED);
  if (record(out.profiles)) {
    out.profiles = Object.fromEntries(
      Object.entries(out.profiles).map(([name, prof]) => [name, invariantProfile(prof)]),
    );
  }
  return out;
}

function invariantRoutesView(routes) {
  const normalizeEntries = entries => Array.isArray(entries) ? entries.map(ruleFields)
    : record(entries) ? Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, ruleFields(v)])) : entries;
  if (Array.isArray(routes)) return normalizeEntries(routes);
  const { workerPresets: _ignored, ...rest } = routes;
  return Object.hasOwn(rest, 'routes') ? { ...rest, routes: normalizeEntries(rest.routes) } : rest;
}

/** Role-decoupled v2 policy digest: pins safety, verification, and scope invariants. */
export function invariantPolicyDigest({ policy, brief, reviewPrompt, reviewGate, routes, skills = [] }) {
  if (!record(policy) || (!record(routes) && !Array.isArray(routes))) fail('policy_inputs_invalid');
  validatePolicyPaths(policy);
  const inputs = [
    'df-policy-digest-v2',
    canonicalJson(invariantPolicyView(policy)),
    brief,
    reviewPrompt,
    reviewGate,
    canonicalJson(invariantRoutesView(routes)),
    ...skills,
  ];
  return digestBytes(JSON.stringify(inputs.map(digestBytes)));
}

export function normalizePolicyDigestVersion(value) {
  if (value === undefined) return null;
  if (value === 1 || value === 'v1') return 'v1';
  if (value === 2 || value === 'v2') return 'v2';
  fail('policy_digest_version_invalid');
}

export function policyDigestFor(inputs) {
  if (!record(inputs) || !record(inputs.policy)) fail('policy_inputs_invalid');
  const { policy } = inputs;
  const explicit = normalizePolicyDigestVersion(policy.policyDigestVersion);
  const v1 = canonicalPolicyDigest(inputs);
  const v2 = invariantPolicyDigest(inputs);
  if (policy.policyDigest != null) {
    if (typeof policy.policyDigest !== 'string' || !HEX64.test(policy.policyDigest)) {
      fail('policy_digest_invalid');
    }
    const primary = policy.policyDigest;
    return { version: 'pinned', primary, accepted: [primary], v1, v2 };
  }
  const useV2 = explicit === 'v2' || policy.roleRoutingPath !== undefined;
  return useV2
    ? { version: 'v2', primary: v2, accepted: [v2, v1], v1, v2 }
    : { version: 'v1', primary: v1, accepted: [v1, v2], v1, v2 };
}

function validateRoleSpec(spec) {
  if (!record(spec)) fail('role_routing_invalid');
  for (const key of Object.keys(spec)) {
    if (!['provider', 'model', 'reasoningLevel'].includes(key)) fail('role_routing_invalid');
  }
  if (!nonempty(spec.provider) || !nonempty(spec.model)) fail('role_routing_invalid');
  if (Object.hasOwn(spec, 'reasoningLevel') && !nonempty(spec.reasoningLevel)) fail('role_routing_invalid');
  return {
    provider: spec.provider,
    model: spec.model,
    ...(spec.reasoningLevel !== undefined ? { reasoningLevel: spec.reasoningLevel } : {}),
  };
}

function replaceModelFields(base, nextSpec) {
  const meta = omitKeys(base, INVARIANT_MODEL_EXCLUDED);
  return { ...meta, ...nextSpec };
}

export function applyRoleRoutingOverride(policy, override) {
  if (!record(policy) || !record(policy.bb)) fail('policy_bb_missing');
  if (!record(override)) fail('role_routing_invalid');
  for (const key of Object.keys(override)) {
    if (!['worker', 'critic', 'arbiter', 'reviewPanel'].includes(key)) fail('role_routing_invalid');
  }
  const next = { ...policy };
  if (Object.hasOwn(override, 'worker')) {
    next.bb = replaceModelFields(policy.bb, validateRoleSpec(override.worker));
  }
  const profileName = policy.route?.checkProfile;
  if (Object.hasOwn(override, 'critic') || Object.hasOwn(override, 'reviewPanel')) {
    if (!nonempty(profileName) || !record(policy.profiles) || !record(policy.profiles[profileName])) {
      fail('role_routing_invalid');
    }
    const baseProfile = policy.profiles[profileName];
    const nextProfile = { ...baseProfile };
    if (Object.hasOwn(override, 'critic')) {
      const baseReview = record(baseProfile.review) ? baseProfile.review : {};
      nextProfile.review = replaceModelFields(baseReview, validateRoleSpec(override.critic));
    }
    if (Object.hasOwn(override, 'reviewPanel')) {
      const overridePanel = override.reviewPanel;
      if (!record(overridePanel)) fail('role_routing_invalid');
      reviewPanelPolicy(overridePanel);
      const basePanel = record(baseProfile.reviewPanel) ? baseProfile.reviewPanel : {};
      const validated = reviewPanelPolicy({ ...basePanel, ...overridePanel });
      const mergedPanel = {};
      if (Object.hasOwn(basePanel, 'mode') || Object.hasOwn(overridePanel, 'mode')) mergedPanel.mode = validated.mode;
      if (Object.hasOwn(basePanel, 'size') || Object.hasOwn(overridePanel, 'size')) mergedPanel.size = validated.size;
      if (Object.hasOwn(validated, 'allowSameFamily')) mergedPanel.allowSameFamily = validated.allowSameFamily;
      if (Object.hasOwn(validated, 'preferredSecondarySeats')) mergedPanel.preferredSecondarySeats = validated.preferredSecondarySeats;
      if (Object.keys(mergedPanel).length > 0) nextProfile.reviewPanel = mergedPanel;
      else delete nextProfile.reviewPanel;
    }
    next.profiles = {
      ...policy.profiles,
      [profileName]: nextProfile,
    };
  }
  if (Object.hasOwn(override, 'arbiter')) {
    next.arbiter = validateRoleSpec(override.arbiter);
  }
  assertPolicyModelMatrix({ policy: next });
  const effectiveProfile = nonempty(profileName) ? next.profiles?.[profileName] : undefined;
  const effectiveCritic = effectiveProfile?.review;
  const allowSameFamily = effectiveProfile?.reviewPanel?.allowSameFamily === true;
  if (effectiveCritic !== undefined) {
    const normalizedCritic = l2CriticSpec(effectiveCritic);
    if (normalizedCritic === null) fail('route_critic_not_runnable');
    if (normalizedCritic.provider === 'devin' && !isDevinReview(normalizedCritic)) {
      fail('review_profile_not_approved');
    }
  }
  if (next.arbiter !== undefined) {
    const normalizedArbiter = runnerReviewSpec(next.arbiter);
    if (normalizedArbiter === null) fail('route_arbiter_not_runnable');
    if (normalizedArbiter.provider === 'devin' && !isDevinArbiter(next.arbiter)) {
      fail('arbiter_profile_not_approved');
    }
  }
  assertTriadIndependent({
    executor: next.bb,
    ...(effectiveCritic !== undefined ? { critic: effectiveCritic } : {}),
    ...(next.arbiter !== undefined ? { arbiter: next.arbiter } : {}),
  }, { allowSameFamily });
  return next;
}

export async function readRoleRoutingOverride(path) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    fail('role_routing_invalid');
  }
  if (!record(parsed)) fail('role_routing_invalid');
  return parsed;
}

// Selected skill order is significant to reviewText. Also pin bytes of the
// remaining operator bindings so changing an alternate profile's skill is drift.
export function policySkillPaths(policy, setup) {
  const files = policy.reviewSkillFiles ?? {};
  return [...setup.skillPaths, ...Object.keys(files).filter(k => !setup.skills.includes(k)).sort().map(k => files[k])];
}

// Static single-card and BB routes have separate brief contracts. For a
// native queue, reject cards the slot could never claim or hydrate.
export function assertQueueCard(policy, { channel, labels, text }) {
  if (!policy?.bb || policy.route?.taskId !== undefined || resolveWorkerRuntimeKind({ policy }) !== 'hc') return;
  const { route } = policy;
  if (!labels.allowed_paths) fail('allowed_paths_required');
  parseAllowedPaths(labels.allowed_paths);
  if (labels.spec_digest !== digestBytes(text)) fail('spec_digest_mismatch');
  if (!route || channel !== policy.channel || !admitsQueueLabels({ label: policy.label, finish: route.finish,
    repoId: route.repoId, profileId: route.checkProfile, required: route.required ?? [] }, labels)) {
    fail('card_route_mismatch');
  }
}

// Read the same ordered bytes for intake, queue labels, role changes and
// acceptance. The controller supplies its already pinned in-memory snapshot.
export async function policyFileDigests(policy, reviewSetup, read = readFile) {
  const skillPaths = policySkillPaths(policy, reviewSetup ?? { skills: [], skillPaths: [] });
  const files = [policy.brief, policy.reviewPrompt, policy.reviewGate,
    join(dirname(policy.reviewGate), 'routes.json'), ...skillPaths];
  const [brief, reviewPrompt, reviewGate, routes, ...skills] = await Promise.all(files.map(path => read(path)));
  return policyDigestFor({ policy, reviewSetup, brief, reviewPrompt, reviewGate, routes: JSON.parse(routes), skills });
}

export async function canonicalPolicyPath(path, kind, missing = 'path_missing') {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('path_not_absolute');
  if (await realpath(path).catch(() => fail(missing)) !== path) fail('non_canonical_or_symlink_path');
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) fail('non_canonical_or_symlink_path');
  if (kind === 'dir' && !stat.isDirectory()) fail('path_not_dir');
  if (kind === 'file' && !stat.isFile()) fail('path_not_file');
  return path;
}

function effectivePath(cfg, keys, flag, fallback, name) {
  let pinned;
  if (cfg === null || flag === null || flag === '') fail('path_not_absolute');
  if (typeof cfg === 'string') pinned = cfg;
  else if (cfg !== undefined) {
    if (!record(cfg)) fail('policy_invalid');
    for (const key of keys) {
      if (cfg[key] === '' || cfg[key] === null) fail('path_not_absolute');
      if (pinned === undefined) pinned = cfg[key];
    }
  }
  if (pinned === '') fail('path_not_absolute');
  if (flag !== undefined && pinned !== undefined && flag !== pinned) fail(`${name}_mismatch`);
  const resolved = flag ?? pinned ?? fallback;
  return resolved === undefined || resolved === '' ? null : resolved;
}

export const runtimeKind = cliRuntime => resolveWorkerRuntimeKind({ cliRuntime });

function selectedProfile(policy) {
  const name = policy.route?.checkProfile;
  if (!nonempty(name) || !record(policy.profiles) || !Object.hasOwn(policy.profiles, name) ||
      !record(policy.profiles[name]) || !nonempty(policy.profiles[name].branch)) fail('profile_required');
  const profile = policy.profiles[name];
  // Legacy policies may supply a single check (or an external profile), but
  // an explicit empty list with no other recipe is never an executable gate.
  if (profile.checks !== undefined && (!Array.isArray(profile.checks) ||
      (!profile.checks.length && profile.visual === undefined && profile.check === undefined))) fail('profile_required');
  return profile;
}

const recipes = p => [...(p?.checks ?? []), ...[p?.check, p?.visual].filter(v => v !== undefined)];

// An optional leaf (socket or switch) may not exist yet. Check the original
// spelling, parent and existing leaf, not merely the normalized destination.
async function optionalLeaf(path, trees) {
  if (typeof path !== 'string' || !isAbsolute(path)) fail('path_not_absolute');
  if (normalize(path) !== path || path.endsWith('/')) fail('non_canonical_or_symlink_path');
  const dir = await canonicalPolicyPath(dirname(path));
  if (trees.some(tree => overlaps(tree, dir))) fail('path_inside_worktree');
  const stat = await lstat(path).catch(e => e.code === 'ENOENT' ? null : fail('non_canonical_or_symlink_path'));
  if (stat?.isSymbolicLink()) fail('non_canonical_or_symlink_path');
  return { dir, stat };
}

async function assertPrivate(dir, reason) {
  const st = await lstat(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0) fail(reason);
}

/** Check policy and optional launch inputs before any Git or controller effects.
 * Standalone callers need no CLI state. Additional worktree aliases can only
 * extend the exclusion boundary, never replace the policy's worktree.
 */
export async function validatePolicyContract(policy, {
  env = {}, worktreeAliases = [], cli = {}, policyFile, registry,
} = {}) {
  if (!record(policy?.bb)) fail('policy_bb_missing');
  normalizePolicyDigestVersion(policy.policyDigestVersion);
  const hasRoleRouting = policy.roleRoutingPath !== undefined;
  if (!hasRoleRouting) {
    if ((cli.provider !== undefined || cli.model !== undefined) &&
        (cli.provider !== policy.bb.provider || cli.model !== policy.bb.model)) fail('cli_spec_mismatch_policy_bb');
    assertPolicyModelMatrix({ policy, cli: cli.provider === undefined ? undefined : cli, registry });
  }
  const runtime = resolveWorkerRuntimeKind({ cliRuntime: cli.runtime, policy, env });
  validatePolicyPaths(policy);
  for (const p of Object.values(policy.profiles ?? {})) {
    if (!record(p) || (p.checks !== undefined && !Array.isArray(p.checks))) fail('profile_required');
    for (const source of [p, ...recipes(p)]) resolveL1Profile({ l1Profile: source?.l1Profile });
  }
  const profile = selectedProfile(policy);
  const l1 = { cliProfile: cli['l1-profile'], profileL1: profile.l1Profile, repoId: policy.route.repoId };
  const l1Profile = effectiveL1ProfileId(l1);
  if (!nonempty(policy.route.worktree)) fail('worktree_required');
  const worktree = await canonicalPolicyPath(policy.route.worktree, 'dir', 'worktree_missing');
  if (cli.worktree !== undefined &&
      await canonicalPolicyPath(cli.worktree, 'dir', 'worktree_missing') !== worktree) fail('worktree_mismatch');
  const trees = [worktree, ...worktreeAliases];
  if (trees.some(t => !nonempty(t) || !isAbsolute(t) || normalize(t) !== t)) fail('non_canonical_or_symlink_path');
  async function outside(path, kind, guardParent = false) {
    await canonicalPolicyPath(path, kind);
    if (trees.some(t => overlaps(t, path) || (guardParent && inside(dirname(path), t)))) fail('path_inside_worktree');
    return path;
  }

  const ledger = effectivePath(policy.decisionLedger, ['path'], cli['ledger-path'],
    env.DF_DECISION_LEDGER_PATH, 'decision_ledger');
  const memory = effectivePath(policy.projectMemory, ['storeDir', 'dir', 'path'], cli['memory-dir'],
    env.DF_PROJECT_MEMORY_DIR, 'project_memory');
  const files = [];
  if (policyFile !== undefined) files.push(await outside(policyFile, 'file'));
  for (const file of [policy.brief, policy.reviewPrompt, policy.reviewGate]) {
    if (file === undefined) fail('operator_files_required');
    files.push(await outside(file, 'file'));
  }
  for (const file of Object.values(policy.reviewSkillFiles ?? {})) files.push(await outside(file, 'file'));
  files.push(await outside(join(dirname(policy.reviewGate), 'routes.json'), 'file'));
  let roleRoutingFile;
  if (hasRoleRouting) {
    roleRoutingFile = await outside(policy.roleRoutingPath, 'file');
    files.push(roleRoutingFile);
  }

  const mounts = [];
  for (const recipe of recipes(profile)) {
    effectiveL1ProfileId({ ...l1, cardL1: recipe?.l1Profile });
    for (const mount of recipe?.mounts ?? []) {
      const from = await canonicalPolicyPath(mount?.from, 'dir');
      const to = mount.to;
      if (!((to === '/deps' && basename(from) === 'site-packages') ||
          (systemMounts.has(to) && to === from) || (isAllowedCandidateNodeModulesTarget(to) &&
            !/[\u0080-\u009f]/.test(to) && basename(from) === 'node_modules'))) fail('mount_outside_allowlist');
      mounts.push(from);
    }
  }
  if (policy.abPilot !== undefined && policy.abPilot?.switch === undefined) fail('path_not_absolute');
  if (cli.daemon && cli.switch === undefined && policy.pilot?.killSwitch === undefined) fail('daemon_switch_required');
  const switches = [];
  for (const path of new Set([cli.switch, policy.pilot?.killSwitch, policy.abPilot?.switch])) {
    if (path === undefined) continue;
    const { dir, stat } = await optionalLeaf(path, trees);
    await assertPrivate(dir, 'switch_dir_not_private');
    if (stat && !stat.isFile()) fail('path_not_file');
    switches.push(dir);
  }
  if (cli['event-socket'] !== undefined) await optionalLeaf(cli['event-socket'], trees);
  if (ledger !== null) await outside(ledger, 'file', true);
  if (memory !== null) await outside(memory, 'dir', true);
  const receipts = policy.projectMemory?.trustedReceiptDir;
  if (receipts !== undefined) await outside(receipts, 'dir', true);
  const inbox = policy.questionGate?.inbox;
  if (inbox !== undefined) await outside(inbox, 'dir');
  const release = policy.release?.directory;
  if (release !== undefined) await outside(release, 'dir');
  const state = cli.state;
  if (state !== undefined) {
    await outside(state, 'dir');
    await assertPrivate(state, 'state_not_private');
  }
  if (policy.handoffDir === undefined) fail('handoff_required');
  const handoff = await outside(policy.handoffDir, 'dir');
  const separate = (path, others) => {
    if (others.some(p => p != null && overlaps(p, path))) fail('path_inside_worktree');
  };
  separate(handoff, [state, memory, receipts, inbox, release, ledger && dirname(ledger), ...files, ...switches]);
  let effectivePolicy = policy;
  if (roleRoutingFile !== undefined) {
    const override = await readRoleRoutingOverride(roleRoutingFile);
    effectivePolicy = applyRoleRoutingOverride(policy, override);
    if ((cli.provider !== undefined || cli.model !== undefined) &&
        (cli.provider !== effectivePolicy.bb.provider || cli.model !== effectivePolicy.bb.model)) {
      fail('cli_spec_mismatch_policy_bb');
    }
    assertPolicyModelMatrix({ policy: effectivePolicy, cli: cli.provider === undefined ? undefined : cli, registry });
  }
  for (const path of mounts) separate(path, [...trees, handoff]);
  if (state !== undefined) separate(state, [release, ...switches]);
  const catalog = policy.abPilot?.catalog;
  const workspace = policy.abPilot?.observerWorkspace;
  for (const path of [catalog, workspace]) {
    if (path === undefined) continue;
    await outside(path, 'dir');
    separate(path, [state, handoff]);
  }
  if (workspace !== undefined) {
    separate(workspace, [catalog]);
    if ((await readdir(workspace)).length) fail('path_not_empty');
  }
  const permitDirectory = dir => ![...trees, handoff, state].some(p => p && overlaps(p, dir));
  if (policy.abPilot !== undefined) await (await createPilotSwitch(policy.abPilot.switch, { permitDirectory }))();
  if (policy.scope === 'pilot' && policy.pilot?.enabled === true) {
    if (policy.pilot.killSwitch === undefined) fail('pilot_switch_invalid');
    const assertOpen = await createPilotSwitch(policy.pilot.killSwitch, { permitDirectory });
    if (!cli.daemon) await assertOpen();
  }
  return { worktree, l1Profile, state, ledger, memory, handoff, runtime,
    ...(roleRoutingFile !== undefined ? { roleRoutingFile, effectivePolicy } : {}) };
}

const invalid = field => fail(`config_invalid:${field}`);
const identifier = v => nonempty(v) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(v) &&
  !Object.hasOwn(Object.prototype, v) && v !== 'prototype';

// Supported YAML subset: two-space block mappings/sequences, plain/quoted
// scalars and JSON flow values. No tags, merge keys,
// anchors, implicit dates or interpolation. Reject unsupported syntax rather
// than silently giving it a different meaning. JSON documents also work.
export function parseJson(text) {
  const value = JSON.parse(text); // check grammar before scanning for duplicate keys
  const maps = [];
  for (const token of text.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
    if (token[0] === '{') maps.push(new Set());
    else if (token[0] === '}') maps.pop();
    else if (token[0].endsWith(':')) {
      const key = JSON.parse(token[0].slice(0, -1));
      if (maps.at(-1).has(key)) invalid(`duplicate:${key}`);
      maps.at(-1).add(key);
    }
  }
  return value;
}

function uncomment(value) {
  let quote;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (quote === ch) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || value[i - 1] === ' ')) return value.slice(0, i).trimEnd();
  }
  if (quote) invalid('yaml_quote');
  return value;
}

function parseConfig(text) {
  if (!nonempty(text)) invalid('document');
  const input = text.trimStart();
  if (input.startsWith('{')) return parseJson(input);
  const lines = [];
  const mapping = /^([\w.-]+):(?: +(.*)|$)/;
  for (const line of text.split(/\r?\n/)) {
    const body = uncomment(line).trimEnd();
    if (!body) continue;
    const indent = body.length - body.trimStart().length;
    if (indent % 2 || !body.startsWith(' '.repeat(indent))) invalid('yaml_indent');
    const token = body.slice(indent);
    // '- key: value' is a sequence item containing an indented mapping.
    if (token.startsWith('- ') && mapping.test(token.slice(2))) {
      lines.push({ indent, token: '-' }, { indent: indent + 2, token: token.slice(2) });
    } else lines.push({ indent, token });
  }
  let cursor = 0;
  function value(raw, indent) {
    if (!raw) return lines[cursor]?.indent > indent ? block(indent + 2) : null;
    if (/^[\[{"]/.test(raw) || /^(true|false|null|-?\d+(?:\.\d+)?)$/.test(raw)) return parseJson(raw);
    if (/^'(?:[^']|'')*'$/.test(raw)) return raw.slice(1, -1).replaceAll("''", "'");
    if (/^[\w./-]/.test(raw) && raw !== '-' && !/:\s/.test(raw)) return raw;
    invalid('yaml_scalar');
  }
  function block(indent) {
    if (indent > 128 || lines[cursor]?.indent !== indent) invalid('yaml_indent');
    const sequence = /^-(?: |$)/.test(lines[cursor].token);
    const result = sequence ? [] : Object.create(null);
    while (lines[cursor]?.indent === indent) {
      const { token } = lines[cursor++];
      if (sequence) {
        if (!/^-(?: |$)/.test(token)) invalid('yaml_sequence');
        result.push(value(token.slice(1).trimStart(), indent));
      } else {
        const match = mapping.exec(token);
        if (!match || !identifier(match[1])) invalid('yaml_mapping');
        if (Object.hasOwn(result, match[1])) invalid(`duplicate:${match[1]}`);
        result[match[1]] = value(match[2], indent);
      }
    }
    return result;
  }
  const root = block(0);
  if (cursor !== lines.length) invalid('yaml_indent');
  return root;
}

function fields(value, name, required, optional = []) {
  if (!record(value)) invalid(name);
  for (const key of Object.keys(value)) {
    if (![...required, ...optional].includes(key)) invalid(`${name}.${key}`);
  }
  for (const key of required) if (!Object.hasOwn(value, key)) invalid(`${name}.${key}`);
  return value;
}

function string(value, field) {
  if (!nonempty(value)) invalid(field);
  return value;
}

function recipe(value, profileL1) {
  fields(value, 'gates.check', ['image', 'argv', 'cwd', 'timeoutMs'], ['l1Profile']);
  if (typeof value.image !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value.image) ||
      !Array.isArray(value.argv) || !value.argv.length || !Array.from(value.argv).every(nonempty) || !nonempty(value.cwd) || isAbsolute(value.cwd) ||
      value.cwd.split('/').includes('..') || !Number.isSafeInteger(value.timeoutMs) || value.timeoutMs < 1) {
    invalid('gates.check');
  }
  effectiveL1ProfileId({ profileL1, cardL1: value.l1Profile });
  return { image: value.image, argv: [...value.argv], cwd: value.cwd, timeoutMs: value.timeoutMs,
    ...(value.l1Profile === undefined ? {} : { l1Profile: value.l1Profile }) };
}

// Operational sections below have closed schemas at every level. At the root,
// arbitrary annotations belong in metadata or x-display-*. Never guess that an
// unknown switch is safe to ignore based on its spelling or its value's type.
const displayAnnotation = key => /^(?:name|title|caption|metadata|display|notes|description|x-display-[\w-]+)$/.test(key);

// V1 describes one isolated, verified slot. There are deliberately no live
// Board, release, unsafe subprocess, or gate-skipping switches in this DSL.
// Models are named pairs; roles select names, not a second copy of each pair.
// self_heal binds optional trusted memory/decision inputs, not an authority
// to accept, retry indefinitely, or change the controller's retry policy.
export function compileDarkfactoryConfig({ yamlText, configObject, baseDir } = {}) {
  if ((yamlText === undefined) === (configObject === undefined)) invalid('one_input_required');
  const cfg = yamlText === undefined ? configObject : parseConfig(yamlText);
  if (!record(cfg)) invalid('document');
  if (baseDir !== undefined && (!nonempty(baseDir) || baseDir.includes('\0') ||
      !isAbsolute(baseDir) || resolve(baseDir) !== baseDir)) invalid('baseDir');
  const path = (value, field) => {
    string(value, field);
    if (value.includes('\0') || value.endsWith('/') || value.split('/').some(s => s === '..' || s === '.') || normalize(value) !== value) invalid(field);
    if (isAbsolute(value)) return value;
    if (!baseDir) invalid('baseDir');
    return resolve(baseDir, value);
  };
  const consumers = {
    project: ['bb.project', 'route.repoId', 'profiles'], topology: ['route', 'handoffDir'],
    board: ['boardUrl', 'owner', 'label'], runtime: [],
    models: ['bb', 'profiles', 'arbiter'], roles: ['bb', 'profiles', 'arbiter'],
    gates: ['brief', 'reviewPrompt', 'reviewGate', 'route.checkProfile', 'profiles'],
    self_heal: [], version: ['version', 'route.policyVersion'],
  };
  const consumedBy = Object.create(null);
  for (const key of Object.keys(cfg).sort()) {
    if (Object.hasOwn(consumers, key)) consumedBy[key] = [...consumers[key]];
    else {
      if (!displayAnnotation(key)) invalid(`unknown_directive:${key}`);
      consumedBy[key] = [];
    }
  }
  if (Object.hasOwn(cfg, 'version') && cfg.version !== 1) invalid('version');
  const project = fields(cfg.project, 'project', ['id', 'repoId', 'branch'], ['derivedPaths']);
  if (!/^proj_[a-z0-9]+$/.test(string(project.id, 'project.id'))) invalid('project.id');
  const topology = fields(cfg.topology, 'topology', ['worktree', 'base', 'handoffDir']);
  if (topology.base !== 'HEAD' && (typeof topology.base !== 'string' || !/^[0-9a-f]{40}$/.test(topology.base))) invalid('topology.base');
  const board = fields(cfg.board, 'board', ['url', 'owner', 'label']);
  fields(board.label, 'board.label', ['key', 'value']);
  const runtime = !Object.hasOwn(cfg, 'runtime') ? {} : fields(cfg.runtime, 'runtime', [], ['kind', 'waitMs']);
  if (runtime.kind !== undefined) consumedBy.runtime.push('workerRuntime');
  if (runtime.waitMs !== undefined) consumedBy.runtime.push('waitMs');
  const waitMs = runtime.waitMs === undefined ? 540000 : runtime.waitMs;
  if (!Number.isSafeInteger(waitMs) || waitMs < 1) invalid('runtime.waitMs');
  const roles = fields(cfg.roles, 'roles', ['worker', 'critic', 'arbiter']);
  if (!record(cfg.models)) invalid('models');
  const models = new Map();
  for (const [id, spec] of Object.entries(cfg.models)) {
    if (!identifier(id)) invalid('models.id');
    fields(spec, `models.${id}`, ['provider', 'model'], ['reasoningLevel']);
    if (!Object.values(roles).includes(id)) invalid(`models.unused:${id}`);
    models.set(id, { provider: string(spec.provider, 'provider'), model: string(spec.model, 'model'),
      ...(spec.reasoningLevel === undefined ? {} : { reasoningLevel: string(spec.reasoningLevel, 'reasoningLevel') }) });
  }
  function role(name) { return models.get(roles[name]) ?? invalid(`roles.${name}`); }
  const gates = fields(cfg.gates, 'gates', ['profile', 'checks', 'brief', 'reviewPrompt', 'reviewGate'],
    ['l1Profile', 'visual', 'reviewSkillFiles', 'reviewPanel', 'derivedPaths', 'proofTests']);
  if (!identifier(gates.profile) || !Array.isArray(gates.checks) || !gates.checks.length) invalid('gates.profile');
  resolveL1Profile({ l1Profile: gates.l1Profile });
  const compiledPolicy = {
    version: 1, scope: 'isolated', channel: 'pilot', boardUrl: string(board.url, 'board.url'),
    owner: string(board.owner, 'board.owner'), label: { key: string(board.label.key, 'label.key'), value: string(board.label.value, 'label.value') },
    workerRuntime: runtimeKind(runtime.kind), waitMs,
    handoffDir: path(topology.handoffDir, 'topology.handoffDir'),
    brief: path(gates.brief, 'gates.brief'), reviewPrompt: path(gates.reviewPrompt, 'gates.reviewPrompt'), reviewGate: path(gates.reviewGate, 'gates.reviewGate'),
    bb: { ...role('worker'), project: project.id }, arbiter: role('arbiter'),
    route: { worktree: path(topology.worktree, 'topology.worktree'), base: topology.base, repoId: string(project.repoId, 'project.repoId'),
      policyVersion: 1, checkProfile: gates.profile, finish: 'verified' },
    profiles: { [gates.profile]: { branch: string(project.branch, 'project.branch'), review: role('critic'),
      checks: Array.from(gates.checks, r => recipe(r, gates.l1Profile)),
      ...(gates.visual === undefined ? {} : { visual: recipe(gates.visual, gates.l1Profile) }),
      ...(gates.l1Profile === undefined ? {} : { l1Profile: gates.l1Profile }) } },
  };
  if (Object.hasOwn(project, 'derivedPaths')) {
    compiledPolicy.derivedPaths = validateDerivedPaths(project.derivedPaths);
    consumedBy.project.push('derivedPaths');
  }
  if (Object.hasOwn(gates, 'derivedPaths')) compiledPolicy.profiles[gates.profile].derivedPaths = validateDerivedPaths(gates.derivedPaths);
  if (gates.proofTests !== undefined) compiledPolicy.profiles[gates.profile].proofTests = validateProofTests(gates.proofTests);
  if (Object.hasOwn(gates, 'reviewPanel')) {
    const panel = fields(gates.reviewPanel, 'gates.reviewPanel', [], ['mode', 'size', 'allowSameFamily', 'preferredSecondarySeats']);
    try { compiledPolicy.profiles[gates.profile].reviewPanel = reviewPanelPolicy(panel); }
    catch { invalid('gates.reviewPanel'); }
  }
  if (Object.hasOwn(gates, 'reviewSkillFiles')) {
    if (!record(gates.reviewSkillFiles) || !isReviewSkillList(Object.keys(gates.reviewSkillFiles))) invalid('gates.reviewSkillFiles');
    compiledPolicy.reviewSkillFiles = Object.fromEntries(Object.keys(gates.reviewSkillFiles).sort()
      .map(skill => [skill, path(gates.reviewSkillFiles[skill], `gates.reviewSkillFiles.${skill}`)]));
    consumedBy.gates.push('reviewSkillFiles');
  }
  if (Object.hasOwn(cfg, 'self_heal')) {
    const heal = fields(cfg.self_heal, 'self_heal', [], ['memoryDir', 'ledgerPath']);
    for (const [key, dest] of [['memoryDir', 'projectMemory'], ['ledgerPath', 'decisionLedger']]) {
      if (Object.hasOwn(heal, key)) {
        compiledPolicy[dest] = path(heal[key], `self_heal.${key}`);
        consumedBy.self_heal.push(dest);
      }
    }
  }
  boardActivation(compiledPolicy);
  assertPolicyModelMatrix({ policy: compiledPolicy });
  assertTriadIndependent(
    { executor: compiledPolicy.bb, critic: role('critic'), arbiter: compiledPolicy.arbiter },
    { allowSameFamily: compiledPolicy.profiles[gates.profile].reviewPanel?.allowSameFamily === true },
  );
  const displayOnlyKeys = Object.keys(consumedBy).filter(key => !consumedBy[key].length).sort();
  return { compiledPolicy, consumedBy, displayOnlyKeys };
}
