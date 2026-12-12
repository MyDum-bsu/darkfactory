// Worker session usage extractor: recovers real token counts and cost from
// local CLI session artifacts (pi JSONL sessions, devin export output,
// antigravity transcripts). Strictly fail-open — missing files, malformed
// lines, and subprocess failures degrade to an explicit unavailable result
// and never throw, so callers can treat usage as best-effort evidence.

import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseWorkerUsageOutput } from './telemetry.mjs';

const execFileAsync = promisify(execFile);

const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

const unavailable = reason => ({ unavailable: true, reason });

function validSessionId(sessionId) {
  // The character class admits dots, so the bare traversal segments '.' and
  // '..' need an explicit reject. Longer dot-only names such as '...' are
  // ordinary path components and remain valid session ids.
  return typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId) && sessionId !== '.' && sessionId !== '..';
}

function normalizeProvider(provider) {
  const key = typeof provider === 'string' ? provider.toLowerCase().trim() : '';
  if (key === 'pi') return 'pi';
  if (key === 'devin' || key === 'acp-devin') return 'devin';
  if (key === 'agy' || key === 'acp-antigravity-acp') return 'agy';
  return null;
}

// Finite non-negative numbers only; anything else means the provider never
// reported the field and it must not become an invented zero.
const token = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
const sum = (a, b) => a === null && b === null ? null : (a ?? 0) + (b ?? 0);

// Pi encodes the session worktree as `--` + path with slashes as dashes +
// `--`; the leading slash collapses into the wrapping dashes, so the absolute
// path /home/user/x becomes --home-user-x-- (matches real session dirs).
function encodePiWorktree(worktree) {
  return `--${worktree.replace(/\//g, '-').replace(/^-+/, '')}--`;
}

const matchesSessionFile = (name, sessionId) =>
  name === `${sessionId}.jsonl` || name.endsWith(`_${sessionId}.jsonl`);

async function matchingFilesIn(dir, sessionId) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  return entries
    .filter(entry => entry.isFile() && matchesSessionFile(entry.name, sessionId))
    .map(entry => join(dir, entry.name));
}

// Encoded worktree directory first; only when it is missing or matchless scan
// every direct subdirectory plus the flat files of the sessions root.
async function findPiSessionFiles(root, worktree, sessionId) {
  if (typeof worktree === 'string' && worktree.length > 0) {
    const primary = await matchingFilesIn(join(root, encodePiWorktree(worktree)), sessionId);
    if (primary.length > 0) return primary;
  }
  const entries = await readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) return [];
  const found = [];
  for (const entry of entries) {
    if (entry.isFile() && matchesSessionFile(entry.name, sessionId)) {
      found.push(join(root, entry.name));
    } else if (entry.isDirectory()) {
      found.push(...await matchingFilesIn(join(root, entry.name), sessionId));
    }
  }
  return found;
}

// One JSONL line contributes at most once: rows are keyed by their unique id,
// falling back to the line position when pi omits it, so rewritten duplicate
// rows never double-count while distinct turns of one session still sum.
function accumulatePiLine(acc, object, key) {
  const message = object?.message;
  if (message?.role !== 'assistant') return;
  const usage = message.usage;
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return;
  if (acc.seen.has(key)) return;
  const input = token(usage.input);
  const output = token(usage.output);
  const cacheRead = token(usage.cacheRead);
  const cacheWrite = token(usage.cacheWrite);
  const reasoning = token(usage.reasoning);
  const cost = token(usage.cost?.total);
  if ([input, output, cacheRead, cacheWrite, reasoning, cost].every(value => value === null)) return;
  const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
  acc.seen.add(key);
  acc.rows += 1;
  acc.input = sum(acc.input, input);
  acc.output = sum(acc.output, output);
  acc.cached = sum(acc.cached, cached);
  acc.reasoning = sum(acc.reasoning, reasoning);
  acc.cost = sum(acc.cost, cost);
}

