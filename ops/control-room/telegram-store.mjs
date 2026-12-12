import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { authorize, decisionKey, digest, envelope, hash, token, validAuthority } from './telegram-contract.mjs';

const require = createRequire(import.meta.url);
const fail = reason => { throw new Error(reason); };
const statIsPrivate = s => (s.mode & 0o077) === 0 && s.uid === process.getuid();
function privateDirectory(path) {
  if (!isAbsolute(path) || path !== realpathSync.native(path)) fail('unsafe_directory');
  const st = lstatSync(path);
  if (!st.isDirectory() || !statIsPrivate(st)) fail('unsafe_directory');
}

function privateFile(s) {
  return s.isFile() && s.nlink === 1 && statIsPrivate(s);
}

// The same check runs during snapshot construction and inside BEGIN
// IMMEDIATE. A missing switch, short read or path alias closes admission.
export function killSwitchState(path) {
  if (typeof path !== 'string' || !path) return null;
  try {
    privateDirectory(dirname(path));
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = fstatSync(fd);
      const buf = Buffer.alloc(5);
      if (!privateFile(s) || s.size !== 4 || readSync(fd, buf, 0, 5, 0) !== 4 ||
          buf.subarray(0, 4).toString() !== 'run\n') return true;
      const current = lstatSync(path);
      return current.ino !== s.ino || current.dev !== s.dev || !privateFile(current);
    } finally { closeSync(fd); }
  } catch { return true; }
}

export function emptyOps() {
  return { version: 2, capabilities: { answers: false, defaults: false, intake: false, cutover: false },
    questions: [], incidents: [], incidentsComplete: false, releases: [] };
}

const questionKey = row => decisionKey(row.project, row.question.question_id);
const publicReceipt = row => ({ schema: 'darkfactory.ops.receipt.v1', idempotencyKey: row.id,
  payloadDigest: row.payload, actor: row.actor, ref: row.ref, status: row.status });

function privateDatabase(directory, create) {
  privateDirectory(directory);
  const path = join(directory, 'port.sqlite');
  if (create) {
    try { closeSync(openSync(path, 'wx', 0o600)); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const st = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (!st && suffix) continue;
    if (!st || !privateFile(st)) fail('unsafe_database');
  }
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=2000; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF;');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    if (tables.some(r => !['authority', 'question_heads', 'ops_receipts'].includes(r.name)) ||
        (!create && tables.length !== 3)) fail('invalid_port_database');
    if (create) db.exec(
      'BEGIN IMMEDIATE;' +
      'CREATE TABLE IF NOT EXISTS authority (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL) STRICT;' +
      'CREATE TABLE IF NOT EXISTS question_heads (domain TEXT PRIMARY KEY, version INTEGER NOT NULL, binding TEXT NOT NULL) STRICT;' +
      'CREATE TABLE IF NOT EXISTS ops_receipts (id TEXT PRIMARY KEY, payload TEXT NOT NULL, actor TEXT NOT NULL,' +
      ' ref TEXT NOT NULL UNIQUE, status TEXT NOT NULL, domain TEXT UNIQUE, request_hash TEXT NOT NULL,' +
      ' writer TEXT, client TEXT NOT NULL, body TEXT, external_ref TEXT, policy TEXT) STRICT;' +
      "CREATE UNIQUE INDEX IF NOT EXISTS one_pending_writer ON ops_receipts(writer) WHERE status='pending'; COMMIT;");
    return db;
  } catch (error) { db.close(); throw error; }
}

