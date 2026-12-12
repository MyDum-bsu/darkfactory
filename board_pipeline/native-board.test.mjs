import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryBoardSdk } from './board-test-fixture.mjs';
import { createDispatcher } from './dispatcher.mjs';
import { createBoardObserver } from '../ops/control-room/board-observer.mjs';
import { nativeBoardPort, isDefinitiveClaimLoss, isTransientBoardError, eventSnapshots, boardTransientRetry } from './native-board.mjs';
import { loadSdk } from './sdk.mjs';

let sdk;
let memoryFallback = false;
try {
  sdk = loadSdk();
} catch {
  sdk = memoryBoardSdk();
  memoryFallback = true;
}
const { board, local } = sdk;

function compatibleHandle(handle) {
  if (!memoryFallback) return handle;
  return {
    ...handle,
    tasks: {
      ...handle.tasks,
      async createMany(channel, items, options) {
        const keyed = new Map();
        const created = [];
        for (const item of items) {
          const needs = (item.needs ?? []).map(dep => {
            if (dep === null || typeof dep !== 'object' || typeof dep.key !== 'string') return dep;
            if (!keyed.has(dep.key)) throw new Error(`Unknown keyed dependency ${dep.key}`);
            return keyed.get(dep.key);
          });
          const { task } = await handle.tasks.create(channel, { ...item, needs });
          if (typeof item.key === 'string') keyed.set(item.key, task.id);
          created.push(task);
        }
        return created;
      },
    },
  };
}

async function isolated(t) {
  const backend = local({ memory: true });
  t.after(() => backend.close());
  const handle = compatibleHandle(board({ backend }));
  await handle.createChannel('pilot');
  return handle;
}

test('native completion unlocks an actual dependency and records typed evidence', async t => {
  const handle = await isolated(t);
  const [fix, after] = await handle.tasks.createMany('pilot', [
    { key: 'fix', text: 'Synthetic work', noSync: true },
    { text: 'Dependent', needs: [{ key: 'fix' }], noSync: true },
  ], { id: 'native-green' });
  const port = nativeBoardPort(handle, { channel: 'pilot' });
  assert.equal((await port.lookup(after.id)).state, 'waiting');
  const { epoch } = await port.claim(fix.id);
  const evidence = { sha: '78'.repeat(20), verdict: 'REVIEW_OK' };
  await port.complete(fix.id, epoch, evidence);
  assert.deepEqual(await port.lookup(fix.id),
    { state: 'completed', epoch, claim: null, result: evidence });
  assert.equal((await port.lookup(after.id)).state, 'ready');
});

test('native block holds failed work and does not unlock a dependent', async t => {
  const handle = await isolated(t);
  const { task } = await handle.tasks.create('pilot', { text: 'Synthetic failure', noSync: true });
  const { task: after } = await handle.tasks.create('pilot', { text: 'Dependent', needs: [task.id] });
  const port = nativeBoardPort(handle, { channel: 'pilot' });
  const { epoch } = await port.claim(task.id);
  await port.block(task.id, epoch, 'Targeted test failed');
  assert.equal((await port.lookup(task.id)).state, 'blocked');
  assert.equal((await port.lookup(after.id)).state, 'waiting');
  const { message } = await handle.thread(task.id);
  assert.equal(message.task.blocked.reason, 'Targeted test failed');
});

test('expired lease cannot complete an attempt after a newer claim', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1780000000000 });
  const handle = await isolated(t);
  const { task } = await handle.tasks.create('pilot', { text: 'Synthetic work', noSync: true });
  const old = nativeBoardPort(handle, { channel: 'pilot', lease: 30 });
  const newer = nativeBoardPort(handle, { channel: 'pilot', lease: 30 });
  const first = await old.claim(task.id);
  t.mock.timers.tick(31_000);
  const second = await newer.claim(task.id);
  assert.ok(second.epoch > first.epoch);
  await assert.rejects(old.complete(task.id, first.epoch, { sha: '0'.repeat(40) }));
  assert.equal((await newer.lookup(task.id)).state, 'claimed');
  await newer.complete(task.id, second.epoch, { sha: '1'.repeat(40) });
  assert.equal((await newer.lookup(task.id)).result.sha, '1'.repeat(40));
});

// claimReady: allowlist-допуск и честный ноль эффектов на чужих, неполных и waiting-карточках.
const CONTRACT = { spec_digest: 'a'.repeat(64), policy_digest: 'b'.repeat(64), repo_id: 'fixture-repo',
  profile_id: 'pilot', finish: 'verified', queue: 'vs1' };
const FILTER = {
  owner: 'board:client',
  label: { key: 'queue', value: 'vs1' },
  finish: 'verified',
  profileId: 'pilot',
  required: ['profile_id', 'repo_id', 'spec_digest', 'policy_digest'],
};

async function claimedBoard(t) {
  const backend = local({ memory: true });
  t.after(() => backend.close());
  const handle = compatibleHandle(board({ backend }));
  await handle.createChannel('pilot');
  const seen = { claim: 0 };
  const ported = {
    ...handle,
    tasks: {
      ...handle.tasks,
      claim: async (...args) => {
        seen.claim++;
        const claimed = await handle.tasks.claim(...args);
        seen.token = claimed.token;
        return claimed;
      },
    },
  };
  return { handle, ported, seen };
}

