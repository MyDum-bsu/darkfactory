import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHibernator } from './df-hibernator.mjs';

const sessionId = '82710000-0000-4000-8000-000000000014';
const idleAt = 3_000_000;
const role = { id: 'tracker', machine: 'cloud-worker', hibernateAfterMin: 45,
  spaces: ['Project'], tabName: 'Tracker', label: 'Tracker', prompt: 'Track.' };
const cleanRead = { how: 'screen', text: '> ', complete: true };
const layout = address => ({ content: { terminal: address } });

// Minimal deterministic worker fixture: one idle codex role terminal inside a
// valid workspace, with all eight hibernation observations satisfied.
async function hibernatorFixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'df-hibernator-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const stateHome = join(home, 'state'), configHome = join(home, 'config'), proc = join(home, 'proc');
  const slots = join(stateHome, 'darkfactory-lab/slots'), wal = join(home, 'journal'), folder = join(home, 'repo');
  const core = join(stateHome, 'herdr-core/default'), socket = join(home, 'default.sock');
  const argv = ['codex', 'resume', sessionId];
  const term = { address: 't7', name: 'role-seven', state: 'live', pid: 712,
    argv, created_ms: 1, status_ms: idleAt - 45 * 60_000,
    status: { state: 'idle' }, screen: 'exact', records: {}, cwd: folder,
    foreground: { pid: 712, name: 'codex', argv, cwd: folder },
    labels: { 'herdr.space': 'space1', 'herdr.tab': 'Tracker' } };
  for (const dir of [wal, folder, slots, core, join(configHome, 'darkfactory'), join(proc, 'net'),
    join(proc, '712/task/712'), join(proc, '712/fd'), join(proc, 'sys/kernel/random')]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }
  await writeFile(join(proc, 'sys/kernel/random/boot_id'), sessionId);
  await writeFile(join(proc, '712/stat'), `712 (codex) S ${Array(18).fill('0').join(' ')} 123 0\n`);
  await symlink(folder, join(proc, '712/cwd'));
  await writeFile(join(proc, '712/cmdline'), `${argv.join('\0')}\0`);
  await writeFile(join(proc, '712/environ'), `HOME=${home}\0`);
  await writeFile(join(proc, '712/task/712/children'), '');
  await writeFile(join(proc, 'net/unix'), `0000: 0002 0000 00010000 0001 01 99 ${socket}\n`);
  await writeFile(join(configHome, 'darkfactory/roles.json'), JSON.stringify({ schemaVersion: 1, roles: [role] }));
  const key = createHash('sha256').update(folder).digest('hex');
  const walStat = await stat(wal);
  await writeFile(join(slots, `${key}.json`), JSON.stringify({ state: wal, device: walStat.dev, inode: walStat.ino }));
  await writeFile(join(wal, 'attempt.json'), 'null');
  const artifactDir = join(home, '.codex/sessions/2025/01/02');
  await mkdir(artifactDir, { recursive: true, mode: 0o700 });
  await writeFile(join(artifactDir, `rollout-2025-01-02T00-00-00-${sessionId}.jsonl`),
    `${JSON.stringify({ type: 'session_meta', payload: { id: sessionId, cwd: folder } })}\n`);
  const docsPath = join(core, 'docs.json');
  const writeDocs = async tabs => writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces: [{
    id: 'space1', name: 'Project', folder, tabs,
  }] } } }));
  await writeDocs([{ id: 'tab1', name: 'Tracker', root: layout('t7') }]);
  const io = { home, stateHome, configHome, proc, socket, now: () => idleAt, worker: true,
    hc: async args => args[0] === 'read' ? cleanRead : args[0] === 'ls' ? { terminals: [term] } : term,
    signal: async () => { term.state = 'finished'; } };
  return { home, folder, io, term, docsPath, writeDocs };
}

test('a non-role tab with an empty name does not make the whole workspace unusable', async t => {
  const fixture = await hibernatorFixture(t);
  assert.equal((await runHibernator([], fixture.io)).eligible, 1, 'control: valid workspace routes the idle role');
  await fixture.writeDocs([
    { id: 'tab1', name: 'Tracker', root: layout('t7') },
    { id: 'scratch1', name: '', root: layout('t9') },
  ]);
  assert.equal((await runHibernator([], fixture.io)).eligible, 1,
    'an empty-named non-role tab must not throw workspace_unusable for the entire workspace');
  assert.deepEqual(await runHibernator(['--dry-run'], fixture.io), { eligible: 1, dryRun: true });
});

test('an empty-named tab is not invisible: duplicating the role terminal address still vetoes routing', async t => {
  const fixture = await hibernatorFixture(t);
  await fixture.writeDocs([
    { id: 'tab1', name: 'Tracker', root: layout('t7') },
    { id: 'scratch1', name: '', root: layout('t7') },
  ]);
  assert.equal((await runHibernator([], fixture.io)).eligible, 0,
    'the tolerated tab still counts toward terminal address uniqueness');
});

test('empty-named tabs with otherwise malformed shapes still throw workspace_unusable', async t => {
  for (const tab of [
    { id: 'scratch1', name: '' },
    { id: '', name: '', root: layout('t9') },
    { id: 'scratch1', name: '', root: null },
  ]) {
    const fixture = await hibernatorFixture(t);
    await fixture.writeDocs([{ id: 'tab1', name: 'Tracker', root: layout('t7') }, tab]);
    await assert.rejects(runHibernator([], fixture.io), { code: 'workspace_unusable' });
  }
});

test('other malformed tab shapes keep the workspace fail-closed', async t => {
  for (const tabs of [
    [{ id: 'tab1', name: 'Tracker', root: layout('t7') }, { id: 'scratch1', name: null, root: layout('t9') }],
    [{ id: 'tab1', name: 'Tracker', root: layout('t7') }, { id: 'scratch1', root: layout('t9') }],
    [{ id: 'tab1', name: 'Tracker', root: layout('t7') }, { id: 'scratch1', name: 7, root: layout('t9') }],
    [{ id: 'tab1', name: 'Tracker', root: layout('t7') }, { id: 'tab1', name: 'Other', root: layout('t9') }],
  ]) {
    const fixture = await hibernatorFixture(t);
    await fixture.writeDocs(tabs);
    await assert.rejects(runHibernator([], fixture.io), { code: 'workspace_unusable' });
  }
});
