#!/usr/bin/env node
// Local, disposable Board only. Never resolve the operator's default endpoint.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadSdk, loadBoardCli } from '../board_pipeline/sdk.mjs';
import { embeddedRunner, createRolePass, schemas } from '../board_pipeline/board-stigmergy.mjs';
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
    const { task } = await ok(create('df-qualification'));
    assert.equal((await ok(create('df-qualification'))).task.id, task.id);
    await ok(['label', task.id, 'verified=yes', '--if-unset', 'verified']);
    assert.equal((await call(['label', task.id, 'verified=no', '--if-unset', 'verified'])).code, 1);
    assert.equal((await handle.thread(task.id)).message.labels.verified, 'yes');
    for (const [id, schema] of Object.entries(schemas)) {
      const [name, version] = id.split('@');
      await handle.createSchema({ name, version: Number(version), schema });
    }
    const registered = await ok(['schemas', 'list']);
    for (const id of Object.keys(schemas)) assert.ok(JSON.stringify(registered).includes(id));
    const run = embeddedRunner({ handle, vb });
    const pass = createRolePass({ role: 'critic', channel, taskId: task.id, epoch: 0, run });
    const data = { epoch: 0, verdict: 'REVIEW_OK', sha: '1'.repeat(40) };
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
      duplicateReplies: 0, conditionalLabel: true, replyAttachment: true, createAttachment: attachment.code === 0,
      lostAcknowledgementsRecovered: 2, settlementWrites: writes };
  } finally { await backend.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { values } = parseArgs({ options: { 'sdk-root': { type: 'string', multiple: true } } });
  if (!values['sdk-root']) throw Error('provide --sdk-root per installed Board version');
  for (const root of values['sdk-root']) console.log(JSON.stringify(await verifyBoard(root)));
}
