import { setTimeout as delay } from 'node:timers/promises';

const METHODS = new Set([
  'getUpdates', 'getMe', 'getChat', 'setMessageReaction',
  'sendMessage',
  'sendChatAction',
  'editMessageText',
  'answerCallbackQuery',
  'getFile',
  'createForumTopic',
  'pinChatMessage',
  'setMySettings', 'setMyCommands', 'sendDocument',
]);

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function unavailable(message = 'telegram unavailable') {
  return typed('telegram_unavailable', message);
}

const DOWNLOAD_LIMIT = 25 * 1024 * 1024;

function validFilePath(filePath) {
  return typeof filePath === 'string' && filePath.length > 0 && filePath.length <= 1024
    && !filePath.startsWith('/') && !/[\u0000-\u001f\u007f]/.test(filePath)
    && !filePath.split('/').some(part => part === '..');
}

function chunkBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw unavailable('telegram download malformed');
}

function rejected() {
  return typed('telegram_rejected', 'telegram rejected request');
}

function stripStyledFields(payload) {
  const copy = structuredClone(payload);
  let removed = false;
  const rows = copy?.reply_markup?.inline_keyboard;
  if (Array.isArray(rows)) {
    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      for (const button of row) {
        if (!button || typeof button !== 'object') continue;
        if (Object.hasOwn(button, 'style')) {
          delete button.style;
          removed = true;
        }
        if (Object.hasOwn(button, 'icon_custom_emoji_id')) {
          delete button.icon_custom_emoji_id;
          removed = true;
        }
      }
    }
  }
  return removed ? copy : null;
}

function buttonStyleRejection(body) {
  const description = typeof body?.description === 'string' ? body.description.toLowerCase() : '';
  return (description.includes('button') && (description.includes('style') || description.includes('icon')))
    || description.includes('icon_custom_emoji_id')
    || description.includes('custom_emoji_not_allowed')
    || description.includes("can't parse inline keyboard button");
}

