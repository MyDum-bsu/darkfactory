import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ASTRA_MODEL } from '../../board_pipeline/astra-responses.mjs';
import { createControlRoomAggregator, createBoardObserver } from './aggregator.mjs';
import { authorityCommand } from './telegram-authority.mjs';
import { deliverIntake } from './telegram-delivery.mjs';
import { redStop } from './telegram-contract.mjs';
import { emptyOps, killSwitchState, openTelegramPort } from './telegram-store.mjs';

// Independent client encoding follows the public wire contract, including
// the Telegram card's LOCAL key. No imports from the delivery bridge.
const H = value => createHash('sha256').update(JSON.stringify(value, (_, x) =>
  x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x)).digest('hex');
const start = Date.UTC(2026, 10, 1, 12);
const delay = 300_000;
const auth = 'synthetic-telegram', herdr = 'synthetic-herdr', legacy = 'synthetic-v1';
const paths = { answers: '/api/telegram/owner-answer-port', cutover: '/api/telegram/cutover', intake: '/api/telegram/intake' };
const receiptPath = '/api/telegram/receipts';
const policyDigest = H('trusted-policy');
const sha = 'd'.repeat(40);
const question = {
  schema: 'darkfactory.operational.v1', kind: 'routing', question_id: 'q1', task_id: '8',
  attempt_id: 'a1', epoch: 3, respondent: 'owner', created_at: start - delay - 15_000,
  expires_at: start + 3_600_000, checkpoint: { sha, turn_seq: 2 },
  prompt: 'Квота исчерпана. Что делать с задачей?', evidence: 'Очередь из трёх задач',
  options: [{ id: 'wait', label: 'Ждать квоту', tradeoff: 'Продолжим через час' },
    { id: 'hold', label: 'Отложить', tradeoff: 'Очередь подождёт до утра' }],
  recommend: 'wait', policy: { reversible: true, max_cost_cents: 0, side_effects: [],
    phase: 'pre_admission', delegation: 'D-108', policy_digest: policyDigest, basis: 'Профиль без доплат' },
};
const row = { itemId: 'item1', version: 1, project: 'alpha', digest: H(question), status: 'open', question };
const subject = { project: 'alpha', taskId: '12' };
const plan = { target: 'prod', change: 'Adjust counters', smoke: 'Inspect status', rollback: 'Restore previous' };
const release = { ...subject, source: 'board', status: 'completed', sha, completedAt: start - 1, verified: true,
  title: 'Counters', metrics: [{ name: 'ticks', before: 10, after: 3 }], tests: ['green'], plan,
  planDigest: H({ ...subject, sha, plan }) };
const intakePolicy = { model: ASTRA_MODEL, maxCostCents: 0, tiers: ['standard'], routes: ['board', 'herdr', 'backlog'],
  allowedPaths: ['src/'], create: false, writerAvailable: true };
const doc = { version: 2, revision: 1, capabilities: { answers: true, defaults: true, intake: true, cutover: true },
  projects: [{ project: 'alpha', policyDigest, intake: intakePolicy, targets: ['prod'] }],
  questions: [row], releases: [release], incidentsComplete: true,
  incidents: [{ id: 'i1', project: 'alpha', status: 'open', severity: 'warn', title: 'Disk', next: 'Inspect', proof: '80%' }] };

function wire(operation, key, payload, actor = 'owner', requestedAt = start) {
  const payloadDigest = H({ operation, actor, payload });
  return { schema: 'darkfactory.ops.request.v1', operation, actor, requestedAt, payload,
    payloadDigest, idempotencyKey: H({ key, payloadDigest }) };
}
function answer(change = {}, actor = 'owner') {
  const payload = { itemId: row.itemId, project: row.project, expectedVersion: row.version,
    expectedDigest: row.digest, questionId: question.question_id, taskId: question.task_id, attemptId: question.attempt_id,
    epoch: question.epoch, respondent: question.respondent, expiresAt: question.expires_at,
    checkpoint: question.checkpoint, choice: 'wait', ...change };
  return wire('answers', 'decision:' + H([payload.project, payload.questionId]), payload, actor);
}
const defaultAudit = { policy: 'D-108', basis: question.policy.basis, deliveredAt: start - delay, dueAt: start };
const intake = (change = {}, key = 'intake:42') => {
  const p = { type: 'DATA_ONLY', project: 'alpha', create: false, scope: 'Inspect src/queue.js',
    priority: 'P2', tier: 'standard', route: 'herdr' };
  return wire('intake', key, { ...p, expiresAt: start + 600_000, proposal: H({ key, revision: 1, p }), ...change });
};
const cutover = (change = {}) => wire('cutover', 'shipped:' + H(subject), {
  action: 'request_cutover', ...subject, sha, target: plan.target, planDigest: release.planDigest, ...change });

