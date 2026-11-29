import { constants } from 'node:fs';
import { open, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { checkpointText } from '../board_pipeline/checkpoint.mjs';

const usage = 'usage: node ops/df-checkpoint.mjs --inbox DIR --text TEXT';

export async function writeWorkerCheckpoint(inbox, rawText) {
  if (typeof inbox !== 'string' || !isAbsolute(inbox) || resolve(inbox) !== inbox) {
    throw new Error('checkpoint inbox must be a canonical absolute directory');
  }
  const text = checkpointText(rawText);
  if (!text) throw new Error('checkpoint text is empty after sanitization');
  if ((await realpath(inbox).catch(() => null)) !== inbox) {
    throw new Error('checkpoint inbox must be an existing canonical directory');
  }
  let directory = null;
  let temp = null;
  let tempPath = null;
  let ownedTemp = false;
  try {
    directory = await open(inbox, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const root = `/proc/self/fd/${directory.fd}`;
    tempPath = `${root}/.checkpoint-${process.pid}-${randomBytes(12).toString('hex')}.tmp`;
    temp = await open(tempPath, 'wx', 0o600);
    ownedTemp = true;
    await temp.writeFile(JSON.stringify({ text }), 'utf8');
    await temp.close();
    temp = null;
    await rename(tempPath, `${root}/checkpoint.json`);
    ownedTemp = false;
  } finally {
    if (temp) await temp.close().catch(() => {});
    if (tempPath && ownedTemp) await unlink(tempPath).catch(() => {});
    if (directory) await directory.close().catch(() => {});
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      strict: true,
      options: {
        inbox: { type: 'string' },
        text: { type: 'string' },
      },
    });
    if (values.inbox === undefined || values.text === undefined) throw new Error(usage);
    await writeWorkerCheckpoint(values.inbox, values.text);
  } catch (error) {
    console.error(error?.message ?? String(error));
    process.exitCode = 1;
  }
}
