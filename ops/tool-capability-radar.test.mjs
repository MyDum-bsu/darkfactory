import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureSnapshot, latestVersion, parseToolHelp, parseOpenRpc, parseFeatures, parseBoardSchemas, runRadar,
  radarAlerts } from './tool-capability-radar.mjs';
import { isoTime, recordSnapshots, mergeProposals } from './tool-radar-store.mjs';
import { minorAlert, releaseManifest } from './tool-inventory.mjs';

const t0 = '2026-12-12T03:04:05.000Z';
const t1 = '2026-12-12T04:04:05.000Z';
const ok = value => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value) });
const denied = { code: 1, stderr: 'private failure' };
const names = { vb: '0.54.0', hc: '0.1.23', codex: '0.177.3', pi: '1.10.0', agy: '1.5.29', devin: '3000.14.30821', bb: '0.52.0' };
const schema = (type = 'string') => ({ type: 'object', properties: { x: { type } } });
const rpc = after => ({ openrpc: '1.3.2', info: { version: '0.1.23' }, methods: [
  { name: 'terminal.' + (after ? 'keep' : 'legacy'), params: [] },
  { name: 'terminal.run', params: [{ name: 'labels', required: !after }] },
], components: { schemas: { Terminal: schema(after ? 'integer' : 'string'), [after ? 'Resume' : 'Legacy']: schema() } } });

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'tool-radar-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'radars');
  const calls = [];
  let after = false;
  const failures = new Set();
  const runner = async (bin, args, opts) => {
    const query = args.join(' ');
    calls.push([bin, query, opts]);
    if (failures.has(bin + ' ' + query)) return denied;
    if (bin === 'npm') {
      assert.equal(args[0], 'view');
      return ok(({ '@vercel/board': '0.78.0', '@openai/codex': '0.177.3', 'bb-app': '0.52.0' })[args[1]]);
    }
    if (bin === 'curl') {
      const url = args.at(-1);
      if (url.startsWith('https://static.devin.ai/')) return ok({ version: names.devin, platforms: { private: true } });
      if (url.includes('antigravity-cli-auto-updater')) return ok({ version: names.agy, url: 'private' });
      return ok({ version: '0.2.0' });
    }
    if (query === '--version') return ok(bin + ' ' + (bin === 'vb' && after ? '0.78.0' : names[bin]));
    if (query === 'schema') return ok(rpc(after));
    if (query === 'schemas list --json') {
      assert.equal(opts.env.BOARD_TOKEN, 'test-credential');
      return ok({ schemas: [{ id: 'df.result@1', schema: schema(), by: 'private' },
        { id: after ? 'df.l2@1' : 'df.legacy@1', schema: schema() }] });
    }
    if (query === 'features list') return ok(
      (after ? 'goals  stable  true\nresume   beta true' : 'goals   experimental false\nold_mode   removed false') +
      '\nlogin: private\n');
    if (query === '--help') return ok('Usage: ' + bin + '\nCommands:\n  run [cmd]  launch\n' +
      (after ? '  resume <ref>  recover\n' : '  old  legacy\n') +
      'Options:\n  -j, --json    print safely\n' + (after ? '  --keep  keep alive\n' : '  --drop  obsolete\n') +
      '  --token <KEY>   private, never stored\nExamples:\n  example --fake private\n');
    if (query.endsWith('--help')) return ok('Options:\n  --name <' + (after ? 'ID' : 'TEXT') +
      '>  identity\n' + (after && query === 'tasks create --help' ? '  --attach <file>  new\n' : ''));
    throw Error('unexpected command');
  };
  return { home, dir, calls, failures, upgrade() { after = true; }, options: {
    dir, home, runner, now: t0, commandExists: async bin => Object.hasOwn(names, bin),
    env: { PATH: '/bin', DF_RADAR_BOARD_URL: 'https://board.invalid/board', DF_RADAR_BOARD_TOKEN: 'test-credential',
      BOARD_TOKEN: 'private', OPENAI_API_KEY: 'private', OSC7577_TOKEN: 'private' },
  } };
}

