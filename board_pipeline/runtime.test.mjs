import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  buildUiVisualL3Profile,
  cleanupContainer,
  evaluateSatisfactionReport,
  isTransientContainerCleanupError,
  offlineDockerRunner,
  offlineVisualRunner,
} from './runtime.mjs';

const IMAGE = `sha256:${'a'.repeat(64)}`;
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function capture(width, height) {
  const chunk = (type, data) => {
    const bytes = Buffer.alloc(data.length + 12);
    bytes.writeUInt32BE(data.length); bytes.write(type, 4); data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8;
  return Buffer.concat([PNG_1X1.subarray(0, 8), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.alloc(height * (width + 1)))), chunk('IEND', Buffer.alloc(0))]);
}

async function temp(t, prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

async function repoFixture(t) {
  const root = await temp(t, 'v24-runtime-');
  const repo = join(root, 'worktree');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'pilot');
  git(repo, 'config', 'user.email', 'test@local');
  git(repo, 'config', 'user.name', 'test');
  await writeFile(join(repo, 'page.txt'), 'synthetic\n');
  git(repo, 'add', 'page.txt');
  git(repo, 'commit', '-qm', 'candidate');
  return { root, repo, sha: git(repo, 'rev-parse', 'HEAD') };
}

test('buildUiVisualL3Profile emits synthetic MO Tracker recipe with two viewports and axe capture contract', () => {
  const profile = buildUiVisualL3Profile({ image: IMAGE, argv: ['node', 'visual-check.mjs'] });
  assert.equal(profile.id, 'mo-tracker-ui');
  assert.equal(profile.has_ui, true);
  assert.deepEqual(profile.viewports.map(v => `${v.width}x${v.height}`), ['1440x900', '390x844']);
  assert.equal(profile.database.kind, 'synthetic');
  assert.equal(profile.database.pii, false);
  assert.equal(profile.database.containerPath, '/tmp/mo-tracker-synthetic/tracker.db');
  assert.equal(profile.visual.env.MO_TRACKER_DB, '/tmp/mo-tracker-synthetic/tracker.db');
  assert.equal(profile.visual.env.MO_TRACKER_DATA, '/tmp/mo-tracker-synthetic');
  for (const needle of ['1440x900', '390x844', '--axe-core-dump', '/artifacts/axe-core.json',
    '--capture-dir', '/artifacts/captures', 'loading,empty,error,ready']) {
    assert.ok(profile.visual.argv.includes(needle), needle);
  }
  assert.equal(profile.a11y.tool, 'axe-core');
  assert.equal(profile.capturePolicy.maxFileBytes, 2 * 1024 * 1024);
  assert.equal(JSON.stringify(profile).includes('/' + 'home/'), false);
});

test('buildUiVisualL3Profile rejects live tracker DB, host paths and conflicting database inputs', () => {
  const base = { image: IMAGE, argv: ['node', 'visual-check.mjs'] };
  for (const bad of ['tracker/data/tracker.db', './tracker/data/tracker.db', '/tmp/copy/tracker/data/tracker.db',
    '../data/tracker.db', 'tracker/data/./tracker.db', '/tmp/../var/lib/real.db',
    '/tmp/../candidate/tracker/data/./tracker.db', 'file:tracker/data/tracker.db', '',
    '/' + 'home/operator/tracker.db', '/' + 'Users/operator/tracker.db', '/' + 'media/disk/tracker.db',
    '/tmp/production-tracker.db', '/tmp/pii-tracker.db']) {
    assert.throws(() => buildUiVisualL3Profile({ ...base, trackerDb: bad }),
      /mo_tracker_(live_db_forbidden|synthetic_db_invalid)/, bad);
  }
  assert.throws(() => buildUiVisualL3Profile({ ...base, argv: ['node', 'x', 'tracker/data/tracker.db'] }),
    /mo_tracker_visual_recipe_invalid/);
  assert.throws(() => buildUiVisualL3Profile({ ...base, argv: ['node', 'x', '--db=tracker/data/tracker.db'] }),
    /mo_tracker_visual_recipe_invalid/);
  assert.throws(() => buildUiVisualL3Profile({ ...base, argv: ['node', 'x', 'file:tracker/data/./tracker.db'] }),
    /mo_tracker_visual_recipe_invalid/);
  assert.throws(() => buildUiVisualL3Profile({ ...base, syntheticDataDir: '/tmp/../var/data' }),
    /mo_tracker_synthetic_data_invalid/);
  assert.throws(() => buildUiVisualL3Profile({ ...base, trackerDb: '/tmp/a.db', databasePath: '/tmp/b.db' }),
    /mo_tracker_synthetic_db_conflict/);
  assert.throws(() => buildUiVisualL3Profile({ image: 'node:latest', argv: ['node'] }), /operator check profile/);
});

