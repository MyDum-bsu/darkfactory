import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const SHA256 = /^[\da-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

function fail(message) {
  const error = new Error(`ecosystem_store_event_invalid: ${message}`);
  error.code = 'ecosystem_store_event_invalid';
  throw error;
}

function boundedText(value, field, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || CONTROL.test(value)) fail(`${field} invalid`);
  return value;
}

function validateEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) fail('event must be an object');
  if (event.schema !== 'df-ecosystem-event.v1' || event.trustBoundary !== 'DATA_ONLY' || event.executable !== false) {
    fail('event trust envelope invalid');
  }
  boundedText(event.sourceId, 'sourceId', 80);
  boundedText(event.sourceType, 'sourceType', 40);
  boundedText(event.component, 'component', 80);
  boundedText(event.releaseKey, 'releaseKey', 256);
  boundedText(event.title, 'title', 240);
  if (typeof event.summary !== 'string' || event.summary.length > 1000 || CONTROL.test(event.summary)) fail('summary invalid');
  if (!SHA256.test(event.contentSha256 ?? '')) fail('contentSha256 invalid');
  const collected = Date.parse(event.collectedAt);
  if (!Number.isFinite(collected) || new Date(collected).toISOString() !== event.collectedAt) fail('collectedAt invalid');
  const dataJson = JSON.stringify(event.data ?? {});
  if (dataJson === undefined || dataJson.length > 64 * 1024) fail('data invalid or too large');
  const eventJson = JSON.stringify(event);
  if (eventJson === undefined || eventJson.length > 80 * 1024) fail('event too large');
  return eventJson;
}

function validateStateUpdate(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) fail('state update must be an object');
  boundedText(update.sourceId, 'state sourceId', 80);
  const json = JSON.stringify(update.state ?? null);
  if (json === undefined || json.length > 256 * 1024) fail('state invalid or too large');
  return json;
}