test('machine snapshots use ISO 8601 UTC, ISO 639-1 en, all seven binaries and strictly read-only probes', async t => {
  const f = await fixture(t);
  const snap = await captureSnapshot(f.options);
  assert.equal(snap.language, 'en');
  assert.equal(snap.observedAt, t0);
  assert.deepEqual(Object.keys(snap.tools).sort(), ['@openai/codex', '@vercel/board', 'agy', 'bb-app', 'devin', 'herdr-core', 'pi']);
  assert.equal(snap.tools['@vercel/board'].installed, '0.54.0');
  assert.equal(snap.tools['herdr-core'].latest, '0.2.0');
  assert.equal(snap.tools.devin.latest, names.devin);
  assert.equal(snap.tools.agy.latest, names.agy);
  assert.equal(snap.tools.pi.latest, null);
  assert.deepEqual(radarAlerts(snap).map(a => [a.tool, a.minorLag]), [['@vercel/board', 24], ['herdr-core', 1]]);
  assert.equal(minorAlert('x', '0.4.1', '0.4.2'), null);
  assert.equal(minorAlert('x', '0.4.1', '1.5.0'), null);
  assert.equal(minorAlert('x', '1.4.1', '1.5.0'), null);
  assert.equal(minorAlert('x', '0.2.1', '0.1.9'), null);
  assert.deepEqual(snap, await captureSnapshot(f.options));
  for (const [bin, query, options] of f.calls) {
    assert.ok(['npm', 'curl'].includes(bin) || query.endsWith('--help') ||
      ['--version', 'schema', 'schemas list --json', 'features list'].includes(query));
    if (query !== 'schemas list --json') assert.ok(!Object.hasOwn(options.env ?? {}, 'BOARD_TOKEN'));
    assert.ok(!Object.hasOwn(options.env ?? {}, 'OPENAI_API_KEY'));
    assert.ok(!Object.hasOwn(options.env ?? {}, 'OSC7577_TOKEN'));
  }
  assert.ok(f.calls.some(([bin, args]) => bin === 'codex' && args === 'exec resume --help'));
  for (const [tool, paths] of [['vb', ['tasks claim', 'tasks run', 'tasks assign', 'tasks needs', 'serve']],
    ['hc', ['ls', 'events', 'file read', 'file edit', 'file write']], ['bb', ['thread']]]) {
    for (const path of paths) assert.ok(f.calls.some(([bin, args]) => bin === tool && args === path + ' --help'), path);
  }
  assert.doesNotMatch(JSON.stringify(snap), /private|fake|test-credential|board\.invalid/);
  assert.throws(() => isoTime('2026-12-12'), /invalid_state/);
  assert.throws(() => isoTime('2026-12-12T00:00:00+00:00'), /invalid_state/);
  await assert.rejects(recordSnapshots(f.dir, [{ ...snap, language: 'eng' }]), /invalid_state/);
  await assert.rejects(recordSnapshots(f.dir, [{ ...snap, tools: { bad: {} } }]), /invalid_state/);
  assert.deepEqual(await readdir(f.home), []);
});

test('parsers retain identifiers and contract changes only, including nested Board commands, CLI short flags and HC verbs', () => {
  const board = parseToolHelp('usage: board <command> [options]\n  tasks create <ch> [text]   create a task\n' +
    '  tasks claim <task>     claim a task\n  inbox add <id>     add it\n  xoxb-redacted   do not keep\n' +
    'global:   --url <url>  --as <profile>  --json\n  -m, --model <NAME>  choose\n' +
    'examples:\n  board run --fake\n  \x1b]0;private\x07  ignored', { bin: 'vb' });
  assert.deepEqual(Object.keys(board.commands), ['inbox add', 'tasks claim', 'tasks create']);
  assert.deepEqual(Object.keys(board.flags), ['--as', '--json', '--model', '--url', '-m']);
  const hc = parseToolHelp('Terminals\n  run <cmd>     run\n  keep <t> [--off]   keep\nNo terminal\n  file read|edit <p>  io\n', { bin: 'hc' });
  assert.deepEqual(Object.keys(hc.commands), ['file edit', 'file read', 'keep', 'run']);
  assert.ok(Object.hasOwn(hc.flags, 'keep --off'));
  assert.deepEqual(parseFeatures('goals  under development   false\n'), { features: {
    goals: { stage: 'under development', enabled: false } } });
  assert.throws(() => parseFeatures('login required'));
  assert.throws(() => parseOpenRpc('{}'));
  assert.throws(() => parseBoardSchemas('{"error":{}}'));
  assert.throws(() => parseToolHelp('error: private'));
  const shuffled = rpc(false);
  shuffled.methods.reverse();
  shuffled.components.schemas.Terminal.title = 'private';
  assert.deepEqual(parseOpenRpc(JSON.stringify(shuffled)), parseOpenRpc(JSON.stringify(rpc(false))));
});

