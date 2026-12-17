import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isAllowlistedPushRemote, promoteProject, scanDiffForSecrets } from './df-auto-promote.mjs';

const CLI = fileURLToPath(new URL('./df-auto-promote.mjs', import.meta.url));
const OLD_SHA = '1'.repeat(40);
const NEW_SHA = '2'.repeat(40);
const FIXED_NOW = () => '2026-12-09T07:00:00.000Z';

function createMockEnv(overrides = {}) {
  const gitCalls = [];
  const cmdCalls = [];
  const state = {
    busy: false,
    statusOut: '',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    isAncestor: true,
    diffOut: 'diff --git a/a.js b/a.js\n+export const ok = true;\n',
    headBranch: 'main',
    remoteUrl: 'git@github.com:amidrent/darkfactory.git',
    remoteOk: true,
    checkoutOk: true,
    ffOk: true,
    resetOk: true,
    pushOk: true,
    deployOk: true,
    smokeOk: true,
    rollbackOk: true,
    fetchOk: true,
    fetchPushOk: true,
    remoteSha: null,
    localRemoteBranchSha: null,
    ...overrides,
  };

  const deps = {
    now: FIXED_NOW,
    isBusy: async () => {
      if (state.busyError) throw state.busyError;
      return state.busy;
    },
    execGit: async (repoDir, args) => {
      gitCalls.push({ repoDir, args });
      const [cmd] = args;
      if (cmd === 'fetch') {
        const ok = args.length === 2 ? state.fetchOk : state.fetchPushOk;
        return { ok, code: ok ? 0 : 1, stdout: '', stderr: ok ? '' : 'fetch failed' };
      }
      if (cmd === 'status') return { ok: state.statusOk ?? true, code: 0, stdout: state.statusOut, stderr: '' };
      if (cmd === 'rev-parse' && args[1] === '--verify') {
        const ref = args[2];
        const targetBranch = state.targetBranch ?? 'main';
        const pushBranch = state.pushBranch ?? targetBranch;
        const shortRemoteRef = `${state.pushRemote ?? 'origin'}/${pushBranch}`;
        const fullRemoteRef = `refs/remotes/${shortRemoteRef}`;
        if (ref === fullRemoteRef) {
          const exists = state.remoteSha !== null && state.remoteSha !== undefined;
          return { ok: exists, code: exists ? 0 : 128, stdout: exists ? `${state.remoteSha}\n` : '', stderr: exists ? '' : 'missing remote ref' };
        }
        if (ref === shortRemoteRef) {
          const hasLocalShadow = state.localRemoteBranchSha !== null && state.localRemoteBranchSha !== undefined;
          const sha = hasLocalShadow ? state.localRemoteBranchSha : state.remoteSha;
          const exists = sha !== null && sha !== undefined;
          return { ok: exists, code: exists ? 0 : 128, stdout: exists ? `${sha}\n` : '', stderr: exists ? '' : 'missing remote ref' };
        }
        if (ref === targetBranch) return { ok: Boolean(state.oldSha), code: state.oldSha ? 0 : 128, stdout: state.oldSha ? `${state.oldSha}\n` : '', stderr: state.oldSha ? '' : 'bad target' };
        if (ref === (state.integrationRef ?? 'darkfactory/integration')) return { ok: Boolean(state.newSha), code: state.newSha ? 0 : 128, stdout: state.newSha ? `${state.newSha}\n` : '', stderr: state.newSha ? '' : 'bad integration' };
      }
      if (cmd === 'rev-parse' && args[1] === '--abbrev-ref') return { ok: true, code: 0, stdout: `${state.headBranch}\n`, stderr: '' };
      if (cmd === 'merge-base') return { ok: state.isAncestor, code: state.isAncestor ? 0 : 1, stdout: '', stderr: '' };
      if (cmd === 'diff') return { ok: state.diffOk ?? true, code: 0, stdout: state.diffOut, stderr: '' };
      if (cmd === 'checkout') {
        if (!state.checkoutOk) return { ok: false, code: 1, stdout: '', stderr: 'checkout failed' };
        state.headBranch = args[1];
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'merge') {
        if (!state.ffOk) return { ok: false, code: 1, stdout: '', stderr: 'ff failed' };
        state.oldSha = args[2];
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'reset') {
        if (!state.resetOk) return { ok: false, code: 1, stdout: '', stderr: 'reset failed' };
        state.oldSha = args[2];
        return { ok: true, code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'remote') {
        return { ok: state.remoteOk, code: state.remoteOk ? 0 : 2, stdout: state.remoteOk ? `${state.remoteUrl}\n` : '', stderr: state.remoteOk ? '' : 'no remote' };
      }
      if (cmd === 'push') {
        if (state.pushOk) {
          const targetBranch = state.targetBranch ?? 'main';
          const pushBranch = state.pushBranch ?? targetBranch;
          const [, dstBranch = args[2]] = args[2].split(':');
          if (dstBranch === pushBranch) state.remoteSha = state.oldSha;
        }
        return { ok: state.pushOk, code: state.pushOk ? 0 : 1, stdout: '', stderr: state.pushOk ? '' : 'push rejected' };
      }
      throw new Error(`unexpected git args: ${args.join(' ')}`);
    },
    runCmd: async (repoDir, cmd) => {
      cmdCalls.push({ repoDir, cmd });
      if (cmd === 'deploy-app') return { ok: state.deployOk, code: state.deployOk ? 0 : 1, stdout: '', stderr: state.deployOk ? '' : 'deploy boom' };
      if (cmd === 'smoke-app') return { ok: state.smokeOk, code: state.smokeOk ? 0 : 1, stdout: '', stderr: state.smokeOk ? '' : 'smoke red' };
      if (cmd === 'rollback-app') return { ok: state.rollbackOk, code: state.rollbackOk ? 0 : 1, stdout: '', stderr: state.rollbackOk ? '' : 'rollback failed' };
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
  };

  return { state, deps, gitCalls, cmdCalls };
}

function createCatchupEnv(overrides = {}) {
  return createMockEnv({ oldSha: NEW_SHA, newSha: NEW_SHA, remoteSha: OLD_SHA, ...overrides });
}

test('isAllowlistedPushRemote enforces strict amidrent SSH allowlist and denylist', () => {
  for (const okUrl of [
    'git@github.com:amidrent/darkfactory.git',
    'git@github.com:amidrent/darkfactory',
    'git@github.com:amidrent/my_app-2.0.git',
    'git@github.com:amidrent/service.v1',
  ]) {
    assert.equal(isAllowlistedPushRemote(okUrl), true, `expected allowlisted: ${okUrl}`);
  }

  for (const badUrl of [
    'git@github.com:amidrent/moml-course.git',
    'git@github.com:amidrent/moml-course',
    'git@github.com:amidrent/MOML-COURSE.git',
    'git@github.com:amidrent/moml-course.git.git',
    'git@github.com:amidrent/optimization.git',
    'git@github.com:amidrent/optimization',
    'git@github.com:amidrent/Optimization.git',
    'git@github.com:amidrent/personal-intel.git',
    'git@github.com:amidrent/personal-intel',
    'git@github.com:amidrent/PERSONAL-INTEL.git',
    'git@github.com:smixs/iva-agent.git',
    'git@github.com:AMIDRENT/darkfactory.git',
    'git@github.com:MyDum-bsu/darkfactory.git',
    'https://github.com/amidrent/darkfactory.git',
    'ssh://git@github.com/amidrent/darkfactory.git',
    'git@github.com:amidrent/darkfactory/sub.git',
    'git@github.com:amidrent/.git',
    'git@github.com:amidrent/..',
    'git@github.com:amidrent/darkfactory.git\n',
    ' git@github.com:amidrent/darkfactory.git',
    '',
    null,
    undefined,
    123,
    {},
  ]) {
    assert.equal(isAllowlistedPushRemote(badUrl), false, `expected rejected: ${String(badUrl)}`);
  }
});

test('scanDiffForSecrets passes clean diffs, ignores removed lines and +++ headers, and never echoes secret values', () => {
  const google = `AIza${'A1b2C3d4E5f6G7h8I9j0'}`;
  const skKey = `sk-${'abcdef0123456789'}`;
  const ghp = `ghp_${'0123456789abcdefghij'}`;
  const pem = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
  const slack = ['xoxb', '1234567890', 'abcdef'].join('-');

  assert.deepEqual(scanDiffForSecrets(''), { ok: true, matches: [] });
  assert.deepEqual(scanDiffForSecrets(null), { ok: false, matches: ['invalid_diff_input'] });
  assert.deepEqual(scanDiffForSecrets(undefined), { ok: false, matches: ['invalid_diff_input'] });

  const cleanAndRemoved = [
    'diff --git a/app.mjs b/app.mjs',
    '--- a/app.mjs',
    `+++ b/${google}.mjs`,
    '@@ -1,4 +1,4 @@',
    `-${google}`,
    `-${skKey}`,
    `-${ghp}`,
    `-${pem}`,
    `-${slack}`,
    ` const unchanged = "${google}";`,
    '+const shortAiza = "AIza1234567890123456789";',
    '+const shortSk = "sk-123456789012345";',
    '+const shortGhp = "ghp_1234567890123456789";',
    '+const safe = "hello world";',
  ].join('\n');
  assert.deepEqual(scanDiffForSecrets(cleanAndRemoved), { ok: true, matches: [] });

  const leaky = [
    'diff --git a/secrets.txt b/secrets.txt',
    `+++ b/${google}`,
    `+g=${google}`,
    `+s=${skKey}`,
    `+p=${ghp}`,
    `+${pem}`,
    `+x=${slack}`,
    `+++${skKey}`,
  ].join('\r\n');

  const first = scanDiffForSecrets(leaky);
  const second = scanDiffForSecrets(leaky);
  assert.deepEqual(first, second);
  assert.equal(first.ok, false);
  assert.deepEqual(first.matches, [
    'google_api_key:line_3',
    'sk_secret_key:line_4',
    'github_pat:line_5',
    'private_key:line_6',
    'slack_token:line_7',
    'sk_secret_key:line_8',
  ]);
  const serialized = JSON.stringify(first);
  for (const rawSecret of [google, skKey, ghp, pem, slack]) {
    assert.equal(serialized.includes(rawSecret), false, 'raw secret value must never be echoed');
  }

  // Unified-diff hunk: added line starting with "++ " appears as "+++ " and must be scanned.
  const skP0 = `sk-${'abcdefghijklmnop'}`;
  const plusSpaceInHunk = [
    'diff --git a/x.txt b/x.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/x.txt',
    '@@ -0,0 +1 @@',
    `+++ ${skP0}`,
    '',
  ].join('\n');
  const p0Res = scanDiffForSecrets(plusSpaceInHunk);
  assert.deepEqual(p0Res, { ok: false, matches: ['sk_secret_key:line_6'] });
  assert.equal(JSON.stringify(p0Res).includes(skP0), false);

  // Inside a hunk: context line, deleted "--- foo", "\ No newline", empty context line, and "+++ b/..." must stay in hunk.
  const trickyHunk = [
    'diff --git a/x.txt b/x.txt',
    '--- a/x.txt',
    '+++ b/x.txt',
    '@@ -1,4 +1,5 @@',
    ' context before',
    '--- foo',
    '\\ No newline at end of file',
    '',
    `+++ b/fake ${skP0}`,
    `+++ ${ghp}`,
  ].join('\n');
  assert.deepEqual(scanDiffForSecrets(trickyHunk), {
    ok: false,
    matches: ['sk_secret_key:line_9', 'github_pat:line_10'],
  });

  // Multi-file git diff and diff -u: file headers after completed hunks must be ignored while hunk content is scanned.
  const multiGitDiff = [
    'diff --git a/x.txt b/x.txt',
    '--- /dev/null',
    '+++ b/x.txt',
    '@@ -0,0 +1 @@',
    `+++ ${skP0}`,
    `diff --git a/${google} b/${google}`,
    '--- /dev/null',
    `+++ b/${google}`,
    '@@ -0,0 +1 @@',
    '+const clean = true;',
  ].join('\n');
  assert.deepEqual(scanDiffForSecrets(multiGitDiff), { ok: false, matches: ['sk_secret_key:line_5'] });

  const multiUnifiedNoGit = [
    '--- a/x.txt',
    '+++ b/x.txt',
    '@@ -1,2 +1,2 @@',
    ' ctx',
    '-old',
    '+new',
    '--- a/y.txt',
    `+++ b/${google}`,
    '@@ -1 +0,0 @@',
    '-gone',
    '--- /dev/null',
    `+++ b/${ghp}`,
    '@@ -0,0 +1 @@',
    '+ok',
  ].join('\n');
  assert.deepEqual(scanDiffForSecrets(multiUnifiedNoGit), { ok: true, matches: [] });

  assert.deepEqual(scanDiffForSecrets(`+++\n+++ b/${skP0}\n+safe\n`), { ok: true, matches: [] });
});

test('promoteProject validates spec and fails closed before calling any dependencies', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv();
  let busyCalled = false;
  deps.isBusy = async () => { busyCalled = true; return false; };

  for (const badSpec of [
    null,
    undefined,
    [],
    {},
    { name: '', repoDir: '/repo' },
    { name: 'proj', repoDir: '   ' },
    { name: 'proj', repoDir: '/repo', targetBranch: '--force' },
    { name: 'proj', repoDir: '/repo', integrationRef: 'main..other' },
    { name: 'proj', repoDir: '/repo', pushRemote: '-origin' },
    { name: 'proj', repoDir: '/repo', fetchRemote: 'worker..bad' },
    { name: 'proj', repoDir: '/repo', fetchRemote: '-worker' },
    { name: 'proj', repoDir: '/repo', pushBranch: '--upload-pack=evil' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'main..release' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'main:refs/heads/staging' },
    { name: 'proj', repoDir: '/repo', pushBranch: '+main' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'refs/heads/main' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release~1' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release^x' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release?x' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release*x' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release[x' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release\\x' },
    { name: 'proj', repoDir: '/repo', pushBranch: '/release' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release/' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release//x' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release.' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release/.x' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release/x.lock' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'release@{x' },
    { name: 'proj', repoDir: '/repo', pushBranch: '@' },
    { name: 'proj', repoDir: '/repo', pushBranch: 'HEAD' },
    { name: 'proj', repoDir: '/repo', targetBranch: '+main', pushAllowed: true },
    { name: 'proj', repoDir: '/repo', targetBranch: 'main..other' },
    { name: 'proj', repoDir: '/repo', targetBranch: 'bad ref' },
    { name: 'proj', repoDir: '/repo', targetBranch: 42 },
    { name: 'proj', repoDir: '/repo', pushAllowed: 'true' },
    { name: 'proj', repoDir: '/repo', deployCmd: '   ' },
    { name: 'proj', repoDir: '/repo', smokeCmd: [] },
    { name: 'proj', repoDir: '/repo', smokeCmd: ['sh', ''] },
    { name: 'proj', repoDir: '/repo', rollbackCmd: [123] },
  ]) {
    await assert.rejects(() => promoteProject(badSpec, deps), { code: 'invalid_spec' });
  }
  assert.equal(busyCalled, false);
  assert.equal(gitCalls.length, 0);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject rejects a refspec-shaped pushBranch before any fetch in dryRun', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv();
  await assert.rejects(() => promoteProject({
    name: 'df',
    repoDir: '/repo',
    fetchRemote: 'worker',
    pushAllowed: true,
    pushBranch: 'main:refs/heads/staging',
  }, { ...deps, dryRun: true }), { code: 'invalid_spec' });
  assert.equal(gitCalls.length, 0);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject rejects ambiguous targetBranch push sources before any git call', async () => {
  for (const targetBranch of ['+topic', 'main~1', 'main^0', 'foo:bar', 'refs/heads/main~1', 'refs/heads/a:b', 'HEAD', '@', 'topic@{1}', '+refs/heads/main']) {
    const { deps, gitCalls, cmdCalls } = createMockEnv();
    await assert.rejects(
      () => promoteProject({ name: 'df', repoDir: '/repo', targetBranch, pushBranch: 'main', pushAllowed: true }, deps),
      { code: 'invalid_spec' },
      `expected invalid_spec for targetBranch: ${targetBranch}`,
    );
    assert.equal(gitCalls.length, 0);
    assert.equal(cmdCalls.length, 0);
  }
});

test('promoteProject accepts a fully qualified refs/heads targetBranch for local-only up_to_date', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({
    targetBranch: 'refs/heads/main',
    integrationRef: 'refs/heads/main',
    oldSha: OLD_SHA,
    newSha: OLD_SHA,
  });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    targetBranch: 'refs/heads/main',
    integrationRef: 'refs/heads/main',
  }, deps);
  assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: OLD_SHA, timestamp: FIXED_NOW() });
  assert.equal(gitCalls.some(c => ['merge', 'checkout', 'reset', 'push'].includes(c.args[0])), false);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject accepts a plus-prefixed targetBranch for local-only up_to_date when push is disabled', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({
    targetBranch: '+topic',
    integrationRef: '+topic',
    oldSha: OLD_SHA,
    newSha: OLD_SHA,
  });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    targetBranch: '+topic',
    integrationRef: '+topic',
    pushBranch: 'main',
    pushAllowed: false,
  }, deps);
  assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: OLD_SHA, timestamp: FIXED_NOW() });
  assert.equal(gitCalls.some(c => ['merge', 'checkout', 'reset', 'push'].includes(c.args[0])), false);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject promotes a plus-prefixed targetBranch locally without pushing when push is disabled', async () => {
  const env = createMockEnv({ targetBranch: '+topic' });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    targetBranch: '+topic',
  }, env.deps);
  assert.equal(res.status, 'promoted');
  assert.equal(env.gitCalls.some(c => c.args[0] === 'push'), false);
  assert.deepEqual(env.gitCalls.find(c => c.args[0] === 'checkout').args, ['checkout', '+topic']);
});

