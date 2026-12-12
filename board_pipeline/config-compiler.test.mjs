import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileDarkfactoryConfig as compile, canonicalPolicyDigest, validatePolicyContract } from './config-compiler.mjs';
import { nodeTestArgv } from './crap-gate.mjs';
import { approvedTests } from './mandatory-proof.mjs';
import { operatorReviewSetup } from './review-setup.mjs';

const sha = 'a'.repeat(40);
const check = { image: `sha256:${'b'.repeat(64)}`, argv: ['node', '--test'], cwd: '.', timeoutMs: 1 };
const coder = { provider: 'acp-devin', model: 'swe-2-high' };
const critic = { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' };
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
  neon.models.critic = { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' };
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
  roleSwitched.profiles.unit.review.model = 'gpt-6-3-astra-high';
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
  routesChanged.workerPresets = { reviewer: { provider: 'devin', model: 'gpt-6-3-astra-high' } };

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
    critic: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
  });
  assert.equal(updated.bb.project, 'proj_x');
  assert.equal(updated.bb.permissionMode, 'full');
  assert.equal(updated.bb.provider, 'devin');
  assert.equal(updated.bb.model, 'claude-opus-5-5-high');
  assert.deepEqual(updated.profiles.unit.review.skills, ['logika']);
  assert.equal(updated.profiles.unit.review.model, 'gpt-6-3-astra-high');
  assert.equal(updated.arbiter.model, 'swe-2-1-high');

  // Unknown keys or invalid shapes fail closed with role_routing_invalid.
  for (const bad of [null, [], { extra: {} }, { worker: { provider: 'devin', model: 'swe-2-1-high', unknown: 1 } },
    { worker: { provider: '', model: 'swe-2-1-high' } }, { critic: null }]) {
    assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, bad), /role_routing_invalid/);
  }
  // Same-family override or unrunnable critic/arbiter is rejected.
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'claude-opus-5-5-medium', reasoningLevel: 'medium' },
  }), /review_same_family/);
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    critic: { provider: 'devin', model: 'fusion-gpt-6-3-astra-high-sidekick-swe-2-1-medium' },
  }), /route_critic_not_runnable|model_not_approved/);

  // validatePolicyContract validates policy.roleRoutingPath outside worktree/handoffDir and matches effective bb against cli.
  const routingFile = join(dir, 'ops', 'roles.json');
  await writeFile(routingFile, JSON.stringify({
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' },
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
    critic: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'medium' },
  }), /review_profile_not_approved/);
  assert.throws(() => compiler.applyRoleRoutingOverride(basePolicy, {
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'medium' },
  }), /arbiter_profile_not_approved/);
});