function contractTask(handle, labels, over = {}) {
  return handle.tasks.create('pilot', { text: 'Synthetic claimReady', noSync: true, labels, ...over });
}

test('claimReady takes the oldest admitted ready card and returns its contract labels', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const plain = await contractTask(handle, { queue: 'vs1', finish: 'verified' });
  const admitted = await contractTask(handle, { ...CONTRACT, queue: 'vs1' },
    { text: 'Card-specific claimReady specification' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  const picked = await port.claimReady(FILTER);
  assert.equal(picked.taskId, admitted.task.id);
  assert.equal(picked.labels.spec_digest, CONTRACT.spec_digest);
  assert.equal(picked.text, 'Card-specific claimReady specification');
  assert.notEqual(picked.taskId, plain.task.id);
  assert.equal(seen.claim, 1, 'ровно один native claim — только допущенная карточка');
  const held = await port.verifyHeld(picked.taskId, picked.epoch);
  assert.equal(held.epoch, picked.epoch);
  const labels = await port.labels(admitted.task.id);
  assert.equal(labels.spec_digest, CONTRACT.spec_digest);
  assert.equal(labels.queue, 'vs1');
  assert.equal(await port.claimReady(FILTER), null, 'захваченная карточка больше не ready');
});

test('claimReady does not claim on an empty, foreign, mislabeled or incomplete queue', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  assert.equal(await port.claimReady({ ...FILTER, owner: 'board:other' }), null);
  assert.equal(await port.claimReady({ ...FILTER, label: { key: 'queue', value: 'other' } }), null);
  assert.equal(await port.claimReady({ ...FILTER, finish: 'deployed' }), null);
  assert.equal(await port.claimReady({ ...FILTER, required: [...FILTER.required, 'fixtures_digest'] }), null);
  assert.equal(seen.claim, 0, 'ни один нативный claim не сделан');
  await assert.rejects(port.claimReady({ owner: '' }), /trusted claim filter/);
  await assert.rejects(port.claimReady({ label: { key: 'queue' } }), /trusted claim filter/);
  await assert.rejects(port.claimReady({ required: 'spec_digest' }), /trusted claim filter/);
});

test('claimReady with a repoId filter never takes a card of a foreign repo_id', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const foreign = await contractTask(handle, { ...CONTRACT, queue: 'vs1', repo_id: 'other-repo' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  assert.equal(await port.claimReady({ ...FILTER, repoId: 'fixture-repo' }), null,
    'карточка чужого repo_id не захватывается');
  assert.equal(seen.claim, 0, '0 native claim на чужой карточке');
  await assert.rejects(port.claimReady({ ...FILTER, repoId: '' }), /trusted claim filter/);
  await assert.rejects(port.claimReady({ ...FILTER, repoId: 42 }), /trusted claim filter/);
  const picked = await port.claimReady({ ...FILTER, repoId: 'other-repo' });
  assert.equal(picked.taskId, foreign.task.id, 'совпадающий repo_id захватывается');
  assert.equal(picked.labels.repo_id, 'other-repo');
});

test('claimReady never touches a waiting card and unlocks it only after native completion', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const [head, dependent] = await handle.tasks.createMany('pilot', [
    { key: 'head', text: 'Head', noSync: true, labels: { ...CONTRACT, queue: 'vs1' } },
    { text: 'Dependent', needs: [{ key: 'head' }], noSync: true, labels: { ...CONTRACT, queue: 'vs1' } },
  ], { id: 'claim-ready-unlock' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  const first = await port.claimReady(FILTER);
  assert.equal(first.taskId, head.id);
  assert.equal((await port.lookup(dependent.id)).state, 'waiting');
  await port.complete(head.id, first.epoch, { sha: 'c'.repeat(40) });
  const second = await port.claimReady(FILTER);
  assert.equal(second.taskId, dependent.id);
  assert.equal(seen.claim, 2);
});


test('claimReady rejects empty or partial filters outright', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  for (const bad of [
    undefined,
    {},
    { owner: 'board:client' },
    { owner: 'board:client', label: { key: 'queue', value: 'vs1' } },
    { owner: 'board:client', label: { key: 'queue', value: 'vs1' }, finish: 'verified' },
    { owner: 'board:client', label: { key: 'queue', value: 'vs1' }, finish: 'verified',
      required: ['spec_digest', 'policy_digest'] },
    { owner: 'board:client', label: { key: 'queue', value: 'vs1' }, finish: 'shipped',
      required: ['profile_id', 'repo_id', 'spec_digest', 'policy_digest'] },
  ]) {
    await assert.rejects(port.claimReady(bad), /trusted claim filter/, JSON.stringify(bad ?? null));
  }
  assert.equal(seen.claim, 0);
});

test('claimReady validates contract label values, not just their presence', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  await contractTask(handle, { ...CONTRACT, queue: 'vs1', spec_digest: 'not-hex-at-all' });
  await contractTask(handle, { ...CONTRACT, queue: 'vs1', policy_digest: 'a'.repeat(63) });
  await contractTask(handle, { ...CONTRACT, queue: 'vs1', repo_id: '-bad-repo' });
  await contractTask(handle, { ...CONTRACT, queue: 'vs1', finish: 'shipped' });
  await contractTask(handle, { ...CONTRACT, queue: 'vs1', profile_id: 'other-profile' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  assert.equal(await port.claimReady({ ...FILTER, profileId: 'pilot' }), null);
  assert.equal(await port.claimReady({ ...FILTER, profileId: 'fixture' }), null,
    'чужой профиль маршрута не допускается');
  assert.equal(seen.claim, 0, 'ни одна карточка с невалидным контрактом не захвачена');
});

test('claimReady re-reads the card before the claim and skips a card that changed', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const { task } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  // Первое чтение (перечитывание перед claim) возвращает чужого владельца: захват не делается.
  const original = handle.thread.bind(handle);
  ported.thread = async (id, opts) => {
    const snap = await original(id, opts);
    if (id === task.id) {
      return { message: { ...snap.message, task: { ...snap.message.task, owner: 'board:other' } } };
    }
    return snap;
  };
  assert.equal(await port.claimReady(FILTER), null);
  assert.equal(seen.claim, 0);
});

test('claim() returns only epoch and until: the lease token never leaves the adapter', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const { task } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  const claimed = await port.claim(task.id);
  assert.deepEqual(Object.keys(claimed).sort(), ['epoch', 'until']);
  assert.ok(seen.token);
  assert.ok(!JSON.stringify(claimed).includes(seen.token), 'токен аренды не попадает в ответ claim');
  const picked = await port.claimReady(FILTER).catch(() => null);
  if (picked) assert.ok(!JSON.stringify(picked).includes(seen.token));
});

