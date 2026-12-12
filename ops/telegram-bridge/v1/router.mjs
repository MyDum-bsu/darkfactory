import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { executionFailureMessage, formatStatusLines, newReply, normalizeUsage, sanitizeErrorCode, startOf } from './commands.mjs';
import { seedTopicRoutes } from './alerts-router.mjs';
import { validTelegramBotUsername, validWorkerSshHost } from '../config.mjs';
import { appendReplyContext, consumePendingRoleContext, peekPendingRoleContext } from './context.mjs';

import { registerMenu } from '../telegram-api.mjs';

export const STANDARD_TOPICS = [
  { slug: 'needs-you', title: '#Needs-You' },
  { slug: 'cto', title: '#CTO' },
  { slug: 'darkfactory', title: '#Darkfactory' },
  { slug: 'optimization', title: '#Optimization' },
  { slug: 'generator', title: '#Generator' },
  { slug: 'autoresearcher', title: '#Autoresearcher' },
  { slug: 'music-restoration', title: '#Music Restoration' },
  { slug: 'armwrestling', title: '#Armwrestling' },
  { slug: 'ideas', title: '#Ideas' },
  { slug: 'toolbox', title: '#Toolbox' },
  { slug: 'alerts', title: '#Alerts' },
  { slug: 'hilbert', title: '#Hilbert' },
  { slug: 'lh-coach', title: '#LH Coach' },
  { slug: 'personal-intel', title: '#Personal Intel' },
];

const FILE_LIMIT = 25 * 1024 * 1024;
const CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const ROLE_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ASR_FAILURE = 'voice transcription is temporarily unavailable — please type or retry later';

function typed(code, message) {
  return Object.assign(new Error(message), { code });
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function validSessionId(value) {
  return typeof value === 'string' && SESSION_PATTERN.test(value);
}

function appendCapped(current, chunk, limit) {
  if (current.length >= limit) return current;
  return current + chunk.toString('utf8').slice(0, limit - current.length);
}

function defaultSpawn(argv, { cwd, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (!Array.isArray(argv) || argv.length === 0 || argv.some(part => typeof part !== 'string')) {
      reject(new TypeError('spawn argv must be a string array'));
      return;
    }
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      reject(error);
      return;
    }
    let stdout = '';
    let stderr = '';
    let killTimer = null;
    const kill = () => {
      if (child.exitCode !== null || child.killed) return;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
      }, 5000);
      killTimer.unref();
    };
    const onAbort = () => kill();
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    child.stdout.on('data', chunk => { stdout = appendCapped(stdout, chunk, 4 * 1024 * 1024); });
    child.stderr.on('data', chunk => { stderr = appendCapped(stderr, chunk, 256 * 1024); });
    child.once('error', error => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (killTimer) clearTimeout(killTimer);
      reject(error);
    });
    child.once('close', (code, signalName) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code, stdout, stderr, signal: signalName });
    });
  });
}

async function defaultProbeWorker() {
  return false;
}

async function defaultWakeWorker() {
  throw typed('wake_unconfigured', 'wake is not configured');
}

async function defaultDownloadFile() {
  throw typed('download_unconfigured', 'file download is not configured');
}

function defaultSnapshot() {
  return null;
}

async function defaultLoadRoles() {
  return null;
}

function sanitizeFilename(updateId, original, fileId, extension) {
  const generated = `${fileId.slice(-8)}.${extension || 'bin'}`;
  let base = typeof original === 'string' && original.length > 0 ? original : generated;
  base = base.replace(/[^A-Za-z0-9._-]/g, '_');
  base = base.replace(/\.{2,}/g, '_');
  base = base.replace(/^\.+/, '');
  if (base.length === 0) base = 'file.bin';
  const prefix = `${updateId}-`;
  base = base.slice(0, Math.max(1, 120 - prefix.length));
  return `${prefix}${base}`.slice(0, 120);
}

async function writeExclusive(path, bytes) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const handle = await open(path, flags, 0o600);
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
}

function alternateFilename(name, suffix) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  const room = Math.max(1, 120 - suffix.length - extension.length);
  return `${stem.slice(0, room)}${suffix}${extension}`;
}

async function saveAttachment(inboxDir, roleId, updateId, attachment, bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('downloaded file must be bytes');
  if (bytes.byteLength > FILE_LIMIT) throw typed('attachment_oversize', 'attachment exceeds size limit');
  const roleDir = join(inboxDir, roleId);
  await mkdir(roleDir, { recursive: true, mode: 0o700 });
  const st = await lstat(roleDir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid()) {
    throw typed('inbox_insecure', 'attachment inbox is insecure');
  }
  await chmod(roleDir, 0o700);
  const extension = attachment.extension || 'bin';
  const firstName = sanitizeFilename(updateId, attachment.fileName, attachment.fileId, extension);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const name = attempt === 0 ? firstName : alternateFilename(firstName, `-${randomBytes(3).toString('hex')}`);
    try {
      await writeExclusive(join(roleDir, name), bytes);
      return name;
    } catch (error) {
      if (error?.code !== 'EEXIST' || attempt === 3) throw error;
    }
  }
  throw typed('attachment_exists', 'attachment already exists');
}

function attachmentFor(message) {
  const candidates = [];
  if (message.document && typeof message.document === 'object') {
    candidates.push({ kind: 'document', fileId: message.document.file_id, fileSize: message.document.file_size, fileName: message.document.file_name, mimeType: message.document.mime_type });
  }
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const photo = message.photo.reduce((best, item) => {
      const size = Number.isSafeInteger(item?.file_size) ? item.file_size : (item?.width ?? 0) * (item?.height ?? 0);
      const bestSize = Number.isSafeInteger(best?.file_size) ? best.file_size : (best?.width ?? 0) * (best?.height ?? 0);
      return size >= bestSize ? item : best;
    }, message.photo[0]);
    candidates.push({ kind: 'photo', fileId: photo?.file_id, fileSize: photo?.file_size, extension: 'jpg' });
  }
  if (message.audio && typeof message.audio === 'object') {
    candidates.push({ kind: 'audio', fileId: message.audio.file_id, fileSize: message.audio.file_size, fileName: message.audio.file_name, mimeType: message.audio.mime_type, extension: message.audio.mime_type === 'audio/ogg' ? 'ogg' : 'bin' });
  }
  if (message.voice && typeof message.voice === 'object') {
    candidates.push({ kind: 'voice', fileId: message.voice.file_id, fileSize: message.voice.file_size, mimeType: message.voice.mime_type, extension: 'ogg' });
  }
  const found = candidates.find(candidate => typeof candidate.fileId === 'string' && candidate.fileId.length > 0);
  return found ?? null;
}

function objectValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function firstSessionId(...candidates) {
  return candidates.find(validSessionId) ?? null;
}

