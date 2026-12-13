import { object } from './config.mjs';
import { digest } from './state.mjs';
import { utc } from './html-cards.mjs';

const methods = { answers: 'owner-answer-port', intake: 'intake', cutover: 'cutover' };
const DAY = 86_400_000;
export const array = x => Array.isArray(x) ? x : [];
export const token = x => typeof x === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,127}$/.test(x);
export const sha = x => typeof x === 'string' && /^[a-f0-9]{40}$/.test(x);
export const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
export const ops = s => s?.telegramOps?.version === 2 ? s.telegramOps : {};

export function enabled({ config, now }, snap, operation) {
  const age = now() - Date.parse(snap?.ts);
  return age >= -5000 && age <= 45_000 && snap?.boardStatus?.ok === true && snap.killSwitch === false
    && !!config.portToken && config.writes.includes(operation)
    && ops(snap).capabilities?.[operation] === true
    && (!['answers', 'defaults'].includes(operation) || snap.ownerWriteEnabled === true);
}

async function json(url, options, signal, limit) {
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch(url, { ...options, redirect: 'error', cache: 'no-store',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Object.assign(new Error('port unavailable'), { status: response.status });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('port response too large');
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!object(value)) throw new Error('invalid port envelope');
  return value;
}

export function createPorts({ config, signal, log, now }) {
  const url = path => new URL('/api/' + path, config.DF_CONTROL_ROOM_URL);
  const headers = { authorization: `Bearer ${config.portToken}` };
  return {
    async snapshot() {
      try {
        const s = await json(url('snapshot'), { headers: { 'x-control-room-view': 'telegram-ops' } }, signal, 16 * 1024 * 1024);
        const age = now() - Date.parse(s.ts);
        if (s.boardStatus?.ok === true && age >= -5000 && age <= 45_000) return s;
      } catch { /* One degraded view covers malformed, stale and offline snapshots. */ }
      log('snapshot_unavailable');
      return null;
    },
    async transcribe(bytes) {
      const form = new FormData();
      form.set('file', new Blob([bytes], { type: 'audio/ogg' }), 'memo.ogg');
      form.set('model', config.asrModel);
      form.set('response_format', 'json');
      const auth = config.asrToken ? { authorization: `Bearer ${config.asrToken}` } : {};
      const result = await json(config.TELEGRAM_ASR_URL, { method: 'POST', headers: auth, body: form }, signal, 64 * 1024);
      return result.text;
    },
    async post(intent) {
      const target = methods[intent.operation];
      if (!target || !config.portToken) throw new Error('missing port');
      return json(url('telegram/' + target), { method: 'POST', body: JSON.stringify(intent.request),
        headers: { ...headers, 'content-type': 'application/json', 'idempotency-key': intent.request.idempotencyKey } },
      signal, 32 * 1024);
    },
    async read(key) {
      if (!hash(key) || !config.portToken) throw new Error('receipt unavailable');
      return json(url('telegram/receipts/' + key), { headers }, signal, 32 * 1024);
    },
  };
}

// A manual click claims the nonce before any I/O. A crash before the POST can
// resume validation. After the boundary only the durable read side is legal.
export function claim(ctx, card, operation, payload, label, actor = 'owner') {
  if (card.intent) return false;
  const payloadDigest = digest({ operation, actor, payload });
  const idempotencyKey = digest({ key: card.key, payloadDigest });
  const request = { schema: 'darkfactory.ops.request.v1', idempotencyKey, payloadDigest,
    operation, actor, requestedAt: ctx.now(), payload };
  card.intent = { operation, label, request, status: 'queued' };
  card.nonce = null;
  delete card.binding;
  ctx.state.save(card);
  return true;
}

export const waiting = card => ['queued', 'unknown', 'pending', 'awaiting_signature'].includes(card.intent?.status);

// Only the POST can prove a pre-processing refusal. A 404 on the receipt GET
// says nothing about whether the server has accepted the original request.
function refused(error) {
  const cause = error?.cause ?? error;
  const status = error?.status;
  if (status >= 400 && status < 500) return ![408, 409, 425, 429].includes(status);
  // Node can report one connect error for each address of the same host.
  const attempts = cause instanceof AggregateError ? cause.errors : [cause];
  return attempts.length > 0 && attempts.every(e => e?.code === 'ECONNREFUSED' && e.syscall === 'connect');
}

export async function reconcile(ctx, card, allowed) {
  const i = card.intent;
  if (!waiting(card) || ctx.signal?.aborted) return;
  const req = i.request;
  // Cutover has no payload expiry. Bound readback locally without changing
  // the plan, the request digest or any server-side decision.
  const deadline = Math.min(req.requestedAt + DAY, req.payload.expiresAt ?? Infinity,
    card.decision?.bound.expiresAt ?? Infinity, card.expiresAt ?? Infinity);
  if (i.status === 'queued') {
    if (allowed === undefined && ctx.now() < deadline) return;
    if (!allowed || ctx.now() >= deadline) {
      i.status = 'stale';
      ctx.state.save(card);
      return;
    }
    i.status = 'unknown';
    ctx.state.save(card);
    try { await ctx.ports.post(i); } catch (error) {
      if (refused(error)) {
        i.status = 'stale';
        ctx.state.save(card);
        ctx.log('write_refused');
        return;
      }
      ctx.log('write_needs_readback');
    }
  }
  // Check expiry before backoff and token checks, including on restart.
  if (i.status === 'unknown' && ctx.now() >= deadline) {
    i.status = 'unconfirmed';
    delete i.nextCheck;
    ctx.state.save(card);
    ctx.log('receipt_unconfirmed');
    return;
  }
  if (i.nextCheck > ctx.now() || !ctx.config.portToken) return;
  try {
    const r = await ctx.ports.read(req.idempotencyKey);
    if (r.schema !== 'darkfactory.ops.receipt.v1' || r.idempotencyKey !== req.idempotencyKey
        || r.payloadDigest !== req.payloadDigest || r.actor !== req.actor || !token(r.ref)
        || !['applied', 'rejected', 'conflict', 'pending', 'awaiting_signature'].includes(r.status)) {
      throw new Error('unbound readback');
    }
    if (i.status !== r.status || i.ref !== r.ref) {
      i.status = r.status;
      i.ref = r.ref;
      i.confirmedAt = ctx.now();
    }
  } catch { ctx.log('receipt_unavailable'); }
  i.nextCheck = ctx.now() + 30_000;
  ctx.state.save(card);
}

export function intentStatus({ intent: i }) {
  const actor = i.request.actor === 'owner_twin' ? 'owner_twin · D-108' : 'Владелец';
  const status = {
    applied: '✅ Подтверждено', pending: '⏳ На проверке', awaiting_signature: '🔐 Нужна отдельная подпись',
    unconfirmed: '⌛ Не подтверждено · см. журнал порта',
    queued: '⏳ Жду проверки', unknown: '🟠 Сверяю квитанцию', rejected: '🛑 Отклонено',
    conflict: '🛑 Другой ответ принят · ваш выбор отклонён', stale: '🛑 Условия изменились',
  }[i.status];
  const title = i.operation === 'cutover' && i.status === 'applied'
    ? '📨 Запрос принят шлюзом · нужна подпись' : `${status} · ${i.label}`;
  return `${title}\n${actor} · ${utc(i.request.requestedAt)}${i.ref ? ' · ' + i.ref : ''}`;
}