test('promoteProject rejects a plus-prefixed targetBranch when push is enabled even if refs already match', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({
    targetBranch: '+topic',
    integrationRef: '+topic',
    oldSha: OLD_SHA,
    newSha: OLD_SHA,
  });
  await assert.rejects(
    () => promoteProject({
      name: 'df',
      repoDir: '/repo',
      targetBranch: '+topic',
      integrationRef: '+topic',
      pushBranch: 'main',
      pushAllowed: true,
    }, deps),
    { code: 'invalid_spec' },
  );
  assert.equal(gitCalls.length, 0);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject pushes a fully qualified targetBranch source with an unambiguous refspec', async () => {
  const env = createMockEnv({ targetBranch: 'refs/heads/main' });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    targetBranch: 'refs/heads/main',
    pushBranch: 'main',
    pushAllowed: true,
  }, env.deps);
  assert.equal(res.status, 'promoted_and_pushed');
  assert.deepEqual(env.gitCalls.find(c => c.args[0] === 'push').args, ['push', 'origin', 'refs/heads/main:main']);

  const strictEnv = createMockEnv({ targetBranch: 'refs/heads/main' });
  await assert.rejects(
    () => promoteProject({
      name: 'df',
      repoDir: '/repo',
      targetBranch: 'refs/heads/main',
      pushBranch: 'refs/heads/main',
      pushAllowed: true,
    }, strictEnv.deps),
    { code: 'invalid_spec' },
  );
  assert.equal(strictEnv.gitCalls.length, 0);
});