test('proofTests compiles, pins digests, and rejects invalid entries fail-closed with proof_tests_invalid', async t => {
  const compiler = await import('./config-compiler.mjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'proof-tests-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const p of ['wt', 'inbox', 'ops', 'ops/memory']) await mkdir(join(dir, p));
  for (const f of ['brief', 'review', 'gate', 'routes.json', 'ledger']) await writeFile(join(dir, 'ops', f), f === 'routes.json' ? '{}' : '');

  const validTests = [
    'board_pipeline/config-compiler.test.mjs',
    'ops/factory-enqueue.test.mjs',
    'src/compat.cjs',
    'test/basic.js',
  ];
  const withProof = structuredClone(config);
  withProof.gates.proofTests = [...validTests];
  const compiled = compile({ configObject: withProof, baseDir: dir }).compiledPolicy;
  assert.deepEqual(compiled.profiles.unit.proofTests, validTests);
  // Oracle invariant: every compiled JS proofTests list must be accepted by nodeTestArgv.
  assert.doesNotThrow(() => nodeTestArgv(compiled.profiles.unit.proofTests));
  // Defensive copy: mutating input must not mutate compiledPolicy.
  withProof.gates.proofTests.push('mutated.test.mjs');
  assert.deepEqual(compiled.profiles.unit.proofTests, validTests);

  // Native Node 24 TypeScript test extensions (.ts/.mts/.cts) compile and validate cleanly.
  const validTsTests = [
    'scripts/mcp/superbot-tools.test.ts',
    'src/unit.test.mts',
    'src/compat.test.cts',
    'src/spec.ts',
    'src/mod.mts',
    'src/cjs.cts',
  ];
  assert.deepEqual(compiler.validateProofTests(validTsTests), validTsTests);
  const withTsProof = structuredClone(config);
  withTsProof.gates.proofTests = [...validTsTests];
  const compiledTs = compile({ configObject: withTsProof, baseDir: dir }).compiledPolicy;
  assert.deepEqual(compiledTs.profiles.unit.proofTests, validTsTests);
  await validatePolicyContract(compiledTs, { env: {} });
  withTsProof.gates.proofTests.push('mutated.test.ts');
  assert.deepEqual(compiledTs.profiles.unit.proofTests, validTsTests);

  // YAML block sequence compiles identically.
  const yamlWithProof = `${yaml.replace('  brief: ops/brief', `  proofTests:\n    - board_pipeline/config-compiler.test.mjs\n    - src/unit.test.js\n  brief: ops/brief`)}`;
  const fromYaml = compile({ yamlText: yamlWithProof, baseDir: dir }).compiledPolicy;
  assert.deepEqual(fromYaml.profiles.unit.proofTests, ['board_pipeline/config-compiler.test.mjs', 'src/unit.test.js']);
  assert.doesNotThrow(() => nodeTestArgv(fromYaml.profiles.unit.proofTests));
  await validatePolicyContract(fromYaml, { env: {} });

  // Changing proofTests alters both v1 and v2 digests.
  const baseInputs = p => ({
    policy: p,
    routes: { routes: [{ base: sha, worktree: '/wt' }] },
    brief: 'b',
    reviewPrompt: 'p',
    reviewGate: 'g',
    skills: [],
  });
  const altered = structuredClone(fromYaml);
  altered.profiles.unit.proofTests = ['board_pipeline/config-compiler.test.mjs'];
  assert.notEqual(canonicalPolicyDigest(baseInputs(fromYaml)), canonicalPolicyDigest(baseInputs(altered)));
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(fromYaml)), compiler.invariantPolicyDigest(baseInputs(altered)));

  // Reject empty, non-array, traversal, absolute, flags, globs, control chars, and non-JS/TS fail-closed.
  const sparse = [];
  sparse[1] = 'a.test.mjs';
  const badValues = [
    [],
    null,
    'a.test.mjs',
    {},
    42,
    sparse,
    [''],
    ['   '],
    [' a.test.mjs'],
    ['a.test.mjs '],
    ['../evil.test.mjs'],
    ['a/../b.test.mjs'],
    ['./a.test.mjs'],
    ['a/./b.test.mjs'],
    ['/abs/a.test.mjs'],
    ['C:/a.test.mjs'],
    ['~/a.test.mjs'],
    ['--test-name-pattern'],
    ['-r'],
    ['-a.test.mjs'],
    ['a/*.test.mjs'],
    ['a/?.test.mjs'],
    ['a/[0].test.mjs'],
    ['a/{b}.test.mjs'],
    ['a\\b.test.mjs'],
    ['>out.js'],
    ['<in.js'],
    ['a;b.test.mjs'],
    ['a//b.test.mjs'],
    ['a/'],
    ['src/unit.test.tsx'],
    ['src/unit.test.jsx'],
    ['../foo.test.ts'],
    ['a/../foo.test.ts'],
    ['./foo.test.ts'],
    ['/abs/foo.test.ts'],
    ['-e'],
    ['-foo.test.ts'],
    ['foo;bar.test.ts'],
    ['tests/*.test.ts'],
    ['a.py'],
    ['README.md'],
    ['test'],
    ['.js'],
    ['.ts'],
    ['.mts'],
    ['.cts'],
    ['dir/.mjs'],
    ['dir/.ts'],
    ['dir/.mts'],
    ['dir/.cts'],
    ['a\x00.test.mjs'],
    ['a\nb.test.mjs'],
    ['a\x7f.test.mjs'],
    ['a\x85b.test.mjs'],
    ['a\u00a0b.test.mjs'],
    ['a.test.mjs', '../bad.test.mjs'],
  ];
  for (const bad of badValues) {
    assert.throws(() => compiler.validateProofTests(bad), /proof_tests_invalid/, JSON.stringify(bad));
    const input = structuredClone(config);
    input.gates.proofTests = bad;
    assert.throws(() => compile({ configObject: input, baseDir: dir }), /proof_tests_invalid/, JSON.stringify(bad));
    const policyBad = structuredClone(fromYaml);
    policyBad.profiles.unit.proofTests = bad;
    await assert.rejects(validatePolicyContract(policyBad, { env: {} }), /proof_tests_invalid/, JSON.stringify(bad));
    assert.throws(() => canonicalPolicyDigest(baseInputs(policyBad)), /proof_tests_invalid/, JSON.stringify(bad));
    assert.throws(() => compiler.invariantPolicyDigest(baseInputs(policyBad)), /proof_tests_invalid/, JSON.stringify(bad));
  }
  for (const badYaml of ['proofTests: []', 'proofTests:']) {
    const doc = yaml.replace('  brief: ops/brief', `  ${badYaml}\n  brief: ops/brief`);
    assert.throws(() => compile({ yamlText: doc, baseDir: dir }), /proof_tests_invalid/, badYaml);
  }
});

