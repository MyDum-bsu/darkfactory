import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { redact } from '../../control-room/attempt-artifacts.mjs';
import { escapeHtml, renderChunks } from '../format.mjs';
import { notificationKeyFor } from './needs-you-store.mjs';

const POLL_MS = 15000;
const SNAPSHOT_FRESH_MS = 60000;
const CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_WRITE_BYTES = 16 * 1024;
const RENDER_TARGET = 3400;
const SAFE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const BIDI_OR_MARKS = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;
const HAS_BIDI_OR_MARKS = /[\u202a-\u202e\u2066-\u2069\u200e\u200f]/;

function typed(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function stringValue(value) {
  return typeof value === 'string' ? value : '';
}

function escapedLength(text) {
  let length = 0;
  for (const char of stringValue(text)) length += escapeHtml(char).length;
  return length;
}

function escapedBudget(text, max) {
  const source = stringValue(text);
  if (!Number.isSafeInteger(max) || max < 1) return '';
  if (escapedLength(source) <= max) return source;
  const budget = Math.max(0, max - 1);
  let used = 0;
  let out = '';
  for (const char of source) {
    const cost = escapeHtml(char).length;
    if (used + cost > budget) break;
    out += char;
    used += cost;
  }
  return `${out}…`;
}

function boundedSignal(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function validBaseUrl(value) {
  let parsed;
  try { parsed = new URL(value); } catch { throw typed('control_room_url_invalid'); }
  const loopbackHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  if ((parsed.protocol !== 'https:' && !loopbackHttp) || parsed.username || parsed.password
      || parsed.pathname !== '/' || parsed.search || parsed.hash) throw typed('control_room_url_invalid');
  return parsed.href;
}

export function sanitizeFactory(redaction) {
  return function safeText(value, cap = 8192) {
    let text = String(value ?? '');
    if (redaction) text = text.split(redaction).join('[REDACTED]');
    text = text.replace(/\b\d{5,16}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED]');
    text = redact(text, cap + 1024) ?? '';
    return text
      .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[redacted-email]')
      .replace(/[a-z0-9._%+-]+%40[a-z0-9.-]+\.[a-z]{2,}/gi, '[redacted-email]')
      .replace(/\/(?:home|users)\/[\w.-]+/gi, '[redacted-home]')
      .replace(BIDI_OR_MARKS, '')
      .replace(/[\u0000-\u0008\u000b-\u000d\u000e-\u001f\u007f\u0080-\u009f]/g, '')
      .slice(0, cap);
  };
}

function exactOption(option, safeText) {
  return typeof option === 'string' && option.trim().length > 0 && option.trim().toLowerCase() !== 'reply custom' && option.length <= 256
    && !/[\u0000-\u001f\u007f-\u009f]/.test(option)
    && !HAS_BIDI_OR_MARKS.test(option)
    && safeText(option, option.length) === option;
}

function severityBadge(value) {
  const severity = stringValue(value).trim().toLowerCase();
  if (severity === 'critical') return '[CRITICAL]';
  if (severity === 'warning') return '[WARNING]';
  if (severity === 'info') return '[INFO]';
  return '[NOTICE]';
}

function buttonStyle(option, recommended) {
  if (/^\s*(cancel|reject|decline|delete|push|paid)\b/i.test(option)) return 'danger';
  if (/^\s*(approve|merge)\b/i.test(option)) return 'success';
  if (recommended === option || /\(recommended\)\s*$/i.test(option)) return 'primary';
  return undefined;
}

function validTaskId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function validItemId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 192
    && !/[\u0000-\u001f\u007f]/.test(value);
}

function validateSnapshot(input, nowMs) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw typed('control_room_malformed');
  const rawTs = input.ts;
  if (typeof rawTs !== 'number' && typeof rawTs !== 'string') throw typed('control_room_malformed');
  const ts = typeof rawTs === 'number' ? rawTs : Date.parse(rawTs);
  if (!Number.isFinite(ts)) throw typed('control_room_malformed');
  const age = nowMs - ts;
  if (age < 0 || age > SNAPSHOT_FRESH_MS) throw typed('control_room_stale');
  if (!input.boardStatus || typeof input.boardStatus !== 'object' || Array.isArray(input.boardStatus)) throw typed('control_room_malformed');
  if (typeof input.ownerWriteEnabled !== 'boolean') throw typed('control_room_malformed');
  if (!Array.isArray(input.needsYou) || !Number.isSafeInteger(input.needsYouCount) || input.needsYouCount !== input.needsYou.length) {
    throw typed('control_room_malformed');
  }
  const seen = new Set();
  for (const row of input.needsYou) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validItemId(row.id) || seen.has(row.id)) {
      throw typed('control_room_malformed');
    }
    seen.add(row.id);
  }
  return {
    rows: input.needsYou,
    boardOk: input.boardStatus.ok === true,
    ownerWriteEnabled: input.ownerWriteEnabled,
  };
}