test('offline docker runner applies resource limits and bounds the /tmp tmpfs', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);
  const calls = [];
  const execDocker = async (file, args) => {
    calls.push([file, [...args]]);
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'checks ok', stderr: '' };
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const result = await offlineDockerRunner(journal, { execDocker })(
    { task_id: '5029', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } });
  assert.equal(result.ok, true);
  const run = calls.find(([, args]) => args[0] === 'run')?.[1];
  assert.ok(run, 'docker run happened');
  for (const flag of ['--pids-limit=256', '--memory=2g', '--memory-swap=2g', '--cpus=2']) {
    assert.ok(run.includes(flag), `offline docker run missing ${flag}`);
  }
  assert.match(run.find(arg => arg.startsWith('--tmpfs=/tmp:')) ?? '', /size=256m/,
    'offline /tmp tmpfs is not bounded to 256m');
});

test('offline visual runner mounts validated holdouts read-only through injected Docker runner', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  const holdouts = join(root, 'holdouts');
  await mkdir(journal);
  await mkdir(holdouts);
  await writeFile(join(holdouts, 'scenario.json'), '{"id":"s","assertions":{"unstyledControls":0}}');
  const artifactSource = join(root, 'artifact-source');
  await mkdir(join(artifactSource, 'captures'), { recursive: true });
  const checklist = [];
  for (const [width, height] of [[1440,900], [390,844]]) {
    const viewport = `${width}x${height}`;
    const png = capture(width, height);
    await writeFile(join(artifactSource, 'captures', `${viewport}.png`), png);
    checklist.push({ viewport, png: createHash('sha256').update(png).digest('hex'), action: 'Open details', expected: 'Details visible', observed: 'Details visible', consoleErrors: 0 });
  }
  const report = { sha, checklist, a11yViolations: 0, unstyledControls: 0, uncollapsedLongLists: 0,
    missingStates: 0, holdoutFailures: 0, satisfactionScore: 100 };
  await writeFile(join(artifactSource, 'owner-preview.json'), JSON.stringify(report));
  let artifactTar = execFileSync('tar', ['-C', artifactSource, '-cf', '-', '.'], { encoding: 'buffer' });
  const calls = [];
  const execDocker = async (file, args) => {
    calls.push([file, [...args]]);
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'container\n', stderr: '' };
    if (args[0] === 'exec' && args.includes('tar')) return { stdout: artifactTar, stderr: '' };
    if (args[0] === 'exec') return { stdout: 'visual ok', stderr: '' };
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const profile = buildUiVisualL3Profile({ image: IMAGE, argv: ['node', 'visual-check.mjs'], holdoutDir: holdouts });
  const result = await offlineVisualRunner(journal, { execDocker })({ task_id: '1674', worktree: repo, candidate_sha: sha },
    { visual: profile.visual });
  assert.equal(result.ok, true);
  assert.match(result.holdout_digest, /^[a-f0-9]{64}$/);
  assert.equal(result.holdout_files, 1);
  assert.equal(result.capture_count, 2);
  assert.deepEqual(result.ownerPreview?.checklist, checklist);
  assert.equal((await readFile(join(result.capture_dir, '390x844.png'))).equals(capture(390,844)), true);
  checklist[1].observed = 'Details still hidden';
  await writeFile(join(artifactSource, 'owner-preview.json'), JSON.stringify(report));
  artifactTar = execFileSync('tar', ['-C', artifactSource, '-cf', '-', '.'], { encoding: 'buffer' });
  const mobileRed = await offlineVisualRunner(journal, { execDocker })({ task_id: '1674', worktree: repo, candidate_sha: sha }, { visual: profile.visual });
  assert.equal(mobileRed.ok, false);
  const run = calls.find(([, args]) => args[0] === 'run')?.[1];
  assert.ok(run, 'docker run happened');
  assert.ok(run.includes(`type=bind,src=${holdouts},dst=/holdouts,readonly`));
  const flat = run.join('\n');
  for (const flag of ['--pids-limit=256', '--memory=2g', '--memory-swap=2g', '--cpus=2']) {
    assert.ok(run.includes(flag), `visual docker run missing ${flag}`);
  }
  assert.match(run.find(arg => arg.startsWith('--tmpfs=/tmp:')) ?? '', /size=/,
    'visual /tmp tmpfs is not size-bounded');
  assert.ok(flat.includes('MO_TRACKER_DB=/tmp/mo-tracker-synthetic/tracker.db'));
  assert.equal(flat.includes('tracker/data/tracker.db'), false);

  const inside = join(repo, 'holdouts');
  await mkdir(inside);
  const before = calls.length;
  await assert.rejects(offlineVisualRunner(journal, { execDocker })({ task_id: '1674', worktree: repo, candidate_sha: sha },
    { visual: { ...profile.visual, holdoutDir: inside } }), /holdout_inside_worktree/);
  assert.equal(calls.length, before, 'docker is not called for an inside-worktree holdout');
});

