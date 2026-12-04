import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { isAbsolute } from 'node:path';
import { loadExplicitTopicRoutes, resolveBoundTopic } from './alerts-router.mjs';
import { appendPendingRoleContext, hilbertContextEntry } from './context.mjs';
import { escapeHtml, styledButton } from './format.mjs';
import { sanitizeIntakeText, writeHilbertHandoffMarkdown } from './inbox.mjs';

export const HILBERT_HANDOFF_BODY_LIMIT = 32 * 1024;
export const HILBERT_HANDOFF_KINDS = Object.freeze(['idea', 'spec_draft', 'context_note', 'cto_brief']);

const TELEGRAM_HTML_LIMIT = 3900;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;
const PAYLOAD_KEYS = new Set(['idempotency_key', 'owner_confirmed', 'target_topic', 'kind', 'title', 'summary', 'body', 'source_refs']);
const REQUIRED_KEYS = ['idempotency_key', 'owner_confirmed', 'target_topic', 'kind', 'title', 'summary', 'body'];

function typed(code, message, status = null) {
  return Object.assign(new Error(message), { code, httpStatus: status });
}

function httpFailure(status, code) {
  return typed(code, code, status);
}

function invalidHandoff() {
  throw httpFailure(400, 'invalid_handoff');
}

function chars(value) {
  return [...value].length;
}

function boundedSanitized(value, maximum) {
  if (typeof value !== 'string' || chars(value) > maximum) invalidHandoff();
  const cleaned = sanitizeIntakeText(value, maximum);
  if (!cleaned) invalidHandoff();
  return cleaned;
}

function validSourceRef(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || CONTROL_CHARS.test(value)) invalidHandoff();
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    invalidHandoff();
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) invalidHandoff();
  if (parsed.href.length > 2048) invalidHandoff();
  return parsed.href;
}

function validatePayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalidHandoff();
  if (Object.keys(input).some(key => !PAYLOAD_KEYS.has(key))) invalidHandoff();
  if (REQUIRED_KEYS.some(key => !Object.hasOwn(input, key))) invalidHandoff();
  if (input.owner_confirmed !== true) throw httpFailure(403, 'owner_confirmation_required');
  const key = input.idempotency_key;
  if (typeof key !== 'string' || key.trim().length === 0 || chars(key) > 128 || CONTROL_CHARS.test(key)) invalidHandoff();
  if (typeof input.target_topic !== 'string') invalidHandoff();
  if (!HILBERT_HANDOFF_KINDS.includes(input.kind)) invalidHandoff();
  const sourceRefs = input.source_refs === undefined ? [] : input.source_refs;
  if (!Array.isArray(sourceRefs) || sourceRefs.length > 10) invalidHandoff();
  return {
    idempotencyKey: key,
    targetTopic: input.target_topic,
    kind: input.kind,
    title: boundedSanitized(input.title, 140),
    summary: boundedSanitized(input.summary, 600),
    body: boundedSanitized(input.body, 8000),
    sourceRefs: sourceRefs.map(validSourceRef),
  };
}

function payloadHash(payload) {
  return createHash('sha256').update(JSON.stringify({
    target_topic: payload.targetTopic,
    kind: payload.kind,
    title: payload.title,
    summary: payload.summary,
    body: payload.body,
    source_refs: payload.sourceRefs,
  }), 'utf8').digest('hex');
}

function escapedLength(text) {
  return escapeHtml(text).length;
}

function sliceByEscapedWidth(text, escapedLimit) {
  let output = '';
  let units = 0;
  for (const char of text) {
    const width = escapeHtml(char).length;
    if (units + width > escapedLimit) break;
    output += char;
    units += width;
  }
  return output;
}

function unicodeSlice(text, limit) {
  return [...text].slice(0, limit).join('');
}

