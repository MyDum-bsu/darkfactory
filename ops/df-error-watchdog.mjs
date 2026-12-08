#!/usr/bin/env node
// Zero-LLM Error-Signature Watchdog & Friction-to-Guard Digest (DF-REL-04).
// Read-only log/journal scanner: normalizes error lines, strictly redacts
// secrets, aggregates bounded signatures, and ranks friction-to-guard candidates.

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const WATCHDOG_SCHEMA = 'df-error-watchdog.v1';

const MAX_LINE_BYTES = 64 * 1024;
const DEFAULT_MAX_BYTES_PER_SOURCE = 8 * 1024 * 1024;
const DEFAULT_MAX_UNIQUE_SIGNATURES = 1000;
const MAX_TEMPLATE_CHARS = 500;
const MAX_SAMPLE_CHARS = 240;
const LOG_FILE_RE = /\.(?:jsonl|ndjson|log)(?:\.\d+)?$/i;
const PEM_HEADER_RE = /^-----BEGIN [A-Z0-9 ]{1,64}-----/;
const PEM_FOOTER_RE = /^-----END [A-Z0-9 ]{1,64}-----/;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Strip ANSI CSI/OSC/escape sequences and C0/C1 control characters.
function stripControl(value) {
  return value
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '');
}

function redactFullPemBlocks(text) {
  if (!text.includes('-----BEGIN ') || !text.includes('-----END ')) return text;
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf('-----BEGIN ', pos);
    if (start === -1) {
      out += text.slice(pos);
      break;
    }
    const headerMatch = PEM_HEADER_RE.exec(text.slice(start, start + 96));
    if (!headerMatch) {
      out += text.slice(pos, start + 11);
      pos = start + 11;
      continue;
    }
    const afterHeader = start + headerMatch[0].length;
    let searchEnd = afterHeader;
    let endClose = -1;
    while (searchEnd < text.length) {
      const endIdx = text.indexOf('-----END ', searchEnd);
      if (endIdx === -1) break;
      const footerMatch = PEM_FOOTER_RE.exec(text.slice(endIdx, endIdx + 96));
      if (footerMatch) {
        endClose = endIdx + footerMatch[0].length;
        break;
      }
      searchEnd = endIdx + 9;
    }
    if (endClose !== -1) {
      out += text.slice(pos, start) + '<redacted_pem>';
      pos = endClose;
    } else {
      out += text.slice(pos);
      break;
    }
  }
  return out;
}

