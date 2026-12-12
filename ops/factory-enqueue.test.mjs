// Тесты контракта --brief/--text тонкого CLI постановки ops/factory-enqueue.mjs.
// Без внешних эффектов: план собирается в памяти, временные каталоги
// удаляются в finally.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { buildEnqueuePlan, runEnqueue } from './factory-enqueue.mjs';

const execFileAsync = promisify(execFile);
const OPS_DIR = dirname(fileURLToPath(import.meta.url));
const ENQUEUE_CLI = join(OPS_DIR, 'factory-enqueue.mjs');

const HEX = 'a'.repeat(64);
const HEX2 = 'b'.repeat(64);
const sha256File = async path => createHash('sha256').update(await readFile(path)).digest('hex');
const sha256Text = text => createHash('sha256').update(text).digest('hex');

// Канонический каталог фикстур: TMPDIR может идти через симлинк-предка —
// позитивные сценарии обязаны передавать CLI канонические пути.
async function tempdir() {
  return realpath(await mkdtemp(join(tmpdir(), 'factory-enqueue-')));
}

const baseValues = () => ({
  'board-url': 'https://board.example', channel: 'ops', title: 'T',
  'repo-id': 'repo', profile: 'prof', finish: 'verified',
  'spec-digest': HEX, 'policy-digest': HEX2 });

