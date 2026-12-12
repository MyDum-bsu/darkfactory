import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import * as steward from './resource-steward.mjs';
import { kernelLock } from './slot.mjs';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile, utimes } from 'node:fs/promises';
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

const quotaSnapshot = (gemini, claude) => ({ quotas: { providers: [
  { id: 'other', windows: [{ label: 'Gemini 7d', remPct: 100 }] },
  { id: 'antigravity', status: 'ok', windows: [{ label: 'Gemini 5h', remPct: 99 },
    { label: 'Claude/GPT 7d', remPct: claude }, { label: 'Gemini 7d', remPct: gemini }] },
] } });

test('subscription quota guard: inclusive Gemini floor, strict Claude reserve, no fabricated readings', () => {
  assert.equal(typeof steward.evaluateQuotaGuard, 'function');
  for (const gemini of [0, 5, 7, 7.1, 100]) for (const claude of [0, 10, 10.1, 100]) {
    const snap = quotaSnapshot(gemini, claude);
    const before = structuredClone(snap);
    const result = steward.evaluateQuotaGuard(snap);
    if (gemini <= 7) assert.deepEqual(result, { status: 'switch_critic', reason: 'quota_guard_gemini_7d_low',
      recommendedCritic: claude > 10 ? { provider: 'agy', model: 'claude-opus-5.5', reasoningLevel: 'medium' } :
        { provider: 'zcode', model: 'glm-5.3-flash', reasoningLevel: 'medium' },
      gemini7dRemPct: gemini, claude7dRemPct: claude });
    else assert.ok(!result.recommendedCritic);
    assert.deepEqual(snap, before);
  }
  assert.ok(!steward.evaluateQuotaGuard(quotaSnapshot(7, 5), { gemini7dFloorPct: 6 }).recommendedCritic);
  assert.equal(steward.evaluateQuotaGuard(quotaSnapshot(7, 11), { claude7dMinPct: 11 }).recommendedCritic.provider, 'zcode');
  const duplicated = quotaSnapshot(1, 55);
  duplicated.quotas.providers.push(structuredClone(duplicated.quotas.providers[1]));
  const nonOk = structuredClone(quotaSnapshot(1, 55));
  nonOk.quotas.providers[1].status = 'error';
  for (const snap of [undefined, null, {}, quotaSnapshot(null, 55), quotaSnapshot(1, '15'),
    quotaSnapshot(-1, 85), quotaSnapshot(1, 101), { ...quotaSnapshot(1, 55), stale: true },
    duplicated, nonOk]) {
    assert.ok(!steward.evaluateQuotaGuard(snap).recommendedCritic);
  }
});

