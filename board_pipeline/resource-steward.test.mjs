import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as steward from './resource-steward.mjs';
import { kernelLock } from './slot.mjs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, utimes } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { requireWorkspaceSpace } from '../ops/local/check-workspace-space.mjs';
import { once } from 'node:events';
import { join } from 'node:path';
import {
  availableGiB, classifyTmpEntry, defaultCacheRoots, defaultJournalPath, DEFAULT_MOUNTS, DOCKER_ACTIONS,
  escalateViaCommand, evaluateDisk, evaluateRam, measureMount, openJournal, parseArgv,
  parseBbThreadList, parseHcTerminalList, parseMemInfo, pruneCacheRoot, pruneExpiredTmp, raiseAlarm, runSteward,
  selectIdleHcTerminals, selectIdleThreads,
} from './resource-steward.mjs';

const GiB = 1024n ** 3n;
const bytesGiB = n => n * GiB;
const DAY_MS = 86_400_000;

const sandbox = async label => mkdtemp(join(tmpdir(), `rsteward-${label}-`));
const pathWithBuildBudget = async fallback => {
  let lastError;
  for (const candidate of [...new Set(['/dev/shm', '/run', fallback])]) {
    try {
      await requireWorkspaceSpace(candidate, 'build');
      return candidate;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
};
// mtime в прошлом/будущем без ожидания реального времени
const age = async (path, days) => {
  const ts = new Date(Date.now() - days * DAY_MS);
  await utimes(path, ts, ts);
};
const silent = () => Object.assign(async () => {}, { close: async () => {} });

const sessionId = '82710000-0000-4000-8000-000000000014';
const idleRole = { id: 'tracker', machine: 'cloud-worker', hibernateAfterMin: 45,
  spaces: ['Project'], tabName: 'Tracker', label: 'Tracker', prompt: 'Track.' };
const idleAt = 3_000_000;
const idleTerm = { address: 't7', name: 'role-seven', state: 'live', pid: 712,
  argv: ['agy', '--resume', sessionId], created_ms: 1, status_ms: idleAt - 45 * 60_000,
  status: { state: 'idle' }, screen: 'exact', records: {},
  labels: { 'herdr.space': 'space1', 'herdr.tab': 'Tracker' } };
const cleanRead = { how: 'screen', text: '> ', complete: true };
const evidence = () => ({ role: idleRole, terminal: idleTerm, attemptFree: true, unfocused: true,
  childFree: true, read: cleanRead, slotFree: true, session: { harness: 'agy', sessionId, verified: true } });

test('hibernation selects at the 45-minute boundary iff all eight observations allow it (256 combinations)', () => {
  const select = steward.selectHibernatableRoles;
  assert.equal(typeof select, 'function', 'hibernation must expose its fail-closed selection');
  const veto = [
    r => { r.attemptFree = false; },
    r => { r.role.hibernateAfterMin = null; },
    r => { r.terminal.status_ms++; },
    r => { r.unfocused = false; },
    r => { r.childFree = false; },
    r => { r.read.text = 'AskUserQuestion: choose an option'; },
    r => { r.slotFree = false; },
    r => { r.session = null; },
  ];
  for (let mask = 0; mask < 256; mask++) {
    const row = structuredClone(evidence());
    veto.forEach((change, i) => { if (mask & (1 << i)) change(row); });
    assert.deepEqual(select([row], idleAt), mask === 0 ? [row] : [], `veto mask ${mask}`);
  }
  for (const change of [
    r => { r.terminal.labels['darkfactory.task'] = ''; }, r => { delete r.terminal.labels; },
    r => { r.role.hibernateAfterMin = 0; }, r => { r.role.hibernateAfterMin = -1; },
    r => { r.role.id = 'cto'; }, r => { r.role.machine = 'cloud-hub'; },
    r => { r.terminal.status_ms = null; }, r => { r.terminal.status_ms = idleAt + 1; },
    r => { r.terminal.status = { state: 'working' }; }, r => { r.read.complete = false; },
    r => { r.read.text = 'Allow this action? [y/N]'; }, r => { r.read.text = 'Streaming... Esc to interrupt'; },
    r => { r.session.harness = 'other'; }, r => { r.session.verified = false; },
    ...['attemptFree', 'unfocused', 'childFree', 'read', 'slotFree', 'session'].map(k => r => { delete r[k]; }),
  ]) {
    const row = structuredClone(evidence()); change(row);
    assert.deepEqual(select([row], idleAt), [], String(change));
  }
  assert.deepEqual(select([null, {}], idleAt), []);
  assert.deepEqual(select([], idleAt), []);
});

test('hibernator CLI: real slot flock, WAL, socket, task children, session proof, write-before-TERM and wake', async t => {
  const cli = new URL('../ops/local/df-hibernator.mjs', import.meta.url);
  assert.ok(existsSync(cli), 'the worker hibernation CLI must be installed in source');
  const { runHibernator } = await import(cli);
  const home = await sandbox('hibernate');
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateHome = join(home, 'state'), configHome = join(home, 'config'), proc = join(home, 'proc');
  const slots = join(stateHome, 'darkfactory-lab/slots'), wal = join(home, 'journal'), folder = join(home, 'repo');
  const core = join(stateHome, 'herdr-core/default'), socket = join(home, 'default.sock');
  const stores = join(home, '.gemini/antigravity-cli/conversations'), db = join(stores, `${sessionId}.db`);
  const term = { ...structuredClone(idleTerm), cwd: folder, foreground: { pid: 712, name: 'agy',
    argv: idleTerm.argv, cwd: folder } };
  for (const dir of [wal, folder, slots, core, stores, join(configHome, 'darkfactory'), join(proc, 'net'),
    join(proc, '712/task/712'), join(proc, '712/task/713'), join(proc, '712/fd'), join(proc, 'sys/kernel/random')]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), sessionId);
  await writeFile(join(proc, '712/stat'), `712 (agy) S ${Array(18).fill('0').join(' ')} 123 0\n`);
  await symlink(folder, join(proc, '712/cwd'));
  await writeFile(join(proc, '712/cmdline'), term.argv.join('\0') + '\0');
  await writeFile(join(proc, '712/task/712/children'), '');
  const children = join(proc, '712/task/713/children');
  await writeFile(children, '');
  const header = 'Num RefCount Protocol Flags Type St Inode Path\n';
  const listening = `0000: 0002 0000 00010000 0001 01 99 ${socket}\n`;
  await writeFile(join(proc, 'net/unix'), header + listening);
  await writeFile(join(configHome, 'darkfactory/roles.json'), JSON.stringify({ schemaVersion: 1, roles: [idleRole] }));
  await writeFile(join(core, 'docs.json'), JSON.stringify({ 'herdr-app': { value: { spaces: [{
    id: 'space1', name: 'Project', folder, tabs: [{ id: 'tab1', name: 'Tracker', root: { content: { terminal: 't7' } } }],
  }] } } }));
  const key = createHash('sha256').update(folder).digest('hex');
  const st = await stat(wal);
  await writeFile(join(slots, `${key}.json`), JSON.stringify({ state: wal, device: st.dev, inode: st.ino }));
  const attempt = join(wal, 'attempt.json');
  await writeFile(attempt, 'null');
  const privateDir = join(stateHome, 'darkfactory/hibernator'), ledger = join(privateDir, 'hibernated-sessions.json');
  let screen = cleanRead, signals = 0;
  const io = { home, stateHome, configHome, proc, socket, now: () => idleAt, worker: true,
    hc: async args => args[0] === 'read' ? screen : args[0] === 'ls' ? { terminals: [term] } : term,
    signal: async (target) => {
      assert.equal(target.pid, 712);
      const text = await readFile(ledger, 'utf8');
      assert.ok(text.includes(sessionId), 'resume id must already be published');
      assert.ok(!text.includes(home) && !text.includes('Track.'), 'no paths or prompt in ledger');
      signals++;
      term.state = 'finished';
    } };
  const tick = (...args) => runHibernator(args, io);
  const none = async () => assert.equal((await tick()).eligible, 0);
  await none(); // argv alone does not prove a saved conversation
  await writeFile(db, Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(4096)]));
  assert.equal((await tick()).eligible, 1);
  assert.equal(existsSync(privateDir), false, 'default CLI is read-only');
  await writeFile(attempt, '{"phase":"working","threadId":"role-seven"}'); await none();
  await writeFile(attempt, 'null');
  const unlock = await kernelLock(join(slots, `${key}.lock`));
  try { await none(); } finally { await unlock(); }
  await writeFile(children, '800'); await none(); await writeFile(children, '');
  await writeFile(join(proc, 'net/unix'), header + listening + `0001: 0003 0000 00000000 0001 03 100 ${socket}\n`);
  await none(); await writeFile(join(proc, 'net/unix'), header + listening);
  screen = { ...cleanRead, text: 'Permission required [Y/n]' }; await none(); screen = cleanRead;
  assert.equal(signals, 0);
  await mkdir(privateDir, { recursive: true, mode: 0o700 });
  await mkdir(ledger);
  await assert.rejects(tick('--apply')); assert.equal(signals, 0);
  await rm(ledger, { recursive: true });
  await tick('--apply'); await tick('--apply');
  assert.equal(signals, 1);
  const [entry] = await tick('list');
  assert.deepEqual([entry.spaceId, entry.roleId, entry.tabId], ['space1', 'tracker', 'tab1']);
  assert.equal((await stat(ledger)).mode & 0o777, 0o600);
  await rm(db);
  const claim = ['claim', 'space1', 'tracker', entry.ticket, folder];
  assert.deepEqual(await tick(...claim), { status: 'expired' });
  await assert.rejects(tick(...claim), 'duplicate click cannot claim the same receipt');
});

