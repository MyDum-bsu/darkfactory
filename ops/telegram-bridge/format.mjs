const LIMIT = 3900;
const WRAPPERS = {
  code: ['<pre><code>', '</code></pre>'],
  quote: ['<blockquote expandable>', '</blockquote>'],
  compactQuote: ['<blockquote>', '</blockquote>'],
};

export function escapeHtml(text) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function wrapperFor(block) {
  if (block.kind === 'code') return WRAPPERS.code;
  if (block.kind === 'details') return WRAPPERS.quote;
  if (['log', 'diff', 'transcript'].includes(block.kind)) {
    let newlines = 0;
    for (let i = 0; i < block.text.length && newlines < 3; i += 1) {
      if (block.text[i] === '\n') newlines += 1;
    }
    if (newlines >= 3) return WRAPPERS.quote;
    if (block.kind === 'transcript') return WRAPPERS.compactQuote;
  }
  return ['', ''];
}

function validateBlock(block) {
  if (!block || typeof block !== 'object' || typeof block.text !== 'string') throw new TypeError('block text must be a string');
  if (!['text', 'code', 'log', 'diff', 'transcript', 'details'].includes(block.kind)) throw new TypeError('unsupported block kind');
  return block;
}

function splitEscapedText(text, capacity) {
  const pieces = [];
  let start = 0;
  let i = 0;
  let units = 0;
  let lastBreak = -1;
  while (i < text.length) {
    const cp = text.codePointAt(i);
    const width = cp > 65535 ? 2 : 1;
    const c = text.slice(i, i + width);
    const n = escapeHtml(c).length;
    if (units + n > capacity) {
      const end = lastBreak > start && lastBreak - start > capacity / 2 ? lastBreak : i;
      pieces.push(text.slice(start, end));
      start = i = end;
      units = 0;
      lastBreak = -1;
      continue;
    }
    i += width;
    units += n;
    if (c === ' ' || c === '\n') lastBreak = i;
  }
  if (start < text.length) pieces.push(text.slice(start));
  return pieces;
}

function blockPieces(block) {
  validateBlock(block);
  if (block.text.length === 0) return [];
  const [open, close] = wrapperFor(block);
  const escapedLength = escapeHtml(block.text).length;
  if (escapedLength + open.length + close.length <= LIMIT) {
    return [{ text: open + escapeHtml(block.text) + close, atomic: true }];
  }
  const capacity = LIMIT - open.length - close.length;
  if (capacity <= 0) throw new Error('block wrapper exceeds chunk limit');
  const exclusive = open.length > 0;
  return splitEscapedText(block.text, capacity).map(part => ({ text: open + escapeHtml(part) + close, atomic: false, exclusive }));
}

export function renderChunks(blocks) {
  if (!Array.isArray(blocks)) throw new TypeError('blocks must be an array');
  const chunks = [];
  let current = '';
  const flush = () => {
    if (current.length > 0) chunks.push(current);
    current = '';
  };
  for (const block of blocks) {
    for (const piece of blockPieces(block)) {
      if (piece.text.length > LIMIT) throw new Error('rendered block exceeds chunk limit');
      if (piece.exclusive) {
        flush();
        chunks.push(piece.text);
        continue;
      }
      if (current.length + piece.text.length <= LIMIT) {
        current += piece.text;
      } else {
        flush();
        current = piece.text;
      }
      if (!piece.atomic && current.length === LIMIT) flush();
    }
  }
  flush();
  return chunks;
}

export function styledButton(input) {
  if (!input || typeof input !== 'object') throw new TypeError('button must be an object');
  const { text, callback_data, style, icon_custom_emoji_id } = input;
  if (typeof text !== 'string' || text.length === 0) throw new TypeError('button text must be nonempty');
  if (typeof callback_data !== 'string' || Buffer.byteLength(callback_data, 'utf8') < 1 || Buffer.byteLength(callback_data, 'utf8') > 64) {
    throw new TypeError('callback_data must be 1..64 UTF8 bytes');
  }
  const out = { text, callback_data };
  if (style !== undefined) {
    if (!['primary', 'success', 'danger'].includes(style)) throw new TypeError('invalid button style');
    out.style = style;
  }
  if (icon_custom_emoji_id !== undefined) {
    if (typeof icon_custom_emoji_id !== 'string' || !/^[1-9]\d*$/.test(icon_custom_emoji_id)) throw new TypeError('invalid icon custom emoji id');
    out.icon_custom_emoji_id = icon_custom_emoji_id;
  }
  return out;
}
