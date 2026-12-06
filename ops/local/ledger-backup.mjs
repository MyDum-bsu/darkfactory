// Only explicitly enrolled decision journals. This is not a Board export.
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import { decodeLedgerLine } from '../../board_pipeline/decision-ledger.mjs';
import { inside } from '../../board_pipeline/fs-safe.mjs';

function anchor(db) {
  // One SQLite statement, so count and tip always refer to the same commit.
  const { rowCount, line } = db.prepare(`SELECT count(*) AS rowCount,
    (SELECT line FROM ledger_records ORDER BY rowid DESC LIMIT 1) AS line FROM ledger_records`).get();
  return { rowCount, tipHash: rowCount ? decodeLedgerLine(line).sha256 : null };
}
const matches = (a, b) => a.rowCount === b.rowCount && a.tipHash === b.tipHash;
async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function sync(path) {
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}
const exclusiveCopy = (from, to) => copyFile(from, to, constants.COPYFILE_EXCL);

export async function drillLedger(entry, db, { copyToTarget = exclusiveCopy, now = Date.now } = {}) {
  const { path, backupDir } = entry;
  const target = await lstat(backupDir);
  const source = await lstat(path);
  if (entry.kind !== 'decision-ledger' || await realpath(path) !== path || !source.isFile() || source.dev === target.dev ||
      await realpath(backupDir) !== backupDir || !target.isDirectory() || target.uid !== process.getuid() ||
      (target.mode & 0o077) || inside(dirname(path), backupDir) || inside(backupDir, dirname(path))) {
    throw new Error('ledger_backup_paths_invalid');
  }
  const stage = await mkdtemp(join(tmpdir(), 'df-snapshot-'));
  let destination;
  try {
    const snapshot = join(stage, 'snapshot.db');
    db.exec('BEGIN');
    let expected;
    try {
      // Refuse mixed stores (including native Board or credential tables).
      const unexpected = db.prepare(`SELECT 1 FROM sqlite_schema WHERE type IN ('table','view')
        AND name NOT IN ('ledger_records','decisions','decision_proposals') LIMIT 1`).get();
      if (unexpected) throw new Error('ledger_backup_schema_invalid');
      expected = anchor(db);
      await backup(db, snapshot);
    } finally { db.exec('ROLLBACK'); }
    await chmod(snapshot, 0o600);
    destination = await mkdtemp(join(backupDir, 'snapshot-'));
    const artifact = join(destination, 'ledger.db');
    await copyToTarget(snapshot, artifact);
    await sync(artifact);
    await sync(destination);
    await sync(backupDir);
    const verification = await mkdtemp(join(tmpdir(), 'df-isolated-restore-'));
    let sha256;
    try {
      const restored = join(verification, 'restored.db');
      await exclusiveCopy(artifact, restored);
      // A writable handle permits full constraint checking; only the private
      // restored file is opened this way, with SQL writes disabled.
      sha256 = await digest(restored);
      const check = new DatabaseSync(restored, { allowExtension: false });
      try {
        check.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cell_size_check=ON');
        const rows = check.prepare('PRAGMA integrity_check').all();
        if (rows.length !== 1 || rows[0].integrity_check !== 'ok' || !matches(anchor(check), expected)) {
          throw new Error('ledger_restore_mismatch');
        }
      } finally { check.close(); }
      if (sha256 !== await digest(snapshot) || !matches(anchor(db), expected)) throw new Error('ledger_restore_stale');
    } finally { await rm(verification, { recursive: true }); }
    return { schema: 'df-ledger-restore.v1', kind: entry.kind, verifiedAt: new Date(now()).toISOString(),
      integrity: 'ok', ...expected, artifact, sha256 };
  } catch (error) {
    if (destination) await rm(destination, { recursive: true, force: true });
    throw error;
  } finally { await rm(stage, { recursive: true }); }
}
