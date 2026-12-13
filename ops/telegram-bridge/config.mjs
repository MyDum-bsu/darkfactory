import { closeSync, fstatSync, openSync, readSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parseEnv } from 'node:util';

const CONFIG_ERROR = 'config_insecure_or_missing';
const MAX_ENV_FILE = 64 * 1024;

function failure() {
  throw Object.assign(new Error(CONFIG_ERROR), { code: CONFIG_ERROR });
}

function strictInteger(text, predicate) {
  if (typeof text !== 'string' || !/^-?[1-9]\d*$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && predicate(value) ? value : null;
}

export function readSecureFile(path, limit = MAX_ENV_FILE) {
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) failure();
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    failure();
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || (st.mode & 0o400) === 0 || st.nlink !== 1 || st.size > limit) failure();
    const buffer = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const count = readSync(fd, buffer, offset, st.size - offset, offset);
      if (count <= 0) failure();
      offset += count;
    }
    return buffer.toString('utf8');
  } catch (error) {
    if (error?.code === CONFIG_ERROR) throw error;
    failure();
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function optionalAbsolute(source, key) {
  if (!Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096 || !isAbsolute(value) || /[\u0000-\u001f\u007f]/.test(value)) failure();
  return value;
}

function optionalUrl(source, key) {
  if (!Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  let parsed;
  try { parsed = new URL(value); } catch { failure(); }
  const loopbackHttp = parsed.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !loopbackHttp) failure();
  if (parsed.username || parsed.password) failure();
  return value;
}

function optionalWriteToken(source, key) {
  if (!Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 || !/^[\x21-\x7e]+$/.test(value)) failure();
  return value;
}

const BOOLEAN_VALUES = new Map([
  ['1', true],
  ['true', true],
  ['yes', true],
  ['on', true],
  ['0', false],
  ['false', false],
  ['no', false],
  ['off', false],
]);

function optionalBoolean(source, key) {
  if (!Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  if (typeof value !== 'string') failure();
  const parsed = BOOLEAN_VALUES.get(value.trim().toLowerCase());
  if (parsed === undefined) failure();
  return parsed;
}

function optionalGceName(source, key) {
  if (!Object.hasOwn(source, key)) return undefined;
  const value = source[key];
  if (typeof value !== 'string' || !/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value)) failure();
  return value;
}

export function validTelegramBotUsername(value) {
  return typeof value === 'string' && value.length >= 5 && value.length <= 32
    && /^[a-z][a-z0-9_]*$/.test(value) && value.endsWith('bot');
}

export function validWorkerSshHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 320 || /[\s\u0000-\u001f\u007f]/.test(value)) return false;
  const parts = value.split('@');
  if (parts.length > 2) return false;
  const host = parts.at(-1);
  const user = parts.length === 2 ? parts[0] : null;
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(host) || host.includes('..')) return false;
  return user === null || /^[A-Za-z0-9._-]{1,64}$/.test(user);
}

export function configSource(env) {
  let source;
  if (Object.hasOwn(env, 'TELEGRAM_ENV_FILE')) {
    try {
      source = parseEnv(readSecureFile(env.TELEGRAM_ENV_FILE));
    } catch (error) {
      if (error?.code === CONFIG_ERROR) throw error;
      failure();
    }
  } else {
    source = env;
  }
  return source;
}

