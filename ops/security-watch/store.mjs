import { chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { EXPOSURE_STATES } from './verifier.mjs';

const CVE = /^CVE-\d{4}-\d{4,7}$/;
const HOST_ID = /^[a-z0-9][a-z0-9.-]{0,62}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ACTIONABLE = new Set(['EXPLOITABLE_NOW', 'MITIGATED_WAIT_PATCH', 'PATCH_AVAILABLE_REBOOT_NEEDED']);
const STATE_SET = new Set(EXPOSURE_STATES);

function invalid(message) {
  const error = new Error(`security_alert_invalid: ${message}`);
  error.code = 'security_alert_invalid';
  throw error;
}

function bounded(value, field, max = 300) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || CONTROL.test(value)) invalid(`${field} invalid`);
  return value;
}

function isoTime(value) {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) invalid('record time must be an exact ISO timestamp');
  return value;
}

function validateFinding(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid('finding must be an object');
  if (row.schema !== 'df-security-exposure-finding.v1') invalid('finding schema mismatch');
  if (row.trustBoundary !== 'DATA_ONLY' || row.executable !== false) invalid('finding trust envelope invalid');
  if (!CVE.test(row.cveId ?? '')) invalid('cveId invalid');
  if (!HOST_ID.test(row.hostId ?? '')) invalid('hostId invalid');
  bounded(row.component, 'component', 120);
  bounded(row.installedVersion, 'installedVersion', 160);
  if (!STATE_SET.has(row.exposureState)) invalid('exposureState invalid');
  const json = JSON.stringify(row);
  if (!json || json.length > 96 * 1024) invalid('finding payload invalid or too large');
  return json;
}

export function openSecurityAlertStore(dbPath, deps = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) invalid('database path invalid');
  const Database = deps.Database ?? DatabaseSync;
  const db = new Database(dbPath);
  if (dbPath !== ':memory:') {
    try { chmodSync(dbPath, 0o600); } catch { /* chmod can be unsupported on non-POSIX filesystems */ }
  }
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS seen_security_alerts (
      cve_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      exposure_state TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      PRIMARY KEY (cve_id, host_id, exposure_state)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS current_security_alert_state (
      cve_id TEXT NOT NULL,
      host_id TEXT NOT NULL,
      exposure_state TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (cve_id, host_id)
    ) STRICT;
  `);
  const insertSeen = db.prepare(`
    INSERT INTO seen_security_alerts (cve_id, host_id, exposure_state, first_seen_at, last_seen_at, payload_json)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(cve_id, host_id, exposure_state) DO UPDATE SET last_seen_at = excluded.last_seen_at
  `);
  const selectCurrent = db.prepare('SELECT exposure_state FROM current_security_alert_state WHERE cve_id = ? AND host_id = ?');
  const upsertCurrent = db.prepare(`
    INSERT INTO current_security_alert_state (cve_id, host_id, exposure_state, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(cve_id, host_id) DO UPDATE SET exposure_state = excluded.exposure_state, updated_at = excluded.updated_at
  `);
  const listSeenStatement = db.prepare('SELECT cve_id, host_id, exposure_state, first_seen_at, last_seen_at FROM seen_security_alerts ORDER BY cve_id, host_id, exposure_state');

  function recordFindings({ findings = [], now = new Date().toISOString() } = {}) {
    if (!Array.isArray(findings)) invalid('findings must be an array');
    const at = isoTime(now);
    const validated = findings.map(row => ({ row, json: validateFinding(row) }));
    const alerts = [];
    let duplicateCount = 0;
    let suppressedCount = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { row, json } of validated) {
        const prior = selectCurrent.get(row.cveId, row.hostId)?.exposure_state ?? null;
        insertSeen.run(row.cveId, row.hostId, row.exposureState, at, at, json);
        upsertCurrent.run(row.cveId, row.hostId, row.exposureState, at);
        const isNewDiscovery = prior === null;
        const isTransition = prior !== null && prior !== row.exposureState;
        if (prior === row.exposureState) duplicateCount += 1;
        if ((isNewDiscovery || isTransition) && ACTIONABLE.has(row.exposureState)) {
          alerts.push({ ...row, transition: { from: prior, to: row.exposureState } });
        } else {
          suppressedCount += 1;
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
    return { alerts, duplicateCount, suppressedCount };
  }

  return {
    recordFindings,
    currentState(cveId, hostId) {
      if (!CVE.test(cveId ?? '') || !HOST_ID.test(hostId ?? '')) invalid('current state key invalid');
      return selectCurrent.get(cveId, hostId)?.exposure_state ?? null;
    },
    listSeen() {
      return listSeenStatement.all().map(row => ({ ...row }));
    },
    close() {
      db.close();
    },
  };
}