test('claimReady requires an explicit profileId in the filter', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  for (const bad of [
    { ...FILTER, profileId: undefined },
    { ...FILTER, profileId: '' },
    { ...FILTER, profileId: 7 },
  ]) {
    await assert.rejects(port.claimReady(bad), /trusted claim filter/, JSON.stringify(bad));
  }
  assert.equal(seen.claim, 0);
});

test('claimReady returns labels of the final verified snapshot and reads the card once', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const { task } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  let reads = 0;
  const original = handle.thread.bind(handle);
  ported.thread = async (id, opts) => {
    reads++;
    const snap = await original(id, opts);
    if (id === task.id) {
      // Последний снимок перед claim отличается от выдачи списка: возвращены должны
      // быть именно проверенные метки этого снимка.
      return { message: { ...snap.message,
        labels: { ...snap.message.labels, spec_digest: 'f'.repeat(64) } } };
    }
    return snap;
  };
  const picked = await port.claimReady(FILTER);
  assert.equal(picked.taskId, task.id);
  assert.equal(picked.labels.spec_digest, 'f'.repeat(64), 'метки последнего проверенного снимка');
  assert.equal(seen.claim, 1);
  assert.equal(reads, 1, 'один перечитанный снимок перед SDK claim, без лишнего lookup');
  await port.complete(task.id, picked.epoch, { sha: 'c'.repeat(40) });
});

test('claim() refuses a card that is not ready', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const [head, dependent] = await handle.tasks.createMany('pilot', [
    { key: 'head', text: 'Head', noSync: true, labels: { ...CONTRACT, queue: 'vs1' } },
    { text: 'Dependent', needs: [{ key: 'head' }], noSync: true },
  ], { id: 'claim-not-ready' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  await assert.rejects(port.claim(dependent.id), /not ready for a native claim/);
  const { epoch } = await port.claim(head.id);
  await assert.rejects(port.claim(head.id), /not ready for a native claim/, 'повторный claim захваченной карточки');
  assert.equal(seen.claim, 1, 'SDK claim сделан ровно один раз');
  await port.complete(head.id, epoch, { sha: 'c'.repeat(40) });
});

test('claimReady continues past an individual 409 claim conflict and claims the next ready card', async t => {
  const { handle, ported } = await claimedBoard(t);
  const first = await contractTask(handle, { ...CONTRACT, queue: 'vs1' }, { text: 'raced card' });
  const second = await contractTask(handle, { ...CONTRACT, queue: 'vs1' }, { text: 'claimable card' });
  const realClaim = handle.tasks.claim.bind(handle.tasks);
  const calls = [];
  ported.tasks.claim = async (id, opts) => {
    calls.push(id);
    if (id === first.task.id) {
      const error = new Error('already_claimed');
      error.code = 'already_claimed';
      error.statusCode = 409;
      throw error;
    }
    return realClaim(id, opts);
  };
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  const intents = [];
  const picked = await port.claimReady(FILTER, { onClaimIntent: id => intents.push(id) });
  assert.deepEqual(intents, [first.task.id, undefined, second.task.id]);
  assert.equal(picked.taskId, second.task.id);
  assert.deepEqual(calls, [first.task.id, second.task.id]);
  assert.equal((await port.lookup(first.task.id)).state, 'ready');
  assert.equal((await port.lookup(second.task.id)).state, 'claimed');
});

test('a message resembling a conflict after claim cannot authorize a second SDK write', async t => {
  const { handle, ported } = await claimedBoard(t);
  const first = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const second = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  ported.tasks.claim = async (...args) => {
    await handle.tasks.claim(...args);
    throw new Error('claim_conflict');
  };
  const intents = [];
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  await assert.rejects(port.claimReady(FILTER, { onClaimIntent: id => intents.push(id) }), /claim_conflict/);
  assert.deepEqual(intents, [first.task.id]);
  assert.equal((await port.lookup(first.task.id)).state, 'claimed');
  assert.equal((await port.lookup(second.task.id)).state, 'ready');
});

test('verifyHeld preserves the held capability through transient renew failures but drops definitive loss', async t => {
  const { handle, ported } = await claimedBoard(t);
  const { task } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const realClaim = handle.tasks.claim.bind(handle.tasks);
  let renews = 0;
  let transientFailures = 2;
  let definitiveLoss = false;
  ported.tasks.claim = async (id, opts) => {
    const capability = await realClaim(id, opts);
    return {
      ...capability,
      async renew(lease) {
        renews++;
        if (transientFailures > 0) {
          transientFailures--;
          const error = new Error(transientFailures === 1 ? 'temporary network timeout' : 'HTTP 503');
          if (transientFailures === 0) error.statusCode = 503;
          throw error;
        }
        if (definitiveLoss) {
          const error = new Error('claim_lost');
          error.code = 'claim_lost';
          error.statusCode = 409;
          throw error;
        }
        return capability.renew(lease);
      },
    };
  };
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60, retryBackoffMs: [1, 2, 3] });
  const claimed = await port.claim(task.id);
  // Both injected transient drops are absorbed inside one bounded lease proof:
  // the capability is never deleted for a network-class failure.
  const held = await port.verifyHeld(task.id, claimed.epoch);
  assert.equal(held.epoch, claimed.epoch);
  assert.equal(renews, 3, 'transient failures retried within one bounded proof, capability held');
  definitiveLoss = true;
  await assert.rejects(port.verifyHeld(task.id, claimed.epoch), /claim_lost/);
  await assert.rejects(port.verifyHeld(task.id, claimed.epoch), /no native claim is held/);
});

