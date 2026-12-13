import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { prepareDatabaseFile } from '../database-file.mjs';
import { keyboard, render } from './html-cards.mjs';

export function digest(value) {
  const json = JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
  return createHash('sha256').update(json).digest('hex');
}

const parse = row => row && JSON.parse(row.body);

// A new notification supersedes a known post. Forget its delivery proof even
// when the next rendered text is identical (e.g. a recurrence within a minute).
export function freshPost(card) {
  if (!card.mid) return;
  card.previousMid = card.mid;
  delete card.mid;
  delete card.posted;
  delete card.deliveredAt;
  delete card.shownBinding;
  delete card.binding;
  delete card.nonce;
  delete card.offered;
  delete card.retryAt;
}

// One owner lock and one serial event loop. Every transition is one FULL
// synchronous SQLite statement, including the claim before an external send.
export function openState(path, config) {
  const db = new DatabaseSync(prepareDatabaseFile(path));
  try {
    db.exec('PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    if (tables.some(t => !['ops_meta', 'ops_cards'].includes(t.name))) throw new Error('wrong database');
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS ops_meta (key TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS ops_cards (
        key TEXT PRIMARY KEY, kind TEXT NOT NULL, nonce TEXT UNIQUE, mid INTEGER UNIQUE,
        active INTEGER NOT NULL, dirty INTEGER NOT NULL, body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ops_open ON ops_cards(active,kind);
      CREATE INDEX IF NOT EXISTS ops_dirty ON ops_cards(dirty);`);
    const read = db.prepare('SELECT body FROM ops_meta WHERE key=?');
    const write = db.prepare('INSERT INTO ops_meta VALUES(?,?) ON CONFLICT DO UPDATE SET body=excluded.body');
    const get = key => parse(read.get(key));
    const set = (key, value) => write.run(key, JSON.stringify(value));
    const { botId, ownerId, groupChatId, username, topics, projects, DF_CONTROL_ROOM_URL } = config;
    const identity = digest({ v: 2, botId, ownerId, groupChatId, username, topics, projects, DF_CONTROL_ROOM_URL });
    if (!tables.length) set('binding', identity);
    if (get('binding') !== identity) throw new Error('wrong binding');
    db.exec('COMMIT');

    const byKey = db.prepare('SELECT body FROM ops_cards WHERE key=?');
    const byNonce = db.prepare('SELECT body FROM ops_cards WHERE nonce=?');
    const byMessage = db.prepare('SELECT body FROM ops_cards WHERE mid=?');
    const upsert = db.prepare(`INSERT INTO ops_cards VALUES(?,?,?,?,?,?,?) ON CONFLICT(key)
      DO UPDATE SET nonce=excluded.nonce,mid=excluded.mid,active=excluded.active,
        dirty=excluded.dirty,body=excluded.body WHERE kind=excluded.kind`);
    const active = db.prepare('SELECT body FROM ops_cards WHERE active=1 AND kind=?');
    const dirty = db.prepare('SELECT body FROM ops_cards WHERE dirty=1 ORDER BY rowid');
    const holds = db.prepare("SELECT body FROM ops_cards WHERE mid IS NULL AND json_type(body, '$.sending')='object'");
    const intents = db.prepare(`SELECT body FROM ops_cards
      WHERE json_extract(body, '$.intent.status') IN ('unknown', 'unconfirmed')`);
    const holdId = card => digest({ key: card.key, sending: card.sending });
    function save(card) {
      const needsDelivery = !card.sending && (card.posted !== card.desired || (card.pin && !card.pinned));
      const r = upsert.run(card.key, card.kind, card.nonce ?? null, card.mid ?? null, +!(card.done || card.dormant),
        +!!needsDelivery, JSON.stringify(card));
      if (!r.changes) throw new Error('wrong card kind');
    }
    function present(card, view, rows = [], { guard = null, silent = true, pin = false } = {}) {
      const before = byKey.get(card.key)?.body;
      const binding = digest({ rows, guard });
      if (binding !== card.binding) {
        card.binding = binding;
        card.actions = rows.flat().map(b => b.action);
        card.nonce = card.actions.length ? randomBytes(16).toString('base64url') : null;
      }
      const text = render(view);
      const markup = keyboard(rows, card.nonce);
      if (card.kind === 'shipped' && view.githubUrl) {
        markup.inline_keyboard.push([{ text: 'Открыть на GitHub ↗', url: view.githubUrl }]);
      }
      if (card.kind === 'cockpit' && config.miniappUrl) {
        markup.inline_keyboard.unshift([{ text: '📱 Control Room', web_app: { url: config.miniappUrl } }]);
      } else if (card.kind === 'cockpit' && config.cockpitUrl) {
        markup.inline_keyboard.unshift([{ text: 'Открыть Control Room ↗', url: config.cockpitUrl }]);
      }
      card.message = { text, parse_mode: 'HTML', reply_markup: markup, link_preview_options: { is_disabled: true } };
      card.desired = digest(card.message);
      card.pin = pin;
      card.silent = silent;
      if (before !== JSON.stringify(card)) save(card);
      return card;
    }
    return {
      get, set, save, present,
      batch(fn) {
        db.exec('BEGIN IMMEDIATE');
        try {
          fn();
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
      },
      card: key => parse(byKey.get(key)),
      byNonce: n => parse(byNonce.get(n)),
      byMessage: id => parse(byMessage.get(id)),
      active: kind => active.all(kind).map(parse),
      holds: () => holds.all().map(parse),
      // Operator-only recovery, under the same lock as the service. No chat
      // command can requeue a send or release an ambiguous port operation.
      listHolds: () => holds.all().map(parse).map(c => ({
        kind: c.kind, since: new Date(c.sending.at).toISOString(), id: holdId(c), closed: !!c.done,
      })),
      confirmAbsent(id) {
        const card = holds.all().map(parse).find(c => holdId(c) === id);
        if (!card || card.intent || card.done || card.mid) return false;
        card.confirmedAbsent = { id, at: Date.now() };
        delete card.sending;
        save(card);
        return true;
      },
      listIntents: () => intents.all().map(parse).map(({ intent: { status, request } }) => ({
        operation: request.operation, actor: request.actor, status,
        since: new Date(request.requestedAt).toISOString(),
        idempotencyKey: request.idempotencyKey, payloadDigest: request.payloadDigest,
      })),
      confirmUnsent(idempotencyKey) {
        const matches = intents.all().map(parse).filter(c => c.intent.request.idempotencyKey === idempotencyKey);
        if (matches.length !== 1) return false;
        const [card] = matches;
        const { request, ref, confirmedAt } = card.intent;
        if (ref || confirmedAt || card.sending) return false;
        // No replay. Re-project under fresh authority and require a new click,
        // even if the released request was an automatic D-108 answer.
        card.confirmedUnsent = { idempotencyKey, at: Date.now(), payloadDigest: request.payloadDigest,
          actor: request.actor, requestedAt: request.requestedAt, expectedVersion: request.payload.expectedVersion };
        card.previous = 'Оператор подтвердил отсутствие запроса в порту';
        delete card.intent;
        delete card.offered;
        delete card.clockFor;
        delete card.shownBinding;
        delete card.binding;
        card.nonce = null;
        card.actions = [];
        card.done = false;
        card.dormant = false;
        save(card);
        return true;
      },
      dirty: () => dirty.all().map(parse),
      close: () => db.close(),
    };
  } catch (cause) {
    db.close();
    throw Object.assign(new Error('Ops state unavailable', { cause }), { code: 'store_insecure_or_missing' });
  }
}
