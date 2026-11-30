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

function readSecureEnvFile(path) {
  if (typeof path !== 'string' || path.length === 0 || !isAbsolute(path)) failure();
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    failure();
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0 || (st.mode & 0o400) === 0 || st.size > MAX_ENV_FILE) failure();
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

export function loadConfig(env = process.env) {
  let source;
  if (Object.hasOwn(env, 'TELEGRAM_ENV_FILE')) {
    try {
      source = parseEnv(readSecureEnvFile(env.TELEGRAM_ENV_FILE));
    } catch (error) {
      if (error?.code === CONFIG_ERROR) throw error;
      failure();
    }
  } else {
    source = env;
  }
  const token = source.TELEGRAM_BOT_TOKEN;
  const match = typeof token === 'string' ? /^([1-9]\d*):[A-Za-z0-9_-]+$/.exec(token) : null;
  const ownerId = strictInteger(source.TELEGRAM_OWNER_USER_ID, value => value > 0);
  let groupChatId = null;
  if (Object.hasOwn(source, 'TELEGRAM_GROUP_CHAT_ID')) {
    groupChatId = strictInteger(source.TELEGRAM_GROUP_CHAT_ID, value => value < 0);
    if (groupChatId === null) failure();
  }
  if (!match || ownerId === null) failure();
  return { token, botId: match[1], ownerId, groupChatId };
}
