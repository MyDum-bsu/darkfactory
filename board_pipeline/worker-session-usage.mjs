// Worker session usage extractor: recovers real token counts and cost from
// local CLI session artifacts (pi JSONL sessions, devin export output,
// antigravity transcripts). Strictly fail-open — missing files, malformed
// lines, and subprocess failures degrade to an explicit unavailable result
// and never throw, so callers can treat usage as best-effort evidence.

import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readdir, realpath, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { devinExportUsage, parseWorkerUsageOutput } from './telemetry.mjs';

const execFileAsync = promisify(execFile);

// Private, controller-derived paths only. A replaced file, FIFO, link,
// excessive output or a partial write is missing telemetry, never a hold.
async function sessionText(file) {
  if (await realpath(file).catch(() => null) !== file) return null;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1 ||
        st.size < 1 || st.size > 16 * 1024 * 1024) return null;
    const data = Buffer.alloc(st.size);
    const read = await handle.read(data, 0, st.size, 0);
    if (read.bytesRead !== st.size || (await handle.stat()).size !== st.size) return null;
    return data.toString('utf8');
  } finally { await handle.close(); }
}

// A one-way accounting key. No session ID from an export becomes a
// capability to resume, stop a worker or authorize any factory effect.
function usageKey(provider, id) {
  return createHash('sha256').update(JSON.stringify([provider, id])).digest('hex');
}

async function workerExportTotals(file) {
  try {
    const doc = JSON.parse(await sessionText(file));
    if (doc?.schema_version !== 'ATIF-v1.7' || doc.agent?.name !== 'devin' ||
        typeof doc.session_id !== 'string' || !doc.session_id || !Array.isArray(doc.steps)) return null;
    const counts = devinExportUsage(doc);
    return counts && { usage: { ...counts, source: 'devin_session_export' },
      usageKey: usageKey('devin', doc.session_id) };
  } catch { return null; }
}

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
  if (acc.seen.has(key)) return;
  const usage = message.usage;
  acc.missing.add(key);
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return;
  const input = token(usage.input);
  const output = token(usage.output);
  const cacheRead = token(usage.cacheRead);
  const cacheWrite = token(usage.cacheWrite);
  const reasoning = token(usage.reasoning);
  const cost = token(usage.cost?.total);
  if ([input, output, cacheRead, cacheWrite, reasoning, cost].every(value => value === null)) return;
  const cached = (cacheRead ?? 0) + (cacheWrite ?? 0);
  if (input !== null && output !== null && cacheRead !== null) acc.missing.delete(key);
  acc.seen.add(key);
  acc.rows += 1;
  acc.input = sum(acc.input, input);
  acc.output = sum(acc.output, output);
  acc.cached = sum(acc.cached, cached);
  acc.cacheWrite = sum(acc.cacheWrite ?? null, cacheWrite);
  acc.reasoning = sum(acc.reasoning, reasoning);
  acc.cost = sum(acc.cost, cost);
}

async function extractPiUsage({ sessionId, worktree, homeDir, exactWorktree }) {
  const root = join(homeDir, '.pi/agent/sessions');
  const files = exactWorktree ? await matchingFilesIn(join(root, encodePiWorktree(worktree)), sessionId)
    : await findPiSessionFiles(root, worktree, sessionId);
  if (exactWorktree && files.length > 1) return unavailable('ambiguous_worker_session');
  if (files.length === 0) return unavailable('session_not_found');
  const acc = { seen: new Set(), missing: new Set(), rows: 0, input: null, output: null, cached: null, reasoning: null, cost: null };
  for (const [fileIndex, file] of files.entries()) {
    const text = await sessionText(file).catch(() => null);
    if (typeof text !== 'string') { acc.malformed = true; continue; }
    text.split(/\r?\n/).forEach((line, lineIndex) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let object = null;
      try { object = JSON.parse(trimmed); } catch { object = null; }
      if (object === null || typeof object !== 'object') { acc.malformed = true; return; }
      const key = typeof object.id === 'string' && object.id ? `id:${object.id}` : `line:${fileIndex}:${lineIndex}`;
      accumulatePiLine(acc, object, key);
    });
  }
  if (acc.rows === 0) return unavailable('usage_unavailable');
  return {
    ...(exactWorktree && (acc.malformed || acc.missing.size) ? { incomplete: true } : {}),
    input: acc.input,
    output: acc.output,
    cached: acc.cached,
    ...(acc.cacheWrite > 0 ? { cacheWrite: acc.cacheWrite } : {}),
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
  const text = await sessionText(transcript).catch(() => null);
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
    if (!validSessionId(sessionId) || sessionId.startsWith('-')) return unavailable('invalid_session_id');
    const kind = normalizeProvider(provider);
    if (kind === null) return unavailable('unsupported_provider');
    const home = typeof homeDir === 'string' && homeDir ? homeDir : homedir();
    if (kind === 'pi') return await extractPiUsage({ sessionId, worktree, homeDir: home, exactWorktree: args.exactWorktree });
    if (kind === 'devin') return await extractDevinUsage({ sessionId, execDevinExport, timeoutMs });
    return await extractAgyUsage({ sessionId, homeDir: home });
  } catch {
    return unavailable('usage_unavailable');
  }
}

