import { createHash } from 'node:crypto';
import { escapeHtml, styledButton } from '../format.mjs';
import { MAX_HTML_REPORT_BYTES } from './html-report.mjs';

const ROUTE_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const STATE_VERSION = 1;
const inFlight = new Map();

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function firstDefined(...values) {
  return values.find(value => value !== undefined && value !== null);
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function requireGroupChatId(value, name = 'chatId') {
  if (!Number.isSafeInteger(value) || value >= 0) throw new TypeError(`${name} must be a negative supergroup chat id`);
  return value;
}

function normalizeProject(project) {
  let slug;
  let label;
  let chatId;
  if (typeof project === 'string') {
    slug = project;
    label = project;
  } else if (project && typeof project === 'object' && !Array.isArray(project)) {
    slug = firstDefined(project.slug, project.id, project.route);
    label = firstDefined(project.name, project.title, project.label, slug);
    chatId = firstDefined(project.chatId, project.chat_id);
  } else {
    throw new TypeError('project must be a route string or object');
  }
  if (typeof slug !== 'string' || !ROUTE_PATTERN.test(slug)) throw new TypeError('project id must be a stable lowercase route slug');
  if (typeof label !== 'string' || label.trim().length === 0 || label.length > 120 || /[\u0000-\u001f\u007f]/.test(label)) {
    throw new TypeError('project label must be 1..120 printable characters');
  }
  if (chatId !== undefined) requireGroupChatId(chatId, 'project chatId');
  const topicName = label.startsWith('#') ? label : `#${label}`;
  if (topicName.length > 128) throw new TypeError('project topic name exceeds Telegram limit');
  return { slug, label, topicName, chatId };
}

function normalizeHtmlDocument(htmlDoc) {
  let text;
  if (typeof htmlDoc === 'string') text = htmlDoc;
  else if (htmlDoc instanceof Uint8Array) text = Buffer.from(htmlDoc).toString('utf8');
  else throw new TypeError('htmlDoc must be a UTF-8 HTML string or bytes');
  if (text.trim().length === 0 || text.includes('\0')) throw new TypeError('htmlDoc must be nonempty UTF-8 HTML without NUL');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_HTML_REPORT_BYTES) throw typed('html_report_too_large', `HTML report exceeds ${MAX_HTML_REPORT_BYTES} bytes`);
  return { text, bytes };
}

function normalizeButtons(buttons) {
  if (buttons === undefined || buttons === null) return [];
  if (!Array.isArray(buttons)) throw new TypeError('buttons must be rows of inline buttons');
  if (buttons.length === 0) return [];
  const flat = buttons.every(button => button && typeof button === 'object' && !Array.isArray(button));
  const rows = flat ? [buttons] : buttons;
  if (rows.some(row => !Array.isArray(row) || row.length === 0)) throw new TypeError('buttons must be nonempty rows');
  return rows.map(row => row.map(button => styledButton(button)));
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digestField(hash, label, value) {
  const bytes = Buffer.byteLength(value, 'utf8');
  hash.update(label, 'utf8');
  hash.update('\0', 'utf8');
  hash.update(String(bytes), 'utf8');
  hash.update('\0', 'utf8');
  hash.update(value, 'utf8');
}

function contentDigest({ slug, summaryText, htmlText, buttonRows }) {
  const hash = createHash('sha256');
  digestField(hash, 'project', slug);
  digestField(hash, 'summary', summaryText);
  digestField(hash, 'html', htmlText);
  digestField(hash, 'buttons', canonicalJson(buttonRows));
  return hash.digest('hex');
}

async function invokeTransport(transport, method, payload) {
  if (!transport || typeof transport !== 'object') throw new TypeError('transport must be an object');
  if (typeof transport.call === 'function') return transport.call(method, payload);
  if (typeof transport[method] === 'function') return transport[method](payload);
  throw new TypeError('transport must implement call(method, payload) or the named method');
}

function requireTopicStore(topicStore) {
  if (!topicStore || typeof topicStore !== 'object') throw new TypeError('topicStore must be an object');
  for (const method of ['routesForChat', 'bindTopic', 'kvGet', 'kvSet']) {
    if (typeof topicStore[method] !== 'function') throw typed('topic_store_incomplete', `topic store lacks ${method}`);
  }
}

async function configuredChatId(topicStore) {
  for (const property of ['groupChatId', 'group_chat_id']) {
    const value = topicStore[property];
    if (typeof value === 'function') {
      const resolved = await value.call(topicStore);
      if (resolved !== undefined && resolved !== null) return requireGroupChatId(resolved, 'configured group chat id');
    } else if (value !== undefined && value !== null) {
      return requireGroupChatId(value, 'configured group chat id');
    }
  }
  if (typeof topicStore.getGroupChatId === 'function') {
    const resolved = await topicStore.getGroupChatId();
    if (resolved !== undefined && resolved !== null) return requireGroupChatId(resolved, 'configured group chat id');
  }
  for (const key of ['group_chat_id', 'groupChatId']) {
    const resolved = await topicStore.kvGet(key);
    if (resolved !== undefined && resolved !== null) return requireGroupChatId(resolved, 'configured group chat id');
  }
  return null;
}

function normalizeTopicRow(row, chatId) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw typed('topic_reference_invalid', 'topic route row is malformed');
  const threadId = firstDefined(row.message_thread_id, row.messageThreadId, row.threadId);
  if (!positiveInteger(threadId)) throw typed('topic_reference_invalid', 'topic route row lacks a positive message thread id');
  const rowChatId = firstDefined(row.chat_id, row.chatId, chatId);
  requireGroupChatId(rowChatId, 'topic chatId');
  return { chatId: rowChatId, threadId };
}

