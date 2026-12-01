import { createHash } from 'node:crypto';

const SEND_PREFIX = 'local:needs-you:send:';
const EDIT_PREFIX = 'local:needs-you:edit:';
const TERMINAL_STATES = new Set(['answered', 'rejected', 'resolved', 'send_failed', 'origin_retired']);

export function notificationKeyFor(origin, itemId) {
  return createHash('sha256').update(`${origin}\0${itemId}`, 'utf8').digest('hex');
}

function sendJobKeyFor(notificationKey) {
  return `${SEND_PREFIX}${notificationKey}`;
}

function editJobKeyFor(notificationKey, purpose, receipt = '', buttons = []) {
  const suffix = purpose === 'retry'
    ? `retry:${createHash('sha256').update(`${receipt}\0${JSON.stringify(buttons)}`, 'utf8').digest('hex').slice(0, 24)}`
    : purpose;
  return `${EDIT_PREFIX}${notificationKey}:${suffix}`.slice(0, 190);
}

function parseJson(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

export function createNeedsYouStore({ db, transaction, prepareRows, insertOutbox, isAuthorizedChatId }) {
  if (!db || typeof transaction !== 'function' || typeof prepareRows !== 'function'
      || !insertOutbox || typeof insertOutbox.run !== 'function' || typeof isAuthorizedChatId !== 'function') {
    throw new TypeError('needs-you store dependencies are incomplete');
  }

  let activeOrigin = null;
  const inFlightCardSends = new Set();

  function configureOrigin(origin) {
    activeOrigin = origin;
  }

  function tableColumns(table) {
    return db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name);
  }

  function ensureColumn(table, name, type) {
    if (!tableColumns(table).includes(name)) db.exec(`ALTER TABLE "${table}" ADD COLUMN "${name}" ${type}`);
  }

  db.exec(`CREATE TABLE IF NOT EXISTS notified_needs_you(notification_key TEXT PRIMARY KEY,notified_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS callback_tokens(token TEXT PRIMARY KEY,action TEXT NOT NULL,expires_at INTEGER NOT NULL) STRICT;`);
  for (const [name, type] of [
    ['origin', 'TEXT'],
    ['item_id', 'TEXT'],
    ['task_id', 'TEXT'],
    ['question_id', 'TEXT'],
    ['chat_id', 'INTEGER'],
    ['message_thread_id', 'INTEGER'],
    ['outbox_job_key', 'TEXT'],
    ['blocks_json', 'TEXT'],
    ['options_json', 'TEXT'],
    ['buttons_json', 'TEXT'],
    ['delivery_message_id', 'INTEGER'],
    ['state', 'TEXT'],
    ['claim_token', 'TEXT'],
    ['claim_answer_hash', 'TEXT'],
    ['claim_started_at', 'INTEGER'],
    ['claim_type', 'TEXT'],
    ['reply_token', 'TEXT'],
    ['retry_token', 'TEXT'],
    ['reply_expires_at', 'INTEGER'],
    ['resolution_pending', 'INTEGER'],
    ['updated_at', 'INTEGER'],
  ]) ensureColumn('notified_needs_you', name, type);
  for (const [name, type] of [
    ['item_key', 'TEXT'],
    ['option_index', 'INTEGER'],
    ['consumed_at', 'INTEGER'],
  ]) ensureColumn('callback_tokens', name, type);
  db.exec(`CREATE INDEX IF NOT EXISTS needs_you_delivery ON notified_needs_you(chat_id,message_thread_id,delivery_message_id);
    CREATE INDEX IF NOT EXISTS needs_you_origin_state ON notified_needs_you(origin,state);
    CREATE INDEX IF NOT EXISTS callback_tokens_needs_you_item ON callback_tokens(item_key);`);

  function route() {
    const row = db.prepare("SELECT chat_id,message_thread_id FROM topic_routes WHERE route='needs-you'").get();
    if (!row || !isAuthorizedChatId(row.chat_id) || !positiveInteger(row.message_thread_id)) return null;
    return { chatId: row.chat_id, threadId: row.message_thread_id };
  }

  function exactRoute(row) {
    const current = route();
    return current !== null && row && current.chatId === row.chat_id && current.threadId === row.message_thread_id;
  }

  function cardRow(key) {
    return db.prepare('SELECT * FROM notified_needs_you WHERE notification_key=?').get(key) ?? null;
  }

  function parseCard(row) {
    if (!row) return null;
    return {
      ...row,
      blocks: parseJson(row.blocks_json, []),
      options: parseJson(row.options_json, []),
      buttons: parseJson(row.buttons_json, []),
    };
  }

  function card(key) {
    return parseCard(cardRow(key));
  }

  function terminalStatesSql() {
    return [...TERMINAL_STATES].map(() => '?').join(',');
  }

  function activeCardsForOrigin(origin) {
    return db.prepare(`SELECT * FROM notified_needs_you WHERE origin=? AND state NOT IN (${terminalStatesSql()})
      ORDER BY notified_at,notification_key`).all(origin, ...TERMINAL_STATES).map(parseCard);
  }

  function activeCardsNotForOrigin(origin) {
    return db.prepare(`SELECT * FROM notified_needs_you WHERE origin IS NOT NULL AND origin<>? AND state NOT IN (${terminalStatesSql()})
      ORDER BY notified_at,notification_key`).all(origin, ...TERMINAL_STATES).map(parseCard);
  }

  function insertPreparedLocked(jobKey, method, params) {
    const rows = prepareRows(jobKey, method, params);
    for (const row of rows) insertOutbox.run(jobKey, row.part, method, row.chatId, JSON.stringify(row.wire));
    return rows.length;
  }

  function markOutboxLocked(job, status, result) {
    db.prepare('UPDATE outbox_queue SET status=?,result=? WHERE id=?').run(status, JSON.stringify(result ?? null), job.id);
  }

  function originalBlocks(row, receipt) {
    const blocks = Array.isArray(row.blocks) ? structuredClone(row.blocks) : [];
    blocks.push({ kind: 'text', text: `\n\n${receipt}` });
    return blocks;
  }

  function enqueueEditLocked(row, purpose, receipt, buttons = []) {
    insertPreparedLocked(editJobKeyFor(row.notification_key, purpose, receipt, buttons), 'editMessageText', {
      chat_id: row.chat_id,
      message_id: row.delivery_message_id,
      blocks: originalBlocks(row, receipt),
      buttons,
    });
  }

  function revokeCapabilitiesLocked(key) {
    db.prepare('DELETE FROM callback_tokens WHERE item_key=?').run(key);
  }

  function createCard({
    notificationKey,
    origin,
    itemId,
    taskId,
    questionId,
    chatId,
    threadId,
    blocks,
    options,
    buttons,
    tokenRows,
    now,
  }) {
    const jobKey = sendJobKeyFor(notificationKey);
    const outgoing = {
      chat_id: chatId,
      message_thread_id: threadId,
      blocks,
    };
    if (buttons.length > 0) outgoing.buttons = buttons;
    const prepared = prepareRows(jobKey, 'sendMessage', outgoing);
    if (prepared.length !== 1) throw new Error('needs-you card must render as exactly one message');
    return transaction(() => {
      db.prepare(`INSERT INTO notified_needs_you(
        notification_key,notified_at,origin,item_id,task_id,question_id,chat_id,message_thread_id,outbox_job_key,
        blocks_json,options_json,buttons_json,state,resolution_pending,updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        notificationKey,
        now,
        origin,
        itemId,
        taskId,
        questionId,
        chatId,
        threadId,
        jobKey,
        JSON.stringify(blocks),
        JSON.stringify(options),
        JSON.stringify(buttons),
        'queued',
        0,
        now,
      );
      for (const token of tokenRows) {
        db.prepare(`INSERT INTO callback_tokens(token,action,expires_at,item_key,option_index,consumed_at)
          VALUES(?,?,?,?,?,NULL)`).run(
          token.token,
          JSON.stringify({ kind: 'needs-you' }),
          token.expiresAt,
          notificationKey,
          token.optionIndex,
        );
      }
      insertOutbox.run(jobKey, prepared[0].part, 'sendMessage', prepared[0].chatId, JSON.stringify(prepared[0].wire));
      return true;
    });
  }

  function reconcileStrandedSends() {
    return transaction(() => {
      const rows = db.prepare(`SELECT outbox_queue.id,outbox_queue.job_key,notified_needs_you.notification_key,
        notified_needs_you.state,notified_needs_you.resolution_pending
        FROM outbox_queue JOIN notified_needs_you ON notified_needs_you.outbox_job_key=outbox_queue.job_key
        WHERE outbox_queue.status='sending' AND outbox_queue.job_key LIKE '${SEND_PREFIX}%'`).all();
      for (const row of rows) {
        if (inFlightCardSends.has(row.id)) continue;
        db.prepare('UPDATE outbox_queue SET status=?,result=? WHERE id=?')
          .run('failed', JSON.stringify({ code: 'needs_you_send_interrupted' }), row.id);
        if (row.state === 'sending') {
          db.prepare('UPDATE notified_needs_you SET state=?,resolution_pending=0,updated_at=? WHERE notification_key=?')
            .run(row.resolution_pending === 1 ? 'resolved' : 'send_failed', Date.now(), row.notification_key);
        }
      }
      return rows.length;
    });
  }

  function retireForeignOrigin(row, now) {
    if (!row || TERMINAL_STATES.has(row.state)) return false;
    return transaction(() => {
      const current = cardRow(row.notification_key);
      if (!current || TERMINAL_STATES.has(current.state)) return false;
      if (current.state === 'queued' && current.outbox_job_key) {
        db.prepare("UPDATE outbox_queue SET status='cancelled',result=? WHERE job_key=? AND status='pending'")
          .run(JSON.stringify({ code: 'origin_changed' }), current.outbox_job_key);
      }
      revokeCapabilitiesLocked(row.notification_key);
      db.prepare('UPDATE notified_needs_you SET state=?,updated_at=? WHERE notification_key=?')
        .run('origin_retired', now, row.notification_key);
      return true;
    });
  }

  function resolveCard(key, now) {
    return transaction(() => {
      const current = cardRow(key);
      if (!current || TERMINAL_STATES.has(current.state)) return false;
      const parsed = parseCard(current);
      if (current.state === 'posting') {
        revokeCapabilitiesLocked(key);
        db.prepare('UPDATE notified_needs_you SET resolution_pending=1,updated_at=? WHERE notification_key=?').run(now, key);
        return true;
      }
      revokeCapabilitiesLocked(key);
      if (current.state === 'claiming' || current.state === 'preparing') {
        if (positiveInteger(current.delivery_message_id)) enqueueEditLocked(parsed, 'resolved', 'Resolved in Herdr', []);
        db.prepare('UPDATE notified_needs_you SET state=?,resolution_pending=0,updated_at=? WHERE notification_key=?').run('resolved', now, key);
        return true;
      }
      if (current.state === 'queued') {
        if (current.outbox_job_key) {
          db.prepare("UPDATE outbox_queue SET status='cancelled',result=? WHERE job_key=? AND status='pending'")
            .run(JSON.stringify({ code: 'needs_you_resolved' }), current.outbox_job_key);
        }
        db.prepare('UPDATE notified_needs_you SET state=?,updated_at=? WHERE notification_key=?').run('resolved', now, key);
        return true;
      }
      if (current.state === 'sending') {
        db.prepare('UPDATE notified_needs_you SET resolution_pending=1,updated_at=? WHERE notification_key=?').run(now, key);
        return true;
      }
      if (current.state === 'delivered' && positiveInteger(current.delivery_message_id)) {
        enqueueEditLocked(parsed, 'resolved', 'Resolved in Herdr', []);
      }
      db.prepare('UPDATE notified_needs_you SET state=?,resolution_pending=0,updated_at=? WHERE notification_key=?').run('resolved', now, key);
      return true;
    });
  }

  function cardKeyForJobKey(jobKey) {
    if (typeof jobKey !== 'string') return null;
    if (jobKey.startsWith(SEND_PREFIX)) return jobKey.slice(SEND_PREFIX.length);
    if (jobKey.startsWith(EDIT_PREFIX)) {
      const rest = jobKey.slice(EDIT_PREFIX.length);
      const separator = rest.indexOf(':');
      return separator > 0 ? rest.slice(0, separator) : null;
    }
    return null;
  }

  function failCardJobLocked(job, code, status = 'failed') {
    db.prepare('UPDATE outbox_queue SET status=?,result=? WHERE id=? AND status IN (\'pending\',\'sending\')')
      .run(status, JSON.stringify({ code }), job.id);
    return { card: true, send: false };
  }

  function prepareDispatch(job) {
    const key = cardKeyForJobKey(job?.job_key);
    if (!key) return { card: false, send: false };
    const isSend = job.job_key.startsWith(SEND_PREFIX);
    return transaction(() => {
      const row = db.prepare('SELECT * FROM notified_needs_you WHERE notification_key=?').get(key);
      if (!row || activeOrigin === null || row.origin !== activeOrigin) return failCardJobLocked(job, 'needs_you_origin_disabled');
      if (isSend) {
        if (row.state !== 'queued' || !exactRoute(row)
            || job.params?.chat_id !== row.chat_id || job.params?.message_thread_id !== row.message_thread_id) {
          if (row.state === 'queued' || row.state === 'sending') {
            db.prepare('UPDATE notified_needs_you SET state=?,updated_at=? WHERE notification_key=?')
              .run('send_failed', Date.now(), row.notification_key);
          }
          return failCardJobLocked(job, 'needs_you_send_not_replayed');
        }
        if (job.method !== 'sendMessage') return failCardJobLocked(job, 'needs_you_method_mismatch');
      } else {
        if (job.method !== 'editMessageText' || !Number.isSafeInteger(row.delivery_message_id)
            || job.params?.chat_id !== row.chat_id || job.params?.message_id !== row.delivery_message_id) {
          return failCardJobLocked(job, 'needs_you_edit_target_mismatch', 'cancelled');
        }
        return { card: true, send: true };
      }
      const claimed = db.prepare("UPDATE outbox_queue SET status='sending' WHERE id=? AND status='pending'").run(job.id).changes;
      if (claimed !== 1) return { card: true, send: false };
      if (isSend) {
        db.prepare('UPDATE notified_needs_you SET state=?,updated_at=? WHERE notification_key=?')
          .run('sending', Date.now(), row.notification_key);
        inFlightCardSends.add(job.id);
      }
      return { card: true, send: true };
    });
  }

  function completeSendSuccess(job, result) {
    if (!job || typeof job.job_key !== 'string' || !job.job_key.startsWith(SEND_PREFIX)) return false;
    inFlightCardSends.delete(job.id);
    return transaction(() => {
      const row = db.prepare('SELECT * FROM notified_needs_you WHERE outbox_job_key=?').get(job.job_key);
      if (!row) {
        markOutboxLocked(job, 'failed', { code: 'needs_you_card_missing' });
        return true;
      }
      const messageId = result?.message_id;
      if (!positiveInteger(messageId)) {
        markOutboxLocked(job, 'failed', { code: 'telegram_result_malformed' });
        db.prepare('UPDATE notified_needs_you SET state=?,updated_at=? WHERE notification_key=?')
          .run('send_failed', Date.now(), row.notification_key);
        return true;
      }
      markOutboxLocked(job, 'sent', { message_id: messageId });
      if (row.resolution_pending === 1) {
        const parsed = parseCard({ ...row, delivery_message_id: messageId });
        enqueueEditLocked(parsed, 'resolved', 'Resolved in Herdr', []);
        db.prepare(`UPDATE notified_needs_you SET delivery_message_id=?,state='resolved',resolution_pending=0,updated_at=?
          WHERE notification_key=?`).run(messageId, Date.now(), row.notification_key);
      } else if (TERMINAL_STATES.has(row.state)) {
        db.prepare('UPDATE notified_needs_you SET delivery_message_id=?,updated_at=? WHERE notification_key=?')
          .run(messageId, Date.now(), row.notification_key);
      } else {
        db.prepare(`UPDATE notified_needs_you SET delivery_message_id=?,state='delivered',updated_at=?
          WHERE notification_key=?`).run(messageId, Date.now(), row.notification_key);
      }
      return true;
    });
  }

  function completeSendFailure(job, error) {
    if (!job || typeof job.job_key !== 'string' || !job.job_key.startsWith(SEND_PREFIX)) return false;
    inFlightCardSends.delete(job.id);
    return transaction(() => {
      const row = db.prepare('SELECT * FROM notified_needs_you WHERE outbox_job_key=?').get(job.job_key);
      markOutboxLocked(job, 'failed', { code: error?.code ?? 'rejected' });
      if (row) {
        db.prepare('UPDATE notified_needs_you SET state=?,resolution_pending=0,updated_at=? WHERE notification_key=?')
          .run(row.resolution_pending === 1 ? 'resolved' : 'send_failed', Date.now(), row.notification_key);
      }
      return true;
    });
  }

  function completeEditSuccess(job, result) {
    const key = cardKeyForJobKey(job?.job_key);
    if (!key || job.job_key.startsWith(SEND_PREFIX)) return false;
    return transaction(() => {
      const messageId = result?.message_id;
      markOutboxLocked(job, 'sent', positiveInteger(messageId) ? { message_id: messageId } : { ok: true });
      return true;
    });
  }

  function completeEditFailure(job, error) {
    const key = cardKeyForJobKey(job?.job_key);
    if (!key || job.job_key.startsWith(SEND_PREFIX)) return false;
    return transaction(() => {
      markOutboxLocked(job, 'failed', { code: error?.code ?? 'rejected' });
      return true;
    });
  }

  function optionToken(row) {
    return db.prepare('SELECT * FROM callback_tokens WHERE token=?').get(row) ?? null;
  }

  function validCardContext(card, tokenRow, { chatId, threadId, messageId, now, origin }) {
    return card && tokenRow
      && card.origin === origin
      && tokenRow.item_key === card.notification_key
      && tokenRow.consumed_at === null
      && tokenRow.expires_at > now
      && card.state === 'delivered'
      && card.resolution_pending !== 1
      && (!card.retry_token || card.retry_token === tokenRow.token)
      && exactRoute(card)
      && card.chat_id === chatId
      && card.message_thread_id === threadId
      && card.delivery_message_id === messageId;
  }

  function acquireOwnerActionLocked(updateId) {
    if (updateId === undefined || updateId === null) return false;
    if (!Number.isSafeInteger(updateId) || updateId <= 0) return false;
    return db.prepare("UPDATE inbound_queue SET status='done' WHERE update_id=? AND status='pending'").run(updateId).changes === 1;
  }

  function claimOption({ token, chatId, threadId, messageId, now, origin, updateId }) {
    return transaction(() => {
      const tokenRow = optionToken(token);
      if (!tokenRow || !Number.isSafeInteger(tokenRow.option_index) || tokenRow.option_index < 0) return null;
      const card = cardRow(tokenRow.item_key);
      if (!validCardContext(card, tokenRow, { chatId, threadId, messageId, now, origin })) return null;
      const parsed = parseCard(card);
      if (typeof parsed.reply_token === 'string' && parsed.reply_token) return null;
      const choice = parsed.options[tokenRow.option_index];
      if (typeof choice !== 'string' || !acquireOwnerActionLocked(updateId)) return null;
      db.prepare('UPDATE callback_tokens SET consumed_at=? WHERE token=? AND consumed_at IS NULL').run(now, token);
      db.prepare(`UPDATE notified_needs_you SET state='claiming',claim_token=?,claim_type='option',
        claim_started_at=?,updated_at=? WHERE notification_key=?`)
        .run(token, now, now, card.notification_key);
      return { card: parsed, choice, optionIndex: tokenRow.option_index };
    });
  }

  function armCustom({ token, chatId, threadId, messageId, now, origin, updateId }) {
    return transaction(() => {
      const tokenRow = optionToken(token);
      if (!tokenRow || tokenRow.option_index !== -1) return null;
      const card = cardRow(tokenRow.item_key);
      if (!validCardContext(card, tokenRow, { chatId, threadId, messageId, now, origin })) return null;
      const parsed = parseCard(card);
      if (!acquireOwnerActionLocked(updateId)) return null;
      db.prepare('UPDATE callback_tokens SET consumed_at=? WHERE token=? AND consumed_at IS NULL').run(now, token);
      db.prepare('UPDATE notified_needs_you SET reply_token=?,reply_expires_at=?,updated_at=? WHERE notification_key=?')
        .run(token, tokenRow.expires_at, now, card.notification_key);
      enqueueEditLocked(parsed, 'custom-armed', 'Reply to this message with text or voice.', []);
      return { card: parsed };
    });
  }

  function beginCustomReply({ chatId, threadId, replyToMessageId, now, origin, updateId }) {
    return transaction(() => {
      const row = db.prepare(`SELECT * FROM notified_needs_you
        WHERE chat_id=? AND message_thread_id=? AND delivery_message_id=? AND origin=?`)
        .get(chatId, threadId, replyToMessageId, origin);
      if (!row || row.state !== 'delivered' || row.resolution_pending === 1 || !exactRoute(row)
          || typeof row.reply_token !== 'string' || !positiveInteger(row.reply_expires_at)
          || row.reply_expires_at <= now || !acquireOwnerActionLocked(updateId)) return null;
      db.prepare(`UPDATE notified_needs_you SET state='preparing',claim_token=?,claim_type='custom',
        claim_started_at=?,updated_at=? WHERE notification_key=?`)
        .run(row.reply_token, now, now, row.notification_key);
      return { card: parseCard(row), token: row.reply_token };
    });
  }

  function pinClaim({ key, token, answerHash, now, states = ['claiming', 'preparing'] }) {
    return transaction(() => {
      const row = cardRow(key);
      const tokenRow = optionToken(token);
      if (!row || !states.includes(row.state) || row.claim_token !== token || row.resolution_pending === 1
          || row.origin !== activeOrigin || !exactRoute(row) || !tokenRow || tokenRow.item_key !== key
          || tokenRow.consumed_at === null || tokenRow.expires_at <= now) return null;
      if (typeof row.claim_answer_hash === 'string' && row.claim_answer_hash.length > 0 && row.claim_answer_hash !== answerHash) {
        return { conflict: true };
      }
      db.prepare("UPDATE notified_needs_you SET state='posting',claim_answer_hash=?,updated_at=? WHERE notification_key=?")
        .run(answerHash, now, key);
      return { ok: true, row: parseCard(row) };
    });
  }

  function usableButtons(row) {
    if (!Array.isArray(row.buttons)) return [];
    const liveTokens = new Set(db.prepare('SELECT token FROM callback_tokens WHERE item_key=? AND consumed_at IS NULL').all(row.notification_key).map(token => token.token));
    return row.buttons.map(buttonRow => {
      if (!Array.isArray(buttonRow)) return [];
      return buttonRow.filter(button => liveTokens.has(button?.callback_data)
        && (!row.retry_token || button.callback_data === row.retry_token));
    }).filter(buttonRow => buttonRow.length > 0);
  }

  function releaseClaim({ key, token, now, receipt = 'Write did not complete — tap the same option to retry.' }) {
    return transaction(() => {
      const row = cardRow(key);
      if (!row || !['claiming', 'preparing', 'posting'].includes(row.state) || row.claim_token !== token) return false;
      const parsed = parseCard(row);
      if (row.claim_type === 'option') {
        db.prepare('UPDATE callback_tokens SET consumed_at=NULL WHERE token=? AND item_key=?').run(token, key);
      }
      const pinnedRetry = typeof row.claim_answer_hash === 'string' && row.claim_answer_hash.length > 0 ? token : row.retry_token;
      if (row.resolution_pending === 1) {
        db.prepare(`UPDATE notified_needs_you SET state='resolved',resolution_pending=0,claim_token=NULL,claim_type=NULL,
          claim_started_at=NULL,updated_at=? WHERE notification_key=?`).run(now, key);
        if (positiveInteger(row.delivery_message_id)) enqueueEditLocked(parsed, 'resolved', 'Resolved in Herdr', []);
        return true;
      }
      db.prepare(`UPDATE notified_needs_you SET state='delivered',claim_token=NULL,claim_type=NULL,
        claim_started_at=NULL,retry_token=?,updated_at=? WHERE notification_key=?`).run(pinnedRetry ?? null, now, key);
      if (positiveInteger(row.delivery_message_id)) {
        const buttons = row.claim_type === 'custom' ? [] : usableButtons({ ...parsed, retry_token: pinnedRetry ?? null });
        enqueueEditLocked(parsed, 'retry', receipt, buttons);
      }
      return true;
    });
  }

  function completeClaim({ key, token, receipt, terminalState, now }) {
    return transaction(() => {
      const row = cardRow(key);
      if (!row || !['claiming', 'preparing', 'posting'].includes(row.state) || row.claim_token !== token) return false;
      const parsed = parseCard(row);
      revokeCapabilitiesLocked(key);
      db.prepare('UPDATE notified_needs_you SET state=?,updated_at=? WHERE notification_key=?').run(terminalState, now, key);
      if (positiveInteger(row.delivery_message_id)) enqueueEditLocked(parsed, terminalState, receipt, []);
      return true;
    });
  }

  function isCardMessage(chatId, messageId) {
    if (!Number.isSafeInteger(chatId) || !positiveInteger(messageId)) return false;
    return db.prepare('SELECT 1 FROM notified_needs_you WHERE chat_id=? AND delivery_message_id=? LIMIT 1').get(chatId, messageId) !== undefined;
  }

  function expireTransitory(now, origin) {
    return db.prepare(`SELECT * FROM notified_needs_you WHERE origin=? AND state IN ('claiming','preparing','posting')
      AND claim_started_at IS NOT NULL AND claim_started_at<?`)
      .all(origin, now - 10 * 60 * 1000).map(parseCard);
  }

  return {
    route,
    card,
    activeCardsForOrigin,
    activeCardsNotForOrigin,
    createCard,
    reconcileStrandedSends,
    retireForeignOrigin,
    resolveCard,
    prepareDispatch,
    completeSendSuccess,
    completeSendFailure,
    completeEditSuccess,
    completeEditFailure,
    claimOption,
    armCustom,
    beginCustomReply,
    pinClaim,
    releaseClaim,
    completeClaim,
    expireTransitory,
    configureOrigin,
    isCardMessage,
    isCardSendJobKey: key => typeof key === 'string' && key.startsWith(SEND_PREFIX),
    isCardEditJobKey: key => typeof key === 'string' && key.startsWith(EDIT_PREFIX),
  };
}
