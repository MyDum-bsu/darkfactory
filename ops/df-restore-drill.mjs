#!/usr/bin/env node
// --backup FILE --policy POLICY.json [--max-bytes N]. Policy: {"tables":{"tasks":1}}.
// Supply a standalone SQLite backup, not a live WAL database. A tar must
// contain exactly one .db/.sqlite member. No archive path is ever extracted.
import { constants, createReadStream, createWriteStream, closeSync, openSync, readSync, statSync } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createGunzip } from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readRegularFile } from './df-canon-check.mjs';

class DrillError extends Error {}
const fail = code => { throw new DrillError(code); };
const privateOutput = path => createWriteStream(path, { flags: 'wx', mode: 0o600 });
const databaseName = name => /\.(db|sqlite)$/i.test(name);

async function stage(backup, dest, compressed, limit) {
  if (await realpath(dirname(backup)) !== dirname(backup)) fail('linked_parent');
  if (!compressed) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (await lstat(backup + suffix).catch(err => { if (err.code !== 'ENOENT') throw err; })) fail('not_standalone');
    }
  }
  const source = await open(backup, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await source.stat({ bigint: true });
    if (!before.isFile() || before.size === 0n) fail('invalid_backup');
    if (before.size > limit) fail('size_limit');
    let total = 0;
    const bound = new Transform({ transform(chunk, _, done) {
      total += chunk.length;
      done(total > limit ? new DrillError('size_limit') : null, chunk);
    } });
    await pipeline(source.createReadStream({ autoClose: false }), ...(compressed ? [createGunzip()] : []), bound, privateOutput(dest));
    const after = await lstat(backup, { bigint: true });
    if (after.ino !== before.ino || after.dev !== before.dev || after.ctimeNs !== before.ctimeNs) fail('source_changed');
  } finally { await source.close(); }
}

// Read only regular members and directory headers in the portable tar subset.
// Validate even the suffix after the selected member (ambiguity, truncation).
function tarMember(path) {
  const bad = () => fail('invalid_tar');
  const octal = field => {
    const s = field.toString('latin1').replace(/[\0 ]+$/, '').trimStart();
    if (!/^[0-7]+$/.test(s)) bad();
    return Number.parseInt(s, 8);
  };
  const length = statSync(path).size, fd = openSync(path, 'r');
  try {
    let selected, ended = false, zeros = 0;
    const h = Buffer.alloc(512);
    for (let pos = 0; pos < length;) {
      if (readSync(fd, h, 0, 512, pos) !== 512) bad();
      pos += 512;
      if (h.every(byte => byte === 0)) { ended = true; zeros++; continue; }
      if (ended) bad();
      const checksum = octal(h.subarray(148, 156)); h.fill(32, 148, 156);
      if (checksum !== h.reduce((sum, n) => sum + n, 0)) bad();
      const size = octal(h.subarray(124, 136));
      const field = (a, b) => h.toString('utf8', a, b).split('\0')[0];
      const prefix = field(345, 500), name = (prefix ? `${prefix}/` : '') + field(0, 100);
      if (!name || name.startsWith('/') || name.includes('\\') || name.split('/').includes('..')) bad();
      const type = h[156];
      const directory = type === 0x35;
      if ((!directory && type !== 0 && type !== 0x30) || (directory && size !== 0) || /-(wal|shm|journal)$/i.test(name)) bad();
      if (!directory && databaseName(name)) {
        if (selected || !size) bad();
        selected = { start: pos, end: pos + size - 1 };
      }
      pos += Math.ceil(size / 512) * 512;
      if (pos > length) bad();
    }
    if (zeros < 2 || !selected) bad();
    return selected;
  } finally { closeSync(fd); }
}

function expectedTables(policy) {
  const tables = policy?.tables;
  if (!tables || typeof tables !== 'object' || Array.isArray(tables)) fail('invalid_policy');
  const entries = Object.entries(tables);
  if (!entries.length || entries.some(([name, min]) => !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name) ||
      /^sqlite_/i.test(name) || !Number.isSafeInteger(min) || min < 1)) fail('invalid_policy');
  return entries;
}

function verify(path, tables) {
  // SQLite omits CHECK-constraint verification on a read-only handle. Open
  // only our private copy normally, then forbid writes via query_only.
  const db = new DatabaseSync(path, { allowExtension: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA cell_size_check=ON');
    const checks = db.prepare('PRAGMA integrity_check').all();
    if (checks.length !== 1 || checks[0].integrity_check !== 'ok') fail('integrity_failed');
    const table = db.prepare("SELECT 1 FROM pragma_table_list(?) WHERE schema='main' AND type='table'");
    const counts = [];
    for (const [name, min] of tables) {
      if (!table.get(name)) fail('missing_table');
      // SQLite cannot bind identifiers. Only policy-validated ASCII identifiers enter this query.
      const { n } = db.prepare(`SELECT count(*) AS n FROM main."${name}"`).get();
      if (n < min) fail('insufficient_rows');
      counts.push([name, n]);
    }
    return { ok: true, integrity: 'ok', rowCounts: Object.fromEntries(counts) };
  } finally { db.close(); }
}

export async function runRestoreDrill(options) {
  try {
    const { backup, policy, tempRoot = tmpdir(), maxBytes = 1024 ** 3 } = options;
    const tables = expectedTables(policy);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) fail('invalid_size_limit');
    const src = resolve(backup), compressed = /\.gz$/i.test(src), tar = /\.tar\.gz$/i.test(src);
    if (!compressed && !databaseName(src)) fail('unsupported_format');
    if (typeof tempRoot !== 'string' || !tempRoot.length) fail('invalid_temp_root');
    const parent = resolve(tempRoot);
    if (await realpath(parent) !== parent) fail('linked_temp_root');
    const dir = await mkdtemp(join(parent, 'df-restore-')); // mkdtemp creates mode 0700.
    try {
      const db = join(dir, 'restore.sqlite'), staged = tar ? join(dir, 'bundle.tar') : db;
      await stage(src, staged, compressed, maxBytes);
      if (tar) await pipeline(createReadStream(staged, tarMember(staged)), privateOutput(db));
      return verify(db, tables);
    } finally { await rm(dir, { recursive: true, force: true }).catch(() => fail('cleanup_failed')); }
  } catch (err) {
    // Neither SQLite diagnostics, archive names, policy values nor source paths belong in failure receipts.
    return { ok: false, code: err instanceof DrillError ? err.message : 'restore_failed' };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  let receipt;
  try {
    const string = { type: 'string' };
    const { values } = parseArgs({ options: { backup: string, policy: string, 'max-bytes': string } });
    receipt = await runRestoreDrill({ backup: values.backup, policy: JSON.parse(readRegularFile(values.policy)),
      maxBytes: values['max-bytes'] === undefined ? undefined : Number(values['max-bytes']) });
  } catch { receipt = { ok: false, code: 'invalid_input' }; }
  console.log(JSON.stringify(receipt));
  if (!receipt.ok) process.exitCode = 1;
}