test('enqueue hashes validated rule inputs rather than slot locations', async t => {
  const dir = await tempdir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = file => join(dir, file);
  for (const name of ['slot1', 'slot2', 'handoff']) await mkdir(at(name));
  for (const name of ['brief', 'prompt', 'gate', 'skill']) await writeFile(at(name), name);
  const p = { brief: at('brief'), reviewPrompt: at('prompt'), reviewGate: at('gate'), reviewSkillFiles: { logika: at('skill') },
    handoffDir: at('handoff'), profiles: { prof: { proofTests: ['a.test.mjs'],
      review: { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' } } },
    route: { checkProfile: 'prof', worktree: at('slot1'), base: 'a'.repeat(40) } };
  const routes = { routes: [{ ...p.route, gate: 'enforce' }] };
  const getDigest = async () => {
    await writeFile(at('policy.json'), JSON.stringify(p));
    await writeFile(at('routes.json'), JSON.stringify(routes));
    return (await buildEnqueuePlan({ ...baseValues(), policy: at('policy.json'), 'policy-digest': undefined })).labels.policy_digest;
  };
  const original = await getDigest();
  p.route.base = 'HEAD'; assert.equal(await getDigest(), original);
  p.route.worktree = at('slot2'); assert.equal(await getDigest(), original);
  Object.assign(routes.routes[0], p.route); assert.equal(await getDigest(), original);
  routes.routes[0].gate = 'changed'; assert.notEqual(await getDigest(), original);
  routes.routes[0].gate = 'enforce';
  await writeFile(at('skill'), 'new skill bytes'); assert.notEqual(await getDigest(), original);
  p.route.worktree = dir; await assert.rejects(getDigest(), /path_inside_worktree/);
});

const fieldArgs = ['--board-url', 'https://board.example', '--channel', 'ops', '--title', 'T',
  '--repo-id', 'repo', '--profile', 'prof', '--finish', 'verified', '--spec-digest', HEX,
  '--policy-digest', HEX2, '--dry-run'];

test('enqueue emits normalized field labels only for explicit choices', async () => {
  const defaults = await runEnqueue(fieldArgs);
  assert.ok(!Object.hasOwn(defaults.plan.labels, 'field_mode'));
  assert.ok(!Object.hasOwn(defaults.plan.labels, 'task_plan'));
  for (const flags of [['--field-mode', ' GreenField ', '--task-plan', ' MVP '],
    ['--label', 'field_mode= GreenField ', '--label', 'task_plan=MVP']]) {
    const { plan } = await runEnqueue([...fieldArgs, ...flags]);
    assert.deepEqual(plan.argv.filter(s => /^(field_mode|task_plan)=/.test(s)), ['field_mode=greenfield', 'task_plan=mvp']);
  }
});

test('enqueue rejects invalid or duplicate field/plan inputs with exit 2', async () => {
  for (const [flags, message] of [
    [['--field-mode', 'experimental'], 'field_mode_invalid'], [['--task-plan', ''], 'task_plan_invalid'],
    [['--label', 'field_mode=invalid'], 'field_mode_invalid'], [['--label', 'task_plan=invalid'], 'task_plan_invalid'],
    [['--field-mode', 'brownfield', '--label', 'field_mode=greenfield'], 'field_mode_duplicate'],
    [['--label', 'task_plan=mvp', '--label', 'task_plan=mvp'], 'task_plan_duplicate'],
    [['--field-mode', 'invalid', '--field-mode', 'greyfield'], 'field-mode_duplicate'],
  ]) {
    await assert.rejects(execFileAsync(process.execPath, [ENQUEUE_CLI, ...fieldArgs, ...flags]),
      err => err.code === 2 && err.stdout === '' && err.stderr.includes(message));
  }
});

test('ticket preflight reads every page, rejects duplicates, and fails closed on unreadable listings', async () => {
  const args = [...fieldArgs.slice(0, -1), '--ticket', 'V12-1'];
  const prefix = ['--url', 'https://board.example', 'tasks', 'ops', '--json'];
  for (const state of ['ready', 'claimed', 'waiting', 'blocked']) {
    const calls = [];
    await assert.rejects(runEnqueue(args, { exec: async (cmd, argv) => {
      assert.equal(cmd, 'vb'); calls.push(argv);
      return JSON.stringify(calls.length === 1 ? { tasks: [{ id: '1', state: 'done', labels: { ticket: 'V12-1' } }], cursor: '1' }
        : { tasks: [{ message: { id: '2', task: { state }, labels: { ticket: 'V12-1' } } }] });
    } }), /duplicate_open_ticket:V12-1/);
    assert.deepEqual(calls, [prefix, [...prefix, '--after', '1']]);
  }
  for (const listing of ['bad json', '{}', '{"tasks":[{}]}']) {
    let calls = 0;
    await assert.rejects(runEnqueue(args, { exec: async () => { calls++; return listing; } }));
    assert.equal(calls, 1);
  }
  const calls = [];
  await runEnqueue(args, { exec: async (_, argv) => { calls.push(argv); return '[]'; } });
  assert.equal(calls.length, 2); assert.equal(calls[1][3], 'create');
  await runEnqueue([...args, '--allow-duplicate-ticket'], { exec: async (_, argv) => assert.equal(argv[3], 'create') });
});

test('supersedes cancels before create; invalid IDs, failed cancel and dry-run never create', async () => {
  const args = [...fieldArgs.slice(0, -1), '--ticket', 'V12-1', '--supersedes'];
  const calls = [];
  const deps = { exec: async (_, argv) => { calls.push(argv); return '{}'; } };
  await assert.rejects(runEnqueue([...args, '2x'], deps), /supersedes_invalid/);
  const { plan } = await runEnqueue([...args, '27', '--dry-run'], deps);
  assert.equal(plan.labels.supersedes, '27'); assert.deepEqual(calls, []);
  await runEnqueue([...args, '27'], deps);
  assert.deepEqual(calls, [['--url', 'https://board.example', 'tasks', 'cancel', '27', 'superseded_by_requeue'], plan.argv]);
  assert.ok(plan.argv.includes('supersedes=27'));
  await assert.rejects(runEnqueue([...args, '27'], { exec: async (_, argv) => {
    assert.equal(argv[3], 'cancel'); throw new Error('cancel refused');
  } }), /cancel refused/);
});

const cliArgs = brief => [
  '--board-url', 'https://board.example', '--channel', 'ops',
  '--repo-id', 'repo', '--profile', 'prof', '--finish', 'verified',
  '--spec-digest', HEX, '--policy-digest', HEX2,
  '--brief', brief, '--text', 'body', '--dry-run',
];

test('enqueue: операторские --brief вместе с --text отклоняются понятной ошибкой до эффекта', async () => {
  const dir = await tempdir();
  try {
    const brief = join(dir, 'brief.md');
    await writeFile(brief, 'spec body\n');
    // Уровень разобранных CLI-флагов: совместная передача неоднозначна
    // (--brief молча терял бы всякий эффект) — отказ до сборки плана и
    // до вызова vb, в любом порядке флагов.
    await assert.rejects(() => runEnqueue(cliArgs(brief)),
      /brief_text_conflict: pass either --brief or --text, not both/);
    const reversed = [
      '--board-url', 'https://board.example', '--channel', 'ops',
      '--repo-id', 'repo', '--profile', 'prof', '--finish', 'verified',
      '--spec-digest', HEX, '--policy-digest', HEX2,
      '--text', 'body', '--brief', brief, '--dry-run',
    ];
    await assert.rejects(() => runEnqueue(reversed), /brief_text_conflict/);
    // Уровень операторского процесса: exit 2 и понятное сообщение в stderr.
    try {
      await execFileAsync(process.execPath, [ENQUEUE_CLI, ...cliArgs(brief)],
        { encoding: 'utf8' });
      assert.fail('CLI must reject --brief together with --text');
    } catch (error) {
      assert.equal(error.code, 2);
      assert.match(error.stderr,
        /factory-enqueue: brief_text_conflict: pass either --brief or --text, not both/);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('enqueue: --text или --brief по отдельности остаются рабочими входами', async () => {
  const dir = await tempdir();
  try {
    // Только --text: текст карточки — само значение, конфликта нет.
    const textOnly = await buildEnqueuePlan({ ...baseValues(), title: undefined, text: 'body' });
    assert.equal(textOnly.argv[5], 'body');
    const textRun = await runEnqueue([
      '--board-url', 'https://b', '--channel', 'c', '--text', 'body', '--repo-id', 'r',
      '--profile', 'p', '--finish', 'verified', '--spec-digest', HEX,
      '--policy-digest', HEX2, '--dry-run',
    ]);
    assert.equal(textRun.dryRun, true);
    // Только --brief: текст карточки — байт-в-байт содержимое файла,
    // spec_digest совпадает с хэшем файла.
    const brief = join(dir, 'brief.md');
    const body = 'first line\nsecond line\n';
    await writeFile(brief, body);
    const briefOnly = await buildEnqueuePlan({ ...baseValues(), title: undefined,
      'spec-digest': undefined, brief });
    assert.equal(briefOnly.argv[5], body);
    assert.equal(briefOnly.labels.spec_digest, await sha256File(brief));
    const briefRun = await runEnqueue([
      '--board-url', 'https://b', '--channel', 'c', '--repo-id', 'r',
      '--profile', 'p', '--finish', 'verified',
      '--policy-digest', HEX2, '--brief', brief, '--dry-run',
    ]);
    assert.equal(briefRun.dryRun, true);
    assert.equal(briefRun.plan.argv[5], body);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('enqueue: программный контракт buildEnqueuePlan с двумя значениями сохранён', async () => {
  const dir = await tempdir();
  try {
    // Программный вызов с обоими значениями — задокументированная
    // первичность text (регрессия #WAVE2-1): тело и дайджест — из text.
    // CLI-отказ адресует только неоднозначную операторскую команду.
    const brief = join(dir, 'brief.md');
    await writeFile(brief, 'brief body\n');
    const plan = await buildEnqueuePlan({ ...baseValues(), title: undefined,
      text: 'explicit text', 'spec-digest': undefined, brief });
    assert.equal(plan.argv[5], 'explicit text');
    assert.equal(plan.labels.spec_digest, sha256Text('explicit text'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('enqueue uses policyDigestFor (v2 role-decoupled) and enforces --digest-version v1|v2', async t => {
  const dir = await tempdir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = file => join(dir, file);
  for (const name of ['slot', 'handoff']) await mkdir(at(name));
  for (const name of ['brief', 'prompt', 'gate', 'skill']) await writeFile(at(name), name);
  await writeFile(at('routes.json'), JSON.stringify({ routes: [{ gate: 'enforce' }] }));
  const request = { ...baseValues(), 'spec-digest': sha256Text('T'), label: ['queue=test', 'allowed_paths=src/'] };
  const args = ['--board-url', 'https://board.example', '--channel', 'ops', '--title', 'T',
    '--repo-id', 'repo', '--profile', 'prof', '--finish', 'verified', '--spec-digest', request['spec-digest'],
    '--label', 'queue=test', '--label', 'allowed_paths=src/'];
  const makePolicy = (extra = {}) => ({
    channel: 'ops', label: { key: 'queue', value: 'test' },
    brief: at('brief'),
    reviewPrompt: at('prompt'),
    reviewGate: at('gate'),
    reviewSkillFiles: { logika: at('skill') },
    handoffDir: at('handoff'),
    bb: { provider: 'acp-devin', model: 'swe-2-1-high', project: 'proj_x' },
    arbiter: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' },
    profiles: { prof: { proofTests: ['a.test.mjs'],
      review: { provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high' } } },
    route: { repoId: 'repo', finish: 'verified', checkProfile: 'prof', worktree: at('slot'), base: 'a'.repeat(40) },
    ...extra,
  });

  // v2 policy keeps identical policy_digest across role switches.
  await writeFile(at('policy-v2-a.json'), JSON.stringify(makePolicy({ policyDigestVersion: 2 })));
  await writeFile(at('policy-v2-b.json'), JSON.stringify(makePolicy({
    policyDigestVersion: 2,
    bb: { provider: 'devin', model: 'claude-opus-5-5-high', project: 'proj_x' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
    profiles: { prof: { proofTests: ['a.test.mjs'],
      review: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' } } },
  })));
  const planA = await buildEnqueuePlan({ ...request, policy: at('policy-v2-a.json'), 'policy-digest': undefined });
  const planB = await buildEnqueuePlan({ ...request, policy: at('policy-v2-b.json'), 'policy-digest': undefined });
  assert.equal(planA.labels.policy_digest, planB.labels.policy_digest);

  // Explicit --digest-version v2 succeeds on v2 policy; --digest-version v1 mismatches fail-closed.
  const explicitV2 = await runEnqueue([
    ...args,
    '--policy', at('policy-v2-a.json'), '--digest-version', 'v2', '--dry-run',
  ]);
  assert.equal(explicitV2.plan.labels.policy_digest, planA.labels.policy_digest);
  await assert.rejects(
    runEnqueue([
      ...args,
      '--policy', at('policy-v2-a.json'), '--digest-version', 'v1', '--dry-run',
    ]),
    /policy_digest_version_mismatch/,
  );

  // Explicit policyDigestVersion: 1 rejects --digest-version v2.
  await writeFile(at('policy-v1.json'), JSON.stringify(makePolicy({ policyDigestVersion: 1 })));
  await assert.rejects(
    runEnqueue([
      ...args,
      '--policy', at('policy-v1.json'), '--digest-version', 'v2', '--dry-run',
    ]),
    /policy_digest_version_mismatch/,
  );

  // Invalid --digest-version rejects fail-closed.
  await assert.rejects(
    runEnqueue([
      ...args,
      '--policy', at('policy-v2-a.json'), '--digest-version', 'v3', '--dry-run',
    ]),
    /policy_digest_version_invalid/,
  );

  // roleRoutingPath implies v2 digest, rejects --digest-version v1, and rejects routing files inside worktree.
  await writeFile(at('roles.json'), JSON.stringify({
    worker: { provider: 'devin', model: 'claude-opus-5-5-high' },
    critic: { provider: 'devin', model: 'gpt-6-3-astra-high', reasoningLevel: 'high' },
    arbiter: { provider: 'devin', model: 'swe-2-1-high', reasoningLevel: 'high' },
  }));
  await writeFile(at('policy-routing.json'), JSON.stringify(makePolicy({ roleRoutingPath: at('roles.json') })));
  const routingPlan = await buildEnqueuePlan({ ...request, policy: at('policy-routing.json'), 'policy-digest': undefined });
  assert.equal(routingPlan.labels.policy_digest, planA.labels.policy_digest);
  await assert.rejects(
    runEnqueue([
      ...args,
      '--policy', at('policy-routing.json'), '--digest-version', 'v1', '--dry-run',
    ]),
    /policy_digest_version_mismatch/,
  );
  await writeFile(at('slot/bad-roles.json'), '{}');
  await writeFile(at('policy-bad-routing.json'), JSON.stringify(makePolicy({ roleRoutingPath: at('slot/bad-roles.json') })));
  await assert.rejects(
    buildEnqueuePlan({ ...request, policy: at('policy-bad-routing.json'), 'policy-digest': undefined }),
    /path_inside_worktree/,
  );

  // Unversioned policy accepts explicit --digest-version v2; pinned policyDigest rejects --digest-version; --digest-version without --policy fails.
  await writeFile(at('policy-unversioned.json'), JSON.stringify(makePolicy()));
  const unvV2 = await runEnqueue([
    ...args,
    '--policy', at('policy-unversioned.json'), '--digest-version', 'v2', '--dry-run',
  ]);
  assert.equal(unvV2.plan.labels.policy_digest, planA.labels.policy_digest);
  await writeFile(at('policy-pinned.json'), JSON.stringify(makePolicy({ policyDigest: 'f'.repeat(64) })));
  await assert.rejects(
    runEnqueue([
      ...args,
      '--policy', at('policy-pinned.json'), '--digest-version', 'v2', '--dry-run',
    ]),
    /policy_digest_version_mismatch/,
  );
  await assert.rejects(
    runEnqueue([
      ...args,
      '--policy-digest', HEX, '--digest-version', 'v2', '--dry-run',
    ]),
    /policy_required/,
  );
});

test('enqueue fail-fast rejects bare node --test configs without explicit proof tests before calling vb', async t => {
  const dir = await tempdir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = file => join(dir, file);
  for (const name of [
    'wt', 'wt-pkg', 'wt-pkg-ts', 'wt-pkg-mts-cts', 'wt-pkg-space', 'wt-pkg-ddash',
    'wt-bad-pkg', 'wt-bad-tsx-pkg', 'wt-bad-ts-semicolon-pkg', 'wt-nbsp-pkg', 'wt-json-err', 'wt-link', 'handoff',
  ]) await mkdir(at(name));
  for (const name of ['brief', 'prompt', 'gate', 'skill']) await writeFile(at(name), name);
  await writeFile(at('routes.json'), JSON.stringify({ routes: [{ gate: 'enforce' }] }));
  await writeFile(at('wt-pkg/package.json'), JSON.stringify({ scripts: { test: 'node --test ops/*.test.mjs' } }));
  await writeFile(at('wt-pkg-ts/package.json'), JSON.stringify({ scripts: { test: 'node --test scripts/mcp/*.test.ts' } }));
  await writeFile(at('wt-pkg-mts-cts/package.json'), JSON.stringify({ scripts: { test: 'node --test tests/*.test.mts tests/*.test.cts' } }));
  await writeFile(at('wt-pkg-space/package.json'), JSON.stringify({ scripts: { test: 'node --test  a.test.mjs' } }));
  await writeFile(at('wt-pkg-ddash/package.json'), JSON.stringify({ scripts: { test: 'node --test -- tests/a.test.mjs' } }));
  await writeFile(at('wt-bad-pkg/package.json'), JSON.stringify({ scripts: { test: 'node --test >out.js' } }));
  await writeFile(at('wt-bad-tsx-pkg/package.json'), JSON.stringify({ scripts: { test: 'node --test tests/*.test.tsx' } }));
  await writeFile(at('wt-bad-ts-semicolon-pkg/package.json'), JSON.stringify({ scripts: { test: 'node --test foo;bar.test.ts' } }));
  await writeFile(at('wt-nbsp-pkg/package.json'), JSON.stringify({ scripts: { test: 'node --test --test-name-pattern=x\u00a0foo.js' } }));
  await writeFile(at('wt-json-err/package.json'), '{not-json');
  await symlink(at('wt-pkg/package.json'), at('wt-link/package.json'));

  const checkImage = `sha256:${'b'.repeat(64)}`;
  const makePolicy = (profileOverrides = {}, routeOverrides = {}) => ({
    brief: at('brief'),
    reviewPrompt: at('prompt'),
    reviewGate: at('gate'),
    reviewSkillFiles: { logika: at('skill') },
    handoffDir: at('handoff'),
    profiles: {
      prof: {
        review: { provider: 'openai', model: 'gpt-6.3-astra', reasoningLevel: 'medium' },
        checks: [{ image: checkImage, argv: ['node', '--test'], cwd: '.', timeoutMs: 1000 }],
        ...profileOverrides,
      },
    },
    route: { checkProfile: 'prof', worktree: at('wt'), base: 'a'.repeat(40), ...routeOverrides },
  });

  const writePol = async (name, policy) => {
    const file = at(name);
    await writeFile(file, JSON.stringify(policy));
    return file;
  };

  // Bare node --test with no proofTests and no package.json fails fast before vb.
  const bareFile = await writePol('bare.json', makePolicy());
  let vbCalls = 0;
  await assert.rejects(
    runEnqueue([
      '--board-url', 'https://board.example', '--channel', 'ops', '--title', 'T',
      '--repo-id', 'darkfactory', '--profile', 'prof', '--finish', 'verified',
      '--spec-digest', HEX, '--policy', bareFile, '--worktree', at('wt'),
    ], { exec: async () => { vbCalls += 1; return '{}'; } }),
    /proof_test_list_required/,
  );
  assert.equal(vbCalls, 0);

  // CLI subprocess exits with code 2 and typed error on stderr.
  await assert.rejects(
    execFileAsync(process.execPath, [
      ENQUEUE_CLI,
      '--board-url', 'https://board.example', '--channel', 'ops', '--title', 'T',
      '--repo-id', 'darkfactory', '--profile', 'prof', '--finish', 'verified',
      '--spec-digest', HEX, '--policy', bareFile, '--worktree', at('wt'), '--dry-run',
    ]),
    err => err.code === 2 && err.stdout === '' && err.stderr.includes('proof_test_list_required'),
  );

  // Bare profile without checks (no bypass) also rejects fail-closed.
  const noChecksFile = await writePol('no-checks.json', makePolicy({ checks: undefined }));
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: noChecksFile, worktree: at('wt') }),
    /proof_test_list_required/,
  );

  // Option-arity traps (hyphenated and underscored Node flags) in recipe argv reject fail-closed.
  for (const [name, flag] of [['arity.json', '--test-name-pattern'], ['arity-underscore.json', '--test_name_pattern']]) {
    const arityFile = await writePol(name, makePolicy({
      checks: [{ image: checkImage, argv: ['node', '--test', flag, 'foo.js'], cwd: '.', timeoutMs: 1000 }],
    }));
    await assert.rejects(
      buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: arityFile, worktree: at('wt') }),
      /proof_test_list_required/,
    );
  }

  // Shell redirection, NBSP split-bypass, malformed JSON, and symlinked package.json reject fail-closed.
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-bad-pkg') }),
    /proof_test_list_required/,
  );
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-nbsp-pkg') }),
    /proof_test_list_required/,
  );
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-json-err') }),
    /proof_test_list_required/,
  );
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-link') }),
    /proof_test_list_required/,
  );
  // Unsupported extensions (.tsx) and shell metacharacters in TS package.json scripts.test also reject fail-closed.
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-bad-tsx-pkg') }),
    /proof_test_list_required/,
  );
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-bad-ts-semicolon-pkg') }),
    /proof_test_list_required/,
  );

  // Invalid proofTests (traversal, flags, metacharacters, wildcards, bare extensions, non-JS/TS extensions) reject with proof_tests_invalid.
  for (const [name, proofTests] of [
    ['bad-proof.json', ['../evil.test.mjs']],
    ['bad-ts-traversal.json', ['../foo.test.ts']],
    ['bad-tsx-proof.json', ['src/unit.test.tsx']],
    ['bad-py-proof.json', ['a.py']],
    ['bad-flag-proof.json', ['-e']],
    ['bad-ts-semicolon.json', ['foo;bar.test.ts']],
    ['bad-bare-ts.json', ['.ts']],
    ['bad-ts-glob.json', ['tests/*.test.ts']],
  ]) {
    const badProofFile = await writePol(name, makePolicy({ proofTests }));
    await assert.rejects(
      buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: badProofFile, worktree: at('wt') }),
      /proof_tests_invalid/,
      name,
    );
  }

  // Valid proofTests (JS and native Node 24 TypeScript), explicit recipe argv, or valid worktree package.json scripts.test all succeed.
  const withProofFile = await writePol('with-proof.json', makePolicy({ proofTests: ['board_pipeline/config-compiler.test.mjs'] }));
  const proofPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: withProofFile, worktree: at('wt') });
  assert.equal(proofPlan.meta.l1Profile, 'node');

  const withTsProofFile = await writePol('with-ts-proof.json', makePolicy({
    proofTests: ['scripts/mcp/superbot-tools.test.ts', 'src/unit.test.mts', 'src/compat.test.cts'],
  }));
  const tsProofPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: withTsProofFile, worktree: at('wt') });
  assert.equal(tsProofPlan.meta.l1Profile, 'node');

  const explicitArgvFile = await writePol('explicit-argv.json', makePolicy({
    checks: [{ image: checkImage, argv: ['node', '--test', 'board_pipeline/config-compiler.test.mjs'], cwd: '.', timeoutMs: 1000 }],
  }));
  const argvPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: explicitArgvFile, worktree: at('wt') });
  assert.equal(argvPlan.meta.l1Profile, 'node');

  const explicitTsArgvFile = await writePol('explicit-ts-argv.json', makePolicy({
    checks: [{
      image: checkImage,
      argv: ['node', '--test', 'scripts/mcp/superbot-tools.test.ts', 'src/unit.test.mts', 'src/compat.test.cts'],
      cwd: '.',
      timeoutMs: 1000,
    }],
  }));
  const tsArgvPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: explicitTsArgvFile, worktree: at('wt') });
  assert.equal(tsArgvPlan.meta.l1Profile, 'node');

  const multiCheckFile = await writePol('multi-check.json', makePolicy({
    checks: [
      { image: checkImage, argv: ['npm', 'run', 'lint'], cwd: '.', timeoutMs: 1000 },
      { image: checkImage, l1Profile: 'node', argv: ['node', '--test', 'board_pipeline/config-compiler.test.mjs'], cwd: '.', timeoutMs: 1000 },
    ],
  }));
  const multiCheckPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: multiCheckFile, worktree: at('wt') });
  assert.equal(multiCheckPlan.meta.l1Profile, 'node');

  const pkgPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at('wt-pkg') });
  assert.equal(pkgPlan.meta.l1Profile, 'node');

  for (const wtName of ['wt-pkg-space', 'wt-pkg-ddash', 'wt-pkg-ts', 'wt-pkg-mts-cts']) {
    const plan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: bareFile, worktree: at(wtName) });
    assert.equal(plan.meta.l1Profile, 'node');
  }

  // Also reads package.json from policy.route.worktree when --worktree is omitted.
  const routePkgFile = await writePol('route-pkg.json', makePolicy({}, { worktree: at('wt-pkg') }));
  const routePkgPlan = await buildEnqueuePlan({ ...baseValues(), 'policy-digest': undefined, policy: routePkgFile });
  assert.equal(routePkgPlan.meta.l1Profile, 'node');

  // Non-node effective l1Profile is unaffected.
  const pyPlan = await buildEnqueuePlan({
    ...baseValues(), 'repo-id': 'optimization', 'policy-digest': undefined, policy: bareFile, worktree: at('wt'),
  });
  assert.equal(pyPlan.meta.l1Profile, 'python-node');
});

