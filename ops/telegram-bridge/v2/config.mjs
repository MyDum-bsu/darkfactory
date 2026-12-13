import { isAbsolute } from 'node:path';
import { loadConfig, readSecureFile, validTelegramBotUsername } from '../config.mjs';

const rooms = {
  cockpit: ['cockpit', 'overview', 'cto'],
  decisions: ['needs-you'],
  intake: ['intake', 'ideas'],
  alerts: ['alerts'],
  shipped: ['shipped'],
};
const metadata = new Set(['version', 'chat_id', 'bot_id', 'missions']);
const slug = s => typeof s === 'string' ? s.toLowerCase().trim().replace(/^#/, '').replace(/[_ ]+/g, '-') : '';
export const factoryProject = s => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(s)
  && !/(?:hilbert|personal-intel|iva-bot)/.test(s);
export const positive = n => Number.isSafeInteger(n) && n > 0;
export const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);

function requireConfig(condition) {
  if (!condition) throw Object.assign(new Error('invalid Ops configuration'), { code: 'config_insecure_or_missing' });
}

// Read the v1 route file without mutating it or inheriting any personal route.
// Aliases require a numeric target somewhere in the same pinned document.
export function topicMap(doc, { botId, groupChatId }, projects) {
  requireConfig(object(doc) && String(doc.chat_id) === String(groupChatId) && String(doc.bot_id) === botId);
  const ids = new Map();
  const aliases = new Map();
  const excluded = new Set();
  const sources = ['topics', 'routes', 'projects'].filter(k => Object.hasOwn(doc, k)).map(k => doc[k]);
  for (const source of sources.length ? sources : [doc]) {
    requireConfig(object(source));
    for (const [key, entry] of Object.entries(source)) {
      if (metadata.has(key)) continue;
      const name = slug(key);
      const e = object(entry) ? entry : typeof entry === 'string' ? { topic: entry } : { threadId: entry };
      const target = slug(e.topic ?? e.route ?? e.name ?? e.title ?? key);
      const id = e.threadId ?? e.message_thread_id;
      requireConfig(name && target && (e.threadId === undefined || e.message_thread_id === undefined
        || e.threadId === e.message_thread_id));
      if (id !== undefined) {
        requireConfig(positive(id) && (!ids.has(target) || ids.get(target) === id));
        ids.set(target, id);
      }
      requireConfig(!aliases.has(name) || aliases.get(name) === target);
      aliases.set(name, target);
      if (!factoryProject(name) || !factoryProject(target)) excluded.add(target);
    }
  }
  const resolve = key => ids.get(aliases.get(key) ?? key);
  const used = new Set([...excluded].map(resolve));
  const result = { projects: {} };
  function bind(key) {
    const id = resolve(key);
    requireConfig(positive(id) && !used.has(id) && !excluded.has(aliases.get(key) ?? key));
    used.add(id);
    return id;
  }
  for (const [room, keys] of Object.entries(rooms)) {
    result[room] = bind(keys.find(key => resolve(key) !== undefined));
  }
  for (const project of projects) {
    requireConfig(factoryProject(project) && !Object.values(rooms).flat().includes(project));
    if (aliases.has(project) || ids.has(project)) result.projects[project] = bind(project);
  }
  return result;
}

function secret(value) {
  requireConfig(value === undefined || /^[\x21-\x7e]{1,512}$/.test(value));
  return value;
}

function list(value) {
  const items = value ? value.split(',').map(s => s.trim()) : [];
  requireConfig(new Set(items).size === items.length);
  return items;
}

export function loadOpsConfig(source) {
  const keys = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_USER_ID', 'TELEGRAM_GROUP_CHAT_ID',
    'TELEGRAM_ASR_URL', 'TELEGRAM_TOPIC_ROUTES_JSON', 'DF_CONTROL_ROOM_URL', 'TELEGRAM_DIGEST_TZ'];
  const base = loadConfig(Object.fromEntries(keys.filter(k => Object.hasOwn(source, k)).map(k => [k, source[k]])));
  const username = source.TELEGRAM_OPS_USERNAME?.toLowerCase();
  requireConfig(base.groupChatId && positive(Number(base.botId)) && base.DF_CONTROL_ROOM_URL
    && validTelegramBotUsername(username) && !username.includes('hilbert'));
  const projects = list(source.TELEGRAM_OPS_PROJECTS ?? 'darkfactory');
  requireConfig(projects.length > 0 && projects.every(factoryProject));
  const topics = topicMap(JSON.parse(readSecureFile(base.TELEGRAM_TOPIC_ROUTES_JSON)), base, projects);
  const writes = list(source.TELEGRAM_OPS_WRITES);
  const portToken = secret(source.TELEGRAM_OPS_PORT_TOKEN);
  requireConfig(writes.every(w => ['answers', 'defaults', 'intake', 'cutover'].includes(w))
    && (!writes.length || portToken) && (!writes.includes('defaults') || writes.includes('answers')));
  const asrModel = source.TELEGRAM_ASR_MODEL;
  if (base.TELEGRAM_ASR_URL) {
    const u = new URL(base.TELEGRAM_ASR_URL);
    requireConfig(!u.search && !u.hash && typeof asrModel === 'string' && /^[\w./:-]{1,120}$/.test(asrModel));
  }
  const runsFile = source.TELEGRAM_OPS_RUNS_FILE ?? source.TELEGRAM_OPS_ASTRA_FILE; // Deprecated alias.
  requireConfig(runsFile === undefined || isAbsolute(runsFile));
  const miniappUrl = source.TELEGRAM_OPS_MINIAPP_URL;
  if (miniappUrl !== undefined) {
    requireConfig(typeof miniappUrl === 'string' && /^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/[a-zA-Z0-9_/-]*$/.test(miniappUrl)
      && URL.canParse(miniappUrl) && new URL(miniappUrl).href === miniappUrl);
  }
  const emoji = { applied: source.TELEGRAM_REACTION_APPLIED_ID, blocked: source.TELEGRAM_REACTION_BLOCKED_ID };
  requireConfig(Object.values(emoji).every(id => id === undefined || /^[1-9]\d{0,19}$/.test(id)));
  const cockpitUrl = source.TELEGRAM_OPS_COCKPIT_URL;
  // Only a pre-authorized Serve root. No auth parameters or action paths.
  requireConfig(cockpitUrl === undefined || /^https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\/$/.test(cockpitUrl));
  return { ...base, username, projects, topics, writes, portToken, runsFile, miniappUrl, emoji, asrModel, cockpitUrl,
    asrToken: secret(source.TELEGRAM_ASR_TOKEN), quiet: null };
}
