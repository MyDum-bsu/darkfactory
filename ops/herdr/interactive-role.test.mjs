import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { COMPACTION_GUARD } from '../../board_pipeline/model-prompt-profiles.mjs';
import { interactiveLead, watchLead } from './interactive-role.mjs';
import { ROLE_GUARD, roleArgs, validateRoles } from './app/mods/spaces/roles.js';

const role = { id: 'demo', interactive: 'lead-codex', folder: '/srv/demo', machine: 'cloud-worker',
  spaces: ['Demo'], tabName: 'Lead', label: 'Demo Lead', prompt: 'Read the brief.', hibernateAfterMin: null };
const registry = role => ({ schemaVersion: 1, roles: [role] });

test('the release tracks an executable Lead launcher and its installed link refuses non-PTY input', async t => {
  const target = fileURLToPath(new URL('./interactive-role.mjs', import.meta.url));
  // core.fileMode=false can hide a missing execute bit in the Git index.
  const staged = execFileSync('git', ['ls-files', '--stage', '--', 'interactive-role.mjs'],
    { cwd: dirname(target), encoding: 'utf8' });
  assert.match(staged, /^100755 [a-f0-9]+ 0\tinteractive-role\.mjs\n$/);
  const home = await mkdtemp(join(tmpdir(), 'lead-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const launcher = join(home, 'df-herdr-interactive');
  await symlink(target, launcher);
  const result = spawnSync(launcher, [role.id, 's4'], {
    env: { HOME: home, PATH: dirname(process.execPath) }, cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000, encoding: 'utf8',
  });
  assert.ifError(result.error);
  assert.equal(result.status, 78);
  assert.match(result.stdout, /7501;state=error:app=dflead/);
  assert.doesNotMatch(result.stdout, /7577/);
});

test('Lead launch is an enrolled worker operation with no prompt or session in the desktop argv', () => {
  const space = { machine: role.machine, id: 'cloud-worker/s4', folder: role.folder, name: 'Demo' };
  assert.equal(ROLE_GUARD, COMPACTION_GUARD);
  assert.deepEqual(validateRoles(registry(role)), registry(role));
  assert.deepEqual(roleArgs(space, role).argv, ['__DF_WORKER_HOME__/.local/bin/df-herdr-interactive', 'demo', 's4']);
  assert.equal(roleArgs(space, role, true), null);
  const enrolled = { ...role, recovery: 'osc7577' };
  assert.deepEqual(validateRoles(registry(enrolled)), registry(enrolled));
  assert.deepEqual(roleArgs(space, enrolled), roleArgs(space, role));
  for (const invalid of [{ machine: 'other' }, { id: '../s4' }, { name: 'Other' }, { folder: '/srv' }]) {
    assert.equal(roleArgs({ ...space, ...invalid }, role), null);
  }
  for (const invalid of [{ interactive: 'bin' }, { tabName: 'other' }, { allowContinue: true },
    { recovery: true }, { recovery: 'shell' }, { recovery: 'osc7577', interactive: undefined },
    { machine: 'cloud-hub' }, { hibernateAfterMin: 60 }, { spaces: ['Demo', 'Other'] }]) {
    assert.throws(() => validateRoles(registry({ ...role, ...invalid })), /interactive/);
  }
  const legacy = { ...role, interactive: undefined };
  const prompt = roleArgs(space, legacy).argv.at(-1);
  assert.equal(prompt, ROLE_GUARD + '\nRead the brief.');
  assert.equal(roleArgs(space, { ...legacy, prompt }).argv.at(-1), prompt);
});

async function fixture(t, config = {}) {
  const home = await mkdtemp(join(tmpdir(), 'lead-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = join(home, 'demo'), folder = join(home, '.local/bin');
  const docsPath = join(home, 'docs.json');
  const env = { HC_TERMINAL_ID: 't2', DF_HERDR_ROLES_PATH: join(home, 'roles.json'),
    OSC7577_TOKEN: 'private', TELEGRAM_OPS_PORT_TOKEN: 'private', NODE_OPTIONS: 'private' };
  await mkdir(folder, { recursive: true });
  await mkdir(cwd);
  // Non-executable contents and an injected event source. No actual model process.
  for (const bin of ['codex', 'df-herdr-resume']) await writeFile(join(folder, bin), '', { mode: 0o700 });
  await writeFile(env.DF_HERDR_ROLES_PATH, JSON.stringify(registry({ ...role, ...config, folder: cwd })), { mode: 0o600 });
  await writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces: [
    { id: 's4', repo_id: 'demo', name: 'Demo', folder: cwd },
  ] } } }));
  const row = { address: 't2', state: 'live', cwd, pid: process.pid, created_ms: 141, keep: true, labels: {},
    argv: [join(folder, 'df-herdr-interactive'), 'demo', 's4'] };
  const frames = [], commands = [], calls = [], child = new EventEmitter();
  const options = { home, cwd, docsPath, env, interval: 5, watch: () => null,
    start(...args) { commands.push(args); return child; },
    write(frame) {
      frames.push(frame.toString());
      if (frame.includes(']7501;')) {
        row.reported = true;
        row.status = { app: 'dflead', state: /7501;state=([a-z]+)/.exec(frame)[1] };
      }
      if (frame.includes(']7577;')) calls.push(frame.includes('clear=1') ? 'clear' : 'set');
    },
    async call(bin, args) {
      const [op] = args;
      if (bin === join(folder, 'df-herdr-resume')) {
        assert.equal(args[1], row.labels['darkfactory.registration']);
        calls.push(op);
        return { ref: args[1], rebootQualified: true, closed: true };
      }
      assert.equal(bin, 'hc');
      if (op === 'get') return structuredClone(row);
      if (op === 'label') {
        for (const item of args.slice(4)) {
          const [key, value] = item.split('=');
          row.labels[key] = value;
        }
      } else if (op === 'keep') {
        row.keep = !args.includes('--off');
        calls.push(row.keep ? 'on' : 'off');
      } else assert.fail('unexpected HC mutation');
      return {};
    } };
  return { options, child, row, frames, commands, calls, run: () => interactiveLead(['demo', 's4'], options) };
}
async function until(predicate) {
  for (let i = 0; i < 1000; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('missing role transition');
}

test('Lead binds the actual PTY and fresh read-only profile, refuses a concurrent launch and preserves real states', async t => {
  const x = await fixture(t);
  x.options.env.DF_HERDR_RECOVERY = '1'; // A caller cannot opt in an unenrolled role.
  const result = x.run();
  try {
    await until(() => x.commands.length);
    const [file, args, settings] = x.commands[0];
    assert.equal(file, join(x.options.home, '.local/bin/codex'));
    assert.deepEqual(args, ['--no-daemon', '--model', 'gpt-6.3-astra', '--sandbox', 'read-only',
      '--ask-for-approval', 'never', '-c', 'model_provider="openai"', '-c', 'model_reasoning_effort="medium"',
      '--', ROLE_GUARD + '\nRead the brief.']);
    assert.equal(x.options.env.OSC7577_TOKEN, undefined);
    assert.equal(Object.values(settings.env).includes('private'), false);
    assert.equal(x.row.labels['herdr.space'], 's4');
    assert.equal(x.row.labels['herdr.tab'], 'Lead');
    assert.equal(x.row.keep, false);
    assert.match(x.frames[0], /7501;state=working:app=dflead/);
    await assert.rejects(x.run(), /already running/);
    for (const state of ['idle', 'working', 'blocked', 'error', 'done']) {
      x.row.status = { state, kind: 'auth', msg: 'private', app: 'codex' };
      await until(() => x.frames.at(-1).includes('state=' + state));
    }
  } finally { x.child.emit('exit', 0); }
  assert.equal(await result, 0);
  assert.deepEqual(x.calls, ['off']);
  assert.equal(x.commands.length, 1);
  assert.match(x.frames.join(''), /blocked:kind=auth:app=dflead/);
  assert.doesNotMatch(x.frames.join(''), /private|7577/);
});

test('Lead denies a mismatched address, startup owner, folder or enrollment before labels or exec', async t => {
  const x = await fixture(t);
  for (const change of [{ pid: 0 }, { address: 't1' }, { state: 'finished' }, { cwd: '/' },
    { labels: { 'herdr.space': 'other' } }, { argv: ['bash'] }]) {
    const old = { ...x.row };
    Object.assign(x.row, change);
    await assert.rejects(x.run(), /denied/);
    Object.assign(x.row, old);
  }
  await assert.rejects(interactiveLead(['demo', 'other'], x.options), /herdr_space_mismatch/);
  await assert.rejects(interactiveLead(['another', 's4'], x.options), /denied/);
  assert.deepEqual(x.calls, []);
  assert.deepEqual(x.commands, []);
});

test('only a qualified checkpoint arms Lead recovery, then planned end closes, disables and clears', async t => {
  const x = await fixture(t, { recovery: 'osc7577' });
  const result = x.run();
  try {
    await until(() => x.commands.length);
    assert.equal(x.row.keep, false);
    x.row.status = { app: 'codex', state: 'idle' };
    await until(() => x.row.keep);
  } finally { x.child.emit('exit', 2); }
  assert.equal(await result, 2);
  assert.deepEqual(x.calls, ['off', '--verify', 'set', 'on', '--close', 'off', 'clear']);
  assert.equal(x.row.keep, false);
  assert.match(x.frames.at(-1), /state=error:app=dflead/);
  assert.doesNotMatch(x.frames.join(''), /private/);
});

test('enrolled recovery requires a Core-issued secret and excludes competing restart policies', async t => {
  const x = await fixture(t, { recovery: 'osc7577' });
  delete x.options.env.OSC7577_TOKEN;
  await assert.rejects(x.run(), /resume_denied/);
  assert.equal(x.row.keep, false);
  assert.deepEqual(x.calls, ['off']);
  assert.deepEqual(x.commands, []);
  const y = await fixture(t, { recovery: 'osc7577', liveness: { autoRevive: true } });
  await assert.rejects(y.run(), /autoRevive/);
  assert.deepEqual(y.commands, []);
  assert.deepEqual(y.calls, []);
});

test('Lead waits for Core readback of the final status, without treating failure as a new launch', async t => {
  for (const lost of [false, true]) {
    const x = await fixture(t);
    const notices = [];
    let reads = 0;
    x.options.log = event => notices.push(event);
    const call = x.options.call;
    x.options.call = async (bin, args) => {
      const result = await call(bin, args);
      if (args[0] !== 'get' || result.status?.state !== 'done') return result;
      reads++;
      if (lost) return { ...result, pid: 0 };
      if (reads === 1) return { ...result, status: { state: 'done', app: 'other' } };
      return result;
    };
    const result = x.run();
    await until(() => x.commands.length);
    x.child.emit('exit', 0);
    assert.equal(await result, 0);
    assert.equal(reads, lost ? 1 : 2);
    assert.equal(x.commands.length, 1);
    assert.deepEqual(notices, lost ? ['lead_final_status_unconfirmed'] : []);
  }
});

test('Lead observer invalidates on the local stream, reconnects once and only stops its own client', () => {
  const clients = [];
  let seen = 0;
  const sub = watchLead('t2', {}, () => { seen++; }, (bin, argv, options) => {
    assert.equal(bin, 'hc');
    assert.deepEqual(argv, ['events', '--json', '--terminal', 't2']);
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore']);
    const c = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill() { this.killed = true; } });
    clients.push(c);
    return c;
  });
  clients[0].stdout.emit('data', 'arbitrary');
  sub.reconnect();
  assert.equal(clients.length, 1);
  clients[0].emit('close');
  sub.reconnect();
  assert.equal(clients.length, 2);
  sub.close();
  assert.ok(clients[1].killed);
  clients[1].stdout.emit('data', 'arbitrary');
  clients[1].emit('close');
  sub.reconnect();
  assert.equal(clients.length, 2);
  assert.equal(seen, 1);
});