test('hibernator timer invokes active worker-only service, with an explicit dry-run CLI option', async () => {
  const local = new URL('../ops/local/', import.meta.url);
  for (const name of ['df-hibernator.service.in', 'df-hibernator.timer.in']) {
    assert.ok(existsSync(new URL(name, local)), `missing ${name}`);
  }
  const service = await readFile(new URL('df-hibernator.service.in', local), 'utf8');
  assert.match(service, /^ConditionHost=.+$/m);
  assert.match(service, /^ExecStart=.*df-hibernator\.mjs --apply\b/m);
  const timer = await readFile(new URL('df-hibernator.timer.in', local), 'utf8');
  assert.match(timer, /^Unit=df-hibernator\.service$/m);
  assert.match(timer, /^OnUnitActiveSec=\S+/m);
});

const thread = (id, over = {}) => ({
  id, status: 'idle', pinnedAt: null, queuedWork: 'none', hasPendingInteraction: false,
  activity: { activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0, activeWorkflowCount: 0 },
  ...over,
});

// --- Пороги 8 / 2 GiB и 1.5 GiB ---------------------------------------------

test('disk thresholds: exactly 5 GiB is ok, below is tier1, below 2 is alarm', () => {
  assert.equal(evaluateDisk(bytesGiB(8n)), 'ok');
  assert.equal(evaluateDisk(bytesGiB(8n) - 1n), 'tier1');
  assert.equal(evaluateDisk(bytesGiB(5n)), 'tier1');
  assert.equal(evaluateDisk(bytesGiB(2n)), 'tier1'); // ровно 2 — ещё не тревога
  assert.equal(evaluateDisk(bytesGiB(2n) - 1n), 'alarm');
  assert.equal(evaluateDisk(0n), 'alarm');
});

test('ram threshold: exactly 1.5 GiB is fine, a byte less is low', () => {
  assert.equal(evaluateRam(1_610_612_736n), false);
  assert.equal(evaluateRam(1_610_612_735n), true);
  assert.equal(evaluateRam(0n), true);
});

test('custom RAM floor uses the strict byte boundary throughout a steward tick', async () => {
  const flags = parseArgv(['--ram-min-gib', '0.5']);
  assert.equal(flags.ramMinGiB, 0.5);
  for (const [bytes, low] of [[GiB / 2n - 1n, true], [GiB / 2n, false], [953n << 20n, false]]) {
    const events = [], calls = [];
    const journal = Object.assign(async e => events.push(e), { close: async () => {} });
    const result = await runSteward({ ramMinGiB: flags.ramMinGiB, journalPath: '/unused', journalFactory: async () => journal,
      mounts: ['/'], statfsImpl: async () => 9n * GiB, memInfoImpl: async () => bytes, runtime: 'hc',
      execHc: async args => { calls.push(args); return { code: 0, stdout: '{"terminals":[]}' }; } });
    assert.equal(result.ram.low, low);
    assert.deepEqual(events.filter(e => e.event === 'ram_low').map(e => e.thresholdGiB), low ? [0.5] : []);
    assert.deepEqual(calls, low ? [['ls', '--json']] : []);
  }
});
test('RAM floor is a positive finite number and invalid configuration precedes side effects', async () => {
  for (const v of [0, -1, NaN, Infinity, -Infinity, null, '0.5']) {
    await assert.rejects(runSteward({ ramMinGiB: v, journalPath: '/unused', journalFactory: assert.fail }), /ram_min_gib_invalid/);
  }
  for (const v of ['', '0', '-1', 'NaN', 'Infinity', '0.5x']) assert.throws(() => parseArgv(['--ram-min-gib', v]), /ram_min_gib_invalid/);
  assert.throws(() => parseArgv(['--ram-min-gib']), /missing value/);
});
test('RAM floor comparison remains exact for small fractions and large finite thresholds', () => {
  for (const threshold of [Number.MIN_VALUE, 1.25 / 2 ** 30, 0.1875, 1.5, 16, Number.MAX_VALUE]) {
    const floor = BigInt(Math.trunc(threshold)) * GiB + BigInt(Math.ceil((threshold % 1) * Number(GiB)));
    for (const bytes of [0n, floor - 1n, floor, floor + 1n]) assert.equal(evaluateRam(bytes, threshold), bytes < floor);
  }
});

test('threshold checks fail closed on unusable data', () => {
  assert.throws(() => evaluateDisk(5), /bigint/);
  assert.throws(() => evaluateDisk(-1n), /bigint/);
  assert.throws(() => evaluateRam('1000'), /bigint/);
});

test('availableGiB reports two-decimal GiB from bigint bytes', () => {
  assert.equal(availableGiB(bytesGiB(4n) + GiB / 2n), 4.5);
  assert.equal(availableGiB(1_610_612_736n), 1.5);
});

test('parseMemInfo reads MemAvailable in kB; missing field is an error, not zero', () => {
  const meminfo = 'MemTotal:       16384000 kB\nMemFree:         1000000 kB\nMemAvailable:    1572864 kB\n';
  assert.equal(parseMemInfo(meminfo), 1572864n * 1024n);
  assert.throws(() => parseMemInfo('MemTotal: 100 kB\n'), /MemAvailable/);
  assert.throws(() => parseMemInfo('MemAvailable: many kB\n'), /unreadable/);
});

