import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, stat, readFile, rm } from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { status7501, statusPanelLine, displayLabels, statusTitle, workerDisplayState } from './status-7501.mjs';
import { startStatusView } from './herdr-status-view.mjs';
import { runIntake } from './herdr-intake.mjs';
import { measuredReviewCall } from './review-runner.mjs';

const identity = { role: 'worker', taskId: '42', round: 2 };
const initial = { state: 'working', phase: 'checks', completed: 3, total: 5 };
const done = { state: 'done', phase: 'turn' };

test('OSC 0 and root 7501 match the Herdr examples byte for byte', () => {
  assert.equal(status7501(identity, initial).toString(),
    '\x1b]0;W #42 r2\x1b\\\x1b]7501;state=working:progress=60:app=dfworker:title=VyAjNDIgcjI=:msg=Q2hlY2tzIDMvNQ==\x1b\\');
  assert.equal(status7501({ role: 'lead', taskId: '42' }, { state: 'blocked', phase: 'decision' }).toString(),
    '\x1b]0;Lead #42\x1b\\\x1b]7501;state=blocked:kind=question:app=dflead:title=TGVhZCAjNDI=:msg=TmVlZCBkZWNpc2lvbg==\x1b\\');
  assert.match(status7501(identity, { state: 'blocked', phase: 'auth' }).toString(), /blocked:kind=auth/);
  assert.equal(statusTitle({ role: 'critic', taskId: '42', seat: 2, round: 3, retry: 1 }), 'L2 #42 s2 r3 +1');
  assert.deepEqual(displayLabels('s1', identity, { virtual: true }), [
    '--label', 'darkfactory.space=s1', '--label', 'darkfactory.role=worker', '--label', 'darkfactory.task=42']);
  assert.deepEqual(workerDisplayState('blocked', { status: { state: 'error', msg: 'secret' } }),
    { state: 'error', phase: 'failed' });
  assert.deepEqual(workerDisplayState('blocked', { status: { kind: 'permission' } }),
    { state: 'blocked', phase: 'permission' });
});

test('frames reject raw prose, escape sequences and impossible counters', () => {
  for (const field of [{ role: 'other' }, { taskId: '1\x1b\\' }, { taskId: '2\u202e' }, { taskId: '4\n' },
    { taskId: '5\x07' }, { taskId: null }, { taskId: '0' }, { round: -1 }, { seat: 2 }, { retry: 10000 }]) {
    assert.throws(() => status7501({ ...identity, ...field }, initial), /invalid_herdr_status/);
    assert.throws(() => statusPanelLine({ ...identity, ...field }, initial, { header: true, now: 0 }), /invalid_herdr_status/);
  }
  for (const example of [{ ...initial, total: 0 }, { ...initial, completed: 6 }, { ...done, total: 1, completed: 1 },
    { state: 'working', phase: 'bad\x07' }, { state: 'failed' }, { state: 'done', phase: 'auth' }]) {
    assert.throws(() => status7501(identity, example), /invalid_herdr_status/);
    assert.throws(() => statusPanelLine(identity, example, { header: true, now: 0 }), /invalid_herdr_status/);
  }
  assert.throws(() => displayLabels('s\u200f1', identity), /invalid_herdr_status/);
  assert.equal(status7501(identity, { ...initial, msg: 'secret' }).includes('secret'), false);
  const panel = statusPanelLine({ ...identity, private: 'TOP_SECRET_VALUE', path: '/etc/shadow' }, { ...initial, msg: 'TOP_SECRET_VALUE' }, { header: true, now: 0 }).toString();
  assert.equal(panel.includes('TOP_SECRET_VALUE'), false);
  assert.equal(panel.includes('/etc/shadow'), false);
  assert.match(panel, /\[00:00:00 UTC\]/);
});

test('status-only PTY uses a one-way stream, emits only frames and exits on close', async t => {
  const finished = Promise.withResolvers();
  let screen = '', child;
  t.after(() => child?.kill());
  const view = startStatusView({ identity: { ...identity, private: 'private' }, space: 'sp1', initial,
    notify: () => finished.reject(Error('view failed')),
    launch: async (bin, argv, { env }) => {
      assert.equal(bin, 'hc');
      assert.ok(argv.includes('--rm') && !argv.includes('--keep'));
      assert.ok(argv.includes('herdr.space=sp1') && argv.includes('herdr.tab=W #42 r2'));
      assert.ok(!argv.join(' ').includes('private'));
      assert.equal(Object.hasOwn(env, 'OSC7577_TOKEN'), false);
      const [cmd, ...args] = argv.slice(argv.indexOf('--') + 1);
      assert.deepEqual([cmd, args[0]], ['/usr/bin/env', '-i']);
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', data => {
        screen += data;
        view.update(initial);
        view.end(done);
      });
      once(child, 'close').then(([code]) => finished.resolve(code), finished.reject);
      return { stdout: '{"address":"t1","keep":false}' };
    } });
  assert.equal(await finished.promise, 0);
  const normalized = screen.replace(/\[\d{2}:\d{2}:\d{2} UTC\]/g, '[00:00:00 UTC]');
  const expected = Buffer.concat([
    status7501(identity, initial),
    statusPanelLine(identity, initial, { header: true, now: 0 }),
    status7501(identity, done),
    statusPanelLine(identity, done, { header: false, now: 0 }),
  ]).toString();
  assert.equal(normalized, expected);
  assert.equal(screen.includes('private'), false);
});

test('arbiter and critic visibility is independent of telemetry, exceptions and provider choice', async () => {
  const events = [];
  const options = { onReviewStart({ role, seat, watchdog }) { return ok => events.push([role, seat, watchdog, ok]); },
    herdr: false };
  const binding = { task_id: '42' };
  const call = (role, invoke) => measuredReviewCall(options, role, {}, invoke, { binding, seat: 1 });
  const expected = { status: 'REWORK' };
  assert.equal(await call('critic', () => expected), expected);
  await assert.rejects(call('arbiter', () => { throw Error('denied'); }), /denied/);
  assert.deepEqual(events, [['critic', 1, false, true], ['arbiter', 1, false, false]]);
  options.onReviewStart = () => { throw Error('unobserved'); };
  assert.equal(await call('critic', () => expected), expected);
});

test('managed lead confines the transcript to its private fd and never claims a Board receipt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'intake-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'transcript.jsonl'), argv = ['pi', '--print', '--no-tools', '--no-extensions'];
  let screen = '';
  const write = bytes => { screen += bytes; };
  assert.equal(runIntake(file, argv, { write, spawn(bin, args, options) {
    assert.equal(bin, 'timeout');
    assert.deepEqual(args.slice(3), argv);
    assert.equal(options.stdio[2], 'ignore');
    assert.equal(options.env.OSC7577_TOKEN, undefined);
    writeSync(options.stdio[1], '{"private":true}\n');
    return { status: 0 };
  } }), 0);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await readFile(file, 'utf8'), '{"private":true}\n');
  assert.match(screen, /state=working:app=dfintake/);
  assert.match(screen, /state=done:app=dfintake/);
  assert.doesNotMatch(screen, /private|Board/);
  assert.equal(runIntake(file, argv, { write, spawn: assert.fail }), 1);
  assert.match(screen, /state=error:app=dfintake/);
});
