import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { escapeHtml, styledButton } from '../format.mjs';
import { parseAgyQuestionScreen } from './herdr-quiz-parser.mjs';

const CALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 10_000;
const MAX_HO_OUTPUT = 8 * 1024 * 1024;
const TERMINAL_STATES = new Set(['answered', 'resolved', 'uncertain', 'send_failed']);
const HOST_PATTERN = /^cloud-(?:worker|hub)$/;
const ADDRESS_PATTERN = /^t[0-9a-z]{1,12}$/;
const FIXED_COMMAND = 'python3 -c \'import json,os,sys; os.environ["PATH"]=os.path.expanduser("~/.local/bin")+":"+os.environ.get("PATH",""); os.execvp("hc", ["hc", *json.load(sys.stdin)])\'';

function typed(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function parseCard(row) {
  if (!row) return null;
  let quiz = null;
  try { quiz = JSON.parse(row.quiz_json); } catch {}
  return { ...row, quiz };
}

function terminalText(card, receipt) {
  const quiz = card.quiz ?? {};
  const tag = truncateEscapedInput(cardTag(card), 180);
  const suffix = String(receipt);
  const prefix = `[${tag}] · ${card.address}\n\nQuestion ${quiz.questionIndex}/${quiz.questionCount}: `;
  const overhead = escapedLength(prefix) + escapedLength(`\n\n${suffix}`);
  const prompt = truncateEscapedInput(String(quiz.questionPrompt ?? ''), Math.max(64, 3200 - overhead));
  const text = `${prefix}${prompt}\n\n${suffix}`;
  if (escapedLength(text) > 3200) throw typed('quiz_edit_too_large');
  return text;
}

function cardTag(card) {
  const quiz = card.quiz ?? {};
  return typeof quiz.tag === 'string' && quiz.tag.length > 0 ? quiz.tag : `${card.host}:${card.address}`;
}

function quizOptionButtons(quiz, tokenForIndex) {
  if (!quiz || !Array.isArray(quiz.options)) return [];
  const buttons = [];
  quiz.options.forEach((option, index) => {
    const token = tokenForIndex(index + 1);
    if (!token) return;
    const input = { text: boundedText(`${index + 1}. ${String(option).split('\n')[0]}`, 32), callback_data: token };
    if (String(option).includes('(Recommended)')) input.style = 'primary';
    buttons.push([styledButton(input)]);
  });
  return buttons;
}

export function createHerdrQuizStore({ db, transaction, prepareRows, insertOutbox, isAuthorizedChatId, route }) {
  if (!db || typeof transaction !== 'function' || typeof prepareRows !== 'function'
      || !insertOutbox || typeof insertOutbox.run !== 'function' || typeof isAuthorizedChatId !== 'function'
      || typeof route !== 'function') {
    throw new TypeError('herdr quiz store dependencies are incomplete');
  }

  db.exec(`CREATE TABLE IF NOT EXISTS herdr_quiz_relays(
    fingerprint TEXT PRIMARY KEY,
    host TEXT NOT NULL,
    address TEXT NOT NULL,
    turn INTEGER NOT NULL,
    quiz_json TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    message_thread_id INTEGER NOT NULL,
    delivery_message_id INTEGER,
    state TEXT NOT NULL,
    expiry INTEGER NOT NULL,
    receipt TEXT,
    claim_token TEXT,
    claim_type TEXT,
    resolution_pending INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS herdr_quiz_relays_host_state ON herdr_quiz_relays(host,state);
  CREATE INDEX IF NOT EXISTS herdr_quiz_relays_delivery ON herdr_quiz_relays(chat_id,message_thread_id,delivery_message_id);`);

  function exactRoute(row) {
    const current = route();
    return current !== null && row && current.chatId === row.chat_id && current.threadId === row.message_thread_id;
  }

  function card(fingerprint) {
    return parseCard(db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint) ?? null);
  }

  function activeForHost(host) {
    return db.prepare(`SELECT rowid,* FROM herdr_quiz_relays WHERE host=? AND state IN ('reserved','delivered','claiming')`)
      .all(host).map(parseCard);
  }

  function activeWatermark() {
    return db.prepare('SELECT COALESCE(MAX(rowid),0) AS watermark FROM herdr_quiz_relays').get().watermark;
  }

  function insertPreparedLocked(jobKey, method, params) {
    const rows = prepareRows(jobKey, method, params);
    for (const row of rows) insertOutbox.run(jobKey, row.part, method, row.chatId, JSON.stringify(row.wire));
    return rows.length;
  }

  function remainingButtonsLocked(row, now) {
    const quiz = parseCard(row).quiz;
    if (!quiz || !Array.isArray(quiz.options)) return [];
    const live = new Map(db.prepare('SELECT token,option_index FROM callback_tokens WHERE item_key=? AND consumed_at IS NULL AND expires_at>?')
      .all(row.fingerprint, now).map(token => [token.option_index, token.token]));
    return quizOptionButtons(quiz, index => live.get(index));
  }

  function enqueueEditLocked(row, purpose, receipt, buttons = []) {
    if (!positiveInteger(row.delivery_message_id)) return;
    const parsed = parseCard(row);
    insertPreparedLocked(`local:herdr-quiz:edit:${row.fingerprint}:${purpose}`, 'editMessageText', {
      chat_id: row.chat_id,
      message_id: row.delivery_message_id,
      text: terminalText(parsed, receipt),
      buttons,
    });
  }

  function revokeCapabilitiesLocked(fingerprint) {
    db.prepare('DELETE FROM callback_tokens WHERE item_key=?').run(fingerprint);
  }

  function reserve({ fingerprint, host, address, turn, quiz, chatId, threadId, tokenRows, now }) {
    if (!isAuthorizedChatId(chatId) || !positiveInteger(threadId)) throw typed('herdr_quiz_route_invalid');
    return transaction(() => {
      const current = route();
      if (!current || current.chatId !== chatId || current.threadId !== threadId) throw typed('herdr_quiz_route_invalid');
      db.prepare(`INSERT INTO herdr_quiz_relays(
        fingerprint,host,address,turn,quiz_json,chat_id,message_thread_id,state,expiry,created_at,updated_at
      ) VALUES(?,?,?,?,?,?,?,'reserved',?,?,?)`).run(
        fingerprint, host, address, turn, JSON.stringify(quiz), chatId, threadId, now + CALLBACK_TTL_MS, now, now,
      );
      for (const token of tokenRows) {
        db.prepare(`INSERT INTO callback_tokens(token,action,expires_at,item_key,option_index,consumed_at)
          VALUES(?,?,?,?,?,NULL)`).run(
          token.token,
          JSON.stringify({ kind: 'herdr-quiz' }),
          token.expiresAt,
          fingerprint,
          token.optionIndex,
        );
      }
      return true;
    });
  }

  function markDelivered(fingerprint, messageId, now) {
    if (!positiveInteger(messageId)) throw typed('telegram_result_malformed');
    return transaction(() => {
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      if (!row || row.state !== 'reserved') return false;
      const parsed = parseCard({ ...row, delivery_message_id: messageId });
      if (row.resolution_pending === 1) {
        revokeCapabilitiesLocked(fingerprint);
        enqueueEditLocked(parsed, 'resolved', 'Resolved in Herdr');
        db.prepare(`UPDATE herdr_quiz_relays SET delivery_message_id=?,state='resolved',resolution_pending=0,updated_at=?
          WHERE fingerprint=?`).run(messageId, now, fingerprint);
      } else {
        db.prepare(`UPDATE herdr_quiz_relays SET delivery_message_id=?,state='delivered',updated_at=?
          WHERE fingerprint=?`).run(messageId, now, fingerprint);
      }
      return true;
    });
  }

  function markSendFinished(fingerprint, failureCode, now) {
    return transaction(() => {
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      if (!row || row.state !== 'reserved') return false;
      revokeCapabilitiesLocked(fingerprint);
      const state = row.resolution_pending === 1 ? 'resolved' : failureCode === 'telegram_rejected' ? 'send_failed' : 'uncertain';
      db.prepare('UPDATE herdr_quiz_relays SET state=?,receipt=?,resolution_pending=0,updated_at=? WHERE fingerprint=?')
        .run(state, failureCode, now, fingerprint);
      return true;
    });
  }

  function resolveCard(fingerprint, now, receipt = 'Resolved in Herdr') {
    return transaction(() => {
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      if (!row || TERMINAL_STATES.has(row.state) || row.state === 'claiming') return false;
      if (row.state === 'reserved') {
        db.prepare('UPDATE herdr_quiz_relays SET resolution_pending=1,updated_at=? WHERE fingerprint=?').run(now, fingerprint);
        return true;
      }
      const parsed = parseCard(row);
      revokeCapabilitiesLocked(fingerprint);
      enqueueEditLocked(parsed, 'resolved', receipt);
      db.prepare(`UPDATE herdr_quiz_relays SET state='resolved',resolution_pending=0,claim_token=NULL,claim_type=NULL,
        updated_at=? WHERE fingerprint=?`).run(now, fingerprint);
      return true;
    });
  }

  function expireInterruptedReserved(now) {
    return transaction(() => {
      const rows = db.prepare("SELECT * FROM herdr_quiz_relays WHERE state='reserved' AND created_at<?").all(now - 2 * 60 * 1000);
      for (const row of rows) {
        revokeCapabilitiesLocked(row.fingerprint);
        db.prepare('UPDATE herdr_quiz_relays SET state=?,receipt=?,resolution_pending=0,updated_at=? WHERE fingerprint=?')
          .run(row.resolution_pending === 1 ? 'resolved' : 'uncertain', 'send_interrupted', now, row.fingerprint);
      }
      return rows.length;
    });
  }

  function expireInterruptedClaims(now) {
    return transaction(() => {
      const rows = db.prepare("SELECT * FROM herdr_quiz_relays WHERE state='claiming' AND updated_at<?").all(now - 10 * 60 * 1000);
      for (const row of rows) {
        const parsed = parseCard(row);
        revokeCapabilitiesLocked(row.fingerprint);
        enqueueEditLocked(parsed, 'uncertain', 'Receipt: input delivery uncertain — review in Herdr');
        db.prepare(`UPDATE herdr_quiz_relays SET state='uncertain',receipt='input_interrupted',resolution_pending=0,
          claim_token=NULL,claim_type=NULL,updated_at=? WHERE fingerprint=?`).run(now, row.fingerprint);
      }
      return rows.length;
    });
  }

  function validCallbackPrincipal(from, ownerId) {
    return from && typeof from === 'object' && from.is_bot === false && from.id === ownerId;
  }

  function claimCallback({ token, chatId, threadId, messageId, from, ownerId, hosts, now }) {
    if (!validCallbackPrincipal(from, ownerId) || !Array.isArray(hosts)) return null;
    return transaction(() => {
      const tokenRow = db.prepare('SELECT * FROM callback_tokens WHERE token=?').get(token);
      if (!tokenRow || !positiveInteger(tokenRow.option_index) || tokenRow.consumed_at !== null || tokenRow.expires_at <= now) return null;
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(tokenRow.item_key);
      if (!row || !hosts.includes(row.host) || row.state !== 'delivered' || row.expiry <= now || row.resolution_pending === 1 || !exactRoute(row)
          || row.chat_id !== chatId || row.message_thread_id !== threadId || row.delivery_message_id !== messageId) return null;
      const parsed = parseCard(row);
      if (!Array.isArray(parsed.quiz?.options) || tokenRow.option_index > parsed.quiz.options.length) return null;
      const consumed = db.prepare('UPDATE callback_tokens SET consumed_at=? WHERE token=? AND consumed_at IS NULL').run(now, token).changes;
      if (consumed !== 1) return null;
      if (tokenRow.option_index === parsed.quiz?.writeInIndex) {
        return { kind: 'writein-button', card: parsed, optionIndex: tokenRow.option_index, token, type: 'shortcut' };
      }
      const claimed = db.prepare(`UPDATE herdr_quiz_relays SET state='claiming',claim_token=?,claim_type='option',updated_at=?
        WHERE fingerprint=? AND state='delivered'`).run(token, now, row.fingerprint).changes;
      if (claimed !== 1) return null;
      return { kind: 'option', card: parseCard({ ...row, state: 'claiming', claim_token: token }), optionIndex: tokenRow.option_index, token, type: 'option' };
    });
  }

  function cardForReply({ chatId, threadId, messageId, from, ownerId, hosts, now }) {
    if (!validCallbackPrincipal(from, ownerId) || !Array.isArray(hosts)) return null;
    const row = db.prepare(`SELECT * FROM herdr_quiz_relays WHERE chat_id=? AND message_thread_id=? AND delivery_message_id=?`)
      .get(chatId, threadId, messageId);
    if (!row) return null;
    const eligible = hosts.includes(row.host) && row.state === 'delivered' && row.expiry > now && exactRoute(row)
      && positiveInteger(parseCard(row).quiz?.writeInIndex);
    return { card: parseCard(row), eligible };
  }

  function claimWriteInReply({ fingerprint, hosts, now }) {
    const sentinel = typed('claim_lost');
    try {
      return transaction(() => {
        const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
        if (!row || !Array.isArray(hosts) || !hosts.includes(row.host) || row.state !== 'delivered' || row.expiry <= now || !exactRoute(row)) throw sentinel;
        const tokenRow = db.prepare(`SELECT token FROM callback_tokens WHERE item_key=? AND option_index=0
          AND consumed_at IS NULL AND expires_at>?`).get(fingerprint, now);
        if (!tokenRow) throw sentinel;
        const claimed = db.prepare(`UPDATE herdr_quiz_relays SET state='claiming',claim_type='writein',claim_token=?,updated_at=?
          WHERE fingerprint=? AND state='delivered'`).run(tokenRow.token, now, fingerprint).changes;
        if (claimed !== 1) throw sentinel;
        const consumed = db.prepare(`UPDATE callback_tokens SET consumed_at=? WHERE token=? AND item_key=? AND option_index=0
          AND consumed_at IS NULL AND expires_at>?`).run(now, tokenRow.token, fingerprint, now).changes;
        if (consumed !== 1) throw sentinel;
        return { card: parseCard({ ...row, state: 'claiming' }), token: tokenRow.token, type: 'writein' };
      });
    } catch (error) {
      if (error === sentinel || error?.code === 'claim_lost') return null;
      throw error;
    }
  }

  function armWriteInInstruction({ fingerprint, token, now }) {
    return transaction(() => {
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      const tokenRow = db.prepare('SELECT * FROM callback_tokens WHERE token=?').get(token);
      if (!row || row.state !== 'delivered' || !exactRoute(row) || !tokenRow || tokenRow.item_key !== fingerprint
          || tokenRow.consumed_at === null || tokenRow.expires_at <= now) return false;
      enqueueEditLocked(parseCard(row), 'writein-armed', 'Reply to this card with text or voice for a write-in answer.', remainingButtonsLocked(row, now));
      db.prepare('UPDATE herdr_quiz_relays SET updated_at=? WHERE fingerprint=?').run(now, fingerprint);
      return true;
    });
  }

  function claimStillActive(fingerprint, token, type, now) {
    const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
    return row?.state === 'claiming' && row.resolution_pending !== 1 && row.claim_token === token && row.claim_type === type
      && row.expiry > now && exactRoute(row);
  }

  function releaseClaim({ fingerprint, token, type, now }) {
    return transaction(() => {
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      if (!row || row.state !== 'claiming' || row.claim_token !== token || row.claim_type !== type || row.resolution_pending === 1) return false;
      const released = db.prepare(`UPDATE herdr_quiz_relays SET state='delivered',claim_token=NULL,claim_type=NULL,updated_at=?
        WHERE fingerprint=? AND state='claiming' AND claim_token=? AND claim_type=?`).run(now, fingerprint, token, type).changes;
      if (released !== 1) return false;
      if (type === 'writein') {
        db.prepare('UPDATE callback_tokens SET consumed_at=NULL WHERE item_key=? AND option_index=0').run(fingerprint);
      } else {
        db.prepare('UPDATE callback_tokens SET consumed_at=NULL WHERE token=? AND item_key=?').run(token, fingerprint);
      }
      return true;
    });
  }

  function completeClaim({ fingerprint, token, type, terminalState, receipt, now }) {
    if (!TERMINAL_STATES.has(terminalState) || terminalState === 'send_failed') throw new TypeError('invalid terminal state');
    return transaction(() => {
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      if (!row) return false;
      const claimed = db.prepare(`UPDATE herdr_quiz_relays SET state=?,receipt=?,resolution_pending=0,claim_token=NULL,claim_type=NULL,
        updated_at=? WHERE fingerprint=? AND state='claiming' AND claim_token=? AND claim_type=?`)
        .run(terminalState, receipt, now, fingerprint, token, type).changes;
      if (claimed !== 1) return false;
      revokeCapabilitiesLocked(fingerprint);
      enqueueEditLocked(parseCard(row), terminalState, receipt);
      return true;
    });
  }

  function prepareDispatch(job) {
    if (typeof job?.job_key !== 'string' || !job.job_key.startsWith('local:herdr-quiz:edit:')) return { card: false, send: false };
    return transaction(() => {
      const rest = job.job_key.slice('local:herdr-quiz:edit:'.length);
      const fingerprint = rest.slice(0, rest.lastIndexOf(':'));
      const row = db.prepare('SELECT * FROM herdr_quiz_relays WHERE fingerprint=?').get(fingerprint);
      const valid = row && exactRoute(row) && job.method === 'editMessageText'
        && job.params?.chat_id === row.chat_id && job.params?.message_id === row.delivery_message_id;
      if (!valid) {
        db.prepare("UPDATE outbox_queue SET status='cancelled',result=? WHERE id=? AND status='pending'")
          .run(JSON.stringify({ code: 'herdr_quiz_edit_target_stale' }), job.id);
        return { card: true, send: false };
      }
      return { card: true, send: true };
    });
  }

  return {
    card,
    activeForHost,
    activeWatermark,
    reserve,
    markDelivered,
    markSendFinished,
    resolveCard,
    expireInterruptedReserved,
    expireInterruptedClaims,
    claimCallback,
    cardForReply,
    claimWriteInReply,
    armWriteInInstruction,
    claimStillActive,
    releaseClaim,
    completeClaim,
    prepareDispatch,
  };
}