// --- Astra #15 (P1): policyDigest — часть доверенного допуска очереди ---
test('claimReady with a pinned policyDigest never steals a card of a foreign policy', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const own = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  // Чужой policyDigest слота: карточка не допускается, эффектов нет.
  assert.equal(await port.claimReady({ ...FILTER, policyDigest: 'f'.repeat(64) }), null);
  assert.equal(seen.claim, 0, 'чужая политика — ноль claim-эффектов');
  assert.equal((await port.lookup(own.task.id)).state, 'ready');
  // Совпадающий дайджест допускается и захватывается.
  const picked = await port.claimReady({ ...FILTER, policyDigest: CONTRACT.policy_digest });
  assert.equal(picked.taskId, own.task.id);
  assert.equal(seen.claim, 1);
});

test('claimReady re-reads policy_digest before the claim and skips a rewritten card', async t => {
  const { handle, ported, seen } = await claimedBoard(t);
  const { task } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  // Выдача списка несёт совпадающий дайджест, но перечитанный перед claim
  // снимок — уже чужой: захват недопустим даже при гонке перезаписи.
  const original = handle.thread.bind(handle);
  ported.thread = async (id, opts) => {
    const snap = await original(id, opts);
    if (id === task.id) {
      return { message: { ...snap.message,
        labels: { ...snap.message.labels, policy_digest: 'e'.repeat(64) } } };
    }
    return snap;
  };
  assert.equal(await port.claimReady({ ...FILTER, policyDigest: CONTRACT.policy_digest }), null);
  assert.equal(seen.claim, 0, 'переписанная карточка не захватывается');
  // Гонка исчезла: честный снимок вновь допускается и захватывается этим слотом.
  ported.thread = original;
  assert.equal((await port.claimReady({ ...FILTER, policyDigest: CONTRACT.policy_digest })).taskId, task.id);
  assert.equal(seen.claim, 1);
  // Без закреплённого policyDigest допускается любая валидная карточка (совместимость).
  const plain = await claimedBoard(t);
  const { task: legacyTask } = await contractTask(plain.handle, { ...CONTRACT, queue: 'vs1' });
  const legacyPort = nativeBoardPort(plain.ported, { channel: 'pilot', lease: 60 });
  assert.equal((await legacyPort.claimReady(FILTER)).taskId, legacyTask.id);
});

test('claimReady validates a configured policyDigest as a 64-char lowercase hex digest', async t => {
  const { ported } = await claimedBoard(t);
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  for (const bad of ['', 'not-hex', 'A'.repeat(64), 'b'.repeat(63), 'b'.repeat(65), 42, null]) {
    await assert.rejects(port.claimReady({ ...FILTER, policyDigest: bad }),
      /trusted claim filter/, JSON.stringify(bad));
  }
  // Валидный дайджест не отвергается фильтром (пустая очередь — честный null).
  assert.equal(await port.claimReady({ ...FILTER, policyDigest: 'b'.repeat(64) }), null);
});

