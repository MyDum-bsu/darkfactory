import { createHash } from 'node:crypto';

export function stableStringify(value) {
  const seen = new Set();
  const encode = input => {
    if (input === null || typeof input === 'number' || typeof input === 'boolean' || typeof input === 'string') {
      if (typeof input === 'number' && !Number.isFinite(input)) throw new TypeError('non-finite number');
      return JSON.stringify(input);
    }
    if (Array.isArray(input)) {
      if (seen.has(input)) throw new TypeError('circular value');
      seen.add(input);
      const out = `[${input.map(item => item === undefined ? 'null' : encode(item)).join(',')}]`;
      seen.delete(input);
      return out;
    }
    if (input && typeof input === 'object') {
      if (seen.has(input)) throw new TypeError('circular value');
      seen.add(input);
      const out = `{${Object.keys(input).filter(key => input[key] !== undefined).sort()
        .map(key => `${JSON.stringify(key)}:${encode(input[key])}`).join(',')}}`;
      seen.delete(input);
      return out;
    }
    throw new TypeError('unsupported value');
  };
  return encode(value);
}

export function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function safeText(value, max = 240) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

export function sanitizeData(value, depth = 0) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return safeText(value, 1000);
  if (depth >= 6) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitizeData(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 50)) {
      const cleanKey = safeText(key, 80);
      if (cleanKey) out[cleanKey] = sanitizeData(item, depth + 1);
    }
    return out;
  }
  return null;
}