async function extractPiUsage({ sessionId, worktree, homeDir }) {
  const root = join(homeDir, '.pi/agent/sessions');
  const files = await findPiSessionFiles(root, worktree, sessionId);
  if (files.length === 0) return unavailable('session_not_found');
  const acc = { seen: new Set(), rows: 0, input: null, output: null, cached: null, reasoning: null, cost: null };
  for (const [fileIndex, file] of files.entries()) {
    const text = await readFile(file, 'utf8').catch(() => null);
    if (typeof text !== 'string') continue;
    text.split(/\r?\n/).forEach((line, lineIndex) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let object = null;
      try { object = JSON.parse(trimmed); } catch { object = null; }
      if (object === null || typeof object !== 'object') return;
      const key = typeof object.id === 'string' && object.id ? `id:${object.id}` : `line:${fileIndex}:${lineIndex}`;
      accumulatePiLine(acc, object, key);
    });
  }
  if (acc.rows === 0) return unavailable('usage_unavailable');
  return {
    input: acc.input,
    output: acc.output,
    cached: acc.cached,
    ...(acc.reasoning !== null && acc.reasoning > 0 ? { reasoning: acc.reasoning } : {}),
    ...(acc.cost !== null && acc.cost > 0 ? { cost_usd: acc.cost } : {}),
    source: 'pi_session_jsonl',
  };
}

// Default `devin export` subprocess: no shell, bounded time and output. The
// injectable hook keeps tests offline and may answer with a plain string or a
// `{ stdout }`-shaped result.
async function defaultExecDevinExport(sessionId, timeoutMs) {
  const { stdout } = await execFileAsync('devin', ['export', sessionId], {
    timeout: timeoutMs ?? 10000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

function exportText(raw) {
  if (typeof raw === 'string') return raw;
  if (raw !== null && typeof raw === 'object') {
    for (const key of ['stdout', 'text', 'output']) {
      if (typeof raw[key] === 'string') return raw[key];
    }
  }
  return null;
}

// parseWorkerUsageOutput already understands the providers' event shapes; on
// success only the source label is replaced with the extraction channel.
function adoptParsed(parsed, source) {
  if (parsed === null || typeof parsed !== 'object') return unavailable('usage_unavailable');
  if (parsed.unavailable === true) {
    return unavailable(typeof parsed.reason === 'string' && parsed.reason ? parsed.reason : 'usage_unavailable');
  }
  if (![parsed.input, parsed.output, parsed.cached].some(value => typeof value === 'number' && Number.isFinite(value))) {
    return unavailable('usage_unavailable');
  }
  return { ...parsed, source };
}

async function extractDevinUsage({ sessionId, execDevinExport, timeoutMs }) {
  const exec = typeof execDevinExport === 'function' ? execDevinExport : defaultExecDevinExport;
  let raw = null;
  try {
    raw = await exec(sessionId, timeoutMs);
  } catch {
    return unavailable('export_failed');
  }
  const text = exportText(raw);
  if (text === null || !text.trim()) return unavailable('usage_unavailable');
  return adoptParsed(parseWorkerUsageOutput({ text, provider: 'devin' }), 'devin_session_export');
}

async function extractAgyUsage({ sessionId, homeDir }) {
  const transcript = join(homeDir, '.gemini/antigravity-cli/brain', sessionId,
    '.system_generated/logs/transcript.jsonl');
  const text = await readFile(transcript, 'utf8').catch(() => null);
  if (typeof text !== 'string') return unavailable('session_not_found');
  return adoptParsed(parseWorkerUsageOutput({ text, provider: 'agy' }), 'agy_transcript');
}

// Best-effort usage recovery for one worker session. Never throws: every
// failure mode — invalid input, unsupported provider, missing artifacts,
// subprocess errors, or an unexpected internal defect — is reported as an
// explicit unavailable result with a descriptive reason.
export async function extractWorkerSessionUsage(args = {}) {
  try {
    // Destructuring inside the guard keeps even a null argument object fail-open.
    const { provider, sessionId, worktree, homeDir, execDevinExport, timeoutMs } = args ?? {};
    if (!validSessionId(sessionId)) return unavailable('invalid_session_id');
    const kind = normalizeProvider(provider);
    if (kind === null) return unavailable('unsupported_provider');
    const home = typeof homeDir === 'string' && homeDir ? homeDir : homedir();
    if (kind === 'pi') return await extractPiUsage({ sessionId, worktree, homeDir: home });
    if (kind === 'devin') return await extractDevinUsage({ sessionId, execDevinExport, timeoutMs });
    return await extractAgyUsage({ sessionId, homeDir: home });
  } catch {
    return unavailable('usage_unavailable');
  }
}