export function createNeedsYouSync({
  store,
  baseUrl,
  ownerWriteToken,
  ownerId,
  questionsOnly = false,
  fetchImpl = fetch,
  now = Date.now,
  sleep = (ms, signal) => delay(ms, undefined, { signal }),
}) {
  if (!store?.needsYou) throw new TypeError('store with needs-you state is required');
  if (!positiveInteger(ownerId)) throw new TypeError('ownerId must be a positive integer');
  if (typeof fetchImpl !== 'function' || typeof now !== 'function' || typeof sleep !== 'function') {
    throw new TypeError('fetchImpl, now and sleep must be functions');
  }
  const origin = validBaseUrl(baseUrl);
  if (ownerWriteToken !== undefined && ownerWriteToken !== null
      && (typeof ownerWriteToken !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(ownerWriteToken))) {
    throw new TypeError('ownerWriteToken must be nonempty header-safe ASCII');
  }
  const writeToken = typeof ownerWriteToken === 'string' ? ownerWriteToken : null;
  const safeText = sanitizeFactory(writeToken);
  const cards = store.needsYou;
  cards.configureOrigin(origin);

  async function fetchSnapshot(signal) {
    let response;
    try {
      response = await fetchImpl(new URL('/api/snapshot', origin), {
        method: 'GET',
        redirect: 'error',
        signal: boundedSignal(signal, 10000),
      });
    } catch {
      throw typed('control_room_unavailable');
    }
    if (Number(response?.status) !== 200) throw typed('control_room_unavailable');
    let body;
    try { body = await response.json(); } catch { throw typed('control_room_malformed'); }
    return validateSnapshot(body, now());
  }

  function detailBlocks(row) {
    const sections = [];
    let used = 0;
    for (const [label, rawValue] of [
      ['Evidence', row.evidence],
      ['Diff', row.diff],
      ['Logs', row.logs],
    ]) {
      if (typeof rawValue !== 'string') continue;
      const heading = `${label}\n`;
      const remaining = 1750 - used - escapeHtml(heading).length - 2;
      if (remaining <= 1) break;
      const text = escapedBudget(safeText(rawValue, 2400), remaining);
      if (!text.trim()) continue;
      const section = `${heading}${text}`;
      sections.push(section);
      used += escapeHtml(section).length + 2;
    }
    return sections.join('\n\n');
  }

  function fittedBlocks(row, optionsNotice = '') {
    const badge = severityBadge(row.severity);
    const title = escapedBudget(safeText(stringValue(row.title) || 'Untitled', 900), 350) || 'Untitled';
    const prompt = escapedBudget(safeText(stringValue(row.prompt), 1400), 1000);
    const project = escapedBudget(safeText(stringValue(row.project) || 'global', 200), 120);
    const notice = escapedBudget(stringValue(optionsNotice), 100);
    const headerParts = [badge, title];
    if (prompt) headerParts.push(prompt);
    if (project) headerParts.push(project);
    if (notice) headerParts.push(notice);
    const detail = detailBlocks(row);
    const header = headerParts.join('\n\n') + (detail.trim() ? '\n' : '');
    const blocks = [{ kind: 'text', text: header }];
    if (detail.trim()) blocks.push({ kind: 'details', text: detail });
    try {
      const rendered = renderChunks(blocks);
      if (rendered.length === 1 && rendered[0].length <= RENDER_TARGET) return blocks;
    } catch {}
    return [{ kind: 'text', text: escapedBudget(header, 1600) }];
  }

  function usableOptions(row) {
    if (!Array.isArray(row.options)) return [];
    const seen = new Set();
    const options = [];
    for (const option of row.options) {
      if (!exactOption(option, safeText) || seen.has(option)) continue;
      seen.add(option);
      options.push(option);
    }
    return options.slice(0, 99);
  }

  function writesEligible(row, snapshot) {
    return snapshot.boardOk && snapshot.ownerWriteEnabled && writeToken !== null
      && row.kind === 'question'
      && row.action?.type === 'answer'
      && validTaskId(row.taskId)
      && Array.isArray(row.options)
      && typeof row.action.questionId === 'string'
      && SAFE_TOKEN_RE.test(row.action.questionId);
  }

  function makeToken() {
    return `q:${randomBytes(6).toString('hex')}`;
  }

  function cardSpec(row, snapshot, route) {
    const options = usableOptions(row);
    const totalOptions = Array.isArray(row.options) ? row.options.filter(option => typeof option === 'string').length : 0;
    const optionsNotice = writesEligible(row, snapshot) && totalOptions > options.length
      ? `Options truncated: showing ${options.length} of ${totalOptions}; use Reply custom for another answer.`
      : '';
    const blocks = fittedBlocks(row, optionsNotice);
    const tokenRows = [];
    const buttons = [];
    if (writesEligible(row, snapshot)) {
      const recommended = typeof row.recommendedOption === 'string' && options.includes(row.recommendedOption)
        ? row.recommendedOption : null;
      let currentRow = [];
      options.forEach((option, optionIndex) => {
        const token = makeToken();
        tokenRows.push({ token, optionIndex, expiresAt: now() + CALLBACK_TTL_MS });
        const button = { text: option, callback_data: token };
        const style = buttonStyle(option, recommended);
        if (style) button.style = style;
        currentRow.push(button);
        if (currentRow.length === 2) {
          buttons.push(currentRow);
          currentRow = [];
        }
      });
      if (currentRow.length > 0) buttons.push(currentRow);
      const customToken = makeToken();
      tokenRows.push({ token: customToken, optionIndex: -1, expiresAt: now() + CALLBACK_TTL_MS });
      buttons.push([{ text: 'Reply custom', callback_data: customToken }]);
    }
    return {
      notificationKey: notificationKeyFor(origin, row.id),
      origin,
      itemId: row.id,
      taskId: typeof row.taskId === 'string' ? row.taskId : null,
      questionId: typeof row.action?.questionId === 'string' ? row.action.questionId : null,
      chatId: route.chatId,
      threadId: route.threadId,
      blocks,
      options,
      buttons,
      tokenRows,
      now: now(),
    };
  }

  function insertCard(row, snapshot, route) {
    const key = notificationKeyFor(origin, row.id);
    if (cards.card(key)) return false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return cards.createCard(cardSpec(row, snapshot, route));
      } catch (error) {
        if (attempt === 3 || !String(error?.message ?? '').includes('UNIQUE')) throw error;
      }
    }
    return false;
  }

  function expireInterruptedClaims() {
    for (const card of cards.expireTransitory(now(), origin)) {
      cards.releaseClaim({
        key: card.notification_key,
        token: card.claim_token,
        now: now(),
        receipt: card.claim_type === 'custom'
          ? 'Write did not complete — reply to the same message again to retry.'
          : 'Write did not complete — tap the same option to retry.',
      });
    }
  }

  function reconcile(snapshot) {
    const route = cards.route();
    cards.reconcileStrandedSends();
    expireInterruptedClaims();
    for (const foreign of cards.activeCardsNotForOrigin(origin)) cards.retireForeignOrigin(foreign, now());
    const rows = questionsOnly === true
      ? snapshot.rows.filter(row => row.kind === 'question')
      : snapshot.rows;
    const present = new Set(rows.map(row => row.id));
    if (snapshot.boardOk) {
      for (const card of cards.activeCardsForOrigin(origin)) {
        if (!present.has(card.item_id)) cards.resolveCard(card.notification_key, now());
      }
    }
    if (!route) return;
    for (const row of rows) insertCard(row, snapshot, route);
  }

  async function pollOnce(signal) {
    const snapshot = await fetchSnapshot(signal);
    reconcile(snapshot);
  }

  function diagnosticCode(error) {
    return ['control_room_unavailable', 'control_room_malformed', 'control_room_stale'].includes(error?.code)
      ? error.code : 'needs_you_sync_failed';
  }

  async function run(signal) {
    while (!signal?.aborted) {
      try {
        await pollOnce(signal);
      } catch (error) {
        if (signal?.aborted) break;
        const code = diagnosticCode(error);
        console.error(code);
        if (code === 'needs_you_sync_failed') throw error;
      }
      if (signal?.aborted) break;
      try {
        await sleep(POLL_MS, signal);
      } catch (error) {
        if (signal?.aborted) break;
        throw error;
      }
    }
  }

  function idempotencyKey(itemId) {
    return `tg:${sha256(`${origin}\0${itemId}`)}`;
  }

  async function validateWritableRow(card, choice, signal) {
    const snapshot = await fetchSnapshot(signal);
    if (!snapshot.boardOk || !snapshot.ownerWriteEnabled || writeToken === null) throw typed('control_room_write_unavailable');
    const row = snapshot.rows.find(candidate => candidate.id === card.item_id);
    if (!row || row.kind !== 'question' || row.action?.type !== 'answer') throw typed('needs_you_stale');
    if (!validTaskId(row.taskId) || row.taskId !== card.task_id) throw typed('needs_you_stale');
    if (typeof row.action.questionId !== 'string' || !SAFE_TOKEN_RE.test(row.action.questionId)
        || row.action.questionId !== card.question_id) throw typed('needs_you_stale');
    if (!Array.isArray(row.options)) throw typed('needs_you_stale');
    if (choice !== undefined && (!Array.isArray(row.options) || !row.options.includes(choice))) throw typed('needs_you_stale');
    return row;
  }

  async function postBatch(payload, signal) {
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body, 'utf8') > MAX_WRITE_BYTES) throw typed('answer_too_large');
    let response;
    try {
      response = await fetchImpl(new URL('/api/owner/answer-batch', origin), {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: `Bearer ${writeToken}`,
          'content-type': 'application/json',
        },
        body,
        signal: boundedSignal(signal, 10000),
      });
    } catch {
      throw typed('owner_write_transient');
    }
    const status = Number(response?.status);
    if (status === 429 || status >= 500 || !Number.isSafeInteger(status)) throw typed('owner_write_transient');
    let bodyJson;
    try { bodyJson = await response.json(); } catch { throw typed('owner_write_malformed'); }
    if (status !== 200) {
      if (status >= 400 && status < 500 && bodyJson?.ok === false) {
        return { kind: 'rejected', error: typeof bodyJson.error === 'string' ? bodyJson.error : 'rejected' };
      }
      if (status >= 400 && status < 500) throw typed('owner_write_malformed');
      throw typed('owner_write_transient');
    }
    const results = Array.isArray(bodyJson?.results) ? bodyJson.results : null;
    const itemId = payload.items[0].id;
    if (!results || results.length !== 1 || results[0]?.id !== itemId) throw typed('owner_write_malformed');
    const result = results[0];
    if (bodyJson.ok === true && ['applied', 'duplicate'].includes(result.status)) {
      return { kind: result.status };
    }
    if (result.status === 'rejected') {
      if (bodyJson.ok !== false) throw typed('owner_write_malformed');
      if (result.error === 'action_failed') throw typed('owner_write_transient');
      return { kind: 'rejected', error: typeof result.error === 'string' ? result.error : 'rejected' };
    }
    throw typed('owner_write_malformed');
  }

  function validWritePayload(payload) {
    const item = payload?.items?.[0];
    return Array.isArray(payload?.items) && payload.items.length === 1
      && validItemId(item?.id)
      && validTaskId(item?.taskId)
      && typeof item?.answer === 'string' && item.answer.trim().length > 0
      && (item.choice === undefined || typeof item.choice === 'string')
      && typeof item.idempotencyKey === 'string' && item.idempotencyKey.length > 0 && item.idempotencyKey.length <= 128;
  }

  function payloadFor(card, taskId, answer, choice) {
    const item = {
      id: card.item_id,
      taskId,
      answer,
      ...(choice !== undefined ? { choice } : {}),
      idempotencyKey: idempotencyKey(card.item_id),
    };
    return { items: [item] };
  }

  function payloadHash(payload) {
    return sha256(JSON.stringify(payload));
  }

  async function finishWrite({ card, token, answer, choice, signal }) {
    let outcome;
    try {
      const row = await validateWritableRow(card, choice, signal);
      const payload = payloadFor(card, row.taskId, answer, choice);
      const encoded = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (encoded > MAX_WRITE_BYTES) throw typed('answer_too_large');
      const hash = payloadHash(payload);
      const pinned = cards.pinClaim({
        key: card.notification_key,
        token,
        answerHash: hash,
        now: now(),
      });
      if (pinned?.conflict) {
        if (choice === undefined) {
          cards.releaseClaim({
            key: card.notification_key,
            token,
            now: now(),
            receipt: 'A different reply cannot be retried safely — send the same reply again or review in Herdr.',
          });
        } else {
          cards.completeClaim({
            key: card.notification_key,
            token,
            receipt: 'Receipt: retry conflict — review in Herdr',
            terminalState: 'rejected',
            now: now(),
          });
        }
        return false;
      }
      if (!pinned?.ok) return false;
      if (!validWritePayload(payload)) throw typed('invalid_owner_write_payload');
      outcome = { result: await postBatch(payload, signal) };
    } catch (error) {
      const safeCodes = new Set([
        'answer_too_large', 'control_room_unavailable', 'control_room_malformed', 'control_room_stale',
        'control_room_write_unavailable', 'needs_you_stale', 'owner_write_transient', 'owner_write_malformed',
        'invalid_owner_write_payload',
      ]);
      if (!safeCodes.has(error?.code)) throw error;
      cards.releaseClaim({
        key: card.notification_key,
        token,
        now: now(),
        receipt: error?.code === 'answer_too_large'
          ? 'Answer is too large — send a shorter reply.'
          : choice === undefined
            ? 'Write did not complete — reply to the same message again to retry.'
            : 'Write did not complete — tap the same option to retry.',
      });
      return false;
    }
    if (outcome.result.kind === 'applied' || outcome.result.kind === 'duplicate') {
      cards.completeClaim({
        key: card.notification_key,
        token,
        receipt: `Receipt: ${outcome.result.kind}`,
        terminalState: 'answered',
        now: now(),
      });
    } else {
      cards.completeClaim({
        key: card.notification_key,
        token,
        receipt: 'Receipt: rejected',
        terminalState: 'rejected',
        now: now(),
      });
    }
    return true;
  }

  function callbackContext(callback) {
    const message = callback?.message;
    const chatId = message?.chat?.id;
    const threadId = positiveInteger(message?.message_thread_id) ? message.message_thread_id : null;
    const messageId = positiveInteger(message?.message_id) ? message.message_id : null;
    if (callback?.from?.id !== ownerId || callback.from.is_bot !== false
        || !positiveInteger(chatId) && !(Number.isSafeInteger(chatId) && chatId < 0)
        || threadId === null || messageId === null) return null;
    return { chatId, threadId, messageId };
  }

  async function handleCallback(callback, signal, updateId) {
    const data = typeof callback?.data === 'string' ? callback.data : '';
    if (!/^q:[0-9a-f]{12}$/.test(data)) return false;
    const context = callbackContext(callback);
    if (!context) return false;
    const option = cards.claimOption({
      token: data,
      chatId: context.chatId,
      threadId: context.threadId,
      messageId: context.messageId,
      now: now(),
      origin,
      updateId,
    });
    if (option) {
      await finishWrite({
        card: option.card,
        token: data,
        answer: option.choice,
        choice: option.choice,
        signal,
      });
      return true;
    }
    const custom = cards.armCustom({
      token: data,
      chatId: context.chatId,
      threadId: context.threadId,
      messageId: context.messageId,
      now: now(),
      origin,
      updateId,
    });
    return Boolean(custom);
  }

  function cleanAnswer(value) {
    if (typeof value !== 'string') return null;
    const answer = value.trim();
    if (!answer || answer.length > 12000) return null;
    return answer;
  }

  async function handleReply(message, getAnswer, signal, updateId) {
    if (message?.from?.id !== ownerId || message.from.is_bot !== false || typeof getAnswer !== 'function') return false;
    const chatId = message.chat?.id;
    const threadId = positiveInteger(message?.message_thread_id) ? message.message_thread_id : null;
    const replyTo = positiveInteger(message?.reply_to_message?.message_id) ? message.reply_to_message.message_id : null;
    if (!Number.isSafeInteger(chatId) || threadId === null || replyTo === null) return false;
    const begun = cards.beginCustomReply({
      chatId,
      threadId,
      replyToMessageId: replyTo,
      now: now(),
      origin,
      updateId,
    });
    if (!begun) return cards.isCardMessage(chatId, replyTo);
    const key = begun.card.notification_key;
    let answer;
    let answerError = false;
    try {
      answer = cleanAnswer(await getAnswer());
    } catch {
      answerError = true;
      answer = null;
    }
    if (answer === null) {
      cards.releaseClaim({
        key,
        token: begun.token,
        now: now(),
        receipt: answerError
          ? 'Voice transcription failed — reply with text or try voice again.'
          : 'Reply was empty or too long — reply with text or voice again.',
      });
      return true;
    }
    await finishWrite({
      card: begun.card,
      token: begun.token,
      answer,
      choice: undefined,
      signal,
    });
    return true;
  }

  return { pollOnce, run, handleCallback, handleReply };
}
