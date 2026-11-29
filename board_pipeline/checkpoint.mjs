import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const MAX_CHECKPOINT_BYTES = 8192;
const CHECKPOINT_SOURCES = new Set(['worker', 'controller']);
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export function checkpointText(value) {
  if (typeof value !== 'string') return '';
  const withoutTerminalSequences = value
    .replace(/\u001b\][\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, '')
    .replace(/\u009d[\s\S]*?(?:\u0007|\u001b\\|\u009c|$)/g, '')
    .replace(/\u001b[PX^_][\s\S]*?(?:\u001b\\|\u009c|$)/g, '')
    .replace(/[\u0090\u0098\u009e\u009f][\s\S]*?(?:\u001b\\|\u009c|$)/g, '')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '');
  const stripped = withoutTerminalSequences.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
  const clean = stripped.replace(/\s+/g, ' ').trim();
  return Array.from(clean).slice(0, 140).join('').trimEnd();
}

export function normalizeCheckpoint(value, phase) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || typeof phase !== 'string' || !phase) return null;
  const text = checkpointText(value.text);
  const source = typeof value.source === 'string' ? value.source : null;
  const updatedAt = typeof value.updatedAt === 'string' ? value.updatedAt : null;
  if (!text || !CHECKPOINT_SOURCES.has(source) || value.phase !== phase) return null;
  if (source === 'worker' && phase !== 'working') return null;
  if (!updatedAt || !ISO_TIMESTAMP.test(updatedAt) || !Number.isFinite(Date.parse(updatedAt))) return null;
  return { text, source, phase, updatedAt };
}

const validAttemptComponent = value => typeof value === 'string' && value.length > 0 &&
  !['.', '..'].includes(value) && !value.includes('/') && !value.includes('\0');

export async function readWorkerCheckpoint(inbox, attemptId) {
  if (typeof inbox !== 'string' || !isAbsolute(inbox) || !validAttemptComponent(attemptId)) return null;
  let directory = null;
  let file = null;
  try {
    directory = await open(join(inbox, attemptId),
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    file = await open(`/proc/self/fd/${directory.fd}/checkpoint.json`,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(MAX_CHECKPOINT_BYTES) || before.size === 0n) return null;
    const size = Number(before.size);
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, 0);
    const after = await file.stat({ bigint: true });
    if (bytesRead !== size || after.size !== before.size || after.ctimeNs !== before.ctimeNs ||
        after.dev !== before.dev || after.ino !== before.ino) return null;
    let parsed;
    try { parsed = JSON.parse(buffer.toString('utf8')); } catch { return null; }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const text = checkpointText(parsed.text);
    if (!text) return null;
    return { text, revision: `${before.dev}:${before.ino}:${before.ctimeNs}` };
  } catch {
    return null;
  } finally {
    if (file) await file.close().catch(() => {});
    if (directory) await directory.close().catch(() => {});
  }
}