function compactionIndicated(event, step, result) {
  const labels = [event?.event, event?.type, step?.step_type]
    .filter(value => typeof value === 'string')
    .map(value => value.toLowerCase());
  if (labels.some(value => value.includes('compact') || value.includes('checkpoint'))) return true;
  for (const container of [event, step, result]) {
    if (!objectValue(container)) continue;
    if (container.compacted === true || container.context_compacted === true) return true;
    if (container.compaction !== undefined || container.checkpoint !== undefined || container.checkpoint_id !== undefined) return true;
  }
  return false;
}

export function parseExecutionOutput(stdout) {
  let sessionId = null;
  let model = null;
  let usage = null;
  let resultStatus = null;
  let resultError = null;
  let resultResponse = null;
  let compacted = false;
  const texts = [];
  let parsedAny = false;
  for (const line of String(stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    let decoded;
    try { decoded = JSON.parse(line); } catch { continue; }
    parsedAny = true;
    const event = objectValue(decoded);
    if (!event) continue;
    const result = objectValue(event.result);
    const step = objectValue(event.step_update);
    const init = objectValue(event.init);
    if (sessionId === null) {
      const legacySession = event.type === 'session' ? event.id : null;
      sessionId = firstSessionId(legacySession, event.conversation_id, event.session_id,
        result?.conversation_id, result?.session_id, step?.conversation_id, step?.session_id,
        init?.conversation_id, init?.session_id);
    }
    if (model === null) {
      const candidate = init?.model ?? event.model;
      if (typeof candidate === 'string' && candidate.trim()) model = candidate.trim().slice(0, 160);
    }
    if (['text', 'assistant'].includes(event.type) && typeof event.text === 'string') texts.push(event.text);
    if (step) {
      if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') texts.push(step.text_delta);
      usage = normalizeUsage(step.usage) ?? usage;
    }
    if (result) {
      if (typeof result.response === 'string') resultResponse = result.response;
      if (typeof result.status === 'string') resultStatus = result.status;
      if (result.error !== undefined) resultError = result.error;
      usage = normalizeUsage(result.usage) ?? usage;
    } else if (event.type === 'result') {
      if (typeof event.response === 'string') resultResponse = event.response;
      else if (typeof event.text === 'string') resultResponse = event.text;
      if (typeof event.status === 'string') resultStatus = event.status;
      if (event.error !== undefined) resultError = event.error;
      usage = normalizeUsage(event.usage) ?? usage;
    }
    if (compactionIndicated(event, step, result)) compacted = true;
  }
  const text = resultResponse !== null ? resultResponse : texts.join('');
  return {
    sessionId,
    text,
    parsedAny,
    model,
    usage,
    compacted,
    status: resultStatus,
    error: resultError,
    resultStatus,
    resultError,
  };
}

export function executionArgv(role, sessionId, text) {
  if (sessionId) {
    return ['agy', '--resume', sessionId, '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p', text];
  }
  return ['agy', '--dangerously-skip-permissions', '--output-format', 'stream-json', '-p', `${role.prompt}\n\nOwner message:\n${text}`];
}


export function compactExecutionArgv(sessionId, text) {
  if (!validSessionId(sessionId)) throw typed('session_invalid', 'conversation id is invalid');
  return ['agy', '-p', text, '--conversation', sessionId, '--output-format', 'stream-json'];
}

export function posixShellQuote(value) {
  if (typeof value !== 'string') throw new TypeError('shell argument must be a string');
  if (value.includes('\0')) throw new TypeError('NUL bytes are not allowed in shell arguments');
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function shellQuote(value) {
  return posixShellQuote(value);
}

export function remoteExecutionArgv(host, cwd, argv) {
  if (!validWorkerSshHost(host)) throw typed('worker_transport_unconfigured', 'cloud-worker ssh transport is not configured');
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw typed('worker_cwd_unconfigured', 'cloud-worker role folder is not configured');
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(part => typeof part !== 'string')) {
    throw typed('worker_command_invalid', 'remote worker argv is invalid');
  }
  if (cwd.includes('\0') || host.includes('\0') || argv.some(part => part.includes('\0'))) {
    throw typed('worker_command_invalid', 'remote worker command contains NUL');
  }
  const command = `cd ${posixShellQuote(cwd)} && exec ${argv.map(posixShellQuote).join(' ')}`;
  return ['ssh', '-o', 'BatchMode=yes', '-T', host, command];
}

function remoteAgyArgv(role, sessionId, text, workerSshHost) {
  if (typeof role.folder !== 'string' || !isAbsolute(role.folder)) {
    throw typed('worker_cwd_unconfigured', 'cloud-worker role folder is not configured');
  }
  return remoteExecutionArgv(workerSshHost, role.folder, executionArgv(role, sessionId, text));
}

function safeValue(value) {
  let rendered;
  try {
    rendered = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    rendered = undefined;
  }
  if (rendered === undefined) rendered = String(value);
  return rendered.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 160);
}

function commandParts(text) {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  const first = parts[0] ?? '';
  return { command: first.slice(1).split('@')[0].toLowerCase(), parts };
}

export function standardRoute(topic, registry, bound) {
  return topic.slug;
}

function emptyRegistry() {
  return { schemaVersion: 1, roles: [] };
}

