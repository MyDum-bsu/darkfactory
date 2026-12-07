import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMonitor } from './df-herdr-telemetry.mjs';

const VARS = { HUB_HOME: '/srv/hub', WORKER_HOME: '/srv/worker' };
const registryModule = () => import('./roles-registry.mjs');

const demoRole = (overrides = {}) => ({
  id: 'demo',
  label: 'Demo',
  tabName: 'demo',
  machine: 'cloud-worker',
  spaces: ['Demo'],
  folder: '__DF_WORKER_HOME__/demo',
  prompt: 'unit text',
  ...overrides,
});
const registryObject = (roles = [demoRole()], overrides = {}) => ({
  schemaVersion: 1,
  roles,
  ...overrides,
});

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'df-roles-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeRegistry(t, value, name = 'roles.json') {
  const dir = await tempDir(t);
  const path = join(dir, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
  return { dir, path };
}

async function loadFixture(t, value, vars = VARS) {
  const { path } = await writeRegistry(t, value);
  const { loadRoles } = await registryModule();
  return loadRoles(path, vars);
}

function assertNoMarkers(value) {
  assert.doesNotMatch(JSON.stringify(value), /__DF_[A-Z0-9_]+__/);
}

test('role registry: example resolves exact portfolio roles and has no deploy markers or network identity', async () => {
  const path = fileURLToPath(new URL('../../config/roles.example.json', import.meta.url));
  const raw = await readFile(path, 'utf8');
  const forbidden = [
    /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
    /[a-z0-9._%+-]+_(?:gmail|outlook|hotmail|yahoo|icloud|protonmail)_(?:com|net|org|me)\b/i,
    /\b[a-z0-9.-]+\.ts\.net\b/i,
    /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2})\b/,
    /\bfd7a:115c:a1e0(?::[0-9a-f]{0,4}){0,4}\b/i,
    /\/(?:home|Users)\/[a-z0-9.][\w.-]*/i,
  ];
  for (const pattern of forbidden) assert.doesNotMatch(raw, pattern);
  assert.match(raw, /__DF_HUB_HOME__/, 'example must use the generic hub home placeholder');
  assert.match(raw, /__DF_WORKER_HOME__/, 'example must use the generic worker home placeholder');

  const { loadRoles, rolesForSpace } = await registryModule();
  const registry = await loadRoles(path, VARS);
  assert.equal(registry.schemaVersion, 1);
  assertNoMarkers(registry);
  const byId = new Map(registry.roles.map(role => [role.id, role]));
  for (const id of ['cto', 'optimization-lead', 'tracker', 'grader', 'generator']) {
    assert.ok(byId.has(id), `missing ${id}`);
  }
  assert.equal(byId.get('cto').machine, 'cloud-hub');
  assert.equal(byId.get('cto').hibernateAfterMin, null);
  assert.equal(byId.get('optimization-lead').machine, 'cloud-worker');
  const projectLeads = registry.roles.filter(role =>
    (role.id.endsWith('-lead') || role.tabName.startsWith('lead-')) && role.id !== 'optimization-lead');
  assert.ok(projectLeads.length > 0, 'example must include another portfolio project lead');
  for (const role of projectLeads) assert.equal(role.machine, 'cloud-worker', role.id);
  for (const role of registry.roles.filter(role => role.machine === 'cloud-worker')) {
    assert.equal(role.hibernateAfterMin, 45, role.id);
  }

  const opt = { id: 'opt', name: 'MO Tracker', machine: 'cloud-worker', folder: '/srv/opt', tabs: [] };
  assert.deepEqual(rolesForSpace(registry, opt).map(role => role.id), [
    'optimization-lead', 'tracker', 'grader', 'generator',
  ]);
});