test('promoteProject returns deferred_busy with zero mutations when busy', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({ busy: true });
  const res = await promoteProject({ name: 'df', repoDir: '/repo', deployCmd: 'deploy-app', pushAllowed: true }, deps);
  assert.deepEqual(res, { name: 'df', status: 'deferred_busy', timestamp: FIXED_NOW() });
  assert.equal(gitCalls.length, 0);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject returns blocked_dirty_worktree with zero mutations when tree is dirty', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({ statusOut: ' M ops/file.mjs\n' });
  const res = await promoteProject({ name: 'df', repoDir: '/repo', deployCmd: 'deploy-app' }, deps);
  assert.deepEqual(res, { name: 'df', status: 'blocked_dirty_worktree', timestamp: FIXED_NOW() });
  assert.deepEqual(gitCalls.map(c => c.args), [['status', '--porcelain']]);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject fails closed on busy-check, git status, ref, tool, or git diff errors', async () => {
  const busyErr = createMockEnv({ busyError: new Error('probe down') });
  assert.equal((await promoteProject({ name: 'df', repoDir: '/repo' }, busyErr.deps)).status, 'error');
  assert.equal(busyErr.gitCalls.length, 0);

  const statusErr = createMockEnv({ statusOk: false, statusOut: '' });
  const statusRes = await promoteProject({ name: 'df', repoDir: '/repo' }, statusErr.deps);
  assert.equal(statusRes.status, 'error');
  assert.equal(statusRes.error, 'git_status_failed');
  assert.equal(statusErr.gitCalls.length, 1);

  const badOld = createMockEnv({ oldSha: 'not-a-sha' });
  assert.equal((await promoteProject({ name: 'df', repoDir: '/repo' }, badOld.deps)).status, 'error');

  const badNew = createMockEnv({ newSha: 'short' });
  assert.equal((await promoteProject({ name: 'df', repoDir: '/repo' }, badNew.deps)).status, 'error');

  const diffErr = createMockEnv({ diffOk: false, diffOut: '' });
  assert.equal((await promoteProject({ name: 'df', repoDir: '/repo' }, diffErr.deps)).status, 'error');
  assert.equal(diffErr.gitCalls.some(c => c.args[0] === 'merge'), false);

  const nullToolRes = await promoteProject({ name: 'df', repoDir: '/repo' }, {
    now: () => 1700000000000,
    isBusy: async () => false,
    execGit: async () => null,
  });
  assert.equal(nullToolRes.status, 'error');
  assert.equal(nullToolRes.error, 'invalid_tool_result');
  assert.equal(nullToolRes.timestamp, '2023-11-14T22:13:20.000Z');

  const throwToolRes = await promoteProject({ name: 'df', repoDir: '/repo' }, {
    now: FIXED_NOW,
    isBusy: async () => false,
    execGit: async () => { throw new Error('git crashed'); },
  });
  assert.equal(throwToolRes.status, 'error');
  assert.equal(throwToolRes.error, 'git crashed');

  const strToolRes = await promoteProject({ name: 'df', repoDir: '/repo' }, {
    now: FIXED_NOW,
    isBusy: async () => false,
    execGit: async (_dir, args) => (args[0] === 'status' ? '' : `${OLD_SHA}\n`),
  });
  assert.equal(strToolRes.status, 'up_to_date');
});

