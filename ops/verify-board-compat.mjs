#!/usr/bin/env node
// Local, disposable Board only. Never resolve the operator's default endpoint.
// Optional --scratch accepts only a private parent for a new synthetic store.
import assert from 'node:assert/strict';
import { cp, lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadSdk, loadBoardCli } from '../board_pipeline/sdk.mjs';
import { embeddedRunner, createRolePass, schemas } from '../board_pipeline/board-stigmergy.mjs';
import { runEnqueue } from './factory-enqueue.mjs';
import { parseBoardSchemas } from './tool-capability-radar.mjs';
import { createBoardObserver } from './control-room/board-observer.mjs';
import { nativeBoardPort } from '../board_pipeline/native-board.mjs';

export async function verifyBoard(root) {
  if (!root || !isAbsolute(root)) throw Error('explicit_absolute_sdk_root_required');
  const { name, version } = JSON.parse(await readFile(join(root, 'node_modules/@vercel/board/package.json'), 'utf8'));
  assert.equal(name, '@vercel/board');
  assert.ok(['0.54.0', '0.78.0'].includes(version), 'unqualified_board_version');
  const { board, local } = loadSdk(root);
  const vb = loadBoardCli(root);
  const backend = local({ memory: true });
  try {
    const handle = board({ backend });
    const channel = 'qualification';
    await handle.createChannel(channel);
    const call = args => vb(handle, ['--json', ...args], {
      signal: AbortSignal.timeout(30_000), async readFile(name) {
        assert.equal(name, 'fixture.txt');
        return Buffer.from('fixture');
      },
    });
    const ok = async args => {
      const result = await call(args);
      assert.equal(result.code, 0, 'Board qualification failed on ' + args[0]);
      return JSON.parse(result.stdout);
    };
    const create = id => ['tasks', 'create', channel, 'Synthetic task', '--no-sync', '--idempotency-key', id];
    const enqueue = async () => {
      const { stdout } = await runEnqueue(['--board-url', 'https://board.invalid', '--channel', channel,
        '--repo-id', 'demo', '--title', 'Synthetic task', '--profile', 'verified', '--finish', 'verified',
        '--spec-digest', '1'.repeat(64), '--policy-digest', '2'.repeat(64), '--idempotency-key', 'df-qualification'],
      { exec: async (_, [flag, url, ...args]) => {
        assert.equal(flag, '--url');
        assert.equal(url, 'https://board.invalid');
        const result = await vb(handle, args);
        assert.equal(result.code, 0, 'local enqueue failed');
        return result.stdout;
      } });
      return JSON.parse(stdout).task;
    };
    const task = await enqueue();
    assert.equal((await enqueue()).id, task.id);
    const picked = await ok(['tasks', 'claim', '--ready', channel, '--wait', '1s']);
    assert.equal(picked.task.id, task.id);
    assert.equal(picked.claim.token, undefined);
    const replay = await enqueue();
    assert.equal(replay.id, task.id);
    assert.equal(replay.task.state, 'claimed');
    await ok(['tasks', 'release', task.id]);
    await ok(['label', task.id, 'verified=yes', '--if-unset', 'verified']);
    assert.equal((await call(['label', task.id, 'verified=no', '--if-unset', 'verified'])).code, 1);
    assert.equal((await handle.thread(task.id)).message.labels.verified, 'yes');
    for (const [id, schema] of Object.entries(schemas)) {
      const [name, version] = id.split('@');
      await handle.createSchema({ name, version: Number(version), schema });
    }
    const registered = await ok(['schemas', 'list']);
    const actual = parseBoardSchemas(JSON.stringify(registered)).schemas;
    const expected = parseBoardSchemas(JSON.stringify(Object.entries(schemas).map(([id, schema]) => ({ id, schema })))).schemas;
    for (const [id, digest] of Object.entries(expected)) assert.equal(actual[id], digest, id);
    const run = embeddedRunner({ handle, vb });
    const epoch = (await handle.thread(task.id)).message.task.epoch;
    const pass = createRolePass({ role: 'critic', channel, taskId: task.id, epoch, run });
    const data = { epoch, verdict: 'REVIEW_OK', sha: '1'.repeat(40) };
    const post = () => pass.post('df.l2_verdict@1', data, { 'verdict.json': JSON.stringify(data) });
    assert.equal((await post()).message.id, (await post()).message.id);
    assert.equal((await handle.thread(task.id)).replies.length, 1);
    const attachment = await call([...create('df-attachment'), '--attach', 'fixture.txt']);
    if (version === '0.78.0') {
      assert.equal(attachment.code, 0);
      const [file] = JSON.parse(attachment.stdout).task.attachments;
      assert.equal(file.name, 'fixture.txt');
      assert.equal(file.size, 7);
    } else {
      assert.equal(attachment.code, 2);
      assert.equal(JSON.parse(attachment.stderr).reason, 'unknown_option');
    }
    let writes = 0;
    for (const op of ['block', 'complete']) {
      const { task: root } = await ok(create('df-' + op));
      const port = nativeBoardPort({ ...handle, tasks: { ...handle.tasks, async claim(...args) {
        const claim = await handle.tasks.claim(...args);
        return { epoch: claim.epoch, async [op](...args) {
          writes++;
          await claim[op](...args);
          throw Object.assign(Error('simulated disconnect'), { code: 'ECONNRESET' });
        } };
      } } }, { channel, traceRun: null });
      const { epoch } = await port.claim(root.id);
      await port[op](root.id, epoch, op === 'block' ? 'Operator input' : data);
      const after = await port.lookup(root.id);
      assert.equal(after.state, op === 'block' ? 'blocked' : 'completed');
      assert.equal(after.epoch, epoch);
    }
    assert.equal(writes, 2);
    return { version, backend: 'memory', schemas: Object.keys(schemas).length, duplicateTasks: 0,
      duplicateReplies: 0, readyWait: true, conditionalLabel: true, replyAttachment: true, createAttachment: attachment.code === 0,
      lostAcknowledgementsRecovered: 2, settlementWrites: writes };
  } finally { await backend.close(); }
}



