import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, chmodSync, realpathSync } from 'node:fs';
import { isAbsolute, dirname, basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renderChunks, styledButton } from './format.mjs';
import { createPreviewStore } from './preview-store.mjs';
import { createNeedsYouStore } from './needs-you-store.mjs';
import { createHerdrQuizStore } from './herdr-quiz-relay.mjs';

const STALE_CURSOR_MS = 48 * 60 * 60 * 1000;
const METHODS = new Set(['sendMessage', 'editMessageText', 'answerCallbackQuery', 'getFile', 'createForumTopic', 'setMySettings']);

function secureFailure(message) {
  throw Object.assign(new Error(message), { code: 'store_insecure_or_missing' });
}

function checkPrivateDirectory(dir) {
  let st;
  try { st = lstatSync(dir); } catch { secureFailure('store directory missing'); }
  if (!st.isDirectory() || st.isSymbolicLink()) secureFailure('store directory is not a regular directory');
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) secureFailure('store directory is not private');
}

function checkSidecar(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    secureFailure('database sidecar is insecure');
  }
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || st.nlink !== 1) secureFailure('database sidecar is insecure');
  if ((st.mode & 0o077) !== 0) chmodSync(path, 0o600);
}

function prepareDatabaseFile(dbPath) {
  if (typeof dbPath !== 'string' || !isAbsolute(dbPath)) secureFailure('database path must be absolute');
  const dir = dirname(dbPath);
  checkPrivateDirectory(dir);
  let canonicalDir;
  try { canonicalDir = realpathSync(dir); } catch { secureFailure('store directory missing'); }
  if (canonicalDir !== dir) secureFailure('store directory path is not canonical');
  checkPrivateDirectory(canonicalDir);
  const canonicalPath = join(canonicalDir, basename(dbPath));
  for (const suffix of ['-wal', '-shm', '-journal']) checkSidecar(`${canonicalPath}${suffix}`);
  let fd;
  try {
    fd = openSync(canonicalPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  } catch {
    secureFailure('database cannot be opened securely');
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid() || st.nlink !== 1) secureFailure('database file is insecure');
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  return canonicalPath;
}

function validIdentity(identity) {
  return identity && typeof identity === 'object'
    && typeof identity.botId === 'string' && /^[1-9]\d*$/.test(identity.botId)
    && Number.isSafeInteger(identity.ownerId) && identity.ownerId > 0
    && (identity.groupChatId === null || (Number.isSafeInteger(identity.groupChatId) && identity.groupChatId < 0));
}

export function openStore(dbPath, identity) {
  if (!validIdentity(identity)) throw new TypeError('invalid telegram identity');
  const trusted = {
    botId: identity.botId,
    ownerId: identity.ownerId,
    groupChatId: identity.groupChatId ?? null,
  };
  const canonicalDbPath = prepareDatabaseFile(dbPath);
  let db;
  try {
    db = new DatabaseSync(canonicalDbPath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') throw new Error('sqlite WAL mode unavailable');
    db.exec(`CREATE TABLE IF NOT EXISTS kv(key TEXT PRIMARY KEY,value ANY) STRICT;
      CREATE TABLE IF NOT EXISTS inbound_queue(update_id INTEGER PRIMARY KEY,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending') STRICT;
      CREATE TABLE IF NOT EXISTS outbox_queue(id INTEGER PRIMARY KEY,job_key TEXT NOT NULL,part INTEGER NOT NULL,method TEXT NOT NULL,chat_id INTEGER,payload TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',result TEXT,UNIQUE(job_key,part)) STRICT;
      CREATE TABLE IF NOT EXISTS topic_routes(route TEXT PRIMARY KEY,chat_id INTEGER NOT NULL,message_thread_id INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS callback_tokens(token TEXT PRIMARY KEY,action TEXT NOT NULL,expires_at INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS notified_needs_you(notification_key TEXT PRIMARY KEY,notified_at INTEGER NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS outbox_pending ON outbox_queue(id) WHERE status='pending';`);
  } catch (error) {
    try { db?.close(); } catch {}
    throw error;
  }

  let getKv;
  let setKv;

  function bindIdentity() {
    const bot = getKv.get('bot_id')?.value;
    const owner = getKv.get('owner_id')?.value;
    if (bot === undefined) setKv.run('bot_id', trusted.botId);
    else if (bot !== trusted.botId) throw new Error('database bound to another bot');
    if (owner === undefined) setKv.run('owner_id', trusted.ownerId);
    else if (owner !== trusted.ownerId) throw new Error('database bound to another owner');
    setKv.run('group_chat_id', trusted.groupChatId);
  }

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  let insertInbound;
  let insertOutbox;
  try {
    getKv = db.prepare('SELECT value FROM kv WHERE key=?');
    setKv = db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    transaction(bindIdentity);
    insertInbound = db.prepare('INSERT INTO inbound_queue(update_id,payload) VALUES(?,?) ON CONFLICT(update_id) DO NOTHING');
    insertOutbox = db.prepare(`INSERT INTO outbox_queue(job_key,part,method,chat_id,payload,status)
      VALUES(?,?,?,?,?,'pending') ON CONFLICT(job_key,part) DO NOTHING`);
  } catch (error) {
    db.close();
    throw error;
  }

  function cursorRow() {
    return db.prepare("SELECT value FROM kv WHERE key='last_update_id'").get();
  }

  function durableLastUpdate() {
    const row = cursorRow();
    if (!row || !Number.isSafeInteger(row.value)) return null;
    const at = getKv.get('last_update_at')?.value;
    if (!Number.isSafeInteger(at) || Date.now() - at > STALE_CURSOR_MS) return null;
    return row.value;
  }

  function offset() {
    const last = durableLastUpdate();
    return last === null ? 0 : last + 1;
  }

  function isAuthorizedChatId(chatId) {
    return Number.isSafeInteger(chatId) && (chatId === trusted.ownerId || (trusted.groupChatId !== null && chatId === trusted.groupChatId));
  }

  function authorizedChat(chat) {
    if (!chat || !Number.isSafeInteger(chat.id) || typeof chat.type !== 'string') return false;
    if (chat.type === 'private') return chat.id === trusted.ownerId;
    if (!['group', 'supergroup'].includes(chat.type)) return false;
    return chat.id < 0 && isAuthorizedChatId(chat.id);
  }

  function validMessage(update) {
    const message = update.message;
    if (!message || message.sender_chat || !message.from || message.from.is_bot !== false) return false;
    return message.from.id === trusted.ownerId && authorizedChat(message.chat);
  }

  function validCallback(update) {
    const callback = update.callback_query;
    if (!callback || typeof callback.id !== 'string' || callback.id.length === 0) return false;
    if (!callback.from || callback.from.is_bot !== false || callback.from.id !== trusted.ownerId) return false;
    const message = callback.message;
    if (!message || !authorizedChat(message.chat)) return false;
    return true;
  }

  function supportedKind(update) {
    const keys = Object.keys(update);
    if (keys.length !== 2 || !keys.includes('update_id')) return null;
    const kind = keys.find(key => key !== 'update_id');
    return ['message', 'callback_query'].includes(kind) ? kind : null;
  }

  function ingest(updates) {
    if (!Array.isArray(updates)) throw new TypeError('updates must be an array');
    for (const update of updates) {
      if (!update || typeof update !== 'object' || !Number.isSafeInteger(update.update_id) || update.update_id <= 0) {
        throw new TypeError('malformed update batch');
      }
    }
    transaction(() => {
      const initial = durableLastUpdate() ?? 0;
      let maximum = initial;
      const inbound = insertInbound;
      const outbox = insertOutbox;
      for (const update of updates) {
        maximum = Math.max(maximum, update.update_id);
        if (update.update_id <= initial) continue;
        const kind = supportedKind(update);
        const valid = kind === 'message' ? validMessage(update) : kind === 'callback_query' ? validCallback(update) : false;
        if (!valid) continue;
        const inserted = inbound.run(update.update_id, JSON.stringify(update)).changes;
        if (kind === 'callback_query' && inserted > 0) {
          const callback = update.callback_query;
          if (typeof callback.data === 'string' && callback.data.startsWith('pv:')) preview.callback(callback);
          outbox.run(`telegram:callback:${callback.id}`, 0, 'answerCallbackQuery', callback.message.chat.id,
            JSON.stringify({ callback_query_id: callback.id }));
        }
      }
      if (maximum > initial) {
        setKv.run('last_update_id', maximum);
        setKv.run('last_update_at', Date.now());
      }
    });
  }

  function assertAllowedChat(chatId) {
    if (!isAuthorizedChatId(chatId)) throw new Error('chat target is not allowed');
  }

  function buttonsMarkup(buttons) {
    if (buttons === undefined) return undefined;
    if (!Array.isArray(buttons)) throw new TypeError('buttons must be rows');
    return { inline_keyboard: buttons.map(row => {
      if (!Array.isArray(row)) throw new TypeError('buttons must be rows');
      return row.map(styledButton);
    }) };
  }

  function prepareRows(key, method, params) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 200) throw new TypeError('job key must be nonempty');
    if (!METHODS.has(method)) throw new Error('method is not allowed');
    if (!params || typeof params !== 'object') throw new TypeError('params must be an object');
    if (method === 'answerCallbackQuery') {
      assertAllowedChat(params.chat_id);
      if (typeof params.callback_query_id !== 'string' || params.callback_query_id.length === 0) throw new TypeError('callback_query_id must be nonempty');
      return [{ part: 0, chatId: params.chat_id, wire: { callback_query_id: params.callback_query_id } }];
    }
    if (method === 'getFile') {
      if (typeof params.file_id !== 'string' || params.file_id.length === 0) throw new TypeError('file_id must be nonempty');
      return [{ part: 0, chatId: null, wire: { file_id: params.file_id } }];
    }
    if (method === 'createForumTopic') {
      assertAllowedChat(params.chat_id);
      if (typeof params.name !== 'string' || params.name.length === 0) throw new TypeError('topic name must be nonempty');
      return [{ part: 0, chatId: params.chat_id, wire: { chat_id: params.chat_id, name: params.name } }];
    }
    if (method === 'setMySettings') {
      const wire = {};
      for (const keyName of ['has_topics_enabled', 'has_topic_sidebar']) {
        if (params[keyName] !== undefined) {
          if (typeof params[keyName] !== 'boolean') throw new TypeError('settings values must be boolean');
          wire[keyName] = params[keyName];
        }
      }
      if (Object.keys(wire).length === 0) throw new Error('settings must not be empty');
      return [{ part: 0, chatId: null, wire }];
    }
    assertAllowedChat(params.chat_id);
    const blocks = params.blocks ?? [{ kind: 'text', text: params.text }];
    const chunks = renderChunks(blocks);
    if (chunks.length === 0) throw new Error('message must not be empty');
    if (method === 'editMessageText' && chunks.length !== 1) throw new Error('editMessageText supports exactly one chunk');
    const markup = buttonsMarkup(params.buttons);
    return chunks.map((text, part) => {
      const wire = { chat_id: params.chat_id, text, parse_mode: 'HTML' };
      if (method === 'sendMessage' && params.message_thread_id !== undefined) {
        if (!Number.isSafeInteger(params.message_thread_id) || params.message_thread_id <= 0) throw new TypeError('message_thread_id must be a positive integer');
        wire.message_thread_id = params.message_thread_id;
      }
      if (method === 'editMessageText') {
        if (!Number.isSafeInteger(params.message_id) || params.message_id <= 0) throw new TypeError('message_id must be a positive integer');
        wire.message_id = params.message_id;
      }
      if (part === chunks.length - 1 && markup) wire.reply_markup = markup;
      return { part, chatId: params.chat_id, wire };
    });
  }

  function enqueue(key, method, params) {
    const rows = prepareRows(key, method, params);
    const jobKey = `local:${key}`;
    return transaction(() => {
      const existing = db.prepare('SELECT COUNT(*) AS count FROM outbox_queue WHERE job_key=?').get(jobKey).count;
      if (existing > 0) return 0;
      for (const row of rows) insertOutbox.run(jobKey, row.part, method, row.chatId, JSON.stringify(row.wire));
      return rows.length;
    });
  }

  function nextOutbox() {
    const row = db.prepare("SELECT * FROM outbox_queue WHERE status='pending' ORDER BY id LIMIT 1").get();
    if (!row) return null;
    let params = null;
    try { params = JSON.parse(row.payload); } catch {}
    return { ...row, params };
  }

  function validInlineKeyboard(markup) {
    if (!markup || !Array.isArray(markup.inline_keyboard) || Object.keys(markup).some(key => key !== 'inline_keyboard')) return false;
    return markup.inline_keyboard.every(row => Array.isArray(row) && row.every(button => {
      if (!button || typeof button !== 'object') return false;
      if (!Object.keys(button).every(key => ['text', 'callback_data', 'style', 'icon_custom_emoji_id'].includes(key))) return false;
      if (typeof button.text !== 'string' || button.text.length === 0) return false;
      if (typeof button.callback_data !== 'string' || Buffer.byteLength(button.callback_data, 'utf8') > 64 || button.callback_data.length === 0) return false;
      if (button.style !== undefined && !['primary', 'success', 'danger'].includes(button.style)) return false;
      if (button.icon_custom_emoji_id !== undefined && (typeof button.icon_custom_emoji_id !== 'string' || !/^[1-9]\d*$/.test(button.icon_custom_emoji_id))) return false;
      return true;
    }));
  }

  function onlyKeys(object, allowed) {
    return Object.keys(object).every(key => allowed.includes(key));
  }

  function validOutboxJob(job) {
    if (!job || !METHODS.has(job.method) || !job.params || typeof job.params !== 'object') return false;
    const params = job.params;
    if (['sendMessage', 'editMessageText'].includes(job.method)) {
      const allowed = job.method === 'sendMessage'
        ? ['chat_id', 'text', 'parse_mode', 'message_thread_id', 'reply_markup']
        : ['chat_id', 'text', 'parse_mode', 'message_id', 'reply_markup'];
      const validTarget = Number.isSafeInteger(job.chat_id) && Number.isSafeInteger(params.chat_id)
        && job.chat_id === params.chat_id && isAuthorizedChatId(job.chat_id);
      if (!validTarget || !onlyKeys(params, allowed)) return false;
      if (typeof params.text !== 'string' || params.text.length === 0 || params.text.length > 3900 || params.parse_mode !== 'HTML') return false;
      if (params.message_thread_id !== undefined && (job.method !== 'sendMessage' || !Number.isSafeInteger(params.message_thread_id) || params.message_thread_id <= 0)) return false;
      if (params.reply_markup !== undefined && !validInlineKeyboard(params.reply_markup)) return false;
      if (job.method === 'editMessageText' && (!Number.isSafeInteger(params.message_id) || params.message_id <= 0)) return false;
      return true;
    }
    if (job.method === 'createForumTopic') {
      return onlyKeys(params, ['chat_id', 'name'])
        && Number.isSafeInteger(job.chat_id) && Number.isSafeInteger(params.chat_id)
        && job.chat_id === params.chat_id && isAuthorizedChatId(job.chat_id)
        && typeof params.name === 'string' && params.name.length > 0;
    }
    if (job.method === 'answerCallbackQuery') {
      return onlyKeys(params, ['callback_query_id'])
        && Number.isSafeInteger(job.chat_id) && isAuthorizedChatId(job.chat_id)
        && typeof params.callback_query_id === 'string' && params.callback_query_id.length > 0;
    }
    if (job.method === 'getFile') {
      return onlyKeys(params, ['file_id']) && job.chat_id === null
        && typeof params.file_id === 'string' && params.file_id.length > 0;
    }
    return job.chat_id === null && Object.keys(params).length > 0
      && Object.keys(params).every(key => ['has_topics_enabled', 'has_topic_sidebar'].includes(key) && typeof params[key] === 'boolean');
  }

  const preview = createPreviewStore({ db, transaction, prepareRows, insertOutbox, identity: trusted });
  const needsYou = createNeedsYouStore({ db, transaction, prepareRows, insertOutbox, isAuthorizedChatId });
  const herdrQuiz = createHerdrQuizStore({ db, transaction, prepareRows, insertOutbox, isAuthorizedChatId, route: needsYou.route });

  function markSent(job, result) {
    if (!job || typeof job !== 'object') throw new TypeError('outbox job is required');
    if (preview.isJob(job)) return preview.sent(job, result);
    if (needsYou.isCardSendJobKey(job.job_key)) {
      needsYou.completeSendSuccess(job, result);
      return;
    }
    if (needsYou.isCardEditJobKey(job.job_key)) {
      needsYou.completeEditSuccess(job, result);
      return;
    }
    db.prepare("UPDATE outbox_queue SET status='sent',result=? WHERE id=?").run(JSON.stringify(result ?? null), job.id);
  }

  function markFailed(job, error) {
    if (!job || typeof job !== 'object') throw new TypeError('outbox job is required');
    if (needsYou.isCardSendJobKey(job.job_key)) {
      needsYou.completeSendFailure(job, error);
      return;
    }
    if (needsYou.isCardEditJobKey(job.job_key)) {
      needsYou.completeEditFailure(job, error);
      return;
    }
    const receipt = JSON.stringify({ code: error?.code ?? 'rejected' });
    db.prepare("UPDATE outbox_queue SET status='failed',result=? WHERE id=?").run(receipt, job.id);
  }

  function inboundRows() {
    const rows = db.prepare("SELECT update_id,payload,status FROM inbound_queue WHERE status IN ('pending','buffered','wake-pending') ORDER BY update_id").all();
    const parsed = [];
    for (const row of rows) {
      try {
        parsed.push({ update_id: row.update_id, status: row.status, update: JSON.parse(row.payload) });
      } catch {}
    }
    return parsed;
  }

  function setInboundStatus(updateId, status) {
    if (!Number.isSafeInteger(updateId) || updateId <= 0) throw new TypeError('update id must be a positive integer');
    if (!['pending', 'buffered', 'wake-pending', 'done', 'failed'].includes(status)) throw new TypeError('invalid inbound status');
    return db.prepare('UPDATE inbound_queue SET status=? WHERE update_id=?').run(status, updateId).changes;
  }

  function validKvKey(key) {
    if (typeof key !== 'string' || key.length === 0 || key.length > 200) throw new TypeError('kv key must be nonempty');
  }

  function kvGet(key) {
    validKvKey(key);
    const row = getKv.get(key);
    if (!row) return undefined;
    if (typeof row.value !== 'string') return row.value;
    try {
      return JSON.parse(row.value);
    } catch {
      return undefined;
    }
  }

  function kvSet(key, value) {
    validKvKey(key);
    if (value === undefined) throw new TypeError('kv value must not be undefined');
    setKv.run(key, JSON.stringify(value));
  }

  function kvClaim(key, value) {
    validKvKey(key);
    return db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING')
      .run(key, JSON.stringify(value)).changes === 1;
  }

  function bindTopic(route, chatId, threadId) {
    if (typeof route !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(route)) throw new TypeError('invalid topic route');
    assertAllowedChat(chatId);
    if (!Number.isSafeInteger(threadId) || threadId <= 0) throw new TypeError('message thread id must be a positive integer');
    db.prepare(`INSERT INTO topic_routes(route,chat_id,message_thread_id) VALUES(?,?,?)
      ON CONFLICT(route) DO UPDATE SET chat_id=excluded.chat_id,message_thread_id=excluded.message_thread_id`).run(route, chatId, threadId);
  }

  function topicForThread(chatId, threadId) {
    if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(threadId) || threadId <= 0) return null;
    const row = db.prepare('SELECT route FROM topic_routes WHERE chat_id=? AND message_thread_id=?').get(chatId, threadId);
    return row?.route ?? null;
  }

  function routesForChat(chatId) {
    if (!Number.isSafeInteger(chatId)) return [];
    return db.prepare('SELECT route,message_thread_id FROM topic_routes WHERE chat_id=? ORDER BY route').all(chatId)
      .map(row => ({ route: row.route, message_thread_id: row.message_thread_id }));
  }

  function sentTopicCreations() {
    const rows = db.prepare("SELECT job_key,chat_id,result FROM outbox_queue WHERE method='createForumTopic' AND status='sent'").all();
    const creations = [];
    for (const row of rows) {
      let result = null;
      try { result = JSON.parse(row.result); } catch {}
      if (Number.isSafeInteger(result?.message_thread_id) && result.message_thread_id > 0) {
        creations.push({ jobKey: row.job_key, chatId: row.chat_id, threadId: result.message_thread_id });
      }
    }
    return creations;
  }

  function validCallbackToken(token) {
    if (typeof token !== 'string' || token.length === 0 || token.length > 62 || /[\u0000-\u001f\u007f]/.test(token)) {
      throw new TypeError('invalid callback token');
    }
  }

  function putCallbackToken(token, actionJson, expiresAt) {
    validCallbackToken(token);
    if (typeof actionJson !== 'string') throw new TypeError('callback action must be json text');
    try { JSON.parse(actionJson); } catch { throw new TypeError('callback action must be json text'); }
    if (!Number.isSafeInteger(expiresAt)) throw new TypeError('callback expiry must be an integer');
    db.prepare(`INSERT INTO callback_tokens(token,action,expires_at) VALUES(?,?,?)
      ON CONFLICT(token) DO UPDATE SET action=excluded.action,expires_at=excluded.expires_at`).run(token, actionJson, expiresAt);
  }

  function takeCallbackToken(token, matches) {
    validCallbackToken(token);
    return transaction(() => {
      const row = db.prepare('SELECT action,expires_at FROM callback_tokens WHERE token=?').get(token);
      if (!row || (matches && !matches(JSON.parse(row.action)))) return null;
      db.prepare('DELETE FROM callback_tokens WHERE token=?').run(token);
      return row.expires_at > Date.now() ? row.action : null;
    });
  }

  return {
    close: () => db.close(),
    offset,
    ingest,
    enqueue,
    nextOutbox,
    observePreview: preview.observe,
    claimPreviewSend: preview.claim,
    markSent,
    markFailed,
    isAuthorizedChatId,
    validOutboxJob,
    inboundRows,
    setInboundStatus,
    kvGet,
    kvSet,
    kvClaim,
    bindTopic,
    topicForThread,
    routesForChat,
    sentTopicCreations,
    putCallbackToken,
    takeCallbackToken,
    needsYou,
    herdrQuiz,
  };
}