test('role registry: exact trimmed case-insensitive Space name and machine only, with no fallback', async t => {
  const registry = await loadFixture(t, registryObject([
    demoRole({ id: 'demo', spaces: ['Demo'] }),
    demoRole({ id: 'star', spaces: ['*'] }),
    demoRole({ id: 'substring', spaces: ['Dem'] }),
    demoRole({ id: 'hub', machine: 'cloud-hub', spaces: ['Demo'], folder: '__DF_HUB_HOME__/demo' }),
  ]));
  const { rolesForSpace } = await registryModule();
  assert.deepEqual(registry.roles[0], {
    id: 'demo',
    label: 'Demo',
    tabName: 'demo',
    machine: 'cloud-worker',
    spaces: ['Demo'],
    folder: '/srv/worker/demo',
    prompt: 'unit text',
    hibernateAfterMin: 45,
  });
  assertNoMarkers(registry);

  for (const name of ['Demo', ' demo ', 'DEMO']) {
    assert.deepEqual(rolesForSpace(registry, {
      id: 'demo-space', name, machine: 'cloud-worker', tabs: [],
    }).map(role => role.id), ['demo']);
  }
  assert.deepEqual(rolesForSpace(registry, {
    id: 'demo-space', name: 'Demo', machine: 'cloud-hub', tabs: [],
  }).map(role => role.id), ['hub']);
  assert.deepEqual(rolesForSpace(registry, {
    id: 'star-space', name: '*', machine: 'cloud-worker', tabs: [],
  }).map(role => role.id), ['star'], 'an asterisk is a literal Space name, never a wildcard');
  for (const space of [
    { id: 'demo-space', name: 'Demos', machine: 'cloud-worker', tabs: [] },
    { id: 'demo-space', name: 'Other', machine: 'cloud-hub', tabs: [] },
    { id: 'demo-space', name: 'Demo', machine: 'foreign-host', tabs: [] },
    { id: 'demo-space', name: 'Other', machine: 'cloud-worker', tabs: [] },
    { id: 'demo-space', name: 'Demo', machine: 'local', tabs: [] },
    { id: 'demo-space', name: 'Demo', tabs: [] },
    { id: '', name: 'Demo', machine: 'cloud-worker', tabs: [] },
    { name: 'Demo', machine: 'cloud-worker', tabs: [] },
    null,
  ]) assert.deepEqual(rolesForSpace(registry, space), []);
});

test('role registry: schema rejects unknown keys, wrong types, duplicates and malformed role fields', async t => {
  const good = demoRole();
  const cases = [
    ['unknown root key', registryObject([good], { extra: true })],
    ['null document', null],
    ['array document', []],
    ['wrong version', registryObject([good], { schemaVersion: 2 })],
    ['string version', registryObject([good], { schemaVersion: '1' })],
    ['null version', registryObject([good], { schemaVersion: null })],
    ['missing version', { roles: [good] }],
    ['null roles', { schemaVersion: 1, roles: null }],
    ['string roles', { schemaVersion: 1, roles: 'demo' }],
    ['null role', registryObject([null])],
    ['unknown role key', registryObject([demoRole({ extra: true })])],
    ['duplicate id', registryObject([demoRole(), demoRole({ tabName: 'other', spaces: ['Other'] })])],
    ['conflicting tabName', registryObject([
      demoRole({ id: 'one', tabName: 'same' }),
      demoRole({ id: 'two', tabName: 'same' }),
    ])],
    ['missing prompt source', registryObject([demoRole({ prompt: undefined })])],
    ['both prompt sources', registryObject([demoRole({ promptFile: 'prompt.md' })])],
    ['zero timeout', registryObject([demoRole({ hibernateAfterMin: 0 })])],
    ['negative timeout', registryObject([demoRole({ hibernateAfterMin: -1 })])],
    ['fractional timeout', registryObject([demoRole({ hibernateAfterMin: 1.5 })])],
    ['string timeout', registryObject([demoRole({ hibernateAfterMin: '45' })])],
    ['relative folder', registryObject([demoRole({ folder: 'relative/demo' })])],
    ['unresolved folder marker', registryObject([demoRole({ folder: '__DF_MISSING__/demo' })])],
    ['unresolved prompt marker', registryObject([demoRole({ prompt: 'use __DF_MISSING__' })])],
    ['empty spaces', registryObject([demoRole({ spaces: [] })])],
    ['blank space id', registryObject([demoRole({ spaces: [' '] })])],
    ['non-string space', registryObject([demoRole({ spaces: [null] })])],
    ['empty id', registryObject([demoRole({ id: '' })])],
    ['empty tabName', registryObject([demoRole({ tabName: ' ' })])],
    ['non-boolean allowContinue', registryObject([demoRole({ allowContinue: 'yes' })])],
  ];
  const { loadRoles } = await registryModule();
  for (const [label, value] of cases) {
    const { path } = await writeRegistry(t, value);
    await assert.rejects(loadRoles(path, VARS), undefined, label);
  }

  const nestedVars = { HUB_HOME: '/srv/hub', WORKER_HOME: '/srv/__DF_NESTED__' };
  const nested = await writeRegistry(t, registryObject());
  await assert.rejects(loadRoles(nested.path, nestedVars), undefined, 'nested replacement marker');

  const compatibleTabNames = registryObject([
    demoRole({ id: 'one', tabName: 'same', spaces: ['Demo'] }),
    demoRole({ id: 'two', tabName: 'same', spaces: ['Other'] }),
    demoRole({ id: 'three', tabName: 'same', spaces: ['Demo'], machine: 'cloud-hub', folder: '__DF_HUB_HOME__/demo' }),
  ]);
  const compatible = await writeRegistry(t, compatibleTabNames);
  const resolved = await loadRoles(compatible.path, VARS);
  assert.equal(resolved.roles.length, 3);

  const optional = await writeRegistry(t, registryObject([
    demoRole({ machine: 'cloud-hub', folder: undefined, allowContinue: true, hibernateAfterMin: null }),
  ]));
  const optionalResolved = await loadRoles(optional.path, VARS);
  assert.equal(optionalResolved.roles[0].folder, undefined);
  assert.equal(optionalResolved.roles[0].allowContinue, true);
  assert.equal(optionalResolved.roles[0].hibernateAfterMin, null);
});

