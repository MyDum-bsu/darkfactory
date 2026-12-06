import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileDarkfactoryConfig as compile, canonicalPolicyDigest, validatePolicyContract } from './config-compiler.mjs';
import { operatorReviewSetup } from './review-setup.mjs';

const sha = 'a'.repeat(40);
const check = { image: `sha256:${'b'.repeat(64)}`, argv: ['node', '--test'], cwd: '.', timeoutMs: 1 };
const coder = { provider: 'acp-devin', model: 'swe-2-high' };
const critic = { provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'medium' };
const arbiter = { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'high' };
const config = {
  project: { id: 'proj_x', repoId: 'sample', branch: 'feature' },
  topology: { worktree: 'wt', handoffDir: 'inbox', base: sha },
  board: { url: 'http://127.0.0.1:44200/api/board', owner: 'test', label: { key: 'queue', value: 'sample' } },
  runtime: { kind: 'hc', waitMs: 1000 }, models: { coder, critic, arbiter },
  roles: { worker: 'coder', critic: 'critic', arbiter: 'arbiter' },
  gates: { profile: 'unit', checks: [check], brief: 'ops/brief', reviewPrompt: 'ops/review', reviewGate: 'ops/gate' },
  self_heal: { memoryDir: 'ops/memory', ledgerPath: 'ops/ledger' },
};
test('policy identity excludes only slot coordinates and includes every executable input', () => {
  const policy = compile({ configObject: config, baseDir: '/slot' }).compiledPolicy;
  const routes = { routes: [{ base: sha, worktree: '/wt', check: { base: 'must stay' } }], workerPresets: { reviewer: critic } };
  const files = ['brief bytes', 'review bytes', 'gate bytes', 'skill bytes'];
  const digest = (p = policy, r = routes, f = files) => canonicalPolicyDigest({ policy: p, routes: r,
    brief: f[0], reviewPrompt: f[1], reviewGate: f[2], skills: f.slice(3) });
  const original = digest();
  const moved = structuredClone(policy);
  Object.assign(moved.route, { worktree: '/another', base: 'HEAD' });
  const relocated = structuredClone(routes);
  Object.assign(relocated.routes[0], { worktree: '/another', base: 'b'.repeat(40) });
  assert.equal(digest(Object.fromEntries(Object.entries(moved).reverse()), relocated), original);
  for (const change of [p => p.version++, p => p.route.repoId += '2', p => p.route.finish = 'deployed',
    p => p.profiles.unit.branch += '2', p => p.profiles.unit.l1Profile = 'python-node',
    p => p.profiles.unit.checks[0].argv.reverse(), p => p.profiles.unit.review.model += '2']) {
    const p = structuredClone(policy); change(p); assert.notEqual(digest(p), original);
  }
  relocated.routes[0].check.base = 'changed';
  assert.notEqual(digest(moved, relocated), original);
  for (const i of files.keys()) assert.notEqual(digest(policy, routes, files.map((f, j) => i === j ? f + '!' : f)), original);
});

const yaml = `# Isolated operator slot; flow collections use JSON syntax.
project:
  id: proj_x
  repoId: sample
  branch: feature
topology:
  worktree: wt
  handoffDir: inbox
  base: ${sha}
board:
  url: http://127.0.0.1:44200/api/board
  owner: 'test' # not a YAML tag
  label: {"key":"queue","value":"sample"}
runtime:
  kind: hc
  waitMs: 1000
models:
  coder: ${JSON.stringify(coder)}
  critic: ${JSON.stringify(critic)}
  arbiter: ${JSON.stringify(arbiter)}
roles:
  worker: coder
  critic: critic
  arbiter: arbiter
gates:
  profile: unit
  checks:
    - image: ${check.image}
      argv:
        - node
        - --test
      cwd: .
      timeoutMs: 1
  brief: ops/brief
  reviewPrompt: ops/review
  reviewGate: ops/gate
self_heal:
  memoryDir: ops/memory
  ledgerPath: ops/ledger
`;

