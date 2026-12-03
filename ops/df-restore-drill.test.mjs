import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { runRestoreDrill } from './df-restore-drill.mjs';

const secret = 'private-customer-value';
const policy = { tables: { tasks: 1 } };
async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'drill-')), tempRoot = join(root, 'temp'), backup = join(root, `${secret}.sqlite`);
  t.after(() => rmSync(root, { recursive: true, force: true })); mkdirSync(tempRoot);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE tasks (note TEXT); CREATE VIEW summary AS SELECT * FROM tasks');
    db.prepare('INSERT INTO tasks VALUES (?)').run(secret); await sqliteBackup(db, backup);
  } finally { db.close(); }
  const run = async (path = backup, rules = policy) => {
    const receipt = await runRestoreDrill({ backup: path, policy: rules, tempRoot });
    assert.deepEqual(readdirSync(tempRoot), []); assert.ok(!JSON.stringify(receipt).includes(secret)); return receipt;
  };
  return { root, backup, run };
}
// Small independent POSIX tar fixture, including end markers and block padding.
function member(name, data, type = '0') {
  const h = Buffer.alloc(512); h.write(name); h.write('0000600', 100); h.write(data.length.toString(8).padStart(11, '0'), 124);
  h.fill(32, 148, 156); h.write(type, 156); h.write('ustar', 257); h.write('00', 263);
  const sum = h.reduce((a, b) => a + b, 0); h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}
const end = Buffer.alloc(1024);

test('raw, gzip and nested tar backups restore identically; receipt contains only aggregate evidence', async t => {
  const { root, backup, run } = await fixture(t), bytes = readFileSync(backup);
  const expected = { ok: true, integrity: 'ok', rowCounts: { tasks: 1 } };
  assert.deepEqual(await run(), expected);
  for (const [name, data] of [['snapshot.gz', bytes], ['snapshot.tar.gz', Buffer.concat([member('copy/tasks.db', bytes), end])]]) {
    const path = join(root, name); writeFileSync(path, gzipSync(data)); assert.deepEqual(await run(path), expected);
  }
  assert.deepEqual(readFileSync(backup), bytes);
});

test('real schema, nonempty minimum counts and integrity are mandatory; never echo a failing SQLite diagnostic', async t => {
  const { run, backup } = await fixture(t);
  for (const rules of [null, {}, { tables: {} }, { tables: { tasks: 0 } }, { tables: { tasks: 1.5 } },
    { tables: { [`${secret}\"`]: 1 } }, { tables: { missing: 1 } }, { tables: { summary: 1 } }, { tables: { tasks: 2 } }]) {
    assert.equal((await run(backup, rules)).ok, false);
  }
  const corrupt = readFileSync(backup); corrupt.fill(0xff, 4096, 4112); writeFileSync(backup, corrupt);
  assert.equal((await run()).ok, false);
  writeFileSync(backup, ''); assert.equal((await run()).ok, false);
});

test('verification opens only the staged copy in a private directory; non-ok PRAGMA result is redacted', async t => {
  const { root, backup, run } = await fixture(t);
  const db = new DatabaseSync(backup);
  try {
    db.exec('CREATE TABLE restricted (n INTEGER CHECK (n > 0)); PRAGMA ignore_check_constraints=ON; INSERT INTO restricted VALUES (-1)');
  } finally { db.close(); }
  const locations = [], prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const dir = dirname(this.location());
    locations.push({ parent: dirname(dir), mode: statSync(dir).mode & 0o777 });
    return prepare.call(this, sql);
  });
  assert.deepEqual(await run(), { ok: false, code: 'integrity_failed' });
  assert.deepEqual(locations, [{ parent: join(root, 'temp'), mode: 0o700 }]);
});

test('input and decompressed byte caps reject oversize backups; equality at the limit passes', async t => {
  const { root, backup } = await fixture(t), tempRoot = join(root, 'temp'), bytes = readFileSync(backup);
  const archive = join(root, 'db.gz'); writeFileSync(archive, gzipSync(bytes));
  for (const path of [backup, archive]) {
    const run = maxBytes => runRestoreDrill({ backup: path, policy, tempRoot, maxBytes });
    assert.deepEqual(await run(bytes.length - 1), { ok: false, code: 'size_limit' });
    assert.equal((await run(bytes.length)).ok, true); assert.deepEqual(readdirSync(tempRoot), []);
  }
});

test('rejects unsafe, ambiguous or incomplete archives without extracting named paths', async t => {
  const { root, backup, run } = await fixture(t), db = readFileSync(backup), item = member('tasks.db', db), path = join(root, 'backup.tar.gz');
  const badSum = Buffer.from(item); badSum[0] ^= 1;
  for (const data of [Buffer.concat([badSum, end]), Buffer.concat([item, item, end]), member('tasks.db', db),
    Buffer.concat([member('../escaped.db', db), end]), Buffer.concat([member('link', Buffer.alloc(0), '2'), item, end]),
    Buffer.concat([item, member('tasks.db-wal', Buffer.from('sidecar')), end]), end]) {
    writeFileSync(path, gzipSync(data)); assert.equal((await run(path)).ok, false);
  }
  writeFileSync(path, gzipSync(db).subarray(0, -3)); assert.equal((await run(path)).ok, false);
  const link = join(root, 'linked.db'); symlinkSync(backup, link); assert.equal((await run(link)).ok, false);
});

test('CLI reads a policy file, gives a nonzero, redacted JSON receipt on failure', async t => {
  const { root, backup } = await fixture(t); const rules = join(root, 'policy.json');
  const cli = () => spawnSync(process.execPath, [join(import.meta.dirname, 'df-restore-drill.mjs'), '--backup', backup, '--policy', rules], { encoding: 'utf8' });
  writeFileSync(rules, JSON.stringify(policy)); assert.equal(cli().status, 0);
  writeFileSync(rules, secret); const result = cli(); assert.equal(result.status, 1); assert.equal(JSON.parse(result.stdout).ok, false);
  assert.ok(!(result.stdout + result.stderr).includes(secret));
});