// Synthetic cold snapshot only. Never accept an existing database as input.
// Restore from the untouched source image, never by reopening a newer store
// in an older runtime. The post-cutover write is deliberately disposable.
async function storageRehearsal(oldRoot, newRoot, parent) {
  if (!isAbsolute(parent) || await realpath(parent) !== parent) throw Error('private_scratch_required');
  const stat = await lstat(parent);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) throw Error('private_scratch_required');
  const dir = await mkdtemp(join(parent, 'df-board-test-'));
  const channel = 'qualification';
  const seed = { id: 'df-seed', text: 'synthetic', labels: { phase: 'prepared' }, noSync: true };
  const bytes = Buffer.from('synthetic-evidence');
  async function open(root, copy, fn) {
    const { board, local } = loadSdk(root);
    const backend = local({ dir: join(dir, copy) });
    try {
      return await fn(board({ backend, url: 'https://fixture.invalid/api/board',
        authenticate: async () => ({ id: 'local:user:qa', handle: 'qa', kind: 'person' }) }));
    }
    finally { await backend.close(); }
  }
  try {
    const sample = await open(oldRoot, 'old', async b => {
      await b.createChannel(channel);
      await b.createSchema({ name: 'df.l2_verdict', version: 1, schema: schemas['df.l2_verdict@1'] });
      const { task } = await b.tasks.create(channel, seed);
      const { task: next } = await b.tasks.create(channel, { text: 'review', needs: [task.id] });
      const claim = await b.tasks.claim(task.id);
      const attachment = await b.upload({ name: 'evidence.txt', data: bytes });
      const reply = await b.reply(task.id, { text: 'proof', attachments: [attachment], id: 'df-proof' });
      await claim.complete('accepted');
      await b.tasks.block(next.id, 'check', { kind: 'needs_input' });
      return { id: task.id, next: next.id, epoch: claim.epoch, reply: reply.id, file: attachment.id };
    });
    async function check(b) {
      const { tasks } = await b.tasks.list({ channel, state: 'all' });
      assert.equal(tasks.length, 2);
      const observer = createBoardObserver({ boardUrl: 'https://fixture.invalid', channels: [channel],
        recentCompletions: true, fetchImpl: (url, options) => b.fetch(new Request(url, options)) });
      try {
        const display = await observer.fetchTasks();
        assert.equal(display.ok, true);
        assert.deepEqual(display.tasks.map(t => t.state).sort(), ['blocked', 'completed']);
        const admission = await observer.fetchAdmission(channel);
        assert.equal(admission.ok, true);
        assert.deepEqual(admission.tasks.map(t => t.state), ['blocked']);
      } finally { observer.close(); }
      const { message, replies } = await b.thread(sample.id);
      assert.equal(message.channel, channel);
      assert.equal(message.labels.phase, 'prepared');
      assert.equal(message.task.epoch, sample.epoch);
      assert.equal(message.task.state, 'completed');
      assert.equal(message.task.result, 'accepted');
      assert.equal(message.task.claim, null);
      assert.deepEqual(replies.map(r => r.id), [sample.reply]);
      assert.equal(replies[0].attachments[0].id, sample.file);
      assert.deepEqual(Buffer.from(await (await b.download(sample.file)).arrayBuffer()), bytes);
      const next = (await b.thread(sample.next)).message.task;
      assert.equal(next.state, 'blocked');
      assert.equal(next.blocked.reason, 'check');
      assert.equal(next.blocked.kind, 'needs_input');
      assert.deepEqual(next.needs, [sample.id]);
      assert.ok(await b.schema('df.l2_verdict@1'));
      assert.equal((await b.tasks.create(channel, seed)).task.id, sample.id);
    }
    await cp(join(dir, 'old'), join(dir, 'new'), { recursive: true });
    await open(newRoot, 'new', async b => {
      await check(b);
      await b.tasks.create(channel, 'disposable canary');
      assert.equal((await b.tasks.list({ channel, state: 'all' })).tasks.length, 3);
    });
    await cp(join(dir, 'old'), join(dir, 'restored'), { recursive: true });
    await open(oldRoot, 'restored', check);
    return { storage: 'synthetic-cold-copy', originalTasks: 2, canaryTasks: 3, restoredTasks: 2,
      verified: ['epoch', 'state', 'result', 'needs', 'block', 'files', 'replies', 'labels', 'schema', 'dedup', 'display', 'admission'] };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { 'sdk-root': { type: 'string', multiple: true }, scratch: { type: 'string' } } });
  const roots = values['sdk-root'];
  if (!roots) throw Error('provide --sdk-root per installed Board version');
  const versions = new Map();
  for (const root of roots) {
    const report = await verifyBoard(root);
    versions.set(report.version, root);
    console.log(JSON.stringify(report));
  }
  if (values.scratch !== undefined) {
    if (versions.size !== 2) throw Error('both_board_versions_required');
    console.log(JSON.stringify(await storageRehearsal(versions.get('0.54.0'), versions.get('0.78.0'), values.scratch)));
  }
}