test('offline visual runner rejects invalid capture bytes without leaving a partial capture directory', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);
  const artifactSource = join(root, 'bad-artifact-source');
  await mkdir(join(artifactSource, 'captures'), { recursive: true });
  await writeFile(join(artifactSource, 'captures', 'bad.png'), 'not a png');
  const artifactTar = execFileSync('tar', ['-C', artifactSource, '-cf', '-', '.'], { encoding: 'buffer' });
  const execDocker = async (file, args) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'container\n', stderr: '' };
    if (args[0] === 'exec' && args.includes('tar')) return { stdout: artifactTar, stderr: '' };
    if (args[0] === 'exec') return { stdout: 'visual ok', stderr: '' };
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const profile = buildUiVisualL3Profile({ image: IMAGE, argv: ['node', 'visual-check.mjs'] });
  await assert.rejects(offlineVisualRunner(journal, { execDocker })({ task_id: '1674', worktree: repo, candidate_sha: sha },
    { visual: profile.visual }), /png_invalid/);
  const names = await readdir(journal);
  assert.equal(names.some(name => name.startsWith('visual-captures-')), false);
});

test('evaluateSatisfactionReport is deterministic for boundary PASS and blocking counters', () => {
  const pass = { viewports: ['1440x900', '390x844'], consoleErrors: 0, a11yViolations: 0,
    unstyledControls: 0, uncollapsedLongLists: 0, missingStates: 0, holdoutFailures: 0,
    satisfactionScore: 85 };
  assert.deepEqual(evaluateSatisfactionReport(pass).defects, []);
  assert.equal(evaluateSatisfactionReport(pass).verdict, 'PASS');
  assert.equal(evaluateSatisfactionReport({ ...pass, satisfactionScore: 84 }).verdict, 'REWORK');
  assert.equal(evaluateSatisfactionReport({ ...pass, unstyledControls: 1 }).verdict, 'REWORK');
  assert.equal(evaluateSatisfactionReport({ ...pass, uncollapsedLongLists: 1 }).verdict, 'REWORK');
  assert.equal(evaluateSatisfactionReport({ ...pass, a11yCritical: 1 }).verdict, 'REWORK');
  const huge = evaluateSatisfactionReport({ ...pass, unstyledControls: 50000 });
  assert.equal(huge.verdict, 'REWORK');
  assert.equal(huge.metrics.unstyledControls, 50000);
  assert.equal(huge.defects.filter(defect => defect.category === 'unstyled-control').length, 64);
  const billion = evaluateSatisfactionReport({ ...pass, uncollapsedLongLists: 1e9 });
  assert.equal(billion.metrics.uncollapsedLongLists, 1e9);
  assert.equal(billion.defects.filter(defect => defect.category === 'uncollapsed-long-list').length, 64);
});

// --- P1: hardened inspect port, generalized node_modules mount allowlist ---

test('isAllowedCandidateNodeModulesTarget accepts normalized /candidate/(.../)?node_modules only', async () => {
  const { isAllowedCandidateNodeModulesTarget } = await import('./runtime.mjs');
  for (const good of ['/candidate/node_modules', '/candidate/tracker/web/node_modules',
    '/candidate/web/node_modules', '/candidate/a/b/c/node_modules',
    '/candidate/packages-lib/node_modules']) {
    assert.equal(isAllowedCandidateNodeModulesTarget(good), true, good);
  }
  for (const bad of ['/candidate', '/candidate/', '/etc/node_modules', '/node_modules',
    '/candidate/../node_modules', '/candidate//node_modules', '/candidate/./node_modules',
    '/candidate/x/../node_modules', '/candidate/x/node_modules/', '/candidate/x/node_modules/evil',
    '/candidate/x//node_modules', 'candidate/node_modules', '', null, undefined, 42,
    '/candidate/evil\x01/node_modules', '/candidate/evil\x7f/node_modules',
    '/candidate/evil\n/node_modules']) {
    assert.equal(isAllowedCandidateNodeModulesTarget(bad), false, String(bad));
  }
});