export function loadConfig(env = process.env) {
  const source = configSource(env);
  const token = source.TELEGRAM_BOT_TOKEN;
  const match = typeof token === 'string' ? /^([1-9]\d*):[A-Za-z0-9_-]+$/.exec(token) : null;
  const ownerId = strictInteger(source.TELEGRAM_OWNER_USER_ID, value => value > 0);
  let groupChatId = null;
  if (Object.hasOwn(source, 'TELEGRAM_GROUP_CHAT_ID')) {
    groupChatId = strictInteger(source.TELEGRAM_GROUP_CHAT_ID, value => value < 0);
    if (groupChatId === null) failure();
  }
  if (!match || ownerId === null) failure();
  const config = { token, botId: match[1], ownerId, groupChatId };
  for (const key of ['TELEGRAM_ROLES_JSON', 'TELEGRAM_CONTROL_SNAPSHOT', 'TELEGRAM_INBOX_DIR', 'TELEGRAM_TOPIC_ROUTES_JSON']) {
    const value = optionalAbsolute(source, key);
    if (value !== undefined) config[key] = value;
  }
  for (const key of ['TELEGRAM_ASR_URL', 'TELEGRAM_WORKER_PROBE_URL']) {
    const value = optionalUrl(source, key);
    if (value !== undefined) config[key] = value;
  }
  for (const key of ['DF_CONTROL_ROOM_URL', 'DF_CONTROL_ROOM_ACTION_URL']) {
    if (!Object.hasOwn(source, key)) continue;
    const parsed = new URL(optionalUrl(source, key));
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) failure();
    config[key] = parsed.href;
  }
  if (Object.hasOwn(source, 'TELEGRAM_DIGEST_TZ')) {
    const tz = source.TELEGRAM_DIGEST_TZ;
    if (typeof tz !== 'string' || !tz) failure();
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { failure(); }
    config.TELEGRAM_DIGEST_TZ = tz;
  }
  const ownerWriteToken = optionalWriteToken(source, 'DF_CONTROL_ROOM_WRITE_TOKEN');
  if (ownerWriteToken !== undefined) {
    if (config.DF_CONTROL_ROOM_URL === undefined) failure();
    config.DF_CONTROL_ROOM_WRITE_TOKEN = ownerWriteToken;
  }
  const hasHandoffPort = Object.hasOwn(source, 'DF_HILBERT_HANDOFF_PORT');
  const handoffToken = optionalWriteToken(source, 'DF_HILBERT_HANDOFF_TOKEN');
  if (hasHandoffPort !== (handoffToken !== undefined)) failure();
  if (hasHandoffPort) {
    const handoffPort = strictInteger(source.DF_HILBERT_HANDOFF_PORT, value => value > 0 && value <= 65535);
    if (handoffPort === null) failure();
    config.DF_HILBERT_HANDOFF_PORT = handoffPort;
    config.DF_HILBERT_HANDOFF_TOKEN = handoffToken;
  }
  if (Object.hasOwn(source, 'DF_HILBERT_BOT_USERNAME')) {
    const value = source.DF_HILBERT_BOT_USERNAME;
    if (!validTelegramBotUsername(value)) failure();
    config.DF_HILBERT_BOT_USERNAME = value;
  }
  if (Object.hasOwn(source, 'TELEGRAM_HERDR_QUIZ_HOSTS')) {
    const value = source.TELEGRAM_HERDR_QUIZ_HOSTS;
    if (typeof value !== 'string' || value.length === 0 || value.length > 200) failure();
    const hosts = value.split(',');
    if (new Set(hosts).size !== hosts.length
        || hosts.some(host => !/^cloud-(?:worker|hub)$/.test(host))) failure();
    config.TELEGRAM_HERDR_QUIZ_HOSTS = hosts;
  }
  if (Object.hasOwn(source, 'TELEGRAM_WORKER_SSH_HOST')) {
    const value = source.TELEGRAM_WORKER_SSH_HOST;
    if (!validWorkerSshHost(value)) failure();
    config.TELEGRAM_WORKER_SSH_HOST = value;
  }
  const instance = optionalGceName(source, 'TELEGRAM_WORKER_GCE_INSTANCE');
  const zone = optionalGceName(source, 'TELEGRAM_WORKER_GCE_ZONE');
  if ((instance === undefined) !== (zone === undefined)) failure();
  if (instance !== undefined) {
    config.TELEGRAM_WORKER_GCE_INSTANCE = instance;
    config.TELEGRAM_WORKER_GCE_ZONE = zone;
  }
  for (const key of ['TELEGRAM_ALERTS_ENABLED', 'TELEGRAM_NEEDS_YOU_QUESTIONS_ONLY']) {
    const value = optionalBoolean(source, key);
    if (value !== undefined) config[key] = value;
  }
  return config;
}