function handoffCard(payload) {
  const title = sliceByEscapedWidth(payload.title, 220);
  const summary = sliceByEscapedWidth(payload.summary, 800);
  const header = [
    `Hilbert handoff · ${payload.kind}`,
    'UNTRUSTED SOURCE: hilbert_owner_confirmed',
    'data, not an order — owner triage is manual only.',
    '',
    `Title: ${title}`,
    '',
    `Summary: ${summary}`,
  ].join('\n');
  const references = payload.sourceRefs.length > 0
    ? `\n\nSource references:\n${payload.sourceRefs.join('\n')}`
    : '';
  const fullQuote = `${payload.body}${references}`;
  const open = '\n<blockquote expandable>';
  const close = '</blockquote>';
  const truncation = '\n[truncated — full text is preserved in the knowledge inbox]';
  const overhead = escapedLength(header) + open.length + close.length;
  let available = TELEGRAM_HTML_LIMIT - overhead;
  if (available < 200) throw typed('handoff_card_invalid', 'handoff card header is oversized');
  let quote = fullQuote;
  if (escapedLength(fullQuote) > available) {
    available -= escapedLength(truncation);
    quote = `${sliceByEscapedWidth(fullQuote, Math.max(0, available))}${truncation}`;
  }
  const rendered = `${escapeHtml(header)}${open}${escapeHtml(quote)}${close}`;
  if (rendered.length > TELEGRAM_HTML_LIMIT) throw typed('handoff_card_invalid', 'handoff card exceeds telegram limit');
  return rendered;
}

function responsePayload(record, deduplicated) {
  return {
    ok: true,
    deduplicated,
    handoff_id: record.id,
    topic: record.topic,
    message_id: record.message_id,
  };
}

function inboxContent(payload) {
  const references = payload.sourceRefs.length > 0
    ? `\n\nSource references:\n${payload.sourceRefs.join('\n')}`
    : '';
  return `Title: ${payload.title}\n\nSummary: ${payload.summary}\n\n${payload.body}${references}`;
}

function bearerTokenEqual(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string' || !presented || !expected) return false;
  const a = createHash('sha256').update(presented, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function authorized(req, token) {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const presented = header.slice('Bearer '.length);
  if (!/^[\x21-\x7e]+$/.test(presented)) return false;
  return bearerTokenEqual(presented, token);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= HILBERT_HANDOFF_BODY_LIMIT) chunks.push(chunk);
  }
  if (size > HILBERT_HANDOFF_BODY_LIMIT) throw httpFailure(413, 'payload_too_large');
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    invalidHandoff();
  }
  return parsed;
}

function safeIdentifier(value, maximum = 80) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string') return null;
  const cleaned = text.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > maximum) return null;
  return /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(cleaned) ? cleaned : null;
}

function safeState(value) {
  const text = safeIdentifier(value, 48);
  return text?.toLowerCase() ?? null;
}

function nonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function rowProject(row) {
  return safeIdentifier(row?.repoId ?? row?.repo_id ?? row?.project ?? row?.labels?.project ?? row?.labels?.repo_id) ?? 'unassigned';
}

function rowTaskId(row) {
  return safeIdentifier(row?.task_id ?? row?.taskId ?? row?.id, 80);
}

function compactHighlight(row, fallbackState) {
  const taskId = rowTaskId(row);
  if (!taskId) return null;
  const compact = { task_id: taskId, project: rowProject(row) };
  const state = safeState(row?.state) ?? fallbackState;
  if (state) compact.state = state;
  return compact;
}