// --- Astra #16 (P1): классификаторы definitive/transient отказов Board ---
test('isDefinitiveClaimLoss classifies 409/claim loss definitively and 5xx/network as transient', () => {
  const withStatus = statusCode => Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
  const coded = code => Object.assign(new Error(code), { code });
  // Дефинитивная потеря: 409, claim_lost/epoch_mismatch коды.
  assert.equal(isDefinitiveClaimLoss(withStatus(409)), true);
  assert.equal(isDefinitiveClaimLoss(coded('claim_lost')), true);
  assert.equal(isDefinitiveClaimLoss(coded('epoch_mismatch')), true);
  assert.equal(isDefinitiveClaimLoss(Object.assign(new Error('x'), { code: 'claim_lost', statusCode: 503 })), true);
  // Транзитные: 5xx, таймауты и сетевые обрывы не являются потерей.
  for (const status of [500, 502, 503, 504]) {
    assert.equal(isDefinitiveClaimLoss(withStatus(status)), false, `HTTP ${status}`);
    assert.equal(isTransientBoardError(withStatus(status)), true, `HTTP ${status}`);
  }
  assert.equal(isTransientBoardError(coded('ETIMEDOUT')), true);
  assert.equal(isTransientBoardError(coded('ECONNRESET')), true);
  assert.equal(isTransientBoardError(coded('ECONNREFUSED')), true);
  assert.equal(isTransientBoardError(coded('EAI_AGAIN')), true);
  assert.equal(isTransientBoardError(new TypeError('fetch failed')), true);
  // Ошибки вне сети/5xx не считаются транзитными обновления аренды.
  assert.equal(isTransientBoardError(coded('claim_lost')), false);
  assert.equal(isTransientBoardError(withStatus(409)), false);
  assert.equal(isTransientBoardError(withStatus(404)), false);
  assert.equal(isTransientBoardError(new Error('boom')), false);
});

// --- Review P1: adopt() маркирует потерю владения кодом окончательной потери ---
test('adopt tags lost ownership as definitive claim loss, never as an untransparent plain error', async t => {
  const { handle, ported } = await claimedBoard(t);
  const { task } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const port = nativeBoardPort(ported, { channel: 'pilot', lease: 60 });
  const picked = await port.claimReady(FILTER);
  const token = 'a'.repeat(43);
  // Чужая эпоха: код epoch_mismatch — окончательная потеря, не транзитный сбой.
  const epochLoss = await port.adopt(task.id, { epoch: picked.epoch + 1, token }).catch(error => error);
  assert.equal(epochLoss.message, 'Held epoch no longer owns the card');
  assert.equal(epochLoss.code, 'epoch_mismatch');
  assert.equal(isDefinitiveClaimLoss(epochLoss), true);
  assert.equal(isTransientBoardError(epochLoss), false);
  // Карточка не в claimed (завершена честным путём): код claim_lost.
  await port.complete(task.id, picked.epoch, { sha: 'c'.repeat(40) });
  const stateLoss = await port.adopt(task.id, { epoch: picked.epoch, token }).catch(error => error);
  assert.equal(stateLoss.code, 'claim_lost');
  assert.equal(isDefinitiveClaimLoss(stateLoss), true);
  assert.equal(isTransientBoardError(stateLoss), false);
  // Корректный adopt по-прежнему восстанавливает capability.
  const { task: fresh } = await contractTask(handle, { ...CONTRACT, queue: 'vs1' });
  const claim = await port.claim(fresh.id, {});
  await port.adopt(fresh.id, { epoch: claim.epoch, token });
});

test('worker cannot obtain the native settlement capability, even for its own card', async () => {
  const worker = nativeBoardPort({}, { channel: 'pilot', role: 'worker' });
  await assert.rejects(worker.claim('42'), /role_denied/);
  await assert.rejects(worker.adopt('42', { epoch: 1, token: 'x'.repeat(43) }), /role_denied/);
  await assert.rejects(worker.complete('42', 1, { sha: 'a'.repeat(40) }), /role_denied/);
});

test('enrolled completion writes the verdict first; failed post does not settle; retry keeps the receipt compact', async t => {
  const h = await isolated(t);
  const { task } = await h.tasks.create('pilot', { text: 'fixture', noSync: true });
  const keys = [];
  const traceRun = async args => {
    if (args[2] === 'read') return h.thread(task.id);
    assert.deepEqual(args.slice(0, 4), ['--as', 'arbiter', 'post', task.id]);
    assert.equal(args[args.indexOf('--schema') + 1], 'df.l2_verdict@1');
    assert.equal(args.filter(a => a === '--attach').length, 2);
    keys.push(args[args.indexOf('--idempotency-key') + 1]);
    if (keys.length === 1) throw new Error('disconnected');
    const data = JSON.parse(args[4]);
    return { message: { channel: 'pilot', re: task.id, blocks: [{ schema: 'df.l2_verdict', version: 1, data }],
      attachments: [{ name: 'verdict.json', size: Buffer.byteLength(args[4]) },
        { name: 'l1-tail.txt', size: Buffer.byteLength(JSON.stringify({ ok: true })) }] } };
  };
  const port = nativeBoardPort(h, { channel: 'pilot', traceRun });
  const { epoch } = await port.claim(task.id);
  const receipt = { sha: 'a'.repeat(40), review: { verdict: 'REVIEW_OK' }, checks: { ok: true } };
  await assert.rejects(port.complete(task.id, epoch, { ...receipt, extra: 'x'.repeat(1000) }), /compact/);
  await assert.rejects(port.complete(task.id, epoch, receipt), /disconnected/);
  assert.equal((await port.lookup(task.id)).state, 'claimed');
  await port.complete(task.id, epoch, receipt);
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal((await h.thread(task.id)).message.task.result, JSON.stringify(receipt));
});