async function assertTopicChatAuthorized(topicStore, chatId) {
  if (typeof topicStore.isAuthorizedChatId === 'function' && await topicStore.isAuthorizedChatId(chatId) !== true) {
    throw typed('topic_chat_unauthorized', 'project topic chat is not authorized');
  }
}

async function resolveProjectTopic(topicStore, transport, info, expectedThreadId) {
  const configured = info.chatId ?? await configuredChatId(topicStore);
  if (configured !== null) {
    const routes = await topicStore.routesForChat(configured);
    if (!Array.isArray(routes)) throw typed('topic_reference_invalid', 'routesForChat must return an array');
    const row = routes.find(candidate => candidate && candidate.route === info.slug);
    if (row) {
      const topic = normalizeTopicRow(row, configured);
      if (topic.chatId !== configured) throw typed('topic_route_conflict', 'stored project topic belongs to a different chat');
      if (expectedThreadId !== undefined && expectedThreadId !== topic.threadId) throw typed('topic_route_conflict', 'project topic changed');
      await assertTopicChatAuthorized(topicStore, topic.chatId);
      return { ...topic, created: false };
    }
  }
  if (expectedThreadId !== undefined) throw typed('topic_route_conflict', 'project topic missing');
  if (configured === null) throw typed('topic_chat_unconfigured', 'project topic chat is not configured');
  await assertTopicChatAuthorized(topicStore, configured);
  const created = await invokeTransport(transport, 'createForumTopic', {
    chat_id: configured,
    name: info.topicName,
  });
  const threadId = created?.message_thread_id;
  if (!positiveInteger(threadId)) throw typed('telegram_result_malformed', 'createForumTopic did not return a positive message_thread_id');
  await topicStore.bindTopic(info.slug, configured, threadId);
  return { chatId: configured, threadId, created: true };
}

function deliveryKey(chatId, threadId, slug) {
  return `telegram:project-report:${chatId}:${threadId}:${slug}`;
}