// --- Классификация /tmp/df-* -------------------------------------------------

const dirStat = mtime => ({ isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, mtimeMs: mtime });
const fileStat = mtime => ({ isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mtimeMs: mtime });
const now = 1_000_000_000_000;

test('tmp allowlist: only expired df-* entries are deletable', () => {
  const cutoff = now - 7 * DAY_MS;
  assert.deepEqual(classifyTmpEntry('df-build-123', fileStat(cutoff - 1), { cutoffMs: cutoff }),
    { action: 'delete', kind: 'file' });
  assert.deepEqual(classifyTmpEntry('df-build-123', dirStat(cutoff - 1), { cutoffMs: cutoff }),
    { action: 'delete', kind: 'dir' });
  assert.equal(classifyTmpEntry('df-fresh', fileStat(cutoff), { cutoffMs: cutoff }).action, 'keep'); // ровно на пороге — жив
  assert.equal(classifyTmpEntry('other-session', fileStat(cutoff - 100), { cutoffMs: cutoff }).action, 'keep');
  assert.equal(classifyTmpEntry('dfx', fileStat(cutoff - 100), { cutoffMs: cutoff }).action, 'keep');
  // pytest-of-* — тоже allowlist, но только каталоги (живой инцидент с /tmp)
  assert.deepEqual(classifyTmpEntry('pytest-of-fixture', dirStat(cutoff - 1), { cutoffMs: cutoff }),
    { action: 'delete', kind: 'dir' });
  assert.equal(classifyTmpEntry('pytest-of-fixture', dirStat(cutoff), { cutoffMs: cutoff }).action, 'keep');
  assert.equal(classifyTmpEntry('pytest-of-fixture', fileStat(cutoff - 1), { cutoffMs: cutoff }).action, 'keep');
  assert.equal(classifyTmpEntry('pytest-of-fixture', fileStat(cutoff - 1), { cutoffMs: cutoff }).reason, 'allowlist_dir_only');
});

test('tmp allowlist: expired board/review leftovers are directories-only and age-gated', () => {
  const cutoff = now - 7 * DAY_MS;
  for (const name of ['board-check-abc', 'board-review-abc', 'board-visual-abc', 'board-arbiter-abc', 'neon-review-abc']) {
    assert.deepEqual(classifyTmpEntry(name, dirStat(cutoff - 1), { cutoffMs: cutoff }),
      { action: 'delete', kind: 'dir' }, name);
    assert.equal(classifyTmpEntry(name, dirStat(cutoff), { cutoffMs: cutoff }).reason, 'not_expired', name);
    assert.equal(classifyTmpEntry(name, fileStat(cutoff - 1), { cutoffMs: cutoff }).reason, 'allowlist_dir_only', name);
  }
  assert.equal(classifyTmpEntry('board-other-abc', dirStat(cutoff - 1), { cutoffMs: cutoff }).action, 'keep');
  assert.equal(classifyTmpEntry('neon-reviewx-abc', dirStat(cutoff - 1), { cutoffMs: cutoff }).action, 'keep');
});

test('tmp refuse: symlinks, special files and unsafe names are never deleted', () => {
  const cutoff = now - 7 * DAY_MS;
  const symlinkStat = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, mtimeMs: 0 };
  assert.equal(classifyTmpEntry('df-link', symlinkStat, { cutoffMs: cutoff }).reason, 'symlink');
  assert.equal(classifyTmpEntry('pytest-of-link', symlinkStat, { cutoffMs: cutoff }).reason, 'symlink');
  const fifoStat = { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => false, mtimeMs: 0 };
  assert.equal(classifyTmpEntry('df-fifo', fifoStat, { cutoffMs: cutoff }).reason, 'special_file');
  assert.equal(classifyTmpEntry('..', fileStat(0), { cutoffMs: cutoff }).reason, 'unsafe_name');
  assert.equal(classifyTmpEntry('a/b', fileStat(0), { cutoffMs: cutoff }).reason, 'unsafe_name');
});