function remoteHc(host, argv, signal, execFn = execFile) {
  return new Promise((resolve, reject) => {
    let child;
    const isLocal = host === hostname();
    try {
      if (isLocal) {
        child = execFn('hc', argv, { signal, timeout: SEND_TIMEOUT_MS, maxBuffer: MAX_HO_OUTPUT }, (error, stdout) => {
          if (error) reject(typed('hc_unavailable'));
          else resolve(stdout);
        });
        return;
      }
      child = execFn('ssh', [
        '-T',
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ForwardAgent=no',
        '-o', 'ConnectTimeout=5',
        '-o', 'ServerAliveInterval=10',
        '-o', 'ServerAliveCountMax=3',
        host,
        FIXED_COMMAND,
      ], { signal, timeout: SEND_TIMEOUT_MS, maxBuffer: MAX_HO_OUTPUT }, (error, stdout) => {
        if (error) reject(typed('hc_unavailable'));
        else resolve(stdout);
      });
    } catch {
      reject(typed('hc_unavailable'));
      return;
    }
    child.stdin.once('error', error => {
      if (error?.code !== 'EPIPE') child.kill('SIGTERM');
    });
    child.stdin.end(JSON.stringify(argv));
  });
}

function argvExecutable(argv) {
  if (!Array.isArray(argv) || argv.length === 0 || argv.some(part => typeof part !== 'string' || part.length === 0)) return null;
  const first = argv[0];
  const base = first.slice(first.lastIndexOf('/') + 1);
  return base.length > 0 ? base : null;
}