test('offline docker runner mounts node_modules at generalized allowlisted targets', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  const deps = join(root, 'node_modules');
  await mkdir(journal);
  await mkdir(deps);
  for (const to of ['/candidate/node_modules', '/candidate/web/node_modules',
    '/candidate/tracker/web/node_modules']) {
    const calls = [];
    const execDocker = async (file, args) => {
      calls.push([file, [...args]]);
      if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
      if (args[0] === 'run') {
        // Точка монтирования создана в снимке реальным каталогом до docker run.
        const spec = args.find(arg => arg.startsWith('type=bind,src=') && arg.includes('dst=/candidate,'));
        const snap = spec.slice('type=bind,src='.length, spec.indexOf(',dst='));
        const rel = to.slice('/candidate/'.length);
        const target = join(snap, rel);
        const st = await import('node:fs/promises').then(fs => fs.lstat(target));
        assert.equal(st.isDirectory() && !st.isSymbolicLink(), true, `${to} не реальный каталог`);
        return { stdout: 'checks ok', stderr: '' };
      }
      if (args[0] === 'rm') return { stdout: '', stderr: '' };
      throw new Error(`unexpected docker call ${args.join(' ')}`);
    };
    const result = await offlineDockerRunner(journal, { execDocker })(
      { task_id: '5030', worktree: repo, candidate_sha: sha },
      { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000,
        mounts: [{ from: deps, to }] } });
    assert.equal(result.ok, true, to);
    const run = calls.find(([, args]) => args[0] === 'run')?.[1];
    assert.ok(run.includes(`type=bind,src=${deps},dst=${to},readonly`),
      `mount spec missing for ${to}`);
  }
});

test('offline docker runner rejects node_modules mounts outside the generalized allowlist', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  const deps = join(root, 'node_modules');
  await mkdir(journal);
  await mkdir(deps);
  for (const to of ['/etc/node_modules', '/candidate/../node_modules',
    '/candidate/x//node_modules', '/candidate/node_modules/', '/candidate/x/evil\x01/node_modules']) {
    let ran = false;
    const execDocker = async (file, args) => {
      if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
      if (args[0] === 'run') ran = true;
      return { stdout: '', stderr: '' };
    };
    await assert.rejects(offlineDockerRunner(journal, { execDocker })(
      { task_id: '5031', worktree: repo, candidate_sha: sha },
      { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000,
        mounts: [{ from: deps, to }] } }),
      /outside the allowlist/, to);
    assert.equal(ran, false, `docker run happened for ${to}`);
  }
});

test('offline docker runner rejects node_modules mount target crossing a symlink', async t => {
  const root = await temp(t, 'v24-runtime-link-');
  const repo = join(root, 'worktree');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'pilot');
  git(repo, 'config', 'user.email', 'test@local');
  git(repo, 'config', 'user.name', 'test');
  await writeFile(join(repo, 'page.txt'), 'synthetic\n');
  // Симлинк-компонент в цепочке цели маунта: web указывает вовне дерева.
  await symlink('/etc', join(repo, 'web'));
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'candidate');
  const sha = git(repo, 'rev-parse', 'HEAD');
  const journal = join(root, 'journal');
  const deps = join(root, 'node_modules');
  await mkdir(journal);
  await mkdir(deps);
  let ran = false;
  const execDocker = async (file, args) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') ran = true;
    return { stdout: '', stderr: '' };
  };
  await assert.rejects(offlineDockerRunner(journal, { execDocker })(
    { task_id: '5032', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000,
      mounts: [{ from: deps, to: '/candidate/web/node_modules' }] } }),
    /crosses a symlink/);
  assert.equal(ran, false, 'docker run happened for a symlink-crossed target');
});