function normalizeDeliveryState(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    if (DIGEST_PATTERN.test(raw)) {
      return { version: STATE_VERSION, digest: raw, summarySent: true, documentSent: true, complete: true };
    }
    try { return normalizeDeliveryState(JSON.parse(raw)); } catch { throw typed('delivery_state_invalid', 'stored report delivery state is malformed'); }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.digest !== 'string' || !DIGEST_PATTERN.test(raw.digest)) {
    throw typed('delivery_state_invalid', 'stored report delivery state is malformed');
  }
  const state = {
    version: STATE_VERSION,
    digest: raw.digest,
    summarySent: raw.summarySent === true || positiveInteger(raw.summaryMessageId),
    documentSent: raw.documentSent === true || positiveInteger(raw.documentMessageId),
    complete: raw.complete === true,
  };
  if (positiveInteger(raw.summaryMessageId)) state.summaryMessageId = raw.summaryMessageId;
  if (positiveInteger(raw.documentMessageId)) state.documentMessageId = raw.documentMessageId;
  return state;
}

function resultMessageId(result) {
  return positiveInteger(result?.message_id) ? result.message_id : undefined;
}

async function withProjectLock(slug, operation) {
  const key = `project-report:${slug}`;
  const previous = inFlight.get(key) ?? Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  const tail = previous.then(() => current);
  inFlight.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (inFlight.get(key) === tail) inFlight.delete(key);
  }
}

export async function publishProjectReport({ topicStore, transport, project, summaryText, htmlDoc, buttons, expectedThreadId } = {}) {
  requireTopicStore(topicStore);
  const info = normalizeProject(project);
  if (typeof summaryText !== 'string' || summaryText.trim().length === 0 || summaryText.includes('\0')) {
    throw new TypeError('summaryText must be a nonempty string without NUL');
  }
  const escapedSummary = escapeHtml(summaryText);
  if (escapedSummary.length > 3900) throw typed('summary_too_large', 'summary card exceeds Telegram message limit');
  const document = normalizeHtmlDocument(htmlDoc);
  const buttonRows = normalizeButtons(buttons);
  return withProjectLock(info.slug, async () => {
    const topic = await resolveProjectTopic(topicStore, transport, info, expectedThreadId);
    const digest = contentDigest({ slug: info.slug, summaryText, htmlText: document.text, buttonRows });
    const key = deliveryKey(topic.chatId, topic.threadId, info.slug);
    const stored = normalizeDeliveryState(await topicStore.kvGet(key));
    let state = stored && stored.digest === digest
      ? { ...stored }
      : { version: STATE_VERSION, digest, summarySent: false, documentSent: false, complete: false };
    if (state.complete && state.summarySent && state.documentSent) {
      return {
        status: 'duplicate',
        deduplicated: true,
        digest,
        chatId: topic.chatId,
        messageThreadId: topic.threadId,
        createdTopic: false,
        summaryMessageId: state.summaryMessageId,
        documentMessageId: state.documentMessageId,
      };
    }

    const replyMarkup = buttonRows.length > 0 ? { inline_keyboard: buttonRows } : undefined;
    if (!state.summarySent) {
      const payload = {
        chat_id: topic.chatId,
        message_thread_id: topic.threadId,
        text: escapedSummary,
        parse_mode: 'HTML',
      };
      if (replyMarkup) payload.reply_markup = replyMarkup;
      const result = await invokeTransport(transport, 'sendMessage', payload);
      state = { ...state, summarySent: true, complete: false };
      const messageId = resultMessageId(result);
      if (messageId) state.summaryMessageId = messageId;
      await topicStore.kvSet(key, state);
    }

    if (!state.documentSent) {
      const filename = `${info.slug}-report-${digest.slice(0, 16)}.html`;
      const result = await invokeTransport(transport, 'sendDocument', {
        chat_id: topic.chatId,
        message_thread_id: topic.threadId,
        document: {
          filename,
          contentType: 'text/html; charset=utf-8',
          content: document.text,
        },
      });
      state = { ...state, documentSent: true, complete: false };
      const messageId = resultMessageId(result);
      if (messageId) state.documentMessageId = messageId;
      await topicStore.kvSet(key, state);
    }

    state = { ...state, complete: true };
    await topicStore.kvSet(key, state);
    return {
      status: 'published',
      deduplicated: false,
      digest,
      chatId: topic.chatId,
      messageThreadId: topic.threadId,
      createdTopic: topic.created,
      summaryMessageId: state.summaryMessageId,
      documentMessageId: state.documentMessageId,
    };
  });
}