test('subscription quota guard: steward reads fresh cache only and never rewrites it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'quota-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetryPath = join(dir, 'telemetry.json');
  const now = Date.now();
  const tick = () => runSteward({ telemetryPath, now, dryRun: true,
    statfsImpl: async () => 100n * GiB, memInfoImpl: async () => 10n * GiB });
  assert.ok(!(await tick()).quotaGuard?.recommendedCritic);
  const text = JSON.stringify({ ...quotaSnapshot(5, 60), ts: now });
  await writeFile(telemetryPath, text);
  await utimes(telemetryPath, now / 1000, now / 1000);
  assert.equal((await tick()).quotaGuard?.recommendedCritic?.model, 'claude-opus-5.5');
  assert.equal(await readFile(telemetryPath, 'utf8'), text);
  await utimes(telemetryPath, (now - DAY_MS) / 1000, (now - DAY_MS) / 1000);
  assert.ok(!(await tick()).quotaGuard.recommendedCritic);
  // A fresh file carrying an old nested antigravity timestamp is stale input.
  const aged = quotaSnapshot(5, 60);
  aged.quotas.providers[1].ts = now - DAY_MS;
  await writeFile(telemetryPath, JSON.stringify({ ...aged, ts: now }));
  await utimes(telemetryPath, now / 1000, now / 1000);
  assert.ok(!(await tick()).quotaGuard.recommendedCritic);
  // A stale *other* provider does not poison fresh antigravity data: only the
  // timestamps of the snapshot, quotas and the antigravity provider count.
  const mixed = quotaSnapshot(5, 60);
  mixed.quotas.providers[0].ts = now - DAY_MS;
  await writeFile(telemetryPath, JSON.stringify({ ...mixed, ts: now }));
  await utimes(telemetryPath, now / 1000, now / 1000);
  assert.equal((await tick()).quotaGuard?.recommendedCritic?.model, 'claude-opus-5.5');
});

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
    r => { r.terminal.status = { state: 'working' }; }, r => { r.terminal.focused = true; },
    r => { r.terminal.status = { state: 'idle', kind: 'working' }; },
    r => { r.terminal.records = { turn: { state: 'working' } }; }, r => { r.read.complete = false; },
    r => { r.read.text = 'Allow this action? [y/N]'; }, r => { r.read.text = 'Streaming... Esc to interrupt'; },
    r => { r.read.text = 'Would you like to proceed? (yes/no)\n> '; },
    r => { r.read.text = 'unrecognized prompt'; }, r => { r.read.how = 'history'; },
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
  await writeFile(join(proc, '712/environ'), `HOME=${home}\0`);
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
  const { DatabaseSync } = await import('node:sqlite');
  const fixtureDb = new DatabaseSync(db);
  fixtureDb.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT); CREATE TABLE steps (step_payload TEXT);');
  fixtureDb.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)').run(sessionId, sessionId);
  fixtureDb.prepare('INSERT INTO steps (step_payload) VALUES (?)').run('{}');
  fixtureDb.close();
  assert.equal((await tick()).eligible, 1);
  assert.deepEqual(await tick('--dry-run'), { eligible: 1, dryRun: true });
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
    ], { env: { ...process.env, PATH: work, XDG_STATE_HOME: stateDir }, stdio: 'ignore' });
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