// Strict secret redaction applied BEFORE normalization and to every sampleReason.
export function redactSecrets(input) {
  if (typeof input !== 'string') throw new TypeError('invalid_secret_input: expected string');
  let cleaned = redactFullPemBlocks(stripControl(input));
  // Truncated/standalone PEM header with space- or \n-separated base64 segments.
  if (cleaned.includes('-----BEGIN ')) {
    cleaned = cleaned.replace(
      /-----BEGIN [A-Z0-9 ]{1,64}-----(?:(?:\s+|\\n)[A-Za-z0-9+/=]{4,})*/g,
      '<redacted_pem>',
    );
  }
  if (cleaned.includes('-----END ')) {
    cleaned = cleaned.replace(/-----END [A-Z0-9 ]{1,64}-----/g, '<redacted_pem>');
  }
  // Bearer and HTTP Authorization schemes (Basic, Token, Digest, AWS4-HMAC-SHA256).
  cleaned = cleaned
    .replace(/\b(Bearer)\s+[^\s'",;)}\]]+/gi, 'Bearer <redacted>')
    .replace(
      /\b(Authorization\s*:\s*(?:Basic|Token|Digest|AWS4-HMAC-SHA256)\s+)[^\s'",;)}\]]+/gi,
      '$1<redacted>',
    );
  // URL userinfo credentials (scheme://user:pass@host).
  if (cleaned.includes('://')) {
    cleaned = cleaned.replace(
      /(?<![A-Za-z0-9+.-])([a-z][a-z0-9+.-]{0,15}:\/\/[^\/\s:@'"<>]{1,128}:)([^@\s\/'"<>]+)(@)/gi,
      '$1<redacted>$3',
    );
  }
  return cleaned
    // JSON string fields carrying secrets (escaped-quote aware).
    .replace(
      /("(?:[a-z0-9_.-]{0,64}(?:key|token|secret|password|passwd|authorization))"\s*:\s*)"(?:\\.|[^"\\])*"/gi,
      '$1"<redacted>"',
    )
    // URL/env/header/KV secret assignments: key=..., x-api-key: ..., password: ..., token=...
    .replace(
      /(?<![A-Za-z0-9_-])((?:(?:[a-z0-9_-]{0,64}[_-])?(?:key|token|secret|password|passwd)|apikey|accesstoken|authtoken|refreshtoken|clientsecret)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&'",;)}\]]+)/gi,
      '$1<redacted>',
    )
    // Known provider token prefixes and AWS access key IDs.
    .replace(/(?<![A-Za-z0-9_-])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/g, '<redacted>')
    .replace(/(?<![A-Za-z0-9_-])sk-[A-Za-z0-9._-]{4,}/g, '<redacted>')
    .replace(/(?<![A-Za-z0-9_-])github_pat_[A-Za-z0-9_]+/g, '<redacted>')
    .replace(/(?<![A-Za-z0-9_-])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/g, '<redacted>');
}

const ISO_TS_RE = /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;

export function normalizeErrorSignature(line) {
  if (typeof line !== 'string') throw new TypeError('invalid_error_line: expected string');
  const redacted = redactSecrets(line);
  if (!redacted.trim()) return { signature: '', template: '' };

  let template = redacted
    // ISO timestamps.
    .replace(ISO_TS_RE, '<ts>')
    // UUIDs.
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    // 64-char SHA-256 and 40-char git SHAs.
    .replace(/\b[0-9a-f]{64}\b/gi, '<sha>')
    .replace(/\b[0-9a-f]{40}\b/gi, '<sha>')
    // Absolute home paths (/home/<user>/..., /Users/<user>/..., /root/...), with optional :line(:col).
    .replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s'"`(),;\]}:]*)?(?::\d+(?::\d+)?)?/g, '<path>')
    .replace(/\/root(?:\/[^\s'"`(),;\]}:]+)(?::\d+(?::\d+)?)?/g, '<path>')
    // PIDs in common formats.
    .replace(/\(node:\d+\)/g, '(node:<pid>)')
    .replace(/\b([a-z][a-z0-9._-]{1,31})\[\d{2,7}\]:/gi, '$1[<pid>]:')
    .replace(/\bpid(?:\s*[:=#]\s*|\s+)\d+\b/gi, 'pid=<pid>')
    // Numeric port jitter.
    .replace(/\bport(?:\s*[:=#]\s*|\s+)\d{2,5}\b/gi, 'port=<port>')
    .replace(/(https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0|[A-Za-z0-9.-]+)):\d{2,5}\b/gi, '$1:<port>')
    .replace(/\b(localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}\b/gi, '$1:<port>')
    .replace(/\[::1\]:\d{2,5}\b/g, '[::1]:<port>')
    // Millisecond / sub-second / second duration jitter.
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|msec|msecs|us|ns)\b/gi, '<ms>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:secs?|seconds)\b/gi, '<dur>')
    .replace(/\b(after|in|took|elapsed|duration|timeout)\s+\d+(?:\.\d+)?s\b/gi, '$1 <dur>')
    .replace(/\s+/g, ' ')
    .trim();

  if (template.length > MAX_TEMPLATE_CHARS) {
    template = template.slice(0, MAX_TEMPLATE_CHARS);
  }
  if (!template) return { signature: '', template: '' };

  const digest = createHash('sha256').update(template).digest('hex').slice(0, 16);
  return { signature: `sig_${digest}`, template };
}

function inferSlotFromName(name) {
  if (typeof name !== 'string' || !name) return null;
  const stem = name.replace(/\.(?:jsonl|ndjson|log)(?:\.\d+)?$/i, '');
  let match = stem.match(/-s(\d+)$/i);
  if (match) return `s${Number(match[1])}`;
  match = stem.match(/(?:^|[-_])slot[-_]?(\d+)$/i);
  if (match) return `s${Number(match[1])}`;
  match = stem.match(/^s(\d+)$/i);
  if (match) return `s${Number(match[1])}`;
  if (stem === 'daemon-state') return 's1';
  return null;
}

function inferSlotFromPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return null;
  return inferSlotFromName(basename(filePath)) ?? inferSlotFromName(basename(dirname(filePath)));
}

function normalizeSlotValue(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return `s${value}`;
  if (typeof value !== 'string') return null;
  const trimmed = redactSecrets(value).replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  const numeric = trimmed.match(/^0*([1-9]\d*)$/);
  if (numeric) return `s${numeric[1]}`;
  const prefixed = trimmed.match(/^(?:s|slot[-_]?)0*([1-9]\d*)$/i);
  if (prefixed) return `s${prefixed[1]}`;
  return trimmed.slice(0, 32);
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

const ERROR_LEVELS = new Set(['error', 'err', 'fatal', 'crit', 'critical']);
const ERROR_OUTCOMES = new Set(['hold', 'failed', 'error', 'blocked', 'uncertain', 'lease_lost', 'timeout']);
const HEALTHY_OUTCOMES = new Set(['done', 'verified', 'ok', 'passed']);
const ERROR_EVENT_RE = /error|fail|timeout|abort|exception|blocked|hold|crash|panic|denied|rejected|violation|drift|corrupt|exhausted|oom|enospc/i;
const PLAIN_ERROR_RE = /\b(?:error|err|fatal|exception|panic|traceback|failed|failure|timeout|timed?\s+out|econnrefused|econnreset|etimedout|enospc|enoent|eacces|eperm|oom|killed|aborted|unhandledrejection|typeerror|referenceerror|syntaxerror|rangeerror|assertionerror|rate[\s_-]?limit|quota[\s_-]?exhausted|429|500|502|503|504|violation|blocked|lease_lost|tamper|preflight_\w+|deploy_red_stop|unavailable)\b/i;
const ZERO_ERROR_NOISE_RE = /\b(?:errors?|failures?|failed)\s*[:=]\s*0\b|\b(?:0|no|without|zero)\s+(?:errors?|failures?|failed)\b/gi;
const LEADING_TS_RE = /^\s*(?:\[)?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)(?:\])?\s*/;
const LEADING_LEVEL_RE = /^(?:\[)?(?:ERROR|ERR|FATAL|CRIT|CRITICAL|WARN|WARNING)(?:\])?[:\-\s]+/i;

function extractJsonError(row, defaultSlot) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null;

  const tsMs = parseTimestampMs(
    row.ts ?? row.timestamp ?? row.ended_at ?? row.endedAt ?? row.at ?? row.time ?? row.created_at ?? row.createdAt ?? row.observedAt,
  );

  // Skip open or healthy attempt summaries.
  if (row.kind === 'attempt_summary') {
    if (row.open === true || HEALTHY_OUTCOMES.has(String(row.outcome ?? '').toLowerCase())) return null;
  }

  const level = typeof row.level === 'string' ? row.level.toLowerCase() : '';
  const outcome = typeof row.outcome === 'string' ? row.outcome.toLowerCase() : '';
  const statusStr = typeof row.status === 'string' ? row.status.toLowerCase() : '';
  const statusNum = typeof row.status === 'number' ? row.status : (typeof row.statusCode === 'number' ? row.statusCode : null);
  const eventStr = [row.event, row.kind].filter(v => typeof v === 'string').join(' ');
  const errField = typeof row.error === 'string'
    ? row.error
    : (row.error && typeof row.error === 'object' && typeof row.error.message === 'string' ? row.error.message : '');
  const reason = typeof row.reason === 'string'
    ? row.reason
    : (typeof row.detail?.reason === 'string' ? row.detail.reason : '');
  const code = typeof row.code === 'string'
    ? row.code
    : (typeof row.detail?.code === 'string' ? row.detail.code : '');
  const message = typeof row.message === 'string'
    ? row.message
    : (typeof row.detail?.message === 'string' ? row.detail.message : '');

  const isError = ERROR_LEVELS.has(level)
    || ERROR_OUTCOMES.has(outcome)
    || ERROR_OUTCOMES.has(statusStr)
    || (statusNum !== null && statusNum >= 400)
    || row.ok === false
    || Boolean(errField.trim())
    || (Boolean(eventStr) && ERROR_EVENT_RE.test(eventStr))
    || (Boolean(reason.trim()) && !HEALTHY_OUTCOMES.has(outcome) && row.ok !== true);

  if (!isError) return null;

  const parts = [];
  for (const candidate of [reason, code, errField, message]) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (parts.some(existing => existing === trimmed || existing.includes(trimmed))) continue;
    parts.push(trimmed);
  }
  const rawText = parts.length > 0 ? parts.join(': ') : (eventStr || outcome || statusStr || 'unknown_error');
  const slot = normalizeSlotValue(row.slot ?? row.slot_id ?? row.slotId ?? row.detail?.slot) ?? defaultSlot;

  return { tsMs, rawText, slot };
}

function extractPlainError(line, defaultSlot) {
  let tsMs = null;
  let rest = line;

  const leadingTs = rest.match(LEADING_TS_RE);
  if (leadingTs) {
    tsMs = parseTimestampMs(leadingTs[1]);
    rest = rest.slice(leadingTs[0].length);
  } else {
    const embeddedTs = rest.match(/\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
    if (embeddedTs) tsMs = parseTimestampMs(embeddedTs[1]);
  }

  // Strip benign zero-error counters before testing for error keywords.
  const withoutZeroNoise = rest.replace(ZERO_ERROR_NOISE_RE, '');
  if (!PLAIN_ERROR_RE.test(withoutZeroNoise)) return null;

  const strippedLevel = rest.replace(LEADING_LEVEL_RE, '').trim();
  const rawText = strippedLevel || rest.trim() || line.trim();

  let slot = defaultSlot;
  if (!slot) {
    const inlineSlot = line.match(/\b(?:slot[=:\s]+)(s?\d+|[a-z0-9_-]{1,24})\b/i);
    if (inlineSlot) slot = normalizeSlotValue(inlineSlot[1]);
  }

  return { tsMs, rawText, slot };
}

function sortSignaturesDesc(a, b) {
  if (b.count !== a.count) return b.count - a.count;
  const aTs = a.lastSeen ? Date.parse(a.lastSeen) : -Infinity;
  const bTs = b.lastSeen ? Date.parse(b.lastSeen) : -Infinity;
  if (bTs !== aTs) return bTs - aTs;
  return compare(a.signature, b.signature);
}

function createCollectorState({ sinceMs, nowMs, maxUniqueSignatures = DEFAULT_MAX_UNIQUE_SIGNATURES }) {
  return {
    sinceMs,
    nowMs,
    maxUniqueSignatures,
    totalLines: 0,
    matchedLines: 0,
    groups: new Map(),
  };
}

function processLine(state, rawLine, defaultSlot) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  state.totalLines += 1;

  let extracted = null;
  if (trimmed.startsWith('{')) {
    let parsed = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      // Corrupt JSON line: tolerate without crashing or fabricating errors.
      return;
    }
    extracted = extractJsonError(parsed, defaultSlot);
  } else {
    extracted = extractPlainError(rawLine, defaultSlot);
  }

  if (!extracted) return;

  const { tsMs, rawText, slot } = extracted;
  if (tsMs !== null && (tsMs < state.sinceMs || tsMs > state.nowMs)) return;

  const { signature, template } = normalizeErrorSignature(rawText);
  if (!signature) return;

  state.matchedLines += 1;
  const iso = tsMs !== null ? new Date(tsMs).toISOString() : null;
  const safeSample = redactSecrets(rawText).replace(/\s+/g, ' ').trim().slice(0, MAX_SAMPLE_CHARS);

  let entry = state.groups.get(signature);
  if (!entry) {
    if (state.groups.size >= state.maxUniqueSignatures) return;
    entry = {
      signature,
      template,
      count: 0,
      firstSeen: iso,
      lastSeen: iso,
      slotSet: new Set(),
      sampleReason: safeSample,
    };
    state.groups.set(signature, entry);
  }

  entry.count += 1;
  if (iso !== null) {
    if (entry.firstSeen === null || iso < entry.firstSeen) entry.firstSeen = iso;
    if (entry.lastSeen === null || iso > entry.lastSeen) entry.lastSeen = iso;
  }
  if (slot) entry.slotSet.add(slot);
}

function finalizeCollectorState(state) {
  const signatures = [...state.groups.values()]
    .map(entry => ({
      signature: entry.signature,
      template: entry.template,
      count: entry.count,
      firstSeen: entry.firstSeen,
      lastSeen: entry.lastSeen,
      slots: [...entry.slotSet].sort(compare),
      sampleReason: entry.sampleReason,
    }))
    .sort(sortSignaturesDesc);

  return {
    totalLines: state.totalLines,
    matchedLines: state.matchedLines,
    signatures,
  };
}

function validateCollectOptions({
  sources,
  sinceMs,
  nowMs,
  maxLinesPerSource,
  maxBytesPerSource,
  maxUniqueSignatures,
}) {
  if (!Array.isArray(sources)) throw new TypeError('invalid_sources: expected array');
  if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs < 0) {
    throw new RangeError('invalid_since_ms: expected finite number >= 0');
  }
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || nowMs < 0) {
    throw new RangeError('invalid_now_ms: expected finite number >= 0');
  }
  if (sinceMs > nowMs) {
    throw new RangeError('invalid_time_window: sinceMs exceeds nowMs');
  }
  if (!Number.isSafeInteger(maxLinesPerSource) || maxLinesPerSource < 1) {
    throw new RangeError('invalid_max_lines_per_source: expected positive integer');
  }
  if (!Number.isSafeInteger(maxBytesPerSource) || maxBytesPerSource < 1) {
    throw new RangeError('invalid_max_bytes_per_source: expected positive integer');
  }
  if (!Number.isSafeInteger(maxUniqueSignatures) || maxUniqueSignatures < 1) {
    throw new RangeError('invalid_max_unique_signatures: expected positive integer');
  }
}

function normalizeSourceDescriptor(source) {
  if (typeof source === 'string') {
    if (!source.trim()) throw new TypeError('invalid_source: empty path');
    return { kind: 'file', path: source, slot: inferSlotFromPath(source) };
  }
  if (source === null || typeof source !== 'object' || Array.isArray(source)) {
    throw new TypeError('invalid_source: expected path string or source object');
  }
  const slot = normalizeSlotValue(source.slot) ?? inferSlotFromPath(source.path ?? source.name ?? '');
  if (typeof source.path === 'string') {
    if (!source.path.trim()) throw new TypeError('invalid_source: empty path');
    return { kind: 'file', path: source.path, slot };
  }
  if (Array.isArray(source.lines)) {
    if (!source.lines.every(item => typeof item === 'string')) {
      throw new TypeError('invalid_source: lines must be strings');
    }
    return { kind: 'lines', lines: source.lines, slot };
  }
  if (typeof source.content === 'string') {
    return { kind: 'lines', lines: source.content.split(/\r?\n/), slot };
  }
  throw new TypeError('invalid_source: expected path, lines, or content');
}

async function readFileBoundedAsync(filePath, maxLines, maxBytes, onLine) {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`symlink_rejected: ${filePath}`);
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`not_regular_file: ${filePath}`);

    const stream = handle.createReadStream({ highWaterMark: 16 * 1024, autoClose: false });
    let pendingChunks = [];
    let pendingBytes = 0;
    let linesRead = 0;
    let totalBytesRead = 0;
    let truncatedLine = false;

    const flushLine = () => {
      const buf = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
      pendingChunks = [];
      pendingBytes = 0;
      truncatedLine = false;
      linesRead += 1;
      onLine(buf.toString('utf8'));
    };

    try {
      for await (const rawChunk of stream) {
        if (totalBytesRead >= maxBytes || linesRead >= maxLines) {
          stream.destroy();
          break;
        }
        const remaining = maxBytes - totalBytesRead;
        const chunk = rawChunk.length > remaining ? rawChunk.subarray(0, remaining) : rawChunk;
        totalBytesRead += chunk.length;

        let offset = 0;
        while (offset < chunk.length && linesRead < maxLines) {
          const nl = chunk.indexOf(10, offset);
          const end = nl === -1 ? chunk.length : nl;
          if (!truncatedLine && end > offset) {
            const take = Math.min(end - offset, MAX_LINE_BYTES - pendingBytes);
            if (take > 0) {
              pendingChunks.push(chunk.subarray(offset, offset + take));
              pendingBytes += take;
            }
            if (pendingBytes >= MAX_LINE_BYTES) truncatedLine = true;
          }
          if (nl === -1) {
            offset = chunk.length;
          } else {
            flushLine();
            offset = nl + 1;
          }
        }
        if (linesRead >= maxLines || totalBytesRead >= maxBytes) {
          stream.destroy();
          break;
        }
      }
    } finally {
      if (!stream.destroyed) stream.destroy();
    }

    if (linesRead < maxLines && pendingBytes > 0) {
      flushLine();
    }
  } finally {
    await handle.close();
  }
}

function readFileBoundedSync(filePath, maxLines, maxBytes, onLine) {
  let fd;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === 'ELOOP') throw new Error(`symlink_rejected: ${filePath}`);
    throw error;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error(`not_regular_file: ${filePath}`);

    const chunkBuf = Buffer.allocUnsafe(16 * 1024);
    let pendingChunks = [];
    let pendingBytes = 0;
    let linesRead = 0;
    let totalBytesRead = 0;
    let truncatedLine = false;

    const flushLine = () => {
      const buf = pendingChunks.length === 1 ? pendingChunks[0] : Buffer.concat(pendingChunks);
      pendingChunks = [];
      pendingBytes = 0;
      truncatedLine = false;
      linesRead += 1;
      onLine(buf.toString('utf8'));
    };

    while (linesRead < maxLines && totalBytesRead < maxBytes) {
      const toRead = Math.min(chunkBuf.length, maxBytes - totalBytesRead);
      const bytesRead = readSync(fd, chunkBuf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalBytesRead += bytesRead;
      const chunk = Buffer.from(chunkBuf.subarray(0, bytesRead));
      let offset = 0;
      while (offset < chunk.length && linesRead < maxLines) {
        const nl = chunk.indexOf(10, offset);
        const end = nl === -1 ? chunk.length : nl;
        if (!truncatedLine && end > offset) {
          const take = Math.min(end - offset, MAX_LINE_BYTES - pendingBytes);
          if (take > 0) {
            pendingChunks.push(chunk.subarray(offset, offset + take));
            pendingBytes += take;
          }
          if (pendingBytes >= MAX_LINE_BYTES) truncatedLine = true;
        }
        if (nl === -1) {
          offset = chunk.length;
        } else {
          flushLine();
          offset = nl + 1;
        }
      }
    }

    if (linesRead < maxLines && pendingBytes > 0) {
      flushLine();
    }
  } finally {
    closeSync(fd);
  }
}

export async function collectErrorSignatures({
  sources = [],
  sinceMs = 0,
  nowMs = Date.now(),
  maxLinesPerSource = 2000,
  maxBytesPerSource = DEFAULT_MAX_BYTES_PER_SOURCE,
  maxUniqueSignatures = DEFAULT_MAX_UNIQUE_SIGNATURES,
} = {}) {
  validateCollectOptions({
    sources,
    sinceMs,
    nowMs,
    maxLinesPerSource,
    maxBytesPerSource,
    maxUniqueSignatures,
  });
  const descriptors = sources.map(normalizeSourceDescriptor);
  const state = createCollectorState({ sinceMs, nowMs, maxUniqueSignatures });

  for (const desc of descriptors) {
    if (desc.kind === 'lines') {
      const bound = Math.min(desc.lines.length, maxLinesPerSource);
      let bytesConsumed = 0;
      for (let i = 0; i < bound && bytesConsumed < maxBytesPerSource; i += 1) {
        const boundedLine = desc.lines[i].slice(0, Math.min(MAX_LINE_BYTES, maxBytesPerSource - bytesConsumed));
        bytesConsumed += Buffer.byteLength(boundedLine, 'utf8') + 1;
        processLine(state, boundedLine, desc.slot);
      }
    } else {
      await readFileBoundedAsync(
        desc.path,
        maxLinesPerSource,
        maxBytesPerSource,
        line => processLine(state, line, desc.slot),
      );
    }
  }

  return finalizeCollectorState(state);
}

export function collectErrorSignaturesSync({
  sources = [],
  sinceMs = 0,
  nowMs = Date.now(),
  maxLinesPerSource = 2000,
  maxBytesPerSource = DEFAULT_MAX_BYTES_PER_SOURCE,
  maxUniqueSignatures = DEFAULT_MAX_UNIQUE_SIGNATURES,
} = {}) {
  validateCollectOptions({
    sources,
    sinceMs,
    nowMs,
    maxLinesPerSource,
    maxBytesPerSource,
    maxUniqueSignatures,
  });
  const descriptors = sources.map(normalizeSourceDescriptor);
  const state = createCollectorState({ sinceMs, nowMs, maxUniqueSignatures });

  for (const desc of descriptors) {
    if (desc.kind === 'lines') {
      const bound = Math.min(desc.lines.length, maxLinesPerSource);
      let bytesConsumed = 0;
      for (let i = 0; i < bound && bytesConsumed < maxBytesPerSource; i += 1) {
        const boundedLine = desc.lines[i].slice(0, Math.min(MAX_LINE_BYTES, maxBytesPerSource - bytesConsumed));
        bytesConsumed += Buffer.byteLength(boundedLine, 'utf8') + 1;
        processLine(state, boundedLine, desc.slot);
      }
    } else {
      readFileBoundedSync(
        desc.path,
        maxLinesPerSource,
        maxBytesPerSource,
        line => processLine(state, line, desc.slot),
      );
    }
  }

  return finalizeCollectorState(state);
}

const ACTION_RULES = [
  ['add_preflight_resource_guard', /\b(?:enospc|no space left|disk|out of memory|oom|ram low|preflight_disk_low)\b/i],
  ['add_provider_fallback_or_backoff_guard', /\b(?:429|502|503|504|rate[\s_-]?limit|quota|unavailable|upstream)\b/i],
  ['add_timeout_and_retry_guard', /\b(?:timeout|timed?\s+out|etimedout|worker_working_timeout|hc_timeout)\b/i],
  ['add_transient_network_retry_guard', /\b(?:econnrefused|econnreset|socket hang up|fetch failed|enotfound|network)\b/i],
  ['add_deterministic_gate_regression_test', /\b(?:scope_fence|tamper|l1|l2|l3_|review_|agy_)\b/i],
  ['audit_permissions_and_credential_boundary', /\b(?:eacces|eperm|401|403|unauthorized|forbidden|redacted_pem)\b/i],
  ['add_preflight_workspace_check', /\b(?:enoent|dirty_worktree|branch_drift|worktree|git_canon)\b/i],
];

function classifySuggestedAction(text) {
  for (const [action, pattern] of ACTION_RULES) {
    if (pattern.test(text)) return action;
  }
  return 'add_regression_guard_and_triage';
}

export function rankFrictionToGuardCandidates(signatures, { minCount = 2, limit = 5 } = {}) {
  if (!Array.isArray(signatures)) throw new TypeError('invalid_signatures: expected array');
  if (!Number.isSafeInteger(minCount) || minCount < 1) {
    throw new RangeError('invalid_min_count: expected positive integer');
  }
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError('invalid_limit: expected non-negative integer');
  }

  const normalized = signatures.map(entry => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError('invalid_signature_entry: expected object');
    }
    if (typeof entry.signature !== 'string' || !entry.signature.trim()) {
      throw new TypeError('invalid_signature_entry: missing signature');
    }
    if (!Number.isSafeInteger(entry.count) || entry.count < 0) {
      throw new TypeError('invalid_signature_entry: invalid count');
    }
    const lastSeen = entry.lastSeen == null ? null : (Number.isFinite(Date.parse(entry.lastSeen)) ? new Date(entry.lastSeen).toISOString() : null);
    const slots = Array.isArray(entry.slots)
      ? [...new Set(entry.slots
          .filter(s => typeof s === 'string')
          .map(s => redactSecrets(s).replace(/\s+/g, ' ').trim().slice(0, 32))
          .filter(Boolean))].sort(compare)
      : [];
    const safeTemplate = redactSecrets(typeof entry.template === 'string' ? entry.template : (typeof entry.sampleReason === 'string' ? entry.sampleReason : entry.signature))
      .replace(/\s+/g, ' ')
      .trim();

    return {
      signature: redactSecrets(entry.signature).replace(/\s+/g, ' ').trim(),
      count: entry.count,
      lastSeen,
      slots,
      safeTemplate,
    };
  });

  return normalized
    .filter(entry => entry.count >= minCount)
    .sort(sortSignaturesDesc)
    .slice(0, limit)
    .map(entry => {
      const suggestedAction = classifySuggestedAction(entry.safeTemplate);
      const slotNote = entry.slots.length > 0 ? ` across ${entry.slots.join(', ')}` : '';
      const snippet = entry.safeTemplate.length > 120 ? `${entry.safeTemplate.slice(0, 117)}...` : entry.safeTemplate;
      return {
        signature: entry.signature,
        count: entry.count,
        slots: entry.slots,
        suggestedAction,
        summary: `Recurring error (${entry.count}x${slotNote}): ${snippet}`,
      };
    });
}