test('tail and wait resume after the last delivered opaque cursor, never a task ID', async () => {
  const queries = [];
  const port = nativeBoardPort({
    async *events(query) { queries.push(query); yield { cursor: '2.x' }; throw new Error('reset'); },
    async wait(query) { queries.push(query); return { cursor: '3.y' }; },
  }, { channel: 'pilot' });
  const replay = await Array.fromAsync(port.tailChanges('1.a', { fallbackMs: 1 }));
  assert.deepEqual(replay, [{ cursor: '2.x', event: { cursor: '2.x' } }, { cursor: '2.x', event: null, fallback: true }]);
  assert.equal((await port.waitForChange(replay.at(-1).cursor)).cursor, '3.y');
  assert.deepEqual(queries, [{ channel: 'pilot', after: '1.a' }, { channel: 'pilot', after: '2.x' }]);
  const mock = nativeBoardPort({}, { channel: 'pilot' });
  assert.deepEqual(await mock.waitForChange('3.y', { fallbackMs: 1 }), { cursor: '3.y', event: null, fallback: true });
  await assert.rejects(mock.waitForChange(''), /invalid_board_cursor/);
  await assert.rejects(mock.waitForChange('c', { fallbackMs: 0 }), /invalid_event_deadline/);
});

const turn = () => new Promise(resolve => setImmediate(resolve));
function controlledFeed() {
  const waits = [];
  return { waits, async poll(query, signal) {
    if (query.last === 1) return { events: [], cursor: 'seed' };
    const { promise, resolve, reject } = Promise.withResolvers();
    waits.push({ query, resolve, reject });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    return promise;
  } };
}
test('read cache resumes after disconnect, with bounded reconciliation even on a silent feed', async () => {
  const feed = controlledFeed(); let now = 10, scans = 0;
  const view = eventSnapshots(feed, 'pilot', { now: () => now, maxAgeMs: 5000 });
  const read = () => view.read(async () => ++scans);
  await read(); assert.equal(await read(), 2); assert.equal(await read(), 2);
  feed.waits[0].resolve({ cursor: 'ack', events: [{}] }); await turn();
  assert.equal(await read(), 3); assert.equal(feed.waits[1].query.after, 'ack');
  feed.waits[1].reject(new Error('disconnect')); await turn();
  assert.equal(await read(), 4); assert.equal(feed.waits.length, 2);
  now += 1000; assert.equal(await read(), 5); assert.equal(feed.waits[2].query.after, 'ack');
  now += 5000; assert.equal(await read(), 6); view.reset();
});

test('dispatcher wakes between ticks but launches only after an authoritative ready hint', async () => {
  let ready = false, polls = 0; const launched = [], feed = controlledFeed();
  const d = createDispatcher({ projects: [{ repo_id: 'r', channel: 'pilot' }], resources: () => ({
    availableMemoryBytes: 2 ** 32, cpuCount: 1 }), feedFor: () => feed,
    poll: async () => { ++polls; return ready; }, launch: async p => launched.push(p.repo_id) });
  await d.tick(); await d.tick(); await d.tick(); assert.equal(polls, 2);
  feed.waits[0].resolve({ cursor: 'first', events: [{ text: 'launch me' }] }); await turn();
  assert.deepEqual(launched, []); assert.equal(feed.waits[1].query.after, 'first');
  ready = true; feed.waits[1].resolve({ cursor: 'next', events: [{}] }); await turn();
  await d.drain(); assert.deepEqual(launched, ['r']);
});

test('observer invalidates the right channel on a GET-only event, without using task pagination as a checkpoint', async () => {
  let snapshots = 0; const feed = controlledFeed();
  const observer = createBoardObserver({ boardUrl: 'http://offline', channels: ['c'], fetchImpl: async (url, opts) => {
    assert.equal(opts.method, 'GET'); assert.equal(opts.headers['x-board-can'], 'c=read');
    const u = new URL(url); assert.equal(u.searchParams.get('channel'), 'c');
    if (u.pathname.endsWith('/events')) {
      const query = { ...Object.fromEntries(u.searchParams), last: Number(u.searchParams.get('last')) };
      return Response.json(await feed.poll(query, opts.signal));
    }
    assert.equal(u.pathname, '/api/board/tasks'); ++snapshots; return Response.json({ tasks: [] });
  } });
  await observer.fetchTasks(); await observer.fetchTasks(); await observer.fetchTasks();
  assert.equal(snapshots, 2); assert.equal(feed.waits[0].query.after, 'seed');
  feed.waits[0].resolve({ events: [{}], cursor: 'new' }); await turn();
  await observer.fetchTasks(); assert.equal(snapshots, 3);
  assert.equal(feed.waits[1].query.after, 'new'); observer.close();
});

// --- V14-REC-02A: bounded transient retry of Board read/renew operations ---
// Over the loopback tunnel the Board server closes idle keep-alive sockets;
// one transient drop must not fail a lease proof or a contract read.
function syntheticLeaseBoard(dropError) {
  const until = () => new Date(Date.now() + 600_000).toISOString();
  const root = { id: 'task-1', channel: 'ch',
    labels: { queue: 'x', finish: 'verified' },
    task: { state: 'ready', epoch: 1, owner: 'local:user:t', result: null } };
  const calls = { thread: 0, renew: 0 };
  const drops = { thread: 0, renew: 0 };
  const makeDrop = dropError ?? (() => new Error("the board didn't answer: fetch failed"));
  const handle = {
    async thread() {
      calls.thread++;
      if (drops.thread > 0) { drops.thread--; throw makeDrop(); }
      return { message: root };
    },
    tasks: { async claim() {
      root.task.state = 'claimed';
      root.task.claim = { until: until() };
      return { epoch: 1, until: root.task.claim.until,
        async renew() {
          calls.renew++;
          if (drops.renew > 0) { drops.renew--; throw makeDrop(); }
          return { until: until() };
        } };
    } },
  };
  return { handle, root, calls, drops };
}