async function hibernatorRegressionFixture(t, harness = 'codex') {
  const { runHibernator } = await import(new URL('../ops/local/df-hibernator.mjs', import.meta.url));
  const home = await sandbox(`hibernate-${harness}`);
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateHome = join(home, 'state'), configHome = join(home, 'config'), proc = join(home, 'proc');
  const slots = join(stateHome, 'darkfactory-lab/slots'), wal = join(home, 'journal'), folder = join(home, 'repo');
  const core = join(stateHome, 'herdr-core/default'), socket = join(home, 'default.sock');
  const argv = harness === 'codex' ? ['codex', 'resume', sessionId] : ['agy', '--resume', sessionId];
  const term = { ...structuredClone(idleTerm), cwd: folder, argv, foreground: { pid: 712, name: harness, argv, cwd: folder } };
  const procDirs = [join(proc, 'net'), join(proc, '712/task/712'), join(proc, '712/fd'), join(proc, 'sys/kernel/random')];
  for (const dir of [wal, folder, slots, core, join(configHome, 'darkfactory'), ...procDirs]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), sessionId);
  await writeFile(join(proc, '712/stat'), `712 (${harness}) S ${Array(18).fill('0').join(' ')} 123 0\n`);
  await symlink(folder, join(proc, '712/cwd'));
  await writeFile(join(proc, '712/cmdline'), argv.join('\0') + '\0');
  await writeFile(join(proc, '712/environ'), `HOME=${home}\0`);
  await writeFile(join(proc, '712/task/712/children'), '');
  await writeFile(join(proc, 'net/unix'), `0000: 0002 0000 00010000 0001 01 99 ${socket}\n`);
  await writeFile(join(configHome, 'darkfactory/roles.json'), JSON.stringify({ schemaVersion: 1, roles: [idleRole] }));
  await writeFile(join(core, 'docs.json'), JSON.stringify({ 'herdr-app': { value: { spaces: [{
    id: 'space1', name: 'Project', folder, tabs: [{ id: 'tab1', name: 'Tracker', root: { content: { terminal: 't7' } } }],
  }] } } }));
  const key = createHash('sha256').update(folder).digest('hex');
  const walStat = await stat(wal);
  await writeFile(join(slots, `${key}.json`), JSON.stringify({ state: wal, device: walStat.dev, inode: walStat.ino }));
  await writeFile(join(wal, 'attempt.json'), 'null');
  let artifact;
  if (harness === 'codex') {
    const dir = join(home, '.codex/sessions/2025/01/02');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    artifact = join(dir, `rollout-2025-01-02T00-00-00-${sessionId}.jsonl`);
    await writeFile(artifact, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: folder } })}\n`);
  } else {
    const dir = join(home, '.gemini/antigravity-cli/conversations');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    artifact = join(dir, `${sessionId}.db`);
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(artifact);
    db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT); CREATE TABLE steps (step_payload TEXT);');
    db.prepare('INSERT INTO trajectory_meta (trajectory_id, cascade_id) VALUES (?, ?)').run(sessionId, sessionId);
    db.prepare('INSERT INTO steps (step_payload) VALUES (?)').run('{}');
    db.close();
  }
  let screen = cleanRead;
  const io = { home, stateHome, configHome, proc, socket, now: () => idleAt, worker: true,
    hc: async args => args[0] === 'read' ? screen : args[0] === 'ls' ? { terminals: [term] } : term,
    signal: async () => { term.state = 'finished'; } };
  return { home, folder, io, artifact, term, runHibernator, wal, slots, key, stateHome,
    setScreen(value) { screen = value; },
    ledger: join(stateHome, 'darkfactory/hibernator/hibernated-sessions.json') };
}

test('hibernator regression: Codex session proof uses fixed disk metadata, never cwd alone', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  assert.deepEqual(await fixture.runHibernator(['list'], fixture.io), [], 'absent private state is an empty read-only inventory');
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 1);
  await writeFile(fixture.artifact, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: join(fixture.home, 'elsewhere') } })}\n`);
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 0);
  await writeFile(fixture.artifact, `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: fixture.folder } })}\n`);
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 1);
  const unknownFlags = structuredClone(fixture.term.argv);
  unknownFlags.push('--last');
  fixture.term.argv = unknownFlags;
  fixture.term.foreground.argv = unknownFlags;
  await writeFile(join(fixture.io.proc, '712/cmdline'), unknownFlags.join('\0') + '\0');
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 0, 'ambiguous session flags deny proof');
});

test('hibernator regression: corrupt or group-readable ledger is never trusted', async t => {
  const corrupt = await hibernatorRegressionFixture(t, 'codex');
  await corrupt.runHibernator(['--apply'], corrupt.io);
  await writeFile(corrupt.ledger, '{"version":1,"entries":');
  await assert.rejects(corrupt.runHibernator(['list'], corrupt.io), /hibernator_ledger_corrupt/);

  const permissive = await hibernatorRegressionFixture(t, 'codex');
  await permissive.runHibernator(['--apply'], permissive.io);
  await chmod(permissive.ledger, 0o644);
  await assert.rejects(permissive.runHibernator(['list'], permissive.io), /hibernator_ledger_insecure/);

  const forged = await hibernatorRegressionFixture(t, 'codex');
  await forged.runHibernator(['--apply'], forged.io);
  const ledger = JSON.parse(await readFile(forged.ledger, 'utf8'));
  ledger.entries[0].prompt = 'forged user data';
  await writeFile(forged.ledger, JSON.stringify(ledger));
  await assert.rejects(forged.runHibernator(['list'], forged.io), /hibernator_ledger_corrupt/);
});


test('hibernator regression: an attempt activated after the first scan vetoes the final signal', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  const baseHc = fixture.io.hc;
  let signals = 0;
  fixture.io.signal = async () => { signals++; };
  // attempt.json changes only when the pre-signal hc get revalidation starts.
  fixture.io.hc = async args => {
    if (args[0] === 'get') await writeFile(join(fixture.wal, 'attempt.json'), '{"phase":"working","threadId":"role-seven"}');
    return baseHc(args);
  };
  await fixture.runHibernator(['--apply'], fixture.io);
  assert.equal(signals, 0);
  assert.equal(fixture.term.state, 'live');
});


