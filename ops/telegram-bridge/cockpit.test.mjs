import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './store.mjs';
import { createRouter } from './v1/router.mjs';
import { TelegramApi, registerMenu } from './telegram-api.mjs';
import { createCockpit } from './v1/cockpit.mjs';
import { acquireOwnerLock } from './owner-lock.mjs';
import { dispatchOnce } from './index.mjs';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('owner lock rejects contention, recovers a dead PID, retains ambiguous evidence', () => {
  const root = mkdtempSync(join(tmpdir(), 'lock-'));
  try {
    const dir = join(root, 'private'), path = join(dir, 'owner.lock');
    const release = acquireOwnerLock(dir);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.throws(() => acquireOwnerLock(dir), { code: 'owner_busy' });
    const child = spawnSync(process.execPath, ['--input-type=module','-e',
      `import { acquireOwnerLock } from ${JSON.stringify(new URL('./owner-lock.mjs', import.meta.url).href)};\n       try { acquireOwnerLock(process.argv[1])(); } catch (err) { process.exitCode = err.code === 'owner_busy' ? 23 : 1; }`, dir]);
    assert.equal(child.status,23);
    release();
    writeFileSync(path, `${process.pid}\n`, {mode:0o600});
    assert.throws(() => acquireOwnerLock(dir), {code:'owner_busy'});
    writeFileSync(path, '2147483647\n', { mode: 0o600 });
    acquireOwnerLock(dir)();
    writeFileSync(path, 'unknown', { mode: 0o600 });
    assert.throws(() => acquireOwnerLock(dir));
    assert.equal(readFileSync(path, 'utf8'), 'unknown');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('menu replaces the exact owner command list; HTML uploads are multipart, not JSON file descriptors', async () => {
  const sent = [];
  const api = new TelegramApi('1:fixture', { fetchImpl: async (url, init) => {
    sent.push([new URL(url).pathname.split('/').at(-1), init.body]);
    return Response.json({ ok: true, result: true });
  } });
  await registerMenu(api, { ownerId: 1, groupChatId: null });
  assert.equal(sent[0][0], 'setMyCommands');
  assert.deepEqual(JSON.parse(sent[0][1]).commands.map(x => x.command), ['status','diff','report','digest','new','stop','setup']);
  await api.call('sendDocument', { chat_id: -1, message_thread_id: 3,
    document: { filename: 'fixture.html', contentType: 'text/html; charset=utf-8', content: '<html></html>' } });
  assert.equal(sent[1][1].get('message_thread_id'), '3');
  assert.equal(await sent[1][1].get('document').text(), '<html></html>');
});

function bridge(t, rolesRegistry = null) {
  const dir = temporary(t), owner = 1, group = -1;
  const store = openStore(join(dir,'bridge.db'), { ownerId: owner, groupChatId: group, botId: '2' });
  t.after(() => store.close());
  store.bindTopic('hilbert',group,3); store.bindTopic('cto',group,4);
  const sends = [], requests = [];
  const api = { async call(method, params) { sends.push({ method, ...params }); return { message_id: sends.length }; } };
  const tree = { repoId: 'hilbert', taskId: '7', attemptId: 'a1', worker: { threadId: 't7' }, status:'running' };
  const state = { fail: false, missing: false };
  const options = { store, api, timeZone: 'America/New_York', baseUrl: 'http://127.0.0.1:81', writeToken: 'operator-fixture',
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname; requests.push({ path, ...init });
      if (path === '/api/snapshot') return Response.json({ running: [{ repo_id:'hilbert', task_id:'7' }], activeTrees: [tree], slots: [], needsYouCount: 0 });
      if (path === '/api/action-session') return Response.json({sessionId:'fixture-session',nonce:'fixture-nonce'});
      if (path === '/api/action') return Response.json({ok:!state.fail}, {status: state.fail ? 503 : 200});
      if (path === '/api/attempt-artifacts/7') return Response.json({taskId:'7',diffSummary:'<script>&' + 'x'.repeat(5000)}, {status:state.missing ? 404 : 200});
      if (path === '/api/inspect/7') return Response.json({taskId:'7',text:'inspect <fallback>'});
      throw Error('unexpected path');
    } };
  const cockpit = createCockpit(options);
  const router = createRouter({
    cockpit,
    rolesPath: dir,
    inboxDir: dir,
    hibernatedPath: dir,
    ...(rolesRegistry ? { loadRolesImpl: async () => rolesRegistry } : {}),
  });
  t.after(() => router.close());
  let seq = 0;
  async function update(value, cb, actor = owner) {
    const update_id = ++seq;
    const message = { message_id: cb || seq, message_thread_id:3, chat:{type:'supergroup',id:group}, from:{id:actor,is_bot:false} };
    store.ingest([cb ? {update_id, callback_query:{id:String(seq),message,data:value,from:message.from}} : {update_id,message:{...message,text:value}}]);
    const start = sends.length;
    await router.processInbound(store,api);
    while (await dispatchOnce(store,api)) {}
    return sends.slice(start);
  }
  function restartScheduler() {
    const reopened = openStore(join(dir, 'bridge.db'), { ownerId: owner, groupChatId: group, botId:'2' });
    t.after(() => reopened.close());
    return createCockpit({ ...options, store:reopened }).digest;
  }
  return { cockpit, update, sends, requests, state, store, api, restartScheduler };
}
function button(messages, label) {
  const b = messages.flatMap(m => m.reply_markup?.inline_keyboard.flat() ?? []).find(b => b.text === label);
  assert.ok(b, `missing ${label}`); return b;
}

test('quiet digest requires explicit owner opt-in and publishes once per local slot', async t => {
  const { cockpit, update, sends, restartScheduler } = bridge(t);
  const morning = new Date('2026-07-03T11:30:00Z'), evening = new Date('2026-07-04T00:30:00Z');
  const docs = () => sends.filter(m => m.method === 'sendDocument').length;
  await update('/digest on', null, 2); await cockpit.digest.tick(morning); assert.equal(docs(),0);
  await update('/digest now'); assert.equal(docs(),1);
  await cockpit.digest.tick(morning); assert.equal(docs(),1);
  await update('/digest on'); await cockpit.digest.tick(new Date('2026-07-03T07:30:00Z')); assert.equal(docs(),1);
  await Promise.all([cockpit.digest.tick(morning),cockpit.digest.tick(morning)]); assert.equal(docs(),2);
  const restarted = restartScheduler();
  await restarted.tick(evening); await restarted.tick(morning); assert.equal(docs(),3);
  await update('/digest off'); await cockpit.digest.tick(new Date('2026-07-04T11:30:00Z')); assert.equal(docs(),3);
});

test('setup retries an offline menu without duplicating topics or replacing a prior binding', async t => {
  const { api, update, store } = bridge(t);
  let attempts = 0;
  api.setMyCommands = async () => { attempts++; throw Error('synthetic offline'); };
  const creates = batch => batch.filter(m => m.method === 'createForumTopic').map(m => m.name);
  const topics = creates(await update('/setup'));
  assert.ok(topics.includes('#Personal Intel')); assert.ok(!topics.includes('#Hilbert'));
  assert.deepEqual(creates(await update('/setup')),[]);
  assert.equal(store.topicForThread(-1,3),'hilbert'); assert.equal(attempts,4);
});

test('live status, bounded expandable diff, inspect fallback and topic-pinned fresh reports', async t => {
  const { update, requests, state } = bridge(t);
  const status = await update('/status'); assert.match(status.map(m=>m.text).join(' '), /7/);
  const diff = button(status,'View diff summary').callback_data;
  assert.match((await update('/diff 7')).at(-1).text, /<blockquote expandable>&lt;script&gt;&amp;/);
  const msg = (await update(diff, 8)).at(-1); assert.ok(msg.text.length <= 3900); assert.match(msg.text, /<blockquote expandable>/);
  state.missing = true; assert.match((await update('/diff')).at(-1).text, /inspect &lt;fallback&gt;/);
  assert.equal(requests.at(-1).path,'/api/inspect/7');
  for (const batch of [await update('/report hilbert'), await update(button(status,'Open HTML report').callback_data,8)]) {
    const doc = batch.find(m=>m.method==='sendDocument'); assert.equal(doc.message_thread_id,3); assert.match(doc.document.content,/<!doctype html>/i);
  }
  assert.ok(!(await update('/report unknown')).some(m=>m.method==='sendDocument'));
});

test('pause/resume exact gate protocol, replay denial and owner-initiated retry on 5xx', async t => {
  const { update, requests, state } = bridge(t);
  const status = await update('/status');
  for (const action of ['pause','resume']) {
    const data = button(status,action === 'pause' ? 'Pause slot' : 'Resume slot').callback_data;
    const start = requests.length; await update(data,8,2); assert.equal(requests.length,start);
    state.fail = true; await update(data,8); state.fail = false;
    const receipt = (await update(data,8)).at(-1); assert.equal(receipt.method,'editMessageText'); assert.match(receipt.text,/accepted/i);
    const [login,dispatch] = requests.slice(-2);
    for (const r of [login,dispatch]) { const h = new Headers(r.headers); assert.equal(r.method,'POST'); assert.equal(h.get('host'),'127.0.0.1:81'); assert.equal(h.get('origin'),'http://127.0.0.1:81'); assert.equal(h.get('content-type'),'application/json'); }
    assert.equal(login.path,'/api/action-session'); assert.deepEqual(JSON.parse(login.body),{}); assert.equal(new Headers(login.headers).get('authorization'),'Bearer operator-fixture');
    assert.equal(dispatch.path,'/api/action'); assert.equal(new Headers(dispatch.headers).get('authorization'),'Bearer fixture-session'); assert.equal(new Headers(dispatch.headers).get('x-csrf-nonce'),'fixture-nonce');
    assert.deepEqual(JSON.parse(dispatch.body),{action,task:'7',session:'t7',attempt:'a1'});
    const count = requests.length; await update(data,8); assert.equal(requests.length,count);
  }
});

test('all destructive actions require a fresh owner confirmation; cancel invalidates confirm', async t => {
  const { update, requests } = bridge(t);
  for (const action of ['kill','approve-red-stop','trigger-deploy-rollback']) {
    for (const cancel of [true,false]) {
      const status = await update('/status'); const count = requests.length;
      const first = button(status,action).callback_data;
      const prompt = await update(first,9); assert.equal(requests.length,count);
      const confirm = button(prompt,'Confirm'); assert.equal(confirm.style,'danger'); assert.notEqual(confirm.callback_data,first);
      await update(first,9); await update(confirm.callback_data,9,2); await update(confirm.callback_data,10); assert.equal(requests.length,count);
      if (cancel) await update(button(prompt,'Cancel').callback_data,9);
      await update(confirm.callback_data,9); await update(confirm.callback_data,9);
      assert.equal(requests.length,count+(cancel?0:2));
    }
  }
});

test('cockpit uses canonical per-topic-slug bindings for a shared multi-space role', async t => {
  const shared = { schemaVersion: 1, roles: [
    { id: 'project-lead', label: 'Project Lead', tabName: 'Project Lead', spaces: ['Hilbert', 'Darkfactory'],
      machine: 'cloud-hub', prompt: 'Shared lead', hibernateAfterMin: null },
  ] };
  const { update, store } = bridge(t, shared);
  store.bindTopic('darkfactory', -1, 5);
  const batch = await update('/report hilbert');
  const document = batch.find(message => message.method === 'sendDocument');
  assert.ok(document, 'canonical hilbert binding must accept the report destination');
  assert.equal(document.message_thread_id, 3);
});