test('promoteProject dryRun previews cleanly and rejects disallowed remotes with zero mutations', async () => {
  const cleanEnv = createMockEnv({ remoteUrl: 'git@github.com:amidrent/darkfactory.git' });
  const preview = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, { ...cleanEnv.deps, dryRun: true });
  assert.deepEqual(preview, { name: 'df', status: 'dry_run', oldSha: OLD_SHA, newSha: NEW_SHA, wouldPush: true, timestamp: FIXED_NOW() });
  assert.equal(cleanEnv.gitCalls.some(c => ['checkout', 'merge', 'reset', 'push'].includes(c.args[0])), false);

  const blockedEnv = createMockEnv({ remoteUrl: '' });
  const blocked = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, { ...blockedEnv.deps, dryRun: true });
  assert.deepEqual(blocked, { name: 'df', status: 'blocked_remote_not_allowlisted', oldSha: OLD_SHA, newSha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.equal(blockedEnv.gitCalls.some(c => ['checkout', 'merge', 'reset', 'push'].includes(c.args[0])), false);

  const noPushEnv = createMockEnv({ remoteUrl: 'git@github.com:smixs/iva-agent.git' });
  const noPush = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: false }, { ...noPushEnv.deps, dryRun: true });
  assert.deepEqual(noPush, { name: 'df', status: 'dry_run', oldSha: OLD_SHA, newSha: NEW_SHA, wouldPush: false, timestamp: FIXED_NOW() });
});

