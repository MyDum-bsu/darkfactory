import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { validatePolicyContract } from '../board_pipeline/config-compiler.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = fileURLToPath(new URL('./fleet-switch-role.mjs', import.meta.url));

async function loadSwitchRole() {
  assert.equal(existsSync(CLI_PATH), true, 'ops/fleet-switch-role.mjs must exist');
  return import('./fleet-switch-role.mjs');
}

async function policyFixture(t, extra = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fleet-switch-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wt = join(dir, 'wt');
  const handoff = join(dir, 'handoff');
  const ops = join(dir, 'ops');
  const sw = join(dir, 'switch');
  for (const d of [wt, handoff, ops]) await mkdir(d, { recursive: true });
  await mkdir(sw, { mode: 0o700 });
  const brief = join(ops, 'brief.md');
  const reviewPrompt = join(ops, 'review.md');
  const reviewGate = join(ops, 'gate.json');
  const routes = join(ops, 'routes.json');
  const skill = join(ops, 'logika.md');
  const killSwitch = join(sw, 'pilot.switch');
  await writeFile(brief, 'brief\n');
  await writeFile(reviewPrompt, 'review\n');
  await writeFile(reviewGate, '{}\n');
  await writeFile(routes, '{"routes":[]}\n');
  await writeFile(skill, 'skill\n');
  await writeFile(killSwitch, 'run\n', { mode: 0o600 });
  const policyPath = join(ops, 'policy.json');
  const policy = {
    version: 1,
    scope: 'isolated',
    channel: 'pilot',
    boardUrl: 'http://127.0.0.1:44200/api/board',
    owner: 'owner',
    label: { key: 'queue', value: 'demo' },
    workerRuntime: 'hc',
    waitMs: 5000,
    handoffDir: handoff,
    brief,
    reviewPrompt,
    reviewGate,
    reviewSkillFiles: { logika: skill },
    bb: { provider: 'acp-devin', model: 'swe-2-1-high', project: 'proj_demo', permissionMode: 'full' },
    arbiter: { provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'medium' },
    route: { worktree: wt, base: 'a'.repeat(40), repoId: 'demo', policyVersion: 1, checkProfile: 'unit', finish: 'verified' },
    profiles: {
      unit: {
        branch: 'feat',
        review: { provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'medium', skills: ['logika'] },
        checks: [{ image: `sha256:${'b'.repeat(64)}`, argv: ['true'], cwd: '.', timeoutMs: 10 }],
      },
    },
    ...extra,
  };
  await writeFile(policyPath, JSON.stringify(policy, null, 2), { mode: 0o600 });
  return { dir, ops, policyPath, policy };
}

test('fleet-switch-role upgrades to v2 and switches roles with policyDigestChanged===false on v2', async t => {
  const mod = await loadSwitchRole();
  const { policyPath } = await policyFixture(t);

  // Dry-run --upgrade-v2 leaves policy file untouched.
  const beforeBytes = await readFile(policyPath, 'utf8');
  const dry = await mod.runSwitchRole([
    '--policy', policyPath,
    '--upgrade-v2',
    '--worker', 'devin/swe-2-1-high',
    '--critic', 'devin/claude-opus-5-5-high',
    '--arbiter', 'devin/gpt-6-2-astra-high',
    '--dry-run',
    '--json',
  ]);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.digestVersion, 'v2');
  assert.equal(dry.policyDigestChanged, true);
  assert.equal(dry.targetPath, policyPath);
  assert.equal(await readFile(policyPath, 'utf8'), beforeBytes);

  // Apply --upgrade-v2 writes 0600 atomically.
  const upgraded = await mod.runSwitchRole([
    '--policy', policyPath,
    '--upgrade-v2',
    '--worker', 'devin/swe-2-1-high',
    '--critic', 'devin/claude-opus-5-5-high',
    '--arbiter', 'devin/gpt-6-2-astra-high',
    '--json',
  ]);
  assert.equal(upgraded.dryRun, false);
  assert.equal(upgraded.digestVersion, 'v2');
  assert.deepEqual(upgraded.families, { executor: 'cognition', critic: 'anthropic', arbiter: 'openai' });
  assert.equal((await lstat(policyPath)).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(policyPath, 'utf8'));
  assert.equal(saved.policyDigestVersion, 2);
  assert.equal(saved.bb.project, 'proj_demo');
  assert.equal(saved.bb.permissionMode, 'full');
  assert.deepEqual(saved.profiles.unit.review.skills, ['logika']);

  // Subsequent role switch on v2 keeps policy_digest identical (policyDigestChanged === false).
  const switched = await mod.runSwitchRole([
    '--policy', policyPath,
    '--worker', 'devin/claude-opus-5-5-high',
    '--critic', 'devin/gpt-6-2-astra-high',
    '--arbiter', 'devin/swe-2-1-high',
    '--json',
  ]);
  assert.equal(switched.digestVersion, 'v2');
  assert.equal(switched.beforeDigest, switched.afterDigest);
  assert.equal(switched.policyDigestChanged, false);
  assert.deepEqual(switched.families, { executor: 'anthropic', critic: 'openai', arbiter: 'cognition' });
  assert.equal(switched.before.worker.model, 'swe-2-1-high');
  assert.equal(switched.after.worker.model, 'claude-opus-5-5-high');
});

