#!/usr/bin/env node
// Trusted local integration only. No HTTP endpoint can publish policy, read
// private handoffs or settle a downstream receipt.
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { deliverIntake } from './telegram-delivery.mjs';
import { openTelegramPort } from './telegram-store.mjs';

async function readPrivate(path) {
  if (!isAbsolute(path) || await realpath(path) !== path) throw Error('unsafe_input');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await handle.stat();
    if (s.uid !== process.getuid() || (s.mode & 0o077) !== 0 || !s.isFile() ||
        s.nlink !== 1 || s.size > 1024 * 1024) throw Error('unsafe_input');
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

export async function authorityCommand(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    directory: { type: 'string' }, input: { type: 'string' }, key: { type: 'string' }, 'kill-switch': { type: 'string' },
  } });
  const [action] = positionals;
  const view = ['handoffs', 'unresolved'].includes(action);
  if (positionals.length !== 1 || (!view && !['publish', 'settle', 'deliver-intake'].includes(action)) ||
      !values.directory || view === Boolean(values.input) || (action === 'deliver-intake') !== Boolean(values.key)) {
    throw Error('invalid_arguments');
  }
  const input = values.input && await readPrivate(values.input);
  const port = openTelegramPort({ directory: values.directory, killSwitchPath: values['kill-switch'],
    create: action === 'publish' });
  try {
    if (action === 'publish') return { published: port.publish(input), revision: input.revision };
    if (action === 'settle') return port.settle(input);
    if (action === 'deliver-intake') return await deliverIntake(port, values.key, input);
    if (action === 'unresolved') return port.unresolved();
    return port.handoffs();
  } finally { port.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    console.log(JSON.stringify(await authorityCommand(process.argv.slice(2))));
  } catch {
    console.error('telegram_authority_rejected');
    process.exitCode = 1;
  }
}
