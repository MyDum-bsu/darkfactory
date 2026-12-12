// Optional outer PTY protocol for an enrolled interactive Lead or Studio.
// Never arm a factory executor, planner, status viewer or review sandbox.
import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';

const deny = () => { throw Error('herdr_resume_denied'); };
const safe = text => typeof text === 'string' && text && text.isWellFormed() && !/[\p{Cc}\p{Cf}]/u.test(text);
const absolute = path => safe(path) && isAbsolute(path) && normalize(path) === path;
const b64 = text => Buffer.from(text).toString('base64');

export function resume7577({ pid, seconds, token, helper, ref, cwd, clear = false }) {
  if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(seconds) || seconds < 1 ||
      !safe(token) || typeof clear !== 'boolean') deny();
  const head = 'pid=' + pid + ':time=' + seconds + ':';
  if (!clear && (!absolute(helper) || !helper.endsWith('/df-herdr-resume') || !absolute(cwd) ||
      typeof ref !== 'string' || !/^[a-f0-9]{32}$/.test(ref))) deny();
  const body = head + (clear ? 'clear=1' : 'argv=' + b64(helper) + ',' + b64(ref) + ':cwd=' + b64(cwd));
  const mac = createHash('sha256').update(body).update(':').update(token).digest('hex');
  const frame = Buffer.from('\x1b]7577;' + body + ':mac=' + mac + '\x1b\\');
  if (frame.length > 8192) deny();
  return frame;
}

// Dependencies belong to the trusted registration service. A successful
// keep readback confirms only the flag, never installation of the command.
// No free-form executable, session id or private credential comes from a card.
export function interactiveRecovery({ env = process.env, binding, helper, verified, closeDurably, hc,
  write = frame => process.stdout.write(frame), now = Date.now }) {
  const token = env.OSC7577_TOKEN;
  delete env.OSC7577_TOKEN;
  if (!safe(token) || !['lead', 'studio'].includes(binding?.role) || binding.rebootQualified !== true ||
      !/^t[a-z0-9]+$/.test(binding.address) || !Number.isSafeInteger(binding.createdMs) || binding.createdMs < 1 ||
      typeof verified !== 'function' || typeof closeDurably !== 'function' || typeof hc !== 'function') deny();
  const registration = Object.freeze({ ...binding });
  const { address, createdMs, ref, cwd, role } = registration;
  let closed = false;
  const read = async () => {
    const row = await hc(['get', '--json', '--', address]);
    if (row?.address !== address || row.created_ms !== createdMs || row.state !== 'live' ||
        row.cwd !== cwd || row.labels?.['darkfactory.role'] !== role ||
        row.labels?.['darkfactory.registration'] !== ref || typeof row.keep !== 'boolean') deny();
    return row.keep;
  };
  const setKeep = async enabled => {
    if (await read() !== enabled) await hc(['keep', '--json', ...(enabled ? [] : ['--off']), '--', address]);
    if (await read() !== enabled) deny();
  };
  const report = clear => write(resume7577({ pid: process.pid, seconds: Math.floor(now() / 1000),
    token, helper, ref, cwd, clear }));
  let queue = Promise.resolve();
  const serial = operation => {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  };
  return Object.freeze({
    refresh: () => serial(async () => {
      if (closed || await verified(registration) !== true) deny();
      await read();
      await report(false);
      await setKeep(true);
    }),
    close: () => serial(async () => {
      if (!closed && await closeDurably(registration) !== true) deny();
      closed = true;
      await setKeep(false);
      await report(true);
    }),
  });
}