test('AGY available subcommands survive while BB context and quick-start examples stay out of proposals', async t => {
  const f = await fixture(t);
  let changed = false;
  const runner = async (bin, args, opts) => {
    if (bin === 'bb' && args.join(' ') === 'thread --help') return ok(
      'Commands:\n  wait <id>       wait\n  spawn|create [options]  start\n  queue     manage\n');
    if (args.join(' ') !== '--help') return f.options.runner(bin, args, opts);
    if (bin === 'agy') return ok('Usage of agy:\n  --sandbox     use a sandbox\n\nAvailable subcommands:\n' +
      '  acp       protocol\n  ' + (changed ? 'remote-control' : 'agent') + '    session\n');
    return ok('Usage: bb [options] [command]\nOptions:\n  -h, --help      show help\nCommands:\n  thread    manage\n' +
      'Current context:\n  private   value\nQuick start:\n  bb thread spawn --provider private\n  --example fake\n');
  };
  const opts = { ...f.options, runner, dryRun: false, tools: ['agy', 'bb-app'] };
  const first = await runRadar(opts);
  const agy = first.snapshot.tools.agy.probes.help;
  assert.deepEqual(Object.keys(agy.commands), ['acp', 'agent']);
  assert.deepEqual(Object.keys(agy.flags), ['--sandbox']);
  const bb = first.snapshot.tools['bb-app'].probes.help;
  assert.deepEqual(Object.keys(bb.commands), ['thread']);
  assert.deepEqual(Object.keys(bb.flags), ['--help', '-h']);
  assert.deepEqual(Object.keys(first.snapshot.tools['bb-app'].probes['help thread'].commands),
    ['thread create', 'thread queue', 'thread spawn', 'thread wait']);
  changed = true;
  const result = await runRadar({ ...opts, now: t1 });
  assert.deepEqual(result.deltas.map(x => x.tool), ['agy']);
  assert.deepEqual(result.deltas[0].removed.commands, ['agent']);
  assert.deepEqual(result.deltas[0].added.commands, ['remote-control']);
  assert.equal(result.proposals[0].priority, 'high');
  assert.doesNotMatch(JSON.stringify([first, result]), /private|bb thread spawn|--example/);
});

test('Board source verbs have independent signatures and wrapped descriptions never become flags', () => {
  const read = target => parseToolHelp('usage: board <command>\n  sources [key]             list\n' +
    '  sources <key> read ' + target + '   read\n  sources <key> events [channel]  events\n' +
    '  sources <key> join <id>   join\n  tasks claim <id>   with\n                       --ready to select\n' +
    'filters:  --text <text>   --after <id>\n          --mentions [@handle]\n', { bin: 'vb' });
  const before = read('<target>'), after = read('[target]');
  assert.deepEqual(Object.keys(before.commands), ['sources', 'sources events', 'sources join', 'sources read', 'tasks claim']);
  assert.deepEqual(Object.keys(before.flags), ['--after', '--mentions', '--text']);
  assert.deepEqual(Object.keys(before.commands).filter(k => before.commands[k] !== after.commands[k]), ['sources read']);
  const option = suffix => parseToolHelp('options:\n  --file <path>' + suffix + '  read input',
    { bin: 'vb', command: 'post' }).flags['post --file'];
  assert.notEqual(option(''), option('...'));
});

test('Herdr root help distinguishes inline global declarations, scoped alternatives and narrative examples', () => {
  const hc = parseToolHelp('Terminals\n  ls    list\n                --table also available\nMore\n' +
    '  update [--version X|--from <file>]    update\nOptions: --json (see --ignored), -V --version,\n' +
    '--licenses (terms).\nExamples\n  hc run --bg example\n  --private example', { bin: 'hc' });
  assert.deepEqual(Object.keys(hc.commands), ['ls', 'update']);
  assert.deepEqual(Object.keys(hc.flags), ['--json', '--licenses', '--version', '-V', 'update --from', 'update --version']);
});