export async function discoverStateRootSources(stateRoot) {
  if (typeof stateRoot !== 'string' || !stateRoot.trim()) {
    throw new TypeError('invalid_state_root: expected non-empty path');
  }
  const rootStat = await lstat(stateRoot);
  if (rootStat.isSymbolicLink()) throw new Error(`symlink_escape_rejected: ${stateRoot}`);
  if (!rootStat.isDirectory()) throw new Error(`invalid_state_root: not a directory (${stateRoot})`);

  const canonicalRoot = await realpath(stateRoot);
  const sources = [];
  const topEntries = (await readdir(canonicalRoot)).sort(compare);

  for (const name of topEntries) {
    const fullPath = join(canonicalRoot, name);
    const st = await lstat(fullPath);
    if (st.isSymbolicLink()) {
      throw new Error(`symlink_escape_rejected: ${fullPath}`);
    }
    if (st.isFile() && LOG_FILE_RE.test(name)) {
      sources.push({ path: fullPath, slot: inferSlotFromName(name) });
    } else if (st.isDirectory()) {
      const dirSlot = inferSlotFromName(name);
      const children = (await readdir(fullPath)).sort(compare);
      for (const childName of children) {
        const childPath = join(fullPath, childName);
        const childStat = await lstat(childPath);
        if (childStat.isSymbolicLink()) {
          throw new Error(`symlink_escape_rejected: ${childPath}`);
        }
        if (childStat.isFile() && LOG_FILE_RE.test(childName)) {
          sources.push({ path: childPath, slot: inferSlotFromName(childName) ?? dirSlot });
        }
      }
    }
  }

  return { canonicalRoot, sources };
}