function processBasename(name) {
  if (typeof name !== 'string' || name.length === 0) return null;
  return name.slice(name.lastIndexOf('/') + 1);
}

function noninteractiveAgy(argv) {
  return argv[1] === 'acp' || argv.slice(1).some(part => part === '-p' || part.startsWith('-p=')
    || part === '--print' || part.startsWith('--print=')
    || part === '--prompt' || part.startsWith('--prompt=') || part === '--acp');
}

function coherentProcess(process) {
  if (!process || typeof process !== 'object') return null;
  const executableName = argvExecutable(process.argv);
  if (!['agy', 'antigravity'].includes(executableName)) return null;
  const reported = processBasename(process.name);
  if (reported !== null && reported !== executableName) return null;
  return process.argv;
}

export function interactiveAgyTerminal(terminalRow) {
  if (!terminalRow || typeof terminalRow !== 'object') return null;
  if (typeof terminalRow.address !== 'string' || !ADDRESS_PATTERN.test(terminalRow.address)) return null;
  if (!Number.isSafeInteger(terminalRow.turn) || terminalRow.turn < 0) return null;
  if (terminalRow.state !== 'live' || terminalRow.status?.state !== 'blocked') return null;
  const statusKind = terminalRow.status?.kind ?? undefined;
  if (![undefined, 'question', 'ask_question'].includes(statusKind)) return null;
  if (typeof terminalRow.name === 'string' && terminalRow.name.startsWith('df-')) return null;
  const labels = terminalRow.labels && typeof terminalRow.labels === 'object' ? terminalRow.labels : {};
  if (labels['darkfactory.task'] !== undefined) return null;
  const explicitForeground = terminalRow.foreground !== undefined && terminalRow.foreground !== null;
  const foreground = explicitForeground && typeof terminalRow.foreground === 'object' && !Array.isArray(terminalRow.foreground)
    ? terminalRow.foreground
    : null;
  const argv = explicitForeground ? coherentProcess(foreground) : (() => {
    const executable = argvExecutable(terminalRow.argv);
    return ['agy', 'antigravity'].includes(executable) ? terminalRow.argv : null;
  })();
  if (!argv || noninteractiveAgy(argv)) return null;
  return { ...terminalRow, labels };
}