test('fleet-switch-role writes --routing-file atomically and rejects invalid triads/models before writing', async t => {
  await loadSwitchRole();
  const { ops, policyPath } = await policyFixture(t, { policyDigestVersion: 2 });
  const routingPath = join(ops, 'roles.json');

  // CLI subprocess --routing-file --json.
  const { stdout } = await execFileAsync(process.execPath, [
    CLI_PATH,
    '--policy', policyPath,
    '--routing-file', routingPath,
    '--worker', 'devin/claude-opus-5-5-high',
    '--critic', 'devin/gpt-6-2-astra-high',
    '--arbiter', 'devin/swe-2-1-high',
    '--json',
  ]);
  const out = JSON.parse(stdout);
  assert.equal(out.targetPath, routingPath);
  assert.equal(out.policyDigestChanged, false);
  assert.equal(out.dryRun, false);
  assert.equal((await lstat(routingPath)).mode & 0o777, 0o600);
  const override = JSON.parse(await readFile(routingPath, 'utf8'));
  assert.equal(override.worker.model, 'claude-opus-5-5-high');
  assert.equal(override.critic.model, 'gpt-6-2-astra-high');
  assert.equal(override.arbiter.model, 'swe-2-1-high');
  // Linking into policy.json makes the reported after roles effective on the next launch.
  const linkedPolicy = JSON.parse(await readFile(policyPath, 'utf8'));
  assert.equal(linkedPolicy.roleRoutingPath, routingPath);
  const effectiveAfter = (await validatePolicyContract(linkedPolicy, { policyFile: policyPath })).effectivePolicy;
  assert.equal(effectiveAfter.bb.model, out.after.worker.model);
  assert.equal(effectiveAfter.profiles.unit.review.model, out.after.critic.model);
  assert.equal(effectiveAfter.arbiter.model, out.after.arbiter.model);

  // Subsequent switch on the already-linked routing file updates roles.json without rewriting policy.json.
  const linkedPolicyBytes = await readFile(policyPath, 'utf8');
  const { stdout: secondOutRaw } = await execFileAsync(process.execPath, [
    CLI_PATH,
    '--policy', policyPath,
    '--routing-file', routingPath,
    '--worker', 'devin/gpt-6-2-astra-high',
    '--critic', 'devin/swe-2-1-high',
    '--arbiter', 'devin/claude-opus-5-5-high',
    '--json',
  ]);
  const secondOut = JSON.parse(secondOutRaw);
  assert.equal(secondOut.policyDigestChanged, false);
  assert.equal(await readFile(policyPath, 'utf8'), linkedPolicyBytes);
  const effectiveSecond = (await validatePolicyContract(
    JSON.parse(await readFile(policyPath, 'utf8')),
    { policyFile: policyPath },
  )).effectivePolicy;
  assert.equal(effectiveSecond.bb.model, 'gpt-6-2-astra-high');
  assert.equal(effectiveSecond.profiles.unit.review.model, 'swe-2-1-high');
  assert.equal(effectiveSecond.arbiter.model, 'claude-opus-5-5-high');

  // Switching a role on a policy that already has roleRoutingPath (without passing --routing-file) updates the linked routing file so the switch takes effect.
  const { stdout: implicitOutRaw } = await execFileAsync(process.execPath, [
    CLI_PATH,
    '--policy', policyPath,
    '--worker', 'devin/claude-opus-5-5-high',
    '--critic', 'devin/gpt-6-2-astra-high',
    '--arbiter', 'devin/swe-2-1-high',
    '--json',
  ]);
  const implicitOut = JSON.parse(implicitOutRaw);
  assert.equal(implicitOut.targetPath, routingPath);
  assert.equal(implicitOut.policyDigestChanged, false);
  const effectiveImplicit = (await validatePolicyContract(
    JSON.parse(await readFile(policyPath, 'utf8')),
    { policyFile: policyPath },
  )).effectivePolicy;
  assert.equal(effectiveImplicit.bb.model, 'claude-opus-5-5-high');
  assert.equal(effectiveImplicit.profiles.unit.review.model, 'gpt-6-2-astra-high');
  assert.equal(effectiveImplicit.arbiter.model, 'swe-2-1-high');

  // Same-family collision fails with exit 2 and never touches routingPath.
  const beforeRouting = await readFile(routingPath, 'utf8');
  await assert.rejects(
    execFileAsync(process.execPath, [
      CLI_PATH,
      '--policy', policyPath,
      '--routing-file', routingPath,
      '--worker', 'devin/claude-opus-5-5-high',
      '--critic', 'devin/claude-sonnet-5-5-high',
      '--arbiter', 'devin/swe-2-1-high',
    ]),
    err => err.code === 2 && /review_same_family/.test(err.stderr),
  );
  assert.equal(await readFile(routingPath, 'utf8'), beforeRouting);
});