test('nonempty deltas are exact and actionable, merge safely and survive a concurrent repeat', async t => {
  const f = await fixture(t);
  const dry = await runRadar(f.options);
  assert.equal(dry.deltas.length, 2);
  assert.deepEqual(await readdir(f.home), []);
  await mkdir(f.dir);
  const proposals = join(f.dir, 'action-proposals.json');
  const kept = { id: 'other', source: 'other', status: 'accepted' };
  await writeFile(proposals, JSON.stringify({ version: 2, items: [kept], meta: 'kept' }));
  const [first, second] = await Promise.all([1, 2].map(() => runRadar({ ...f.options, dryRun: false })));
  assert.deepEqual([first.deltas.length, second.deltas.length].sort(), [0, 2]);
  const initial = JSON.parse(await readFile(proposals));
  assert.deepEqual(initial.items[0], kept);
  assert.equal(initial.items.length, 3);
  assert.equal(initial.items[1].alert, 'minor_upgrade_available');
  initial.items[1].status = 'dismissed';
  await writeFile(proposals, JSON.stringify(initial));
  f.upgrade();
  const next = await runRadar({ ...f.options, now: t1, dryRun: false });
  assert.equal(next.deltas.length, 7);
  const byTool = Object.fromEntries(next.deltas.map(row => [row.tool, row]));
  const vb = byTool['@vercel/board'];
  assert.equal(vb.breaking, true);
  assert.deepEqual(vb.added.commands, ['resume']);
  assert.deepEqual(vb.removed.commands, ['old']);
  assert.deepEqual(vb.added.flags, ['--keep', 'tasks create --attach']);
  assert.deepEqual(vb.removed.flags, ['--drop']);
  assert.ok(vb.changed.flags.some(x => x.id === 'tasks claim --name' && x.before !== x.after));
  assert.deepEqual(vb.added.schemas, ['df.l2@1']);
  assert.deepEqual(vb.removed.schemas, ['df.legacy@1']);
  assert.equal(vb.previous, '0.54.0');
  assert.equal(vb.current, '0.78.0');
  const hc = byTool['herdr-core'];
  assert.deepEqual(hc.added.methods, ['terminal.keep']);
  assert.deepEqual(hc.removed.methods, ['terminal.legacy']);
  assert.equal(hc.changed.methods[0].id, 'terminal.run');
  assert.equal(hc.changed.schemas[0].id, 'Terminal');
  const codex = byTool['@openai/codex'];
  assert.deepEqual(codex.changed.features, [{ id: 'goals', before: { stage: 'experimental', enabled: false },
    after: { stage: 'stable', enabled: true } }]);
  assert.deepEqual(codex.removed.features, ['old_mode']);
  const current = JSON.parse(await readFile(proposals));
  assert.deepEqual(current.items.slice(0, 3), initial.items);
  assert.equal(current.meta, 'kept');
  assert.ok(current.items.at(-1).action && current.items.at(-1).priority === 'high');
  assert.equal((await runRadar({ ...f.options, dryRun: false })).deltas.length, 0);
  const journal = (await readFile(join(f.dir, 'tool-deltas.jsonl'), 'utf8')).trim().split('\n').map(x => JSON.parse(x));
  assert.equal(journal.length, 9);
  assert.equal(new Set(journal.map(x => x.id)).size, 9);
  for (const file of await readdir(f.dir)) {
    assert.equal((await stat(join(f.dir, file))).mode & 0o777, 0o600);
    assert.doesNotMatch(await readFile(join(f.dir, file), 'utf8'), /test-credential|board\.invalid|private/);
  }
});

test('one updater pass keeps the observed change without proposing an already installed release', async t => {
  const f = await fixture(t);
  const options = { ...f.options, tools: ['@vercel/board'] };
  const before = await captureSnapshot(options);
  f.upgrade();
  const after = await captureSnapshot({ ...options, now: t1 });
  const { deltas, proposals } = await recordSnapshots(f.dir, [before, after]);
  assert.equal(deltas.length, 1);
  const [delta] = deltas;
  assert.deepEqual([delta.previous, delta.current, delta.alert], ['0.54.0', '0.78.0', null]);
  assert.equal(delta.breaking, true);
  assert.ok(delta.added.flags.some(x => x.includes('--attach')));
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].priority, 'high');
  assert.doesNotMatch(proposals[0].summary, /available/);

  // A missing post-install version or an unchanged install must still alert.
  for (const installed of [null, '0.54.0']) {
    const next = structuredClone(before);
    next.tools['@vercel/board'].installed = installed;
    const preview = await recordSnapshots(f.dir, [before, next]);
    assert.deepEqual(preview.deltas.map(x => x.alert), ['minor_upgrade_available']);
  }
});