test('golden: YAML, JSON and structured input compile to the same executable v1 policy', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'config-contract-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const path of ['wt', 'inbox', 'ops', 'ops/memory']) await mkdir(join(dir, path));
  for (const file of ['brief', 'review', 'gate', 'routes.json', 'ledger']) await writeFile(join(dir, 'ops', file), '');
  const result = compile({ yamlText: yaml, baseDir: dir });
  const expected = {
    version: 1, scope: 'isolated', channel: 'pilot', boardUrl: config.board.url, owner: 'test', label: { key: 'queue', value: 'sample' },
    workerRuntime: 'hc', waitMs: 1000, handoffDir: join(dir, 'inbox'), brief: join(dir, 'ops/brief'),
    reviewPrompt: join(dir, 'ops/review'), reviewGate: join(dir, 'ops/gate'),
    bb: { ...coder, project: 'proj_x' }, arbiter, route: { worktree: join(dir, 'wt'), base: sha,
      repoId: 'sample', policyVersion: 1, checkProfile: 'unit', finish: 'verified' },
    profiles: { unit: { branch: 'feature', review: critic, checks: [check] } },
    projectMemory: join(dir, 'ops/memory'), decisionLedger: join(dir, 'ops/ledger'),
  };
  assert.deepEqual(result.compiledPolicy, expected);
  for (const source of [{ configObject: config }, { yamlText: JSON.stringify(config) }]) {
    const again = compile({ ...source, baseDir: dir });
    assert.equal(JSON.stringify(again), JSON.stringify(result));
  }
  assert.deepEqual(result.displayOnlyKeys, []);
  assert.deepEqual(Object.keys(result.consumedBy).sort(), Object.keys(config).sort());
  assert.ok(Object.values(result.consumedBy).every(destinations => destinations.length));
  const policy = JSON.parse(JSON.stringify(result.compiledPolicy));
  assert.equal((await operatorReviewSetup(policy, { env: {} })).critic.model, critic.model);
  const plan = await validatePolicyContract(policy, { env: {} });
  assert.equal(plan.worktree, expected.route.worktree);
  assert.equal(plan.memory, expected.projectMemory);
  await assert.rejects(validatePolicyContract(policy, { worktreeAliases: [join(dir, 'ops')] }), /path_inside_worktree/);
  const neon = structuredClone(config);
  neon.roles = { worker: 'coder', critic: 'arbiter', arbiter: 'critic' };
  neon.models.arbiter.reasoningLevel = 'medium';
  neon.gates.reviewSkillFiles = { logika: 'ops/review' };
  const neonPolicy = compile({ configObject: neon, baseDir: dir }).compiledPolicy;
  assert.deepEqual((await operatorReviewSetup(neonPolicy, { env: {} })).skillPaths, [expected.reviewPrompt]);
  const alias = join(dir, 'linked-review');
  await symlink(policy.reviewPrompt, alias);
  await assert.rejects(validatePolicyContract({ ...policy, reviewPrompt: alias }), /non_canonical_or_symlink_path/);
});

test('display-only annotations cannot affect policy; empty optional sections and defaults are explicit', () => {
  const { runtime, self_heal, ...minimal } = config;
  const baseDir = '/slot';
  const { compiledPolicy } = compile({ configObject: minimal, baseDir });
  assert.equal(compiledPolicy.workerRuntime, 'hc');
  assert.ok(compiledPolicy.waitMs > 0);
  assert.equal(compiledPolicy.projectMemory, undefined);
  const decorated = compile({ baseDir, configObject: { ...minimal, self_heal: {}, notes: 'hello',
    caption: 'local test slot', 'x-display-future': { arbitrary: true } } });
  assert.deepEqual(decorated.compiledPolicy, compiledPolicy);
  assert.deepEqual(decorated.displayOnlyKeys, ['caption', 'notes', 'self_heal', 'x-display-future']);
  for (const key of decorated.displayOnlyKeys) assert.deepEqual(decorated.consumedBy[key], []);
});

test('closed operational schemas: no unknown gate, unsafe override, unpinned check, or weakened role', () => {
  const reject = (change, error) => {
    const input = structuredClone(config);
    change(input);
    assert.throws(() => compile({ configObject: input, baseDir: '/slot' }), error);
  };
  reject(c => { c.allowUnsafeSubproc = true; }, /unknown_directive/);
  reject(c => { c.security = { failOpen: true }; }, /unknown_directive/);
  reject(c => { c.gates.bypass = false; }, /gates.bypass/);
  reject(c => { c.gates.checks[0].optional = true; }, /gates.check.optional/);
  reject(c => { c.self_heal.autoApprove = true; }, /self_heal.autoApprove/);
  reject(c => { c.gates.checks = []; }, /gates.profile/);
  reject(c => { c.gates.checks[0].image = 'latest'; }, /gates.check/);
  reject(c => { c.roles.critic = 'missing'; }, /models.unused|roles.critic/);
  reject(c => { c.models.critic.model = 'gpt-6.1-terra'; }, /terra_disallowed/);
  reject(c => { c.models.critic = coder; }, /review_same_family/);
  reject(c => { c.gates.reviewGate = '/slot/link/../gate'; }, /gates.reviewGate/);
  reject(c => { c.board.url = 'http://127.0.0.1:44100/api/board'; }, /pilot_route_not_allowed/);
  for (const n of [0, -1, 1.5, null, Number.MAX_SAFE_INTEGER + 1]) reject(c => { c.runtime.waitMs = n; }, /runtime.waitMs/);
});