test('pruneExpiredTmp deletes only expired df-* and pytest-of-*, keeps everything else (real fs)', async () => {
  const root = await sandbox('tmp');
  try {
    await mkdir(join(root, 'df-old-dir'), { recursive: true });
    await writeFile(join(root, 'df-old-dir', 'inside.txt'), 'x');
    await writeFile(join(root, 'df-old-file'), 'x');
    await writeFile(join(root, 'df-fresh-file'), 'x');
    await writeFile(join(root, 'worktree-data'), 'precious');
    await mkdir(join(root, 'pytest-of-tester', 'pytest-3'), { recursive: true });
    await writeFile(join(root, 'pytest-of-tester', 'pytest-3', 'oldrun'), 'x');
    await mkdir(join(root, 'pytest-of-fresh'), { recursive: true });
    for (const [name, days] of [['df-old-dir', 30], ['df-old-file', 30], ['df-fresh-file', 1], ['worktree-data', 365],
      ['pytest-of-tester', 30], ['pytest-of-fresh', 1]]) {
      await age(join(root, name), days);
    }
    const events = [];
    const result = await pruneExpiredTmp({
      tmpRoot: root, cutoffMs: Date.now() - 7 * DAY_MS,
      journal: async e => events.push(e), fsImpl: await import('node:fs/promises'),
    });
    assert.equal(result.deleted, 3);
    assert.equal(result.refused, 0);
    assert.deepEqual(await readdir(root).then(n => n.sort()), ['df-fresh-file', 'pytest-of-fresh', 'worktree-data']);
    assert.ok(events.some(e => e.event === 'tmp_delete' && e.path === join(root, 'pytest-of-tester')));
    assert.ok(events.some(e => e.event === 'tmp_delete' && e.path === join(root, 'df-old-dir')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneExpiredTmp refuses a df-* symlink and leaves the target alive (real fs)', async () => {
  const root = await sandbox('link');
  const target = join(root, 'precious-target');
  try {
    await writeFile(target, 'real data');
    const link = join(root, 'df-old-link');
    await symlink(target, link);
    await age(link, 30);
    const result = await pruneExpiredTmp({
      tmpRoot: root, cutoffMs: Date.now() - 7 * DAY_MS, journal: silent(),
      fsImpl: await import('node:fs/promises'),
    });
    assert.equal(result.refused, 1);
    assert.equal(result.deleted, 0);
    assert.equal(await readFile(target, 'utf8'), 'real data');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- Кэши pip/npm/uv ----------------------------------------------------------

test('pruneCacheRoot deletes old files and emptied old dirs, keeps fresh content (real fs)', async () => {
  const root = await sandbox('cache');
  try {
    await mkdir(join(root, 'old-empty'), { recursive: true });
    await mkdir(join(root, 'mixed', 'deep'), { recursive: true });
    await writeFile(join(root, 'old-blob'), 'x');
    await writeFile(join(root, 'fresh-blob'), 'x');
    await writeFile(join(root, 'mixed', 'old-file'), 'x');
    await writeFile(join(root, 'mixed', 'deep', 'fresh-file'), 'x');
    for (const [p, days] of [['old-empty', 30], ['old-blob', 30], ['fresh-blob', 1], ['mixed', 30],
      ['mixed/old-file', 30], ['mixed/deep', 30], ['mixed/deep/fresh-file', 1]]) {
      await age(join(root, p), days);
    }
    const result = await pruneCacheRoot({
      root, cutoffMs: Date.now() - 7 * DAY_MS, journal: silent(),
      fsImpl: await import('node:fs/promises'),
    });
    assert.equal(result.deletedFiles, 2); // old-blob + mixed/old-file
    assert.equal(result.removedDirs, 1);  // только опустевший old-empty
    assert.deepEqual(await readdir(root).then(n => n.sort()), ['fresh-blob', 'mixed']);
    assert.deepEqual(await readdir(join(root, 'mixed')).then(n => n.sort()), ['deep']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCacheRoot never follows or deletes symlinks (real fs)', async () => {
  const root = await sandbox('cachelink');
  try {
    await writeFile(join(root, 'old-file'), 'x');
    await age(join(root, 'old-file'), 30);
    await symlink(join(root, 'precious-target'), join(root, 'old-symlink')); // висячая ссылка
    const result = await pruneCacheRoot({
      root, cutoffMs: Date.now() - 7 * DAY_MS, journal: silent(),
      fsImpl: await import('node:fs/promises'),
    });
    assert.equal(result.refused, 1);
    assert.equal(result.deletedFiles, 1); // только обычный старый файл
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCacheRoot rejects a symlinked cache root before realpath and preserves the target', async () => {
  const root = await sandbox('rootlink');
  try {
    const target = join(root, 'target-cache');
    const link = join(root, 'cache-link');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'old-blob'), 'precious');
    await age(join(target, 'old-blob'), 30);
    await symlink(target, link, 'dir');
    const events = [];
    const result = await pruneCacheRoot({
      root: link, cutoffMs: Date.now() - 7 * DAY_MS, journal: async e => events.push(e),
      fsImpl: await import('node:fs/promises'),
    });
    assert.equal(result.deletedFiles, 0);
    assert.equal(result.removedDirs, 0);
    assert.equal(result.refused, 1);
    assert.equal(await readFile(join(target, 'old-blob'), 'utf8'), 'precious');
    assert.ok(events.some(e => e.event === 'cache_skip' && e.root === link && e.reason === 'symlink'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCacheRoot respects the entry cap and reports truncation', async () => {
  const root = await sandbox('cap');
  try {
    for (const name of ['a', 'b', 'c']) {
      await writeFile(join(root, name), 'x');
      await age(join(root, name), 30);
    }
    const result = await pruneCacheRoot({
      root, cutoffMs: Date.now() - 7 * DAY_MS, journal: silent(),
      fsImpl: await import('node:fs/promises'), maxEntries: 2,
    });
    assert.equal(result.truncated, true);
    assert.equal(result.deletedFiles, 2);
    assert.equal((await readdir(root)).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneCacheRoot skips a missing cache root instead of failing the tick', async () => {
  const root = await sandbox('missing');
  const events = [];
  try {
    const result = await pruneCacheRoot({
      root: join(root, 'nope'), cutoffMs: Date.now(), journal: async e => events.push(e),
      fsImpl: await import('node:fs/promises'),
    });
    assert.equal(result.errors, 1);
    assert.ok(events.some(e => e.event === 'cache_skip'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- BB idle-треды -------------------------------------------------------------

test('only unambiguous idle threads are stoppable', () => {
  const { stoppable, skipped } = selectIdleThreads([
    thread('thr_aaa001'),                                   // чистый idle → stop
    thread('thr_aaa002', { status: 'active' }),             // активный → skip
    thread('thr_aaa003', { status: 'error' }),              // error → skip
    thread('thr_aaa004', { pinnedAt: 123 }),                // закреплён → skip
    thread('thr_aaa005', { queuedWork: 'turn' }),           // очередь → skip
    thread('thr_aaa006', { hasPendingInteraction: true }),  // интеракция → skip
    thread('thr_aaa007', { activity: { activeBackgroundAgentCount: 1 } }), // фон → skip
    thread('thr_aaa008'),                                   // config-pinned → skip
    thread('thr_aaa009'),                                   // свой тред → skip
    { id: 'not-a-thread' },                                 // мусорная запись → игнор
    null,
  ], { pinnedThreads: ['thr_aaa008'], selfThreadId: 'thr_aaa009' });
  assert.deepEqual(stoppable.map(t => t.id), ['thr_aaa001']);
  const reasons = Object.fromEntries(skipped.map(s => [s.id, s.reason]));
  assert.equal(reasons.thr_aaa002, 'status:active');
  assert.equal(reasons.thr_aaa003, 'status:error');
  assert.equal(reasons.thr_aaa004, 'pinned');
  assert.equal(reasons.thr_aaa005, 'queued_work');
  assert.equal(reasons.thr_aaa006, 'pending_interaction');
  assert.equal(reasons.thr_aaa007, 'background_activity');
  assert.equal(reasons.thr_aaa008, 'pinned_by_config');
  assert.equal(reasons.thr_aaa009, 'self');
});

test('portable hc and subproc worker sessions are inspected with the same idle safeguards', () => {
  const hcIdle = 'df-3840-d0d63638ee';
  const subprocIdle = 'subproc-d0d63638ee89';
  const { stoppable, skipped } = selectIdleThreads([
    thread(hcIdle),
    thread(subprocIdle),
    thread('thr_portablebb'),
    thread('df-3840-abcdef0123', { status: 'active' }),
    thread('subproc-abcdef012345', { queuedWork: 'turn' }),
    thread('df-3840-ABCDEF0123'),
    thread('subproc-xyz'),
    { id: 'df-slot-4' },
  ]);
  assert.deepEqual(stoppable.map(t => t.id), [hcIdle, subprocIdle, 'thr_portablebb']);
  const reasons = Object.fromEntries(skipped.map(s => [s.id, s.reason]));
  assert.equal(reasons['df-3840-abcdef0123'], 'status:active');
  assert.equal(reasons['subproc-abcdef012345'], 'queued_work');
  assert.equal(skipped.some(s => s.id === 'df-3840-ABCDEF0123'), false);
  assert.equal(skipped.some(s => s.id === 'subproc-xyz'), false);
  assert.equal(skipped.some(s => s.id === 'df-slot-4'), false);
});

test('parseBbThreadList accepts array, {threads} and fails on {ok:false}', () => {
  assert.deepEqual(parseBbThreadList('[{"id":"thr_a"}]'), [{ id: 'thr_a' }]);
  assert.deepEqual(parseBbThreadList('{"threads":[{"id":"thr_b"}]}'), [{ id: 'thr_b' }]);
  assert.throws(() => parseBbThreadList('{"ok":false,"error":{"code":"x","message":"boom"}}'), /boom/);
  assert.throws(() => parseBbThreadList('not json'), SyntaxError);
});

test('parseHcTerminalList accepts terminals object and compatibility array', () => {
  assert.deepEqual(parseHcTerminalList('{"terminals":[{"name":"df-10286-af4c3b8f7d"}]}'),
    [{ name: 'df-10286-af4c3b8f7d' }]);
  assert.deepEqual(parseHcTerminalList('[{"name":"df-10286-af4c3b8f7d"}]'),
    [{ name: 'df-10286-af4c3b8f7d' }]);
  assert.throws(() => parseHcTerminalList('{"ok":false,"error":{"message":"hc down"}}'), /hc down/);
  assert.throws(() => parseHcTerminalList('not json'), SyntaxError);
});

test('hc idle selection uses runtime names, protects ambiguous/live work and keeps kill addresses', () => {
  const idle = 'df-10286-af4c3b8f7d';
  const active = 'df-10286-0123456789';
  const pinned = 'df-10286-aaaaaaaaaa';
  const self = 'df-10286-bbbbbbbbbb';
  const ambiguous = 'df-10286-cccccccccc';
  const finished = 'df-10286-dddddddddd';
  const internallyPinned = 'df-10286-eeeeeeeeee';
  const { stoppable, skipped } = selectIdleHcTerminals([
    { address: 't7', name: idle, state: 'live', status: 'idle' },
    { address: 't8', name: active, state: 'live', status: 'working' },
    { address: 't9', name: pinned, state: 'live', status: { state: 'idle' } },
    { address: 't10', name: self, state: 'live', status: 'idle' },
    { address: 't11', name: ambiguous, state: 'live' },
    { address: 't12', name: finished, state: 'finished', status: 'idle' },
    { address: 't13', name: internallyPinned, state: 'live', status: 'idle', pinnedAt: 42 },
    { address: 't14', name: 'operator-shell', state: 'live', status: 'idle' },
  ], { pinnedThreads: [pinned], selfThreadId: self });
  assert.deepEqual(stoppable, [{ id: idle, address: 't7' }]);
  const reasons = Object.fromEntries(skipped.map(s => [s.id, s.reason]));
  assert.equal(reasons[active], 'status:working');
  assert.equal(reasons[pinned], 'pinned_by_config');
  assert.equal(reasons[self], 'self');
  assert.equal(reasons[ambiguous], 'status:running');
  assert.equal(reasons[finished], 'status:finished');
  assert.equal(reasons[internallyPinned], 'pinned');
  assert.equal(skipped.some(s => s.id === 'operator-shell'), false);
});

test('hc kill address stays with the matched live row when finished rows reuse a name', () => {
  const id = 'df-10286-af4c3b8f7d';
  const { stoppable, skipped } = selectIdleHcTerminals([
    { address: 't-live', name: id, state: 'live', status: 'idle' },
    { address: 't-finished', name: id, state: 'finished', status: 'idle' },
  ]);
  assert.deepEqual(stoppable, [{ id, address: 't-live' }]);
  assert.deepEqual(skipped, [{ id, reason: 'status:finished' }]);

  const duplicates = selectIdleHcTerminals([
    { address: 't-first', name: id, state: 'live', status: 'idle' },
    { address: 't-second', name: id, state: 'live', status: 'idle' },
  ]);
  assert.deepEqual(duplicates.stoppable, []);
  assert.deepEqual(duplicates.skipped, [
    { id, reason: 'duplicate_live_name' },
    { id, reason: 'duplicate_live_name' },
  ]);
});

// --- Журнал JSONL 0600 ----------------------------------------------------------

test('journal is JSONL with 0600 file in a 0700 dir, appended across opens', async () => {
  const dir = await sandbox('journal');
  const path = join(dir, 'nested', 'journal.jsonl');
  try {
    const first = await openJournal(path);
    await first({ event: 'tick_start', dryRun: false });
    await first.close();
    const second = await openJournal(path);
    await second({ event: 'tick_end', stopped: 0 });
    await second.close();
    const dirMode = (await stat(join(dir, 'nested'))).mode & 0o777;
    const fileMode = (await stat(path)).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);
    const lines = (await readFile(path, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 2);
    for (const line of lines) {
      const entry = JSON.parse(line);
      assert.ok(entry.ts && entry.event);
    }
    assert.equal(JSON.parse(lines[1]).event, 'tick_end');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('journal chmod restores 0600 on a pre-existing wider-open file', async () => {
  const dir = await sandbox('chmod');
  const path = join(dir, 'journal.jsonl');
  try {
    await writeFile(path, '', { mode: 0o644 });
    const journal = await openJournal(path);
    await journal({ event: 'x' });
    await journal.close();
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('journal open rejects a symlinked journal path with O_NOFOLLOW', async () => {
  const dir = await sandbox('jlink');
  try {
    const target = join(dir, 'target.jsonl');
    const link = join(dir, 'journal.jsonl');
    await writeFile(target, '');
    await symlink(target, link);
    await assert.rejects(openJournal(link), error => ['ELOOP', 'EINVAL'].includes(error?.code));
    assert.equal(await readFile(target, 'utf8'), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('openJournal closes the descriptor if the permission hardening step fails', async () => {
  let closes = 0;
  const fd = {
    chmod: async () => { throw new Error('chmod denied'); },
    write: async () => {},
    sync: async () => {},
    close: async () => { closes++; },
  };
  await assert.rejects(openJournal('/tmp/steward-open-failure.jsonl', {
    mkdir: async () => {},
    open: async () => fd,
  }), /chmod denied/);
  assert.equal(closes, 1);
});

test('runSteward closes the journal in finally when a write fails', async () => {
  let closes = 0;
  const journalFactory = async () => Object.assign(
    async () => { throw new Error('journal write failed'); },
    { close: async () => { closes++; } },
  );
  await assert.rejects(runSteward({
    mounts: ['/data'], journalPath: '/tmp/steward-journal-close-test.jsonl', journalFactory,
  }), /journal write failed/);
  assert.equal(closes, 1);
});

// --- Тревога и эскалация ---------------------------------------------------------

test('alarm triggers exactly one escalation with the owner question', async () => {
  const events = [];
  const journal = async e => events.push(e);
  const escalations = [];
  const result = await raiseAlarm({
    mount: '/', availableBytes: bytesGiB(1n), journalPath: '/state/journal.jsonl',
    escalate: async payload => { escalations.push(payload); return { code: 0 }; },
    journal,
  });
  assert.equal(result.escalated, true);
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].reason, 'disk_alarm');
  assert.equal(escalations[0].mount, '/');
  assert.equal(escalations[0].availableGiB, 1);
  assert.equal(escalations[0].afterTier1, true);
  assert.match(escalations[0].question, /расследование LLM-агента Steward/);
  assert.ok(events.some(e => e.event === 'alarm'));
  assert.ok(events.some(e => e.event === 'escalation' && e.code === 0));
});

test('alarm without a configured hook is journaled honestly, escalation skipped', async () => {
  const events = [];
  const result = await raiseAlarm({
    mount: '/mnt/fixture', availableBytes: bytesGiB(1n), journal: async e => events.push(e),
  });
  assert.equal(result.raised, true);
  assert.equal(result.escalated, false);
  assert.ok(events.some(e => e.event === 'escalation_skipped' && e.reason === 'no_hook_configured'));
});

test('escalation hook failure does not crash the alarm', async () => {
  const events = [];
  const result = await raiseAlarm({
    mount: '/', availableBytes: bytesGiB(1n), escalate: async () => { throw new Error('hook down'); },
    journal: async e => events.push(e),
  });
  assert.equal(result.escalated, true);
  assert.ok(events.some(e => e.event === 'escalation' && /hook down/.test(e.detail)));
});

// --- Интеграция тика --------------------------------------------------------------

// Контракт runSteward: statfsImpl(mount) → bigint свободных байт.
const mountStat = bytes => async () => bytes;
const realFs = () => import('node:fs/promises');

test('quiet tick: above 5 GiB and enough RAM — zero actions, zero LLM calls', async () => {
  const root = await sandbox('quiet');
  const journalPath = join(root, 'state', 'journal.jsonl');
  try {
    await mkdir(join(root, 'tmp', 'df-old'), { recursive: true });
    await age(join(root, 'tmp', 'df-old'), 30);
    const dockerCalls = [];
    const bbCalls = [];
    const escalations = [];
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)), memInfoImpl: async () => bytesGiB(4n),
      tmpRoot: join(root, 'tmp'), journalPath,
      execDocker: async args => { dockerCalls.push(args); return { code: 0, stdout: '', stderr: '' }; },
      execBb: async args => { bbCalls.push(args); return { code: 0, stdout: '[]', stderr: '' }; },
      escalate: async payload => { escalations.push(payload); return { code: 0 }; },
      now: 1_700_000_000_000,
    });
    assert.equal(summary.tier1, null);
    assert.equal(summary.alarm.raised, false);
    assert.equal(summary.ram.low, false);
    assert.equal(dockerCalls.length, 0);
    assert.equal(bbCalls.length, 0);
    assert.equal(escalations.length, 0); // 0 LLM на штатном ходе
    assert.ok(await readdir(join(root, 'tmp')).then(n => n.includes('df-old')));
    const events = (await readFile(journalPath, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(events.map(e => e.event), ['tick_start', 'measurement', 'ram_measurement', 'tick_end']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('tier1 tick: docker prune, expired tmp and caches cleaned; no alarm above 2 GiB', async () => {
  const root = await sandbox('tier1');
  const journalPath = join(root, 'state', 'journal.jsonl');
  try {
    await mkdir(join(root, 'tmp', 'df-old'), { recursive: true });
    await writeFile(join(root, 'tmp', 'df-old', 'x'), 'x');
    await writeFile(join(root, 'tmp', 'df-new'), 'x');
    await mkdir(join(root, 'cachepip'), { recursive: true });
    await writeFile(join(root, 'cachepip', 'old-blob'), 'x');
    for (const [rel, ageDays] of [['tmp/df-old', 30], ['tmp/df-old/x', 30], ['tmp/df-new', 1], ['cachepip/old-blob', 30]]) {
      await age(join(root, rel), ageDays);
    }
    const statfsImpl = async () => bytesGiB(4n); // до уборки < 8 GiB
    const dockerCalls = [];
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl, memInfoImpl: async () => bytesGiB(8n),
      tmpRoot: join(root, 'tmp'),
      cacheRoots: [{ kind: 'pip', path: join(root, 'cachepip') }],
      journalPath,
      execDocker: async args => { dockerCalls.push(args); return { code: 0, stdout: 'Total reclaimed space: 1GB', stderr: '' }; },
      execBb: async () => ({ code: 0, stdout: '[]', stderr: '' }),
    });
    assert.deepEqual(dockerCalls, [['builder', 'prune', '-f'], ['image', 'prune', '-f']]);
    assert.equal(summary.tier1.tmp.deleted, 1);
    assert.equal(summary.tier1.caches[0].deletedFiles, 1);
    assert.deepEqual(await readdir(join(root, 'tmp')).then(n => n.sort()), ['df-new']);
    assert.equal((await readdir(join(root, 'cachepip'))).length, 0);
    assert.equal(summary.alarm.raised, false);
    // после уборки места стало больше, но ниже 8 — пост-измерение в журнале
    const events = (await readFile(journalPath, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'measurement_post' && e.level === 'tier1'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('alarm: below 2 GiB after tier1 → exactly one escalation, even with two alarm mounts', async () => {
  const root = await sandbox('alarm');
  const journalPath = join(root, 'state', 'journal.jsonl');
  try {
    let measurement = 0;
    const statfsImpl = async () => {
      measurement++;
      // первые два вызова — до Тира 1 (tier1), далее — после уборки (alarm)
      return measurement <= 2 ? bytesGiB(4n) : bytesGiB(1n);
    };
    const escalations = [];
    const summary = await runSteward({
      mounts: ['/', '/data'], statfsImpl, memInfoImpl: async () => bytesGiB(8n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [],
      journalPath,
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBb: async () => ({ code: 0, stdout: '[]', stderr: '' }),
      escalate: async payload => { escalations.push(payload); return { code: 0 }; },
    });
    assert.equal(summary.alarm.raised, true);
    assert.equal(summary.alarm.escalated, true);
    assert.equal(escalations.length, 1); // одна эскалация на тик
    assert.equal(escalations[0].reason, 'disk_alarm');
    assert.ok(escalations[0].availableGiB < 2);
    const events = (await readFile(journalPath, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'alarm'));
    assert.ok(events.some(e => e.event === 'escalation'));
    assert.equal(events[events.length - 1].event, 'tick_end');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('alarm still fires honestly when no escalation hook is configured', async () => {
  const root = await sandbox('nohook');
  try {
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(1n)), memInfoImpl: async () => bytesGiB(8n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    assert.equal(summary.alarm.raised, true);
    assert.equal(summary.alarm.escalated, false);
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'escalation_skipped'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('RAM below 1.5 GiB: stops only clean idle threads, protects active/pinned/self', async () => {
  const root = await sandbox('ram');
  try {
    const threads = [
      thread('thr_idle01'), thread('thr_idle02'),
      thread('thr_busy01', { status: 'active' }),
      thread('thr_pin01', { pinnedAt: 42 }),
      thread('thr_self1'),
    ];
    const bbCalls = [];
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBb: async args => { bbCalls.push(args); return { code: 0, stdout: JSON.stringify(threads), stderr: '' }; },
      selfThreadId: 'thr_self1',
    });
    assert.equal(summary.ram.low, true);
    assert.equal(summary.ram.stopped, 2);
    assert.deepEqual(bbCalls, [['thread', 'list', '--json'], ['thread', 'stop', 'thr_idle01'], ['thread', 'stop', 'thr_idle02']]);
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const stops = events.filter(e => e.event === 'ram_stop');
    assert.equal(stops.length, 2);
    assert.ok(summary.ram.skipped.some(s => s.id === 'thr_busy01' && s.reason === 'status:active'));
    assert.ok(summary.ram.skipped.some(s => s.id === 'thr_pin01' && s.reason === 'pinned'));
    assert.ok(summary.ram.skipped.some(s => s.id === 'thr_self1' && s.reason === 'self'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bb thread stop with non-zero exit code is an error, not a counted stop', async () => {
  const root = await sandbox('ramcode');
  try {
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBb: async args => {
        if (args[1] === 'stop') return { code: 3, stdout: '', stderr: `cannot stop ${args[2]}` };
        return { code: 0, stdout: JSON.stringify([thread('thr_idle01'), thread('thr_idle02')]), stderr: '' };
      },
    });
    assert.equal(summary.ram.stopped, 0);
    assert.equal(summary.ram.errors, 2);
    assert.ok(summary.errors.some(e => /stop thr_idle01: cannot stop thr_idle01/.test(e)));
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'ram_stop_error' && e.threadId === 'thr_idle01' && e.code === 3));
    assert.ok(!events.some(e => e.event === 'ram_stop'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('RAM stop failure is journaled and the tick continues with other threads', async () => {
  const root = await sandbox('ramerr');
  try {
    const bbCalls = [];
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBb: async args => {
        bbCalls.push(args);
        if (args[0] === 'thread' && args[1] === 'stop' && args[2] === 'thr_idle01') throw new Error('bb gone');
        return { code: 0, stdout: JSON.stringify([thread('thr_idle01'), thread('thr_idle02')]), stderr: '' };
      },
    });
    assert.equal(summary.ram.stopped, 1);
    assert.equal(summary.ram.errors, 1);
    assert.ok(summary.errors.some(e => /stop thr_idle01/.test(e)));
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'ram_stop_error' && e.threadId === 'thr_idle01'));
    assert.ok(events.some(e => e.event === 'ram_stop' && e.threadId === 'thr_idle02'));
    assert.deepEqual(bbCalls.filter(a => a[1] === 'stop').map(a => a[2]), ['thr_idle01', 'thr_idle02']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('RAM below 1.5 GiB with runtime hc: kills only clean idle terminals through hc', async () => {
  const root = await sandbox('ramhc');
  try {
    const idle = 'df-10286-af4c3b8f7d';
    const active = 'df-10286-0123456789';
    const terminals = [
      { address: 't7', name: idle, state: 'live', status: 'idle' },
      { address: 't8', name: active, state: 'live', status: 'working' },
      { address: 't9', name: 'operator-shell', state: 'live', status: 'idle' },
    ];
    const hcCalls = [];
    const bbCalls = [];
    const summary = await runSteward({
      runtime: 'hc',
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execHc: async args => {
        hcCalls.push(args);
        if (args[0] === 'ls') return { code: 0, stdout: JSON.stringify({ terminals }), stderr: '' };
        return { code: 0, stdout: '{"state":"finished"}', stderr: '' };
      },
      execBb: async args => { bbCalls.push(args); return { code: 0, stdout: '[]', stderr: '' }; },
    });
    assert.equal(summary.ram.low, true);
    assert.equal(summary.ram.runtime, 'hc');
    assert.equal(summary.ram.stopped, 1);
    assert.deepEqual(hcCalls, [['ls', '--json'], ['kill', '--json', '--', 't7']]);
    assert.deepEqual(bbCalls, []);
    assert.ok(summary.ram.skipped.some(s => s.id === active && s.reason === 'status:working'));
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'ram_plan' && e.runtime === 'hc' && e.stopCount === 1));
    assert.ok(events.some(e => e.event === 'ram_stop' && e.runtime === 'hc' && e.threadId === idle));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('auto runtime falls back to legacy bb shedding when hc inspection is unavailable', async () => {
  const root = await sandbox('ramfallback');
  try {
    const bbCalls = [];
    const summary = await runSteward({
      runtime: 'auto',
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execHc: async () => ({ code: 127, stdout: '', stderr: 'hc not found' }),
      execBb: async args => {
        bbCalls.push(args);
        if (args[0] === 'thread' && args[1] === 'list') {
          return { code: 0, stdout: JSON.stringify([thread('thr_idle01')]), stderr: '' };
        }
        return { code: 0, stdout: '{}', stderr: '' };
      },
    });
    assert.equal(summary.ram.runtime, 'bb');
    assert.equal(summary.ram.stopped, 1);
    assert.deepEqual(bbCalls, [['thread', 'list', '--json'], ['thread', 'stop', 'thr_idle01']]);
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'ram_runtime_fallback' && e.from === 'hc' && e.to === 'bb'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('explicit runtime hc does not fall back to bb after an hc inspection failure', async () => {
  const root = await sandbox('ramhcfail');
  try {
    let bbCalls = 0;
    const summary = await runSteward({
      runtime: 'hc',
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execHc: async () => ({ code: 2, stdout: '', stderr: 'hc unavailable' }),
      execBb: async () => { bbCalls++; return { code: 0, stdout: '[]', stderr: '' }; },
    });
    assert.equal(summary.ram.stopped, 0);
    assert.equal(summary.ram.errors, 1);
    assert.equal(bbCalls, 0);
    assert.ok(summary.errors.some(e => /ram: hc ls: hc unavailable/.test(e)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dry-run with runtime hc lists planned terminal kills without killing', async () => {
  const root = await sandbox('dryhc');
  try {
    const idle = 'df-10286-af4c3b8f7d';
    const hcCalls = [];
    const summary = await runSteward({
      dryRun: true, runtime: 'hc',
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execHc: async args => {
        hcCalls.push(args);
        return { code: 0, stdout: JSON.stringify({ terminals: [{ address: 't7', name: idle, state: 'live', status: 'idle' }] }), stderr: '' };
      },
    });
    assert.equal(summary.ram.runtime, 'hc');
    assert.deepEqual(summary.ram.plannedStops, [idle]);
    assert.deepEqual(hcCalls, [['ls', '--json']]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- Dry-run ----------------------------------------------------------------------

test('dry-run: plan without any effect — nothing deleted, no docker, no stops, no escalation, no journal', async () => {
  const root = await sandbox('dry');
  const journalPath = join(root, 'state', 'journal.jsonl');
  try {
    await mkdir(join(root, 'tmp', 'df-old'), { recursive: true });
    await writeFile(join(root, 'tmp', 'df-old', 'x'), 'x');
    await mkdir(join(root, 'cache'), { recursive: true });
    await writeFile(join(root, 'cache', 'old-blob'), 'x');
    for (const [rel, ageDays] of [['tmp/df-old', 30], ['tmp/df-old/x', 30], ['cache/old-blob', 30]]) {
      await age(join(root, rel), ageDays);
    }
    const dockerCalls = [];
    const bbCalls = [];
    const escalations = [];
    const summary = await runSteward({
      dryRun: true,
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(1n)), memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [{ kind: 'pip', path: join(root, 'cache') }], journalPath,
      execDocker: async args => { dockerCalls.push(args); return { code: 0, stdout: '', stderr: '' }; },
      execBb: async args => { bbCalls.push(args); return { code: 0, stdout: '[]', stderr: '' }; },
      escalate: async payload => { escalations.push(payload); return { code: 0 }; },
    });
    assert.equal(summary.dryRun, true);
    assert.equal(summary.alarm.raised, true);
    assert.equal(summary.alarm.escalated, false);
    assert.equal(summary.alarm.plannedEscalation, true);
    assert.equal(escalations.length, 0); // хук LLM не вызывается в dry-run
    assert.deepEqual(dockerCalls, []);   // docker prune не выполняется
    assert.deepEqual(bbCalls, [['thread', 'list', '--json']]); // list — read-only, stop нет
    assert.equal(summary.ram.plannedStops.length, 0);
    assert.equal(summary.tier1.tmp.deleted, 1);
    assert.equal(summary.tier1.caches[0].deletedFiles, 1);
    // ни один байт на диске не изменился
    assert.deepEqual(await readdir(join(root, 'tmp', 'df-old')), ['x']);
    assert.deepEqual(await readdir(join(root, 'cache')), ['old-blob']);
    await assert.rejects(stat(journalPath), { code: 'ENOENT' }); // журнал не создавался
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('dry-run lists planned thread stops without stopping anything', async () => {
  const root = await sandbox('dryram');
  try {
    const bbCalls = [];
    const summary = await runSteward({
      dryRun: true,
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => bytesGiB(1n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBb: async args => { bbCalls.push(args); return { code: 0, stdout: JSON.stringify([thread('thr_idle01'), thread('thr_busy01', { status: 'active' })]), stderr: '' }; },
    });
    assert.deepEqual(summary.ram.plannedStops, ['thr_idle01']);
    assert.deepEqual(bbCalls.filter(a => a[1] === 'stop'), []); // stop в dry-run не выполняется
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- Отказы и границы входа ---------------------------------------------------------

test('real run fails closed without a journal path; relative journal path is rejected', async () => {
  await assert.rejects(runSteward({ mounts: ['/data'], journalPath: undefined }), /journalPath is required/);
  await assert.rejects(runSteward({ mounts: ['/data'], journalPath: 'relative.jsonl' }), /absolute/);
  await assert.rejects(runSteward({ mounts: [], journalPath: '/tmp/j.jsonl' }), /at least one mount/);
  await assert.rejects(runSteward({ mounts: ['/data'], tmpDays: 0, journalPath: '/tmp/j.jsonl' }), /within \(0, 365\]/);
  await assert.rejects(runSteward({ mounts: ['/data'], cacheRoots: [{ kind: 'x', path: 'rel' }], journalPath: '/tmp/j.jsonl' }), /absolute/);
  await assert.rejects(runSteward({ mounts: ['/data'], tmpRoot: 'rel', journalPath: '/tmp/j.jsonl' }), /tmpRoot/);
});

test('measurement failure on one mount does not zero it out or stop the tick', async () => {
  const root = await sandbox('badmount');
  try {
    const summary = await runSteward({
      mounts: ['/', '/data'],
      statfsImpl: async mount => {
        if (mount === '/') throw new Error('statfs unavailable');
        return bytesGiB(3n);
      },
      memInfoImpl: async () => bytesGiB(8n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
    });
    assert.equal(summary.mounts[0].error, 'statfs unavailable');
    assert.equal(summary.mounts[1].level, 'tier1');
    assert.ok(summary.errors.some(e => /measure \/: statfs/.test(e)), 'measure error recorded');
    // tier1 всё равно отработал по живому монту
    assert.ok(summary.tier1);
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'measurement_error' && e.mount === '/'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('docker failure is journaled and tier1 continues with tmp and caches', async () => {
  const root = await sandbox('dockerfail');
  try {
    await mkdir(join(root, 'tmp'), { recursive: true });
    await writeFile(join(root, 'tmp', 'df-old'), 'x');
    await age(join(root, 'tmp', 'df-old'), 30);
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(4n)), memInfoImpl: async () => bytesGiB(8n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => { throw new Error('docker not installed'); },
    });
    assert.equal(summary.tier1.docker[0].error, 'docker not installed');
    assert.equal(summary.tier1.tmp.deleted, 1);
    const events = (await readFile(join(root, 'j.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(e => e.event === 'docker_error'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('docker disabled leaves the plan empty of prune calls', async () => {
  const root = await sandbox('nodocker');
  try {
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(4n)), memInfoImpl: async () => bytesGiB(8n),
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      dockerEnabled: false,
      execDocker: async () => { throw new Error('must not be called'); },
    });
    assert.deepEqual(summary.tier1.docker, ['disabled']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('RAM measurement failure is an error, not an automatic thread stop', async () => {
  const root = await sandbox('rambad');
  try {
    const bbCalls = [];
    const summary = await runSteward({
      mounts: ['/data'], statfsImpl: mountStat(bytesGiB(9n)),
      memInfoImpl: async () => { throw new Error('no meminfo'); },
      tmpRoot: join(root, 'tmp'), cacheRoots: [], journalPath: join(root, 'j.jsonl'),
      execDocker: async () => ({ code: 0, stdout: '', stderr: '' }),
      execBb: async args => { bbCalls.push(args); return { code: 0, stdout: '[]', stderr: '' }; },
    });
    assert.equal(summary.ram.low, false);
    assert.equal(summary.ram.errors, 1);
    assert.equal(bbCalls.length, 0);
    assert.ok(summary.errors.some(e => /ram: no meminfo/.test(e)));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// --- Прочее ---------------------------------------------------------------------

test('docker actions are exactly the two allowlisted prune commands', () => {
  assert.deepEqual(DOCKER_ACTIONS.map(a => a.args), [['builder', 'prune', '-f'], ['image', 'prune', '-f']]);
});

test('default cache roots pin pip, uv and npm _cacache; never homedir itself', () => {
  const env = { XDG_CACHE_HOME: '/xdg-cache' };
  const roots = defaultCacheRoots(env);
  assert.deepEqual(roots.map(r => r.kind), ['pip', 'uv', 'npm']);
  assert.deepEqual(roots.map(r => r.path),
    ['/xdg-cache/pip', '/xdg-cache/uv', join(homedir(), '.npm', '_cacache')]);
  assert.ok(roots.every(r => !['/home', homedir()].includes(r.path)));
});

test('parseArgv: flags, mounts and unknown flag rejection', () => {
  const flags = parseArgv(['--dry-run', '--journal', '/tmp/j.jsonl', '--mount', '/x', '--tmp-days', '3',
    '--cache-days', '14', '--no-docker', '--runtime', 'hc', '--bb', '/usr/bin/bb', '--hc', '/usr/local/bin/hc',
    '--escalate-cmd', '/bin/hook']);
  assert.equal(flags.dryRun, true);
  assert.equal(flags.journalPath, '/tmp/j.jsonl');
  assert.deepEqual(flags.mounts, ['/x']);
  assert.equal(flags.tmpDays, 3);
  assert.equal(flags.cacheDays, 14);
  assert.equal(flags.dockerEnabled, false);
  assert.equal(flags.runtime, 'hc');
  assert.equal(flags.bbPath, '/usr/bin/bb');
  assert.equal(flags.hcPath, '/usr/local/bin/hc');
  assert.equal(flags.escalateCmd, '/bin/hook');
  assert.throws(() => parseArgv(['--bogus']), /unknown flag/);
  assert.throws(() => parseArgv(['--journal']), /missing value/);
  assert.throws(() => parseArgv(['--runtime', 'pty']), /worker_runtime_kind_invalid/);
  assert.equal(Number.isNaN(parseArgv(['--tmp-days', 'abc']).tmpDays), true); // отбракует runSteward
});

test('escalation hook drains stderr (no pipe stall) and reports it in detail', async () => {
  // 200 KB в stderr — больше буфера pipe: без дренирования хук завис бы.
  const outcome = await escalateViaCommand('/bin/sh', 15_000, [
    '-c', 'yes hook-diag | head -c 200000 >&2; exit 7',
  ])({ reason: 'test' });
  assert.equal(outcome.code, 7);
  assert.ok(outcome.detail.includes('hook-diag'));
  assert.ok(outcome.detail.length <= 500); // диагностика обрезана до хвоста
});

test('escalation hook spawn failure rejects with the underlying Error, not an error array', async () => {
  const dir = await sandbox('hookmissing');
  try {
    await assert.rejects(
      escalateViaCommand(join(dir, 'missing-hook'), 5_000)({ reason: 'test' }),
      error => error instanceof Error && !Array.isArray(error) && /ENOENT|spawn/.test(error.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('escalation hook may close stdin early without an unhandled EPIPE failure', async () => {
  const outcome = await escalateViaCommand('/bin/sh', 5_000, ['-c', 'exit 0'])({
    reason: 'test', payload: 'x'.repeat(1024 * 1024),
  });
  assert.equal(outcome.code, 0);
});

test('default mounts contain no operator-specific filesystem', () => {
  assert.deepEqual(DEFAULT_MOUNTS, ['/']);
});

test('CLI without --journal writes the journal under XDG_STATE_HOME (real spawn)', async () => {
  const work = await sandbox('cli');
  const stateDir = join(work, 'state');
  try {
    // Следим за ФС с гарантированным запасом, чтобы реальный CLI не начал уборку.
    const measuredRoot = await pathWithBuildBudget(work);
    const child = spawn(process.execPath, [
      join(import.meta.dirname, 'resource-steward.mjs'),
      '--no-docker', '--mount', measuredRoot, '--bb', '/bin/false',
    ], { env: { ...process.env, XDG_STATE_HOME: stateDir }, stdio: 'ignore' });
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    const journalFile = join(stateDir, 'resource-steward', 'journal.jsonl');
    const events = (await readFile(journalFile, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(events[events.length - 1].event, 'tick_end');
    assert.ok(events.every(e => e.event !== 'tier1_start')); // /tmp не тронут
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('default journal path lives outside the repository under XDG state', () => {
  const path = defaultJournalPath();
  assert.ok(path.endsWith('resource-steward/journal.jsonl'));
  assert.ok(!path.startsWith(process.cwd()));
});