test('hibernator regression: focus or attachment appearing before signal is a final veto', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  const baseHc = fixture.io.hc;
  let signals = 0;
  fixture.io.signal = async () => { signals++; };
  fixture.io.hc = async args => {
    if (args[0] === 'get') fixture.term.focused = true;
    return baseHc(args);
  };
  await fixture.runHibernator(['--apply'], fixture.io);
  assert.equal(signals, 0);
  assert.equal(fixture.term.state, 'live');
});

test('hibernator regression A: unrelated active WAL references veto, while daemon scope records are valid', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  const unrelated = 'f'.repeat(64);
  const otherWal = join(fixture.home, 'other-journal');
  await mkdir(otherWal, { recursive: true, mode: 0o700 });
  const info = await stat(otherWal);
  await writeFile(join(fixture.slots, `${unrelated}.json`), JSON.stringify({ state: otherWal, device: info.dev, inode: info.ino }));
  await writeFile(join(fixture.slots, `scope-${fixture.key}.json`), '{}');
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 1, 'known daemon scope reservation is admitted');
  await writeFile(join(otherWal, 'attempt.json'), '{"phase":"working","threadId":"cloud-worker/t7"}');
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 0, 'active unrelated WAL reference to this terminal vetoes globally');
  await writeFile(join(otherWal, 'attempt.json'), 'null');
  await writeFile(join(fixture.slots, 'mystery.json'), '{}');
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 0, 'unknown registry entries are malformed, not ignored');
});

test('hibernator regression B: hc read uses zero lines and a disappearing self client is not a veto', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  const baseHc = fixture.io.hc;
  const originalUnix = await readFile(join(fixture.io.proc, 'net/unix'), 'utf8');
  const calls = [];
  fixture.io.hc = async args => {
    calls.push(args);
    if (args[0] === 'read') {
      await writeFile(join(fixture.io.proc, 'net/unix'), `${originalUnix}0001: 0003 0000 00000000 0001 03 100 ${fixture.io.socket}\n`);
      const value = await baseHc(args);
      await writeFile(join(fixture.io.proc, 'net/unix'), originalUnix);
      return value;
    }
    return baseHc(args);
  };
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 1);
  assert.ok(calls.some(args => JSON.stringify(args) === JSON.stringify(['read', '--json', '--lines', '0', '--', 't7'])));
});

test('hibernator regression C: real AGY schema id binding, foreign metadata and non-default stores are denied', async t => {
  const wrong = await hibernatorRegressionFixture(t, 'agy');
  const { DatabaseSync } = await import('node:sqlite');
  let db = new DatabaseSync(wrong.artifact);
  db.prepare('UPDATE trajectory_meta SET trajectory_id = ?, cascade_id = ?').run('00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000000');
  db.close();
  assert.equal((await wrong.runHibernator([], wrong.io)).eligible, 0, 'unrelated AGY metadata does not prove the session');

  const linked = await hibernatorRegressionFixture(t, 'agy');
  const foreign = join(linked.home, 'foreign.db');
  db = new DatabaseSync(foreign);
  db.exec('CREATE TABLE trajectory_meta (trajectory_id TEXT PRIMARY KEY, cascade_id TEXT); CREATE TABLE steps (step_payload TEXT);');
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(sessionId, sessionId);
  db.prepare('INSERT INTO steps VALUES (?)').run('{}');
  db.close();
  await rm(linked.artifact);
  await symlink(foreign, linked.artifact);
  assert.equal((await linked.runHibernator([], linked.io)).eligible, 0, 'symlinked foreign SQLite metadata is rejected');

  const env = await hibernatorRegressionFixture(t, 'codex');
  await writeFile(join(env.io.proc, '712/environ'), `HOME=${join(env.home, 'other-home')}\0`);
  assert.equal((await env.runHibernator([], env.io)).eligible, 0, 'non-default process HOME store is a veto');
});

