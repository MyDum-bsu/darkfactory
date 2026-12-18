// The Control Room aggregator owns the controller event socket and
// loopback HTTP/SSE server. DF_CONTROL_ROOM_PORT or --port overrides
// the default port 44110. Zero requests an ephemeral port.
//
// Read-only by default. Legacy owner actions require ownerWriteToken
// and ownerActions. Telegram uses separate credentials, local policy,
// a kill switch and private SQLite receipts. Only a separate local
// gateway can deliver intake to Board or Herdr. Both APIs check Origin
// and Host and limit request bodies to 16 KiB.
//
// Group by project, task, attempt and epoch. Combine controller events,
// read-only Board and thread observations, branch drift, network health
// and telemetry. Count distinct tasks per lead session.

import { execFile } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, unlink } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { normalizeEvent } from '../../board_pipeline/event-bus.mjs';
import { areScopesDisjoint, normalizeScopePattern } from '../../board_pipeline/scope-disjoint.mjs';
import { isAllowedHost, isAllowedOrigin, isAllowedFetchSite, sanitizeTerminalText,
  SECURITY_HEADERS } from './origin-guard.mjs';
import { killSwitchState } from './telegram-store.mjs';
import { miniappHandler, miniappConfig } from './miniapp.mjs';
import { telegramSurface } from './telegram-http.mjs';
import { createNetHealthMonitor } from './net-health.mjs';
import { createFinopsProvider } from './finops.mjs';
import { buildAdaptiveGatesSummary } from '../../board_pipeline/adaptive-gates.mjs';
import { BOARD_API_PATH, buildBoardColumns, buildBoardExplorer, createBoardObserver,
  createBranchDriftProvider, readBoardTasks, taskRepoId, textValue } from './board-observer.mjs';
import { boardId, readAttemptArtifacts, redact } from './attempt-artifacts.mjs';
import { DEFAULT_HILBERT_USAGE_PATH, buildActiveTrees, buildFleetTelemetry,
  buildUnifiedScorecard, createFleetHostsProvider, createHilbertTelemetryProvider,
  createModelsProvider, createTelemetryProvider, projectRunningCheckpoints, readControllerSlots,
  readEventsTail } from './telemetry-fleet.mjs';

export { BOARD_API_PATH, buildBoardExplorer, createBoardObserver, createBranchDriftProvider,
  loadBoardTasksFromApi, normalizeBoardBaseUrl } from './board-observer.mjs';
export { DEFAULT_HILBERT_USAGE_PATH, DEFAULT_TELEMETRY_DIR, EVENTS_TAIL_CHUNK_BYTES,
  EVENTS_TAIL_MAX_BYTES_PER_FILE, FLEET_MAX_FILE_BYTES, FLEET_STALE_MS, HILBERT_USAGE_MAX_BYTES,
  TELEMETRY_MAX_BYTES, TELEMETRY_MAX_FILES, buildActiveTrees, buildFleetTelemetry, buildRepoSlots,
  buildUnifiedScorecard, createFleetHostsProvider, createHilbertTelemetryProvider,
  createModelsProvider, createTelemetryProvider, normalizeFleetHost, parseHilbertUsageLines,
  readFleetTelemetryFiles } from './telemetry-fleet.mjs';

const execFileAsync = promisify(execFile);
const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(MODULE_DIR, 'web');

export const DEFAULT_PORT = 44110;
export const RING_LIMIT = 2000;
const TERMINAL = new Set(['done', 'hold', 'uncertain', 'lease_lost', 'completed']);
const MAX_SSE_CLIENTS = 32;
const MAX_BODY_BYTES = 0; // тело не читается никогда (GET/HEAD only)

const ACTIVE_WRITER_STATUSES = new Set(['running', 'rework']);
const SCOPE_FIELD_KEYS = Object.freeze(['allowed_paths', 'allowedPaths', 'scope']);
const WORKTREE_FIELD_KEYS = Object.freeze([
  'worktree',
  'worktreePath',
  'worktree_path',
  'environmentPath',
  'environment_path',
]);
const THREAD_ID_KEYS = Object.freeze(['threadId', 'thread_id', 'bb_thread_id', 'bbThreadId']);
const THREAD_MATCH_ID_KEYS = Object.freeze(['id', 'threadId', 'thread_id']);
const THREAD_MATCH_TASK_KEYS = Object.freeze(['task_id', 'taskId', 'card_id', 'cardId']);
const WORKTREE_FORBIDDEN_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\\~]/;
const BB_THREAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const INACTIVE_BB_THREAD_STATUSES = new Set([
  'archived', 'stopped', 'completed', 'closed', 'exited', 'failed', 'cancelled', 'canceled', 'done', 'terminated',
]);
const BB_SHOW_MAX_THREADS = 32;
const BB_SHOW_CONCURRENCY = 4;

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function readTaskId(raw) {
  if (raw == null) return null;
  return textValue(String(raw));
}

function matchesTaskId(raw, taskId) {
  return readTaskId(raw) === taskId;
}

function readFirstOwn(sources, keys) {
  for (const obj of sources) {
    if (!isPlainObject(obj)) continue;
    for (const key of keys) {
      if (Object.hasOwn(obj, key) && obj[key] != null) return obj[key];
    }
  }
  return undefined;
}

function normalizeWorktreePath(raw) {
  if (typeof raw !== 'string') return null;
  if (WORKTREE_FORBIDDEN_RE.test(raw) || raw.trim() !== raw) return null;
  if (!raw || raw.split('/').includes('..')) return null;
  const normalized = posix.normalize(raw).replace(/\/+$/, '');
  if (!normalized || normalized === '.') return null;
  return normalized;
}

function areWorktreesDistinct(wtA, wtB) {
  if (wtA.startsWith('/') !== wtB.startsWith('/')) return false;
  if (wtA === wtB) return false;
  if (wtB.startsWith(`${wtA}/`) || wtA.startsWith(`${wtB}/`)) return false;
  return true;
}

function normalizeScopeList(raw) {
  const entries = typeof raw === 'string' ? raw.split(',') : (Array.isArray(raw) ? raw : []);
  const seen = new Set();
  for (const item of entries) {
    const clean = normalizeScopePattern(item);
    if (clean !== null) seen.add(sanitizeTerminalText(clean));
  }
  return [...seen];
}

function findMatchingBoardTask(taskList, taskId, repoKey) {
  if (!taskId) return null;
  let match = null;
  for (const task of taskList) {
    if (!isPlainObject(task)) continue;
    if (!matchesTaskId(task.task_id ?? task.id, taskId)) continue;
    const repo = taskRepoId(task);
    if (repo && repo.toLowerCase() !== repoKey) continue;
    if (match !== null) return null;
    match = task;
  }
  return match;
}

function eventMatchesAttempt(ev, tree) {
  if (tree.attemptId && ev.attempt_id && String(ev.attempt_id) !== String(tree.attemptId)) return false;
  if (Number.isSafeInteger(tree.epoch) && Number.isSafeInteger(ev.epoch) && ev.epoch !== tree.epoch) return false;
  return true;
}

function collectTaskEventSources(eventList, taskId, repoKey, tree) {
  if (!taskId) return [];
  const sources = [];
  for (const ev of [...eventList].reverse()) {
    if (!isPlainObject(ev) || String(ev.kind ?? '').toLowerCase() === 'checkpoint') continue;
    if (!matchesTaskId(ev.task_id, taskId)) continue;
    const evRepo = textValue(readFirstOwn([ev.detail, ev], ['repo_id', 'repoId']));
    if (evRepo && evRepo.toLowerCase() !== repoKey) continue;
    if (!eventMatchesAttempt(ev, tree)) continue;
    if (isPlainObject(ev.detail)) sources.push(ev.detail);
    sources.push(ev);
  }
  return sources;
}

function threadMatchesKey(item, keys, expected) {
  if (!expected) return false;
  for (const key of keys) {
    if (matchesTaskId(item[key], expected)) return true;
  }
  return false;
}

