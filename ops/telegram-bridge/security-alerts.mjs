import { createHash } from 'node:crypto';

function invalid(message) {
  const error = new Error(`security_alert_hook_invalid: ${message}`);
  error.code = 'security_alert_hook_invalid';
  throw error;
}

function digest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 32);
}

export function enqueueSecurityAlertCard(store, card, { chatId, messageThreadId, jobKey } = {}) {
  if (!store || typeof store.enqueue !== 'function') invalid('telegram store dependency missing');
  if (card === null || card === undefined || card === '') return 0;
  if (typeof card !== 'string' || card.length > 3900) invalid('card must be bounded text');
  if (!Number.isSafeInteger(chatId) || chatId === 0) invalid('chatId must be an integer');
  const params = {
    chat_id: chatId,
    blocks: [{ kind: 'text', text: card }],
  };
  if (messageThreadId !== undefined) {
    if (!Number.isSafeInteger(messageThreadId) || messageThreadId <= 0) invalid('messageThreadId must be positive');
    params.message_thread_id = messageThreadId;
  }
  const key = typeof jobKey === 'string' && jobKey.trim() && jobKey.length <= 140
    ? jobKey.trim()
    : `security-alert:${digest(card)}`;
  return store.enqueue(key, 'sendMessage', params);
}

export function createSecurityAlertSink({ store, chatId, messageThreadId } = {}) {
  return async card => enqueueSecurityAlertCard(store, card, { chatId, messageThreadId });
}