test('worktreeInspector does not execute repo-local fsmonitor/hooks config of the worker', async t => {
  const { worktreeInspector } = await import('./runtime.mjs');
  const root = await temp(t, 'v24-inspect-');
  const repo = join(root, 'worktree');
  await mkdir(repo);
  git(repo, 'init', '-q', '-b', 'pilot');
  git(repo, 'config', 'user.email', 'test@local');
  git(repo, 'config', 'user.name', 'test');
  await writeFile(join(repo, 'page.txt'), 'base\n');
  git(repo, 'add', 'page.txt');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  await writeFile(join(repo, 'page.txt'), 'candidate\n');
  git(repo, 'add', 'page.txt');
  git(repo, 'commit', '-qm', 'candidate');
  const sha = git(repo, 'rev-parse', 'HEAD');
  // Воркер оставил в репо-конфиге fsmonitor-хук, пишущий маркер при запуске:
  // незащищённый git status исполняет его от имени контроллера.
  const marker = join(root, 'fsmon-pwned');
  const hook = join(root, 'fsmon-evil.sh');
  await writeFile(hook, `#!/bin/sh\necho x >> "${marker}"\nexit 1\n`, { mode: 0o755 });
  git(repo, 'config', 'core.fsmonitor', `/bin/sh "${hook}"`);
  // Контроль атаки: незащищённый status действительно исполняет хук.
  execFileSync('git', ['-C', repo, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.ok(await realpath(marker).catch(() => null) !== null,
    'контроль: fsmonitor-хук не исполнился в незащищённом вызове');
  await rm(marker, { force: true });

  const inspect = worktreeInspector({ profiles: { pilot: {
    task: '9101', worker: 'thr_w', worktree: repo, base, branch: 'pilot',
  } } });
  const result = await inspect({ task_id: '9101', worker_thread_id: 'thr_w',
    check_profile: 'pilot', worktree: repo, base_sha: base, candidate_sha: sha });
  assert.equal(result.head, sha);
  assert.equal(result.clean, true);
  assert.equal(result.baseAncestor, true);
  assert.equal(await realpath(marker).catch(() => null), null,
    'fsmonitor-хук репо-конфига исполнился при инспекции');
});

test('offline docker runner proves timedOut via AbortController deadline and passes killSignal SIGKILL', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);
  let observedOpts = null;
  const execDocker = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    if (args[0] === 'run') {
      observedOpts = opts;
      return await new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', stdout: '', stderr: '' }));
        }, { once: true });
      });
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const result = await offlineDockerRunner(journal, { execDocker })(
    { task_id: '5030', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['node', '-e', 'while(true){}'], cwd: '.', timeoutMs: 25 } });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(observedOpts?.killSignal, 'SIGKILL');
});

test('offline docker runner P0-4: timer race with numeric non-timeout exit does not set timedOut and rejects timeoutMs > 2^31-1', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  // (a) Timer fires concurrently with a normal numeric exit (killed: false) -> NOT timedOut
  for (const exitCode of [1, 125]) {
    const execDocker = async (_file, args, opts) => {
      if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
      if (args[0] === 'rm') return { stdout: '', stderr: '' };
      if (args[0] === 'run') {
        return await new Promise((_resolve, reject) => {
          opts.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error(`exited ${exitCode}`), {
              code: exitCode, killed: false, signal: null, stdout: '', stderr: 'SyntaxError',
            }));
          }, { once: true });
        });
      }
      throw new Error(`unexpected docker call ${args.join(' ')}`);
    };
    const result = await offlineDockerRunner(journal, { execDocker })(
      { task_id: '5033', worktree: repo, candidate_sha: sha },
      { check: { image: IMAGE, argv: ['node', 'test.mjs'], cwd: '.', timeoutMs: 20 } });
    assert.equal(result.ok, false);
    assert.equal(result.timedOut, undefined, `exit ${exitCode} with killed=false must not set timedOut`);
    assert.equal(result.evidence.exit, exitCode);
  }

  // (b) timeoutMs > 2_147_483_647 is rejected before docker is invoked
  let dockerCalled = false;
  const execDocker = async () => { dockerCalled = true; return { stdout: '["name=rootless"]', stderr: '' }; };
  await assert.rejects(
    offlineDockerRunner(journal, { execDocker })(
      { task_id: '5034', worktree: repo, candidate_sha: sha },
      { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 3_000_000_000 } }),
    /operator check profile/,
  );
  assert.equal(dockerCalled, false);
  assert.throws(
    () => buildUiVisualL3Profile({ image: IMAGE, argv: ['node', 'v.mjs'], timeoutMs: 3_000_000_000 }),
    /operator check profile/,
  );
});

test('offline docker runner P2-9: retries container cleanup when abort races container creation', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  let rmCalls = 0;
  const execDocker = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') {
      return await new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORT_ERR', stdout: '', stderr: '' }));
        }, { once: true });
      });
    }
    if (args[0] === 'rm') {
      rmCalls++;
      if (rmCalls === 1) {
        throw Object.assign(new Error('rm failed'), { stderr: 'Error response from daemon: No such container: board-check-x' });
      }
      return { stdout: args[2], stderr: '' };
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };

  const result = await offlineDockerRunner(journal, { execDocker })(
    { task_id: '5035', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['sleep', '10'], cwd: '.', timeoutMs: 20 } });
  assert.equal(result.timedOut, true);
  assert.equal(rmCalls, 2);
});

