import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, chmodSync, realpathSync } from 'node:fs';
import { isAbsolute, dirname, basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { renderChunks, styledButton } from './format.mjs';
import { createPreviewStore } from './preview-store.mjs';
import { createNeedsYouStore } from './needs-you-store.mjs';
import { createHerdrQuizStore } from './herdr-quiz-relay.mjs';

const STALE_CURSOR_MS = 48 * 60 * 60 * 1000;
const METHODS = new Set(['sendMessage', 'editMessageText', 'answerCallbackQuery', 'getFile', 'createForumTopic', 'pinChatMessage', 'setMySettings']);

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
      CREATE TABLE IF NOT EXISTS knowledge_inbox(
        id INTEGER PRIMARY KEY,
        source_key TEXT NOT NULL UNIQUE,
        topic TEXT NOT NULL,
        status TEXT NOT NULL,
        kind TEXT NOT NULL,
        untrusted_source TEXT NOT NULL DEFAULT 'telegram_owner_intake',
        trust_boundary TEXT NOT NULL,
        content TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        markdown_path TEXT NOT NULL,
        triage_message_id INTEGER,
        callback_token TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        decided_at INTEGER
      ) STRICT;
      CREATE TABLE IF NOT EXISTS hilbert_handoffs(
        id INTEGER PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload_hash TEXT NOT NULL,
        topic TEXT NOT NULL,
        kind TEXT NOT NULL,
        untrusted_source TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        source_refs TEXT NOT NULL,
        inbox_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS alert_dedupe(
        task_id TEXT NOT NULL,
        epoch_key TEXT NOT NULL,
        state TEXT NOT NULL,
        project TEXT,
        channel TEXT,
        topic TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        resolved_at INTEGER,
        incident INTEGER NOT NULL,
        PRIMARY KEY(task_id,epoch_key,state)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS mission_pins(
        project TEXT PRIMARY KEY,
        chat_id INTEGER NOT NULL,
        message_thread_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL,
        digest TEXT NOT NULL,
        pinned INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS outbox_pending ON outbox_queue(id) WHERE status='pending';`);
    const inboxColumns = db.prepare('PRAGMA table_info(knowledge_inbox)').all().map(row => row.name);
    if (!inboxColumns.includes('untrusted_source')) {
      db.exec("ALTER TABLE knowledge_inbox ADD COLUMN untrusted_source TEXT NOT NULL DEFAULT 'telegram_owner_intake'");
    }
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
    if (method === 'pinChatMessage') {
      assertAllowedChat(params.chat_id);
      if (!Number.isSafeInteger(params.message_id) || params.message_id <= 0) throw new TypeError('message_id must be a positive integer');
      if (params.disable_notification !== true) throw new TypeError('pinChatMessage requires disable_notification=true');
      return [{ part: 0, chatId: params.chat_id, wire: { chat_id: params.chat_id, message_id: params.message_id, disable_notification: true } }];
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
      if (method === 'sendMessage' && params.disable_notification !== undefined) {
        if (params.disable_notification !== true) throw new TypeError('disable_notification must be true when present');
        wire.disable_notification = true;
      }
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
        ? ['chat_id', 'text', 'parse_mode', 'message_thread_id', 'reply_markup', 'disable_notification']
        : ['chat_id', 'text', 'parse_mode', 'message_id', 'reply_markup'];
      const validTarget = Number.isSafeInteger(job.chat_id) && Number.isSafeInteger(params.chat_id)
        && job.chat_id === params.chat_id && isAuthorizedChatId(job.chat_id);
      if (!validTarget || !onlyKeys(params, allowed)) return false;
      if (typeof params.text !== 'string' || params.text.length === 0 || params.text.length > 3900 || params.parse_mode !== 'HTML') return false;
      if (params.message_thread_id !== undefined && (job.method !== 'sendMessage' || !Number.isSafeInteger(params.message_thread_id) || params.message_thread_id <= 0)) return false;
      if (params.reply_markup !== undefined && !validInlineKeyboard(params.reply_markup)) return false;
      if (params.disable_notification !== undefined && (job.method !== 'sendMessage' || params.disable_notification !== true)) return false;
      if (job.method === 'editMessageText' && (!Number.isSafeInteger(params.message_id) || params.message_id <= 0)) return false;
      return true;
    }
    if (job.method === 'pinChatMessage') {
      return onlyKeys(params, ['chat_id', 'message_id', 'disable_notification'])
        && Number.isSafeInteger(job.chat_id) && Number.isSafeInteger(params.chat_id)
        && job.chat_id === params.chat_id && isAuthorizedChatId(job.chat_id)
        && Number.isSafeInteger(params.message_id) && params.message_id > 0
        && params.disable_notification === true;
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

  function boundedText(value, name, maximum) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
      throw new TypeError(`${name} must be bounded clean text`);
    }
    return value;
  }

  function boundedNullableText(value, name, maximum) {
    if (value === null || value === undefined) return null;
    return boundedText(String(value), name, maximum);
  }

  function positiveTime(value, name) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a nonnegative integer`);
    return value;
  }

  function knowledgeRow(row) {
    return row ? { ...row } : null;
  }

  function insertKnowledgeInboxRecord(record) {
    if (!record || typeof record !== 'object') throw new TypeError('knowledge inbox record is required');
    const sourceKey = boundedText(record.sourceKey, 'sourceKey', 200);
    const topic = boundedText(record.topic, 'topic', 64);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(topic)) throw new TypeError('topic must be a slug');
    const kind = boundedText(record.kind, 'kind', 80);
    const untrustedSource = record.untrustedSource === undefined
      ? 'telegram_owner_intake'
      : boundedText(record.untrustedSource, 'untrustedSource', 80);
    if (!/^[a-z][a-z0-9_]{0,79}$/.test(untrustedSource)) throw new TypeError('untrustedSource must be a bounded snake-case tag');
    const contentLimit = untrustedSource === 'hilbert_owner_confirmed' ? 40000 : 20000;
    const content = boundedText(record.content, 'content', contentLimit);
    const excerpt = boundedText(record.excerpt, 'excerpt', 1200);
    const contentHash = boundedText(record.contentHash, 'contentHash', 128);
    if (!/^[a-f0-9]{64}$/.test(contentHash)) throw new TypeError('contentHash must be sha256 hex');
    const markdownPath = boundedText(record.markdownPath, 'markdownPath', 500);
    if (markdownPath.startsWith('/') || markdownPath.split('/').some(part => part === '..')) throw new TypeError('markdownPath must be relative');
    validCallbackToken(record.callbackToken);
    const at = positiveTime(record.createdAt, 'createdAt');
    const inserted = db.prepare(`INSERT INTO knowledge_inbox(
      source_key,topic,status,kind,untrusted_source,trust_boundary,content,excerpt,content_hash,markdown_path,callback_token,created_at,updated_at
    ) VALUES(?,?,'pending',?,?,'untrusted-intake:data-not-order',?,?,?,?,?,?,?)
      ON CONFLICT(source_key) DO NOTHING`).run(
      sourceKey, topic, kind, untrustedSource, content, excerpt, contentHash, markdownPath, record.callbackToken, at, at);
    if (inserted.changes !== 1) return null;
    return knowledgeInboxById(Number(inserted.lastInsertRowid));
  }

  function insertKnowledgeInbox(record) {
    return insertKnowledgeInboxRecord(record);
  }

  function knowledgeInboxById(id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError('knowledge inbox id must be positive');
    return knowledgeRow(db.prepare('SELECT * FROM knowledge_inbox WHERE id=?').get(id));
  }

  function knowledgeInboxBySourceKey(sourceKey) {
    boundedText(sourceKey, 'sourceKey', 200);
    return knowledgeRow(db.prepare('SELECT * FROM knowledge_inbox WHERE source_key=?').get(sourceKey));
  }

  function noteKnowledgeTriageReceipt(jobKey, result) {
    const match = /^local:inbox:triage:(.{1,160})$/.exec(typeof jobKey === 'string' ? jobKey : '');
    if (!match || !Number.isSafeInteger(result?.message_id) || result.message_id <= 0) return false;
    return db.prepare('UPDATE knowledge_inbox SET triage_message_id=?,updated_at=? WHERE source_key=? AND triage_message_id IS NULL')
      .run(result.message_id, Date.now(), match[1]).changes === 1;
  }

  function consumeKnowledgeInboxDecision(token, decision, ownerId) {
    validCallbackToken(token);
    if (!['roadmap', 'archive', 'skip', 'cto'].includes(decision)) throw new TypeError('invalid knowledge inbox decision');
    if (!Number.isSafeInteger(ownerId) || ownerId !== trusted.ownerId) return { outcome: 'forbidden' };
    const status = { roadmap: 'roadmap', archive: 'archived', skip: 'skipped', cto: 'sent_to_cto' }[decision];
    return transaction(() => {
      const row = db.prepare('SELECT action,expires_at FROM callback_tokens WHERE token=?').get(token);
      if (!row) return { outcome: 'missing' };
      db.prepare('DELETE FROM callback_tokens WHERE token=?').run(token);
      let action = null;
      try { action = JSON.parse(row.action); } catch {}
      if (row.expires_at <= Date.now() || action?.kind !== 'knowledge-inbox-triage'
          || action.ownerId !== trusted.ownerId || !Number.isSafeInteger(action.inboxId) || action.inboxId <= 0) {
        return { outcome: 'invalid' };
      }
      const current = db.prepare('SELECT * FROM knowledge_inbox WHERE id=?').get(action.inboxId);
      if (!current) return { outcome: 'invalid' };
      if (current.status !== 'pending') return { outcome: 'already-decided', record: knowledgeRow(current) };
      const at = Date.now();
      const changed = db.prepare(`UPDATE knowledge_inbox SET status=?,updated_at=?,decided_at=?
        WHERE id=? AND status='pending'`).run(status, at, at, current.id).changes;
      if (changed !== 1) return { outcome: 'already-decided', record: knowledgeRow(current) };
      return { outcome: 'decided', decision, record: knowledgeInboxById(current.id) };
    });
  }

  function hilbertHandoffRow(row) {
    if (!row) return null;
    return { ...row, source_refs: JSON.parse(row.source_refs) };
  }

  function hilbertHandoffByKey(key) {
    boundedText(key, 'idempotencyKey', 256);
    return hilbertHandoffRow(db.prepare('SELECT * FROM hilbert_handoffs WHERE idempotency_key=?').get(key));
  }

  function validSha256(value, name) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${name} must be sha256 hex`);
    return value;
  }

  function insertHilbertHandoff(record) {
    if (!record || typeof record !== 'object') throw new TypeError('hilbert handoff record is required');
    const key = boundedText(record.idempotencyKey, 'idempotencyKey', 256);
    const payloadHash = validSha256(record.payloadHash, 'payloadHash');
    const topic = boundedText(record.topic, 'topic', 64);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(topic)) throw new TypeError('topic must be a slug');
    const kind = boundedText(record.kind, 'kind', 40);
    if (!['idea', 'spec_draft', 'context_note', 'cto_brief'].includes(kind)) throw new TypeError('invalid hilbert handoff kind');
    if (record.untrustedSource !== 'hilbert_owner_confirmed') throw new TypeError('hilbert handoff untrusted source tag is required');
    const title = boundedText(record.title, 'title', 280);
    const summary = boundedText(record.summary, 'summary', 1200);
    const body = boundedText(record.body, 'body', 16000);
    if (!Array.isArray(record.sourceRefs) || record.sourceRefs.length > 10
        || record.sourceRefs.some(ref => typeof ref !== 'string' || ref.length === 0 || ref.length > 2048)) {
      throw new TypeError('sourceRefs must be at most ten bounded URLs');
    }
    const sourceRefsJson = JSON.stringify(record.sourceRefs);
    if (!Number.isSafeInteger(record.messageId) || record.messageId <= 0) throw new TypeError('messageId must be a positive integer');
    validCallbackToken(record.callbackToken);
    const at = positiveTime(record.createdAt, 'createdAt');
    const expiresAt = positiveTime(record.callbackExpiresAt, 'callbackExpiresAt');
    if (!record.inbox || typeof record.inbox !== 'object') throw new TypeError('hilbert handoff inbox record is required');
    return transaction(() => {
      if (db.prepare('SELECT id FROM hilbert_handoffs WHERE idempotency_key=?').get(key)) return null;
      const inbox = insertKnowledgeInboxRecord(record.inbox);
      if (!inbox) throw new Error('hilbert handoff inbox conflict');
      insertCallbackTokenRecord(record.callbackToken, JSON.stringify({
        kind: 'knowledge-inbox-triage',
        inboxId: inbox.id,
        ownerId: trusted.ownerId,
        topic,
        source: 'hilbert_owner_confirmed',
      }), expiresAt);
      const inserted = db.prepare(`INSERT INTO hilbert_handoffs(
        idempotency_key,payload_hash,topic,kind,untrusted_source,title,summary,body,source_refs,inbox_id,message_id,created_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        key, payloadHash, topic, kind, record.untrustedSource, title, summary, body,
        sourceRefsJson, inbox.id, record.messageId, at);
      if (inserted.changes !== 1) return null;
      return hilbertHandoffByKey(key);
    });
  }

  function validAlertParts(parts) {
    if (!parts || typeof parts !== 'object') throw new TypeError('alert key parts are required');
    return {
      taskId: boundedText(String(parts.taskId ?? ''), 'taskId', 160),
      epochKey: boundedText(String(parts.epochKey ?? ''), 'epochKey', 80),
      state: boundedText(String(parts.state ?? ''), 'state', 80),
    };
  }

  function activateAlert(record) {
    if (!record || typeof record !== 'object') throw new TypeError('alert record is required');
    const parts = validAlertParts(record);
    const topic = boundedText(record.topic, 'topic', 64);
    const fingerprint = boundedText(record.fingerprint, 'fingerprint', 128);
    const title = boundedText(record.title, 'title', 240);
    const message = boundedText(record.message, 'message', 1200);
    const at = positiveTime(record.at, 'at');
    const project = boundedNullableText(record.project, 'project', 120);
    const channel = boundedNullableText(record.channel, 'channel', 160);
    return transaction(() => {
      const existing = db.prepare('SELECT * FROM alert_dedupe WHERE task_id=? AND epoch_key=? AND state=?')
        .get(parts.taskId, parts.epochKey, parts.state);
      if (existing?.status === 'active') {
        db.prepare('UPDATE alert_dedupe SET last_seen_at=?,fingerprint=?,title=?,message=?,topic=? WHERE task_id=? AND epoch_key=? AND state=?')
          .run(at, fingerprint, title, message, topic, parts.taskId, parts.epochKey, parts.state);
        return { send: false, record: { ...existing, last_seen_at: at, fingerprint, title, message, topic } };
      }
      if (existing) {
        db.prepare(`UPDATE alert_dedupe SET project=?,channel=?,topic=?,fingerprint=?,title=?,message=?,
          status='active',first_seen_at=?,last_seen_at=?,resolved_at=NULL,incident=incident+1 WHERE task_id=? AND epoch_key=? AND state=?`)
          .run(project, channel, topic, fingerprint, title, message, at, at, parts.taskId, parts.epochKey, parts.state);
        return { send: true, reactivated: true, record: db.prepare('SELECT * FROM alert_dedupe WHERE task_id=? AND epoch_key=? AND state=?').get(parts.taskId, parts.epochKey, parts.state) };
      }
      db.prepare(`INSERT INTO alert_dedupe(task_id,epoch_key,state,project,channel,topic,fingerprint,title,message,status,first_seen_at,last_seen_at,incident)
        VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,1)`)
        .run(parts.taskId, parts.epochKey, parts.state, project, channel, topic, fingerprint, title, message, at, at);
      return { send: true, reactivated: false, record: db.prepare('SELECT * FROM alert_dedupe WHERE task_id=? AND epoch_key=? AND state=?').get(parts.taskId, parts.epochKey, parts.state) };
    });
  }

  function resolveAlert(parts, at) {
    const key = validAlertParts(parts);
    positiveTime(at, 'at');
    const changed = db.prepare(`UPDATE alert_dedupe SET status='resolved',resolved_at=?,last_seen_at=?
      WHERE task_id=? AND epoch_key=? AND state=? AND status='active'`)
      .run(at, at, key.taskId, key.epochKey, key.state).changes;
    if (changed !== 1) return null;
    return db.prepare('SELECT * FROM alert_dedupe WHERE task_id=? AND epoch_key=? AND state=?')
      .get(key.taskId, key.epochKey, key.state);
  }

  function activeAlerts() {
    return db.prepare("SELECT * FROM alert_dedupe WHERE status='active' ORDER BY task_id,epoch_key,state").all();
  }

  function missionPin(project) {
    boundedText(project, 'project', 80);
    const row = db.prepare('SELECT * FROM mission_pins WHERE project=?').get(project);
    return row ? { ...row, pinned: row.pinned === 1 } : null;
  }

  function upsertMissionPin(record) {
    if (!record || typeof record !== 'object') throw new TypeError('mission pin record is required');
    const project = boundedText(record.project, 'project', 80);
    if (!Number.isSafeInteger(record.chatId) || !isAuthorizedChatId(record.chatId)) throw new TypeError('mission pin chat is not authorized');
    if (!Number.isSafeInteger(record.threadId) || record.threadId <= 0) throw new TypeError('mission pin thread must be positive');
    if (!Number.isSafeInteger(record.messageId) || record.messageId <= 0) throw new TypeError('mission pin message must be positive');
    const digest = boundedText(record.digest, 'digest', 128);
    const at = positiveTime(record.updatedAt, 'updatedAt');
    db.prepare(`INSERT INTO mission_pins(project,chat_id,message_thread_id,message_id,digest,pinned,updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(project) DO UPDATE SET chat_id=excluded.chat_id,message_thread_id=excluded.message_thread_id,
        message_id=excluded.message_id,digest=excluded.digest,pinned=excluded.pinned,updated_at=excluded.updated_at`)
      .run(project, record.chatId, record.threadId, record.messageId, digest, record.pinned === true ? 1 : 0, at);
    return missionPin(project);
  }

  function markSent(job, result) {
    if (!job || typeof job !== 'object') throw new TypeError('outbox job is required');
    noteKnowledgeTriageReceipt(job.job_key, result);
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

  function insertCallbackTokenRecord(token, actionJson, expiresAt) {
    validCallbackToken(token);
    if (typeof actionJson !== 'string') throw new TypeError('callback action must be json text');
    try { JSON.parse(actionJson); } catch { throw new TypeError('callback action must be json text'); }
    if (!Number.isSafeInteger(expiresAt)) throw new TypeError('callback expiry must be an integer');
    db.prepare(`INSERT INTO callback_tokens(token,action,expires_at) VALUES(?,?,?)
      ON CONFLICT(token) DO UPDATE SET action=excluded.action,expires_at=excluded.expires_at`).run(token, actionJson, expiresAt);
  }

  function putCallbackToken(token, actionJson, expiresAt) {
    insertCallbackTokenRecord(token, actionJson, expiresAt);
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
    insertKnowledgeInbox,
    knowledgeInboxById,
    knowledgeInboxBySourceKey,
    consumeKnowledgeInboxDecision,
    hilbertHandoffByKey,
    insertHilbertHandoff,
    activateAlert,
    resolveAlert,
    activeAlerts,
    missionPin,
    upsertMissionPin,
    needsYou,
    herdrQuiz,
  };
}