test('unavailable probes do not invent removed methods, schemas or features and a later success compares to last known state', async t => {
  const f = await fixture(t);
  const opts = { ...f.options, dryRun: false };
  await runRadar(opts);
  f.failures.add('hc schema');
  f.failures.add('vb schemas list --json');
  f.failures.add('codex features list');
  f.failures.add('pi --help');
  const unavailable = await runRadar(opts);
  assert.deepEqual(unavailable.deltas, []);
  assert.ok(unavailable.snapshot.tools['herdr-core'].unavailable.includes('openrpc'));
  f.upgrade();
  f.failures.clear();
  const again = await runRadar(opts);
  assert.deepEqual(again.deltas.find(row => row.tool === 'herdr-core').added.schemas, ['Resume']);
});

test('corrupt envelopes and symlinks fail closed, no foreign state is discarded', async t => {
  const f = await fixture(t);
  await mkdir(f.dir);
  const other = join(f.home, 'sentinel');
  await writeFile(other, '{"metadata":true}');
  const proposals = join(f.dir, 'action-proposals.json');
  await symlink(other, proposals);
  await assert.rejects(runRadar({ ...f.options, dryRun: false }), /invalid_state/);
  assert.equal(await readFile(other, 'utf8'), '{"metadata":true}');
  assert.throws(() => mergeProposals({ metadata: true }, []));
  assert.deepEqual(await readdir(f.dir), ['action-proposals.json']);
});

test('package docs are hashed deterministically without retaining release prose or following links', async t => {
  const f = await fixture(t);
  const prefix = join(f.home, '.local/share/vercel-board/node_modules/@vercel/board');
  const docs = join(prefix, 'docs', '01-board');
  await mkdir(docs, { recursive: true });
  await writeFile(join(prefix, 'package.json'), '{"version":"0.54.0"}');
  const file = join(docs, '11-tasks.md');
  await writeFile(file, 'private original');
  await symlink(file, join(docs, 'injected.md'));
  const options = { ...f.options, tools: ['@vercel/board'], dryRun: false, runner: async (cmd, ...rest) =>
    f.options.runner(cmd.endsWith('/vb') ? 'vb' : cmd, ...rest) };
  const before = await runRadar(options);
  assert.deepEqual(Object.keys(before.snapshot.tools['@vercel/board'].probes.docs.docs), ['01-board/11-tasks.md']);
  await writeFile(file, 'private changed');
  const after = await runRadar(options);
  assert.equal(after.deltas[0].changed.docs[0].id, '01-board/11-tasks.md');
  assert.equal(after.deltas[0].breaking, false);
  assert.doesNotMatch(JSON.stringify(after), /private/);
});

test('avoid ambiguous proposal envelopes and directory aliases under the updater lock', async t => {
  const f = await fixture(t);
  assert.throws(() => mergeProposals({ actions: [], proposals: [] }, []), /invalid_state/);
  await symlink(f.home, f.dir);
  await assert.rejects(runRadar({ ...f.options, dryRun: false }), /invalid_state/);
  assert.deepEqual(await readdir(f.home), ['radars']);
});

test('do not send scoped credentials over remote HTTP or report parser drift as feature removal', async t => {
  const f = await fixture(t);
  const opts = { ...f.options, dryRun: false };
  const first = await runRadar(opts);
  const failed = await runRadar({ ...opts, env: { ...opts.env, DF_RADAR_BOARD_URL: 'http://board.invalid' },
    runner: async (bin, args, options) => args.join(' ') === 'features list'
      ? ok('goals preview true\nold_mode removed false') : opts.runner(bin, args, options) });
  assert.equal(f.calls.filter(([, query]) => query === 'schemas list --json').length, 1);
  assert.ok(first.deltas.length);
  assert.deepEqual(failed.deltas, []);
  assert.ok(failed.snapshot.tools['@vercel/board'].unavailable.includes('schemas'));
  assert.ok(failed.snapshot.tools['@openai/codex'].unavailable.includes('features'));
});