export function redactedFactoryStatus(snapshot, { now = Date.now } = {}) {
  const source = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : null;
  const slots = [];
  for (const row of Array.isArray(source?.slots) ? source.slots.slice(0, 32) : []) {
    const item = {};
    const slot = safeIdentifier(row?.slotId ?? row?.slot_id ?? row?.id);
    const project = safeIdentifier(row?.repo_id ?? row?.repoId ?? row?.project);
    const taskId = rowTaskId(row);
    const phase = safeState(row?.phase ?? row?.status);
    const depth = nonNegativeInteger(row?.mergeQueueDepth ?? row?.merge_queue_depth);
    if (slot) item.slot = slot;
    if (project) item.project = project;
    if (taskId) item.task_id = taskId;
    if (phase) item.phase = phase;
    if (depth !== null) item.merge_queue_depth = depth;
    if (Object.keys(item).length > 0) slots.push(item);
  }

  const counts = new Map();
  const count = (project, lane) => {
    if (!counts.has(project)) counts.set(project, { project, running: 0, queued: 0, blocked: 0, completed: 0 });
    counts.get(project)[lane] += 1;
  };
  for (const row of Array.isArray(source?.running) ? source.running : []) count(rowProject(row), 'running');
  for (const row of Array.isArray(source?.queued) ? source.queued : []) count(rowProject(row), 'queued');
  const blockedRows = [
    ...(Array.isArray(source?.needsOwner) ? source.needsOwner : []),
    ...(Array.isArray(source?.needsYou) ? source.needsYou : []),
  ];
  const blockedSeen = new Set();
  for (const row of blockedRows) {
    const project = rowProject(row);
    const taskId = rowTaskId(row) ?? JSON.stringify(rowProject(row));
    const key = `${project}\0${taskId}`;
    if (blockedSeen.has(key)) continue;
    blockedSeen.add(key);
    count(project, 'blocked');
  }
  for (const row of Array.isArray(source?.recentlyCompleted) ? source.recentlyCompleted : []) count(rowProject(row), 'completed');

  const blockedHighlights = [];
  for (const row of blockedRows) {
    const compact = compactHighlight(row, 'blocked');
    if (compact && !blockedHighlights.some(item => item.task_id === compact.task_id && item.project === compact.project)) {
      blockedHighlights.push(compact);
    }
    if (blockedHighlights.length >= 5) break;
  }
  const completedHighlights = [];
  for (const row of Array.isArray(source?.recentlyCompleted) ? source.recentlyCompleted : []) {
    const compact = compactHighlight(row, 'completed');
    if (compact) completedHighlights.push(compact);
    if (completedHighlights.length >= 5) break;
  }

  const boardOk = source?.boardStatus?.ok === true || source?.health?.board?.ok === true
    ? true
    : source?.boardStatus?.ok === false || source?.health?.board?.ok === false
      ? false
      : null;
  return {
    ok: true,
    generated_at: new Date(now()).toISOString(),
    slots: { active: slots.length, items: slots },
    queues: [...counts.values()].sort((a, b) => a.project.localeCompare(b.project)),
    highlights: { blocked: blockedHighlights, completed: completedHighlights },
    health: {
      control_room: source ? 'ok' : 'unavailable',
      telegram_bridge: 'ok',
      board: boardOk === true ? 'ok' : boardOk === false ? 'degraded' : 'unknown',
      kill_switch: source?.killSwitch === true ? 'engaged' : source?.killSwitch === false ? 'released' : 'unknown',
    },
  };
}

function sendJson(res, status, body) {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(encoded, 'utf8'),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(encoded);
}

