import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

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

export function createQuietDigest({ store, timeZone, publish }) {
  const clock = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const pref = `cockpit:digest:${store.kvGet('group_chat_id')}:enabled`;
  const enabled = () => store.kvGet(pref) === true;
  async function tick(date = new Date()) {
    if (!enabled()) return;
    const p = Object.fromEntries(clock.formatToParts(date).map(({type,value}) => [type,value]));
    const slot = { '07:30': 'morning', '20:30': 'evening' }[`${p.hour}:${p.minute}`];
    if (!slot) return;
    const key = `cockpit:digest:${p.year}-${p.month}-${p.day}:${slot}`;
    if (store.kvGet(key) !== undefined) return;
    // Claim after rendering, immediately before the first external send. An
    // interrupted/ambiguous Telegram send cannot safely be retried by a timer.
    const receipt = await publish(`${slot} digest`, () => enabled() && store.kvClaim(key, 'sending'));
    if (receipt) store.kvSet(key, 'delivered');
  }
  return {
    tick,
    async command(arg) {
      if (arg === 'now') { await publish('On-demand digest'); return 'Digest published.'; }
      if (arg === 'on' || arg === 'off') store.kvSet(pref, arg === 'on');
      else if (arg) throw fault('use_digest_on_off_now');
      return `Scheduled digests: ${enabled() ? 'on' : 'off'}.`;
    },
    async run(signal) {
      while (!signal.aborted) {
        try { await tick(); } catch { console.error('digest_delivery_failed'); }
        await delay(15_000, undefined, { signal }).catch(() => {});
      }
    },
  };
}