test('hibernator regression D/E: armed crash receipt wakes; absent tab, kept null-status shell and unrelated role do not replace it', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  fixture.io.signal = async () => { fixture.term.state = 'finished'; throw new Error('simulated post-signal crash'); };
  await assert.rejects(fixture.runHibernator(['--apply'], fixture.io), /simulated post-signal crash/);
  const listed = await fixture.runHibernator(['list'], fixture.io);
  assert.equal(listed.length, 1, 'single armed receipt survives the post-signal crash window');

  const missing = await hibernatorRegressionFixture(t, 'codex');
  await missing.runHibernator(['--apply'], missing.io);
  const docsPath = join(missing.stateHome, 'herdr-core/default/docs.json');
  const docs = JSON.parse(await readFile(docsPath, 'utf8'));
  docs['herdr-app'].value.spaces[0].tabs = [];
  await writeFile(docsPath, JSON.stringify(docs));
  assert.equal((await missing.runHibernator(['list'], missing.io)).length, 1, 'original tab may be absent when no replacement exists');

  const kept = await hibernatorRegressionFixture(t, 'codex');
  await kept.runHibernator(['--apply'], kept.io);
  await mkdir(join(kept.io.proc, '900/task/900'), { recursive: true, mode: 0o700 });
  await writeFile(join(kept.io.proc, '900/stat'), `900 (bash) S ${Array(18).fill('0').join(' ')} 124 0\n`);
  await symlink(kept.folder, join(kept.io.proc, '900/cwd'));
  await writeFile(join(kept.io.proc, '900/cmdline'), 'bash\0');
  await writeFile(join(kept.io.proc, '900/environ'), `HOME=${kept.home}\0`);
  await writeFile(join(kept.io.proc, '900/task/900/children'), '');
  Object.assign(kept.term, { state: 'live', pid: 900, keep: true, reason: 'signaled', status: null,
    foreground: { pid: 900, name: 'bash', argv: ['bash'], cwd: kept.folder } });
  assert.equal((await kept.runHibernator(['list'], kept.io)).length, 1, 'verified retained plain shell with null status is not a replacement');
  kept.io.hc = async args => args[0] === 'ls' ? { terminals: [kept.term, { address: 't8', state: 'live', cwd: kept.folder,
    foreground: { pid: 901, argv: ['codex', 'resume', 'other'], cwd: kept.folder }, labels: { 'herdr.space': 'space1', 'herdr.tab': 'Grader' } }] } :
    args[0] === 'read' ? cleanRead : kept.term;
  assert.equal((await kept.runHibernator(['list'], kept.io)).length, 1, 'live agent of another role sharing cwd is not an exact replacement');
});


test('hibernator regression F: owner launcher shares worker configuration and absolute roles path is honored', async t => {
  const launcher = await readFile(new URL('../ops/local/df-hibernator.sh.in', import.meta.url), 'utf8');
  for (const text of ["export DF_HUB_HOME='@HUB_HOME@'", "export HC='@HC@'", "export DF_HIBERNATOR_WORKER_ID='@WORKER_MACHINE_ID@'", "exec '@NODE@' '@REPO@/ops/local/df-hibernator.mjs' \"$@\""]) {
    assert.ok(launcher.includes(text), `launcher missing ${text}`);
  }
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  const custom = join(fixture.home, 'custom-roles.json');
  await writeFile(custom, await readFile(join(fixture.io.configHome, 'darkfactory/roles.json'), 'utf8'));
  await rm(join(fixture.io.configHome, 'darkfactory/roles.json'));
  fixture.io.env = { DF_HERDR_ROLES_PATH: custom, DF_HUB_HOME: fixture.home };
  assert.equal((await fixture.runHibernator([], fixture.io)).eligible, 1);
  fixture.io.env = { DF_HERDR_ROLES_PATH: 'relative-roles.json', DF_HUB_HOME: fixture.home };
  await assert.rejects(fixture.runHibernator([], fixture.io), /invalid_roles_path/);
});

test('hibernator regression F: worker identity is checked before any HC access on apply', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  fixture.io.worker = false;
  let hcCalls = 0;
  const baseHc = fixture.io.hc;
  fixture.io.hc = async args => { hcCalls++; return baseHc(args); };
  await assert.rejects(fixture.runHibernator(['--apply'], fixture.io), /hibernator_not_worker/);
  assert.equal(hcCalls, 0);
});