function findThreadById(threadList, threadId) {
  for (const item of threadList) {
    if (isPlainObject(item) && threadMatchesKey(item, THREAD_MATCH_ID_KEYS, threadId)) return item;
  }
  return null;
}

function findMatchingThread(threadList, taskId, threadId) {
  if (!taskId) return null;
  if (threadId) {
    const byId = findThreadById(threadList, threadId);
    if (byId !== null) return byId;
  }
  let match = null;
  for (const item of threadList) {
    if (!isPlainObject(item)) continue;
    if (threadId && readFirstOwn([item], THREAD_MATCH_ID_KEYS) != null) continue;
    if (!threadMatchesKey(item, THREAD_MATCH_TASK_KEYS, taskId)) continue;
    if (match !== null) return null;
    match = item;
  }
  return match;
}

function readThreadWorktree(thread) {
  const fromField = readFirstOwn([thread], WORKTREE_FIELD_KEYS);
  if (fromField !== undefined) return fromField;
  return readFirstOwn([thread.environment], ['path']);
}

function resolveWorktree(liveSources, thread, fallbackSources, hasThreadId) {
  const fromLive = readFirstOwn(liveSources, WORKTREE_FIELD_KEYS);
  if (fromLive !== undefined) return fromLive;
  if (isPlainObject(thread)) return readThreadWorktree(thread);
  if (hasThreadId) return undefined;
  return readFirstOwn(fallbackSources, WORKTREE_FIELD_KEYS);
}

function resolveWriterMetadata(tree, { taskList, eventList, threadList, repoKey }) {
  const taskId = readTaskId(tree.taskId);
  const boardTask = findMatchingBoardTask(taskList, taskId, repoKey);
  const eventSources = collectTaskEventSources(eventList, taskId, repoKey, tree);
  const threadId = readTaskId(readFirstOwn([tree.worker, tree, ...eventSources, boardTask], THREAD_ID_KEYS));
  const thread = findMatchingThread(threadList, taskId, threadId);
  const boardLabels = isPlainObject(boardTask) ? boardTask.labels : null;

  const scope = readFirstOwn(
    [tree, tree.labels, tree.slot, boardTask, boardLabels, ...eventSources],
    SCOPE_FIELD_KEYS,
  );
  const rawWorktree = resolveWorktree(
    [tree, tree.slot, tree.worker, ...eventSources],
    thread,
    [tree.labels, boardTask, boardLabels],
    threadId !== null,
  );
  return { taskId, scope, worktree: normalizeWorktreePath(rawWorktree) };
}

function collectActiveRepoGroups(trees, lookup) {
  const counts = new Map();
  const groups = new Map();
  if (!Array.isArray(trees)) return { counts, groups };
  for (const tree of trees) {
    if (!isPlainObject(tree) || !ACTIVE_WRITER_STATUSES.has(tree.status)) continue;
    const repoId = textValue(tree.repoId);
    if (!repoId) continue;
    counts.set(repoId, (counts.get(repoId) ?? 0) + 1);
    const repoKey = repoId.toLowerCase();
    if (!groups.has(repoKey)) groups.set(repoKey, { repoId, items: [] });
    groups.get(repoKey).items.push(resolveWriterMetadata(tree, { ...lookup, repoKey }));
  }
  return { counts, groups };
}

function checkWriterPair(first, second, scopeOptions) {
  if (first.taskId === second.taskId) return 'duplicate task_id';
  if (!areWorktreesDistinct(first.worktree, second.worktree)) return 'shared, nested, or invalid worktree';
  if (!areScopesDisjoint(first.scope, second.scope, scopeOptions)) {
    return 'overlapping, hot-core, or invalid allowed_paths';
  }
  return null;
}

function findRepoConflictReason(items, scopeOptions) {
  for (const item of items) {
    if (!item.taskId) return 'missing task_id';
    if (item.worktree === null) return 'missing or invalid worktree';
  }
  for (const [i, first] of items.entries()) {
    for (let j = i + 1; j < items.length; j += 1) {
      const reason = checkWriterPair(first, items[j], scopeOptions);
      if (reason !== null) return reason;
    }
  }
  return null;
}

function formatDisjointSlotGroup(repoId, items) {
  return {
    repoId,
    count: items.length,
    taskIds: items.map(item => item.taskId),
    slots: items.map(item => ({
      taskId: item.taskId,
      worktree: sanitizeTerminalText(item.worktree),
      allowedPaths: normalizeScopeList(item.scope),
    })),
  };
}

// Classify active writers per repo_id. Concurrent writers on one repo suppress
// multiWriterWarnings only when every pair has proven disjoint scopes (via
// areScopesDisjoint) and distinct isolated worktrees; otherwise fail closed.
export function classifyRepoSlots(trees = [], options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const taskList = Array.isArray(opts.tasks) ? opts.tasks : [];
  const eventList = Array.isArray(opts.events) ? opts.events : [];
  const threadList = Array.isArray(opts.threads) ? opts.threads : [];
  const scopeOptions = opts.hotCorePaths === undefined ? {} : { hotCorePaths: opts.hotCorePaths };
  const { counts, groups } = collectActiveRepoGroups(trees, { taskList, eventList, threadList });
  const disjointParallelSlots = [];
  const multiWriterWarnings = [];

  for (const { repoId, items } of groups.values()) {
    if (items.length <= 1) continue;
    const failureReason = findRepoConflictReason(items, scopeOptions);
    if (failureReason === null) {
      disjointParallelSlots.push(formatDisjointSlotGroup(repoId, items));
    } else {
      multiWriterWarnings.push(
        `repo_id ${repoId} has ${items.length} active writers (${failureReason}); parallelize across repos or isolate disjoint scopes and worktrees`,
      );
    }
  }

  return {
    defaultMaxPerRepo: 1,
    activeByRepo: Object.fromEntries(counts),
    disjointParallelSlots,
    multiWriterWarnings,
  };
}

const jsonHeaders = extra => ({
  'Content-Type': 'application/json; charset=utf-8',
  ...SECURITY_HEADERS, ...extra });

// --- Authenticated Owner Write-API (fail-closed) ------------------------------
//
// Интерактивные действия владельца из Herdr Desktop/Mobile (и будущего
// Telegram/Iva-моста). Write API существует только когда заданы И
// ownerWriteToken, И ownerActions port — иначе любой POST /api/owner/*
// отвечает 403 write_api_disabled, сохраняя read-only дефолт. Bearer-токен
// сравнивается через SHA-256 + timingSafeEqual (constant-time, без утечки
// длины). Idempotency-дедупликация по (endpoint, taskId, idempotencyKey):
// повторный double-click или параллельная отправка из Herdr+Telegram
// возвращает закэшированный ответ без повторного вызова ownerActions.
export const OWNER_WRITE_MAX_BODY_BYTES = 16 * 1024;
export const OWNER_IDEMPOTENCY_TTL_MS = 600_000;
export const OWNER_IDEMPOTENCY_MAX_ENTRIES = 256;
const OWNER_TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const OWNER_ENDPOINTS = new Map([
  ['/api/owner/answer', 'answer'],
  ['/api/owner/answer-batch', 'answer'],
  ['/api/owner/unblock', 'unblock'],
  ['/api/owner/cancel', 'cancel'],
]);

