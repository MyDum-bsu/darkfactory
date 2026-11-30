import { setTimeout as delay } from 'node:timers/promises';

const METHODS = new Set([
  'getUpdates',
  'sendMessage',
  'editMessageText',
  'answerCallbackQuery',
  'getFile',
  'createForumTopic',
  'setMySettings',
]);

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function unavailable(message = 'telegram unavailable') {
  return typed('telegram_unavailable', message);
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

export class TelegramApi {
  #token;
  #fetch;
  #sleep;

  constructor(token, { fetchImpl = globalThis.fetch, sleep = (ms, signal) => delay(ms, undefined, { signal }) } = {}) {
    if (typeof token !== 'string' || !/^[1-9]\d*:[A-Za-z0-9_-]+$/.test(token)) throw new TypeError('invalid token');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    this.#token = token;
    this.#fetch = fetchImpl;
    this.#sleep = sleep;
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
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(outgoing),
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
      if (failureCode === 401) throw typed('telegram_unauthorized', 'telegram unauthorized');
      if (failureCode !== null && failureCode >= 400 && failureCode < 500) throw rejected();
      if (status >= 500 || status < 200 || status >= 300 || !Number.isFinite(status)) throw unavailable();
      if (!body || body.ok !== true || !Object.hasOwn(body, 'result')) throw unavailable();
      return body.result;
    }
  }
}
