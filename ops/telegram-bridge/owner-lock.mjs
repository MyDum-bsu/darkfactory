import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const fault = code => Object.assign(new Error(code), { code });

// Serialize stale-PID inspection and replacement. Unlike a second pidfile,
// SQLite's kernel lock is released even when a contender dies during recovery.
export function acquireOwnerLock(lockDir) {
  mkdirSync(lockDir, { mode: 0o700, recursive: true });
  const dir = lstatSync(lockDir);
  if (realpathSync(lockDir) !== lockDir || !dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700) throw fault('owner_lock_insecure');
  const path = join(lockDir, 'owner.lock');
  const guard = join(lockDir, 'owner.guard');
  function privateFile(st) {
    if (!st.isFile() || st.uid !== dir.uid || st.nlink !== 1 || (st.mode & 0o077)) throw fault('owner_lock_insecure');
  }
  const existing = lstatSync(guard, { throwIfNoEntry: false });
  if (existing) privateFile(existing);
  else {
    try { closeSync(openSync(guard, 'wx', 0o600)); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const db = new DatabaseSync(guard);
  try {
    // Held for this process's lifetime, including the synchronous release.
    try { db.exec('BEGIN EXCLUSIVE'); } catch (err) { if (err.errcode === 5) throw fault('owner_busy'); throw err; }
    if (lstatSync(path, { throwIfNoEntry: false })) {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd); privateFile(stat);
        if (stat.size > 16) throw fault('owner_lock_invalid');
        const pid = readFileSync(fd, 'utf8').trim();
        if (!/^[1-9]\d{0,9}$/.test(pid) || Number(pid) > 2147483647) throw fault('owner_lock_invalid');
        try { process.kill(Number(pid), 0); throw fault('owner_busy'); }
        catch (err) { if (err.code !== 'ESRCH') throw err; }
      } finally { closeSync(fd); }
    }
    const tmp = join(lockDir, `.owner-${randomUUID()}`);
    writeFileSync(tmp, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) { db.close(); throw error; }
  let released = false;
  return () => {
    if (!released) {
      released = true;
      try { unlinkSync(path); } finally { db.close(); }
    }
  };
}