test('promoteProject returns up_to_date when targetBranch equals integrationRef', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({ oldSha: OLD_SHA, newSha: OLD_SHA });
  const res = await promoteProject({ name: 'df', repoDir: '/repo' }, deps);
  assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: OLD_SHA, timestamp: FIXED_NOW() });
  assert.equal(gitCalls.some(c => ['merge', 'checkout', 'reset', 'push'].includes(c.args[0])), false);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject fetches input remote before resolution and defers when unreachable', async () => {
  const okEnv = createMockEnv({ fetchPushOk: false });
  const okRes = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    fetchRemote: 'worker',
    pushRemote: 'origin',
    pushBranch: 'release',
    pushAllowed: true,
  }, okEnv.deps);
  assert.equal(okRes.status, 'promoted_and_pushed');
  assert.deepEqual(okEnv.gitCalls.slice(0, 2).map(c => c.args), [
    ['fetch', 'worker'],
    ['fetch', 'origin', 'release'],
  ]);
  assert.equal(okEnv.gitCalls[2].args[0], 'status');
  assert.deepEqual(okEnv.gitCalls.find(c => c.args[0] === 'push').args, ['push', 'origin', 'main:release']);

  const noPushEnv = createMockEnv();
  const noPushRes = await promoteProject({ name: 'df', repoDir: '/repo', fetchRemote: 'worker' }, noPushEnv.deps);
  assert.equal(noPushRes.status, 'promoted');
  assert.deepEqual(noPushEnv.gitCalls.filter(c => c.args[0] === 'fetch').map(c => c.args), [['fetch', 'worker']]);

  const failEnv = createMockEnv({ fetchOk: false });
  const failRes = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    fetchRemote: 'worker',
    pushAllowed: true,
  }, failEnv.deps);
  assert.deepEqual(failRes, { name: 'df', status: 'deferred_fetch_unreachable', timestamp: FIXED_NOW() });
  assert.deepEqual(failEnv.gitCalls.map(c => c.args), [['fetch', 'worker']]);
  assert.equal(failEnv.cmdCalls.length, 0);
});

test('promoteProject pushes targetBranch to pushBranch with the exact cross-branch refspec', async () => {
  const crossEnv = createMockEnv({ targetBranch: 'darkfactory/integration', integrationRef: 'worker/integration' });
  const crossRes = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    targetBranch: 'darkfactory/integration',
    integrationRef: 'worker/integration',
    pushBranch: 'main',
    pushAllowed: true,
  }, crossEnv.deps);
  assert.equal(crossRes.status, 'promoted_and_pushed');
  assert.deepEqual(crossEnv.gitCalls.find(c => c.args[0] === 'push').args, ['push', 'origin', 'darkfactory/integration:main']);

  const sameEnv = createMockEnv();
  const sameRes = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, sameEnv.deps);
  assert.equal(sameRes.status, 'promoted_and_pushed');
  assert.deepEqual(sameEnv.gitCalls.find(c => c.args[0] === 'push').args, ['push', 'origin', 'main']);
  assert.equal(sameEnv.gitCalls.some(c => c.args[0] === 'fetch'), false);

  const nestedEnv = createMockEnv();
  const nestedRes = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true, pushBranch: 'release/v2' }, nestedEnv.deps);
  assert.equal(nestedRes.status, 'promoted_and_pushed');
  assert.deepEqual(nestedEnv.gitCalls.find(c => c.args[0] === 'push').args, ['push', 'origin', 'main:release/v2']);
});

test('promoteProject catches up unpushed commits with scan, allowlist, and cross-branch refspec', async () => {
  const env = createCatchupEnv({
    targetBranch: 'darkfactory/integration',
    integrationRef: 'worker/integration',
    pushBranch: 'main',
  });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    targetBranch: 'darkfactory/integration',
    integrationRef: 'worker/integration',
    pushBranch: 'main',
    pushAllowed: true,
    deployCmd: 'deploy-app',
  }, env.deps);

  assert.deepEqual(res, {
    name: 'df',
    status: 'promoted_and_pushed',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    timestamp: FIXED_NOW(),
  });
  assert.deepEqual(
    env.gitCalls.filter(c => c.args[0] === 'rev-parse' && c.args[1] === '--verify').map(c => c.args[2]),
    ['darkfactory/integration', 'worker/integration', 'refs/remotes/origin/main'],
  );
  assert.deepEqual(env.gitCalls.find(c => c.args[0] === 'merge-base').args, ['merge-base', '--is-ancestor', OLD_SHA, NEW_SHA]);
  assert.deepEqual(env.gitCalls.find(c => c.args[0] === 'diff').args, ['diff', `${OLD_SHA}..${NEW_SHA}`]);
  assert.deepEqual(env.gitCalls.find(c => c.args[0] === 'push').args, ['push', 'origin', 'darkfactory/integration:main']);
  assert.equal(env.gitCalls.some(c => ['checkout', 'merge', 'reset'].includes(c.args[0])), false);
  assert.equal(env.cmdCalls.length, 0);
});

test('promoteProject catch-up dry_run previews remoteSha range without pushing', async () => {
  const env = createCatchupEnv();
  const res = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, { ...env.deps, dryRun: true });
  assert.deepEqual(res, {
    name: 'df',
    status: 'dry_run',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    wouldPush: true,
    timestamp: FIXED_NOW(),
  });
  assert.equal(env.gitCalls.some(c => c.args[0] === 'push'), false);
  assert.equal(env.gitCalls.some(c => ['checkout', 'merge', 'reset'].includes(c.args[0])), false);

  const blockedEnv = createCatchupEnv({ remoteUrl: '' });
  const blocked = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, { ...blockedEnv.deps, dryRun: true });
  assert.deepEqual(blocked, {
    name: 'df',
    status: 'blocked_remote_not_allowlisted',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    timestamp: FIXED_NOW(),
  });
  assert.equal(blockedEnv.gitCalls.some(c => c.args[0] === 'push'), false);
});

