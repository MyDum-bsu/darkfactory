import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