test('hasExplicitNodeProofTests validates proofTests, check option arity, and shell-safe packageTestScript', async () => {
  const compiler = await import('./config-compiler.mjs');
  assert.equal(typeof compiler.hasExplicitNodeProofTests, 'function');
  const has = compiler.hasExplicitNodeProofTests;

  // Null/undefined/empty edge cases fail closed without throwing.
  for (const empty of [undefined, null, {}, { profile: null, packageTestScript: null }, { profile: {} }]) {
    assert.equal(has(empty), false, JSON.stringify(empty));
  }

  // (a) Valid profile.proofTests returns true; invalid profile.proofTests fails closed without falling back.
  assert.equal(has({ profile: { proofTests: ['a.test.mjs'] } }), true);
  assert.equal(has({ profile: { proofTests: ['src/a.test.js', 'src/b.cjs'] } }), true);
  assert.equal(has({ profile: { proofTests: ['scripts/mcp/superbot-tools.test.ts'] } }), true);
  assert.equal(has({ profile: { proofTests: ['src/unit.test.mts', 'src/compat.test.cts'] } }), true);
  for (const badProof of [
    [], null, ['../evil.test.mjs'], ['../foo.test.ts'], ['--flag'], ['-e'],
    ['tests/*.test.mjs'], ['tests/*.test.ts'], ['foo;bar.test.ts'], ['.ts'],
    ['src/unit.test.tsx'], ['a.py'],
  ]) {
    assert.equal(
      has({
        profile: { proofTests: badProof, checks: [{ argv: ['node', '--test', 'ok.test.mjs'] }] },
        packageTestScript: 'node --test ok.test.mjs',
      }),
      false,
      `invalid proofTests must not bypass via fallback: ${JSON.stringify(badProof)}`,
    );
  }

  // (b) profile.checks option-arity regressions: value-taking flags must consume their operand.
  const optionArityCases = [
    ['node', '--test'],
    ['node', '--test', '--test-name-pattern', 'foo.js'],
    ['node', '--test', '--test_name_pattern', 'foo.js'],
    ['node', '--test', '--test_name-pattern', 'foo.js'],
    ['node', '--test', '--test-skip-pattern', 'skip.js'],
    ['node', '--test', '--test-reporter', 'spec.js'],
    ['node', '--test', '--test_reporter', 'spec.js'],
    ['node', '--test', '--test-reporter-destination', 'out.js'],
    ['node', '--test', '--test_reporter_destination', 'out.js'],
    ['node', '--test', '--test-shard', '1/2'],
    ['node', '--test', '--test-concurrency', '4'],
    ['node', '--test', '--test-timeout', '5000'],
    ['node', '--test', '--import', 'preload.js'],
    ['node', '--test', '--require', 'preload.cjs'],
    ['node', '--test', '-r', 'preload.cjs'],
    ['node', '--test', '--loader', 'loader.mjs'],
    ['node', '--test', '--conditions', 'dev.js'],
    ['node', '--test', '-C', 'dev.js'],
    ['node', '--test', '--env-file', 'env.js'],
    ['node', '--test', '--env_file', 'env.js'],
    ['node', '--test', '--test-name-pattern=foo.js'],
    ['node', '--test', '--test_name_pattern=foo.js'],
    ['node', '--test', '--test-only'],
    ['node', '--test', '--test-name-pattern'],
    ['node', '--test', '--'],
    ['node', '--test', '--', '--test-name-pattern', 'foo.js'],
    ['node', '--test', '--', '--test-only', 'a.test.mjs'],
    ['node', '--test', 42, 'a.test.mjs'],
    ['node', '--test', '--test-name-pattern', 'foo.ts'],
    ['node', '--test', '--import', 'preload.ts'],
    ['node', '--test', 'src/unit.test.tsx'],
    ['node', '--test', '../foo.test.ts'],
    ['node', '--test', '-e'],
    ['node', '--test', 'foo;bar.test.ts'],
    ['node', '--test', '.ts'],
    ['node', '--test', 'tests/*.test.mjs'],
    ['node', '--test', 'tests/*.test.ts'],
    ['node', '--test', '>out.js'],
    ['node', '--test', '<in.js'],
    ['node', '--test', '../evil.test.mjs'],
    ['node', '--test', '/abs/a.test.mjs'],
    ['node', '--test', 'tests/'],
    ['node', '--test', 'a.test.mjs', '../evil.test.mjs'],
    ['npm', 'test'],
    ['node', 'scripts/run.mjs'],
  ];
  for (const argv of optionArityCases) {
    assert.equal(has({ profile: { checks: [{ argv }] } }), false, JSON.stringify(argv));
  }
  // Non-node check recipes (recipe-level or inherited from profile) do not count.
  assert.equal(has({ profile: { checks: [{ l1Profile: 'python-node', argv: ['node', '--test', 'a.test.mjs'] }] } }), false);
  assert.equal(has({ profile: { l1Profile: 'python-node', checks: [{ argv: ['node', '--test', 'a.test.mjs'] }] } }), false);

  // Valid explicit check recipes.
  const validArgvCases = [
    ['node', '--test', 'a.test.mjs'],
    ['node', '--test', 'board_pipeline/config-compiler.test.mjs', 'ops/factory-enqueue.test.mjs'],
    ['node', '--test', '--test-name-pattern', 'foo.js', 'bar.test.mjs'],
    ['node', '--test', '--test_name_pattern', 'foo.js', 'bar.test.mjs'],
    ['node', '--test', '--test-name-pattern=foo', 'bar.test.js'],
    ['node', '--test', '-r', 'setup.cjs', '--test-reporter', 'spec', 'tests/unit.test.mjs'],
    ['node', '--test', '--test-only', 'a.test.mjs'],
    ['node', '--test', '--', 'a.test.mjs'],
    ['node', '--test', 'scripts/mcp/superbot-tools.test.ts'],
    ['node', '--test', 'src/unit.test.mts', 'src/compat.test.cts'],
    ['node', '--test', '--test-name-pattern', 'foo.ts', 'scripts/mcp/superbot-tools.test.ts'],
    ['node', '--test', '--', 'src/unit.test.ts'],
  ];
  for (const argv of validArgvCases) {
    assert.equal(has({ profile: { checks: [{ argv }] } }), true, JSON.stringify(argv));
    // Repeated invocation is deterministic.
    assert.equal(has({ profile: { checks: [{ argv }] } }), true, `repeat ${JSON.stringify(argv)}`);
  }
  // Any node check inside profile.checks may supply the explicit positional test path, even after non-test checks.
  assert.equal(
    has({ profile: { checks: [{ argv: ['npm', 'run', 'lint'] }, { l1Profile: 'node', argv: ['node', '--test', 'a.test.mjs'] }] } }),
    true,
  );
  assert.equal(
    has({ profile: { l1Profile: 'node', checks: [{ argv: ['npm', 'run', 'lint'] }, { argv: ['node', '--test', 'a.test.mjs'] }] } }),
    true,
  );
  assert.equal(
    has({ profile: { checks: [{ l1Profile: 'tla-node', argv: ['node', 'specs/tla/check.mjs'] }, { l1Profile: 'node', argv: ['node', '--test', 'a.test.mjs'] }] } }),
    true,
  );

  // (c) packageTestScript shell redirection / operator / Unicode whitespace / glob / arity regressions.
  const badScripts = [
    '',
    'node --test',
    'node --test   ',
    'node --test \t  ',
    'vitest run a.test.mjs',
    'node --test >out.js',
    'node --test 2>out.js',
    'node --test <in.js',
    'node --test a.test.mjs >out.js',
    'node --test | cat a.test.mjs',
    'node --test a.test.mjs | cat',
    'node --test ; echo a.test.mjs',
    'node --test && echo a.test.mjs',
    'node --test || true',
    'node --test $TEST_FILE',
    'node --test $(echo a.test.mjs)',
    'node --test `echo a.test.mjs`',
    'node --test # a.test.mjs',
    'node --test "a.test.mjs"',
    "node --test 'a.test.mjs'",
    'node --test a.test.mjs\nrm -rf /',
    'node --test ~/a.test.mjs',
    'node --test --test-name-pattern=x\u00a0foo.js',
    'node --test a.test.mjs\u00a0b.test.mjs',
    'node --test a.test.mjs\u2028b.test.mjs',
    'node --test a.test.mjs\u3000b.test.mjs',
    'node --test a.test.mjs\ufeff',
    'node --test --test-name-pattern foo.js',
    'node --test --test_name_pattern foo.js',
    'node --test --',
    'node --test -- -a.test.mjs',
    'node --test -- -*.test.mjs',
    'node --test -- --test-name-pattern foo.js',
    'node --test -- --test-only a.test.mjs',
    'node --test -r setup.js',
    'node --test ../a.test.mjs',
    'node --test ../*.test.mjs',
    'node --test /abs/a.test.mjs',
    'node --test ./a.test.mjs',
    'node --test ./*.test.mjs',
    'node --test -a/*.test.mjs',
    'node --test *.test.mjs',
    'node --test tests/**/*.test.mjs',
    'node --test tests/**/*.test.ts',
    'node --test tests/*.test.tsx',
    'node --test src/unit.test.tsx',
    'node --test ../foo.test.ts',
    'node --test ../*.test.ts',
    'node --test *.test.ts',
    'node --test -e',
    'node --test foo;bar.test.ts',
    'node --test .ts',
    'node --test dir/.ts',
    'node --test --test-name-pattern foo.ts',
    'node --test tests/',
    'node --test tests/*',
    'node --test tests/*.py',
    'node --test tests/[a].test.mjs',
    'node --test tests/a?.test.mjs',
    'node --test tests/{a,b}.test.mjs',
    'node --test a//*.test.mjs',
    'node --test a.test.mjs ../bad.test.mjs',
  ];
  for (const script of badScripts) {
    assert.equal(has({ profile: { checks: [{ argv: ['node', '--test'] }] }, packageTestScript: script }), false, JSON.stringify(script));
  }

  // Valid shell-safe literal test paths and globs in packageTestScript must also pass approvedTests/nodeTestArgv.
  const validScripts = [
    'node --test a.test.mjs',
    'node --test board_pipeline/config-compiler.test.mjs ops/factory-enqueue.test.mjs',
    'node --test ops/local/*.test.mjs',
    'node --test tests/*.test.js tests/*.test.cjs',
    'node --test a.test.mjs  ops/local/*.test.mjs',
  ];
  const tracked = [
    'a.test.mjs',
    'board_pipeline/config-compiler.test.mjs',
    'ops/factory-enqueue.test.mjs',
    'ops/local/one.test.mjs',
    'tests/one.test.js',
    'tests/two.test.cjs',
  ].join('\0');
  for (const script of validScripts) {
    assert.equal(has({ profile: { checks: [{ argv: ['node', '--test'] }] }, packageTestScript: script }), true, script);
    const git = async (...args) => args[0] === 'show' ? JSON.stringify({ scripts: { test: script } }) : tracked;
    const selected = await approvedTests(
      {},
      { base_sha: sha },
      git,
      { changedPaths: [], affectedTests: [] },
      { argv: ['node', '--test'] },
    );
    assert.ok(selected.length > 0, `approvedTests oracle must accept: ${script}`);
  }

  // Valid shell-safe packageTestScript forms with extra ASCII whitespace, options, and `--` terminator.
  const validExtendedScripts = [
    'node --test  a.test.mjs',
    'node --test a.test.mjs ',
    'node --test \t a.test.mjs \t ops/local/*.test.mjs\t',
    'node --test -- tests/a.test.mjs',
    'node --test -- tests/*.test.mjs',
    'node --test --test-concurrency=4 tests/a.test.mjs',
    'node --test --test-name-pattern foo.js tests/a.test.mjs',
    'node --test --test_name_pattern foo.js tests/a.test.mjs',
    'node --test scripts/mcp/superbot-tools.test.ts',
    'node --test src/unit.test.mts src/compat.test.cts',
    'node --test tests/*.test.ts',
    'node --test tests/*.test.mts tests/*.test.cts',
    'node --test scripts/mcp/*.test.ts',
    'node --test -- tests/*.test.ts',
    'node --test --test-name-pattern foo.ts scripts/mcp/superbot-tools.test.ts',
  ];
  for (const script of validExtendedScripts) {
    assert.equal(has({ profile: { checks: [{ argv: ['node', '--test'] }] }, packageTestScript: script }), true, JSON.stringify(script));
  }
});