const FAST_RETRY = { retryBackoffMs: [1, 2, 3] };

test('verifyHeld recovers after one or two transient keep-alive drops', async () => {
  for (const count of [1, 2]) {
    const { handle, calls, drops } = syntheticLeaseBoard();
    const port = nativeBoardPort(handle, { channel: 'ch', ...FAST_RETRY });
    const claim = await port.claim('task-1', {});
    drops.renew = count;
    const held = await port.verifyHeld('task-1', claim.epoch);
    assert.equal(held.epoch, claim.epoch, `drops=${count}`);
    assert.equal(calls.renew, count + 1, `drops=${count}`);
  }
});

test('verifyHeld applies the deterministic default backoff between bounded attempts', async () => {
  const { handle, drops } = syntheticLeaseBoard();
  const waits = [];
  const port = nativeBoardPort(handle, { channel: 'ch',
    retrySleep: async ms => { waits.push(ms); } });
  const claim = await port.claim('task-1', {});
  drops.renew = 2;
  const held = await port.verifyHeld('task-1', claim.epoch);
  assert.equal(held.epoch, claim.epoch);
  assert.deepEqual(waits, [250, 1000]);
});

test('transient retries are bounded and the held capability survives exhaustion', async () => {
  const { handle, calls, drops } = syntheticLeaseBoard();
  const port = nativeBoardPort(handle, { channel: 'ch', ...FAST_RETRY });
  const claim = await port.claim('task-1', {});
  drops.renew = 10;
  await assert.rejects(port.verifyHeld('task-1', claim.epoch), /fetch failed/);
  assert.equal(calls.renew, 5, 'bounded attempts, no endless retry');
  drops.renew = 0;
  const held = await port.verifyHeld('task-1', claim.epoch);
  assert.equal(held.epoch, claim.epoch, 'capability retained after transient exhaustion');
});

test('lookup, labels and matches recover after transient read drops', async () => {
  const coded = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  const { handle, calls, drops } = syntheticLeaseBoard(coded);
  const port = nativeBoardPort(handle, { channel: 'ch', ...FAST_RETRY });
  const claim = await port.claim('task-1', {});
  drops.thread = 2;
  assert.equal((await port.lookup('task-1')).epoch, claim.epoch);
  drops.thread = 1;
  assert.equal((await port.labels('task-1')).queue, 'x');
  drops.thread = 2;
  const admitted = await port.matches('task-1', { owner: 'local:user:t',
    label: { key: 'queue', value: 'x' }, state: 'claimed' });
  assert.equal(admitted, true);
  assert.equal(calls.thread, 9, 'each read retried exactly its own drops');
});

test('no transient retry on definitive claim loss or client auth errors', async () => {
  const factories = [
    ['claim_lost', () => Object.assign(new Error('claim_lost'), { code: 'claim_lost', statusCode: 409 })],
    ['epoch_mismatch', () => Object.assign(new Error('epoch_mismatch'), { code: 'epoch_mismatch' })],
    ['http409', () => Object.assign(new Error('HTTP 409'), { statusCode: 409 })],
    ['http401', () => Object.assign(new Error('HTTP 401'), { statusCode: 401 })],
    ['http403', () => Object.assign(new Error('HTTP 403'), { statusCode: 403 })],
    ['http400', () => Object.assign(new Error('HTTP 400'), { statusCode: 400 })],
    ['http404', () => Object.assign(new Error('HTTP 404'), { statusCode: 404 })],
  ];
  for (const [name, factory] of factories) {
    const { handle, calls, drops } = syntheticLeaseBoard(factory);
    const port = nativeBoardPort(handle, { channel: 'ch', ...FAST_RETRY });
    const claim = await port.claim('task-1', {});
    drops.renew = 10;
    await assert.rejects(port.verifyHeld('task-1', claim.epoch), undefined, name);
    assert.equal(calls.renew, 1, `${name}: exactly one attempt, zero retries`);
  }
});

test('an invalid transient retry policy fails closed before any Board effect', async () => {
  for (const bad of [{ retryBackoffMs: [-1] }, { retryBackoffMs: [] }, { retryBackoffMs: [1.5] },
    { retryBackoffMs: 'fast' }, { retrySleep: 42 }]) {
    const { handle, calls } = syntheticLeaseBoard();
    const port = nativeBoardPort(handle, { channel: 'ch', ...bad });
    await assert.rejects(port.lookup('task-1'), /invalid_transient_retry_policy/, JSON.stringify(bad));
    assert.equal(calls.thread, 0, 'misconfiguration never reaches the Board');
    assert.equal(calls.renew, 0, 'misconfiguration never reaches the Board');
  }
});