test('role registry: promptFile stays inside the registry directory with a strict markdown size cap', async t => {
  const { loadRoles } = await registryModule();
  const writeCase = async (promptFile, content = 'x') => {
    const fixture = await writeRegistry(t, registryObject([
      demoRole({ prompt: undefined, promptFile }),
    ]));
    const target = join(fixture.dir, promptFile);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
    return fixture;
  };

  const accepted = await writeCase('prompt.md', 'x'.repeat(4000));
  const resolved = await loadRoles(accepted.path, VARS);
  assert.equal(resolved.roles[0].prompt.length, 4000);
  assert.equal(resolved.roles[0].promptFile, undefined, 'resolved registry carries prompt text, not the source path');
  const nestedAccepted = await writeCase('nested/prompt.md', 'nested unit text');
  assert.equal((await loadRoles(nestedAccepted.path, VARS)).roles[0].prompt, 'nested unit text');

  for (const [label, promptFile, content, writeSource] of [
    ['oversize markdown', 'large.md', 'x'.repeat(4001), true],
    ['non-markdown extension', 'prompt.txt', 'unit text', true],
    ['traversal', '../prompt.md', 'unit text', false],
    ['absolute path', '/tmp/prompt.md', 'unit text', false],
  ]) {
    const fixture = await writeRegistry(t, registryObject([
      demoRole({ prompt: undefined, promptFile }),
    ]));
    if (writeSource) await writeFile(join(fixture.dir, promptFile), content);
    await assert.rejects(loadRoles(fixture.path, VARS), undefined, label);
  }

  const symlinked = await writeRegistry(t, registryObject([
    demoRole({ prompt: undefined, promptFile: 'linked.md' }),
  ]));
  const outsideDir = await tempDir(t);
  const outside = join(outsideDir, 'outside.md');
  await writeFile(outside, 'outside');
  await symlink(outside, join(symlinked.dir, 'linked.md'));
  await assert.rejects(loadRoles(symlinked.path, VARS), undefined, 'symlink escape');

  const markdownLink = await writeRegistry(t, registryObject([
    demoRole({ prompt: undefined, promptFile: 'linked.md' }),
  ]));
  const siblingJson = join(markdownLink.dir, 'sibling.json');
  await writeFile(siblingJson, '{"not":"markdown"}');
  await symlink(siblingJson, join(markdownLink.dir, 'linked.md'));
  await assert.rejects(loadRoles(markdownLink.path, VARS), undefined, 'markdown symlink leaf');

  const intermediateEscape = await writeRegistry(t, registryObject([
    demoRole({ prompt: undefined, promptFile: 'linked/prompt.md' }),
  ]));
  const intermediateOutside = await tempDir(t);
  await writeFile(join(intermediateOutside, 'prompt.md'), 'outside');
  await symlink(intermediateOutside, join(intermediateEscape.dir, 'linked'));
  await assert.rejects(loadRoles(intermediateEscape.path, VARS), undefined, 'intermediate symlink escape');

  const missingPrompt = await writeRegistry(t, registryObject([
    demoRole({ prompt: undefined, promptFile: 'missing.md' }),
  ]));
  await assert.rejects(loadRoles(missingPrompt.path, VARS), undefined, 'missing prompt file');

  const missingRegistry = join(await tempDir(t), 'absent.json');
  assert.equal(await loadRoles(missingRegistry, VARS), null, 'only a missing registry itself is skippable');
});

test('role registry: monitor emits the resolved registry and omits stale roles after deletion', async t => {
  const fixture = await writeRegistry(t, registryObject());
  const { loadRoles } = await registryModule();
  const expected = await loadRoles(fixture.path, VARS);
  const monitor = createMonitor({
    rolesPath: fixture.path,
    rolesVars: VARS,
    stateHome: fixture.dir,
    stateDirs: [],
    historyPath: null,
  });
  const first = await monitor({});
  assert.deepEqual(first.roles, expected);
  assert.equal(first.version, 4);
  assert.ok(Array.isArray(first.history));

  await rm(fixture.path);
  const second = await monitor({});
  assert.equal(Object.hasOwn(second, 'roles'), false);
  assert.equal(second.version, 4);
  assert.ok(Array.isArray(second.history));
  assert.ok(second.usage);
});