test('hibernator regression: fresh blocked hc get, invalid receipt tab, FD conversation switch, and foreign spaces veto', async t => {
  const blocked = await hibernatorRegressionFixture(t, 'codex');
  const baseHc = blocked.io.hc;
  let signals = 0;
  blocked.io.signal = async () => { signals++; };
  blocked.io.hc = async args => args[0] === 'get'
    ? { ...structuredClone(blocked.term), status: { state: 'blocked' } }
    : baseHc(args);
  await blocked.runHibernator(['--apply'], blocked.io);
  assert.equal(signals, 0, 'distinct blocked hc get result vetoes after idle ls');

  const badTab = await hibernatorRegressionFixture(t, 'codex');
  const docsPath = join(badTab.stateHome, 'herdr-core/default/docs.json');
  const docs = JSON.parse(await readFile(docsPath, 'utf8'));
  docs['herdr-app'].value.spaces[0].tabs[0].id = 'x'.repeat(81);
  await writeFile(docsPath, JSON.stringify(docs));
  signals = 0;
  badTab.io.signal = async () => { signals++; };
  await assert.rejects(badTab.runHibernator(['--apply'], badTab.io), /hibernator_ledger_corrupt/);
  assert.equal(signals, 0, 'invalid persisted receipt shape prevents signal');

  const switched = await hibernatorRegressionFixture(t, 'agy');
  const otherId = '11111111-1111-4111-8111-111111111111';
  await symlink(join(switched.home, '.gemini/antigravity-cli/conversations', `${otherId}.db`), join(switched.io.proc, '712/fd/3'));
  assert.equal((await switched.runHibernator([], switched.io)).eligible, 0, 'explicit argv cannot override a different open conversation');
  await symlink(switched.artifact, join(switched.io.proc, '712/fd/4'));
  assert.equal((await switched.runHibernator([], switched.io)).eligible, 0, 'multiple open conversation artifacts are ambiguous');

  const foreign = await hibernatorRegressionFixture(t, 'codex');
  const foreignDocs = JSON.parse(await readFile(join(foreign.stateHome, 'herdr-core/default/docs.json'), 'utf8'));
  foreignDocs['herdr-app'].value.spaces[0].machine = 'cloud-hub';
  await writeFile(join(foreign.stateHome, 'herdr-core/default/docs.json'), JSON.stringify(foreignDocs));
  assert.equal((await foreign.runHibernator([], foreign.io)).eligible, 0, 'foreign machine spaces are not re-tagged as worker-local');
});

test('hibernator regression: AGY permission posture is persisted exactly and impostor schema is denied', async t => {
  for (const [flag, expected] of [[true, true], [false, false]]) {
    const fixture = await hibernatorRegressionFixture(t, 'agy');
    const argv = ['agy', '--resume', sessionId, ...(flag ? ['--dangerously-skip-permissions'] : [])];
    fixture.term.argv = argv;
    fixture.term.foreground.argv = argv;
    await writeFile(join(fixture.io.proc, '712/cmdline'), argv.join('\0') + '\0');
    await fixture.runHibernator(['--apply'], fixture.io);
    const [entry] = await fixture.runHibernator(['list'], fixture.io);
    const claim = await fixture.runHibernator(['claim', entry.spaceId, entry.roleId, entry.ticket, fixture.folder], fixture.io);
    assert.equal(claim.agySkipPermissions, expected);
  }
  const impostor = await hibernatorRegressionFixture(t, 'agy');
  await rm(impostor.artifact);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(impostor.artifact);
  db.exec('CREATE TABLE steps (step_payload TEXT); CREATE VIEW trajectory_meta AS SELECT step_payload AS trajectory_id, step_payload AS cascade_id FROM steps;');
  db.prepare('INSERT INTO steps (step_payload) VALUES (?)').run(sessionId);
  db.close();
  assert.equal((await impostor.runHibernator([], impostor.io)).eligible, 0, 'virtual AGY impostor tables are denied');
});