test('boardTransientRetry passes success through and applies the injected backoff in order', async () => {
  const waits = [];
  const sleep = async ms => { waits.push(ms); };
  let calls = 0;
  const value = await boardTransientRetry(async () => {
    calls++;
    if (calls < 3) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    return 'recovered';
  }, { backoffMs: [5, 9, 17], sleep });
  assert.equal(value, 'recovered');
  assert.equal(calls, 3);
  assert.deepEqual(waits, [5, 9], 'one wait before each retry, none after success');
  const clean = await boardTransientRetry(async () => 'first-try', { sleep });
  assert.equal(clean, 'first-try');
  assert.deepEqual(waits, [5, 9], 'a clean attempt never waits');
  const failing = async () => { throw new Error("the board didn't answer: fetch failed"); };
  await assert.rejects(boardTransientRetry(failing, { maxAttempts: 3, backoffMs: [1], sleep }),
    /fetch failed/);
  assert.deepEqual(waits, [5, 9, 1, 1], 'exhaustion waits once per retry, never after the last attempt');
  const definitive = async () => { throw Object.assign(new Error('claim_lost'), { code: 'claim_lost' }) };
  await assert.rejects(boardTransientRetry(definitive, { backoffMs: [1], sleep }), /claim_lost/);
  assert.equal(waits.length, 4, 'definitive loss never waits for a retry');
});

test('guardTask recovers from transient fetch failed while failing closed on pilot_route_revoked', async () => {
  const { handle, drops } = syntheticLeaseBoard();
  const port = nativeBoardPort(handle, {
    channel: 'ch',
    ...FAST_RETRY,
    pilot: {
      project: 'p',
      scope: { channel: 'ch', owner: 'local:user:t', label: { key: 'queue', value: 'x' }, repoId: undefined, profileId: undefined, finish: 'verified' },
      assertOpen: async () => {},
    },
  });
  const claim = await port.claim('task-1', {});
  drops.thread = 3;
  await port.guardTask('task-1', claim.epoch);
  await assert.rejects(port.guardTask('task-1', claim.epoch + 1), /pilot_route_revoked/);
});

for (const action of ['block', 'complete']) {
  test('lost ' + action + ' acknowledgement is recovered with an exact read, never a write retry', async t => {
    const handle = await isolated(t);
    const { task } = await handle.tasks.create('pilot', { text: 'Acknowledgement', noSync: true });
    let writes = 0, reads = 0;
    const sleeps = [];
    const port = nativeBoardPort({ ...handle,
      async thread(...args) {
        if (writes && ++reads === 1) throw Object.assign(Error('busy'), { code: 'SQLITE_BUSY_SNAPSHOT' });
        return handle.thread(...args);
      },
      tasks: { ...handle.tasks, async claim(...args) {
        const claim = await handle.tasks.claim(...args);
        return { epoch: claim.epoch, async [action](...args) {
          writes++;
          await claim[action](...args);
          throw Object.assign(Error('lost response'), { code: 'ECONNRESET' });
        } };
      } },
    }, { channel: 'pilot', retrySleep: ms => sleeps.push(ms) });
    const { epoch } = await port.claim(task.id);
    const arg = action === 'block' ? 'Operator input' : { sha: 'a'.repeat(40) };
    await port[action](task.id, epoch, arg);
    assert.deepEqual(sleeps, [250]);
    assert.equal(reads, 2);
    await assert.rejects(port[action](task.id, epoch, arg), /No native Board claim/);
    assert.equal(writes, 1);
  });
}

test('settlement refuses divergent evidence, errors without transient proof and unobservable results', async () => {
  for (const action of ['block', 'complete']) {
    for (const variant of ['epoch', 'claim', 'state', 'channel', 'deleted', 'data', 'missing', 'conflict', 'denied', 'unavailable']) {
      const failure = Object.assign(Error('write failed'), { status: { conflict: 409, denied: 403 }[variant] ?? 503 });
      let writes = 0, reads = 0;
      const claim = { epoch: 3, async [action]() { writes++; throw failure; } };
      const port = nativeBoardPort({ tasks: { claim: async () => claim }, async thread() {
        const task = { state: writes ? (action === 'block' ? 'blocked' : 'completed') : 'ready', epoch: 3,
          claim: null, result: '{"n":1}', blocked: { kind: 'needs_input', reason: 'exact' } };
        const message = { channel: 'pilot', id: '1', task };
        if (writes) {
          reads++;
          if (variant === 'unavailable') throw Object.assign(Error('locked'), { code: 'SQLITE_LOCKED' });
          if (variant === 'epoch') task.epoch++;
          if (variant === 'claim') task.claim = {};
          if (variant === 'state') task.state = 'claimed';
          if (variant === 'channel') message.channel = 'other';
          if (variant === 'deleted') message.deleted = true;
          if (variant === 'data') { task.result = '{ "n":1}'; task.blocked.reason += ': another'; }
          if (variant === 'missing') { delete task.result; delete task.blocked.kind; }
        }
        return { message };
      } }, { channel: 'pilot', retrySleep: () => {} });
      await port.claim('1');
      await assert.rejects(port[action]('1', 3, action === 'block' ? 'exact' : { n: 1 }), err => err === failure);
      assert.equal(reads, ['conflict', 'denied'].includes(variant) ? 0 : variant === 'unavailable' ? 5 : 1, variant);
      assert.equal(writes, 1);
    }
  }
});