function compactBlockedCandidate(row) {
  if (!row || typeof row !== 'object') return false;
  if (typeof row.address !== 'string' || !ADDRESS_PATTERN.test(row.address)) return false;
  if (!Number.isSafeInteger(row.turn) || row.turn < 0) return false;
  if (row.state !== 'live') return false;
  if (row.status !== 'blocked' && row.status?.state !== 'blocked') return false;
  if (typeof row.name === 'string' && row.name.startsWith('df-')) return false;
  if (row.foreground !== undefined || row.argv !== undefined) return false;
  if (row.agent !== undefined && !['agy', 'antigravity'].includes(row.agent)) return false;
  return true;
}

function terminalTag(row) {
  const labels = row.labels ?? {};
  if (typeof labels.where === 'string' && labels.where.trim().length > 0) return labels.where.trim();
  if (typeof row.where === 'string' && row.where.trim().length > 0) return row.where.trim();
  const space = typeof labels['herdr.space'] === 'string' ? labels['herdr.space'] : '';
  const tab = typeof labels['herdr.tab'] === 'string' ? labels['herdr.tab'] : '';
  if (space && tab) return `${space} / ${tab}`;
  if (typeof row.name === 'string' && row.name.length > 0) return row.name;
  return row.address;
}

function terminalsFromListing(value) {
  if (Array.isArray(value)) return value;
  if (!value || typeof value !== 'object' || Array.isArray(value.terminals) !== true) return null;
  if (value.ok === false || value.error !== undefined) return null;
  return value.terminals;
}