async function parseBody(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

const COMMANDS = Object.entries({ status: 'Live factory status', diff: 'View a task diff', report: 'Publish a project report', digest: 'Manage scheduled digests', new: 'Start a new conversation', stop: 'Stop the current turn', setup: 'Set up forum topics' }).map(([command, description]) => ({ command, description }));

export async function registerMenu(api, { ownerId, groupChatId }, signal) {
  for (const id of [ownerId, groupChatId].filter(Number.isSafeInteger)) {
    const scope = { type: 'chat', chat_id: id };
    try {
      if (typeof api?.setMyCommands === 'function') await api.setMyCommands(COMMANDS, scope, signal);
      else await api.call('setMyCommands', { commands: COMMANDS, scope }, signal);
    } catch { console.error('telegram_menu_unavailable'); }
  }
}

function documentForm({ chat_id, message_thread_id, document }) {
  const form = new FormData();
  form.set('chat_id', String(chat_id));
  form.set('message_thread_id', String(message_thread_id));
  form.set('document', new Blob([document.content], { type: document.contentType }), document.filename);
  return form;
}

export class TelegramApi {
  #token;
  #fetch;
  #sleep;
  #retry;

  constructor(token, { fetchImpl = globalThis.fetch, retry = true, sleep = (ms, signal) => delay(ms, undefined, { signal }) } = {}) {
    if (typeof token !== 'string' || !/^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token)) throw new TypeError('invalid token');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#sleep = sleep;
    this.#retry = retry;
  }

  setMyCommands(commands, scope, signal) {
    return this.call('setMyCommands', { commands, scope }, signal);
  }

  async call(method, payload, signal) {
    if (!METHODS.has(method)) throw new TypeError('unsupported method');
    let outgoing = payload ?? {};
    let styledRetry = false;
    for (;;) {
      if (signal?.aborted) throw unavailable('telegram request aborted');
      const timeout = AbortSignal.timeout(45000);
      const signals = signal ? [signal, timeout] : [timeout];
      const combined = AbortSignal.any(signals);
      let response;
      try {
        response = await this.#fetch(`https://api.telegram.org/bot${this.#token}/${method}`, {
          method: 'POST',
          redirect: 'error',
          ...(method === 'sendDocument' ? { body: documentForm(outgoing) } : {
            headers: { 'content-type': 'application/json' }, body: JSON.stringify(outgoing),
          }),
          signal: combined,
        });
      } catch {
        throw unavailable();
      }
      const body = await parseBody(response);
      const status = Number(response?.status);
      if (status >= 300 && status < 400) throw typed('telegram_unavailable', 'telegram redirect rejected');
      const envelopeCode = Number.isSafeInteger(body?.error_code) ? body.error_code : null;
      const failureCode = status >= 400 ? status : body?.ok === false ? envelopeCode : null;
      if (failureCode === 429) {
        const seconds = body?.parameters?.retry_after;
        if (!Number.isSafeInteger(seconds) || seconds < 0 || !Number.isSafeInteger(seconds * 1000)) throw unavailable();
        let remaining = Math.max(1000, seconds * 1000);
        if (!this.#retry) throw Object.assign(rejected(), { retryAfter: remaining });
        while (remaining > 0) {
          const part = Math.min(2147483647, remaining);
          try {
            await this.#sleep(part, signal);
          } catch {
            throw unavailable('telegram request aborted');
          }
          remaining -= part;
          if (signal?.aborted) throw unavailable('telegram request aborted');
        }
        continue;
      }
      if (failureCode === 400 && !styledRetry && buttonStyleRejection(body)) {
        const stripped = stripStyledFields(outgoing);
        if (stripped) {
          outgoing = stripped;
          styledRetry = true;
          continue;
        }
      }
      if (failureCode === 400 && method === 'editMessageText'
          && /^(?:bad request: )?message is not modified\b/i.test(body?.description)) {
        throw typed('telegram_not_modified', 'telegram message already current');
      }
      if (failureCode === 401) throw typed('telegram_unauthorized', 'telegram unauthorized');
      if (failureCode !== null && failureCode >= 400 && failureCode < 500) throw rejected();
      if (status >= 500 || status < 200 || status >= 300 || !Number.isFinite(status)) throw unavailable();
      if (!body || body.ok !== true || !Object.hasOwn(body, 'result')) throw unavailable();
      return body.result;
    }
  }

  async download(filePath, signal, limit = DOWNLOAD_LIMIT) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > DOWNLOAD_LIMIT) throw new TypeError('invalid limit');
    if (!validFilePath(filePath)) throw new TypeError('invalid telegram file path');
    if (signal?.aborted) throw unavailable('telegram request aborted');
    const timeout = AbortSignal.timeout(45000);
    const combined = AbortSignal.any(signal ? [signal, timeout] : [timeout]);
    let response;
    try {
      response = await this.#fetch(`https://api.telegram.org/file/bot${this.#token}/${filePath}`, {
        method: 'GET',
        redirect: 'error',
        signal: combined,
      });
    } catch {
      throw unavailable();
    }
    const status = Number(response?.status);
    if (status >= 300 && status < 400) throw typed('telegram_unavailable', 'telegram redirect rejected');
    if (!Number.isSafeInteger(status) || status < 200 || status >= 300) throw unavailable();
    const length = Number(response?.headers?.get?.('content-length'));
    if (Number.isFinite(length) && length > limit) throw unavailable('telegram file too large');
    const chunks = [];
    let total = 0;
    try {
      if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of response.body) {
          const bytes = chunkBytes(chunk);
          total += bytes.byteLength;
          if (total > limit) throw unavailable('telegram file too large');
          chunks.push(Buffer.from(bytes));
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const bytes = new Uint8Array(await response.arrayBuffer());
        total = bytes.byteLength;
        if (total > limit) throw unavailable('telegram file too large');
        chunks.push(Buffer.from(bytes));
      } else {
        throw unavailable('telegram download malformed');
      }
    } catch (error) {
      if (error?.code === 'telegram_unavailable') throw error;
      throw unavailable();
    }
    return Buffer.concat(chunks, total);
  }
}