test('hibernator regression: finished duplicate handling and absent-tab replacement bindings are exact', async t => {
  const finished = await hibernatorRegressionFixture(t, 'codex');
  await finished.runHibernator(['--apply'], finished.io);
  const docsPath = join(finished.stateHome, 'herdr-core/default/docs.json');
  const docs = JSON.parse(await readFile(docsPath, 'utf8'));
  docs['herdr-app'].value.spaces[0].tabs[0].status = 'finished';
  await writeFile(docsPath, JSON.stringify(docs));
  assert.equal((await finished.runHibernator(['list'], finished.io)).length, 1, 'own provably finished tab is not a foreign remount');

  const absent = await hibernatorRegressionFixture(t, 'codex');
  await absent.runHibernator(['--apply'], absent.io);
  const absentDocs = JSON.parse(await readFile(join(absent.stateHome, 'herdr-core/default/docs.json'), 'utf8'));
  absentDocs['herdr-app'].value.spaces[0].tabs = [{ id: 'newtab', name: 'Tracker', root: { content: { terminal: 't8' } } }];
  await writeFile(join(absent.stateHome, 'herdr-core/default/docs.json'), JSON.stringify(absentDocs));
  const replacement = { address: 't8', state: 'live', cwd: absent.folder, foreground: { pid: 901, argv: ['codex', 'resume', 'new'], cwd: absent.folder },
    labels: { 'herdr.space': 'space1', 'herdr.tab': 'Tracker' } };
  absent.io.hc = async args => args[0] === 'ls' ? { terminals: [absent.term, replacement] } : args[0] === 'read' ? cleanRead : absent.term;
  assert.deepEqual(await absent.runHibernator(['list'], absent.io), [], 'new exact-role replacement blocks an absent old tab receipt');

  const multi = await hibernatorRegressionFixture(t, 'codex');
  const multiDocsPath = join(multi.stateHome, 'herdr-core/default/docs.json');
  const multiDocs = JSON.parse(await readFile(multiDocsPath, 'utf8'));
  multiDocs['herdr-app'].value.spaces[0].tabs = [
    { id: 'oldtab', name: 'Tracker', root: { content: { terminal: 't7' } } },
    { id: 'tab1', name: 'Tracker', root: { content: { terminal: 't8' } } },
  ];
  await writeFile(multiDocsPath, JSON.stringify(multiDocs));
  multi.term.address = 't8';
  const oldFinished = { ...structuredClone(idleTerm), address: 't7', state: 'finished', created_ms: multi.term.created_ms };
  multi.io.hc = async args => args[0] === 'read' ? cleanRead : args[0] === 'ls' ? { terminals: [oldFinished, multi.term] } : multi.term;
  assert.equal((await multi.runHibernator([], multi.io)).eligible, 1, 'only a uniquely finished bound duplicate tab is dropped');
});

test('hibernator regression: missing artifact store is uncertainty, not expiry', async t => {
  const fixture = await hibernatorRegressionFixture(t, 'codex');
  await fixture.runHibernator(['--apply'], fixture.io);
  const [entry] = await fixture.runHibernator(['list'], fixture.io);
  await rm(join(fixture.home, '.codex'), { recursive: true, force: true });
  await assert.rejects(fixture.runHibernator(['claim', entry.spaceId, entry.roleId, entry.ticket, fixture.folder], fixture.io), /session_artifact_unreadable/);
});