function sameQuiz(left, right) {
  return left && right
    && left.questionIndex === right.questionIndex
    && left.questionCount === right.questionCount
    && left.questionPrompt === right.questionPrompt
    && Array.isArray(left.options) && Array.isArray(right.options)
    && left.options.length === right.options.length
    && left.options.every((option, index) => option === right.options[index])
    && left.quizFingerprint === right.quizFingerprint;
}

function escapedLength(text) {
  return escapeHtml(text).length;
}

function truncateEscapedInput(text, escapedBudget) {
  if (escapedLength(text) <= escapedBudget) return text;
  let output = '';
  let used = 1;
  for (const char of text) {
    const cost = escapedLength(char);
    if (used + cost > escapedBudget) break;
    output += char;
    used += cost;
  }
  return `${output}…`;
}

function boundedText(text, limit) {
  if (text.length <= limit) return text;
  let output = '';
  for (const char of text) {
    if ((output + char).length >= limit) break;
    output += char;
  }
  return `${output}…`;
}

function renderCardText(address, quiz, prompt, options) {
  const lines = [
    `<b>[${escapeHtml(prompt.tag)}]</b> · <code>${escapeHtml(address)}</code>`,
    `<b>Question ${quiz.questionIndex}/${quiz.questionCount}</b>`,
    escapeHtml(prompt.text),
    '',
  ];
  options.forEach((option, index) => {
    lines.push(`${index + 1}. ${escapeHtml(option)}`);
  });
  if (quiz.writeInIndex !== null) {
    lines.push('', 'Reply to this card with text or voice for a write-in answer.');
  }
  return lines.join('\n');
}