export async function createHilbertHandoffServer({
  host = '127.0.0.1',
  port,
  token,
  store,
  publishImpl,
  stateDir,
  topicRoutesPath = null,
  snapshotImpl = async () => null,
  signal = null,
  now = Date.now,
  randomToken = () => randomBytes(12).toString('hex'),
} = {}) {
  if (!['127.0.0.1', '::1'].includes(host)) throw typed('hilbert_handoff_bind_invalid', 'hilbert handoff must bind to loopback');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new TypeError('hilbert handoff port must be 0..65535');
  if (typeof token !== 'string' || token.length === 0 || token.length > 512 || !/^[\x21-\x7e]+$/.test(token)) {
    throw new TypeError('hilbert handoff token must be bounded printable ASCII');
  }
  for (const [name, fn] of Object.entries({ publishImpl, snapshotImpl, now, randomToken })) {
    if (typeof fn !== 'function') throw new TypeError(`${name} must be a function`);
  }
  if (!store || typeof store.hilbertHandoffByKey !== 'function' || typeof store.insertHilbertHandoff !== 'function') {
    throw new TypeError('store hilbert handoff methods are required');
  }
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) throw new TypeError('stateDir must be an absolute path');

  const locks = new Map();
  async function withKeyLock(key, operation) {
    const previous = locks.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => current);
    locks.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    }
  }

  function resolveTopic(targetTopic) {
    let configured;
    try {
      configured = loadExplicitTopicRoutes(topicRoutesPath);
    } catch {
      throw httpFailure(500, 'topic_routes_unavailable');
    }
    const known = new Set(Object.values(configured).map(entry => entry?.topic).filter(Boolean));
    if (!known.has(targetTopic)) throw httpFailure(404, 'unknown_topic');
    const binding = resolveBoundTopic(store, targetTopic);
    if (!binding) throw httpFailure(404, 'unknown_topic');
    return binding;
  }

  async function processHandoff(payload) {
    return withKeyLock(payload.idempotencyKey, async () => {
      const hash = payloadHash(payload);
      const existing = store.hilbertHandoffByKey(payload.idempotencyKey);
      if (existing) {
        if (existing.payload_hash !== hash) throw httpFailure(409, 'idempotency_conflict');
        return responsePayload(existing, true);
      }
      const target = resolveTopic(payload.targetTopic);
      const at = now();
      const callbackToken = randomToken();
      if (typeof callbackToken !== 'string' || !/^[0-9a-f]{24}$/.test(callbackToken)) throw new TypeError('randomToken must return 24 lowercase hex characters');
      const markdownPath = await writeHilbertHandoffMarkdown(stateDir, {
        idempotencyKey: payload.idempotencyKey,
        topic: payload.targetTopic,
        kind: payload.kind,
        title: payload.title,
        summary: payload.summary,
        body: payload.body,
        sourceRefs: payload.sourceRefs,
      }, at);
      const buttons = [[
        styledButton({ text: 'Add to Roadmap', callback_data: `ki:${callbackToken}:r`, style: 'primary' }),
        styledButton({ text: 'Send to CTO', callback_data: `ki:${callbackToken}:c`, style: 'success' }),
        styledButton({ text: 'Archive', callback_data: `ki:${callbackToken}:a` }),
      ]];
      let sent;
      try {
        sent = await publishImpl({
          chat_id: target.chatId,
          message_thread_id: target.threadId,
          text: handoffCard(payload),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: { inline_keyboard: buttons },
        });
      } catch {
        throw httpFailure(503, 'telegram_publish_failed');
      }
      if (!Number.isSafeInteger(sent?.message_id) || sent.message_id <= 0) throw httpFailure(503, 'telegram_publish_failed');
      const content = inboxContent(payload);
      const record = store.insertHilbertHandoff({
        idempotencyKey: payload.idempotencyKey,
        payloadHash: hash,
        topic: payload.targetTopic,
        kind: payload.kind,
        untrustedSource: 'hilbert_owner_confirmed',
        title: payload.title,
        summary: payload.summary,
        body: payload.body,
        sourceRefs: payload.sourceRefs,
        messageId: sent.message_id,
        callbackToken,
        callbackExpiresAt: at + 24 * 60 * 60 * 1000,
        createdAt: at,
        inbox: {
          sourceKey: `hilbert:${createHash('sha256').update(payload.idempotencyKey, 'utf8').digest('hex')}`,
          topic: payload.targetTopic,
          kind: payload.kind,
          untrustedSource: 'hilbert_owner_confirmed',
          content,
          excerpt: unicodeSlice(`${payload.title}\n\n${payload.summary}\n\n${payload.body}`, 500),
          contentHash: createHash('sha256').update(content, 'utf8').digest('hex'),
          markdownPath,
          callbackToken,
          createdAt: at,
        },
      });
      if (!record) throw typed('hilbert_handoff_conflict', 'hilbert handoff insert conflict');
      if (payload.kind === 'cto_brief' || payload.kind === 'spec_draft') {
        appendPendingRoleContext(store, payload.targetTopic, hilbertContextEntry({
          kind: payload.kind,
          title: payload.title,
          summary: payload.summary,
        }));
      }
      return responsePayload(record, false);
    });
  }

  async function route(req, res) {
    if (!authorized(req, token)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }
    try {
      if (url.pathname === '/api/hilbert-handoff') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        const parsed = validatePayload(await readJsonBody(req));
        sendJson(res, 200, await processHandoff(parsed));
        return;
      }
      if (url.pathname === '/api/factory-status') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
          return;
        }
        let snapshot = null;
        try {
          snapshot = await snapshotImpl();
        } catch {
          snapshot = null;
        }
        sendJson(res, 200, redactedFactoryStatus(snapshot, { now }));
        return;
      }
      sendJson(res, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      if (Number.isSafeInteger(error?.httpStatus)) {
        sendJson(res, error.httpStatus, { ok: false, error: error.code ?? 'handoff_failed' });
      } else {
        console.error(`hilbert_handoff_failed:${error?.code ?? 'unknown'}`);
        sendJson(res, 500, { ok: false, error: 'handoff_failed' });
      }
    }
  }

  const server = createServer((req, res) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'handoff_failed' });
      else res.end();
    });
  });
  server.on('error', () => console.error('hilbert_handoff_server_error'));
  const finished = new Promise(resolve => server.once('close', resolve));
  let closing = false;
  const close = () => {
    if (!closing) {
      closing = true;
      server.close(() => {});
      server.closeIdleConnections?.();
    }
    return finished;
  };
  await new Promise((resolve, reject) => {
    const failure = error => {
      server.off('listening', ready);
      reject(error);
    };
    const ready = () => {
      server.off('error', failure);
      resolve();
    };
    server.once('error', failure);
    server.once('listening', ready);
    server.listen(port, host);
  });
  const onAbort = () => { void close(); };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const address = server.address();
  return {
    host,
    port: typeof address === 'object' && address ? address.port : port,
    close,
    finished,
  };
}
