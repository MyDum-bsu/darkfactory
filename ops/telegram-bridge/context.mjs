const DEFAULT_LIMIT = 1500;

function validLimit(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_LIMIT;
}

function cutUtf16(text, limit) {
  if (text.length <= limit) return { text, truncated: false };
  let end = Math.max(0, limit);
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return { text: text.slice(0, end), truncated: true };
}

function flattenContext(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeEmbedded(text) {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/([«»])/g, '\\$1');
}

export function extractReplyContext(message, { limit = DEFAULT_LIMIT } = {}) {
  const bound = validLimit(limit);
  const quoteRaw = typeof message?.quote?.text === 'string' ? message.quote.text : '';
  const reply = message?.reply_to_message && typeof message.reply_to_message === 'object'
    ? message.reply_to_message
    : null;
  const fallbackRaw = typeof reply?.text === 'string' && reply.text.trim().length > 0
    ? reply.text
    : typeof reply?.caption === 'string'
      ? reply.caption
      : '';
  const quote = flattenContext(quoteRaw);
  const fallback = flattenContext(fallbackRaw);
  const kind = quote.length > 0 ? 'quote' : fallback.length > 0 ? 'reply' : null;
  if (kind === null) return null;
  const flattened = kind === 'quote' ? quote : fallback;
  const cut = cutUtf16(flattened, bound);
  return {
    kind,
    text: cut.text,
    truncated: cut.truncated,
    suffix: `\n\n(${kind === 'quote' ? 'reply quoting' : 'reply to message'}: «${escapeEmbedded(cut.text)}»)`,
  };
}

export function appendReplyContext(text, message, options) {
  const base = typeof text === 'string' ? text : '';
  return `${base}${extractReplyContext(message, options)?.suffix ?? ''}`;
}