function cardText(tag, address, quiz) {
  tag = truncateEscapedInput(tag, 180);
  const values = [String(quiz.questionPrompt), ...quiz.options.map(String)];
  const limits = values.map(value => escapedLength(value));
  const render = () => {
    const prompt = { tag, text: truncateEscapedInput(values[0], limits[0]) };
    const options = values.slice(1).map((value, index) => truncateEscapedInput(value, limits[index + 1]));
    return renderCardText(address, quiz, prompt, options);
  };
  const baseLength = renderCardText(address, quiz, { tag, text: '' }, quiz.options.map(() => '')).length;
  const budget = 4000 - baseLength;
  if (budget < 0) throw typed('quiz_card_too_large');
  let low = 0;
  let high = Math.max(...limits, 0);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const cost = limits.reduce((total, limit) => total + (limit <= middle ? limit : Math.max(1, middle)), 0);
    if (cost <= budget) low = middle;
    else high = middle - 1;
  }
  for (let index = 0; index < limits.length; index += 1) limits[index] = Math.min(limits[index], low);
  const text = render();
  if (text.length > 4096) throw typed('quiz_card_too_large');
  return text;
}

function sanitizeWriteIn(answer) {
  if (typeof answer !== 'string') return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(answer)) return null;
  const single = answer.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (single.length === 0 || single.length > 1000) return null;
  return single;
}

function validHostList(hosts) {
  if (!Array.isArray(hosts) || hosts.length === 0) throw new TypeError('hosts must be a nonempty allowlist');
  const unique = new Set(hosts);
  if (unique.size !== hosts.length || [...unique].some(host => typeof host !== 'string' || !HOST_PATTERN.test(host))) throw new TypeError('unsupported herdr quiz host');
  return [...unique];
}