test('promoteProject catch-up is idempotent after a successful push', async () => {
  const env = createCatchupEnv();
  const spec = { name: 'df', repoDir: '/repo', pushAllowed: true };
  const first = await promoteProject(spec, env.deps);
  assert.equal(first.status, 'promoted_and_pushed');
  const second = await promoteProject(spec, env.deps);
  assert.deepEqual(second, { name: 'df', status: 'up_to_date', sha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.equal(env.gitCalls.filter(c => c.args[0] === 'push').length, 1);
  assert.equal(env.cmdCalls.length, 0);
});

test('promoteProject preserves up_to_date when push is disabled, remote ref is missing, or remote already matches', async () => {
  const disabledEnv = createCatchupEnv();
  const disabled = await promoteProject({ name: 'df', repoDir: '/repo' }, disabledEnv.deps);
  assert.deepEqual(disabled, { name: 'df', status: 'up_to_date', sha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.deepEqual(
    disabledEnv.gitCalls.filter(c => c.args[0] === 'rev-parse' && c.args[1] === '--verify').map(c => c.args[2]),
    ['main', 'darkfactory/integration'],
  );

  for (const remoteSha of [null, NEW_SHA]) {
    const env = createCatchupEnv({ remoteSha });
    const res = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, env.deps);
    assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: NEW_SHA, timestamp: FIXED_NOW() });
    assert.equal(env.gitCalls.some(c => c.args[0] === 'rev-parse' && c.args[2] === 'refs/remotes/origin/main'), true);
    assert.equal(env.gitCalls.some(c => ['diff', 'push'].includes(c.args[0])), false);
  }
});

test('promoteProject catch-up ignores a local branch shadowing the remote-tracking ref name', async () => {
  const env = createCatchupEnv({ remoteSha: null, localRemoteBranchSha: OLD_SHA });
  const res = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, env.deps);
  assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.equal(env.gitCalls.some(c => c.args[0] === 'rev-parse' && c.args[2] === 'refs/remotes/origin/main'), true);
  assert.equal(env.gitCalls.some(c => c.args[0] === 'rev-parse' && c.args[2] === 'origin/main'), false);
  assert.equal(env.gitCalls.some(c => ['merge-base', 'diff', 'push'].includes(c.args[0])), false);
});

test('promoteProject catch-up fails closed on non-ff, secret scan, and non-allowlisted remote', async () => {
  const nonFfEnv = createCatchupEnv({ isAncestor: false });
  const nonFf = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, nonFfEnv.deps);
  assert.deepEqual(nonFf, {
    name: 'df',
    status: 'blocked_non_ff',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    timestamp: FIXED_NOW(),
  });
  assert.equal(nonFfEnv.gitCalls.some(c => ['diff', 'push'].includes(c.args[0])), false);

  const secret = `ghp_${'ZyXwVuTsRqPo0123456789'}`;
  const secretEnv = createCatchupEnv({ diffOut: `diff --git a/x b/x\n+const token = "${secret}";\n` });
  const secretRes = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, secretEnv.deps);
  assert.deepEqual(secretRes, {
    name: 'df',
    status: 'blocked_secret_scan',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    matches: ['github_pat:line_2'],
    timestamp: FIXED_NOW(),
  });
  assert.equal(JSON.stringify(secretRes).includes(secret), false);
  assert.equal(secretEnv.gitCalls.some(c => c.args[0] === 'push'), false);

  const badRemoteEnv = createCatchupEnv({ remoteUrl: 'git@github.com:amidrent/personal-intel.git' });
  const badRemote = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, badRemoteEnv.deps);
  assert.deepEqual(badRemote, {
    name: 'df',
    status: 'blocked_remote_not_allowlisted',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    timestamp: FIXED_NOW(),
  });
  assert.equal(badRemoteEnv.gitCalls.some(c => c.args[0] === 'push'), false);
});

test('promoteProject catch-up reports invalid remote refs and push failures distinctly', async () => {
  const malformedEnv = createCatchupEnv({ remoteSha: 'not-a-sha' });
  const malformed = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, malformedEnv.deps);
  assert.deepEqual(malformed, { name: 'df', status: 'error', error: 'invalid_remote_ref', timestamp: FIXED_NOW() });
  assert.equal(malformedEnv.gitCalls.some(c => ['merge-base', 'diff', 'push'].includes(c.args[0])), false);

  const pushFailEnv = createCatchupEnv({ pushOk: false });
  const pushFail = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, pushFailEnv.deps);
  assert.equal(pushFail.status, 'push_failed');
  assert.equal(pushFail.oldSha, OLD_SHA);
  assert.equal(pushFail.newSha, NEW_SHA);

  const diffFailEnv = createCatchupEnv({ diffOk: false, diffOut: '' });
  const diffFail = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, diffFailEnv.deps);
  assert.equal(diffFail.status, 'error');
  assert.equal(diffFailEnv.gitCalls.some(c => c.args[0] === 'push'), false);
});

test('promoteProject returns blocked_non_ff when branches have diverged', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({ isAncestor: false });
  const res = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, deps);
  assert.deepEqual(res, { name: 'df', status: 'blocked_non_ff', oldSha: OLD_SHA, newSha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.equal(gitCalls.some(c => ['merge', 'checkout', 'reset', 'push'].includes(c.args[0])), false);
  assert.equal(cmdCalls.length, 0);
});

test('promoteProject returns blocked_secret_scan before any branch update or push', async () => {
  const secret = `ghp_${'AbCdEfGhIj0123456789'}`;
  const { deps, gitCalls, cmdCalls } = createMockEnv({ diffOut: `diff --git a/x b/x\n+const token = "${secret}";\n` });
  const res = await promoteProject({ name: 'df', repoDir: '/repo', deployCmd: 'deploy-app', pushAllowed: true }, deps);
  assert.deepEqual(res, {
    name: 'df',
    status: 'blocked_secret_scan',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    matches: ['github_pat:line_2'],
    timestamp: FIXED_NOW(),
  });
  assert.equal(JSON.stringify(res).includes(secret), false);
  assert.equal(gitCalls.some(c => ['merge', 'checkout', 'reset', 'push'].includes(c.args[0])), false);
  assert.equal(cmdCalls.length, 0);

  const skP0 = `sk-${'abcdefghijklmnop'}`;
  const p0Diff = [
    'diff --git a/x.txt b/x.txt',
    'new file mode 100644',
    '--- /dev/null',
    '+++ b/x.txt',
    '@@ -0,0 +1 @@',
    `+++ ${skP0}`,
    '',
  ].join('\n');
  const p0Env = createMockEnv({ diffOut: p0Diff });
  const p0Res = await promoteProject({ name: 'df', repoDir: '/repo', deployCmd: 'deploy-app', pushAllowed: true }, p0Env.deps);
  assert.deepEqual(p0Res, {
    name: 'df',
    status: 'blocked_secret_scan',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    matches: ['sk_secret_key:line_6'],
    timestamp: FIXED_NOW(),
  });
  assert.equal(JSON.stringify(p0Res).includes(skP0), false);
  assert.equal(p0Env.gitCalls.some(c => ['merge', 'checkout', 'reset', 'push'].includes(c.args[0])), false);
  assert.equal(p0Env.cmdCalls.length, 0);
});