export function createRouter(deps) {
  if (!deps || typeof deps !== 'object') throw new TypeError('router dependencies must be an object');
  for (const key of ['rolesPath', 'hibernatedPath', 'inboxDir']) {
    if (typeof deps[key] !== 'string' || !isAbsolute(deps[key])) throw new TypeError(`${key} must be an absolute path`);
  }
  const rolesPath = deps.rolesPath;
  const hibernatedPath = deps.hibernatedPath;
  const inboxDir = deps.inboxDir;
  const asrUrl = deps.asrUrl ?? 'http://127.0.0.1:44130/v1/audio/transcriptions';
  const fetchImpl = deps.fetchImpl ?? globalThis.fetch;
  const spawnImpl = deps.spawnImpl ?? defaultSpawn;
  const probeWorker = deps.probeWorker ?? defaultProbeWorker;
  const wakeWorker = deps.wakeWorker ?? defaultWakeWorker;
  const snapshotImpl = deps.snapshotImpl ?? defaultSnapshot;
  const downloadFileImpl = deps.downloadFileImpl ?? defaultDownloadFile;
  const needsYouSync = deps.needsYouSync ?? null;
  const herdrQuizRelay = deps.herdrQuizRelay ?? null;
  const inboxIntake = deps.inboxIntake ?? null;
  const ecosystemTriage = deps.ecosystemTriage ?? null;
  const loadRolesImpl = deps.loadRolesImpl ?? defaultLoadRoles;
  const now = deps.now ?? Date.now;
  const randomToken = deps.randomToken ?? (() => randomBytes(12).toString('hex'));
  const workerSshHost = deps.workerSshHost ?? null;
  const topicRoutesPath = deps.topicRoutesPath ?? null;
  const hilbertBotUsername = deps.hilbertBotUsername ?? null;
  const typingIntervalMs = deps.typingIntervalMs ?? 4500;
  if (workerSshHost !== null && !validWorkerSshHost(workerSshHost)) throw new TypeError('workerSshHost is invalid');
  if (topicRoutesPath !== null && (typeof topicRoutesPath !== 'string' || !isAbsolute(topicRoutesPath))) throw new TypeError('topicRoutesPath must be an absolute path');
  if (hilbertBotUsername !== null && !validTelegramBotUsername(hilbertBotUsername)) throw new TypeError('hilbertBotUsername is invalid');
  if (!Number.isSafeInteger(typingIntervalMs) || typingIntervalMs <= 0 || typingIntervalMs > 60000) throw new TypeError('typingIntervalMs must be 1..60000');
  for (const [name, fn] of Object.entries({ fetchImpl, spawnImpl, probeWorker, wakeWorker, snapshotImpl, downloadFileImpl, loadRolesImpl, now, randomToken })) {
    if (typeof fn !== 'function') throw new TypeError(`${name} must be a function`);
  }

  const turns = new Map();
  const sessionEpochs = new Map();
  let scanActive = false;
  let scanAgain = false;
  let scanContext = null;

  function requestScan() {
    if (!scanContext) return;
    if (scanActive) {
      scanAgain = true;
      return;
    }
    const { store, api, signal } = scanContext;
    void processInbound(store, api, signal).catch(() => {});
  }

  function sessionEpoch(roleId) {
    return sessionEpochs.get(roleId) ?? 0;
  }

  function rotateSessionEpoch(roleId) {
    const next = sessionEpoch(roleId) + 1;
    sessionEpochs.set(roleId, next);
    return next;
  }

  function token24() {
    const value = randomToken();
    if (typeof value !== 'string' || !/^[0-9a-f]{24}$/.test(value)) throw new TypeError('randomToken must return 24 lowercase hex characters');
    return value;
  }

  function threadOf(container) {
    return positiveInteger(container?.message_thread_id);
  }

  function reply(store, chatId, threadId, key, params) {
    const outgoing = { chat_id: chatId };
    if (threadId !== undefined) outgoing.message_thread_id = threadId;
    if (params.blocks) outgoing.blocks = params.blocks;
    else outgoing.text = params.text;
    if (params.buttons) outgoing.buttons = params.buttons;
    if (params.disable_notification !== undefined) outgoing.disable_notification = params.disable_notification;
    return store.enqueue(key, 'sendMessage', outgoing);
  }

  function safeReply(store, chatId, threadId, key, params) {
    try {
      reply(store, chatId, threadId, key, params);
    } catch {}
  }

  function beginProgress(store, api, chatId, threadId, role, updateId) {
    const stopToken = token24();
    let ownerId = null;
    try { ownerId = store.kvGet('owner_id'); } catch {}
    let tokenStored = false;
    try {
      store.putCallbackToken(stopToken, JSON.stringify({
        kind: 'stop', role: role.id, roleId: role.id, update: updateId, owner: ownerId,
      }), now() + CALLBACK_TTL_MS);
      tokenStored = true;
    } catch {}
    const action = { chat_id: chatId, action: 'typing' };
    const outgoing = {
      chat_id: chatId,
      text: '⏳ Working…',
    };
    if (tokenStored) {
      outgoing.reply_markup = { inline_keyboard: [[{ text: '■ Stop', callback_data: `s:${stopToken}`, style: 'danger' }]] };
    }
    if (threadId !== undefined) {
      action.message_thread_id = threadId;
      outgoing.message_thread_id = threadId;
    }
    const callQuietly = (method, params) => api.call(method, params, AbortSignal.timeout(2500)).catch(() => null);
    void callQuietly('sendChatAction', action);
    let messageId = null;
    const ready = (async () => {
      const sent = await callQuietly('sendMessage', outgoing);
      if (Number.isSafeInteger(sent?.message_id) && sent.message_id > 0) messageId = sent.message_id;
    })();
    const interval = setInterval(() => { void callQuietly('sendChatAction', action); }, typingIntervalMs);
    interval.unref?.();
    let finished = false;
    return {
      token: stopToken,
      async finish(terminalText) {
        if (finished) return;
        finished = true;
        clearInterval(interval);
        await ready.catch(() => {});
        if (!Number.isSafeInteger(messageId)) return;
        await api.call('editMessageText', {
          chat_id: chatId,
          message_id: messageId,
          text: terminalText,
          reply_markup: { inline_keyboard: [] },
        }, AbortSignal.timeout(2500)).catch(() => null);
      },
    };
  }

  function logExecutionFailure(role, errorCode, exitCode = null) {
    const row = { event: 'telegram_execution_failed', role: role.id, machine: role.machine, error_code: errorCode };
    if (Number.isSafeInteger(exitCode)) row.exit_code = exitCode;
    console.error(JSON.stringify(row));
  }

  function spawnFailureCode(error) {
    if (['worker_transport_unconfigured', 'worker_cwd_unconfigured', 'worker_command_invalid', 'execution_input_unsafe'].includes(error?.code)) return error.code;
    const system = sanitizeErrorCode(error?.code ?? 'spawn_error');
    return system.startsWith('spawn_') ? system : `spawn_${system}`;
  }

  function resultFailureCode(parsed) {
    const status = sanitizeErrorCode(parsed?.resultStatus ?? 'error');
    return status.startsWith('agent_') ? status : `agent_${status}`;
  }

  function resultFailed(parsed) {
    if (parsed?.resultError !== null && parsed?.resultError !== undefined && parsed?.resultError !== false) return true;
    return typeof parsed?.resultStatus === 'string' && !['SUCCESS', 'OK'].includes(parsed.resultStatus.toUpperCase());
  }

  async function loadRegistry() {
    try {
      const loaded = await loadRolesImpl(rolesPath);
      if (loaded && Array.isArray(loaded.roles)) return loaded;
    } catch {}
    return emptyRegistry();
  }

  function usableRole(role) {
    return role && typeof role.machine === 'string' && role.machine.length > 0
      && typeof role.tabName === 'string' && role.tabName.length > 0
      && typeof role.prompt === 'string' && role.prompt.trim().length > 0;
  }

  function findRole(registry, roleId) {
    const role = registry.roles.find(candidate => candidate?.id === roleId) ?? null;
    return usableRole(role) ? role : null;
  }

  function normalizedLaneKey(value) {
    if (typeof value !== 'string') return null;
    const key = value.trim().replace(/^#+/, '').trim().toLowerCase().replaceAll('_', '-').replace(/\s+/g, '-');
    return ROLE_ID_PATTERN.test(key) ? key : null;
  }

  function laneAlias(key) {
    if (key === 'lh-interview-coach') return 'lh-coach';
    if (key === 'iva-bot') return 'hilbert';
    return key;
  }

  function laneRole(role, route) {
    if (role.id === route) return role;
    return { ...role, id: route };
  }

  function resolveRoleForRoute(registry, route) {
    const exact = findRole(registry, route);
    if (exact) return exact;
    const wanted = laneAlias(normalizedLaneKey(route));
    if (!wanted) return null;
    const matches = [];
    for (const candidate of registry.roles) {
      if (!usableRole(candidate)) continue;
      const idKey = laneAlias(normalizedLaneKey(candidate.id));
      const spaceKeys = (Array.isArray(candidate.spaces) ? candidate.spaces : []).map(normalizedLaneKey).filter(Boolean).map(laneAlias);
      if (idKey === wanted || spaceKeys.includes(wanted)) matches.push(candidate);
    }
    return matches.length > 0 ? laneRole(matches[0], route) : null;
  }

  function roleIdForThread(store, chatId, threadId) {
    if (threadId === undefined) return null;
    const route = store.topicForThread(chatId, threadId);
    return typeof route === 'string' && route !== 'needs-you' ? route : null;
  }

  function reconcileTopics(store) {
    for (const creation of store.sentTopicCreations()) {
      const match = /^local:topic:create:(-?\d+):([a-z0-9][a-z0-9-]{0,62}):([a-z0-9][a-z0-9-]{0,62})$/.exec(creation.jobKey);
      if (!match) continue;
      try {
        store.bindTopic(match[3], Number(match[1]), creation.threadId);
      } catch {}
    }
  }

  function handleSetup(store, updateId, chatId, threadId, chatType, registry) {
    if (chatType === 'private') {
      store.enqueue('setup:settings', 'setMySettings', { has_topics_enabled: true, has_topic_sidebar: true });
    }
    const bound = new Set(store.routesForChat(chatId).map(route => route.route));
    const queued = [];
    for (const topic of STANDARD_TOPICS) {
      const route = standardRoute(topic, registry, bound);
      if (bound.has(route)) continue;
      store.enqueue(`topic:create:${chatId}:${topic.slug}:${route}`, 'createForumTopic', { chat_id: chatId, name: topic.title });
      queued.push(topic.title);
    }
    const known = STANDARD_TOPICS.filter(topic => bound.has(standardRoute(topic, registry, bound))).map(topic => topic.title);
    const text = queued.length > 0
      ? `topic setup queued: ${queued.join(', ')}${known.length > 0 ? `; already bound: ${known.join(', ')}` : ''}`
      : `topics already bound: ${known.join(', ') || 'none'}`;
    reply(store, chatId, threadId, `cmd:${updateId}:setup`, { text });
  }

  function topicUsage(registry) {
    const ids = [];
    for (const role of registry.roles) {
      if (!ROLE_ID_PATTERN.test(role?.id ?? '') || !usableRole(role) || ids.includes(role.id)) continue;
      ids.push(role.id);
    }
    return `usage: /topic add <role-id>\navailable roles: ${ids.length > 0 ? ids.join(', ') : 'none'}`;
  }

  function handleTopicAdd(store, updateId, chatId, threadId, parts, registry) {
    const roleId = parts.length === 3 && parts[1] === 'add' ? parts[2] : '';
    const role = ROLE_ID_PATTERN.test(roleId) ? findRole(registry, roleId) : null;
    if (!role) {
      reply(store, chatId, threadId, `cmd:${updateId}:topic`, { text: topicUsage(registry) });
      return;
    }
    store.enqueue(`topic:create:${chatId}:${role.id}:${role.id}`, 'createForumTopic', { chat_id: chatId, name: `#${role.tabName}` });
    reply(store, chatId, threadId, `cmd:${updateId}:topic`, { text: `topic creation queued for #${role.tabName}` });
  }

  function sameTopicRow(row, chatId, threadId) {
    const message = row.update?.message;
    return message?.chat?.id === chatId && threadOf(message) === threadId;
  }

  function archiveSession(store, roleId, sessionId) {
    if (!usableStoredSession(sessionId)) return;
    const key = `session-archive:${roleId}`;
    let existing = [];
    try {
      const value = store.kvGet(key);
      if (Array.isArray(value)) {
        existing = value.map(entry => typeof entry === 'string' ? entry : entry?.sessionId)
          .filter(usableStoredSession);
      }
    } catch {}
    existing.push(sessionId);
    try { store.kvSet(key, existing.slice(-20)); } catch {}
  }

  async function handleNew(store, updateId, chatId, threadId, registry) {
    const roleId = roleIdForThread(store, chatId, threadId);
    const role = roleId ? resolveRoleForRoute(registry, roleId) : null;
    if (!role) {
      reply(store, chatId, threadId, `cmd:${updateId}:new`, { text: 'no role bound here' });
      return;
    }
    const turn = turns.get(role.id) ?? null;
    const queuedRows = store.inboundRows().filter(row => row.update_id < updateId && sameTopicRow(row, chatId, threadId))
      .filter(row => !(typeof row.update.message.text === 'string' && row.update.message.text.trim().startsWith('/')));
    const queued = queuedRows.map(row => startOf(row.update.message));
    for (const row of queuedRows) {
      try { store.setInboundStatus(row.update_id, 'done'); } catch {}
    }
    rotateSessionEpoch(role.id);
    if (turn) turn.controller.abort();
    const priorSession = await resolveSession(store, role);
    archiveSession(store, role.id, priorSession);
    try { store.kvSet(`session:${role.id}`, null); } catch {}
    reply(store, chatId, threadId, `cmd:${updateId}:new`, { text: newReply({ running: turn !== null, queued }) });
  }

  function handleStop(store, updateId, chatId, threadId, registry) {
    const roleId = roleIdForThread(store, chatId, threadId);
    const role = roleId ? resolveRoleForRoute(registry, roleId) : null;
    const turn = role ? turns.get(role.id) : null;
    if (!turn) {
      reply(store, chatId, threadId, `cmd:${updateId}:stop`, { text: 'no active turn' });
      return;
    }
    turn.controller.abort();
    reply(store, chatId, threadId, `cmd:${updateId}:stop`, { text: 'stop requested — queued messages stay queued' });
  }

  function countLabel(value) {
    return Number.isSafeInteger(value) && value >= 0 ? String(value) : '?';
  }

  function checkpointLines(snapshot) {
    const running = Array.isArray(snapshot?.running) ? snapshot.running : [];
    const lines = [];
    for (const row of running) {
      if (lines.length >= 10) break;
      const checkpoint = row?.checkpoint;
      if (!checkpoint || typeof checkpoint.text !== 'string' || checkpoint.text.trim().length === 0) continue;
      const taskId = row.task_id ?? row.taskId ?? 'task';
      const phase = typeof checkpoint.phase === 'string' ? checkpoint.phase : 'working';
      lines.push(`${safeValue(taskId)} [${safeValue(phase)}]: ${safeValue(checkpoint.text)}`);
    }
    return lines;
  }

  async function handleStatus(store, updateId, chatId, threadId, registry) {
    const inbound = store.inboundRows();
    const pending = inbound.filter(row => row.status === 'pending').length;
    const buffered = inbound.filter(row => row.status === 'buffered').length;
    const waking = inbound.filter(row => row.status === 'wake-pending').length;
    const active = [...turns.keys()];
    let snapshot = null;
    try { snapshot = await snapshotImpl(); } catch {}
    const route = roleIdForThread(store, chatId, threadId);
    const role = route ? resolveRoleForRoute(registry, route) : null;
    let sessionMeta = null;
    if (role) {
      try {
        const activeSession = store.kvGet(`session:${role.id}`);
        if (usableStoredSession(activeSession)) sessionMeta = store.kvGet(`session-meta:${role.id}`) ?? null;
      } catch {}
    }
    const lines = [
      ...formatStatusLines({ route, role, snapshot, sessionMeta }),
      `pending inbound: ${pending}`,
      `buffered inbound: ${buffered}`,
      `wake-pending inbound: ${waking}`,
      `active turns: ${active.length > 0 ? active.join(', ') : 'none'}`,
    ];
    const checkpoints = [];
    if (!snapshot || typeof snapshot !== 'object') {
      lines.push('control room snapshot unavailable');
    } else {
      const running = Array.isArray(snapshot.running) ? snapshot.running.length : null;
      const slots = Array.isArray(snapshot.slots) ? snapshot.slots.length : null;
      lines.push(`control room: ${countLabel(running)} running, needs-you ${countLabel(snapshot.needsYouCount)}, slots ${countLabel(slots)}`);
      checkpoints.push(...checkpointLines(snapshot));
    }
    const blocks = [{ kind: 'text', text: `bridge status\n${lines.join('\n')}` }];
    if (checkpoints.length > 0) {
      blocks.push({ kind: 'details', text: `active checkpoints\n${checkpoints.join('\n')}` });
    }
    reply(store, chatId, threadId, `cmd:${updateId}:status`, { blocks });
  }

  async function handleCompact(store, api, updateId, chatId, threadId, parts, registry, rowStatus = 'pending') {
    const roleId = roleIdForThread(store, chatId, threadId);
    const role = roleId ? resolveRoleForRoute(registry, roleId) : null;
    if (!role) {
      reply(store, chatId, threadId, `cmd:${updateId}:compact`, { text: 'no role bound here' });
      return true;
    }
    if (turns.has(role.id)) {
      safeReply(store, chatId, threadId, `cmd:${updateId}:compact`, { text: 'compaction queued — current turn will finish first' });
      return false;
    }
    const sessionId = await resolveSession(store, role);
    if (!sessionId) {
      reply(store, chatId, threadId, `cmd:${updateId}:compact`, { text: 'nothing to compact — no conversation has started' });
      return true;
    }
    const instructions = parts.slice(1).join(' ');
    const started = await routeText(store, api, updateId, 'pending', role, `/compact${instructions ? ` ${instructions}` : ''}`, chatId, threadId, { compact: true });
    return started === true;
  }

  async function handleCommand(store, api, updateId, message, text, registry, rowStatus = 'pending') {
    const chatId = message.chat.id;
    const threadId = threadOf(message);
    const { command, parts } = commandParts(text);
    if (command === 'setup') {
      await registerMenu(api, { ownerId: store.kvGet('owner_id'), groupChatId: store.kvGet('group_chat_id') }, scanContext?.signal);
      handleSetup(store, updateId, chatId, threadId, message.chat.type, registry);
    } else if (deps.cockpit && ['status', 'diff', 'report', 'digest'].includes(command)) {
      await deps.cockpit.command(message, command, parts.slice(1), updateId, registry);
    }
    else if (command === 'topic') handleTopicAdd(store, updateId, chatId, threadId, parts, registry);
    else if (command === 'new') await handleNew(store, updateId, chatId, threadId, registry);
    else if (command === 'stop') handleStop(store, updateId, chatId, threadId, registry);
    else if (command === 'compact') return handleCompact(store, api, updateId, chatId, threadId, parts, registry, rowStatus);
    else if (command === 'status') await handleStatus(store, updateId, chatId, threadId, registry);
    else reply(store, chatId, threadId, `cmd:${updateId}:unknown`, { text: 'unknown command — valid commands: /setup /topic /new /stop /compact /status /diff /report /digest' });
    return true;
  }

  function usableStoredSession(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 1024 && !value.includes('\0');
  }

  async function resolveSession(store, role) {
    const key = `session:${role.id}`;
    let stored;
    try { stored = store.kvGet(key); } catch { stored = undefined; }
    if (usableStoredSession(stored)) return stored;
    if (stored === null) return null;
    let document = null;
    try { document = JSON.parse(await readFile(hibernatedPath, 'utf8')); } catch {}
    const entries = Array.isArray(document?.entries) ? document.entries : [];
    const entry = entries.find(candidate => candidate?.roleId === role.id && candidate?.harness === 'agy' && usableStoredSession(candidate.sessionId));
    if (!entry) return null;
    try { store.kvSet(key, entry.sessionId); } catch {}
    return entry.sessionId;
  }

  function persistExecutionMeta(store, role, parsed) {
    const meta = { updatedAt: new Date(now()).toISOString() };
    if (parsed.model) meta.model = parsed.model;
    if (parsed.usage) meta.usage = parsed.usage;
    try { store.kvSet(`session-meta:${role.id}`, meta); } catch {}
  }

  function completeTurn(store, updateId, role, chatId, threadId, turn, outcome) {
    const finish = async result => {
      let terminal = '✅ Done — reply below';
      try {
        const parsed = parseExecutionOutput(result?.stdout ?? '');
        const epochCurrent = (turn.sessionEpoch ?? sessionEpoch(role.id)) === sessionEpoch(role.id);
        if (parsed.sessionId && epochCurrent) {
          try { store.kvSet(`session:${role.id}`, parsed.sessionId); } catch {}
          persistExecutionMeta(store, role, parsed);
        }
        let text;
        if (turn.controller.signal.aborted) {
          text = 'turn stopped';
          terminal = '■ Stopped';
        } else if (Number.isSafeInteger(result?.code) && result.code !== 0) {
          logExecutionFailure(role, 'exit_nonzero', result.code);
          text = executionFailureMessage({ errorCode: 'exit_nonzero', exitCode: result.code, machine: role.machine });
          terminal = '⚠️ Failed — reply below';
        } else if (resultFailed(parsed)) {
          const code = resultFailureCode(parsed);
          logExecutionFailure(role, code, Number.isSafeInteger(result?.code) ? result.code : null);
          text = executionFailureMessage({ errorCode: code, exitCode: result?.code, machine: role.machine });
          terminal = '⚠️ Failed — reply below';
        } else if (typeof result?.signal === 'string' && result.signal) {
          const code = `terminated_${sanitizeErrorCode(result.signal)}`;
          logExecutionFailure(role, code, null);
          text = executionFailureMessage({ errorCode: code, machine: role.machine });
          terminal = '⚠️ Failed — reply below';
        } else if (parsed.text.length > 0) text = parsed.text;
        else if (parsed.compacted || turn.compact === true) text = 'context compacted';
        else if (parsed.parsedAny) text = 'turn completed (no text output)';
        else {
          text = String(result?.stdout ?? '').trim().slice(0, 3500);
          if (text.length === 0 && result?.code === 0) text = 'turn completed (no text output)';
          if (text.length === 0) {
            logExecutionFailure(role, 'empty_result', Number.isSafeInteger(result?.code) ? result.code : null);
            text = executionFailureMessage({ errorCode: 'empty_result', exitCode: result?.code, machine: role.machine });
            terminal = '⚠️ Failed — reply below';
          }
        }
        safeReply(store, chatId, threadId, `turn:${updateId}:reply`, { blocks: [{ kind: 'text', text }] });
      } finally {
        try { await turn.progress?.finish(terminal); } catch {}
        turns.delete(role.id);
        requestScan();
      }
    };
    const failure = async error => {
      let terminal = '⚠️ Failed — reply below';
      try {
        const stopped = turn.controller.signal.aborted;
        const code = stopped ? 'stopped' : spawnFailureCode(error);
        if (!stopped) logExecutionFailure(role, code, null);
        const text = stopped ? 'turn stopped' : executionFailureMessage({ errorCode: code, machine: role.machine });
        if (stopped) terminal = '■ Stopped';
        safeReply(store, chatId, threadId, `turn:${updateId}:reply`, { text });
      } finally {
        try { await turn.progress?.finish(terminal); } catch {}
        turns.delete(role.id);
        requestScan();
      }
    };
    void Promise.resolve(outcome).then(finish, failure).catch(() => { turns.delete(role.id); });
  }

  async function executeRole(store, api, updateId, role, text, chatId, threadId, options = {}) {
    if (turns.has(role.id)) return false;
    const sessionId = await resolveSession(store, role);
    const controller = new AbortController();
    const progress = beginProgress(store, api, chatId, threadId, role, updateId);
    const turn = { controller, startedAt: now(), updateId, progress, compact: options.compact === true, sessionEpoch: sessionEpoch(role.id) };
    turns.set(role.id, turn);
    if (options.compact !== true) {
      const pendingRoleContext = peekPendingRoleContext(store, role.id);
      if (pendingRoleContext) text = `${text}\n\n${pendingRoleContext}`;
    }
    let outcome;
    let executionStarted = false;
    try {
      let argv;
      let cwd;
      const commandArgv = options.compact === true
        ? compactExecutionArgv(sessionId, text)
        : executionArgv(role, sessionId, text);
      if (role.machine === 'cloud-worker') {
        argv = remoteExecutionArgv(workerSshHost, role.folder, commandArgv);
        cwd = undefined;
      } else {
        argv = commandArgv;
        cwd = typeof role.folder === 'string' && isAbsolute(role.folder) ? role.folder : undefined;
      }
      outcome = spawnImpl(argv, { cwd, signal: controller.signal });
      executionStarted = true;
    } catch (error) {
      outcome = Promise.reject(error);
    }
    try {
      store.setInboundStatus(updateId, 'done');
    } catch (error) {
      controller.abort();
      turns.delete(role.id);
      throw error;
    }
    if (executionStarted && options.compact !== true) {
      try { consumePendingRoleContext(store, role.id); } catch {}
    }
    completeTurn(store, updateId, role, chatId, threadId, turn, outcome);
    return true;
  }

  async function customReplyAnswer(api, message, signal) {
    if (typeof message.text === 'string') return message.text;
    const attachment = attachmentFor(message);
    if (!attachment || attachment.kind !== 'voice') return null;
    if (typeof attachment.fileId !== 'string' || attachment.fileId.length > 256
        || /[\u0000-\u001f\u007f\s]/.test(attachment.fileId)) return null;
    if (Number.isSafeInteger(attachment.fileSize) && attachment.fileSize > FILE_LIMIT) return null;
    const bytes = await downloadFileImpl(api, attachment.fileId);
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > FILE_LIMIT) return null;
    return transcribe(bytes, signal);
  }

  async function transcribe(bytes, signal) {
    const form = new FormData();
    form.append('file', new Blob([bytes], { type: 'audio/ogg' }), 'audio.ogg');
    form.append('model', 'gigaam');
    form.append('response_format', 'json');
    const timeout = AbortSignal.timeout(60000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetchImpl(asrUrl, { method: 'POST', redirect: 'error', body: form, signal: combined });
    const status = Number(response?.status);
    if (!Number.isSafeInteger(status) || status < 200 || status >= 300) throw typed('asr_unavailable', 'asr unavailable');
    const body = await response.json();
    if (typeof body?.text !== 'string') throw typed('asr_unavailable', 'asr malformed response');
    return body.text.slice(0, 100000);
  }

  async function saveDownloadedAttachment(store, updateId, role, attachment, bytes, chatId, threadId) {
    try {
      await saveAttachment(inboxDir, role.id, updateId, attachment, bytes);
      return true;
    } catch {
      safeReply(store, chatId, threadId, `attachment:${updateId}:save`, { text: 'attachment could not be saved securely' });
      return false;
    }
  }

  async function prepareAttachments(store, api, updateId, role, message, text, chatId, threadId, signal) {
    const attachment = attachmentFor(message);
    if (!attachment) return { text, done: false };
    const oversize = Number.isSafeInteger(attachment.fileSize) && attachment.fileSize > FILE_LIMIT;
    const voiceRequest = attachment.kind === 'voice' || (attachment.kind === 'audio' && attachment.mimeType === 'audio/ogg');
    if (oversize) {
      reply(store, chatId, threadId, `attachment:${updateId}:oversize`, { text: voiceRequest ? 'voice note exceeds the 25 MiB limit — transcription skipped' : 'attachment exceeds the 25 MiB limit' });
      return { text, done: voiceRequest || text.trim().length === 0 };
    }
    let bytes;
    try {
      bytes = await downloadFileImpl(api, attachment.fileId);
      if (!(bytes instanceof Uint8Array)) throw new TypeError('download did not return bytes');
      if (bytes.byteLength > FILE_LIMIT) throw typed('attachment_oversize', 'attachment exceeds size limit');
    } catch {
      reply(store, chatId, threadId, `attachment:${updateId}:download`, { text: voiceRequest ? ASR_FAILURE : 'attachment download is temporarily unavailable' });
      return { text, done: voiceRequest || text.trim().length === 0 };
    }
    await saveDownloadedAttachment(store, updateId, role, attachment, bytes, chatId, threadId);
    if (!voiceRequest) return { text, done: false };
    try {
      const transcript = await transcribe(bytes, signal);
      const renderedTranscript = transcript.trim().length > 0 ? transcript : '(empty transcript)';
      reply(store, chatId, threadId, `voice:${updateId}:transcript`, { blocks: [{ kind: 'transcript', text: renderedTranscript }] });
      return { text: transcript, done: false };
    } catch {
      reply(store, chatId, threadId, `voice:${updateId}:failed`, { text: ASR_FAILURE });
      return { text, done: true };
    }
  }

  async function routeText(store, api, updateId, rowStatus, role, text, chatId, threadId, options = {}) {
    if (role.machine === 'cloud-worker') {
      let reachable = false;
      try { reachable = Boolean(await probeWorker()); } catch {}
      if (!reachable) {
        if (rowStatus === 'wake-pending' || rowStatus === 'buffered') return 'deferred';
        try { store.kvSet(`prepared:${updateId}`, text); } catch {}
        store.setInboundStatus(updateId, 'buffered');
        const wakeToken = token24();
        const cancelToken = token24();
        const expiresAt = now() + CALLBACK_TTL_MS;
        store.putCallbackToken(wakeToken, JSON.stringify({ kind: 'wake', update: updateId }), expiresAt);
        store.putCallbackToken(cancelToken, JSON.stringify({ kind: 'cancel', update: updateId }), expiresAt);
        reply(store, chatId, threadId, `buffer:${updateId}:${wakeToken}`, {
          text: 'cloud-worker is asleep — message buffered',
          buttons: [[
            { text: '⚡ Wake cloud-worker & send', callback_data: `w:${wakeToken}`, style: 'success' },
            { text: 'Cancel', callback_data: `c:${cancelToken}`, style: 'danger' },
          ]],
        });
        return 'buffered';
      }
    }
    return executeRole(store, api, updateId, role, text, chatId, threadId, options);
  }

  function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function textHasUsernameMention(text, username) {
    if (typeof text !== 'string') return false;
    const pattern = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escapeRegExp(username)}(?![\\p{L}\\p{N}_])`, 'giu');
    return pattern.test(text);
  }

  function entityHasUsernameMention(text, entities, username) {
    if (typeof text !== 'string' || !Array.isArray(entities)) return false;
    for (const entity of entities) {
      if (!entity || typeof entity !== 'object') continue;
      if (entity.type === 'text_mention' && typeof entity.user?.username === 'string'
          && entity.user.username.toLowerCase() === username) return true;
      if (entity.type !== 'mention') continue;
      if (!Number.isSafeInteger(entity.offset) || entity.offset < 0
          || !Number.isSafeInteger(entity.length) || entity.length <= 0) continue;
      const token = text.slice(entity.offset, entity.offset + entity.length).toLowerCase();
      if (token === `@${username}` || token === username) return true;
    }
    return false;
  }

  function hilbertGuardedMessage(message) {
    if (hilbertBotUsername === null || !['group', 'supergroup'].includes(message?.chat?.type)) return false;
    const username = hilbertBotUsername.toLowerCase();
    const repliedUsername = message.reply_to_message?.from?.username;
    if (typeof repliedUsername === 'string' && repliedUsername.toLowerCase() === username) return true;
    return textHasUsernameMention(message.text, username)
      || textHasUsernameMention(message.caption, username)
      || entityHasUsernameMention(message.text, message.entities, username)
      || entityHasUsernameMention(message.caption, message.caption_entities, username);
  }

  function quietUnboundHint(store, chatId, threadId, updateId) {
    const key = `unbound-hint:${chatId}:${threadId ?? 'none'}`;
    const at = now();
    let expiresAt;
    try { expiresAt = store.kvGet(key); } catch { expiresAt = undefined; }
    if (Number.isSafeInteger(expiresAt) && expiresAt > at) return;
    try {
      store.kvSet(key, at + CALLBACK_TTL_MS);
    } catch {
      return;
    }
    safeReply(store, chatId, threadId, `route:${updateId}:missing`, {
      text: 'no role bound to this topic — use /setup or /topic add <role>',
      disable_notification: true,
    });
  }

  async function handleMessage(store, api, row, registry, signal) {
    const updateId = row.update_id;
    const message = row.update.message;
    const chatId = message.chat.id;
    const threadId = threadOf(message);
    const hasContent = ['text', 'caption', 'voice', 'audio', 'document', 'photo'].some(key => message[key] !== undefined);
    if (!hasContent) {
      store.setInboundStatus(updateId, 'done');
      return;
    }
    if (hilbertGuardedMessage(message)) {
      store.setInboundStatus(updateId, 'done');
      return;
    }
    const rawText = typeof message.text === 'string' ? message.text : null;
    const intakeRoute = threadId === undefined ? null : store.topicForThread(chatId, threadId);
    if (inboxIntake && typeof inboxIntake.isIntakeRoute === 'function' && inboxIntake.isIntakeRoute(intakeRoute)) {
      const handled = await inboxIntake.handleMessage(store, api, message, updateId);
      if (handled !== false) {
        store.setInboundStatus(updateId, 'done');
        return;
      }
    }
    if (herdrQuizRelay && typeof herdrQuizRelay.submitQuizWriteIn === 'function') {
      const handled = await herdrQuizRelay.submitQuizWriteIn(message, () => customReplyAnswer(api, message, signal), signal);
      if (handled) {
        store.setInboundStatus(updateId, 'done');
        return;
      }
    }
    if (needsYouSync && typeof needsYouSync.handleReply === 'function') {
      const handled = await needsYouSync.handleReply(message, () => customReplyAnswer(api, message, signal), signal, updateId);
      if (handled) {
        store.setInboundStatus(updateId, 'done');
        return;
      }
    }
    if (rawText?.startsWith('/')) {
      const complete = await handleCommand(store, api, updateId, message, rawText, registry, row.status);
      if (complete !== false) store.setInboundStatus(updateId, 'done');
      return;
    }
    const route = threadId === undefined ? null : store.topicForThread(chatId, threadId);
    if (!route) {
      quietUnboundHint(store, chatId, threadId, updateId);
      store.setInboundStatus(updateId, 'done');
      return;
    }
    if (route === 'needs-you') {
      reply(store, chatId, threadId, `route:${updateId}:notice`, { text: 'this topic is a notification inbox only' });
      store.setInboundStatus(updateId, 'done');
      return;
    }
    const role = resolveRoleForRoute(registry, route);
    if (!role) {
      reply(store, chatId, threadId, `role:${updateId}:missing`, { text: 'role is not configured in roles.json' });
      store.setInboundStatus(updateId, 'done');
      return;
    }
    if (turns.has(role.id)) return;
    let text = rawText ?? (typeof message.caption === 'string' ? message.caption : '');
    let cached = null;
    try {
      const stored = store.kvGet(`prepared:${updateId}`);
      if (typeof stored === 'string') cached = stored;
    } catch {}
    const prepared = cached !== null ? { text: cached, done: false }
      : await prepareAttachments(store, api, updateId, role, message, text, chatId, threadId, signal);
    if (prepared.done) {
      store.setInboundStatus(updateId, 'done');
      return;
    }
    text = cached !== null ? prepared.text : appendReplyContext(prepared.text, message);
    if (typeof text !== 'string' || text.trim().length === 0) {
      store.setInboundStatus(updateId, 'done');
      return;
    }
    await routeText(store, api, updateId, row.status, role, text, chatId, threadId);
  }

  async function handleCallback(store, row, signal) {
    const updateId = row.update_id;
    const callback = row.update.callback_query;
    const message = callback.message;
    const chatId = message.chat.id;
    const threadId = threadOf(message);
    try {
      const data = typeof callback.data === 'string' ? callback.data : '';
      if (inboxIntake && typeof inboxIntake.isCallback === 'function' && inboxIntake.isCallback(data)) {
        inboxIntake.handleCallback(store, callback);
        return;
      }
      if (data.startsWith('cp:')) {
        await deps.cockpit?.callback(callback, updateId);
        return;
      }
      if (data.startsWith('hq:')) {
        await herdrQuizRelay?.submitQuizChoice(callback, signal);
        return;
      }
      if (ecosystemTriage && typeof ecosystemTriage.isCallback === 'function' && ecosystemTriage.isCallback(data)) {
        await ecosystemTriage.handleCallback(callback, signal);
        return;
      }
      if (data.startsWith('q:')) {
        if (needsYouSync && typeof needsYouSync.handleCallback === 'function') {
          await needsYouSync.handleCallback(callback, signal, updateId);
        }
        return;
      }
      if (!/^[swc]:[0-9a-f]{24}$/.test(data)) return;
      const token = data.slice(2);
      if (data.startsWith('s:')) {
        let ownerId = null;
        try { ownerId = store.kvGet('owner_id'); } catch {}
        if (!Number.isSafeInteger(ownerId) || callback.from?.id !== ownerId) return;
        let actionJson = null;
        try { actionJson = store.takeCallbackToken(token); } catch {}
        if (!actionJson) return;
        let action = null;
        try { action = JSON.parse(actionJson); } catch {}
        const roleId = action?.roleId ?? action?.role;
        if (action?.kind === 'stop' && typeof roleId === 'string'
            && Number.isSafeInteger(action.update) && action.update > 0) {
          const turn = turns.get(roleId);
          if (turn && turn.updateId === action.update) {
            turn.controller.abort();
          }
        }
        return;
      }
      let actionJson = null;
      try { actionJson = store.takeCallbackToken(token); } catch {}
      if (!actionJson) return;
      let action = null;
      try { action = JSON.parse(actionJson); } catch {}
      if (!action || !Number.isSafeInteger(action.update) || action.update <= 0) return;
      const target = store.inboundRows().find(candidate => candidate.update_id === action.update);
      const targetThread = threadId ?? threadOf(target?.update?.message);
      if (action.kind === 'wake') {
        try {
          await wakeWorker();
          if (target?.status === 'buffered') store.setInboundStatus(action.update, 'wake-pending');
          reply(store, chatId, targetThread, `callback:${updateId}:wake`, { text: 'wake requested — delivering when reachable' });
        } catch {
          if (target?.status === 'buffered') store.setInboundStatus(action.update, 'pending');
          safeReply(store, chatId, targetThread, `callback:${updateId}:wake-failed`, { text: 'wake failed or not configured' });
        }
      } else if (action.kind === 'cancel') {
        store.setInboundStatus(action.update, 'done');
        reply(store, chatId, targetThread, `callback:${updateId}:cancel`, { text: 'cancelled — buffered message dropped' });
      }
    } finally {
      store.setInboundStatus(updateId, 'done');
    }
  }

  function bufferedRowRole(store, row, registry) {
    const message = row.update?.message;
    if (!message) return null;
    const threadId = threadOf(message);
    const route = threadId === undefined ? null : store.topicForThread(message.chat.id, threadId);
    if (typeof route !== 'string' || route === 'needs-you') return null;
    return resolveRoleForRoute(registry, route);
  }

  async function scanInbound(store, api, signal) {
    if (topicRoutesPath !== null) seedTopicRoutes(store, topicRoutesPath);
    reconcileTopics(store);
    const registry = await loadRegistry();
    for (let row of store.inboundRows()) {
      if (signal?.aborted) return;
      try {
        if (row.status === 'buffered') {
          const role = bufferedRowRole(store, row, registry);
          if (!role || role.machine !== 'cloud-worker') continue;
          let reachable = false;
          try { reachable = Boolean(await probeWorker()); } catch {}
          if (!reachable) continue;
          store.setInboundStatus(row.update_id, 'pending');
          row = { ...row, status: 'pending' };
        }
        if (row.update?.callback_query) await handleCallback(store, row, signal);
        else if (row.update?.message) await handleMessage(store, api, row, registry, signal);
        else store.setInboundStatus(row.update_id, 'done');
      } catch (error) {
        console.error(`inbound_failed:${error?.code ?? error?.name ?? 'unknown'}`);
        try { store.setInboundStatus(row.update_id, 'failed'); } catch {}
      }
    }
  }

  async function processInbound(store, api, signal) {
    scanContext = { store, api, signal };
    if (scanActive) {
      scanAgain = true;
      return;
    }
    scanActive = true;
    try {
      for (let pass = 0; pass < 20; pass += 1) {
        scanAgain = false;
        await scanInbound(store, api, signal);
        if (signal?.aborted) break;
        await new Promise(resolve => setImmediate(resolve));
        const hasWaitingRows = store.inboundRows().some(row => row.status === 'pending' || row.status === 'wake-pending');
        if (!scanAgain && (!hasWaitingRows || turns.size > 0)) break;
        if (!scanAgain && !hasWaitingRows) break;
      }
    } finally {
      scanActive = false;
    }
  }

  return {
    processInbound,
    activeTurns: () => [...turns.entries()].map(([roleId, turn]) => ({ roleId, startedAt: turn.startedAt })),
    close: () => {
      scanContext = null;
      scanAgain = false;
      for (const turn of turns.values()) turn.controller.abort();
    },
  };
}