export function createHerdrQuizRelay({ store, api, hosts, ownerId, execFileFn, hcExec = (h, a, s) => remoteHc(h, a, s, execFileFn), now = Date.now, intervalMs = 15000 } = {}) {
  const allowedHosts = validHostList(hosts);
  if (!store?.herdrQuiz || !api || typeof api.call !== 'function' || typeof hcExec !== 'function'
      || !Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new TypeError('herdr quiz relay dependencies are incomplete');
  }
  const cards = store.herdrQuiz;

  async function hc(host, argv, signal) {
    if (!allowedHosts.includes(host)) throw typed('hc_host_not_allowed');
    let output;
    try {
      output = await hcExec(host, argv, signal);
    } catch (error) {
      if (error?.code === 'hc_host_not_allowed') throw error;
      throw typed('hc_unavailable');
    }
    if (typeof output !== 'string') throw typed('hc_unavailable');
    return output;
  }

  async function execJsonOnce(host, argv, signal) {
    const text = await hc(host, argv, signal);
    try {
      return JSON.parse(text);
    } catch {
      throw typed('hc_malformed');
    }
  }

  async function getTerminal(host, address, signal) {
    const value = await execJsonOnce(host, ['get', address, '--json'], signal);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  }

  async function readQuiz(host, row, signal) {
    const screen = await hc(host, ['read', row.address], signal);
    const quiz = parseAgyQuestionScreen(screen, { host, address: row.address, turn: row.turn });
    if (!quiz) return null;
    const foreground = row.foreground && typeof row.foreground === 'object' ? row.foreground : null;
    const processArgv = foreground ? foreground.argv : row.argv;
    const processHash = createHash('sha256').update(JSON.stringify(processArgv)).digest('hex');
    return { ...quiz, tag: terminalTag(row), processHash };
  }

  function tokenRowsFor(quiz, timestamp) {
    const rows = quiz.options.map((option, index) => ({
      token: `hq:${randomBytes(12).toString('hex')}`,
      optionIndex: index + 1,
      expiresAt: timestamp + CALLBACK_TTL_MS,
    }));
    if (positiveInteger(quiz.writeInIndex)) {
      rows.push({ token: `hq:${randomBytes(12).toString('hex')}`, optionIndex: 0, expiresAt: timestamp + CALLBACK_TTL_MS });
    }
    return rows;
  }

  function buttonsFor(quiz, tokenRows) {
    return quizOptionButtons(quiz, index => tokenRows[index - 1]?.token ?? null);
  }

  async function publish(host, row, quiz, signal) {
    const route = store.needsYou.route();
    if (!route) return;
    const timestamp = now();
    const fingerprinted = { ...quiz };
    const tokenRows = tokenRowsFor(fingerprinted, timestamp);
    const buttons = buttonsFor(fingerprinted, tokenRows);
    const text = cardText(fingerprinted.tag, row.address, fingerprinted);
    try {
      cards.reserve({
        fingerprint: fingerprinted.quizFingerprint,
        host,
        address: row.address,
        turn: row.turn,
        quiz: fingerprinted,
        chatId: route.chatId,
        threadId: route.threadId,
        tokenRows,
        now: timestamp,
      });
    } catch {
      return;
    }
    const wire = {
      chat_id: route.chatId,
      message_thread_id: route.threadId,
      text,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: buttons },
    };
    try {
      const result = await api.call('sendMessage', wire, signal);
      cards.markDelivered(fingerprinted.quizFingerprint, result?.message_id, now());
    } catch (error) {
      cards.markSendFinished(fingerprinted.quizFingerprint, error?.code ?? 'telegram_unavailable', now());
    }
  }

  async function pollHost(host, signal) {
    const listingWatermark = cards.activeWatermark();
    const listingValue = await execJsonOnce(host, ['ls', '--json'], signal);
    const listed = terminalsFromListing(listingValue);
    if (!listed) throw typed('hc_malformed');
    const byAddress = new Map();
    for (const row of listed) {
      if (!row || typeof row !== 'object' || typeof row.address !== 'string' || !ADDRESS_PATTERN.test(row.address)) continue;
      if (byAddress.has(row.address)) throw typed('hc_malformed');
      byAddress.set(row.address, row);
    }
    const parsed = new Map();
    const resolvedRows = new Map();
    const inspectFailed = new Set();
    for (const summary of byAddress.values()) {
      let exact = interactiveAgyTerminal(summary);
      if (!exact && compactBlockedCandidate(summary)) {
        try {
          const full = await getTerminal(host, summary.address, signal);
          exact = interactiveAgyTerminal(full);
        } catch {
          inspectFailed.add(summary.address);
          continue;
        }
      }
      if (!exact) continue;
      resolvedRows.set(exact.address, exact);
      try {
        const quiz = await readQuiz(host, exact, signal);
        if (quiz) parsed.set(exact.address, { row: exact, quiz });
      } catch {
        // One unreadable terminal is neither authoritative for that card nor a reason to starve peers.
      }
    }
    for (const active of cards.activeForHost(host)) {
      if (active.rowid > listingWatermark || active.state === 'claiming') continue;
      if (inspectFailed.has(active.address)) continue;
      const summary = byAddress.get(active.address);
      const exact = resolvedRows.get(active.address) ?? (summary ? interactiveAgyTerminal(summary) : null);
      const current = parsed.get(active.address)?.quiz ?? null;
      const positivelyReplaced = current !== null && (current.quizFingerprint !== active.fingerprint
        || current.questionIndex !== active.quiz?.questionIndex
        || current.questionCount !== active.quiz?.questionCount);
      if (!summary || !exact || exact.turn !== active.turn || positivelyReplaced) {
        cards.resolveCard(active.fingerprint, now(), 'Resolved in Herdr');
      }
    }
    for (const candidate of parsed.values()) {
      if (candidate.quiz.writeInActive) continue;
      try {
        const existing = cards.card(candidate.quiz.quizFingerprint);
        if (!existing) await publish(host, candidate.row, candidate.quiz, signal);
      } catch {
        // A malformed or oversized individual card must not stop independent terminals.
      }
    }
  }

  async function pollOnce(signal) {
    cards.expireInterruptedReserved(now());
    cards.expireInterruptedClaims(now());
    for (const host of allowedHosts) {
      if (signal?.aborted) return;
      try {
        await pollHost(host, signal);
      } catch {
        // A failed or malformed host listing is not authoritative; leave existing cards untouched.
      }
    }
  }

  async function validateCurrent(card, signal, { requireSelectedFirst = true, writeInMode = false } = {}) {
    const fresh = await getTerminal(card.host, card.address, signal);
    if (!fresh || fresh.address !== card.address) throw typed('quiz_stale');
    const exact = interactiveAgyTerminal(fresh);
    if (!exact || exact.turn !== card.turn) throw typed('quiz_stale');
    if (terminalTag(exact) !== card.quiz?.tag) throw typed('quiz_stale');
    const foreground = exact.foreground && typeof exact.foreground === 'object' ? exact.foreground : null;
    const processArgv = foreground ? foreground.argv : exact.argv;
    if (createHash('sha256').update(JSON.stringify(processArgv)).digest('hex') !== card.quiz?.processHash) throw typed('quiz_stale');
    const screen = await hc(card.host, ['read', card.address], signal);
    const quiz = parseAgyQuestionScreen(screen, { host: card.host, address: card.address, turn: card.turn });
    if (!quiz || !sameQuiz(quiz, card.quiz)) throw typed('quiz_stale');
    if (writeInMode) {
      if (quiz.writeInActive !== true) throw typed('quiz_writein_missing');
    } else {
      if (quiz.writeInActive) throw typed('quiz_stale');
      if (requireSelectedFirst && quiz.selectedIndex !== 1) throw typed('quiz_selection_unproven');
    }
    return quiz;
  }

  function finishClaim(claim, terminalState, receipt) {
    return cards.completeClaim({
      fingerprint: claim.card.fingerprint,
      token: claim.token,
      type: claim.type,
      terminalState,
      receipt,
      now: now(),
    });
  }

  function releaseClaim(claim) {
    return cards.releaseClaim({
      fingerprint: claim.card.fingerprint,
      token: claim.token,
      type: claim.type,
      now: now(),
    });
  }

  function transientHc(error) {
    return error?.code === 'hc_unavailable' || error?.code === 'hc_malformed';
  }

  async function submitQuizChoice(callback, signal) {
    const data = typeof callback?.data === 'string' ? callback.data : '';
    if (!/^hq:[0-9a-f]{24}$/.test(data)) return false;
    const message = callback.message ?? {};
    const claim = cards.claimCallback({
      token: data,
      chatId: message.chat?.id,
      threadId: positiveInteger(message.message_thread_id) ? message.message_thread_id : null,
      messageId: message.message_id,
      from: callback.from,
      ownerId,
      hosts: allowedHosts,
      now: now(),
    });
    if (!claim) return true;
    const card = cards.card(claim.card.fingerprint) ?? claim.card;
    if (claim.kind === 'writein-button') {
      try {
        await validateCurrent(card, signal, { requireSelectedFirst: false });
      } catch (error) {
        if (!transientHc(error)) cards.resolveCard(card.fingerprint, now(), 'Resolved in Herdr');
        return true;
      }
      cards.armWriteInInstruction({ fingerprint: card.fingerprint, token: claim.token, now: now() });
      return true;
    }
    try {
      await validateCurrent(card, signal, { requireSelectedFirst: true });
      if (!cards.claimStillActive(card.fingerprint, claim.token, claim.type, now())) throw typed('quiz_stale');
    } catch (error) {
      if (transientHc(error) || error?.code === 'quiz_selection_unproven') releaseClaim(claim);
      else finishClaim(claim, 'resolved', 'Resolved in Herdr');
      return true;
    }
    const keys = ['keys', card.address, ...Array(claim.optionIndex - 1).fill('down'), 'enter'];
    try {
      await hc(card.host, keys, signal);
      finishClaim(claim, 'answered', `Receipt: answered option ${claim.optionIndex}`);
    } catch {
      finishClaim(claim, 'uncertain', 'Receipt: input delivery uncertain — review in Herdr');
    }
    return true;
  }

  function replyContext(message) {
    const replyTo = message?.reply_to_message;
    const threadId = positiveInteger(message?.message_thread_id) ? message.message_thread_id : null;
    if (!Number.isSafeInteger(message?.chat?.id) || !positiveInteger(replyTo?.message_id) || threadId === null) return null;
    return { chatId: message.chat.id, threadId, messageId: replyTo.message_id };
  }

  async function confirmWriteInMode(card, signal) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await validateCurrent(card, signal, { requireSelectedFirst: false, writeInMode: true });
      } catch (error) {
        if (error?.code !== 'quiz_writein_missing' || attempt === 2) throw error;
        await delay(100, undefined, { signal }).catch(() => {});
      }
    }
    return null;
  }

  async function submitQuizWriteIn(message, getAnswer, signal) {
    if (typeof getAnswer !== 'function' || message?.from?.id !== ownerId || message.from.is_bot !== false) return false;
    const context = replyContext(message);
    if (!context) return false;
    const target = cards.cardForReply({
      ...context,
      from: message.from,
      ownerId,
      hosts: allowedHosts,
      now: now(),
    });
    if (!target) return false;
    if (!target.eligible) return true;
    const card = target.card;
    let answer = null;
    try {
      answer = sanitizeWriteIn(await getAnswer());
    } catch {
      answer = null;
    }
    if (answer === null) return true;
    const claim = cards.claimWriteInReply({ fingerprint: card.fingerprint, hosts: allowedHosts, now: now() });
    if (!claim) return true;
    try {
      await validateCurrent(card, signal, { requireSelectedFirst: true });
    } catch (error) {
      if (transientHc(error) || error?.code === 'quiz_selection_unproven') releaseClaim(claim);
      else finishClaim(claim, 'resolved', 'Resolved in Herdr');
      return true;
    }
    const writeIndex = card.quiz.writeInIndex;
    if (!positiveInteger(writeIndex) || !cards.claimStillActive(card.fingerprint, claim.token, claim.type, now())) {
      releaseClaim(claim);
      return true;
    }
    try {
      await hc(card.host, ['keys', card.address, ...Array(writeIndex - 1).fill('down'), 'enter'], signal);
    } catch {
      finishClaim(claim, 'uncertain', 'Receipt: write-in navigation uncertain — review in Herdr');
      return true;
    }
    try {
      await confirmWriteInMode(card, signal);
      if (!cards.claimStillActive(card.fingerprint, claim.token, claim.type, now())) throw typed('quiz_stale');
    } catch {
      finishClaim(claim, 'uncertain', 'Receipt: write-in confirmation uncertain — review in Herdr');
      return true;
    }
    try {
      await hc(card.host, ['send', '--force', card.address, '--', answer], signal);
      finishClaim(claim, 'answered', 'Receipt: written answer sent');
    } catch {
      finishClaim(claim, 'uncertain', 'Receipt: written answer delivery uncertain — review in Herdr');
    }
    return true;
  }

  async function run(signal) {
    while (!signal?.aborted) {
      await pollOnce(signal);
      if (signal?.aborted) break;
      try {
        await delay(intervalMs, undefined, { signal });
      } catch {
        break;
      }
    }
  }

  return { pollOnce, run, submitQuizChoice, submitQuizWriteIn };
}