test('promoteProject promotes cleanly and is idempotent on repeated invocation', async () => {
  const { deps, gitCalls, cmdCalls } = createMockEnv({ headBranch: 'darkfactory/integration' });
  const spec = { name: 'df', repoDir: '/repo', deployCmd: 'deploy-app', smokeCmd: 'smoke-app' };

  const first = await promoteProject(spec, deps);
  assert.deepEqual(first, { name: 'df', status: 'promoted', oldSha: OLD_SHA, newSha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.deepEqual(cmdCalls.map(c => c.cmd), ['deploy-app', 'smoke-app']);
  assert.equal(gitCalls.some(c => c.args[0] === 'checkout' && c.args[1] === 'main'), true);
  assert.equal(gitCalls.some(c => c.args[0] === 'merge' && c.args[1] === '--ff-only' && c.args[2] === NEW_SHA), true);
  assert.equal(gitCalls.some(c => c.args[0] === 'push'), false);

  const second = await promoteProject(spec, deps);
  assert.deepEqual(second, { name: 'df', status: 'up_to_date', sha: NEW_SHA, timestamp: FIXED_NOW() });
  assert.equal(cmdCalls.length, 2);
});

test('promoteProject rolls back exact oldSha and invokes rollbackCmd on smoke or deploy failure without pushing', async () => {
  const smokeEnv = createMockEnv({ smokeOk: false });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    deployCmd: 'deploy-app',
    smokeCmd: 'smoke-app',
    rollbackCmd: 'rollback-app',
    pushAllowed: true,
  }, smokeEnv.deps);
  assert.equal(res.status, 'rolled_back');
  assert.equal(res.oldSha, OLD_SHA);
  assert.equal(res.newSha, NEW_SHA);
  assert.match(res.error, /smoke red/);
  assert.equal(smokeEnv.state.oldSha, OLD_SHA);
  assert.equal(smokeEnv.gitCalls.some(c => c.args[0] === 'reset' && c.args[1] === '--hard' && c.args[2] === OLD_SHA), true);
  assert.deepEqual(smokeEnv.cmdCalls.map(c => c.cmd), ['deploy-app', 'smoke-app', 'rollback-app']);
  assert.equal(smokeEnv.gitCalls.some(c => c.args[0] === 'push'), false);

  const depEnv = createMockEnv({ deployOk: false });
  const depRes = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    deployCmd: 'deploy-app',
    smokeCmd: 'smoke-app',
    rollbackCmd: 'rollback-app',
  }, depEnv.deps);
  assert.equal(depRes.status, 'rolled_back');
  assert.match(depRes.error, /deploy boom/);
  assert.equal(depEnv.state.oldSha, OLD_SHA);
  assert.deepEqual(depEnv.cmdCalls.map(c => c.cmd), ['deploy-app', 'rollback-app']);

  const rbFailEnv = createMockEnv({ smokeOk: false, resetOk: false });
  const rbFailRes = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    smokeCmd: 'smoke-app',
    rollbackCmd: 'rollback-app',
  }, rbFailEnv.deps);
  assert.equal(rbFailRes.status, 'rollback_failed');
  assert.deepEqual(rbFailEnv.cmdCalls.map(c => c.cmd), ['smoke-app']);
});

test('promoteProject blocks push on non-allowlisted remote and multi-pushurl bypass', async () => {
  for (const remoteUrl of [
    'git@github.com:amidrent/moml-course.git',
    'git@github.com:amidrent/optimization.git',
    'git@github.com:amidrent/personal-intel.git',
    'git@github.com:smixs/iva-agent.git',
    'git@github.com:amidrent/darkfactory.git\ngit@github.com:smixs/iva-agent.git',
  ]) {
    const { deps, gitCalls } = createMockEnv({ remoteUrl });
    const res = await promoteProject({ name: 'df', repoDir: '/repo', pushRemote: 'origin', pushAllowed: true }, deps);
    assert.deepEqual(res, {
      name: 'df',
      status: 'blocked_remote_not_allowlisted',
      oldSha: OLD_SHA,
      newSha: NEW_SHA,
      timestamp: FIXED_NOW(),
    });
    assert.equal(gitCalls.some(c => c.args[0] === 'push'), false);
  }
});

test('promoteProject pushes to allowlisted amidrent remote and reports push_failed on push error', async () => {
  const okEnv = createMockEnv({ remoteUrl: 'git@github.com:amidrent/darkfactory.git' });
  const res = await promoteProject({
    name: 'df',
    repoDir: '/repo',
    pushRemote: 'origin',
    pushAllowed: true,
    deployCmd: 'deploy-app',
    smokeCmd: 'smoke-app',
  }, okEnv.deps);
  assert.deepEqual(res, {
    name: 'df',
    status: 'promoted_and_pushed',
    oldSha: OLD_SHA,
    newSha: NEW_SHA,
    timestamp: FIXED_NOW(),
  });
  assert.equal(okEnv.gitCalls.some(c => c.args[0] === 'push' && c.args[1] === 'origin' && c.args[2] === 'main'), true);

  const failEnv = createMockEnv({ remoteUrl: 'git@github.com:amidrent/darkfactory.git', pushOk: false });
  const failRes = await promoteProject({ name: 'df', repoDir: '/repo', pushAllowed: true }, failEnv.deps);
  assert.equal(failRes.status, 'push_failed');
});

test('real git catch-up ignores a local origin/main branch when the remote-tracking ref is absent', async t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-shadow-ref-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v1');
  const sha1 = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v2');
  const sha2 = git('rev-parse', 'HEAD');
  git('branch', 'darkfactory/integration', sha2);
  git('branch', 'origin/main', sha1);

  const res = await promoteProject({ name: 'real-git', repoDir: repo, pushAllowed: true }, { dryRun: true, now: FIXED_NOW });
  assert.deepEqual(res, { name: 'real-git', status: 'up_to_date', sha: sha2, timestamp: FIXED_NOW() });
  const missing = spawnSync('git', ['show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'], { cwd: repo, encoding: 'utf8' });
  assert.notEqual(missing.status, 0);
});