function validRecoveredUsage(usage) {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage) || usage.unavailable === true) return false;
  // Nullish counters are unreported; every non-nullish counter must be a
  // non-negative finite number, and one corrupt sibling invalidates the object.
  const counters = ['input', 'output', 'cached'].filter(key => usage[key] !== undefined && usage[key] !== null);
  return counters.length > 0 && counters.every(key => typeof usage[key] === 'number' &&
    Number.isFinite(usage[key]) && usage[key] >= 0);
}

async function recoverHcSessionUsage({ state, usage, sessionId, executor, input, extractSessionUsage, homeDir }) {
  if (!['idle', 'done', 'exited'].includes(state) ||
      !(usage === undefined || usage?.unavailable === true) ||
      typeof sessionId !== 'string' || sessionId === '') return usage;
  const fallback = usage ?? { unavailable: true, reason: 'usage_unavailable' };
  try {
    const extractFn = extractSessionUsage ?? extractWorkerSessionUsage;
    const recovered = await extractFn({ provider: executor ?? input.executor?.provider,
      sessionId, worktree: input.worktree, homeDir,
      ...(executor === 'pi' ? { exactWorktree: true } : {}) });
    return validRecoveredUsage(recovered) ? recovered : fallback;
  } catch {
    return fallback;
  }
}

// An HC label binds a new meter to each launch, including fresh rework on
// the same terminal name. Only the controller can choose a destination.
function hcMeter(root, runtimeId, command, id) {
  if (!root || typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) return null;
  if (command === 'pi') return { id, args: ['--session-id', id] };
  if (command !== 'devin') return null;
  const file = join(root, `.usage-${runtimeId}-${id}.json`);
  return { id, file, args: ['--export', file] };
}

export function createHcUsageMeter({ usageRoot, extractSessionUsage, homeDir }) {
  const exportsByRuntime = new Map();
  async function clearExport(id) {
    const file = exportsByRuntime.get(id);
    if (file) await unlink(file).catch(() => {});
    exportsByRuntime.delete(id);
  }

  async function opened(runtimeId, meter) {
    if (meter?.file) {
      await clearExport(runtimeId);
      exportsByRuntime.set(runtimeId, meter.file);
    }
  }

  async function sample({ owned, runtimeId, state, sessionId, input, terminal, executor, tail, args }) {
    const hasUsageEvidence = typeof tail === 'string' && tail !== '' ||
      Array.isArray(terminal?.events) && terminal.events.length > 0 ||
      terminal?.usage !== null && typeof terminal?.usage === 'object' ||
      ['stdout', 'stderr', 'output', 'text'].some(key => typeof terminal?.[key] === 'string' && terminal[key] !== '');
    let usage;
    if (['idle', 'done', 'exited'].includes(state) && hasUsageEvidence) {
      try {
        // Production PTY text can echo arbitrary source code. Count provider
        // metadata, never JSON printed by a shell in the checkout.
        usage = usageRoot
          ? parseWorkerUsageOutput({ events: terminal?.events, terminal: { usage: terminal?.usage }, provider: executor })
          : parseWorkerUsageOutput({ text: tail ?? '', events: terminal?.events, terminal, provider: executor });
      } catch {
        usage = { unavailable: true, reason: 'usage_unavailable' };
      }
    }
    let meterKey;
    if (owned && ['idle', 'done', 'exited'].includes(state)) {
      const meter = hcMeter(usageRoot, runtimeId, executor, terminal.labels['darkfactory.usage']);
      const matched = meter && args?.some((arg, i) => arg === meter.args[0] && args[i + 1] === meter.args[1]);
      if (matched && meter.file) {
        exportsByRuntime.set(runtimeId, meter.file);
        const sample = await workerExportTotals(meter.file);
        if (sample) {
          usage = sample.usage;
          meterKey = sample.usageKey;
          // --export rewrites the full ATIF document after each turn.
          await clearExport(runtimeId);
        }
      } else {
        // Provider conversation metadata is usable for measurement only.
        // Never turn it into a named-resume argument.
        const agy = usageRoot && executor === 'agy' && typeof terminal.conversation_id === 'string' &&
          /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(terminal.conversation_id) ? terminal.conversation_id : undefined;
        const id = matched && executor === 'pi' ? meter.id : sessionId ?? agy;
        const recovered = await recoverHcSessionUsage({ state, usage, sessionId: id, executor, input, extractSessionUsage, homeDir });
        if (recovered !== usage && validRecoveredUsage(recovered)) meterKey = usageKey(executor, id);
        usage = recovered;
      }
      if (usageRoot) usage ??= { unavailable: true, reason: 'usage_unavailable' };
    }
    if (usageRoot && !owned) usage = undefined;
    return { ...(usage === undefined ? {} : { usage }), ...(meterKey ? { usageKey: meterKey } : {}) };
  }
  return {
    plan: (runtimeId, command, id) => hcMeter(usageRoot, runtimeId, command, id),
    opened, clear: clearExport,
    observe: args => sample(args).catch(() => ({ usage: unavailable('usage_unavailable') })),
  };
}