test('V21-03: --contract-digest accepts 64-hex sha256, omits when unset, and rejects invalid or spoofed labels fail-closed', async () => {
  const validDigest = '0123456789abcdef'.repeat(4);

  // Omitting --contract-digest does not emit a contract_digest label.
  const omitted = await runEnqueue(fieldArgs);
  assert.equal(Object.hasOwn(omitted.plan.labels, 'contract_digest'), false);
  assert.equal(omitted.plan.argv.some(arg => arg.startsWith('contract_digest=')), false);

  // Valid 64-hex lowercase digest emits contract_digest=<sha> via programmatic API and CLI.
  const plan = await buildEnqueuePlan({ ...baseValues(), 'contract-digest': validDigest });
  assert.equal(plan.labels.contract_digest, validDigest);
  assert.ok(plan.argv.includes(`contract_digest=${validDigest}`));

  const dryRun = await runEnqueue([...fieldArgs, '--contract-digest', validDigest]);
  assert.equal(dryRun.plan.labels.contract_digest, validDigest);
  assert.ok(dryRun.plan.argv.includes(`contract_digest=${validDigest}`));

  const { stdout } = await execFileAsync(process.execPath, [
    ENQUEUE_CLI, ...fieldArgs, '--contract-digest', validDigest,
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.labels.contract_digest, validDigest);
  assert.ok(parsed.argv.includes(`contract_digest=${validDigest}`));

  // Invalid --contract-digest values reject with contract_digest_invalid before calling vb.
  const invalidDigests = [
    '',
    ' ',
    'a'.repeat(63),
    'a'.repeat(65),
    'A'.repeat(64),
    'g'.repeat(64),
    ` ${validDigest}`,
    `${validDigest}\n`,
  ];
  for (const bad of invalidDigests) {
    let calls = 0;
    await assert.rejects(
      runEnqueue([...fieldArgs.slice(0, -1), '--contract-digest', bad], {
        exec: async () => { calls += 1; return '{}'; },
      }),
      /contract_digest_invalid/,
    );
    assert.equal(calls, 0);
  }
  for (const nonString of [null, 123, {}]) {
    await assert.rejects(
      buildEnqueuePlan({ ...baseValues(), 'contract-digest': nonString }),
      /contract_digest_invalid/,
    );
  }

  // Duplicate --contract-digest CLI flags reject fail-closed.
  await assert.rejects(
    runEnqueue([...fieldArgs, '--contract-digest', validDigest, '--contract-digest', HEX]),
    /contract_digest_invalid/,
  );

  // CLI subprocess exits with code 2 and typed error on invalid --contract-digest.
  await assert.rejects(
    execFileAsync(process.execPath, [ENQUEUE_CLI, ...fieldArgs, '--contract-digest', 'not-a-digest']),
    err => err.code === 2 && err.stdout === '' && err.stderr.includes('contract_digest_invalid'),
  );

  // Spoofed --label contract_digest=... is rejected fail-closed with label_invalid even with valid 64-hex.
  for (const spoofArgs of [
    ['--label', `contract_digest=${validDigest}`],
    ['--label', 'contract_digest=spoofed'],
    ['--label', 'contract_digest='],
    ['--contract-digest', validDigest, '--label', `contract_digest=${HEX}`],
  ]) {
    let calls = 0;
    await assert.rejects(
      runEnqueue([...fieldArgs.slice(0, -1), ...spoofArgs], {
        exec: async () => { calls += 1; return '{}'; },
      }),
      /label_invalid/,
    );
    assert.equal(calls, 0);
    await assert.rejects(
      execFileAsync(process.execPath, [ENQUEUE_CLI, ...fieldArgs, ...spoofArgs]),
      err => err.code === 2 && err.stdout === '' && err.stderr.includes('label_invalid'),
    );
  }
});

test('V22-02: --audit-spec enforces static spec contract and --spec-audit-verdict enforces PASS receipt before vb', async t => {
  const dir = await tempdir();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const at = file => join(dir, file);
  await mkdir(at('wt'));

  const validSpec = [
    '# Sample Spec',
    '',
    'Implement deterministic check.',
    '',
    '```invariant-spec',
    JSON.stringify({
      property: 'All invalid inputs fail closed',
      domain: 'Strings and JSON receipts',
      oracle: 'node --test passes',
      tests: ['board_pipeline/spec-audit.test.mjs'],
    }, null, 2),
    '```',
    '',
  ].join('\n');

  const missingInvariantSpec = '# Missing Contract\n\nNo invariant block here.\n';
  const placeholderSpec = validSpec.replace('Implement deterministic check.', 'Implement TBD check.');
  const todoSpec = validSpec.replace('Implement deterministic check.', 'TODO: fill requirements.');
  const fixmeSpec = validSpec.replace('Implement deterministic check.', 'FIXME: tighten limits.');

  const validBrief = at('valid-spec.md');
  const badBrief = at('bad-spec.md');
  const tbdBrief = at('tbd-spec.md');
  await writeFile(validBrief, validSpec);
  await writeFile(badBrief, missingInvariantSpec);
  await writeFile(tbdBrief, placeholderSpec);

  const passVerdict = at('verdict-pass.json');
  const passWithNitVerdict = at('verdict-pass-nit.json');
  const reworkVerdict = at('verdict-rework.json');
  const forgedPassVerdict = at('verdict-forged.json');
  const malformedVerdict = at('verdict-malformed.json');
  const badAxisVerdict = at('verdict-bad-axis.json');
  const insideWtVerdict = at('wt/verdict.json');
  const symlinkVerdict = at('verdict-link.json');

  await writeFile(passVerdict, JSON.stringify({ verdict: 'PASS', findings: [] }));
  await writeFile(passWithNitVerdict, JSON.stringify({
    verdict: 'PASS',
    findings: [{
      axis: 'ambiguity',
      severity: 'P2',
      specQuote: 'deterministic check',
      sourceQuote: 'owner said deterministic',
      detail: 'Minor phrasing note',
    }],
  }));
  await writeFile(reworkVerdict, JSON.stringify({
    verdict: 'REWORK_SPEC',
    findings: [{
      axis: 'contradiction',
      severity: 'P1',
      specQuote: 'forbid caching',
      sourceQuote: 'owner asked for caching',
      detail: 'Spec contradicts owner instruction',
    }],
  }));
  await writeFile(forgedPassVerdict, JSON.stringify({
    verdict: 'PASS',
    findings: [{
      axis: 'unilateral_decision',
      severity: 'P0',
      specQuote: 'drop legacy flag',
      sourceQuote: '',
      detail: 'Unapproved removal',
    }],
  }));
  await writeFile(malformedVerdict, '{not valid json');
  await writeFile(badAxisVerdict, JSON.stringify({
    verdict: 'REWORK_SPEC',
    findings: [{
      axis: 'style_opinion',
      severity: 'P1',
      specQuote: 'a',
      sourceQuote: 'b',
      detail: 'Invalid axis',
    }],
  }));
  await writeFile(insideWtVerdict, JSON.stringify({ verdict: 'PASS', findings: [] }));
  await symlink(passVerdict, symlinkVerdict);

  const baseCli = [
    '--board-url', 'https://board.example', '--channel', 'ops',
    '--repo-id', 'darkfactory', '--profile', 'prof', '--finish', 'verified',
    '--policy-digest', HEX2,
  ];

  // Programmatic buildEnqueuePlan with --audit-spec rejects specs missing invariant-spec or containing TBD/TODO/FIXME.
  for (const [specBody, pattern] of [
    [missingInvariantSpec, /spec_audit_failed:invariant_spec_missing/],
    [placeholderSpec, /spec_audit_failed:unresolved_placeholder/],
    [todoSpec, /spec_audit_failed:unresolved_placeholder/],
    [fixmeSpec, /spec_audit_failed:unresolved_placeholder/],
  ]) {
    await assert.rejects(
      buildEnqueuePlan({ ...baseValues(), title: undefined, text: specBody, 'spec-digest': undefined, 'audit-spec': true }),
      pattern,
    );
  }

  // CLI --audit-spec blocks non-passing brief before calling vb.
  for (const [briefFile, pattern] of [
    [badBrief, /spec_audit_failed:invariant_spec_missing/],
    [tbdBrief, /spec_audit_failed:unresolved_placeholder/],
  ]) {
    let calls = 0;
    await assert.rejects(
      runEnqueue([...baseCli, '--brief', briefFile, '--audit-spec'], {
        exec: async () => { calls += 1; return '{}'; },
      }),
      pattern,
    );
    assert.equal(calls, 0);
  }

  // CLI subprocess exits with code 2 and typed error when --audit-spec fails.
  await assert.rejects(
    execFileAsync(process.execPath, [ENQUEUE_CLI, ...baseCli, '--brief', badBrief, '--audit-spec', '--dry-run']),
    err => err.code === 2 && err.stdout === '' && err.stderr.includes('spec_audit_failed:invariant_spec_missing'),
  );

  // Valid spec with --audit-spec alone passes static check without stamping spec_audited=true.
  const staticOnly = await runEnqueue([...baseCli, '--brief', validBrief, '--audit-spec', '--dry-run']);
  assert.equal(staticOnly.dryRun, true);
  assert.equal(Object.hasOwn(staticOnly.plan.labels, 'spec_audited'), false);
  assert.equal(staticOnly.plan.argv.includes('spec_audited=true'), false);

  // Valid spec + PASS verdict receipt (clean or P2-only) stamps spec_audited=true on Board card.
  for (const verdictFile of [passVerdict, passWithNitVerdict]) {
    const calls = [];
    const res = await runEnqueue(
      [...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', verdictFile],
      { exec: async (_cmd, argv) => { calls.push(argv); return '{"id":1}'; } },
    );
    assert.equal(res.dryRun, false);
    assert.equal(calls.length, 1);
    assert.equal(res.plan.labels.spec_audited, 'true');
    assert.ok(res.plan.argv.includes('spec_audited=true'));
  }

  // Subprocess dry-run with valid PASS receipt prints spec_audited=true in plan JSON.
  const { stdout } = await execFileAsync(process.execPath, [
    ENQUEUE_CLI, ...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', passVerdict, '--dry-run',
  ], { encoding: 'utf8' });
  const parsedDry = JSON.parse(stdout);
  assert.equal(parsedDry.labels.spec_audited, 'true');
  assert.ok(parsedDry.argv.includes('spec_audited=true'));

  // Non-PASS, forged, malformed, or bad-axis verdicts fail closed before calling vb.
  for (const [verdictFile, pattern] of [
    [reworkVerdict, /spec_audit_failed:verdict_rework_spec/],
    [forgedPassVerdict, /spec_audit_failed:pass_with_blocking_findings/],
    [malformedVerdict, /spec_audit_failed:verdict_malformed_json/],
    [badAxisVerdict, /spec_audit_failed:finding_axis_invalid/],
  ]) {
    let calls = 0;
    await assert.rejects(
      runEnqueue([...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', verdictFile], {
        exec: async () => { calls += 1; return '{}'; },
      }),
      pattern,
    );
    assert.equal(calls, 0);
  }

  // --spec-audit-verdict without --audit-spec still enforces static spec contract (no bypass).
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', badBrief, '--spec-audit-verdict', passVerdict, '--dry-run']),
    /spec_audit_failed:invariant_spec_missing/,
  );

  // Operator boundary: verdict file inside worktree or via symlink is rejected fail-closed.
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', validBrief, '--worktree', at('wt'), '--audit-spec', '--spec-audit-verdict', insideWtVerdict, '--dry-run']),
    /path_inside_worktree/,
  );
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', symlinkVerdict, '--dry-run']),
    /non_canonical_or_symlink_path/,
  );

  // Spoofed --label spec_audited=true is rejected fail-closed with label_invalid.
  let spoofCalls = 0;
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', validBrief, '--label', 'spec_audited=true'], {
      exec: async () => { spoofCalls += 1; return '{}'; },
    }),
    /label_invalid/,
  );
  assert.equal(spoofCalls, 0);

  // Duplicate --spec-audit-verdict flags fail closed.
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', passVerdict, '--spec-audit-verdict', passVerdict, '--dry-run']),
    /spec_audit_failed:verdict_duplicate/,
  );

  // Standalone --spec-audit-verdict with valid spec enforces both static contract and PASS receipt, stamping spec_audited=true.
  const standaloneVerdict = await runEnqueue([...baseCli, '--brief', validBrief, '--spec-audit-verdict', passVerdict, '--dry-run']);
  assert.equal(standaloneVerdict.plan.labels.spec_audited, 'true');
  assert.equal(standaloneVerdict.plan.meta.specAudit.audited, true);

  // Non-UTF8 verdict file and invalid programmatic audit-spec value fail closed.
  const binaryVerdict = at('verdict-bin.json');
  await writeFile(binaryVerdict, Buffer.from([0xff, 0xfe, 0x00, 0x01]));
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', binaryVerdict, '--dry-run']),
    /spec_audit_failed:verdict_not_utf8/,
  );
  await assert.rejects(
    buildEnqueuePlan({ ...baseValues(), title: undefined, text: validSpec, 'spec-digest': undefined, 'audit-spec': 'yes' }),
    /spec_audit_failed:audit_spec_invalid/,
  );

  // Markdown-fenced JSON verdict receipt fails closed before vb.
  const fencedVerdict = at('verdict-fenced.json');
  await writeFile(fencedVerdict, '```json\n{"verdict":"PASS","findings":[]}\n```\n');
  let fencedCalls = 0;
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', validBrief, '--audit-spec', '--spec-audit-verdict', fencedVerdict], {
      exec: async () => { fencedCalls += 1; return '{}'; },
    }),
    /spec_audit_failed:verdict_malformed_json/,
  );
  assert.equal(fencedCalls, 0);

  // JSON unicode-escaped TBD inside invariant-spec fails --audit-spec before vb.
  const escapedTbdBrief = at('escaped-tbd-spec.md');
  await writeFile(
    escapedTbdBrief,
    '# Spec\n\n```invariant-spec\n{"property":"p","domain":"d","oracle":"T\\u0042D","tests":["t"]}\n```\n',
  );
  let escapedCalls = 0;
  await assert.rejects(
    runEnqueue([...baseCli, '--brief', escapedTbdBrief, '--audit-spec'], {
      exec: async () => { escapedCalls += 1; return '{}'; },
    }),
    /spec_audit_failed:unresolved_placeholder/,
  );
  assert.equal(escapedCalls, 0);
});