test('roleRoutingPath reviewPanel override preserves v2 invariantPolicyDigest and enforces allowSameFamily/preferredSecondarySeats', async t => {
  const compiler = await import('./config-compiler.mjs');
  const { DEVIN_OPUS_CRITIC, DEVIN_SWE_CRITIC, NEON_CRITIC } = await import('./review-policy.mjs');
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'role-routing-panel-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const p of ['wt', 'inbox', 'ops', 'ops/memory']) await mkdir(join(dir, p));
  for (const f of ['brief', 'review', 'gate', 'routes.json', 'ledger']) {
    await writeFile(join(dir, 'ops', f), f === 'routes.json' ? '{}' : '');
  }

  const basePolicy = compile({ configObject: config, baseDir: dir }).compiledPolicy;
  const baseInputs = p => ({
    policy: p,
    routes: { routes: [{ base: sha, worktree: '/wt', gate: 'enforce' }] },
    brief: 'brief',
    reviewPrompt: 'prompt',
    reviewGate: 'gate',
    skills: [],
  });

  // Case 1: base policy without reviewPanel -- toggling allowSameFamily & preferredSecondarySeats keeps v2 identical.
  const v2WithoutPanel = compiler.invariantPolicyDigest(baseInputs(basePolicy));
  const overriddenNoPanel = compiler.applyRoleRoutingOverride(basePolicy, {
    worker: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' },
    critic: DEVIN_SWE_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    reviewPanel: { allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
  });
  assert.equal(overriddenNoPanel.profiles.unit.reviewPanel.allowSameFamily, true);
  assert.deepEqual(overriddenNoPanel.profiles.unit.reviewPanel.preferredSecondarySeats, [NEON_CRITIC]);
  assert.equal(compiler.invariantPolicyDigest(baseInputs(overriddenNoPanel)), v2WithoutPanel);

  // Case 2: base policy WITH reviewPanel { mode: 'panel', size: 2 } -- toggling quota routing preserves v2.
  const panelBase = structuredClone(basePolicy);
  panelBase.profiles.unit.reviewPanel = { mode: 'panel', size: 2 };
  const v2WithPanel = compiler.invariantPolicyDigest(baseInputs(panelBase));
  assert.notEqual(v2WithPanel, v2WithoutPanel);

  const overriddenWithPanel = compiler.applyRoleRoutingOverride(panelBase, {
    worker: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' },
    critic: DEVIN_SWE_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    reviewPanel: { allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
  });
  assert.equal(overriddenWithPanel.profiles.unit.reviewPanel.mode, 'panel');
  assert.equal(overriddenWithPanel.profiles.unit.reviewPanel.size, 2);
  assert.equal(overriddenWithPanel.profiles.unit.reviewPanel.allowSameFamily, true);
  assert.deepEqual(overriddenWithPanel.profiles.unit.reviewPanel.preferredSecondarySeats, [NEON_CRITIC]);
  assert.equal(compiler.invariantPolicyDigest(baseInputs(overriddenWithPanel)), v2WithPanel);

  // Changing mode or size still changes v2 (structural safety invariants remain pinned).
  const resized = compiler.applyRoleRoutingOverride(panelBase, {
    reviewPanel: { mode: 'panel', size: 3, allowSameFamily: true },
  });
  assert.notEqual(compiler.invariantPolicyDigest(baseInputs(resized)), v2WithPanel);

  // Same-family primary triad succeeds ONLY when allowSameFamily: true is explicitly set.
  assert.throws(() => compiler.applyRoleRoutingOverride(panelBase, {
    worker: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' },
    critic: NEON_CRITIC,
    arbiter: NEON_CRITIC,
  }), /review_same_family/);
  const degradedSameFamily = compiler.applyRoleRoutingOverride(panelBase, {
    worker: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' },
    critic: NEON_CRITIC,
    arbiter: NEON_CRITIC,
    reviewPanel: { allowSameFamily: true },
  });
  assert.equal(degradedSameFamily.profiles.unit.review.model, NEON_CRITIC.model);
  assert.equal(degradedSameFamily.profiles.unit.reviewPanel.allowSameFamily, true);

  // Unapproved pin in preferredSecondarySeats fails closed with review_panel_policy_invalid.
  assert.throws(() => compiler.applyRoleRoutingOverride(panelBase, {
    reviewPanel: { preferredSecondarySeats: [{ provider: 'devin', model: 'fake-model', reasoningLevel: 'high' }] },
  }), /review_panel_policy_invalid/);
  assert.throws(() => compiler.applyRoleRoutingOverride(panelBase, {
    reviewPanel: { allowSameFamily: 'yes' },
  }), /review_panel_policy_invalid/);

  // validatePolicyContract loads roleRoutingPath with reviewPanel override cleanly.
  const routingFile = join(dir, 'ops', 'roles-panel.json');
  await writeFile(routingFile, JSON.stringify({
    worker: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' },
    critic: DEVIN_SWE_CRITIC,
    arbiter: DEVIN_OPUS_CRITIC,
    reviewPanel: { allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
  }));
  const validated = await validatePolicyContract({ ...panelBase, roleRoutingPath: routingFile });
  assert.equal(validated.effectivePolicy.profiles.unit.reviewPanel.allowSameFamily, true);
  assert.deepEqual(validated.effectivePolicy.profiles.unit.reviewPanel.preferredSecondarySeats, [NEON_CRITIC]);
  assert.equal(compiler.invariantPolicyDigest(baseInputs(validated.effectivePolicy)), v2WithPanel);
});

test('P1 #2 and P1 #3: validatePolicyContract enforces registry on preferredSecondarySeats and applyRoleRoutingOverride fails closed on malformed reviewPanel', async t => {
  const compiler = await import('./config-compiler.mjs');
  const { DEVIN_OPUS_CRITIC, DEVIN_SWE_CRITIC, NEON_CRITIC } = await import('./review-policy.mjs');
  const disabledSeat = { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' };
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'df-panel-harden-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'wt'));
  await mkdir(join(dir, 'inbox'));
  await mkdir(join(dir, 'ops'));
  for (const name of ['brief', 'review', 'gate', 'routes.json']) await writeFile(join(dir, 'ops', name), '{}');

  const basePolicy = {
    bb: { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', reasoningLevel: 'high' },
    arbiter: DEVIN_OPUS_CRITIC,
    brief: join(dir, 'ops', 'brief'),
    reviewPrompt: join(dir, 'ops', 'review'),
    reviewGate: join(dir, 'ops', 'gate'),
    handoffDir: join(dir, 'inbox'),
    route: { repoId: 'sample', worktree: join(dir, 'wt'), base: sha, checkProfile: 'unit' },
    profiles: {
      unit: {
        branch: 'feature',
        review: DEVIN_SWE_CRITIC,
        checks: [check],
      },
    },
  };

  // P1 #3: { reviewPanel: undefined } / null / array must fail closed with role_routing_invalid (never TypeError).
  for (const badPanel of [undefined, null, [], 'panel', 42]) {
    assert.throws(
      () => compiler.applyRoleRoutingOverride(basePolicy, { reviewPanel: badPanel }),
      { message: 'role_routing_invalid' },
    );
  }

  // P1 #3: { reviewPanel: { mode: undefined, size: undefined } } must fail closed (never silently downgrade).
  const panelSize3 = structuredClone(basePolicy);
  panelSize3.profiles.unit.reviewPanel = { mode: 'panel', size: 3 };
  assert.throws(
    () => compiler.applyRoleRoutingOverride(panelSize3, { reviewPanel: { mode: undefined, size: undefined } }),
    { message: 'review_panel_policy_invalid' },
  );
  assert.throws(
    () => compiler.applyRoleRoutingOverride(panelSize3, { reviewPanel: { mode: undefined } }),
    { message: 'review_panel_policy_invalid' },
  );
  assert.throws(
    () => compiler.applyRoleRoutingOverride(panelSize3, { reviewPanel: { size: undefined } }),
    { message: 'review_panel_policy_invalid' },
  );

  // P1 #2: validatePolicyContract(policy, { registry }) rejects a disabled model in preferredSecondarySeats.
  const registry = {
    loadedAt: Date.parse('2026-11-24T12:00:00Z'),
    catalog: {
      models: [
        { provider: 'acp-antigravity-acp', model: 'gemini-4-neon', status: 'active' },
        { provider: 'devin', model: 'swe-2-1-high', status: 'active' },
        { provider: 'devin', model: 'claude-opus-5-5-high', status: 'active' },
        { provider: 'google', model: 'gemini-4-neon', status: 'active' },
        { provider: 'openai', model: 'gpt-6.3-astra', status: 'disabled' },
      ],
    },
  };
  const directDisabled = structuredClone(basePolicy);
  directDisabled.profiles.unit.reviewPanel = { mode: 'panel', size: 2, preferredSecondarySeats: [disabledSeat] };
  await assert.rejects(
    validatePolicyContract(directDisabled, { registry }),
    { message: 'model_not_approved:profiles.unit.reviewPanel.preferredSecondarySeats[0]' },
  );

  const routingFile = join(dir, 'ops', 'roles-disabled-astra.json');
  await writeFile(routingFile, JSON.stringify({
    reviewPanel: { mode: 'panel', size: 2, preferredSecondarySeats: [disabledSeat] },
  }));
  await assert.rejects(
    validatePolicyContract({ ...basePolicy, roleRoutingPath: routingFile }, { registry }),
    { message: 'model_not_approved:profiles.unit.reviewPanel.preferredSecondarySeats[0]' },
  );

  // Approved seat in pinned registry passes cleanly.
  const okRoutingFile = join(dir, 'ops', 'roles-ok-neon.json');
  await writeFile(okRoutingFile, JSON.stringify({
    reviewPanel: { mode: 'panel', size: 2, allowSameFamily: true, preferredSecondarySeats: [NEON_CRITIC] },
  }));
  const ok = await validatePolicyContract({ ...basePolicy, roleRoutingPath: okRoutingFile }, { registry });
  assert.deepEqual(ok.effectivePolicy.profiles.unit.reviewPanel.preferredSecondarySeats, [NEON_CRITIC]);
});
