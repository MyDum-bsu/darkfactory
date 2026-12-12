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
      if (card.kind === 'cockpit' && config.cockpitUrl) {
        markup.inline_keyboard.push([{ text: 'Открыть Control Room ↗', url: config.cockpitUrl }]);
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
      dirty: () => dirty.all().map(parse),
      close: () => db.close(),
    };
  } catch (cause) {
    db.close();
    throw Object.assign(new Error('Ops state unavailable', { cause }), { code: 'store_insecure_or_missing' });
  }
}