test('real git rejects plus-prefixed targetBranch that resolves differently in refspec position', async t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-plus-refspec-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v1');
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v2');
  const sha2 = git('rev-parse', 'HEAD');
  git('branch', 'darkfactory/integration', sha2);

  // Real git accepts a branch literally named '+topic', but a refspec '+topic:main'
  // force-pushes the DIFFERENT branch 'topic'; the spec must be rejected before resolution.
  git('branch', '+topic', sha2);
  assert.equal(git('rev-parse', '--verify', '+topic'), sha2);

  await assert.rejects(
    () => promoteProject({
      name: 'df',
      repoDir: repo,
      targetBranch: '+topic',
      integrationRef: 'darkfactory/integration',
      pushBranch: 'main',
      pushAllowed: true,
    }, { now: FIXED_NOW }),
    { code: 'invalid_spec' },
  );
});

test('real git resolves a fully qualified refs/heads targetBranch as up_to_date when push is disabled', async t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-qualified-ref-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v1');
  const sha1 = git('rev-parse', 'HEAD');

  const res = await promoteProject({
    name: 'df',
    repoDir: repo,
    targetBranch: 'refs/heads/main',
    integrationRef: 'refs/heads/main',
  }, { now: FIXED_NOW });
  assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: sha1, timestamp: FIXED_NOW() });
});

test('real git resolves a plus-prefixed targetBranch as up_to_date when push is disabled', async t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-plus-local-uptodate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v1');
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v2');
  const sha2 = git('rev-parse', 'HEAD');
  git('branch', '+topic', sha2);

  const res = await promoteProject({
    name: 'df',
    repoDir: repo,
    targetBranch: '+topic',
    integrationRef: '+topic',
    pushBranch: 'main',
    pushAllowed: false,
  }, { now: FIXED_NOW });
  assert.deepEqual(res, { name: 'df', status: 'up_to_date', sha: sha2, timestamp: FIXED_NOW() });
});

test('real git fast-forwards a plus-prefixed targetBranch locally when push is disabled', async t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-plus-local-promote-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v1');
  const sha1 = git('rev-parse', 'HEAD');
  git('branch', '+topic', sha1);

  git('checkout', '-b', 'darkfactory/integration');
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v2');
  const sha2 = git('rev-parse', 'HEAD');
  git('checkout', 'main');

  const res = await promoteProject({
    name: 'df',
    repoDir: repo,
    targetBranch: '+topic',
    pushAllowed: false,
  }, { now: FIXED_NOW });
  assert.equal(res.status, 'promoted');
  assert.equal(res.oldSha, sha1);
  assert.equal(res.newSha, sha2);
  assert.equal(git('rev-parse', '+topic'), sha2);
  assert.equal(git('rev-parse', 'main'), sha1);
});

test('CLI treats deferred_fetch_unreachable as non-blocking', t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-deferred-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const init = spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const cfgPath = join(root, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ projects: [{ name: 'cloud-hub', repoDir: repo, fetchRemote: 'missing-worker' }] }));

  const res = spawnSync(process.execPath, [CLI, '--config', cfgPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'cloud-hub');
  assert.equal(out[0].status, 'deferred_fetch_unreachable');
  assert.equal(typeof out[0].timestamp, 'string');
});

test('CLI dry-run and offline real local git promote + smoke-failure rollback work end-to-end', async t => {
  const root = mkdtempSync(join(tmpdir(), 'df-auto-promote-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const marker = join(root, 'rollback-marker.txt');
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout.trim();
  };

  spawnSync('git', ['init', '-b', 'main', repo], { encoding: 'utf8' });
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'app.txt'), 'v1\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v1');
  const sha1 = git('rev-parse', 'HEAD');

  git('checkout', '-b', 'darkfactory/integration');
  writeFileSync(join(repo, 'app.txt'), 'v2\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v2');
  const sha2 = git('rev-parse', 'HEAD');
  git('checkout', 'main');

  const cfgPath = join(root, 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ projects: [{ name: 'local-app', repoDir: repo }] }));

  const dry = spawnSync(process.execPath, [CLI, '--config', cfgPath, '--dry-run'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  const dryOut = JSON.parse(dry.stdout);
  assert.equal(dryOut[0].status, 'dry_run');
  assert.equal(dryOut[0].oldSha, sha1);
  assert.equal(dryOut[0].newSha, sha2);
  assert.equal(git('rev-parse', 'main'), sha1);

  const promoted = await promoteProject({ name: 'local-app', repoDir: repo });
  assert.equal(promoted.status, 'promoted');
  assert.equal(git('rev-parse', 'main'), sha2);

  // Add v3 on integration and force smoke failure to verify real git reset + rollbackCmd.
  git('checkout', 'darkfactory/integration');
  writeFileSync(join(repo, 'app.txt'), 'v3-bad\n');
  git('add', 'app.txt');
  git('commit', '-m', 'v3');
  git('checkout', 'main');

  const rolledBack = await promoteProject({
    name: 'local-app',
    repoDir: repo,
    smokeCmd: ['sh', '-c', 'exit 1'],
    rollbackCmd: ['touch', marker],
  });
  assert.equal(rolledBack.status, 'rolled_back');
  assert.equal(git('rev-parse', 'main'), sha2);
  assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'v2\n');
  assert.equal(existsSync(marker), true);

  // Real git diff for an added line starting with "++ " containing a secret must block promotion.
  const skP0 = `sk-${'abcdefghijklmnop'}`;
  git('checkout', 'darkfactory/integration');
  writeFileSync(join(repo, 'secret-plus.txt'), `++ ${skP0}\n`);
  git('add', 'secret-plus.txt');
  git('commit', '-m', 'add ++ secret line');
  git('checkout', 'main');

  const secretBlocked = await promoteProject({ name: 'local-app', repoDir: repo });
  assert.equal(secretBlocked.status, 'blocked_secret_scan');
  assert.equal(secretBlocked.matches.some(m => m.startsWith('sk_secret_key:line_')), true);
  assert.equal(JSON.stringify(secretBlocked).includes(skP0), false);
  assert.equal(git('rev-parse', 'main'), sha2);
});