export function openTelegramPort({ directory, killSwitchPath = join(directory, 'kill-switch'),
  create = false, now = Date.now }) {
  const db = privateDatabase(directory, create);
  function transaction(fn, write = true) {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function authority() {
    const row = db.prepare('SELECT body FROM authority WHERE id=1').get();
    if (!row) return null;
    const doc = JSON.parse(row.body);
    if (!validAuthority(doc, now())) fail('invalid_authority');
    return doc;
  }
  const entry = id => db.prepare('SELECT * FROM ops_receipts WHERE id=?').get(id);
  const winner = key => db.prepare('SELECT * FROM ops_receipts WHERE domain=?').get(key);

  // Local producer API only. Publish a complete set. Removing an outstanding
  // question revokes it. Reusing an old version after withdrawal is forbidden.
  function publish(doc) {
    const body = JSON.stringify(doc);
    if (Buffer.byteLength(body) > 1024 * 1024 || !validAuthority(doc, now())) fail('invalid_authority');
    return transaction(() => {
      const old = authority();
      if (old && doc.revision <= old.revision) {
        if (digest(doc) === digest(old)) return false;
        fail('authority_revision_conflict');
      }
      const open = new Set(old?.questions.map(questionKey));
      for (const row of doc.questions) {
        const key = questionKey(row);
        const binding = digest(row);
        const prior = db.prepare('SELECT * FROM question_heads WHERE domain=?').get(key);
        if (prior && (row.version < prior.version || (row.version === prior.version &&
            (prior.binding !== binding || !open.has(key))) || (winner(key) && prior.binding !== binding))) {
          fail('question_version_conflict');
        }
        db.prepare('INSERT OR REPLACE INTO question_heads VALUES (?,?,?)').run(key, row.version, binding);
      }
      db.prepare('INSERT OR REPLACE INTO authority VALUES(1,?)').run(body);
      return true;
    });
  }

  function snapshot(available) {
    return transaction(() => {
      const doc = authority();
      if (!doc) return emptyOps();
      const capabilities = available && killSwitchState(killSwitchPath) === false
        ? { ...doc.capabilities } : emptyOps().capabilities;
      const questions = doc.questions.map(row => {
        const taken = winner(questionKey(row));
        if (taken) return { ...row, status: 'answered', resolution: { actor: taken.actor, ref: taken.ref,
          choice: JSON.parse(taken.body).payload.choice } };
        return row.question.expires_at <= now() ? { ...row, status: 'expired' } : row;
      });
      return { version: 2, capabilities, questions, incidents: doc.incidents,
        incidentsComplete: doc.incidentsComplete, releases: doc.releases };
    }, false);
  }

  function receipt(id) {
    const row = hash(id) && entry(id);
    return row ? publicReceipt(row) : null;
  }

  // No await, network calls, model invocations or cross-connection check/write
  // window. A negative decision is a durable receipt too.
  function submit(request, { operation, key, client, boardCheckedAt, writerFree }) {
    if (!['telegram', 'herdr'].includes(client) || !envelope(request, operation, key)) fail('invalid_request');
    return transaction(() => {
      const current = entry(key);
      const fingerprint = digest(request);
      if (current) {
        if (current.request_hash !== fingerprint) fail('idempotency_conflict');
        return publicReceipt(current);
      }
      const doc = authority();
      const ts = now();
      const available = doc && Number.isSafeInteger(boardCheckedAt) && boardCheckedAt <= ts &&
        ts - boardCheckedAt <= 45_000 && killSwitchState(killSwitchPath) === false;
      let decision = available ? authorize(doc, request, ts, client) : { status: 'rejected' };
      const project = request.payload.project;
      if (decision.domain && (winner(decision.domain) || (decision.writer && (writerFree !== true ||
          db.prepare("SELECT id FROM ops_receipts WHERE writer=? AND status='pending'").get(project))))) {
        decision = { status: 'conflict' };
      }
      const ref = 'op-' + key;
      db.prepare('INSERT INTO ops_receipts (id,payload,actor,ref,status,domain,request_hash,writer,client,body,policy)' +
        ' VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(key, request.payloadDigest, request.actor, ref, decision.status,
        decision.domain ?? null, fingerprint, decision.writer ? project : null, client,
        decision.domain ? JSON.stringify(request) : null,
        decision.domain ? digest(doc.projects.find(p => p.project === project)) : null);
      return receipt(key);
    });
  }

  // Local delivery boundary for the enrolled intake / release gateways.
  // Revalidate the current grant before showing any actionable handoff.
  // Board remains the only task queue. A handoff is never an execution grant.
  function handoff(row, doc, ts) {
    if (!row || !doc || !['pending', 'awaiting_signature'].includes(row.status)) return null;
    const request = JSON.parse(row.body);
    const policy = doc.projects.find(p => p.project === request.payload.project);
    if (ts >= request.requestedAt + 86_400_000 || ts < request.requestedAt - 5000 ||
        !policy || digest(policy) !== row.policy || digest(request) !== row.request_hash) return null;
    const current = authorize(doc, { ...request, requestedAt: ts }, ts, row.client);
    if (current.domain !== row.domain) return null;
    return { request, receipt: publicReceipt(row), policy,
      ...(row.external_ref ? { delivery: row.external_ref } : {}) };
  }

  function handoffs() {
    return transaction(() => {
      const doc = authority();
      if (!doc || killSwitchState(killSwitchPath) !== false) return [];
      const pending = db.prepare("SELECT * FROM ops_receipts WHERE status IN ('pending','awaiting_signature') ORDER BY id").all();
      const ts = now();
      return pending.map(row => handoff(row, doc, ts)).filter(Boolean);
    }, false);
  }

  // Local one-shot outbox. Commit the uncertainty boundary before the first
  // external write and again before launching the interactive terminal.
  // Only a readback or an operator's recorded reconciliation can settle it.
  function reserveIntake(key, payload, boardId = null) {
    if (!hash(key) || !hash(payload) || (boardId !== null && !/^[1-9]\d{0,14}$/.test(boardId))) fail('invalid_binding');
    return transaction(() => {
      const row = entry(key);
      const grant = handoff(row, authority(), now());
      if (!grant || grant.request.operation !== 'intake' || row.payload !== payload ||
          row.external_ref !== (boardId ? 'dispatching' : null) ||
          (boardId && grant.request.payload.route !== 'herdr') || killSwitchState(killSwitchPath) !== false) {
        fail('intake_not_deliverable');
      }
      const marker = boardId ? 'board-' + boardId : 'dispatching';
      db.prepare('UPDATE ops_receipts SET external_ref=? WHERE id=?').run(marker, key);
    });
  }

  // Safe recovery view even while switched off or when a policy was revoked.
  function unresolved() {
    return db.prepare("SELECT * FROM ops_receipts WHERE status IN ('pending','awaiting_signature') ORDER BY id")
      .all().map(row => ({ ...publicReceipt(row), delivery: row.external_ref }));
  }

  function settle({ idempotencyKey, payloadDigest, status, externalRef }) {
    if (!hash(idempotencyKey) || !hash(payloadDigest) || !token(externalRef) ||
        !['applied', 'rejected', 'conflict'].includes(status)) fail('invalid_settlement');
    return transaction(() => {
      const row = entry(idempotencyKey);
      if (!row || row.payload !== payloadDigest || !row.domain || row.domain.startsWith('decision:')) fail('unbound_receipt');
      if (row.status === status && row.external_ref === externalRef) return publicReceipt(row);
      if (!['pending', 'awaiting_signature'].includes(row.status)) fail('receipt_terminal');
      db.prepare('UPDATE ops_receipts SET status=?,external_ref=? WHERE id=?').run(status, externalRef, row.id);
      return receipt(row.id);
    });
  }
  return { publish, snapshot, receipt, submit, handoffs, reserveIntake, unresolved, settle, close: () => db.close() };
}
