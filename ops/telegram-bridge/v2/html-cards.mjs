import { escapeHtml, styledButton } from '../format.mjs';

const MAX = 4096;
const OPEN = '<blockquote expandable>';
const CLOSE = '</blockquote>';
const graphemes = new Intl.Segmenter('ru', { granularity: 'grapheme' });
export const escapeText = s => escapeHtml(s).replaceAll('*', '&#42;');

// Treat every external string as DATA_ONLY. The renderer owns all tags.
// Do not pass raw logs, private prompts or arbitrary JSON into this boundary.
export function clean(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).toWellFormed()
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, '')
    .replace(/<\/?(?:b|i|em|u|s|a|ins|del|span|strong|strike|code|pre|blockquote|tg-[\w-]+)(?:\s[^<>]*)?>/gi, '')
    .replace(/(^|[\s(&])(\*{1,2})([^\s*][^*\n]*?)\2(?=$|[\s.,!?&)])/gu, '$1$3')
    .replaceAll('`', '')
    .replace(/[a-f0-9]{40,}/gi, '[скрыто]')
    .replace(/(?:\bBearer\s+|(?:token|secret|password|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi, '[скрыто]')
    .replace(/\b\d{5,}:[a-zA-Z0-9_-]{12,}\b|\b(?:gh[pousr]_|sk-|github_pat_)[\w-]{12,}/g, '[скрыто]')
    .replace(/https?:\/\/[^\s]+|[\w.+-]{1,128}@[\w.-]+\.\w+|\/(?:home|Users)\/[^\s/]+/gi, '[скрыто]')
    .replace(/(?<!\w)@[a-z][a-z0-9_]{4,31}\b|\+\d{10,15}\b|(?:chat|user)_id\s*[:=]\s*-?\d+/gi, '[скрыто]')
    .trim();
}

export function short(value, limit = 96) {
  const s = clean(value).replace(/\s+/gu, ' ');
  if (s.length <= limit) return s;
  let out = '';
  for (const { segment } of graphemes.segment(s)) {
    if (out.length + segment.length >= limit) break;
    out += segment;
  }
  return out.trimEnd() + '…';
}

// Split the *source* at extended graphemes. Even a pathological cluster larger
// than a whole message is divisible into complete code points and entities.
function* escapedUnits(source, capacity) {
  for (const { segment } of graphemes.segment(source.toWellFormed())) {
    const unit = escapeText(segment);
    if (unit.length <= capacity) yield unit;
    else for (const point of segment) yield escapeText(point);
  }
}

export function* splitHtml(source, { details = false, limit = MAX } = {}) {
  const [open, close] = details ? [OPEN, CLOSE] : ['', ''];
  const room = limit - open.length - close.length;
  if (!Number.isInteger(limit) || room < 6 || limit > MAX) throw new RangeError('invalid Telegram limit');
  let part = '';
  for (const unit of escapedUnits(source, room)) {
    if (part.length + unit.length > room) {
      yield open + part + close;
      part = '';
    }
    part += unit;
  }
  if (part) yield open + part + close;
}

function fit(value, capacity) {
  const s = clean(value);
  const escaped = escapeText(s);
  if (escaped.length <= capacity) return escaped;
  const chunk = splitHtml(s, { limit: capacity - 1 }).next().value;
  return chunk.trimEnd() + '…';
}

export const utc = ms => new Date(ms).toISOString().slice(11, 16) + ' UTC';

export function progress(done, total) {
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(done)
      || total < 1 || done < 0 || done > total) return 'нет данных';
  const n = Math.floor(done * 8 / total);
  return `${'▰'.repeat(n)}${'▱'.repeat(8 - n)}  ${done}/${total}`;
}

// One card always fits one edit. Keep the decision/status visible even with a
// hostile title or a very long proof. Relative times advance on the client.
export function render({ title, lead, lines = [], clock, status, proof = [] }) {
  const body = [`<b>${fit(short(title, 76), 220)}</b>`, fit(short(lead, 200), 430)];
  if (lines.length) body.push(fit(lines.map(x => short(x, 240)).filter(Boolean).join('\n'), 1640));
  if (clock) {
    const when = `<tg-time unix="${Math.ceil(clock.at / 1000)}" format="r">${utc(clock.at)}</tg-time>`;
    body.push(`${fit(clock.label, 98)} ${when} · ${utc(clock.at)}`);
  }
  if (status) body.push(`<b>${fit(short(status, 186), 360)}</b>`);
  const head = body.filter(Boolean).join('\n');
  const detail = proof.map(clean).filter(Boolean).join('\n');
  if (!detail) return head;
  return head + '\n' + OPEN + fit(detail, MAX - head.length - OPEN.length - CLOSE.length - 1) + CLOSE;
}

export function keyboard(rows, nonce) {
  let n = 0;
  return { inline_keyboard: rows.map(row => row.map(({ label, style }) =>
    styledButton({ text: short(label, 62), style, callback_data: `v2.${nonce}.${n++}` }))) };
}

// Telegram returns parsed text, without the tags we sent. Decode once, with
// ampersands last so a literal "&lt;" is never confused with "<".
export function telegramText(html) {
  return html.replace(/<[^>]+>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"').replaceAll('&#39;', "'").replaceAll('&#42;', '*').replaceAll('&amp;', '&');
}