test('offline docker runner P2-10: returns stdout separate from stderr while preserving combined journal log', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);
  const execDocker = async (_file, args) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'rm') return { stdout: '', stderr: '' };
    if (args[0] === 'run') {
      return {
        stdout: '{"passed":2,"assertionFailure":false}\n',
        stderr: '(node:42) ExperimentalWarning: SQLite is an experimental feature\n',
      };
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const result = await offlineDockerRunner(journal, { execDocker })(
    { task_id: '5036', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['node', '--test'], cwd: '.', timeoutMs: 1000 } });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, '{"passed":2,"assertionFailure":false}\n');
  assert.match(result.stderr, /ExperimentalWarning/);
  const fullLog = await readFile(join(journal, result.evidence.file), 'utf8');
  assert.ok(fullLog.includes('{"passed":2,"assertionFailure":false}'));
  assert.ok(fullLog.includes('ExperimentalWarning'));
});

test('offline docker runner P2-9 follow-up: retries container cleanup when execFile internal timeout fires before setTimeout', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  let rmCalls = 0;
  const execDocker = async (_file, args) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') {
      throw Object.assign(new Error('Command failed: docker run'), {
        killed: true,
        code: null,
        signal: 'SIGKILL',
        stdout: '',
        stderr: '',
      });
    }
    if (args[0] === 'rm') {
      rmCalls++;
      if (rmCalls === 1) {
        throw Object.assign(new Error('rm failed'), {
          stderr: 'Error response from daemon: No such container: board-check-x',
        });
      }
      return { stdout: args[2], stderr: '' };
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };

  const result = await offlineDockerRunner(journal, { execDocker })(
    { task_id: '5037', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['sleep', '10'], cwd: '.', timeoutMs: 5000 } });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(rmCalls, 2);
});

test('cleanupContainer retries already-in-progress removal and resolves cleanly on subsequent No such container', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  for (const inProgressError of [
    Object.assign(new Error('Command failed: docker rm -f board-check-x'), {
      code: 1,
      stderr: 'Error response from daemon: removal of container board-check-x is already in progress',
    }),
    Object.assign(new Error('Removal of container board-check-x IS ALREADY IN PROGRESS'), {
      code: 1,
      stderr: '',
    }),
  ]) {
    let rmCalls = 0;
    const rmTimeouts = [];
    const execDocker = async (_file, args, opts) => {
      if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
      if (args[0] === 'run') return { stdout: 'checks ok', stderr: '' };
      if (args[0] === 'rm') {
        rmCalls++;
        rmTimeouts.push(opts?.timeout);
        if (rmCalls === 1) throw inProgressError;
        if (rmCalls === 2) {
          throw Object.assign(new Error('rm failed'), {
            code: 1,
            stderr: 'Error response from daemon: No such container: board-check-x',
          });
        }
        throw new Error('should not retry after No such container on completed run');
      }
      throw new Error(`unexpected docker call ${args.join(' ')}`);
    };

    const result = await offlineDockerRunner(journal, { execDocker })(
      { task_id: '5038', worktree: repo, candidate_sha: sha },
      { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } });
    assert.equal(result.ok, true);
    assert.equal(rmCalls, 2);
    assert.deepEqual(rmTimeouts, [30_000, 30_000]);
  }
});

test('cleanupContainer retries transient timeout and signal kill errors with 30s timeout and succeeds on retry', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  let rmCalls = 0;
  const rmTimeouts = [];
  const execDocker = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'checks ok', stderr: '' };
    if (args[0] === 'rm') {
      rmCalls++;
      rmTimeouts.push(opts?.timeout);
      if (rmCalls === 1) {
        throw Object.assign(new Error('Command failed: docker rm -f board-check-x'), {
          killed: true,
          code: null,
          signal: 'SIGTERM',
          stdout: '',
          stderr: '',
        });
      }
      return { stdout: args[2], stderr: '' };
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };

  const result = await offlineDockerRunner(journal, { execDocker })(
    { task_id: '5039', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } });
  assert.equal(result.ok, true);
  assert.equal(rmCalls, 2);
  assert.deepEqual(rmTimeouts, [30_000, 30_000]);

  // Also verify ETIMEDOUT and SIGKILL transient retry sequence through visual runner cleanup.
  const artifactSource = join(root, 'cleanup-visual-artifacts');
  await mkdir(artifactSource);
  const artifactTar = execFileSync('tar', ['-C', artifactSource, '-cf', '-', '.'], { encoding: 'buffer' });
  let visualRmCalls = 0;
  const visualRmTimeouts = [];
  const visualExecDocker = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'container\n', stderr: '' };
    if (args[0] === 'exec' && args.includes('tar')) return { stdout: artifactTar, stderr: '' };
    if (args[0] === 'exec') return { stdout: 'visual ok', stderr: '' };
    if (args[0] === 'rm') {
      visualRmCalls++;
      visualRmTimeouts.push(opts?.timeout);
      if (visualRmCalls === 1) {
        throw Object.assign(new Error('rm timed out'), { code: 'ETIMEDOUT', killed: false, signal: null });
      }
      if (visualRmCalls === 2) {
        throw Object.assign(new Error('rm killed'), { code: null, killed: false, signal: 'SIGKILL' });
      }
      return { stdout: args[2], stderr: '' };
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };

  const visualResult = await offlineVisualRunner(journal, { execDocker: visualExecDocker })(
    { task_id: '5039', worktree: repo, candidate_sha: sha },
    { visual: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } });
  assert.equal(visualResult.ok, true);
  assert.equal(visualRmCalls, 3);
  assert.deepEqual(visualRmTimeouts, [30_000, 30_000, 30_000]);
});