test('orphan test worker reaper targets only PPID=1/systemd-user *.test.mjs over age or RSS threshold', async () => {
  const { selectOrphanTestWorkers, detectSystemdUserPids, reapOrphanTestWorkers } = await import('./resource-steward.mjs');
  const psSample = [
    '  884     1  9000   12000 /lib/systemd/systemd --user',
    ' 2001   884   120  200000 /usr/bin/node --test board_pipeline/foo.test.mjs',
    ' 2002     1    10  700000 /usr/bin/node src/web/web-ui.test.mjs',
    ' 2003   884    15   50000 /usr/bin/node src/web/web-ui.test.mjs',
    ' 2004  1500   400  900000 /usr/bin/node board_pipeline/active.test.mjs',
    ' 2005   884   900  800000 /usr/bin/node ops/factory-dispatch.mjs',
    ' 2006     1    60    4096 bash -e /private/inside docker bash -c node --test suite.test.mjs',
    ' 2007     1   120  900000 /usr/bin/node ops/wrapper.mjs --test example.test.mjs',
    ' 2008     1   120  900000 /usr/bin/node -e "systemd --user node --test"',
    ' 2009  2008   120  900000 node --test live.test.mjs',
    '    1     1   100  999999 node --test',
  ].join('\n');
  const sdPids = detectSystemdUserPids(psSample);
  assert.deepEqual(sdPids, [884]);
  const targets = selectOrphanTestWorkers(psSample, { selfPid: 9999, systemdUserPids: sdPids });
  assert.deepEqual(targets.map(t => t.pid), [2001, 2002]);
  const events = [];
  const report = await reapOrphanTestWorkers({
    execPs: async () => ({ code: 0, stdout: psSample }),
    journal: async event => events.push(event), selfPid: 9999,
  });
  assert.deepEqual(report, { scanned: 2, reaped: 0, planned: [2001, 2002], errors: 0 });
  assert.deepEqual(events.map(e => e.event), ['orphan_test_unconfirmed', 'orphan_test_unconfirmed']);
  assert.doesNotMatch(JSON.stringify(events), /test\.mjs/);
  const killed = [];
  const res = await reapOrphanTestWorkers({
    execPs: async () => ({ code: 0, stdout: psSample, stderr: '' }),
    killFn: (pid, sig) => killed.push([pid, sig]),
    selfPid: 9999,
    dryRun: false,
  });
  assert.equal(res.reaped, 2);
  assert.deepEqual(killed, [[2001, 'SIGKILL'], [2002, 'SIGKILL']]);
});

test('steward alerts once about unconfirmed owners, without signalling them or leaking argv', async t => {
  const root = await sandbox('orphan-alarm');
  t.after(() => rm(root, { recursive: true, force: true }));
  const journalPath = join(root, 'state', 'journal.jsonl');
  const escalations = [];
  const options = {
    mounts: ['/'], statfsImpl: mountStat(bytesGiB(32n)), memInfoImpl: async () => bytesGiB(8n),
    tmpRoot: join(root, 'tmp'), cacheRoots: [], dockerEnabled: false, journalPath,
    execPs: async () => ({ code: 0, stdout: ['171991', '171992'].map(id =>
      id + ' 1 200 700000 node --test private.test.mjs').join('\n') }),
    escalate: async payload => { escalations.push(payload); return { code: 0 }; },
  };
  const dry = await runSteward({ ...options, dryRun: true });
  assert.equal(dry.alarm.plannedEscalation, true);
  assert.equal(dry.alarm.payload.orphanCount, 2);
  assert.equal(escalations.length, 0);
  const tick = await runSteward(options);
  assert.equal(tick.orphanReap.reaped, 0);
  assert.equal(tick.alarm.raised, true);
  assert.equal(tick.alarm.reason, 'orphan_test_unconfirmed');
  assert.equal(escalations.length, 1);
  assert.equal(escalations[0].orphanCount, 2);
  assert.equal(escalations[0].reason, 'orphan_test_unconfirmed');
  assert.doesNotMatch(JSON.stringify(escalations), /17199|private\.test/);
  const disk = await runSteward({ ...options, statfsImpl: mountStat(bytesGiB(1n)) });
  assert.equal(disk.alarm.raised, true);
  assert.equal(escalations.length, 2);
  assert.equal(escalations[1].reason, 'disk_alarm');
  assert.equal(escalations[1].orphanCount, 2);
  const failed = await runSteward({ ...options, statfsImpl: mountStat(bytesGiB(1n)),
    execPs: async () => { throw Error('private.test.mjs'); } });
  assert.equal(failed.alarm.raised, true);
  assert.equal(escalations.length, 3);
  assert.equal(escalations[2].reason, 'disk_alarm');
  assert.doesNotMatch(await readFile(journalPath, 'utf8'), /private\.test/);
});