test('role registry: optional liveness block applies validated safe defaults and preserves backward compatibility', async t => {
  const { DEFAULT_ROLE_LIVENESS, loadRoles, rolesForSpace, validateRoles } = await registryModule();

  assert.deepEqual(DEFAULT_ROLE_LIVENESS, {
    staleIdleMs: 7_200_000,
    autoRevive: false,
    maxRestartsPerWindow: 3,
  });

  // Explicit empty liveness object receives all safe defaults
  const withDefaults = await loadFixture(t, registryObject([
    demoRole({ id: 'lead-default', tabName: 'lead-default', liveness: {} }),
    demoRole({
      id: 'lead-custom',
      tabName: 'lead-custom',
      spaces: ['Custom'],
      liveness: { staleIdleMs: 600_000, autoRevive: true, maxRestartsPerWindow: 5 },
    }),
    demoRole({
      id: 'lead-legacy',
      tabName: 'lead-legacy',
      spaces: ['Legacy'],
    }),
  ]));

  const byId = new Map(withDefaults.roles.map(role => [role.id, role]));
  assert.deepEqual(byId.get('lead-default').liveness, {
    staleIdleMs: 7_200_000,
    autoRevive: false,
    maxRestartsPerWindow: 3,
  });
  assert.deepEqual(byId.get('lead-custom').liveness, {
    staleIdleMs: 600_000,
    autoRevive: true,
    maxRestartsPerWindow: 5,
  });
  assert.equal(Object.hasOwn(byId.get('lead-legacy'), 'liveness'), false);

  // validateRoles and rolesForSpace work seamlessly with liveness present
  assert.equal(validateRoles(withDefaults), withDefaults);
  const matched = rolesForSpace(withDefaults, {
    id: 'custom-space',
    name: 'Custom',
    machine: 'cloud-worker',
    tabs: [],
  });
  assert.equal(matched.length, 1);
  assert.equal(matched[0].id, 'lead-custom');
  assert.deepEqual(matched[0].liveness, {
    staleIdleMs: 600_000,
    autoRevive: true,
    maxRestartsPerWindow: 5,
  });

  // Invalid liveness values are rejected fail-closed
  const invalidCases = [
    ['null liveness', demoRole({ liveness: null })],
    ['array liveness', demoRole({ liveness: [] })],
    ['string liveness', demoRole({ liveness: 'enabled' })],
    ['unknown liveness key', demoRole({ liveness: { extra: 1 } })],
    ['too low staleIdleMs', demoRole({ liveness: { staleIdleMs: 1_000 } })],
    ['too high staleIdleMs', demoRole({ liveness: { staleIdleMs: 100_000_000 } })],
    ['fractional staleIdleMs', demoRole({ liveness: { staleIdleMs: 60_000.5 } })],
    ['string staleIdleMs', demoRole({ liveness: { staleIdleMs: '60000' } })],
    ['non-boolean autoRevive', demoRole({ liveness: { autoRevive: 'true' } })],
    ['zero maxRestartsPerWindow', demoRole({ liveness: { maxRestartsPerWindow: 0 } })],
    ['negative maxRestartsPerWindow', demoRole({ liveness: { maxRestartsPerWindow: -2 } })],
    ['excessive maxRestartsPerWindow', demoRole({ liveness: { maxRestartsPerWindow: 25 } })],
    ['fractional maxRestartsPerWindow', demoRole({ liveness: { maxRestartsPerWindow: 2.5 } })],
  ];

  for (const [label, role] of invalidCases) {
    const { path } = await writeRegistry(t, registryObject([role]));
    await assert.rejects(loadRoles(path, VARS), { code: 'invalid_roles' }, label);
  }

  // rolesForSpace returns empty array when liveness is invalid
  const invalidRegistry = {
    schemaVersion: 1,
    roles: [
      {
        ...withDefaults.roles[0],
        liveness: { staleIdleMs: -1, autoRevive: true, maxRestartsPerWindow: 1 },
      },
    ],
  };
  assert.throws(() => validateRoles(invalidRegistry), { code: 'invalid_roles' });
  assert.deepEqual(
    rolesForSpace(invalidRegistry, { id: 'demo-space', name: 'Demo', machine: 'cloud-worker', tabs: [] }),
    [],
  );
});