test('empty, ambiguous and unsupported inputs fail rather than producing defaults', () => {
  for (const input of [undefined, {}, { configObject: null }, { configObject: [] }, { configObject: {} },
    { yamlText: ' ' }, { yamlText: yaml, configObject: config }, { yamlText: yaml, baseDir: 'relative' },
    { yamlText: yaml }, { yamlText: 'project: &shared' }, { yamlText: 'project:\n   id: proj_x' }]) {
    assert.throws(() => compile(input), /config_invalid/);
  }
  for (const duplicate of ['project: x\nproject: y', '{"project":{},"pro\\u006aect":{}}']) {
    assert.throws(() => compile({ yamlText: duplicate }), /duplicate:project/);
  }
});

test('invariantPolicyDigest (v2) decouples mutable model/role routing while pinning safety and verification invariants', async () => {
  const compiler = await import('./config-compiler.mjs');
  assert.equal(typeof compiler.invariantPolicyDigest, 'function');
  assert.equal(typeof compiler.policyDigestFor, 'function');
  const policy = compile({ configObject: config, baseDir: '/slot' }).compiledPolicy;
  policy.bb.permissionMode = 'full';
  policy.tamperGate = { enabled: true };
  policy.requireCrossFamily = true;
  policy.tasteProfile = { globalTastePath: '/slot/ops/taste.md' };
  policy.derivedPaths = ['dist/'];
  policy.profiles.unit.review.skills = ['logika'];
  const routes = { routes: [{ base: sha, worktree: '/wt', gate: 'enforce' }], workerPresets: { reviewer: critic } };
  const baseInputs = (p = policy, r = routes, extra = {}) => ({
    policy: p,
    routes: r,
    brief: 'brief bytes',
    reviewPrompt: 'review bytes',
    reviewGate: 'gate bytes',
    skills: ['skill bytes'],
    ...extra,
  });

  const v1 = canonicalPolicyDigest(baseInputs());
  const v2 = compiler.invariantPolicyDigest(baseInputs());
  assert.match(v2, /^[0-9a-f]{64}$/);
  assert.notEqual(v2, v1, 'v2 digest must be domain-separated from v1');

  // Switching mutable roles, fallbacks, routing, roleRouting, workerPresets, slot coordinates, or reviewSetup leaves v2 unchanged.
  const roleSwitched = structuredClone(policy);
  roleSwitched.bb.provider = 'devin';
  roleSwitched.bb.model = 'claude-opus-5-5-high';
  roleSwitched.bb.reasoningLevel = 'high';
  roleSwitched.profiles.unit.review.provider = 'devin';
  roleSwitched.profiles.unit.review.model = 'gpt-6-2-astra-high';
  roleSwitched.profiles.unit.review.reasoningLevel = 'high';
  roleSwitched.arbiter = { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' };
  roleSwitched.route.base = 'HEAD';
  roleSwitched.route.worktree = '/other-slot';
  roleSwitched.route.critic = { provider: 'google', model: 'gemini-4-neon' };
  roleSwitched.route.arbiter = { provider: 'openai', model: 'gpt-6.2-sol' };
  roleSwitched.workerFallbacks = [{ provider: 'acp-devin', model: 'swe-2-1-high' }];
  roleSwitched.routing = { mode: 'active', allowlist: { worker: [{ provider: 'devin', model: 'claude-opus-5-5-high' }] } };
  roleSwitched.roleRouting = { worker: { provider: 'devin', model: 'claude-opus-5-5-high' } };
  roleSwitched.roleRoutingPath = '/op/roles.json';
  const routesChanged = structuredClone(routes);
  routesChanged.routes[0].base = 'b'.repeat(40);
  routesChanged.routes[0].worktree = '/other';
  routesChanged.workerPresets = { reviewer: { provider: 'devin', model: 'gpt-6-2-astra-high' } };

  assert.equal(
    compiler.invariantPolicyDigest(baseInputs(roleSwitched, routesChanged, {
      reviewSetup: { critic: roleSwitched.profiles.unit.review, arbiter: roleSwitched.arbiter },
    })),
    v2,
  );
  assert.notEqual(canonicalPolicyDigest(baseInputs(roleSwitched, routesChanged)), v1);

  // Every safety, verification, scope, or input-bytes change MUST alter v2.
  for (const mutate of [
    p => { p.scope = 'pilot'; },
    p => { p.channel = 'other'; },
    p => { p.owner = 'other'; },
    p => { p.label.value = 'other'; },
    p => { p.version = 2; },
    p => { p.route.repoId = 'other'; },
    p => { p.route.finish = 'deployed'; },
    p => { p.bb.project = 'proj_y'; },
    p => { p.bb.permissionMode = 'accept-edits'; },
    p => { p.profiles.unit.checks[0].timeoutMs = 2; },
    p => { p.profiles.unit.l1Profile = 'python-node'; },
    p => { p.profiles.unit.reviewPanel = { mode: 'panel', size: 2 }; },
    p => { p.profiles.unit.review.skills = ['logika', 'humanizer']; },
    p => { p.tamperGate = { enabled: false }; },
    p => { p.requireCrossFamily = false; },
    p => { p.tasteProfile.globalTastePath = '/slot/ops/other.md'; },
    p => { p.derivedPaths = ['build/']; },
  ]) {
    const next = structuredClone(policy);
    mutate(next);
    assert.notEqual(compiler.invariantPolicyDigest(baseInputs(next)), v2);
  }
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(policy, routes, { brief: 'changed' })), v2);
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(policy, routes, { reviewPrompt: 'changed' })), v2);
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(policy, routes, { reviewGate: 'changed' })), v2);
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(policy, routes, { skills: ['changed'] })), v2);
  const routesRuleChanged = structuredClone(routes);
  routesRuleChanged.routes[0].gate = 'warn';
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(policy, routesRuleChanged)), v2);

  // policyDigestFor version selection & validation.
  const dDefault = compiler.policyDigestFor(baseInputs());
  assert.deepEqual(dDefault, { version: 'v1', primary: v1, accepted: [v1, v2], v1, v2 });
  const dV2Num = compiler.policyDigestFor(baseInputs({ ...policy, policyDigestVersion: 2 }));
  assert.equal(dV2Num.version, 'v2');
  assert.equal(dV2Num.primary, v2);
  assert.deepEqual(dV2Num.accepted, [v2, dV2Num.v1]);
  const dV2Str = compiler.policyDigestFor(baseInputs({ ...policy, policyDigestVersion: 'v2' }));
  assert.equal(dV2Str.version, 'v2');
  assert.equal(dV2Str.primary, v2);
  const dRoutingPath = compiler.policyDigestFor(baseInputs({ ...policy, roleRoutingPath: '/op/roles.json' }));
  assert.equal(dRoutingPath.version, 'v2');
  assert.equal(dRoutingPath.primary, v2);
  const pinnedHex = 'c'.repeat(64);
  const dPinned = compiler.policyDigestFor(baseInputs({ ...policy, policyDigest: pinnedHex }));
  assert.equal(dPinned.version, 'pinned');
  assert.equal(dPinned.primary, pinnedHex);
  assert.deepEqual(dPinned.accepted, [pinnedHex]);
  for (const badVer of [0, 3, 'v3', '2', null, false, {}]) {
    assert.throws(() => compiler.policyDigestFor(baseInputs({ ...policy, policyDigestVersion: badVer })),
      /policy_digest_version_invalid/);
  }
});