async function setup(t, authority = doc) {
  const stateDir = await mkdtemp(join(tmpdir(), 'cr-ports-'));
  const directory = join(stateDir, 'telegram-ops');
  const path = join(directory, 'kill-switch');
  await mkdir(directory, { mode: 0o700 });
  const state = { at: start, healthy: true, checks: 0 };
  const now = () => state.at;
  const connections = new Set();
  const store = openTelegramPort({ directory, create: true, now });
  t.after(async () => {
    for (const service of connections) await service.stop();
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  if (authority) store.publish(authority);
  const run = () => writeFile(path, 'run\n', { mode: 0o600 });
  const stop = () => writeFile(path, 'stop\n', { mode: 0o600 });
  await run();

  async function serve(extra = {}) {
    const service = createControlRoomAggregator({ port: 0, stateDir, now, snapshotCacheTtlMs: 60_000,
      telegramPortToken: auth, herdrPortToken: herdr, modelsProvider: null, finopsProvider: null,
      boardTasksProvider: async () => { state.checks++; return { ok: state.healthy, tasks: [] }; },
      telemetryProvider: async () => null, ...extra });
    await service.start();
    connections.add(service);
    async function call(url, { secret = auth, headers = {}, ...options } = {}) {
      const r = await fetch('http://127.0.0.1:' + service.port + url, { redirect: 'error', ...options,
        headers: { ...(secret && { authorization: 'Bearer ' + secret }), ...headers } });
      if (url.startsWith('/api/telegram/')) assert.equal(r.headers.get('cache-control'), 'no-store');
      return { code: r.status, body: await r.json() };
    }
    const post = (request, secret = auth, overrides = {}) => call(paths[request.operation], {
      secret, method: 'POST', body: JSON.stringify(request), headers: {
        'content-type': 'application/json', 'idempotency-key': request.idempotencyKey, ...overrides } });
    return { call, post, read: (request, secret = auth) => call(receiptPath + '/' + request.idempotencyKey, { secret }),
      snapshot: async () => (await call('/api/snapshot', { secret: null })).body,
      close: async () => { await service.stop(); connections.delete(service); } };
  }
  return { stateDir, directory, state, path, store, serve, run, stop };
}

function bound({ code, body }, request, status) {
  assert.equal(code, 200);
  assert.match(body.ref, /^[a-z0-9][\w:.-]{0,127}$/i);
  assert.deepEqual(body, { schema: 'darkfactory.ops.receipt.v1', idempotencyKey: request.idempotencyKey,
    actor: request.actor, payloadDigest: request.payloadDigest, status, ref: body.ref });
}

test('snapshot v2 uses the dedicated realm, exact enrollment and a live switch, separate from legacy controls', async t => {
  const f = await setup(t);
  const client = await f.serve();
  const s = await client.snapshot();
  assert.equal(s.ownerWriteEnabled, true);
  assert.equal(s.legacyOwnerWriteEnabled, false);
  assert.equal(s.killSwitch, false);
  assert.deepEqual(s.telegramOps, { version: 2, capabilities: doc.capabilities, questions: doc.questions,
    incidents: doc.incidents, incidentsComplete: true, releases: doc.releases });
  for (const privateValue of [auth, herdr, legacy, f.stateDir, 'writerAvailable', 'allowedPaths']) {
    assert.ok(!JSON.stringify(s.telegramOps).includes(privateValue));
  }
  await f.stop();
  assert.equal((await client.snapshot()).ownerWriteEnabled, false);
  assert.equal((await client.snapshot()).killSwitch, true);
  await f.run();
  f.state.healthy = false;
  const offline = await client.snapshot();
  assert.equal(offline.boardStatus.ok, false);
  assert.deepEqual(offline.telegramOps.capabilities, emptyOps().capabilities);
  f.state.healthy = true;
  assert.equal((await client.snapshot()).ownerWriteEnabled, true);
  for (const killSwitchPath of [null, '', 'relative']) {
    const invalid = await f.serve({ killSwitchPath });
    assert.equal((await invalid.snapshot()).killSwitch, true);
    assert.equal((await invalid.snapshot()).ownerWriteEnabled, false);
  }
  assert.throws(() => f.store.publish({ ...doc, revision: 2, incidents: [
    ...doc.incidents, { ...doc.incidents[0], status: 'resolved' },
  ] }), /invalid_authority/);
  const disabled = await f.serve({ telegramPortToken: null, herdrPortToken: null, ownerWriteToken: legacy });
  assert.deepEqual((await disabled.snapshot()).telegramOps, emptyOps());
  assert.equal((await disabled.post(answer(), legacy)).code, 403);
  for (const shared of [auth, herdr]) {
    const collision = await f.serve({ ownerWriteToken: shared, ownerActions: { answer: assert.fail } });
    assert.equal((await collision.post(answer())).code, 403);
    assert.equal((await collision.snapshot()).legacyOwnerWriteEnabled, false);
    assert.equal((await collision.call('/api/owner/answer', { method: 'POST', secret: shared })).code, 403);
  }
  const wrong = await f.serve({ ownerWriteToken: legacy, ownerActions: { answer: assert.fail } });
  assert.equal((await wrong.post(answer(), legacy)).code, 401);
  assert.equal((await wrong.call('/api/owner/answer', { method: 'POST' })).code, 401);
});

test('methods, tokens, content-type, keys and exact operation envelopes fail before effects', async t => {
  const f = await setup(t);
  const c = await f.serve();
  const a = answer();
  for (const req of [a, intake(), cutover()]) {
    for (const secret of [null, legacy, 'incorrect']) assert.equal((await c.post(req, secret)).code, 401);
    assert.equal((await c.call(paths[req.operation])).code, 405);
    assert.equal((await c.post(req, auth, { 'content-type': 'text/plain' })).code, 415);
    assert.equal((await c.post(req, auth, { 'idempotency-key': H('other') })).code, 400);
    assert.equal((await c.post({ ...req, unexpected: true })).code, 400);
    assert.equal((await c.post({ ...req, payloadDigest: H('wrong') })).code, 400);
    assert.equal((await c.read(req, legacy)).code, 401);
    assert.equal((await c.read(req)).code, 404);
  }
  assert.equal((await c.post(intake(), herdr)).code, 403);
  assert.equal((await c.post(cutover(), herdr)).code, 403);
  assert.equal((await c.call(receiptPath)).code, 400);
  assert.equal((await c.call(receiptPath + '?key=invalid')).code, 400);
  assert.equal((await c.call(receiptPath, { method: 'POST' })).code, 405);
  const wrongPath = await c.call(paths.cutover, { method: 'POST', body: JSON.stringify(a),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': a.idempotencyKey } });
  assert.equal(wrongPath.code, 400);
  assert.equal((await c.post(intake({ scope: 'x'.repeat(17000) }))).code, 413);
  assert.equal(f.state.checks, 0);
});

test('one domain winner across Herdr, Telegram and a delegated actor, durable after HTTP restart', async t => {
  const f = await setup(t);
  const first = await f.serve(), second = await f.serve();
  const manual = answer({ choice: 'hold' }), twin = answer({ defaultAudit }, 'owner_twin');
  const results = await Promise.all([first.post(manual, herdr), second.post(twin)]);
  assert.deepEqual(results.map(r => r.body.status).sort(), ['applied', 'conflict']);
  const won = results.findIndex(r => r.body.status === 'applied');
  const reqs = [manual, twin], winner = reqs[won];
  await first.close();
  await second.close();
  const restarted = await f.serve();
  const after = (await restarted.snapshot()).telegramOps.questions[0];
  assert.equal(after.status, 'answered');
  assert.deepEqual(after.resolution, { actor: winner.actor, ref: results[won].body.ref, choice: winner.payload.choice });
  const before = f.state.checks;
  await f.stop();
  f.state.healthy = false;
  for (const [i, request] of reqs.entries()) {
    assert.deepEqual(await restarted.post(request, i === 0 ? herdr : auth), results[i]);
    assert.deepEqual(await restarted.read(request), results[i]);
    assert.deepEqual(await restarted.call(receiptPath + '?key=' + request.idempotencyKey), results[i]);
  }
  assert.equal(f.state.checks, before);
  const collision = { ...winner, requestedAt: start + 1 };
  assert.equal((await restarted.post(collision)).code, 409);
  assert.deepEqual(await restarted.read(winner), results[won]);
  await f.run();
  f.state.healthy = true;
  bound(await restarted.post(answer()), answer(), 'conflict');
  assert.equal((await stat(join(f.directory, 'port.sqlite'))).mode & 0o777, 0o600);
});

test('stale or unbound operational answers never reserve a winner', async t => {
  const f = await setup(t);
  const c = await f.serve();
  for (const change of [{ expectedVersion: 2 }, { itemId: 'other' }, { expectedDigest: H('edited') }, { taskId: '9' },
    { attemptId: 'stale' }, { epoch: 1 }, { respondent: 'someone' }, { expiresAt: start },
    { checkpoint: { sha, turn_seq: 3 } }, { checkpoint: { sha: 'a'.repeat(40), turn_seq: 2 } }]) {
    const request = answer(change);
    bound(await c.post(request), request, 'conflict');
  }
  for (const change of [{ choice: 'other' }, { extra: true }, { defaultAudit }]) {
    const request = answer(change);
    bound(await c.post(request), request, 'rejected');
  }
  const request = answer();
  bound(await c.post(request), request, 'applied');
  assert.deepEqual(await c.read(request), await c.post(request));
});

test('D-108 requires due time, matching recommendation, basis and both grants', async t => {
  const f = await setup(t);
  const c = await f.serve();
  for (const change of [{ basis: 'changed' }, { policy: 'manual' }, { deliveredAt: start }, { dueAt: start - 1 },
    { deliveredAt: start - delay + 1, dueAt: start + 1 }, { deliveredAt: 1, dueAt: 1 + delay }]) {
    const r = answer({ defaultAudit: { ...defaultAudit, ...change } }, 'owner_twin');
    bound(await c.post(r), r, 'rejected');
  }
  const wrong = answer({ choice: 'hold', defaultAudit }, 'owner_twin');
  bound(await c.post(wrong), wrong, 'rejected');
  const twin = answer({ defaultAudit }, 'owner_twin');
  bound(await c.post(twin), twin, 'applied');
  const withoutDefaults = await setup(t, { ...doc, capabilities: { ...doc.capabilities, defaults: false } });
  const rejected = await withoutDefaults.serve();
  bound(await rejected.post(twin), twin, 'rejected');
  bound(await rejected.post(answer()), answer(), 'applied');
});

test('Red Stop is enforced on direct intake requests before any writer or downstream handoff', async t => {
  const f = await setup(t);
  const c = await f.serve();
  const blocked = [
    'pushed to main', 'merged into main', 'merging now', 'force-pushed', 'delete the draft', 'deploying to live',
    'задеплоить на прод', 'залей в прод', 'на проде', 'на боевой', 'обнулить таблицу', 'в паблик', 'опубликуй', 'результат ребейза', 'release it', 'rebase main', 'рush to main',
    'PŪSH release', 'püsh', 'рuѕһ', 'p-u-s-h', 'p!u!s!h', 'p u s h', 'p\u200bush', 'pu5h', 'расширить границы',
    'change security', 'drop the table', 'share credentials', 'оплатить внешнюю услугу', 'Spend 5 dollars',
    'Купи лицензию', 'Выпусти новую версию', 'Потрать пять рублей', 'заплати 5 EUR',
    'service 10руб', '10 USD', 'pay for a tool', 'purchase new app', 'remove all files',
    '@bob inspect', 'sudo helper', 'run --flags', 'execute /tmp/example', 'run | sh', 'rm -rf', 'touch ../outside',
  ];
  for (const scope of blocked) {
    assert.equal(redStop(scope), true, scope);
    const request = intake({ scope });
    bound(await c.post(request), request, 'rejected');
  }
  for (const change of [{ project: 'other' }, { create: true }, { type: 'SHELL' }, { route: 'script' },
    { scope: 'Inspect docs/elsewhere.md' }, { scope: 'Inspect package.json' }, { scope: 'Inspect src%2fprivate' }, { scope: 'Inspect src/../private.txt' }, { scope: 'x'.repeat(721) },
    { scope: 'Read https://fixture.invalid' }, { model: 'untrusted' }, { cost: 0 }, { priority: 'P5' }, { tier: 'heavy' },
    { expiresAt: start }, { expiresAt: start + 86_400_001 }, { proposal: 'unbound' }, { route: 'herdr', argv: [] }]) {
    const request = intake(change);
    bound(await c.post(request), request, 'rejected');
  }
  assert.deepEqual(f.store.handoffs(), []);
  assert.equal(redStop('Продолжим через час без доплат'), false);
});

test('intake binds a DATA_ONLY handoff, holds a single writer, never executes a backlog or retries an effect', async t => {
  const f = await setup(t);
  const c = await f.serve();
  const request = intake(), alternate = intake({}, 'intake:43');
  const first = await c.post(request);
  bound(first, request, 'pending');
  assert.deepEqual(await c.post(request), first);
  assert.deepEqual(await c.read(request), first);
  const duplicate = intake({ proposal: request.payload.proposal }, 'intake:44');
  bound(await c.post(duplicate), duplicate, 'conflict');
  bound(await c.post(alternate), alternate, 'conflict');
  assert.deepEqual(f.store.handoffs(), [{ request, receipt: first.body, policy: doc.projects[0] }]);
  const backlog = intake({ route: 'backlog' }, 'intake:45');
  bound(await c.post(backlog), backlog, 'pending');
  const settlement = { idempotencyKey: request.idempotencyKey, payloadDigest: request.payloadDigest,
    externalRef: 'board-42', status: 'applied' };
  assert.throws(() => f.store.settle({ ...settlement, payloadDigest: H('wrong') }), /unbound_receipt/);
  assert.deepEqual(f.store.settle(settlement), f.store.settle(settlement));
  assert.throws(() => f.store.settle({ ...settlement, status: 'rejected' }), /terminal/);
  bound(await c.read(request), request, 'applied');
  bound(await c.post(alternate), alternate, 'conflict');
  const next = intake({ route: 'board' }, 'intake:46');
  bound(await c.post(next), next, 'pending');
  const edited = structuredClone(doc);
  edited.revision++;
  edited.projects[0].intake.allowedPaths = ['docs/'];
  f.store.publish(edited);
  assert.deepEqual(f.store.handoffs(), []);
});

test('a cutover is a request for a verified plan and separate signature, never a release', async t => {
  const f = await setup(t);
  const c = await f.serve();
  for (const change of [{ action: 'deploy' }, { target: 'elsewhere' }, { approved: true }, { taskId: null }]) {
    const request = cutover(change);
    bound(await c.post(request), request, 'rejected');
  }
  for (const change of [{ planDigest: H('other') }, { sha: 'b'.repeat(40) }]) {
    const request = cutover(change);
    bound(await c.post(request), request, 'conflict');
  }
  const r = cutover();
  const first = await c.post(r);
  bound(first, r, 'awaiting_signature');
  assert.deepEqual(await c.post(r), first);
  assert.deepEqual(await c.read(r), first);
  assert.equal(f.store.handoffs().length, 1);
  await f.stop();
  assert.deepEqual(f.store.handoffs(), []);
  assert.deepEqual(await c.read(r), first);
  await f.run();
  const removed = { ...doc, revision: 2, releases: [] };
  f.store.publish(removed);
  assert.deepEqual(f.store.handoffs(), []);
  assert.deepEqual(await c.read(r), first);
});

test('Astra release identity requires the registered completed invocation and verified artifacts', async t => {
  const run = { project: 'alpha', runId: 'run-1', invocationId: 'iv-1' };
  const { taskId, ...base } = release;
  const astra = { ...base, ...run, source: 'astra', registeredInvocationId: run.invocationId, exitCode: 0,
    turnCompleted: true, artifactsVerified: true, terminalFailure: false, artifactDigest: H('proof'),
    planDigest: H({ ...run, sha, plan }) };
  const f = await setup(t);
  for (const change of [{ registeredInvocationId: 'different' }, { exitCode: 1 }, { terminalFailure: true },
    { turnCompleted: false }, { artifactsVerified: false }, { artifactDigest: null }, { tests: [] },
    { verified: false }, { plan: { ...plan, command: 'unsafe' } }, { planDigest: H('mismatch') }]) {
    assert.throws(() => f.store.publish({ ...doc, revision: 2, releases: [{ ...astra, ...change }] }), /invalid_authority/);
  }
  f.store.publish({ ...doc, revision: 2, releases: [astra] });
  const c = await f.serve();
  const request = wire('cutover', 'shipped:' + H(run), { ...run, action: 'request_cutover', sha,
    planDigest: astra.planDigest, target: plan.target });
  bound(await c.post(request), request, 'awaiting_signature');
});

test('recheck the switch and current authority after Board I/O, including data revocation and failed observations', async t => {
  const f = await setup(t);
  for (const [index, init] of [() => f.stop(), () => f.store.publish({ ...doc, revision: 2,
    capabilities: { ...doc.capabilities, intake: false } })].entries()) {
    await f.run();
    const c = await f.serve({ boardTasksProvider: async () => { await init(); return []; } });
    const r = intake({}, 'intake:' + (50 + index));
    bound(await c.post(r), r, 'rejected');
    assert.equal(killSwitchState(f.path), index === 0);
    assert.equal(f.store.snapshot(true).capabilities.intake, false);
    await c.close();
  }
  assert.deepEqual(f.store.handoffs(), []);
  const c = await f.serve();
  f.state.healthy = false;
  bound(await c.post(answer()), answer(), 'rejected');
  f.state.healthy = true;
  assert.equal((await c.snapshot()).telegramOps.questions[0].status, 'open');
  bound(await c.post(answer()), answer(), 'rejected');
  f.state.at = question.expires_at;
  assert.equal((await c.snapshot()).telegramOps.questions[0].status, 'expired');
  const late = { ...answer({ choice: 'hold' }), requestedAt: f.state.at };
  bound(await c.post(late), late, 'conflict');
});

test('invalid operator profiles and forged or withdrawn questions cannot open write mode', async t => {
  const f = await setup(t, null);
  const c = await f.serve();
  assert.equal((await c.snapshot()).ownerWriteEnabled, false);
  for (const bad of [{ ...question, schema: 'darkfactory.question.v1' }, { ...question, prompt: 'merge into main?' },
    { ...question, kind: 'deploy' }, { ...question, options: [question.options[0], question.options[0]] },
    ...[{ phase: 'active' }, { max_cost_cents: null }, { max_cost_cents: 501 }, { reversible: false },
      { side_effects: ['external'] }, { policy_digest: H('different') }, { unknown: true }]
      .map(change => ({ ...question, policy: { ...question.policy, ...change } }))]) {
    assert.throws(() => f.store.publish({ ...doc, questions: [{ ...row, question: bad, digest: H(bad) }] }), /invalid_authority/);
  }
  for (const bad of [{ model: 'unapproved' }, { maxCostCents: 501 }, { routes: ['shell'] },
    { allowedPaths: ['../outside'] }, { allowedPaths: ['*'] }]) {
    const policy = { ...doc.projects[0], intake: { ...intakePolicy, ...bad } };
    assert.throws(() => f.store.publish({ ...doc, projects: [policy] }));
  }
  assert.equal(f.store.publish(doc), true);
  assert.equal(f.store.publish(doc), false);
  const changed = { ...question, attempt_id: 'a2' };
  const updated = { ...row, question: changed, digest: H(changed) };
  assert.throws(() => f.store.publish({ ...doc, revision: 2, questions: [updated] }), /question_version/);
  f.store.publish({ ...doc, revision: 2, questions: [{ ...updated, version: 2 }] });
  bound(await c.post(answer()), answer(), 'conflict');
  f.store.publish({ ...doc, revision: 3, questions: [] });
  assert.throws(() => f.store.publish({ ...doc, revision: 4, questions: [{ ...updated, version: 2 }] }), /question_version/);
  assert.equal((await c.snapshot()).telegramOps.questions.length, 0);
});

test('private switch and port CLI reject links, absent, public, malformed or foreign state', async t => {
  const f = await setup(t);
  assert.equal(killSwitchState(f.path), false);
  await chmod(f.path, 0o644);
  assert.equal(killSwitchState(f.path), true);
  await chmod(f.path, 0o600);
  const alias = join(f.directory, 'link');
  await link(f.path, alias);
  assert.equal(killSwitchState(f.path), true);
  await unlink(f.path);
  await symlink(alias, f.path);
  assert.equal(killSwitchState(f.path), true);
  await unlink(f.path);
  assert.equal(killSwitchState(f.path), true);
  await f.run();
  const args = ['--directory', f.directory];
  const input = join(f.directory, 'input.json');
  await writeFile(input, JSON.stringify({ ...doc, revision: 2 }), { mode: 0o600 });
  assert.deepEqual(await authorityCommand(['publish', ...args, '--input', input]), { published: true, revision: 2 });
  await chmod(input, 0o644);
  await assert.rejects(authorityCommand(['publish', ...args, '--input', input]), /unsafe_input/);
  await assert.rejects(authorityCommand(['publish', ...args, '--input', f.path]), /JSON|unsafe_input/);
  assert.deepEqual(await authorityCommand(['handoffs', ...args]), []);
  assert.ok((await readFile(join(f.directory, 'port.sqlite'))).length);
  await chmod(f.directory, 0o755);
  assert.equal(killSwitchState(f.path), true);
  assert.throws(() => openTelegramPort({ directory: f.directory }), /unsafe_directory/);
});

test('fresh Board writer observation vetoes admission, including renamed labels, partial pages and unknown channels', async t => {
  const f = await setup(t);
  const projects = [{ repo_id: 'alpha', channel: 'work' }];
  let replies = [];
  let reads = 0;
  const observer = createBoardObserver({ boardUrl: 'https://board.invalid', channels: ['work'],
    fetchImpl: async (url, opts) => {
      reads++;
      assert.equal(opts.method, 'GET');
      assert.equal(opts.redirect, 'error');
      assert.equal(new URL(url).searchParams.get('channel'), 'work');
      return Response.json(replies.shift());
    } });
  t.after(observer.close);
  const c = await f.serve({ projects, boardAdmissionProvider: project => observer.fetchAdmission(project, projects) });
  const task = (state, channel = 'work') => ({
    message: { id: '42', channel, task: { state }, labels: { project: 'beta' } },
  });
  const checks = [
    [[{ tasks: [task('claimed')] }], 'conflict'],
    [[{ tasks: [task('working')] }], 'conflict'],
    [[{ tasks: [task('running')] }], 'conflict'],
    [[{ tasks: [task('rework')] }], 'conflict'],
    [[{ tasks: [task('unknown')] }], 'conflict'],
    [[{ tasks: [task('ready')], cursor: '1' }, { tasks: [task('claimed')] }], 'conflict'],
    [[{ tasks: [task('ready')], cursor: '1' }, { tasks: [task('ready')], cursor: '1' }], 'rejected'],
    [[{ tasks: [task('ready', 'elsewhere')] }], 'rejected'],
    [[{ tasks: [{}] }], 'rejected'],
    [[{ sync: [] }], 'rejected'],
    [[{ tasks: [task('completed')], cursor: '2' }, { tasks: [], cursor: '2' }], 'pending'],
  ];
  assert.deepEqual(await observer.fetchAdmission('elsewhere', projects), { ok: false });
  assert.equal(reads, 0);
  for (const [n, [pages, expected]] of checks.entries()) {
    replies = pages;
    const r = intake({}, 'intake:' + (100 + n));
    bound(await c.post(r), r, expected);
    assert.equal(replies.length, 0);
  }
  assert.equal(reads, checks.length + 3);
  assert.equal(f.store.handoffs().length, 1);
});

async function gateway(f, hooks = {}) {
  const cwd = join(f.stateDir, 'alpha');
  const docsPath = join(f.stateDir, 'docs.json');
  const codex = join(f.stateDir, 'codex');
  await mkdir(cwd);
  await writeFile(codex, 'inert', { mode: 0o700 });
  await writeFile(docsPath, JSON.stringify({ 'herdr-app': { value: { spaces: [
    { id: 'space-a', name: 'Alpha', repo_id: 'alpha', folder: cwd },
  ] } } }));
  const enrollment = { project: 'alpha', policyDigest, channel: 'work', cwd, codex, space: 'space-a' };
  const posts = [], calls = [];
  const secret = 'private-board-fixture';
  let reads = 0, labels;
  const io = { secret, url: 'https://board.invalid', docsPath,
    async fetchImpl(url, { method, headers, body, redirect, signal }) {
      assert.equal(headers.authorization, 'Bearer ' + secret);
      assert.equal(redirect, 'error');
      assert.equal(signal.aborted, false);
      if (method === 'GET') {
        assert.equal(url, 'https://board.invalid/api/board/tasks?channel=work&limit=500');
        assert.equal(headers['x-board-can'], 'work=read');
        const tasks = await hooks.tasks?.(++reads) ?? [];
        return Response.json({ tasks });
      }
      assert.equal(method, 'POST');
      assert.equal(headers['x-board-profile'], 'df-intake');
      assert.equal(headers['x-board-can'], 'tg-intake/alpha=read,post');
      const record = JSON.parse(body);
      const task = JSON.parse(record.text).route === 'board';
      assert.equal(url, 'https://board.invalid/api/board/' + (task ? 'tasks' : 'messages'));
      posts.push(record);
      const row = { ...record, id: String(posts.length), deleted: false, re: null };
      if (task) row.task = { state: 'ready' };
      await hooks.post?.(row);
      return Response.json(task ? { task: row } : { message: row }, { status: 201 });
    },
    async run(bin, args, options) {
      calls.push(args);
      assert.equal(bin, 'hc');
      assert.ok(!JSON.stringify({ args, options }).includes(secret));
      assert.ok(!Object.hasOwn(options.env, 'TELEGRAM_OPS_PORT_TOKEN'));
      if (args[0] === 'run') {
        labels = Object.fromEntries(args.flatMap((arg, i) => arg === '--label' ? [args[i + 1].split('=')] : []));
        await hooks.launch?.(labels);
        return { stdout: JSON.stringify({ address: 't7' }) };
      }
      assert.deepEqual(args, ['get', '--json', '--', 't7']);
      const launched = calls.find(c => c[0] === 'run');
      return { stdout: JSON.stringify({ state: 'live', keep: false, labels, address: 't7', pid: 52,
        name: launched[launched.indexOf('--name') + 1], cwd, argv: launched.slice(launched.indexOf('--') + 1),
        ...hooks.observation }) };
    },
  };
  return { posts, calls, io, enrollment,
    deliver: (req, options = {}) => deliverIntake(f.store, req.idempotencyKey,
      { ...enrollment, ...options }, io) };
}

test('a local gateway creates one isolated Board intent and opens only a bound interactive Herdr terminal', async t => {
  const f = await setup(t);
  const g = await gateway(f);
  const c = await f.serve();
  const r = intake();
  bound(await c.post(r), r, 'pending');
  for (const override of [{ project: 'beta' }, { space: 'other' }, { policyDigest: H('different') },
    { channel: 'work;*=all' }, { channel: 'tg-intake/alpha' }, { argv: [] }, { codex: 'relative' },
    { cwd: f.stateDir }]) await assert.rejects(g.deliver(r, override));
  await assert.rejects(deliverIntake(f.store, r.idempotencyKey, g.enrollment,
    { ...g.io, url: 'http://untrusted.invalid' }), /invalid_intake_origin/);
  assert.equal(g.posts.length, 0);
  const another = openTelegramPort({ directory: f.directory, now: () => start });
  t.after(() => another.close());
  const attempts = await Promise.allSettled([g.deliver(r), deliverIntake(another, r.idempotencyKey, g.enrollment, g.io)]);
  assert.deepEqual(attempts.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(g.posts.length, 1);
  assert.deepEqual(g.posts[0], { id: 'tg-' + r.idempotencyKey, channel: 'tg-intake/alpha', noSync: true,
    text: JSON.stringify({ schema: 'darkfactory.intake.v1', ...r.payload, payloadDigest: r.payloadDigest,
      idempotencyKey: r.idempotencyKey, policyDigest }) });
  assert.equal(g.calls.length, 2);
  const [args] = g.calls;
  assert.deepEqual(args.slice(0, 8), ['run', '--bg', '--no-parent', '--no-notify', '--rm', '--json', '--cwd', g.enrollment.cwd]);
  assert.ok(args.includes('darkfactory.intake=' + r.idempotencyKey));
  assert.ok(args.includes('darkfactory.space=space-a'));
  assert.equal(args.includes('--keep'), false);
  assert.equal(JSON.stringify(g.calls).includes(r.payload.scope), false);
  assert.deepEqual(args.slice(args.indexOf(g.enrollment.codex) + 1), ['--no-daemon', '--model', ASTRA_MODEL,
    '--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'model_provider="openai"',
    '-c', 'model_reasoning_effort="medium"']);
  assert.deepEqual(f.store.unresolved(), []);
  bound(await c.post(r), r, 'applied');
  bound(await c.read(r), r, 'applied');
  await assert.rejects(g.deliver(r), /not_deliverable/);
});

test('a login shell, swapped identity or pending spawn never closes an intake receipt', async t => {
  for (const observation of [{ argv: ['bash'] }, { cwd: '/elsewhere' }, { name: 'other' }, { address: 't8' },
    { pid: null }, { keep: true }, { reason: 'spawn_pending' }]) {
    const f = await setup(t);
    const c = await f.serve();
    const g = await gateway(f, { observation });
    const r = intake();
    bound(await c.post(r), r, 'pending');
    await assert.rejects(g.deliver(r), /intake_session_unconfirmed/);
    await assert.rejects(g.deliver(r), /intake_not_deliverable/);
    assert.equal(g.calls.filter(args => args[0] === 'run').length, 1);
    assert.equal(f.store.unresolved()[0].delivery, 'board-1');
    bound(await c.read(r), r, 'pending');
  }
});

test('Board and backlog never start a process, even when the gateway has a registered Herdr Space', async t => {
  const f = await setup(t);
  const g = await gateway(f);
  const c = await f.serve();
  for (const route of ['board', 'backlog']) {
    const request = intake({ route }, 'intake:' + route);
    bound(await c.post(request), request, 'pending');
    assert.equal((await g.deliver(request)).status, 'applied');
    await assert.rejects(g.deliver(request), /not_deliverable/);
    bound(await c.read(request), request, 'applied');
  }
  assert.equal(g.posts.length, 2);
  assert.equal(g.calls.length, 0);
});

test('preflight refuses a new writer, while a revocation or missing ack after dispatch holds durably', async t => {
  for (const failure of ['writer', 'board', 'row', 'revoked', 'closed', 'lateWriter', 'launch', 'identity']) {
    const f = await setup(t);
    const g = await gateway(f, {
      tasks: n => (failure === 'writer' || (failure === 'lateWriter' && n === 2))
        ? [{ message: { channel: 'work', id: '2', task: { state: 'claimed' } } }] : [],
      post(row) {
        if (failure === 'board') throw Error('no_ack');
        if (failure === 'row') row.text = 'different';
        if (failure === 'closed') return f.stop();
        if (failure === 'revoked') f.store.publish({ ...doc, revision: 2,
          capabilities: { ...doc.capabilities, intake: false } });
      },
      launch(labels) {
        if (failure === 'launch') throw Error('no_ack');
        if (failure === 'identity') labels['darkfactory.task'] = 'another';
      },
    });
    const c = await f.serve();
    const r = intake();
    bound(await c.post(r), r, 'pending');
    await assert.rejects(g.deliver(r));
    const launched = ['identity', 'launch'].includes(failure);
    const marker = failure === 'writer' ? null : launched ? 'board-1' : 'dispatching';
    assert.equal(f.store.unresolved()[0].delivery, marker);
    await f.run();
    await c.close();
    const fresh = openTelegramPort({ directory: f.directory, now: () => start });
    try {
      await assert.rejects(deliverIntake(fresh, r.idempotencyKey, g.enrollment, g.io));
      assert.equal(fresh.unresolved()[0].delivery, marker);
      assert.equal(fresh.receipt(r.idempotencyKey).status, 'pending');
    } finally { fresh.close(); }
    assert.equal(g.posts.length, failure === 'writer' ? 0 : 1);
    assert.equal(g.calls.filter(args => args[0] === 'run').length, launched ? 1 : 0);
  }
});

test('the v2 display gets recent completed work separately from open writer admission', async t => {
  const calls = [];
  const entry = (id, state) => ({ message: { id, channel: 'alpha', task: { state } } });
  const observe = createBoardObserver({ boardUrl: 'https://board.invalid', channels: ['alpha'],
    recentCompletions: true, eventFeed: { poll: async () => { throw Error('offline'); } },
    fetchImpl: async url => {
      const query = Object.fromEntries(new URL(url).searchParams);
      calls.push(query);
      const task = query.state === 'completed' ? entry('8', 'completed') : entry('9', 'claimed');
      return Response.json({ tasks: [task] });
    } });
  t.after(observe.close);
  const display = await observe.fetchTasks();
  assert.equal(display.ok, true);
  assert.deepEqual(display.tasks.map(t => t.state), ['claimed', 'completed']);
  const admission = await observe.fetchAdmission('alpha');
  assert.deepEqual(admission.tasks.map(t => t.state), ['claimed']);
  const open = { channel: 'alpha', limit: '500' };
  assert.deepEqual(calls, [open, { channel: 'alpha', state: 'completed', latest: 'true', limit: '50' }, open]);
});

test('D-115 skips delivery only for the enrolled zero-cost technical recommendation', async t => {
  const audit = { basis: question.policy.basis, policy: 'D-115' };
  for (const [kind, cost, expected] of [['routing', 0, 'rejected'], ['technical', 1, 'rejected'], ['technical', 0, 'applied']]) {
    const q = { ...question, kind, policy: { ...question.policy, max_cost_cents: cost } };
    const f = await setup(t, { ...doc, questions: [{ ...row, question: q, digest: H(q) }] });
    const c = await f.serve();
    const payload = { expectedDigest: H(q), defaultAudit: audit };
    const wrong = answer({ ...payload, choice: 'hold' }, 'owner_twin');
    bound(await c.post(wrong), wrong, 'rejected');
    const request = answer(payload, 'owner_twin');
    bound(await c.post(request), request, expected);
  }
});

test('verified worker releases admit only safe publication metadata bound to the release commit', async t => {
  const worker = { ...release, source: 'worker', runId: 'r1', invocationId: 'i1', registeredInvocationId: 'i1',
    exitCode: 0, turnCompleted: true, artifactsVerified: true, terminalFailure: false, artifactDigest: H('artifact'),
    publication: 'github_branch', githubUrl: 'https://github.com/example/demo/commit/' + sha,
    summary: 'Добавлена проверка очереди', takeaway: 'Сбой виден сразу' };
  const f = await setup(t, { ...doc, releases: [worker] });
  for (const patch of [{ publication: 'prod' }, { githubUrl: worker.githubUrl + '?key=1' },
    { githubUrl: worker.githubUrl.replace(sha, 'f'.repeat(40)) }, { exitCode: 1 }, { summary: 'token=test' }]) {
    assert.throws(() => f.store.publish({ ...doc, revision: 2, releases: [{ ...worker, ...patch }] }), /invalid_authority/);
  }
  const c = await f.serve();
  assert.deepEqual((await c.snapshot()).telegramOps.releases, [worker]);
});