test('keyed enqueue confirms the requested root, including replay after claim or completion', async () => {
  const args = [...fieldArgs.slice(0, -1), '--idempotency-key', 'logical-A'];
  const { plan } = await runEnqueue([...args, '--dry-run']);
  const root = state => ({ id: '3', re: null, replyTo: null, channel: 'ops', text: 'T', deleted: false, editedAt: null,
    labels: { ...plan.labels, 'board.task': state }, task: { state } });
  const receipt = (task, extra = {}) => JSON.stringify({ outcome: 'created', task, ...extra });
  let calls = 0;
  const attempt = stdout => runEnqueue(args, { exec: async (_, argv) => {
    calls++;
    assert.deepEqual(argv, plan.argv);
    return stdout;
  } });
  for (const state of ['ready', 'claimed', 'completed', 'blocked', 'waiting', 'failed', 'canceled']) {
    const raw = receipt(root(state));
    assert.equal((await attempt(raw)).stdout, raw);
  }

  const good = root('ready');
  for (const raw of ['not-json', 'null', '{}', receipt(null), receipt(root('unknown')),
    receipt(good, { status: 'error' }), receipt(good, { error: 'conflict' }), receipt(good, { outcome: 'unknown' }),
    ...[{ id: '0' }, { id: 3 }, { channel: 'other' }, { text: 'edited' }, { re: '2' }, { replyTo: '2' },
      { deleted: true }, { editedAt: '2026-10-01T00:00:00Z' }, { task: null }, { labels: null },
      { labels: { 'board.task': 'ready' } }, { labels: { ...good.labels, 'board.task': 'failed' } },
      { labels: { ...good.labels, allowed_paths: 'different/' } }, { labels: { ...good.labels, policy_digest: 'changed' } }].map(patch => receipt({ ...good, ...patch }))]) {
    const before = calls;
    await assert.rejects(attempt(raw), { message: 'enqueue_receipt_unconfirmed' });
    assert.equal(calls, before + 1, 'ambiguous acknowledgement must not cause a second write');
  }
  await assert.rejects(runEnqueue([...args, '--ticket', 'V12-1'], { exec: async (_, args) => {
    assert.equal(args[3], 'ops'); // list only
    return JSON.stringify({ tasks: [{ ...good, labels: { ...good.labels, ticket: 'V12-1' } }] });
  } }), /duplicate_open_ticket/);
});