test('applyRoleRoutingOverride and validatePolicyContract enforce closed override schema and path boundaries', async t => {
  const compiler = await import('./config-compiler.mjs');
  assert.equal(typeof compiler.applyRoleRoutingOverride, 'function');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'role-routing-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const p of ['wt', 'inbox', 'ops', 'ops/memory']) await mkdir(join(dir, p));
  for (const f of ['brief', 'review', 'gate', 'routes.json', 'ledger']) await writeFile(join(dir, 'ops', f), f === 'routes.json' ? '{}' : '');
  const basePolicy = compile({ configObject: config, baseDir: dir }).compiledPolicy;
  basePolicy.bb.permissionMode = 'full';
  basePolicy.profiles.unit.review.skills = ['logika'];

  const updated = compiler.applyRoleRoutingOverride(basePolicy, {
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
  });
  assert.equal(updated.bb.project, 'proj_x');
  assert.equal(updated.bb.permissionMode, 'full');
  assert.equal(updated.bb.provider, 'devin');
  assert.equal(updated.bb.model, 'claude-opus-5-5-high');
  assert.deepEqual(updated.profiles.unit.review.skills, ['logika']);
  assert.equal(updated.profiles.unit.review.model, 'gpt-6-2-astra-high');
  assert.equal(updated.arbiter.model, 'swe-2-1-high');

  // Unknown keys or invalid shapes fail closed with role_routing_invalid.
  for (const bad of [null, [], { extra: {} }, { worker: { provider: 'devin', model: 'swe-2-1-high', unknown: 1 } },
    { worker: { provider: '', model: 'swe-2-1-high' } }, { critic: null }]) {
    assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, bad), /role_routing_invalid/);
  }
  // Same-family override or unrunnable critic/arbiter is rejected.
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'claude-sonnet-5-5-high', reasoningLevel: 'high' },
  }), /review_same_family/);
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    critic: { provider: 'devin', model: 'fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium' },
  }), /route_critic_not_runnable|model_not_approved/);

  // validatePolicyContract validates policy.roleRoutingPath outside worktree/handoffDir and matches effective bb against cli.
  const routingFile = join(dir, 'ops', 'roles.json');
  await writeFile(routingFile, JSON.stringify({
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
  }));
  const withRouting = { ...basePolicy, roleRoutingPath: routingFile };
  const contract = await validatePolicyContract(withRouting, {
    cli: { provider: 'devin', model: 'claude-opus-5-5-high' },
  });
  assert.equal(contract.worktree, join(dir, 'wt'));

  // roleRoutingPath inside worktree or handoffDir or symlink is rejected.
  const inWt = join(dir, 'wt', 'roles.json');
  await writeFile(inWt, '{}');
  await assert.rejects(validatePolicyContract({ ...basePolicy, roleRoutingPath: inWt }), /path_inside_worktree/);
  const inInbox = join(dir, 'inbox', 'roles.json');
  await writeFile(inInbox, '{}');
  await assert.rejects(validatePolicyContract({ ...basePolicy, roleRoutingPath: inInbox }), /path_inside_worktree/);
  const linked = join(dir, 'ops', 'roles-link.json');
  await symlink(routingFile, linked);
  await assert.rejects(validatePolicyContract({ ...basePolicy, roleRoutingPath: linked }), /non_canonical_or_symlink_path/);

  // Edge cases: empty override {}, array routes in invariantPolicyDigest, invalid pinned policyDigest, unapproved Devin reasoningLevel.
  const emptyOverride = compiler.applyRoleRoutingOverride(basePolicy, {});
  assert.equal(emptyOverride.bb.model, basePolicy.bb.model);
  const arrDigest1 = compiler.invariantPolicyDigest({
    policy: basePolicy, brief: Buffer.from('b'), reviewPrompt: Buffer.from('p'), reviewGate: Buffer.from('g'),
    routes: [{ base: 'a'.repeat(40), worktree: '/tmp/a', gate: 'enforce' }],
  });
  const arrDigest2 = compiler.invariantPolicyDigest({
    policy: basePolicy, brief: Buffer.from('b'), reviewPrompt: Buffer.from('p'), reviewGate: Buffer.from('g'),
    routes: [{ base: 'b'.repeat(40), worktree: '/tmp/b', gate: 'enforce' }],
  });
  assert.equal(arrDigest1, arrDigest2);
  assert.throws(() => compiler.policyDigestFor({
    policy: { ...basePolicy, policyDigest: 'not-64-hex' },
    brief: Buffer.from('b'), reviewPrompt: Buffer.from('p'), reviewGate: Buffer.from('g'), routes: {},
  }), /policy_digest_invalid/);
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    critic: { provider: 'devin', model: 'gpt-6-2-astra-high', reasoningLevel: 'medium' },
  }), /review_profile_not_approved/);
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'medium' },
  }), /arbiter_profile_not_approved/);
});