export function openEcosystemStore(dbPath, deps = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) fail('database path invalid');
  const Database = deps.Database ?? DatabaseSync;
  const db = new Database(dbPath);
  if (dbPath !== ':memory:') {
    try { chmodSync(dbPath, 0o600); } catch { /* chmod is unsupported on some filesystems */ }
  }
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS ecosystem_events (
      source_id TEXT NOT NULL,
      release_key TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      component TEXT NOT NULL,
      source_type TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      event_json TEXT NOT NULL,
      collected_at TEXT NOT NULL,
      PRIMARY KEY (source_id, release_key, content_sha256)
    );
    CREATE TABLE IF NOT EXISTS ecosystem_source_state (
      source_id TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ecosystem_reflection_receipts (
      source_id TEXT NOT NULL,
      release_key TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      reflection_id TEXT NOT NULL,
      reflected_at TEXT NOT NULL,
      PRIMARY KEY (source_id, release_key, content_sha256)
    );
  `);
  const insertEvent = db.prepare(`
    INSERT INTO ecosystem_events
      (source_id, release_key, content_sha256, component, source_type, title, summary, event_json, collected_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_id, release_key, content_sha256) DO NOTHING
  `);
  const upsertState = db.prepare(`
    INSERT INTO ecosystem_source_state (source_id, state_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(source_id) DO UPDATE SET state_json = excluded.state_json, updated_at = excluded.updated_at
  `);
  const selectState = db.prepare('SELECT state_json FROM ecosystem_source_state WHERE source_id = ?');
  const list = db.prepare('SELECT event_json FROM ecosystem_events ORDER BY source_id, release_key, content_sha256');
  const listReflectionKeys = db.prepare('SELECT source_id, release_key, content_sha256 FROM ecosystem_reflection_receipts');
  const insertReflectionReceipt = db.prepare(`
    INSERT INTO ecosystem_reflection_receipts
      (source_id, release_key, content_sha256, reflection_id, reflected_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_id, release_key, content_sha256) DO NOTHING
  `);

  const recordRun = ({ events = [], stateUpdates = [], now = new Date().toISOString() } = {}) => {
    if (!Array.isArray(events) || !Array.isArray(stateUpdates)) fail('events and stateUpdates must be arrays');
    db.exec('BEGIN IMMEDIATE');
    try {
      const insertedEvents = [];
      let duplicateCount = 0;
      for (const event of events) {
        const json = validateEvent(event);
        const result = insertEvent.run(event.sourceId, event.releaseKey, event.contentSha256, event.component,
          event.sourceType, event.title, event.summary, json, event.collectedAt ?? now);
        if (Number(result.changes) === 1) insertedEvents.push(event);
        else duplicateCount += 1;
      }
      for (const update of stateUpdates) {
        upsertState.run(update.sourceId, validateStateUpdate(update), now);
      }
      db.exec('COMMIT');
      return { insertedCount: insertedEvents.length, duplicateCount, insertedEvents };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const getState = sourceId => {
    const row = selectState.get(sourceId);
    if (!row) return null;
    try {
      return JSON.parse(row.state_json);
    } catch {
      const error = new Error('ecosystem_store_state_invalid: stored state is not valid JSON');
      error.code = 'ecosystem_store_state_invalid';
      throw error;
    }
  };

  const keyParts = event => {
    if (!event || typeof event !== 'object' || Array.isArray(event)) fail('reflected event must be an object');
    boundedText(event.sourceId, 'reflected sourceId', 80);
    boundedText(event.releaseKey, 'reflected releaseKey', 256);
    if (!SHA256.test(event.contentSha256 ?? '')) fail('reflected contentSha256 invalid');
    return [event.sourceId, event.releaseKey, event.contentSha256];
  };
  const receiptKey = parts => JSON.stringify(parts);
  const reflectedKeys = () => new Set(listReflectionKeys.all()
    .map(row => receiptKey([row.source_id, row.release_key, row.content_sha256])));

  const filterTime = (value, name) => {
    if (value === undefined || value === null) return null;
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    if (!Number.isFinite(time) || new Date(time).toISOString() !== value) fail(`event filter ${name} invalid`);
    return value;
  };

  const listEvents = (filter = {}) => {
    if (!filter || typeof filter !== 'object' || Array.isArray(filter)) fail('event filter invalid');
    const rows = list.all().map(row => JSON.parse(row.event_json));
    const since = filterTime(filter.since, 'since');
    const until = filterTime(filter.until, 'until');
    return rows.filter(row => (since === null || row.collectedAt >= since) && (until === null || row.collectedAt < until));
  };

  const listUnreflectedEvents = (filter = {}) => {
    const seen = reflectedKeys();
    return listEvents(filter).filter(row => !seen.has(receiptKey(keyParts(row))));
  };

  const markEventsReflected = ({ events = [], reflectionId, reflectedAt }) => {
    if (!Array.isArray(events)) fail('reflected events must be an array');
    if (!SHA256.test(reflectionId ?? '')) fail('reflectionId invalid');
    const time = Date.parse(reflectedAt);
    if (!Number.isFinite(time) || new Date(time).toISOString() !== reflectedAt) fail('reflectedAt invalid');
    db.exec('BEGIN IMMEDIATE');
    try {
      let markedCount = 0;
      let duplicateCount = 0;
      for (const event of events) {
        const [sourceId, releaseKey, contentSha256] = keyParts(event);
        const result = insertReflectionReceipt.run(sourceId, releaseKey, contentSha256, reflectionId, reflectedAt);
        if (Number(result.changes) === 1) markedCount += 1;
        else duplicateCount += 1;
      }
      db.exec('COMMIT');
      return { markedCount, duplicateCount };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  return Object.freeze({
    recordRun,
    getState,
    listEvents,
    listUnreflectedEvents,
    markEventsReflected,
    close: () => db.close(),
    dbPath,
  });
}