test('cleanupContainer fails closed on non-transient errors and on persistent transient failures after retries', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  // Non-transient error (e.g. permission denied or bare error) must throw immediately without retrying.
  for (const permanentError of [
    Object.assign(new Error('Command failed: docker rm -f board-check-x'), {
      code: 1,
      killed: false,
      signal: null,
      stderr: 'permission denied while trying to connect to the Docker daemon socket',
    }),
    new Error(''),
  ]) {
    let rmCalls = 0;
    const rmTimeouts = [];
    const execDocker = async (_file, args, opts) => {
      if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
      if (args[0] === 'run') return { stdout: 'checks ok', stderr: '' };
      if (args[0] === 'rm') {
        rmCalls++;
        rmTimeouts.push(opts?.timeout);
        throw permanentError;
      }
      throw new Error(`unexpected docker call ${args.join(' ')}`);
    };

    await assert.rejects(
      offlineDockerRunner(journal, { execDocker })(
        { task_id: '5040', worktree: repo, candidate_sha: sha },
        { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } }),
      err => err === permanentError,
    );
    assert.equal(rmCalls, 1);
    assert.deepEqual(rmTimeouts, [30_000]);
  }

  // Persistent transient timeout across all bounded retries (maxRetries = 3 => 4 attempts) must fail closed.
  let persistentCalls = 0;
  const persistentTimeouts = [];
  const persistentErr = Object.assign(new Error('Command failed: docker rm -f board-check-x'), {
    killed: true,
    code: null,
    signal: 'SIGTERM',
    stderr: '',
  });
  const execPersistent = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'checks ok', stderr: '' };
    if (args[0] === 'rm') {
      persistentCalls++;
      persistentTimeouts.push(opts?.timeout);
      throw persistentErr;
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };

  await assert.rejects(
    offlineDockerRunner(journal, { execDocker: execPersistent })(
      { task_id: '5041', worktree: repo, candidate_sha: sha },
      { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } }),
    err => err === persistentErr,
  );
  assert.equal(persistentCalls, 4);
  assert.deepEqual(persistentTimeouts, [30_000, 30_000, 30_000, 30_000]);
});

test('cleanupContainer preserves retryOnMissing and immediate No such container resolution', async t => {
  const { root, repo, sha } = await repoFixture(t);
  const journal = join(root, 'journal');
  await mkdir(journal);

  // Completed run (retryOnMissing: false): immediate No such container resolves in 1 call.
  let singleMissingCalls = 0;
  const execSingleMissing = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') return { stdout: 'checks ok', stderr: '' };
    if (args[0] === 'rm') {
      singleMissingCalls++;
      assert.equal(opts?.timeout, 30_000);
      throw Object.assign(new Error('rm failed'), {
        stderr: 'Error response from daemon: No such container: board-check-x',
      });
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const okSingle = await offlineDockerRunner(journal, { execDocker: execSingleMissing })(
    { task_id: '5042', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['true'], cwd: '.', timeoutMs: 1000 } });
  assert.equal(okSingle.ok, true);
  assert.equal(singleMissingCalls, 1);

  // Timed-out run (retryOnMissing: true): repeated No such container retries maxRetries+1 times then resolves cleanly.
  let missingTimeoutCalls = 0;
  const execAllMissing = async (_file, args, opts) => {
    if (args[0] === 'info') return { stdout: '["name=rootless"]', stderr: '' };
    if (args[0] === 'run') {
      throw Object.assign(new Error('Command failed: docker run'), {
        killed: true,
        code: null,
        signal: 'SIGKILL',
        stdout: '',
        stderr: '',
      });
    }
    if (args[0] === 'rm') {
      missingTimeoutCalls++;
      assert.equal(opts?.timeout, 30_000);
      throw Object.assign(new Error('rm failed'), {
        stderr: 'Error response from daemon: No such container: board-check-x',
      });
    }
    throw new Error(`unexpected docker call ${args.join(' ')}`);
  };
  const timedOutAllMissing = await offlineDockerRunner(journal, { execDocker: execAllMissing })(
    { task_id: '5043', worktree: repo, candidate_sha: sha },
    { check: { image: IMAGE, argv: ['sleep', '10'], cwd: '.', timeoutMs: 1000 } });
  assert.equal(timedOutAllMissing.timedOut, true);
  assert.equal(missingTimeoutCalls, 4);
});