test('fleet-switch-role covers parseRoleSpec variants, --upgrade-v2 with --routing-file, corrupted routing fail-closed, path boundary, and human output', async t => {
  const mod = await loadSwitchRole();
  // parseRoleSpec supports slash, @reasoningLevel, JSON object, and critic/arbiter defaults.
  assert.deepEqual(mod.parseRoleSpec('devin/claude-opus-5-5-high', 'critic'), {
    provider: 'devin', model: 'claude-opus-5-5-high', reasoningLevel: 'high',
  });
  assert.deepEqual(mod.parseRoleSpec('openai/gpt-6.2-sol', 'critic'), {
    provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'medium',
  });
  assert.deepEqual(mod.parseRoleSpec('zcode/glm-5.3-flash', 'critic'), {
    provider: 'zcode', model: 'glm-5.3-flash', reasoningLevel: 'medium',
  });
  assert.deepEqual(mod.parseRoleSpec('opencode-go/deepseek-v4.1-flash', 'critic'), {
    provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningLevel: 'high',
  });
  assert.deepEqual(mod.parseRoleSpec('agy/claude-opus-5.5', 'arbiter'), {
    provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium',
  });
  assert.deepEqual(mod.parseRoleSpec('openai/gpt-6.2-sol@high', 'arbiter'), {
    provider: 'openai', model: 'gpt-6.2-sol', reasoningLevel: 'high',
  });
  assert.deepEqual(mod.parseRoleSpec('{"provider":"google","model":"gemini-4-neon"}', 'arbiter'), {
    provider: 'google', model: 'gemini-4-neon', reasoningLevel: 'high',
  });
  for (const bad of ['', 'no-slash', 'bad/', '/model', '{broken', '{"provider":"a","model":"b","extra":1}']) {
    assert.throws(() => mod.parseRoleSpec(bad, 'critic'), /role_spec_invalid/);
  }

  // Error guards for missing policy / no flags.
  await assert.rejects(mod.runSwitchRole([]), /policy_required/);
  const { dir, ops, policyPath } = await policyFixture(t);
  await assert.rejects(mod.runSwitchRole(['--policy', policyPath]), /no_role_change_specified/);

  // --routing-file inside worktree or handoff is rejected before writing.
  await assert.rejects(mod.runSwitchRole([
    '--policy', policyPath, '--routing-file', join(dir, 'wt', 'roles.json'),
    '--worker', 'devin/claude-opus-5-5-high',
  ]), /path_inside_worktree/);
  await assert.rejects(mod.runSwitchRole([
    '--policy', policyPath, '--routing-file', join(dir, 'handoff', 'roles.json'),
    '--worker', 'devin/claude-opus-5-5-high',
  ]), /path_inside_worktree/);

  // Sibling routing file in the common parent of wt and handoff is outside both writable dirs and must be accepted.
  const siblingRouting = join(dir, 'sibling-roles.json');
  const siblingRes = await mod.runSwitchRole([
    '--policy', policyPath,
    '--routing-file', siblingRouting,
    '--worker', 'devin/claude-opus-5-5-high',
    '--critic', 'devin/gpt-6-2-astra-high',
    '--arbiter', 'devin/swe-2-1-high',
  ]);
  assert.equal(siblingRes.targetPath, siblingRouting);
  const siblingLoaded = (await validatePolicyContract(
    JSON.parse(await readFile(policyPath, 'utf8')),
    { policyFile: policyPath },
  )).effectivePolicy;
  assert.equal(siblingLoaded.bb.model, 'claude-opus-5-5-high');

  // --upgrade-v2 with --routing-file links roleRoutingPath into policy.json and writes roles.json atomically.
  const routingPath = join(ops, 'linked-roles.json');
  const upgraded = await mod.runSwitchRole([
    '--policy', policyPath,
    '--upgrade-v2',
    '--routing-file', routingPath,
    '--worker', 'devin/claude-opus-5-5-high',
    '--critic', 'devin/gpt-6-2-astra-high',
    '--arbiter', 'devin/swe-2-1-high',
  ]);
  assert.equal(upgraded.digestVersion, 'v2');
  assert.equal(upgraded.targetPath, routingPath);
  const linkedPolicy = JSON.parse(await readFile(policyPath, 'utf8'));
  assert.equal(linkedPolicy.roleRoutingPath, routingPath);
  assert.equal(linkedPolicy.policyDigestVersion, 2);

  // Subsequent switch on routing-file (without --upgrade-v2, and even if policyDigestVersion omitted) keeps v2 digest unchanged.
  delete linkedPolicy.policyDigestVersion;
  await writeFile(policyPath, JSON.stringify(linkedPolicy, null, 2), { mode: 0o600 });
  const repeat = await mod.runSwitchRole([
    '--policy', policyPath,
    '--routing-file', routingPath,
    '--worker', 'devin/swe-2-1-high',
    '--critic', 'devin/claude-opus-5-5-high',
    '--arbiter', 'devin/gpt-6-2-astra-high',
  ]);
  assert.equal(repeat.digestVersion, 'v2');
  assert.equal(repeat.policyDigestChanged, false);

  // Human-readable output (without --json) exits 0 and prints summary.
  const { stdout: humanOut } = await execFileAsync(process.execPath, [
    CLI_PATH, '--policy', policyPath, '--routing-file', routingPath,
    '--worker', 'devin/swe-2-1-high', '--dry-run',
  ]);
  assert.match(humanOut, /digest \(v2\):/);
  assert.match(humanOut, /\(changed=false\)/);

  // Corrupted existing routing file fails closed (never silently overwritten).
  await writeFile(routingPath, '{corrupted', { mode: 0o600 });
  await assert.rejects(mod.runSwitchRole([
    '--policy', policyPath, '--routing-file', routingPath,
    '--worker', 'devin/claude-opus-5-5-high',
  ]), /role_routing_invalid/);
});
