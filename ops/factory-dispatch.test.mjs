import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { launchProject, loadFleet } from './factory-dispatch.mjs';

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-dispatch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoDir = join(root, 'repo');
  const worktree = join(root, 'slot');
  const state = join(root, 'state');
  const handoffDir = join(root, 'handoff');
  const switchDir = join(root, 'switch-dir');
  await mkdir(repoDir);
  await mkdir(state);
  await mkdir(handoffDir);
  await mkdir(switchDir);
  await chmod(switchDir, 0o700);
  const git = (...args) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' });
  execFileSync('git', ['init', '-q', repoDir], { stdio: 'pipe' });
  git('-c', 'user.name=Fixture', '-c', 'user.email=t@example.org', 'commit', '-qm', 'base', '--allow-empty');
  git('worktree', 'add', '--detach', worktree);

  const docsPath = join(root, 'docs.json');
  const policyPath = join(root, 'policy.json');
  const fleetPath = join(root, 'fleet.yaml');
  const project = {
    repo_id: 'darkfactory', repo_dir: repoDir, herdr_space_name: 'Darkfactory',
    channel: 'darkfactory', policy: policyPath, state, worktree,
  };
  const policy = model => ({
    scope: 'pilot', channel: project.channel, owner: 'lead',
    boardUrl: 'http://127.0.0.1:44100/api/board',
    pilot: { enabled: true, killSwitch: join(switchDir, 'run') },
    label: { key: 'queue', value: 'df-v12' },
    route: { repoId: project.repo_id, worktree, checkProfile: 'node', finish: 'verified' },
    bb: { provider: 'pi', model }, handoffDir,
  });
  const writePolicy = value => writeFile(policyPath, typeof value === 'string' ? value : JSON.stringify(value));
  await writePolicy(policy('model-a'));
  await writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces: [
    { id: 'space-darkfactory', name: project.herdr_space_name, folder: repoDir },
  ] } } }));
  await writeFile(fleetPath, JSON.stringify({ projects: [project] }));
  return { root, project, policy, policyPath, fleetPath, docsPath, writePolicy };
}

async function captureStderr(fn) {
  const lines = [];
  const original = console.error;
  console.error = line => lines.push(String(line));
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
  }
}

test('between cards a changed valid policy is reloaded and used for the next launch', async t => {
  const f = await fixture(t);
  const fleet = await loadFleet(f.fleetPath, { allowLive: true });
  const [project] = fleet.projects;
  const before = project.bytes;
  await f.writePolicy(f.policy('model-b'));

  const calls = [];
  const { lines } = await captureStderr(() => launchProject(project, {
    allowLive: true,
    docsPath: f.docsPath,
    factory: async argv => { calls.push(argv); },
  }));

  assert.notEqual(project.bytes, before);
  assert.equal(project.policyData.bb.model, 'model-b');
  assert.deepEqual(lines, ['darkfactory: fleet_policy_reloaded']);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 8), [
    '--runtime', 'hc', '--daemon', '--provider', 'pi', '--model', 'model-b', '--policy',
  ]);
});

test('a corrupt or inconsistent reload fails closed before any controller launch', async t => {
  const f = await fixture(t);
  const fleet = await loadFleet(f.fleetPath, { allowLive: true });
  const [project] = fleet.projects;
  const originalBytes = project.bytes;

  for (const bad of [
    '{not json',
    JSON.stringify({ ...f.policy('model-c'), route: { ...f.policy('model-c').route, repoId: 'other' } }),
    JSON.stringify({ ...f.policy('model-c'), bb: { provider: 'pi' } }),
  ]) {
    await f.writePolicy(bad);
    const before = project.bytes;
    const beforeData = project.policyData;
    await assert.rejects(launchProject(project, {
      allowLive: true,
      docsPath: f.docsPath,
      factory: assert.fail,
    }), /fleet_policy_invalid/);
    assert.equal(project.bytes, before);
    assert.equal(project.policyData, beforeData);
    await f.writePolicy(f.policy('model-a'));
    project.bytes = originalBytes;
    project.policyData = fleet.projects[0].policyData;
  }
});