function bearerTokenEqual(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string' ||
      !presented || !expected) return false;
  // SHA-256 выравнивает длину обеих сторон: timingSafeEqual не раскрывает
  // ни длину токена, ни позицию первого несовпадения.
  const a = createHash('sha256').update(presented, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export const OWNER_WRITE_BODY_TIMEOUT_MS = 10_000;

// Тело читается с жёстким потолком и коротким таймаутом. Переполнение или
// зависший поток отклоняются немедленно, а request разрушается: медленный
// клиент не может удерживать память/сокет Control Room неограниченно долго.
export function readRequestBody(req, limit, { onDestroy } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const destroyWith = error => {
      finish(reject, error);
      req.pause?.();
      // The HTTP caller may own a bounded close after flushing its rejection.
      try { if (onDestroy?.(error) === true) return; } catch { /* fall through to close */ }
      req.destroy();
    };
    const timer = setTimeout(() => {
      destroyWith(Object.assign(new Error('body_read_timeout'), { code: 'body_read_timeout' }));
    }, OWNER_WRITE_BODY_TIMEOUT_MS);
    timer.unref?.();
    req.on('data', chunk => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        destroyWith(Object.assign(new Error('body_too_large'), { code: 'body_too_large' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
    req.on('error', error => finish(reject, error));
  });
}

function extractBbThreadList(parsed) {
  const raw = Array.isArray(parsed)
    ? parsed
    : (isPlainObject(parsed) && Array.isArray(parsed.threads) ? parsed.threads : []);
  return raw.filter(isPlainObject);
}

function needsBbThreadHydration(item) {
  if (typeof item.id !== 'string' || !BB_THREAD_ID_RE.test(item.id)) return false;
  const status = String(item.status ?? item.state ?? '').trim().toLowerCase();
  if (INACTIVE_BB_THREAD_STATUSES.has(status)) return false;
  if (readFirstOwn([item], WORKTREE_FIELD_KEYS) !== undefined) return false;
  return !Object.hasOwn(item, 'environment');
}

function mergeBbThreadShow(item, shown) {
  if (!isPlainObject(shown)) return item;
  const shownThread = isPlainObject(shown.thread) ? shown.thread : null;
  const merged = shownThread ? { ...shownThread, ...item } : { ...item };
  if (Object.hasOwn(shown, 'environment')) merged.environment = shown.environment;
  const envPath = readFirstOwn([shown, shownThread], WORKTREE_FIELD_KEYS)
    ?? readFirstOwn([shown.environment], ['path']);
  if (envPath !== undefined) merged.environmentPath = envPath;
  return merged;
}

async function hydrateBbThread(item, exec) {
  try {
    const raw = await exec(['thread', 'show', item.id, '--json']);
    return mergeBbThreadShow(item, JSON.parse(raw));
  } catch {
    return item;
  }
}

async function hydrateBbThreads(items, exec, maxShow) {
  const showIndices = [];
  for (const [idx, item] of items.entries()) {
    if (showIndices.length >= maxShow) break;
    if (needsBbThreadHydration(item)) showIndices.push(idx);
  }
  if (!showIndices.length) return items;
  const hydrated = [...items];
  let cursor = 0;
  const worker = async () => {
    while (cursor < showIndices.length) {
      const idx = showIndices[cursor];
      cursor += 1;
      hydrated[idx] = await hydrateBbThread(items[idx], exec);
    }
  };
  await Promise.all(Array.from({ length: Math.min(BB_SHOW_CONCURRENCY, showIndices.length) }, worker));
  return hydrated;
}

// Read-only BB thread listing via CLI (`bb thread list --json`), hydrating
// active entries that omit worktree metadata via bounded `bb thread show`.
export async function loadBbThreadsFromCli({ execImpl, maxShow = BB_SHOW_MAX_THREADS } = {}) {
  const exec = execImpl ?? (async (args) =>
    (await execFileAsync('bb', args, { timeout: 9000 })).stdout);
  try {
    const out = await exec(['thread', 'list', '--json']);
    const items = extractBbThreadList(JSON.parse(out));
    return await hydrateBbThreads(items, exec, maxShow);
  } catch {
    return [];
  }
}

// Наблюдаемое состояние операторского kill-switch: валидный файл `run\n`
// означает false (стоп не включён); отсутствие, другое содержимое или ошибка
// чтения — true. Без настроенного пути состояние честно неизвестно (null).
export async function readKillSwitchState(path) {
  return killSwitchState(path);
}

const defaultStateDir = () => join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'darkfactory');
const noBoardProvider = async () => [];

const WEEKLY_AUDIT_MAX_BYTES = 1024 * 1024;

async function readWeeklyAuditEvidence(path) {
  if (typeof path !== 'string' || !path) return { evidence: null, diagnostic: null };
  let handle = null;
  try {
    const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
    handle = await open(path, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > WEEKLY_AUDIT_MAX_BYTES) {
      return { evidence: null, diagnostic: 'weekly_report_invalid' };
    }
    const buffer = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size || offset > WEEKLY_AUDIT_MAX_BYTES) {
      return { evidence: null, diagnostic: 'weekly_report_invalid' };
    }
    let report;
    try {
      report = JSON.parse(buffer.subarray(0, offset).toString('utf8'));
    } catch {
      return { evidence: null, diagnostic: 'weekly_report_invalid' };
    }
    if (!Array.isArray(report?.topReworkCauses) || !Array.isArray(report.topFailureCauses) ||
        !Array.isArray(report.proposals)) {
      return { evidence: null, diagnostic: 'weekly_report_invalid' };
    }
    const { buildCtoEvolutionBrief } = await import('../df-weekly-audit.mjs');
    const brief = buildCtoEvolutionBrief(report);
    if (!brief) return { evidence: null, diagnostic: null };
    // The first three fixed paragraphs are control instructions for a CTO quiz.
    // The inbox receives only the bounded evidence sections after them.
    const evidence = brief.split('\n\n').slice(3).join('\n\n').trim();
    return { evidence: evidence ? redact(evidence, 2048) : null, diagnostic: null };
  } catch (error) {
    if (error?.code === 'ENOENT') return { evidence: null, diagnostic: null };
    return { evidence: null, diagnostic: 'weekly_report_unreadable' };
  } finally {
    await handle?.close().catch(() => {});
  }
}

// --- агрегатор -----------------------------------------------------------------


export async function readSkillCatalogStatus(statusPath) {
  if (typeof statusPath !== "string" || !statusPath.trim()) return null;
  try {
    const raw = await readFile(statusPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return { ok: false, status: "invalid" };
    const clusters = {};
    if (parsed.clusters && typeof parsed.clusters === "object") {
      for (const [k, v] of Object.entries(parsed.clusters)) {
        if (typeof v === "number" && Number.isFinite(v)) clusters[String(k).slice(0, 40)] = v;
      }
    }
    const lastCommits = Array.isArray(parsed.lastCommits)
      ? parsed.lastCommits.slice(0, 5).map(c => ({
          sha: String(c?.sha ?? "").slice(0, 12),
          date: String(c?.date ?? "").slice(0, 16),
          subject: sanitizeTerminalText(String(c?.subject ?? "")).slice(0, 100),
        }))
      : [];
    return {
      ok: Boolean(parsed.ok),
      status: parsed.ok ? "ok" : "degraded",
      host: sanitizeTerminalText(String(parsed.host ?? "")).slice(0, 40),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
      shortHead: String(parsed.shortHead ?? "").slice(0, 12),
      activeCount: Number.isSafeInteger(parsed.activeCount) ? parsed.activeCount : 0,
      activeLimit: Number.isSafeInteger(parsed.activeLimit) ? parsed.activeLimit : 12,
      libraryCount: Number.isSafeInteger(parsed.libraryCount) ? parsed.libraryCount : 0,
      clusters,
      syncOk: Boolean(parsed.syncOk),
      lintOk: Boolean(parsed.lintOk),
      error: parsed.syncError || parsed.lintError
        ? redact(String(parsed.syncError || parsed.lintError), 240)
        : null,
      lastCommits,
    };
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: false, status: "unavailable" };
    return { ok: false, status: "invalid", error: redact(String(error?.message ?? error), 200) };
  }
}

export function createControlRoomAggregator({
  port = DEFAULT_PORT,
  host = '127.0.0.1',
  socketPath = null,
  stateDir = null,
  stateDirs = [],
  projects = [],
  herdrDocsPath,
  slotRegistryDir = join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'darkfactory-lab', 'slots'),
  fleetDir,
  ringLimit = RING_LIMIT,
  boardTasksProvider = noBoardProvider,
  boardAdmissionProvider = boardTasksProvider,
  bbThreadsProvider = async () => [],
  branchDriftProvider = null,
  netHealth = null,
  telemetryProvider = null,
  telemetryDir,
  hilbertTelemetryProvider = null,
  hilbertUsagePath,
  bigqueryBillingPath,
  modelsProvider = createModelsProvider(),
  finopsProvider,
  inspectProvider = async () => ({ text: '', artifacts: [] }),
  webDir = WEB_DIR,
  now = () => Date.now(),
  ownerWriteToken = null,
  ownerActions = null,
  miniapp = miniappConfig({}),
  miniappPort = null,
  telegramPortToken = null,
  herdrPortToken = null,
  telegramDirectory = join(stateDir ?? defaultStateDir(), 'telegram-ops'),
  killSwitchPath = join(telegramDirectory, 'kill-switch'),
  weeklyAuditPath = null,
  skillCatalogStatusPath = null,
  snapshotCacheTtlMs = 0,
} = {}) {
  stateDirs = [...new Set([stateDir, ...stateDirs, ...projects.map(p => p.state)].filter(Boolean))];
  const readTelemetry = telemetryProvider ?? createTelemetryProvider({ telemetryDir, stateDirs, now });
  const readHilbertTelemetry = hilbertTelemetryProvider ??
    createHilbertTelemetryProvider({ hilbertUsagePath, now });
  const effectiveFinopsProvider = finopsProvider === undefined
    ? createFinopsProvider({ bigqueryBillingPath, now })
    : finopsProvider;
  const effectiveStateDir = stateDir ?? stateDirs[0] ?? null;
  const effectiveFleetDir = fleetDir !== undefined ? fleetDir
    : effectiveStateDir ? join(effectiveStateDir, 'fleet') : null;
  const readFleetHosts = createFleetHostsProvider({ fleetDir: effectiveFleetDir, now });
  const ring = [];           // ограниченный журнал событий (≤ ringLimit)
  const attempts = new Map(); // key → последнее состояние попытки
  const sseClients = new Set();
  let httpServer = null;
  let mobileServer = null;
  const mobile = miniappHandler({ snapshot: opsSnapshot, now, config: miniapp });
  let sockServer = null;
  let lastSeq = 0;
  let reconcileNeeded = false;
  // Bounded idempotency cache Owner Write-API: key (action|taskId|key) →
  // { at, response }. TTL + FIFO-eviction; кэшируются только успешные ответы.
  const ownerIdempotencyCache = new Map();
  const ownerIdempotencyInFlight = new Map();
  const telegram = telegramSurface({ directory: telegramDirectory, killSwitchPath, token: telegramPortToken,
    herdrToken: herdrPortToken, legacyToken: ownerWriteToken, now, readBody: readRequestBody,
    equal: bearerTokenEqual, headers: jsonHeaders, projects,
    checkBoard: project => boardAdmissionProvider === noBoardProvider ? null : boardAdmissionProvider(project) });
  const legacyOwnerWriteEnabled = Boolean(telegram.distinct && typeof ownerWriteToken === 'string' && ownerWriteToken &&
    typeof ownerActions?.answer === 'function');

  const attemptKey = e => [e.project ?? '', e.task_id ?? '', e.attempt_id ?? '',
    e.epoch ?? ''].join('|');

  const ingest = raw => {
    const event = normalizeEvent(raw);
    if (!event.kind && !event.phase) return null;
    // Пропуск seq → сверка по хвосту журнала и Board (reconcile).
    if (Number.isSafeInteger(event.seq)) {
      if (lastSeq && event.seq > lastSeq + 1) reconcileNeeded = true;
      lastSeq = Math.max(lastSeq, event.seq);
    }
    ring.push(event);
    if (ring.length > ringLimit) ring.splice(0, ring.length - ringLimit);
    if (event.kind !== 'checkpoint') {
      const key = attemptKey(event);
      const prev = attempts.get(key) ?? { key, events: 0 };
      const next = { ...prev, ...event, key, events: prev.events + 1 };
      attempts.set(key, next);
      // Ограничение памяти: FIFO-выталкивание старейших ключей попыток.
      while (attempts.size > 500) attempts.delete(attempts.keys().next().value);
    }
    broadcast({ type: 'event', event });
    return event;
  };

  const broadcast = message => {
    const data = `data: ${JSON.stringify(message)}\n\n`;
    for (const res of sseClients) {
      try { res.write(data); } catch { sseClients.delete(res); }
    }
  };

  // Гигиена сессий: активный вид — живые треды и привязанные к
  // claimed/blocked карточкам/живым attempt.json; завершённые и архивные
  // уходят в archive.
  const ACTIVE_THREAD = new Set(['running', 'active', 'starting', 'working']);
  function sessionHygiene(threads, tasks, attemptMap) {
    const bound = new Set();
    for (const task of tasks) {
      if (['claimed', 'blocked', 'working'].includes(task.state)) {
        if (task.thread_id) bound.add(task.thread_id);
        if (task.bb_thread_id) bound.add(task.bb_thread_id);
      }
    }
    for (const a of attemptMap.values()) {
      if (!TERMINAL.has(a.phase) && a.detail?.threadId) bound.add(a.detail.threadId);
      if (!TERMINAL.has(a.phase) && a.bb_thread_id) bound.add(a.bb_thread_id);
    }
    const active = [];
    const archived = [];
    for (const t of threads) {
      const status = String(t.status ?? t.state ?? '').toLowerCase();
      if (ACTIVE_THREAD.has(status) || bound.has(t.id)) active.push(t);
      else archived.push(t);
    }
    return { active, archived };
  }

  // Гигиена контекста: число разных задач в каждой сессии Лида.
  function sessionHygieneCounter(threads) {
    const leadOf = new Map();
    for (const t of threads) {
      const lead = t.lead_session_id ?? t.leadSessionId ?? t.parent_id ??
        t.parentThreadId ?? null;
      const task = t.task_id ?? t.taskId ?? null;
      if (lead && task) {
        if (!leadOf.has(lead)) leadOf.set(lead, new Set());
        leadOf.get(lead).add(String(task));
      }
    }
    const entries = [...leadOf].map(([lead, taskIds]) => ({
      lead, taskIds: [...taskIds], clean: taskIds.size <= 1 }));
    return { sessions: entries, dirty: entries.filter(e => !e.clean).length };
  }

  // Telegram reads must not start legacy session clients, run financial
  // collectors, or consume the desktop reconciliation flag.
  let opsInFlight;
  function opsSnapshot() {
    return opsInFlight ??= buildSnapshot(true).finally(() => { opsInFlight = null; });
  }

  async function buildSnapshot(opsOnly = false) {
    const [board, threads, telemetry, fleetHosts, killSwitch, hilbertTelemetry] = await Promise.all([
      readBoardTasks(boardTasksProvider),
      opsOnly ? [] : bbThreadsProvider().catch(() => []),
      readTelemetry().catch(() => null),
      readFleetHosts().catch(() => []),
      readKillSwitchState(killSwitchPath),
      opsOnly ? null : readHilbertTelemetry().catch(() => null)]);
    const tasks = board.tasks;
    const net = !opsOnly && netHealth ? await netHealth.snapshot().catch(() => null) : null;
    const drift = !opsOnly && branchDriftProvider
      ? await branchDriftProvider().catch(() => ({ driftDetected: null, error: true }))
      : null;
    const models = modelsProvider
      ? await Promise.resolve().then(() => modelsProvider())
        .catch(error => ({ ok: false, error: sanitizeTerminalText(error.message) }))
      : null;
    const finops = !opsOnly && effectiveFinopsProvider
      ? await Promise.resolve().then(() => effectiveFinopsProvider({ telemetry, hilbertTelemetry }))
        .catch(error => ({ ok: false, error: sanitizeTerminalText(error.message) }))
      : null;
    const inputs = { events: ring, tasks, telemetryAttempts: telemetry?.attempts ?? [], threads, now };
    const { slots, trees } = await readControllerSlots({ ...inputs, registry: slotRegistryDir, stateDirs, projects, herdrDocsPath });
    // Prefer the current WAL to stale historical attempts or a lagging Board poll.
    const activeTrees = [...trees, ...buildActiveTrees(inputs).filter(tree => !slots.some(slot =>
      slot.taskId === tree.taskId && (!tree.repoId || !slot.repo_id || tree.repoId === slot.repo_id)))];
    const fleetTelemetry = buildFleetTelemetry({ hosts: fleetHosts, telemetry, activeTrees });
    const boardExplorer = buildBoardExplorer(tasks, { projects });
    const columns = buildBoardColumns(tasks, attempts, { projects });
    columns.running = projectRunningCheckpoints(columns.running, activeTrees);
    const telegramOps = telegram.snapshot(killSwitch === false && boardTasksProvider !== noBoardProvider &&
      board.boardStatus.ok === true);
    const base = {
      ts: new Date(now()).toISOString(),
      ownerWriteEnabled: telegram.configured ? telegramOps.capabilities.answers : legacyOwnerWriteEnabled,
      telegramOps, killSwitch: killSwitch !== false, ...columns, boardStatus: board.boardStatus,
      activeTrees, boardExplorer, telemetry, fleetTelemetry, models,
    };
    if (opsOnly) return base;
    const scorecard = buildUnifiedScorecard({ telemetry, hilbertTelemetry, now });
    const sessions = sessionHygiene(threads, tasks, attempts);
    const repoSlots = classifyRepoSlots(slots.length ? trees : activeTrees, { tasks, events: ring, threads });
    const adaptiveGates = buildAdaptiveGatesSummary({ attempts: telemetry?.attempts ?? [] });
    const reconciled = reconcileNeeded;
    reconcileNeeded = false;

    const advisory = (id, kind, title, prompt, evidence, severity = 'info') => ({
      id, kind, severity, project: null, taskId: null, title, prompt,
      options: [], evidence, action: { type: 'review' },
    });
    const systemRows = [];
    if (board.boardStatus?.ok === false) {
      const evidence = [board.boardStatus.code, board.boardStatus.status]
        .filter(value => value !== null && value !== undefined && value !== '')
        .map(value => sanitizeTerminalText(String(value))).join(' · ') || 'board unavailable';
      systemRows.push(advisory('auth:board', 'auth_health', 'Restore Board access',
        'Board is unavailable; verify local credentials and Board health.', evidence, 'warning'));
    }
    const probeNames = new Set();
    for (const probe of Array.isArray(net?.probes) ? net.probes : []) {
      const cleanName = typeof probe?.name === 'string' && probe.name.trim()
        ? sanitizeTerminalText(probe.name.trim()).slice(0, 64) : null;
      const rawName = cleanName || null;
      const status = String(probe?.status ?? '').toLowerCase();
      if (probe?.stale === true || ['pending', 'success'].includes(status)) continue;
      const http = Number.isSafeInteger(probe?.http) ? probe.http : null;
      const namedAuthDead = rawName?.toLowerCase() === 'auth' && ['dead', 'blocked'].includes(status);
      if (http !== 401 && http !== 403 && !namedAuthDead) continue;
      const dedupeName = rawName?.toLowerCase() ?? '<unnamed>';
      if (probeNames.has(dedupeName)) continue;
      probeNames.add(dedupeName);
      const displayName = rawName ?? 'unnamed probe';
      const evidence = [
        `probe ${displayName}`,
        http !== null ? `http ${http}` : null,
        status ? `status ${status}` : null,
      ].filter(Boolean).join(' · ');
      systemRows.push(advisory(`auth:probe:${rawName ?? 'unnamed'}`, 'auth_health', 'Restore control-plane auth',
        `Authentication probe ${displayName} is failing; verify local credentials.`, evidence, 'warning'));
    }

    const activeBoardWork = tasks.some(task => ['claimed', 'running', 'working', 'rework'].includes(task?.state));
    const activeTreeWork = activeTrees.some(tree => ['running', 'working', 'rework'].includes(String(tree?.status ?? '').toLowerCase()));
    const branches = drift?.unmergedBranches;
    const branchFilesAvailable = branch => branch?.files === undefined ||
      (Array.isArray(branch.files) && !branch.files.includes('<diff_unavailable>'));
    const reposMalformed = drift?.repos !== undefined && !Array.isArray(drift.repos);
    const reposError = Array.isArray(drift?.repos) && drift.repos.some(repo => Boolean(repo?.error));
    const readyDrift = drift?.driftDetected === true && !drift.error && Array.isArray(branches) &&
      branches.length > 0 &&
      branches.every(branch => typeof branch?.branch === 'string' && branch.branch.trim() &&
        branchFilesAvailable(branch)) &&
      Array.isArray(drift.dirtyWorktrees) && drift.dirtyWorktrees.length === 0 &&
      !reposMalformed && !reposError;
    if (board.boardStatus?.ok === true && !activeBoardWork && !activeTreeWork && readyDrift) {
      const preview = branches.slice(0, 3)
        .map(branch => sanitizeTerminalText(branch.branch.trim())).join(', ');
      const branchNames = branches.length > 3 ? `${preview}, …` : preview;
      systemRows.push(advisory('release:drift', 'release_ready', 'Review release drift',
        'Unmerged release drift is ready for review; this is not a release authorization.',
        redact(`${branches.length} unmerged branch${branches.length === 1 ? '' : 'es'}: ${branchNames}`, 512), 'warning'));
    }

    const weekly = await readWeeklyAuditEvidence(weeklyAuditPath);
    const skillCatalog = await readSkillCatalogStatus(skillCatalogStatusPath);
    if (skillCatalog && skillCatalog.ok === false && skillCatalog.status !== 'unavailable') {
      systemRows.push(advisory('catalog:health', 'catalog_health', 'Check agent-catalog sync/lint',
        'Skill catalog sync or linter reported an error; active symlinks were kept safe.',
        skillCatalog.error || skillCatalog.status, 'warning'));
    }
    if (weekly.evidence) {
      systemRows.push(advisory('evolution:weekly', 'evolution_digest', 'Review weekly evolution evidence',
        'A saved weekly evolution report has pending evidence for owner review.', weekly.evidence));
    }
    const needsYou = [...columns.needsYou, ...systemRows];
    return {
      ...base,
      reconcile: reconciled,
      legacyOwnerWriteEnabled,
      needsYou,
      needsYouCount: needsYou.length,
      health: { board: board.boardStatus },
      sessions: { active: sessions.active, archivedCount: sessions.archived.length },
      sessionHygiene: sessionHygieneCounter(threads),
      slots,
      repoSlots,
      adaptiveGates,
      branchDrift: drift,
      netHealth: net,
      hilbert_telemetry: hilbertTelemetry,
      scorecard,
      finops,
      ...(skillCatalog ? { skillCatalog } : {}),
      eventsTail: ring.slice(-50),
      attemptsTracked: attempts.size,
      ...(weekly.diagnostic ? { weeklyAudit: { ok: false, error: weekly.diagnostic } } : {}),
    };
  }

  // Одновременные /api/snapshot и SSE-подключения разделяют один in-flight
  // snapshot: дорогие провайдеры не запускаются пачкой. TTL-кэш выключен по
  // умолчанию, чтобы последовательные вызовы в тестах оставались строго
  // детерминированными; оператор может включить короткий TTL явно.
  let snapshotInFlight = null;
  let snapshotCached = null;
  let snapshotCachedAt = -Infinity;
  function snapshot() {
    const ttl = !telegram.configured && Number.isFinite(snapshotCacheTtlMs) && snapshotCacheTtlMs > 0
      ? snapshotCacheTtlMs : 0;
    const at = now();
    if (ttl && snapshotCached !== null && at - snapshotCachedAt <= ttl) {
      return Promise.resolve(snapshotCached);
    }
    if (snapshotInFlight) return snapshotInFlight;
    const pending = buildSnapshot();
    snapshotInFlight = pending;
    const clear = () => { if (snapshotInFlight === pending) snapshotInFlight = null; };
    pending.then(clear, clear);
    if (ttl) {
      pending.then(value => {
        snapshotCached = value;
        snapshotCachedAt = now();
      }, () => {});
    }
    return pending;
  }

  // --- HTTP ---------------------------------------------------------------

  const STATIC = new Map();
  const staticFile = async (name, type) => {
    if (!STATIC.has(name)) {
      STATIC.set(name, { body: await readFile(join(webDir, name)), type });
    }
    return STATIC.get(name);
  };

  // Authenticated Owner Write-API: strict fail-closed validation before any
  // side effect. Single-operation endpoints keep their legacy payload shape;
  // answer-batch is only a bounded batch transport over the same answer action.
  const validateOwnerPayload = (payload, action, { batchItem = false } = {}) => {
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return 'invalid_payload';
    const taskId = payload.taskId;
    if (typeof taskId !== 'string' || !OWNER_TASK_ID_RE.test(taskId)) return 'invalid_task_id';
    if (action === 'answer' &&
        (typeof payload.answer !== 'string' || !payload.answer.trim())) return 'invalid_answer';
    if (batchItem) {
      if (payload.id !== undefined &&
          (typeof payload.id !== 'string' || !payload.id.trim() || payload.id.length > 192)) return 'invalid_id';
      if (payload.choice !== undefined && typeof payload.choice !== 'string') return 'invalid_choice';
      if (typeof payload.idempotencyKey !== 'string' || !payload.idempotencyKey.trim() ||
          payload.idempotencyKey.length > 128) return 'invalid_idempotency_key';
    } else if (payload.idempotencyKey !== undefined &&
        (typeof payload.idempotencyKey !== 'string' || !payload.idempotencyKey ||
          payload.idempotencyKey.length > 128)) {
      return 'invalid_idempotency_key';
    }
    return null;
  };

  const applyOwnerAction = async (action, portMethod, payload) => {
    const taskId = payload.taskId;
    const idemKey = typeof payload.idempotencyKey === 'string' && payload.idempotencyKey
      ? `${action}|${taskId}|${payload.idempotencyKey}` : null;
    if (idemKey) {
      const at = now();
      for (const [key, entry] of ownerIdempotencyCache) {
        if (at - entry.at > OWNER_IDEMPOTENCY_TTL_MS) ownerIdempotencyCache.delete(key);
      }
      const hit = ownerIdempotencyCache.get(idemKey);
      if (hit) return { status: 200, body: { ...hit.response, deduplicated: true } };
    }

    const actionPayload = {};
    if (payload.answer !== undefined) actionPayload.answer = payload.answer;
    if (payload.choice !== undefined) actionPayload.choice = payload.choice;
    if (payload.reason !== undefined) actionPayload.reason = payload.reason;
    if (payload.idempotencyKey !== undefined) actionPayload.idempotencyKey = payload.idempotencyKey;
    const executeOwnerAction = async () => {
      let result;
      try {
        result = await portMethod(taskId, actionPayload);
      } catch (error) {
        return { status: 502, body: { ok: false, error: 'action_failed',
          message: sanitizeTerminalText(String(error?.message ?? error ?? 'action failed')) } };
      }
      if (result !== null && typeof result === 'object' && result.ok === false) {
        return { status: 502, body: { ok: false, error: 'action_failed',
          message: sanitizeTerminalText(String(result.error ?? 'action rejected')) } };
      }
      const responseBody = { ok: true, action, taskId, result: result ?? null,
        deduplicated: false };
      if (idemKey) {
        ownerIdempotencyCache.set(idemKey, { at: now(), response: responseBody });
        while (ownerIdempotencyCache.size > OWNER_IDEMPOTENCY_MAX_ENTRIES) {
          ownerIdempotencyCache.delete(ownerIdempotencyCache.keys().next().value);
        }
      }
      return { status: 200, body: responseBody };
    };

    if (!idemKey) return executeOwnerAction();

    // Concurrent retries share one in-flight side effect instead of passing the
    // cache check together before the first completion is recorded.
    const existing = ownerIdempotencyInFlight.get(idemKey);
    if (existing) {
      const outcome = await existing;
      return { status: outcome.status, body: outcome.status === 200 && outcome.body?.ok === true
        ? { ...outcome.body, deduplicated: true }
        : outcome.body };
    }
    const pending = executeOwnerAction();
    ownerIdempotencyInFlight.set(idemKey, pending);
    try {
      return await pending;
    } finally {
      if (ownerIdempotencyInFlight.get(idemKey) === pending) {
        ownerIdempotencyInFlight.delete(idemKey);
      }
    }
  };

  const handleOwnerWrite = async (req, res, pathname) => {
    const action = OWNER_ENDPOINTS.get(pathname);
    const batch = pathname === '/api/owner/answer-batch';
    const reply = (status, body) => {
      res.writeHead(status, jsonHeaders());
      res.end(JSON.stringify(body));
    };
    const portMethod = ownerActions !== null && typeof ownerActions === 'object'
      ? ownerActions[action] : null;
    if (!telegram.distinct || !ownerWriteToken || typeof ownerWriteToken !== 'string' ||
        typeof portMethod !== 'function') {
      reply(403, { ok: false, error: 'write_api_disabled' });
      return;
    }
    const auth = req.headers.authorization;
    const presented = typeof auth === 'string' && auth.startsWith('Bearer ')
      ? auth.slice('Bearer '.length) : null;
    if (!bearerTokenEqual(presented, ownerWriteToken)) {
      reply(batch ? 403 : 401, { ok: false, error: batch ? 'forbidden' : 'unauthorized' });
      return;
    }
    const contentType = req.headers['content-type'];
    const mediaType = typeof contentType === 'string'
      ? contentType.split(';', 1)[0].trim().toLowerCase() : '';
    const jsonMediaType = batch ? mediaType === 'application/json'
      : typeof contentType === 'string' && contentType.toLowerCase().startsWith('application/json');
    if (!jsonMediaType) {
      reply(415, { ok: false, error: 'unsupported_media_type' });
      return;
    }
    let bodyText;
    try {
      bodyText = await readRequestBody(req, OWNER_WRITE_MAX_BODY_BYTES, {
        onDestroy: () => {
          res.setHeader('Connection', 'close');
          // Do not let a stalled peer hold the socket if the rejection cannot flush.
          const deadline = setTimeout(() => req.destroy(), 1000).unref();
          res.once('close', () => clearTimeout(deadline));
          reply(413, { ok: false, error: 'body_too_large' });
          return true; // Node closes the connection after sending the response.
        },
      });
    } catch {
      if (!res.writableEnded) reply(413, { ok: false, error: 'body_too_large' });
      return;
    }
    let payload;
    try {
      payload = JSON.parse(bodyText);
    } catch {
      reply(400, { ok: false, error: 'invalid_json' });
      return;
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      reply(400, { ok: false, error: 'invalid_payload' });
      return;
    }

    if (!batch) {
      const invalid = validateOwnerPayload(payload, action);
      if (invalid) {
        reply(400, { ok: false, error: invalid });
        return;
      }
      const outcome = await applyOwnerAction(action, portMethod, payload);
      reply(outcome.status, outcome.body);
      return;
    }

    const items = payload.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 20) {
      reply(400, { ok: false, error: 'invalid_items' });
      return;
    }
    for (const item of items) {
      const invalid = validateOwnerPayload(item, action, { batchItem: true });
      if (invalid) {
        reply(400, { ok: false, error: invalid });
        return;
      }
    }
    const results = [];
    for (const item of items) {
      const { status, body } = await applyOwnerAction(action, portMethod, item);
      const id = item.id ?? item.taskId;
      results.push(status === 200
        ? { id, status: body.deduplicated ? 'duplicate' : 'applied' }
        : { id, status: 'rejected', error: body.error });
    }
    reply(200, { ok: results.every(result => result.status !== 'rejected'), results });
  };

  const respond = async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const activePort = httpServer?.address()?.port ?? port;
    if (!isAllowedHost(req.headers.host, activePort)) {
      res.writeHead(403, jsonHeaders());
      res.end(JSON.stringify({ error: 'forbidden_host' }));
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, activePort)) {
      res.writeHead(403, jsonHeaders());
      res.end(JSON.stringify({ error: 'forbidden_origin' }));
      return;
    }
    if (!isAllowedFetchSite(req.headers['sec-fetch-site'])) {
      res.writeHead(403, jsonHeaders());
      res.end(JSON.stringify({ error: 'forbidden_fetch_site' }));
      return;
    }
    if (req.url.startsWith('/miniapp/') || req.url.startsWith('/api/miniapp/')) return mobile(req, res);
    if (url.pathname.startsWith('/api/telegram/')) return telegram.handle(req, res, url);
    if (req.url.startsWith('/api/attempt-artifacts/') || req.url === '/api/attempt-artifacts') {
      const reply = (status, body) => {
        res.writeHead(status, jsonHeaders({ 'Cache-Control': 'no-store', ...(status === 405 ? { Allow: 'GET' } : {}) }));
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'GET') {
        reply(405, { error: 'method_not_allowed' });
        return;
      }
      const id = req.url.slice('/api/attempt-artifacts/'.length);
      if (!boardId(id)) {
        reply(400, { error: 'invalid_task_id' });
        return;
      }
      try {
        const artifacts = await readAttemptArtifacts(id, { stateHome: null, stateDirs });
        if (artifacts) reply(200, artifacts);
        else reply(404, { error: 'not_found' });
      } catch {
        reply(503, { error: 'artifacts_unavailable' });
      }
      return;
    }
    if (req.method === 'POST' && OWNER_ENDPOINTS.has(url.pathname)) {
      await handleOwnerWrite(req, res, url.pathname);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, jsonHeaders({ Allow: 'GET, HEAD' }));
      res.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }
    try {
      if (url.pathname === '/api/health') {
        res.writeHead(200, jsonHeaders());
        res.end(JSON.stringify({ ok: true }));
      } else if (url.pathname === '/api/snapshot') {
        res.writeHead(200, jsonHeaders());
        const read = req.headers['x-control-room-view'] === 'telegram-ops' ? opsSnapshot : snapshot;
        res.end(JSON.stringify(await read()));
      } else if (url.pathname === '/api/events') {
        if (sseClients.size >= MAX_SSE_CLIENTS) {
          res.writeHead(503, jsonHeaders());
          res.end(JSON.stringify({ error: 'sse_full' }));
          return;
        }
        // close-handler регистрируется до первого await: клиент, отключившийся
        // во время дорогого snapshot(), не попадает в sseClients и не течёт.
        let closed = false;
        const cleanupSse = () => {
          closed = true;
          sseClients.delete(res);
        };
        req.on('close', cleanupSse);
        res.on('close', cleanupSse);
        res.writeHead(200, { 'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache', Connection: 'keep-alive', ...SECURITY_HEADERS });
        const initial = await snapshot();
        if (closed || req.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify({ type: 'snapshot', data: initial })}\n\n`);
        if (!closed && !req.destroyed && !res.writableEnded) sseClients.add(res);
      } else if (url.pathname.startsWith('/api/inspect/')) {
        const taskId = decodeURIComponent(url.pathname.slice(13));
        const data = await inspectProvider(taskId).catch(() => ({ text: '', artifacts: [] }));
        res.writeHead(200, jsonHeaders());
        res.end(JSON.stringify({ taskId: sanitizeTerminalText(taskId),
          text: sanitizeTerminalText(String(data.text ?? '')),
          artifacts: Array.isArray(data.artifacts)
            ? data.artifacts.slice(0, 64).map(a => sanitizeTerminalText(String(a)))
            : [] }));
      } else if (url.pathname === '/' || url.pathname === '/index.html') {
        const file = await staticFile('index.html', 'text/html');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
        res.end(req.method === 'HEAD' ? undefined : file.body);
      } else if (url.pathname === '/app.js' || url.pathname === '/styles.css' || url.pathname === '/stage-details.mjs') {
        const file = await staticFile(url.pathname.slice(1),
          url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript');
        res.writeHead(200, { 'Content-Type': `${file.type}; charset=utf-8`,
          ...SECURITY_HEADERS });
        res.end(req.method === 'HEAD' ? undefined : file.body);
      } else {
        res.writeHead(404, jsonHeaders());
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    } catch (error) {
      res.writeHead(500, jsonHeaders());
      res.end(JSON.stringify({ error: 'internal', message: sanitizeTerminalText(error.message) }));
    }
  };

  return {
    async start() {
      // Прогрев: хвост events.ndjson из известных state-каталогов.
      if (stateDirs.length) {
        for (const event of await readEventsTail(stateDirs, ringLimit)) ingest(event);
      }
      if (socketPath) {
        await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });
        await unlink(socketPath).catch(e => { if (e.code !== 'ENOENT') throw e; });
        sockServer = createNetServer(conn => {
          let buf = '';
          conn.on('data', chunk => {
            buf += chunk;
            if (buf.length > 1024 * 1024) { conn.destroy(); return; }
            let end;
            while ((end = buf.indexOf('\n')) >= 0) {
              try { ingest(JSON.parse(buf.slice(0, end))); } catch { /* битая строка */ }
              buf = buf.slice(end + 1);
            }
          });
          conn.on('error', () => {});
        });
        await new Promise(resolve => sockServer.listen(socketPath, resolve));
      }
      httpServer = createHttpServer((req, res) => {
        respond(req, res).catch(() => {
          try { res.writeHead(500); res.end(); } catch { /* noop */ }
        });
      });
      await new Promise(resolve => httpServer.listen(port, host, resolve));
      if (miniappPort !== null) {
        mobileServer = createHttpServer({ requestTimeout: 15000, headersTimeout: 10000 }, mobile);
        await new Promise((resolve, reject) => mobileServer.once('error', reject).listen(miniappPort, '127.0.0.1', resolve));
      }
      return { port: httpServer.address().port, host };
    },
    async stop() {
      for (const res of sseClients) { try { res.end(); } catch { /* noop */ } }
      sseClients.clear();
      if (mobileServer) await new Promise(resolve => mobileServer.close(resolve));
      if (httpServer) await new Promise(resolve => httpServer.close(resolve));
      if (sockServer) await new Promise(resolve => sockServer.close(resolve));
      telegram.close();
    },
    snapshot,
    ingest,
    get port() { return httpServer?.address()?.port ?? port; },
    get miniappPort() { return mobileServer?.address()?.port; },
    get clients() { return sseClients.size; },
    get ringSize() { return ring.length; },
  };
}

// CLI: node aggregator.mjs [--port N] [--socket PATH] [--state-dir DIR]
//   [--board-url URL] [--board-channels a,b] [--board-token TOK]
//   [--drift-repo DIR ...] [--net-probe name=url ...]
//   [--models-catalog PATH] [--routing-policy PATH]
//   [--resources-budget PATH] [--worker-usage PATH] [--worker-state-file PATH]
//   [--weekly-audit PATH] — opt-in saved current pending weekly report; omit/remove when none
// Worker state: --worker-state-file > legacy --cloud-state > DF_WORKER_STATE_FILE > XDG default.
async function loadBoardToken(flagValue) {
  if (typeof flagValue === 'string' && flagValue) return flagValue;
  const envToken = process.env.BOARD_TOKEN;
  if (typeof envToken === 'string' && envToken) return envToken;
  // Токен из конфигурации: $XDG_CONFIG_HOME/darkfactory/board-token.
  const confDir = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config');
  const token = await readFile(join(confDir, 'darkfactory', 'board-token'), 'utf8')
    .catch(() => null);
  return token?.trim() || null;
}

// Репозитории для Branch Drift: --drift-repo (повторяемый) + DF_DRIFT_REPOS
// (':'-разделённый). Без заданных — process.cwd() только если это git-репо.
async function resolveDriftRepos(flagRepos) {
  const repos = [...(flagRepos ?? []),
    ...(process.env.DF_DRIFT_REPOS ?? '').split(':').filter(Boolean)];
  if (repos.length) return repos;
  const inside = await execFileAsync('git',
    ['rev-parse', '--is-inside-work-tree'], { timeout: 5000 })
    .then(r => r.stdout.trim() === 'true').catch(() => false);
  return inside ? [process.cwd()] : [];
}

export function parseControlRoomArgs(argv, env = process.env) {
  const { values } = parseArgs({ args: argv, options: {
    port: { type: 'string' }, socket: { type: 'string' },
    'state-dir': { type: 'string', multiple: true },
    'board-url': { type: 'string' },
    'board-channels': { type: 'string' },
    'board-token': { type: 'string' },
    'drift-repo': { type: 'string', multiple: true },
    'drift-ttl': { type: 'string' },
    'net-probe': { type: 'string', multiple: true },
    'worker-state-file': { type: 'string' },
    'cloud-state': { type: 'string' },
    'models-catalog': { type: 'string' },
    'routing-policy': { type: 'string' },
    'resources-budget': { type: 'string' },
    'worker-usage': { type: 'string' },
    'telemetry-dir': { type: 'string' },
    'hilbert-usage': { type: 'string' },
    'bigquery-billing': { type: 'string' },
    'fleet-dir': { type: 'string' },
    'fleet-config': { type: 'string' }, // same operator registration file as factory-dispatch --config
    'slot-registry-dir': { type: 'string' },
    'finops-history': { type: 'string' },
    'kill-switch': { type: 'string' },
    'owner-write-token': { type: 'string' },
    'weekly-audit': { type: 'string' },
    'skill-catalog-status': { type: 'string' } } });
  const workerStatePath = values['worker-state-file'] ?? values['cloud-state'] ??
    env.DF_WORKER_STATE_FILE ?? join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
      'darkfactory', 'cloud-worker-state.json');
  const envHilbert = typeof env.DF_HILBERT_USAGE_PATH === 'string' && env.DF_HILBERT_USAGE_PATH.trim()
    ? env.DF_HILBERT_USAGE_PATH.trim()
    : undefined;
  const envBq = typeof env.DF_BIGQUERY_BILLING_PATH === 'string' && env.DF_BIGQUERY_BILLING_PATH.trim()
    ? env.DF_BIGQUERY_BILLING_PATH.trim()
    : undefined;
  const hilbertUsagePath = (values['hilbert-usage']?.trim() || undefined) ?? envHilbert ?? DEFAULT_HILBERT_USAGE_PATH;
  const bigqueryBillingPath = (values['bigquery-billing']?.trim() || undefined) ?? envBq ?? undefined;
  return { values, workerStatePath, hilbertUsagePath, bigqueryBillingPath };
}

async function cli(argv) {
  const miniapp = miniappConfig(process.env);
  // Never pass the bot credential on to child processes.
  delete process.env.TELEGRAM_BOT_TOKEN;
  const { values, workerStatePath, hilbertUsagePath, bigqueryBillingPath } = parseControlRoomArgs(argv);
  const port = values.port !== undefined ? Number(values.port)
    : Number(process.env.DF_CONTROL_ROOM_PORT ?? DEFAULT_PORT);
  const socketPath = values.socket !== undefined ? values.socket
    : join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'),
        'darkfactory', 'control-room.sock');
  const netHealth = createNetHealthMonitor({
    probes: (values['net-probe'] ?? []).map(spec => {
      const i = spec.indexOf('=');
      return { name: spec.slice(0, i), url: spec.slice(i + 1) };
    }),
    cloudStatePath: workerStatePath });
  const boardUrl = values['board-url'] ?? process.env.BOARD_URL ??
    `http://127.0.0.1:44100${BOARD_API_PATH}`;
  const fleetConfig = values['fleet-config'] ?? process.env.DF_FLEET_CONFIG;
  const projects = fleetConfig ? parseYaml(await readFile(fleetConfig, 'utf8'), { maxAliasCount: 0 })?.projects : [];
  if (!Array.isArray(projects)) throw new Error('fleet config requires projects');
  const channels = [...new Set([...(values['board-channels'] ?? 'darkfactory').split(','),
    ...projects.map(p => p.channel)].filter(c => typeof c === 'string').map(c => c.trim()).filter(Boolean))];
  const boardToken = await loadBoardToken(values['board-token']);
  const observeBoard = createBoardObserver({ boardUrl, token: boardToken, channels,
    recentCompletions: Boolean(process.env.TELEGRAM_OPS_PORT_TOKEN || miniapp.token) });
  const driftRepos = await resolveDriftRepos(values['drift-repo']);
  const driftProvider = driftRepos.length
    ? createBranchDriftProvider(driftRepos,
      { ttlMs: Number(values['drift-ttl'] ?? 20_000) })
    : null;
  const stateDirs = values['state-dir'] ?? [];
  const aggregator = createControlRoomAggregator({
    port, socketPath, stateDir: stateDirs[0] ?? null, stateDirs, projects,
    slotRegistryDir: values['slot-registry-dir'],
    netHealth,
    boardTasksProvider: observeBoard.fetchTasks,
    boardAdmissionProvider: project => observeBoard.fetchAdmission(project, projects),
    bbThreadsProvider: () => loadBbThreadsFromCli(),
    branchDriftProvider: driftProvider,
    modelsProvider: createModelsProvider({
      catalogPath: values['models-catalog'],
      policyPath: values['routing-policy'] }),
    telemetryDir: values['telemetry-dir'],
    hilbertUsagePath,
    bigqueryBillingPath,
    fleetDir: values['fleet-dir'],
    finopsProvider: createFinopsProvider({
      budgetPath: values['resources-budget'],
      workerUsagePath: values['worker-usage'], historyPath: values['finops-history'],
      workerStatePath, bigqueryBillingPath }),
    // Owner Write-API: токен доступен из CLI/env, но ownerActions port — это
    // программный мост (Herdr Desktop/Mobile, Telegram/Iva); без живого порта
    // write API остаётся fail-closed write_api_disabled даже с токеном.
    ownerWriteToken: values['owner-write-token'] ??
      process.env.DF_CONTROL_ROOM_WRITE_TOKEN ?? null,
    miniapp,
    miniappPort: process.env.DF_CONTROL_ROOM_MINIAPP_PORT ? Number(process.env.DF_CONTROL_ROOM_MINIAPP_PORT) : null,
    telegramPortToken: process.env.TELEGRAM_OPS_PORT_TOKEN,
    herdrPortToken: process.env.HERDR_OPS_PORT_TOKEN,
    telegramDirectory: process.env.DF_TELEGRAM_OPS_DIR,
    killSwitchPath: values['kill-switch'] ?? process.env.DF_CONTROL_ROOM_KILL_SWITCH,
    weeklyAuditPath: values['weekly-audit'] ?? null,
    skillCatalogStatusPath: values['skill-catalog-status'] ?? process.env.DF_SKILL_CATALOG_STATUS ?? null });
  const { port: actual } = await aggregator.start();
  console.log(JSON.stringify({ control_room: 'listening', host: '127.0.0.1', port: actual,
    socket: socketPath, boardApi: observeBoard.boardUrl, boardChannels: channels,
    driftRepos }));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await cli(process.argv.slice(2)); } catch (error) {
    console.error(`control-room: ${error.message}`);
    process.exitCode = 1;
  }
}