test('isTransientContainerCleanupError classifies transient vs permanent cleanup failures', () => {
  for (const transient of [
    { stderr: 'Error response from daemon: No such container: board-check-x' },
    { message: 'No such container: board-check-x' },
    { killed: true },
    { code: 'ETIMEDOUT' },
    { signal: 'SIGTERM' },
    { signal: 'SIGKILL' },
    { stderr: 'Error response from daemon: removal of container abc123 is already in progress' },
    { message: 'Removal of container abc123 IS ALREADY IN PROGRESS' },
  ]) {
    assert.equal(isTransientContainerCleanupError(transient), true, JSON.stringify(transient));
  }
  for (const permanent of [
    null,
    undefined,
    {},
    { killed: false, code: 1, signal: null, stderr: 'permission denied', message: 'Command failed' },
    { signal: 'SIGINT', stderr: 'interrupted' },
  ]) {
    assert.equal(isTransientContainerCleanupError(permanent), false, JSON.stringify(permanent));
  }
});

test('cleanupContainer enforces linear backoff, skips sleep after final attempt, and stops after contention clears', async () => {
  // 1) retryOnMissing=true with persistent No such container: 4 attempts, exact sleeps [50, 100, 150], no sleep after attempt 4.
  {
    const sleeps = [];
    const timeouts = [];
    let calls = 0;
    await cleanupContainer('board-check-a', async (_file, _args, opts) => {
      calls++;
      timeouts.push(opts?.timeout);
      throw Object.assign(new Error('rm failed'), { stderr: 'No such container: board-check-a' });
    }, { retryOnMissing: true, sleep: async ms => { sleeps.push(ms); } });
    assert.equal(calls, 4);
    assert.deepEqual(timeouts, [30_000, 30_000, 30_000, 30_000]);
    assert.deepEqual(sleeps, [50, 100, 150]);
  }

  // 2) retryOnMissing=true when attempt 1 sees already-in-progress contention and attempt 2 sees No such container:
  // resolves cleanly on attempt 2 without extra missing retries.
  {
    const sleeps = [];
    let calls = 0;
    await cleanupContainer('board-check-b', async () => {
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error('rm failed'), {
          stderr: 'Error response from daemon: removal of container board-check-b is already in progress',
        });
      }
      throw Object.assign(new Error('rm failed'), {
        stderr: 'Error response from daemon: No such container: board-check-b',
      });
    }, { retryOnMissing: true, sleep: async ms => { sleeps.push(ms); } });
    assert.equal(calls, 2);
    assert.deepEqual(sleeps, [50]);
  }

  // 3) Persistent transient timeout with custom maxRetries/retryDelayMs: exact backoff and no trailing sleep before throwing.
  {
    const sleeps = [];
    let calls = 0;
    const timeoutErr = Object.assign(new Error('rm timed out'), { killed: true, signal: 'SIGTERM' });
    await assert.rejects(
      cleanupContainer('board-check-c', async () => {
        calls++;
        throw timeoutErr;
      }, { maxRetries: 2, retryDelayMs: 25, sleep: async ms => { sleeps.push(ms); } }),
      err => err === timeoutErr,
    );
    assert.equal(calls, 3);
    assert.deepEqual(sleeps, [25, 50]);
  }

  // 4) Non-transient error fails closed immediately with 0 sleeps.
  {
    const sleeps = [];
    let calls = 0;
    const permErr = Object.assign(new Error('rm failed'), { code: 1, stderr: 'permission denied' });
    await assert.rejects(
      cleanupContainer('board-check-d', async () => {
        calls++;
        throw permErr;
      }, { retryOnMissing: true, sleep: async ms => { sleeps.push(ms); } }),
      err => err === permErr,
    );
    assert.equal(calls, 1);
    assert.deepEqual(sleeps, []);
  }
});