function formatTextDigest(report) {
  const lines = [
    `Error Signature Watchdog (${report.schema})`,
    `Sources: ${report.sourcesScanned} | Lines: ${report.totalLines} | Matched: ${report.matchedLines} | Unique: ${report.signatures.length}`,
  ];
  if (report.candidates.length === 0) {
    lines.push('Friction-to-guard candidates: none');
  } else {
    lines.push('Friction-to-guard candidates:');
    for (const c of report.candidates) {
      lines.push(`- [${c.signature}] ${c.summary} -> ${c.suggestedAction}`);
    }
  }
  return lines.join('\n') + '\n';
}

const usage = `df-error-watchdog --state-root DIR [--json] [--since ISO] [--now ISO] [--min-count N] [--limit N] [--max-lines N]
Read-only zero-LLM error-signature watchdog and friction-to-guard ranker.`;

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values: v } = parseArgs({
      options: {
        'state-root': { type: 'string' },
        json: { type: 'boolean' },
        since: { type: 'string' },
        now: { type: 'string' },
        'min-count': { type: 'string' },
        limit: { type: 'string' },
        'max-lines': { type: 'string' },
        help: { type: 'boolean' },
      },
    });

    if (v.help) {
      await pipeline([`${usage}\n`], process.stdout);
    } else {
      if (!v['state-root']) throw new Error(usage);
      const nowMs = v.now === undefined ? Date.now() : Date.parse(v.now);
      if (!Number.isFinite(nowMs) || nowMs < 0) throw new Error('invalid_now_iso');
      const sinceMs = v.since === undefined ? 0 : Date.parse(v.since);
      if (!Number.isFinite(sinceMs) || sinceMs < 0) throw new Error('invalid_since_iso');
      const minCount = v['min-count'] === undefined ? 2 : Number(v['min-count']);
      const limit = v.limit === undefined ? 5 : Number(v.limit);
      const maxLinesPerSource = v['max-lines'] === undefined ? 2000 : Number(v['max-lines']);

      const { canonicalRoot, sources } = await discoverStateRootSources(v['state-root']);
      const collected = await collectErrorSignatures({ sources, sinceMs, nowMs, maxLinesPerSource });
      const candidates = rankFrictionToGuardCandidates(collected.signatures, { minCount, limit });
      const report = {
        schema: WATCHDOG_SCHEMA,
        readOnly: true,
        stateRoot: canonicalRoot,
        sourcesScanned: sources.length,
        totalLines: collected.totalLines,
        matchedLines: collected.matchedLines,
        signatures: collected.signatures,
        candidates,
      };
      const output = v.json ? `${JSON.stringify(report)}\n` : formatTextDigest(report);
      await pipeline([output], process.stdout);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