test('remote metadata and schema probes cannot inherit a local login, project or updater environment', async t => {
  const f = await fixture(t);
  const env = { ...f.options.env, HC_SESSION: 'private', XDG_CONFIG_HOME: f.home, VERCEL_AUTH_TOKEN: 'private' };
  const before = await captureSnapshot({ ...f.options, env });
  assert.equal(before.tools['@vercel/board'].probes.schemas.schemas['df.result@1'].length, 64);
  const network = f.calls.filter(([bin, query]) => bin === 'npm' || bin === 'curl' || query === 'schemas list --json');
  assert.equal(network.length, 7);
  assert.equal(new Set(network.map(([, , opts]) => opts.cwd)).size, network.length);
  for (const [bin, query, opts] of network) {
    assert.notEqual(opts.cwd, f.home);
    for (const k of ['HOME', 'XDG_CONFIG_HOME', 'TMPDIR', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
      assert.equal(opts.env[k], opts.cwd);
    }
    assert.equal(opts.env.PATH, env.PATH);
    assert.doesNotMatch(JSON.stringify(opts), /private/);
    assert.equal(opts.env.BOARD_TOKEN, bin === 'vb' && query === 'schemas list --json' ? 'test-credential' : undefined);
    await assert.rejects(stat(opts.cwd), { code: 'ENOENT' });
  }
  const first = f.calls.length;
  await captureSnapshot({ ...f.options, env: { PATH: env.PATH, BOARD_URL: 'http://remote.invalid' } });
  assert.ok(!f.calls.slice(first).some(([, query]) => query === 'schemas list --json'));
  const help = parseToolHelp('Options:\n  --yes   OK\nExamples:\n  --not-a-flag example\nEnv:\n  -x user\n', { bin: 'vb' });
  assert.deepEqual(help.flags, { '--yes': null });
});

test('a crash between journal and proposals preserves the exact interrupted update through a later rollback', async t => {
  const f = await fixture(t);
  const before = await captureSnapshot(f.options);
  await recordSnapshots(f.dir, [before], { dryRun: false });
  const path = file => join(f.dir, file);
  const checkpoint = JSON.parse(await readFile(path('tool-snapshots.json')));
  f.upgrade();
  const after = await captureSnapshot({ ...f.options, now: t1 });
  const { deltas } = await recordSnapshots(f.dir, [after]);
  assert.equal(deltas.length, 7);
  // Simulate a power loss mid-append, before publishing to the digest.
  // The next scan already sees the old tool again.
  await writeFile(path('tool-snapshots.json'), JSON.stringify({ ...checkpoint, pending: [after] }));
  const partial = [await readFile(path('tool-deltas.jsonl'), 'utf8'), ...deltas.map(x => JSON.stringify(x) + '\n')].join('').slice(0, -120);
  await writeFile(path('tool-deltas.jsonl'), partial);
  const rollback = { ...before, observedAt: '2026-12-12T05:04:05.000Z' };
  const preview = await recordSnapshots(f.dir, [rollback]);
  assert.deepEqual(preview.deltas.slice(0, 7), deltas);
  assert.equal(await readFile(path('tool-deltas.jsonl'), 'utf8'), partial);
  await writeFile(path('tool-deltas.jsonl'), partial + 'mismatched');
  await assert.rejects(recordSnapshots(f.dir, [rollback], { dryRun: false }), /invalid_state/);
  assert.equal(await readFile(path('tool-deltas.jsonl'), 'utf8'), partial + 'mismatched');
  await writeFile(path('tool-deltas.jsonl'), partial);
  const recovered = await recordSnapshots(f.dir, [rollback], { dryRun: false });
  assert.deepEqual(recovered, preview);
  assert.equal(recovered.deltas.length, 14);
  const proposals = JSON.parse(await readFile(path('action-proposals.json')));
  const history = (await readFile(path('tool-deltas.jsonl'), 'utf8')).trim().split('\n').map(x => JSON.parse(x));
  assert.equal(history.length, 16);
  assert.deepEqual(proposals.map(row => row.id), history.map(row => 'tool-' + row.id));
  assert.equal(new Set(history.map(row => row.id)).size, history.length);
  assert.equal(JSON.parse(await readFile(path('tool-snapshots.json'))).pending, undefined);
  assert.deepEqual((await recordSnapshots(f.dir, [rollback], { dryRun: false })).deltas, []);
});

test('closed snapshot schema refuses extra data before it reaches any on-disk state', async t => {
  const f = await fixture(t);
  const snap = await captureSnapshot(f.options);
  for (const injected of [{ ...snap, auth: 'private' },
    { ...snap, tools: { ...snap.tools, agy: { ...snap.tools.agy, diagnostics: 'private' } } }]) {
    await assert.rejects(recordSnapshots(f.dir, [injected], { dryRun: false }), /invalid_state/);
  }
  assert.deepEqual(await readdir(f.home), []);
});

test('native release manifests follow the host ABI, report lag and never fetch bundles', async t => {
  assert.equal(releaseManifest('devin'), 'https://static.devin.ai/cli/current/manifest.json');
  for (const [platform, arch, musl, target] of [
    ['linux', 'x64', false, 'linux_amd64'], ['linux', 'arm64', true, 'linux_arm64_musl'],
    ['darwin', 'arm64', false, 'darwin_arm64'], ['darwin', 'x64', true, 'darwin_amd64'],
  ]) assert.equal(new URL(releaseManifest('agy', { platform, arch, musl })).pathname, '/manifests/' + target + '.json');
  assert.equal(releaseManifest('agy', { platform: 'linux', arch: 'ia32' }), null);
  assert.equal(releaseManifest('agy', { platform: 'other', arch: 'x64' }), null);
  const f = await fixture(t), urls = [];
  const result = await runRadar({ ...f.options, tools: ['devin', 'agy'], dryRun: false, runner(bin, args, options) {
    if (bin !== 'curl') return f.options.runner(bin, args, options);
    urls.push(args.at(-1));
    return ok({ version: args.at(-1) === releaseManifest('devin') ? '3000.17.16' : '1.5.30',
      url: 'https://private.invalid/ignored', notes: 'private' });
  } });
  assert.deepEqual(urls, [releaseManifest('agy'), releaseManifest('devin')]);
  assert.deepEqual(result.deltas.map(r => [r.tool, r.current, r.latest, r.minorLag, r.alert]),
    [['agy', names.agy, '1.5.30', 0, 'upgrade_available'],
      ['devin', names.devin, '3000.17.16', 3, 'upgrade_available']]);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  for (const stdout of ['bad response', '{"version":"2.0.0"}' + ' '.repeat(262144),
    '{"version":"https://private.invalid"}', '{"version":"2.0.0+private"}']) {
    assert.equal(await latestVersion({ bin: 'devin' }, { runner: async () => ok(stdout) }), null);
  }
});

test('advisory private candidates cover a custom install, reject path aliases and cannot select managed updates', async t => {
  const f = await fixture(t);
  const env = { ...f.options.env, DF_RADAR_CANDIDATE_DIR: f.home };
  const probe = () => captureSnapshot({ ...f.options, env });
  for (const bin of ['pi', 'agy', 'devin', 'hc', 'vb', 'codex']) {
    await writeFile(join(f.home, bin + '.json'), JSON.stringify({ version: '3.1.4', extra: 'private' }));
  }
  const { tools } = await probe();
  assert.deepEqual(['pi', 'agy', 'devin'].map(k => tools[k].latest), Array(3).fill('3.1.4'));
  assert.equal(tools['herdr-core'].latest, '0.2.0');
  assert.equal(tools['@vercel/board'].latest, '0.78.0');
  assert.equal(tools['@openai/codex'].latest, '0.177.3');
  assert.equal(f.calls.filter(([bin]) => bin === 'curl').length, 1);
  let source;
  const managed = await latestVersion({ bin: 'pi' }, { env, pkg: '@earendil-works/pi-coding-agent',
    runner: async (cmd, args) => { source = [cmd, ...args]; return ok('1.11.1'); } });
  assert.deepEqual(source, ['npm', 'view', '@earendil-works/pi-coding-agent', 'version']);
  assert.equal(managed, '1.11.1');
  const path = join(f.home, 'pi.json');
  await writeFile(path, JSON.stringify({ version: '3.1.4', extra: 'x'.repeat(5000) }));
  assert.equal(await latestVersion({ bin: 'pi' }, { env }), null);
  await rm(path);
  await symlink(join(f.home, 'hc.json'), path);
  assert.equal(await latestVersion({ bin: 'pi' }, { env }), null);
  assert.equal(await latestVersion({ bin: 'pi' }, { candidateDir: 'relative' }), null);
  assert.equal(await latestVersion({ bin: 'hc' }, { candidateDir: f.home }), '3.1.4');
});
